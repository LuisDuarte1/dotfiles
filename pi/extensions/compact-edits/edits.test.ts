import assert from "node:assert/strict";
import { test } from "node:test";
import { compactByEdits } from "./compact.ts";
import { apply, prompt, split } from "./edits.ts";

const lines = ["## Goal", "win", "## State", "a runs", "b waits", "c done"];

test("untouched lines stay, and commands count by the old line numbers", () => {
	const reply = "@@ DELETE 6\n@@ REPLACE 4-5\na landed\n@@ ADD 2\nnever push\n@@ ADD 0\n# Summary";
	assert.equal(apply(lines, reply), "# Summary\n## Goal\nwin\nnever push\n## State\na landed");
});

test("a reply that is not clean edits is refused", () => {
	for (const reply of ["", "Here are the edits:\n@@ DELETE 6", "@@ DELETE 7", "@@ DELETE 5-4", "@@ DELETE x", "@@ DELETE 1-5"])
		assert.throws(() => apply(lines, reply), Error, reply);
});

test("split drops the file lists and takes the cut turn out", () => {
	const old = "## Goal\nwin\n\n---\n\n**Turn Context (split turn):**\n\nfixing x\n\n<read-files>\n/a\n</read-files>\n\n<modified-files>\n/b\n</modified-files>";
	assert.deepEqual(split(old), { lines: ["## Goal", "win"], turn: "fixing x" });
	assert.deepEqual(split("## Goal\nwin"), { lines: ["## Goal", "win"], turn: "" });
});

test("the prompt asks for a smaller summary only once it has grown", () => {
	assert.doesNotMatch(prompt(lines, "", "talk"), /has grown/);
	assert.match(prompt(["x".repeat(80001)], "", "talk", "keep the hashes"), /has grown to 80001[\s\S]*Additional focus: keep the hashes/);
});

function run(reply: object, previousSummary: string | undefined = lines.join("\n"), signal = new AbortController().signal) {
	const handler: any = compactByEdits((messages) => messages.map((m: any) => m.content).join("\n"));
	const seen: { notes: string[]; calls: any[] } = { notes: [], calls: [] };
	const streamSimple = (...args: unknown[]) => (seen.calls.push(args), { result: async () => reply });
	const user = (content: string) => ({ role: "user", content, timestamp: 0 });
	const preparation = { previousSummary, messagesToSummarize: [user("first")], turnPrefixMessages: [user("second")], firstKeptEntryId: "k", tokensBefore: 9 };
	const ctx = { model: { id: "m" }, modelRegistry: { streamSimple }, ui: { notify: (n: string) => seen.notes.push(n) } };
	return handler({ preparation, signal }, ctx).then((result: any) => ({ result, ...seen }));
}
const says = (text: string, stopReason = "stop") => ({ stopReason, content: [{ type: "text", text }], usage: { output: 1 } });

test("one call to the session's model covers the history and the cut turn", async () => {
	const { result, calls, notes } = await run(says("@@ REPLACE 4\na landed"));
	assert.deepEqual(result.compaction, { summary: "## Goal\nwin\n## State\na landed\nb waits\nc done", firstKeptEntryId: "k", tokensBefore: 9, usage: { output: 1 } });
	assert.equal(calls.length, 1);
	assert.equal(calls[0][0].id, "m");
	assert.match(calls[0][1].messages[0].content[0].text, /first[\s\S]*second/);
	assert.deepEqual(notes, []);
});

test("pi compacts itself the first time, after a bad reply and after an abort", async () => {
	const first = await run(says("@@ DELETE 6"), "");
	assert.deepEqual([first.result, first.calls.length], [undefined, 0]);
	for (const bad of [says("sorry"), says("@@ DELETE 6", "length")]) {
		const { result, notes } = await run(bad);
		assert.deepEqual([result, notes.length], [undefined, 1]);
	}
	const aborted = await run(says("", "aborted"), undefined, AbortSignal.abort());
	assert.deepEqual([aborted.result, aborted.notes], [undefined, []]);
});
