import assert from "node:assert/strict";
import test from "node:test";
import { listed, look, resolveTarget } from "./look.ts";
import { applyEvent, createRun, resultText, type RunState } from "./run.ts";

const T0 = 1_000_000;
const at = (run: RunState, seconds: number, event: Record<string, unknown>) => applyEvent(run, event as never, T0 + seconds * 1000);
const newRun = (init: Partial<RunState> = {}) => Object.assign(createRun({ id: 1, task: "t" }), { startedAt: T0 }, init);
const bash = (run: RunState, seconds: number, id: string, command: string) =>
	at(run, seconds, { type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command } });
const output = (text: string) => ({ content: [{ type: "text", text }] });

test("a running command shows how long it runs and how long it has been silent", () => {
	const run = newRun();
	bash(run, 10, "c1", "check parser");
	at(run, 70, { type: "tool_execution_update", toolCallId: "c1", toolName: "bash", args: {}, partialResult: output("waiting for a slot\n") });
	at(run, 200, { type: "tool_execution_update", toolCallId: "c1", toolName: "bash", args: {}, partialResult: output("waiting for a slot\n") });

	const { now } = look(run, undefined, T0 + 730_000);
	assert.deepEqual(now, { doing: "bash: check parser", seconds: 720, silentSeconds: 660, output: "waiting for a slot" });
	const row = listed(run, T0 + 730_000);
	assert.equal(row.doingSeconds, 720);
	assert.equal(row.silentSeconds, 660, "an update that repeats the same output is not new output");
});

test("a command without any output has been silent since it started", () => {
	const run = newRun();
	bash(run, 5, "c1", "sleep 100");
	assert.equal(look(run, undefined, T0 + 65_000).now?.silentSeconds, 60);
});

test("recent steps are newest first, with the output of failures only", () => {
	const run = newRun();
	bash(run, 1, "c1", "ls");
	at(run, 2, { type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: output("a\nb"), isError: false });
	bash(run, 3, "c2", "make");
	at(run, 9, { type: "tool_execution_end", toolCallId: "c2", toolName: "bash", result: output("error: boom"), isError: true });

	assert.deepEqual(look(run, 5, T0 + 10_000).recent, [
		{ secondsAgo: 1, step: "bash: make (failed)", output: "error: boom" },
		{ secondsAgo: 8, step: "bash: ls", output: undefined },
	]);
	assert.equal(look(run, 1, T0 + 10_000).recent.length, 1);
});

test("a run behind the slot limit is queued, and one stopped there says so", () => {
	const run = newRun({ activity: "queued behind 30 running subagents" });
	assert.equal(look(run).status, "queued");
	Object.assign(run, { status: "stopped", stoppedBy: "agent" });
	assert.equal(resultText(run), "Stopped at your request after 0 turns. No output yet.");
	run.stoppedBy = "user";
	assert.match(resultText(run), /^Stopped by the user/);
});

test("the result separates your steers from the user's", () => {
	const run = newRun({ status: "done", steers: ["mine", "theirs"], agentSteers: ["mine"] });
	assert.match(resultText(run), /You steered this subagent while it ran:\n- mine\n\n---\nThe user sent this subagent extra instructions while it ran:\n- theirs$/);
});

test("a target is a name first, preferring the running one, then a number", () => {
	const runs = [newRun({ id: 3, name: "a", status: "done" }), newRun({ id: 4, name: "a" }), newRun({ id: 5 }), newRun({ id: 6, name: "5" })];
	assert.equal(resolveTarget("a", runs, []).id, 4);
	assert.equal(resolveTarget("@a", runs, []).id, 4);
	assert.equal(resolveTarget("#3", runs, []).id, 3);
	assert.equal(resolveTarget(5, runs, []).id, 6, "a name that is a number wins over a run number");
	assert.throws(() => resolveTarget("zz", runs, []), /No subagent zz\. Known: a, #5, 5\./);
});
