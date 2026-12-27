import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { expand } from "./brief.ts";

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
		() => expand(root, "@@file b.ts\n@@file a.ts:9\n@@run grep nothing a.ts\n@@run seq 500\n```\nfn main() {}\n```\n@@file a.ts:3-2"),
		(error: Error) => {
			assert.match(error.message, /^Not handed over\. Fix this and call it again/);
			for (const reason of [/line 1: ENOENT/, /line 2: a\.ts has 4 lines, asked for 9-9/, /line 3: no output \(status 1\): grep nothing/, /line 4: 500 lines of output, at most 400/, /line 5: a code block that you typed/, /line 8: a\.ts has 4 lines, asked for 3-2/]) assert.match(error.message, reason);
			assert.equal(error.message.match(/^- /gm)?.length, 6);
			return true;
		},
	);
	assert.throws(() => expand(root, "  "), /it is empty/);
	assert.throws(() => expand(root, "word ".repeat(50_000)), /about 69444 tokens, at most 60000/);
});
