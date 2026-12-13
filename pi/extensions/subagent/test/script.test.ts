import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { type JsonEvent, makeSandbox, RpcSession, type Sandbox } from "./harness.ts";

let sandbox: Sandbox;
before(() => {
	sandbox = makeSandbox({ codemode: true });
});
after(() => sandbox.cleanup());

const scriptOutputs = (events: JsonEvent[]) =>
	events
		.filter((e) => e.type === "tool_execution_end" && e.toolName === "codemode")
		.map((e) => e.result.content.map((part: { text?: string }) => part.text ?? "").join(""));

test("a named subagent called from codemode scripts keeps its thread", async () => {
	const session = new RpcSession(sandbox);
	try {
		await session.prompt("delegate SCRIPT NAME=scout first");
		await session.prompt("delegate SCRIPT NAME=scout second");
		const [first, second] = scriptOutputs(session.events);
		assert.match(first, /child done; users=\[\]\n\n\[subagent "scout" · new\]/);
		assert.match(second, /child done; users=\["second"\]\n\n\[subagent "scout" · continued, prompt 2\]/);
	} finally {
		await session.close();
	}
});
