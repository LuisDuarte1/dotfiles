import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { editDraft, expand, MAX_ANSWER_TOKENS, MAX_BRIEF_TOKENS } from "./brief.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "brief-"));
after(() => fs.rmSync(root, { recursive: true }));
fs.writeFileSync(path.join(root, "a.ts"), "one\ntwo\nthree\nfour\n");
fs.writeFileSync(path.join(root, "doc.md"), "```js\ncode\n```\n");

test("code puts in every quote, with line numbers and where it is from", () => {
	const { text, quoted } = expand(root, "# Code\nThe parser.\n@@file a.ts:2-3\n@@run grep -n t a.ts\nEnd.");
	assert.equal(text, "# Code\nThe parser.\n``` a.ts:2-3\n2 two\n3 three\n```\n``` $ grep -n t a.ts\n2:two\n3:three\n```\nEnd.");
	assert.ok(quoted > 20);
	assert.match(expand(root, "@@file a.ts:4-99").text, /^``` a\.ts:4-4\n4 four\n```$/);
	assert.match(expand(root, "@@file a.ts").text, /a\.ts:1-4/);
	assert.match(expand(root, `@@file ${root}/a.ts:1`).text, /1 one/);
	assert.match(expand(root, "@@file doc.md").text, /^```` doc\.md:1-3\n1 ```js/, "a fence longer than the ones inside");
});

test("a place is quoted once, and named after that", () => {
	const { text } = expand(root, "@@file a.ts:1-3\n@@file a.ts:2-3\n@@file a.ts:3-4");
	assert.match(text, /\(quoted above: a\.ts:2-3\)/);
	assert.equal(text.match(/3 three/g)?.length, 2, "a range with something new is quoted in full");
});

test("what cannot be quoted is refused, with every reason at once", () => {
	assert.throws(
		() => expand(root, "@@file b.ts\n@@file a.ts:9\n@@run exec sleep 2\n@@run seq 500\n```\nfn main() {}\n```\n@@file a.ts:3-2", MAX_BRIEF_TOKENS, 50),
		(error: Error) => {
			assert.match(error.message, /^Not handed over\. Fix this and call it again/);
			for (const reason of [/line 1: ENOENT/, /line 2: a\.ts has 4 lines, asked for 9-9/, /line 3:.*ETIMEDOUT.*exec sleep 2/, /line 4: 500 lines of output, at most 400/, /line 5: a code block that you typed/, /line 8: a\.ts has 4 lines, asked for 3-2/]) assert.match(error.message, reason);
			assert.equal(error.message.match(/^- /gm)?.length, 6);
			return true;
		},
	);
	assert.throws(() => expand(path.join(root, "missing-dir"), "@@run echo hi"), /line 1:.*ENOENT.*echo hi/);
	assert.throws(() => expand(root, "  "), /it is empty/);
	assert.throws(() => expand(root, "word ".repeat(50_000)), /about 69444 tokens, at most 60000/);
});

test("a @@run with no output is accepted with its exit code", () => {
	assert.equal(expand(root, "@@run grep nothing a.ts").text, "``` $ grep nothing a.ts\n(no output, exit 1)\n```");
	assert.equal(expand(root, "@@run true").text, "``` $ true\n(no output, exit 0)\n```");
	assert.match(expand(root, "@@run grep foo missing.ts").text, /^``` \$ grep foo missing\.ts\n\(no output, exit 2\)\n[^\n]*missing\.ts[^\n]*\n```$/);
});

test("a custom token limit applies and too-long refusals list the largest quotes", () => {
	fs.writeFileSync(path.join(root, "small.ts"), "x".repeat(500));
	fs.writeFileSync(path.join(root, "big.ts"), "y".repeat(120_000));
	const brief = expand(root, "Intro\n@@file small.ts\n@@file big.ts", MAX_BRIEF_TOKENS);
	assert.ok(brief.tokens > MAX_ANSWER_TOKENS && brief.tokens < MAX_BRIEF_TOKENS);
	assert.throws(
		() => expand(root, "Intro\n@@file small.ts\n@@file big.ts", MAX_ANSWER_TOKENS),
		(error: Error) => {
			assert.match(error.message, /about \d+ tokens, at most 25000/);
			assert.match(error.message, /Largest quotes:/);
			const big = error.message.indexOf("line 3: big.ts:");
			const small = error.message.indexOf("line 2: small.ts:");
			assert.ok(big >= 0 && small > big, error.message);
			return true;
		},
	);
	for (let i = 1; i <= 12; i++) fs.writeFileSync(path.join(root, `q${i}.txt`), "quote ".repeat(20));
	const many = Array.from({ length: 12 }, (_, i) => `@@file q${i + 1}.txt`).join("\n");
	assert.throws(
		() => expand(root, many, 10),
		(error: Error) => {
			assert.equal(error.message.match(/^  line \d+:/gm)?.length, 10);
			return true;
		},
	);
});

test("editDraft drops and replaces lines by 1-based line number and rejects bad edits", () => {
	assert.equal(editDraft("a\nb\nc\nd", { drop: [2], replace: [{ line: 4, text: "x\ny" }] }), "a\nc\nx\ny");
	assert.throws(() => editDraft("a\nb", { drop: [0] }), /Invalid line 0/);
	assert.throws(() => editDraft("a\nb", { drop: [5] }), /Invalid line 5/);
	assert.throws(() => editDraft("a\nb", { replace: [{ line: 5, text: "x" }] }), /Invalid line 5/);
	assert.throws(() => editDraft("a\nb", { drop: [1.5] }), /Invalid line 1\.5/);
	assert.throws(() => editDraft("a\nb", { drop: [2], replace: [{ line: 2, text: "x" }] }), /both/);
	assert.throws(() => editDraft("a\nb", { replace: [{ line: 1, text: "x" }, { line: 1, text: "y" }] }), /twice/);
});
