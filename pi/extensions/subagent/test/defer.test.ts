import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { type JsonEvent, makeSandbox, RpcSession, type Sandbox } from "./harness.ts";

let sandbox: Sandbox;
before(() => {
	sandbox = makeSandbox();
	const here = path.dirname(fileURLToPath(import.meta.url));
	fs.symlinkSync(path.join(here, "reloader.ts"), path.join(sandbox.agentDir, "extensions", "reloader.ts"));
});
after(() => sandbox.cleanup());

const text = (end: JsonEvent) => end.result.content[0].text as string;
const messageText = (message: { content: string | { text?: string }[] }) =>
	typeof message.content === "string" ? message.content : message.content.map((part) => part.text ?? "").join("");
const isResult = (e: JsonEvent) => e.type === "message_end" && e.message.role === "custom" && e.message.customType === "subagent-result";

// The result message starts a turn, or joins the one running, and the next prompt must wait
// for that turn to settle, or it would steer it instead of starting its own.
async function nextResult(session: RpcSession, index: number): Promise<{ message: JsonEvent["message"]; reply: string }> {
	await session.waitFor(() => session.events.filter(isResult).length > index, 30_000);
	const result = session.events.filter(isResult)[index];
	await session.waitFor(() => session.events.slice(session.events.indexOf(result)).some((e) => e.type === "agent_settled"), 30_000);
	const message = result.message;
	const replies = session.events.filter((e) => e.type === "message_end" && e.message.role === "assistant");
	return { message, reply: messageText(replies.at(-1)?.message) };
}

test("a deferred subagent returns at once, and its result arrives as a message that starts a turn", async () => {
	const session = new RpcSession(sandbox);
	try {
		const end = await session.prompt("delegate DEFER SLEEP1 work");
		assert.match(text(end), /^Deferred as subagent #\d+: its result arrives as a message/);
		assert.equal(end.result.details.status, "running");
		assert.equal(end.result.details.deferred, true);

		const { message, reply } = await nextResult(session, 0);
		assert.match(messageText(message), /^Deferred subagent #\d+ finished \(done\):\n\nchild done; users=\[\]$/);
		assert.equal(message.details.status, "done");
		assert.equal(message.details.callId, end.toolCallId);
		assert.match(reply, /^parent got: Deferred subagent #\d+ finished \(done\)/);
	} finally {
		await session.close();
	}
});

test("a named deferred subagent can be continued once its result has arrived", async () => {
	const session = new RpcSession(sandbox);
	try {
		await session.prompt("delegate DEFER NAME=scout first");
		const { message } = await nextResult(session, 0);
		assert.match(messageText(message), /\[subagent "scout" · new\]$/);

		const second = await session.prompt("delegate NAME=scout second");
		assert.match(text(second), /^child done; users=\["second"\]\n\n\[subagent "scout" · continued, prompt 2\]$/);
		assert.equal(second.result.details.sessionFile, message.details.sessionFile);
	} finally {
		await session.close();
	}
});

test("a deferred subagent delivers its result after the parent reloads", async () => {
	const starts = path.join(sandbox.env.XDG_RUNTIME_DIR as string, "session-starts");
	fs.rmSync(starts, { force: true });
	const session = new RpcSession(sandbox);
	try {
		await session.prompt("delegate DEFER SLEEP3 work");
		await session.send({ type: "prompt", message: "/test-reload" });
		assert.match(fs.readFileSync(starts, "utf-8"), /^reload$/m, "the parent reloaded while the subagent ran");

		const { message, reply } = await nextResult(session, 0);
		assert.match(messageText(message), /^Deferred subagent #\d+ finished \(done\):\n\nchild done/);
		assert.match(reply, /^parent got: Deferred subagent/);
	} finally {
		await session.close();
	}
});

test("a subagent child runs a deferred call inline", async () => {
	const session = new RpcSession({ ...sandbox, env: { ...sandbox.env, PI_SUBAGENT_CHILD: "1" } });
	try {
		const end = await session.prompt("delegate DEFER work");
		assert.match(text(end), /^child done; users=\[\]\n\n\[ran inline: /);
		assert.equal(end.result.details.status, "done");
	} finally {
		await session.close();
	}
});
