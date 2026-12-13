import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, test } from "node:test";
import { isResult, type JsonEvent, makeSandbox, RpcSession, type Sandbox, textOf } from "./harness.ts";

let sandbox: Sandbox;
before(() => {
	sandbox = makeSandbox();
});
after(() => sandbox.cleanup());

const DEFER = '// @options: {"defer": true}\n';
const resultText = (end: JsonEvent) => end.result.content.map((part: { text?: string }) => part.text ?? "").join("");

// The result message starts a turn, or joins the one running, and the next prompt must wait
// for that turn to settle, or it would steer it instead of starting its own.
async function nextResult(session: RpcSession, index: number): Promise<{ text: string; details: any; reply: string }> {
	await session.waitFor(() => session.events.filter(isResult).length > index, 30_000);
	const result = session.events.filter(isResult)[index];
	await session.waitFor(() => session.events.slice(session.events.indexOf(result)).some((e) => e.type === "agent_settled"), 30_000);
	const message = result.message;
	const replies = session.events.filter((e) => e.type === "message_end" && e.message.role === "assistant");
	return { text: textOf(message), details: message.details, reply: textOf(replies.at(-1)?.message) };
}

async function until(check: () => boolean, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
	return check();
}

function alive(pattern: string): boolean {
	try {
		execFileSync("pgrep", ["-f", pattern]);
		return true;
	} catch {
		return false;
	}
}

test("a deferred script returns at once, and its output arrives as a message that starts a turn", async () => {
	const session = new RpcSession(sandbox);
	try {
		const end = await session.prompt(`script:${DEFER}const r = await tools.bash({ command: "sleep 1; echo hi" });\nreturn r.output.trim();`);
		assert.match(resultText(end), /^Deferred as cm-\d+: its output arrives as a message/);

		const { text, details, reply } = await nextResult(session, 0);
		assert.match(text, /^Deferred script cm-\d+ finished:\nScript completed\nWall time [\d.]+ seconds\nOutput:\nhi$/);
		assert.equal(details.callId, end.toolCallId);
		assert.equal(details.failed, false);
		assert.equal(details.code, 'const r = await tools.bash({ command: "sleep 1; echo hi" });\nreturn r.output.trim();', "kept for the inspector's history");
		assert.deepEqual(details.calls.map((call: { name: string; status: string }) => `${call.name}:${call.status}`), ["bash:ok"]);
		assert.match(reply, /^got: Deferred script cm-\d+ finished/);
	} finally {
		await session.close();
	}
});

test("a deferred script keeps calling tools and writing its store across a reload", async () => {
	const starts = path.join(sandbox.env.XDG_RUNTIME_DIR as string, "session-starts");
	fs.rmSync(starts, { force: true });
	const session = new RpcSession(sandbox);
	try {
		await session.prompt(
			`script:${DEFER}const a = await tools.bash({ command: "sleep 3; echo a" });\nconst b = await tools.bash({ command: "echo b" });\nstore("after", "reload");\nreturn a.output.trim() + b.output.trim();`,
		);
		await session.send({ type: "prompt", message: "/test-reload" });
		assert.match(fs.readFileSync(starts, "utf-8"), /^reload$/m, "the parent reloaded while the script ran");

		const { text, details } = await nextResult(session, 0);
		assert.match(text, /^Deferred script cm-\d+ finished:\nScript completed\n.*\nOutput:\nab$/s);
		assert.deepEqual(details.calls.map((call: { name: string; status: string }) => `${call.name}:${call.status}`), ["bash:ok", "bash:ok"]);

		const load = await session.prompt('script:return load("after");');
		assert.match(resultText(load), /\nreload$/);
	} finally {
		await session.close();
	}
});

test("tools.jobs lists a deferred script and cancels it, killing its command", async () => {
	const session = new RpcSession(sandbox);
	try {
		const end = await session.prompt(`script:${DEFER}await tools.bash({ command: "sleep 47; echo never" });`);
		const id = /^Deferred as (cm-\d+)/.exec(resultText(end))?.[1];
		assert.ok(await until(() => alive("sleep 47"), 10_000), "the script's command runs");

		const listed = await session.prompt("script:return await tools.jobs({});");
		assert.match(resultText(listed), new RegExp(`"id":"${id}"`));
		const cancelled = await session.prompt(`script:return await tools.jobs({ cancel: "${id}" });`);
		assert.match(resultText(cancelled), new RegExp(`"cancelled":"${id}"`));

		const { text, details } = await nextResult(session, 0);
		assert.match(text, new RegExp(`^Deferred script ${id} failed:\\nScript failed`));
		assert.equal(details.failed, true);
		assert.equal(details.cancelled, true);
		assert.ok(await until(() => !alive("sleep 47"), 5_000), "cancelling killed the command");
	} finally {
		await session.close();
	}
});

test("a subagent child runs a deferred script inline", async () => {
	const session = new RpcSession({ ...sandbox, env: { ...sandbox.env, PI_SUBAGENT_CHILD: "1" } });
	try {
		const end = await session.prompt(`script:${DEFER}return "inline";`);
		assert.match(resultText(end), /^Script completed\n.*\nOutput:\ninline\n\[ran inline: /s);
	} finally {
		await session.close();
	}
});
