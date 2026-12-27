import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { Task } from "./loop.ts";
import { answerOf, mayEdit, mentionedFiles } from "./runtime.ts";

test("mentionedFiles returns only existing task files outside the worktree named in the prompt", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "mentioned-"));
	try {
		const wt = path.join(root, "wt");
		const dir = path.join(root, "task");
		fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
		fs.mkdirSync(wt, { recursive: true });
		const log = path.join(dir, "logs", "test.log");
		const spec = path.join(dir, "spec-1.md");
		const diff = path.join(dir, "change.diff");
		const inside = path.join(wt, "in.log");
		const missing = path.join(dir, "missing.log");
		for (const [file, text] of [[log, "log"], [spec, "spec"], [diff, "diff"], [inside, "in"]] as const) fs.writeFileSync(file, text);
		const task = { worktree: wt, results: [{ step: "test", code: 0, seconds: 1, output: "", log }], spec: { number: 1, file: spec, text: "", commit: "" } } as Task;
		const prompt = `see ${log} ${diff} ${missing} ${inside} /bin/sh`;
		assert.deepEqual(mentionedFiles(task, dir, prompt), [log, diff]);
		assert.deepEqual(mentionedFiles(task, dir, `see ${spec}`), [spec]);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("mayEdit is true for default tools or edit/write, false otherwise", () => {
	assert.equal(mayEdit(undefined), true);
	assert.equal(mayEdit(["read", "edit"]), true);
	assert.equal(mayEdit(["write"]), true);
	assert.equal(mayEdit(["read", "bash", "grep"]), false);
	assert.equal(mayEdit(["ask_scout"]), false);
});

test("answerOf strips any transport footer, not only remote", () => {
	assert.equal(answerOf('ok\n\n[subagent "a" · new]\n[container · run 1 in box]'), "ok");
	assert.equal(answerOf("ok\n\n[container · run 1 in box]"), "ok");
});
