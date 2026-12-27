import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { type JsonEvent, makeSandbox, RpcSession, type Sandbox } from "./harness.ts";

let sandbox: Sandbox;
before(() => {
	sandbox = makeSandbox({ defer: true, transports: true });
});
after(() => sandbox.cleanup());

const isResult = (e: JsonEvent) => e.type === "message_end" && e.message.role === "custom" && e.message.customType === "subagent-result";
const isScriptEnd = (e: JsonEvent) => e.type === "tool_execution_end" && e.toolName === "codemode" && !e.parentToolCallId;
const contentText = (content: string | { text?: string }[]) => (typeof content === "string" ? content : content.map((part) => part.text ?? "").join(""));

async function script(session: RpcSession, code: string): Promise<string> {
	const seen = session.events.filter(isScriptEnd).length;
	await session.prompt(`script:${code}`);
	return contentText(session.events.filter(isScriptEnd)[seen].result.content);
}

// The result starts a turn of its own, and a prompt sent before that settles would only steer it.
// Waiting for the settle here keeps every later prompt a turn of its own.
async function result(session: RpcSession, index: number, timeoutMs = 30_000): Promise<{ text: string; details: any }> {
	await session.waitFor(() => session.events.filter(isResult).length > index, timeoutMs);
	const event = session.events.filter(isResult)[index];
	await session.waitFor(() => session.events.slice(session.events.indexOf(event)).some((e) => e.type === "agent_settled"));
	const { message } = event;
	return { text: contentText(message.content), details: message.details };
}

async function running(session: RpcSession, name: string): Promise<any> {
	for (let i = 0; i < 100; i++) {
		const output = await script(session, `return await agent.get("${name}").look();`);
		const start = output.indexOf("{");
		if (start >= 0) {
			try {
				const look = JSON.parse(output.slice(start));
				if (look.now?.doing.startsWith("bash: ")) return look;
			} catch {}
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(`${name} never ran its command`);
}

for (const [where, via] of [["local", ""], ["remote", " VIA=remote:{}"]]) {
	test(`a script steers a ${where} subagent after its current turn, and the result says who did`, async () => {
		const session = new RpcSession(sandbox);
		try {
			await session.prompt(`delegate DEFER NAME=worker${via} SLEEP2 work`);
			await running(session, "worker");
			await script(session, 'await agent.get("worker").steer("also check README");');
			const { text } = await result(session, 0);
			assert.match(text, /child done; users=\["also check README"\]/);
			assert.match(text, /You steered this subagent while it ran:\n- also check README/);
			assert.doesNotMatch(text, /The user sent/);
		} finally {
			await session.close();
		}
	});

	test(`a script interrupts a ${where} subagent, which goes on in the same session`, async () => {
		const session = new RpcSession(sandbox);
		try {
			const started = Date.now();
			await session.prompt(`delegate DEFER NAME=worker${via} SLEEP40 work`);
			await running(session, "worker");
			await script(session, 'await agent.get("worker").steer("wrong file", { when: "now" });');
			const { text, details } = await result(session, 0);
			assert.match(text, /^Deferred subagent #1 @worker finished \(done\):\n\nchild done; users=\["wrong file"\]/);
			assert.equal(details.status, "done");
			assert.ok(Date.now() - started < 25_000, "it did not wait for the 40s command");
		} finally {
			await session.close();
		}
	});

	test(`a script stops a ${where} subagent, and its name continues it`, async () => {
		const session = new RpcSession(sandbox);
		try {
			await session.prompt(`delegate DEFER NAME=worker${via} SLEEP40 work`);
			await running(session, "worker");
			await script(session, 'await agent.get("worker").stop();');
			const { text, details } = await result(session, 0);
			assert.match(text, /Stopped at your request after \d+ turn/);
			assert.equal(details.status, "stopped");

			const again = await session.prompt("delegate NAME=worker second");
			assert.match(contentText(again.result.content), /child done; users=\["second"\]\n\n\[subagent "worker" · continued, prompt 2\]/);
		} finally {
			await session.close();
		}
	});
}

test("a hung subagent is killed, and its name still continues it", async () => {
	const session = new RpcSession(sandbox);
	try {
		await session.prompt("delegate DEFER NAME=stuck SLEEP1 HANG");
		await running(session, "stuck");
		await new Promise((resolve) => setTimeout(resolve, 2_000));
		await script(session, 'await agent.get("stuck").stop();');
		const { text, details } = await result(session, 0);
		assert.match(text, /Stopped at your request/);
		assert.ok(details.sessionFile, "the session file is known although the child could not be asked at the end");
		const again = await session.prompt("delegate NAME=stuck second");
		assert.match(contentText(again.result.content), /child done; users=\["second"\]/);
	} finally {
		await session.close();
	}
});

test("a subagent that waits for a free slot can be stopped", async () => {
	const session = new RpcSession({ ...sandbox, env: { ...sandbox.env, PI_SUBAGENT_MAX_RUNS: "1" } });
	try {
		await session.prompt("delegate DEFER NAME=first SLEEP6 work");
		await running(session, "first");
		await session.prompt("delegate DEFER NAME=second work");
		const list = await script(session, "return await agent.list();");
		assert.match(list, /"name":\s*"second"[^}]*"status":\s*"queued"/);
		await script(session, 'await agent.get("second").stop();');
		const { text } = await result(session, 0);
		assert.match(text, /@second finished \(stopped\):\n\nStopped at your request after 0 turns\. No output yet\./);
	} finally {
		await session.close();
	}
});

test("look and list describe a running and a finished subagent", async () => {
	const session = new RpcSession(sandbox);
	try {
		await session.prompt("delegate DEFER NAME=worker SLEEP3 work");
		const look = await running(session, "worker");
		assert.equal(look.status, "running");
		assert.equal(look.where, "local");
		assert.equal(look.agent, "tester");
		assert.match(look.now.doing, /^bash: sleep 3/);
		assert.equal(typeof look.now.silentSeconds, "number");
		assert.equal(look.contextTokens, 15);

		await result(session, 0);
		const output = await script(session, 'const one = await agent.get("worker").look(); const all = await agent.list(); return { one, all };');
		const { one, all } = JSON.parse(output.slice(output.indexOf("{")));
		assert.equal(one.status, "done");
		assert.equal(one.now, undefined);
		assert.equal(one.report, "child done; users=[]");
		assert.match(one.recent[1].step, /^bash: sleep 3; echo slept$/);
		assert.match(one.session, /\.jsonl$/);
		assert.deepEqual(all.map((run: { name: string; status: string }) => `${run.name}:${run.status}`), ["worker:done"]);
	} finally {
		await session.close();
	}
});

test("steering a finished or unknown subagent is an error that says so, and a script's own `agent` wins", async () => {
	const session = new RpcSession(sandbox);
	try {
		await session.prompt("delegate NAME=worker quick");
		assert.match(await script(session, 'await agent.get("worker").steer("late");'), /"worker" already finished \(done\); call subagent with name "worker" to continue it/);
		assert.match(await script(session, 'await agent.get("nobody").look();'), /No subagent nobody\. Known: worker\./);
		assert.match(await script(session, "const agent = 7;\nreturn agent;"), /\n7$/);
		assert.match(await script(session, "\nnull.x;"), /:2\b/, "line numbers are unchanged");
	} finally {
		await session.close();
	}
});

test("subagents that a background script calls one after the other each keep their thread", async () => {
	const session = new RpcSession(sandbox);
	try {
		await session.prompt(
			'script:// @options: {"defer": true}\nfor (const name of ["one", "two"]) await tools.subagent({ name, agent: "tester", task: "SLEEP2 first" });\nreturn "both";',
		);
		await running(session, "one"); // its turns are what makes pi restart the numbering of nested calls
		await session.waitFor((e) => e.type === "message_end" && e.message.role === "custom" && e.message.customType === "codemode-result");
		const seen = session.events.findIndex((e) => e.type === "message_end" && e.message.customType === "codemode-result");
		await session.waitFor(() => session.events.slice(seen).some((e) => e.type === "agent_settled"));
		const again = await session.prompt("delegate NAME=one second");
		assert.match(contentText(again.result.content), /child done; users=\["second"\]\n\n\[subagent "one" · continued, prompt 2\]/);
	} finally {
		await session.close();
	}
});

test("a fork starts from a copy, and leaves the original alone", async () => {
	const session = new RpcSession(sandbox);
	try {
		const reader = await session.prompt("delegate NAME=reader MODEL=fake/alternate first");
		const fork = await session.prompt("delegate NAME=task AGENT=tester FORK=reader second");
		assert.match(contentText(fork.result.content), /child done; users=\["AGENT=tester second"\]/);
		assert.equal(fork.result.details.model, "fake/alternate", "the source's model is kept, for its cache");
		assert.notEqual(fork.result.details.sessionFile, reader.result.details.sessionFile);

		const original = await session.prompt("delegate NAME=reader third");
		assert.match(contentText(original.result.content), /child done; users=\["third"\]/);

		const taken = await session.prompt("delegate NAME=task FORK=reader fourth");
		assert.match(contentText(taken.result.content), /"task" already exists; omit `fork`/);
		const missing = await session.prompt("delegate NAME=other FORK=nobody fifth");
		assert.match(contentText(missing.result.content), /No finished subagent "nobody" to fork from/);
	} finally {
		await session.close();
	}
});
