import assert from "node:assert/strict";
import test from "node:test";
import { findThread, RUN_ENTRY, runRecords } from "./threads.ts";

type Branch = Parameters<typeof runRecords>[0];

const toolResult = (callId: string, details: unknown, timestamp = "t") =>
	({ type: "message", timestamp, message: { role: "toolResult", toolName: "subagent", toolCallId: callId, details } }) as unknown as Branch[number];
const runEntry = (callId: string, details: unknown, timestamp = "t") =>
	({ type: "custom", customType: RUN_ENTRY, timestamp, data: { callId, details } }) as unknown as Branch[number];

test("runRecords reads tool results and run entries, keeping each call's latest record last", () => {
	const branch = [
		toolResult("a", { task: "first" }, "1"),
		runEntry("p/1", { task: "nested" }, "2"),
		toolResult("b", { task: "running" }, "3"),
		runEntry("b", { task: "finished" }, "4"),
		{ type: "custom", customType: "other", data: { callId: "c", details: {} } } as unknown as Branch[number],
		runEntry("bad", undefined),
	];
	assert.deepEqual(
		runRecords<{ task: string }>(branch).map((r) => [r.callId, r.details.task, r.timestamp]),
		[
			["a", "first", "1"],
			["p/1", "nested", "2"],
			["b", "finished", "4"],
		],
	);
});

test("findThread continues a name whose earlier run came from a script", () => {
	const thread = (prompt: number) => ({ thread: { name: "scout", agent: "tester", prompt }, sessionFile: `/s${prompt}`, model: "m" });
	const branch = [runEntry("p/1", thread(1)), toolResult("x", { thread: { name: "other", prompt: 1 }, sessionFile: "/o" })];
	assert.deepEqual(findThread(branch, "scout"), { sessionFile: "/s1", agent: "tester", model: "m", prompts: 1, transport: undefined, tools: undefined });
	assert.equal(findThread(branch, "nobody"), undefined);
});

test("findThread keeps finished runs without a session file and ignores unfinished ones without one", () => {
	const finished = {
		thread: { name: "boxed", agent: "scout", prompt: 2, tools: ["read"] },
		status: "done",
		model: "fake/scout",
		transport: { param: "remote", value: { run: 2 } },
	};
	const branch = [toolResult("a", finished), toolResult("b", { thread: { name: "boxed", prompt: 1 }, status: "running" }), toolResult("c", { thread: { name: "boxed", prompt: 1 }, status: "error" })];
	assert.deepEqual(findThread(branch, "boxed"), {
		sessionFile: undefined,
		agent: "scout",
		model: "fake/scout",
		prompts: 2,
		transport: { param: "remote", value: { run: 2 } },
		tools: ["read"],
	});
});

test("a deferred call's result message replaces the running tool result its call returned", () => {
	const result = { type: "custom_message", customType: "subagent-result", timestamp: "2", details: { callId: "d", status: "done" } };
	const branch = [toolResult("d", { status: "running" }, "1"), result as unknown as Branch[number]];
	assert.deepEqual(
		runRecords<{ status: string }>(branch).map((r) => [r.callId, r.details.status, r.timestamp]),
		[["d", "done", "2"]],
	);
});
