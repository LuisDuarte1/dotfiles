import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, test } from "node:test";
import { type JsonEvent, isSubagentEnd, makeSandbox, RpcSession, type Sandbox } from "./harness.ts";

let sandbox: Sandbox;
before(() => {
	sandbox = makeSandbox({ transports: true, defer: true });
});
after(() => sandbox.cleanup());

const text = (end: { result: { content: { text: string }[] } }) => end.result.content[0].text;

const isResult = (e: JsonEvent) => e.type === "message_end" && e.message.role === "custom" && e.message.customType === "subagent-result";
const isScriptEnd = (e: JsonEvent) => e.type === "tool_execution_end" && e.toolName === "codemode" && !e.parentToolCallId;
const contentText = (content: string | { text?: string }[]) => (typeof content === "string" ? content : content.map((part) => part.text ?? "").join(""));

async function script(session: RpcSession, code: string): Promise<string> {
	const seen = session.events.filter(isScriptEnd).length;
	await session.prompt(`script:${code}`);
	return contentText(session.events.filter(isScriptEnd)[seen].result.content);
}

async function result(session: RpcSession, index: number, timeoutMs = 30_000): Promise<{ text: string; details: any }> {
	await session.waitFor(() => session.events.filter(isResult).length > index, timeoutMs);
	const event = session.events.filter(isResult)[index];
	await session.waitFor(() => session.events.slice(session.events.indexOf(event)).some((e) => e.type === "agent_settled"));
	const { message } = event;
	return { text: contentText(message.content), details: message.details };
}

async function waitForFile(file: string, timeoutMs = 30_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!fs.existsSync(file)) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${file}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

test("a transport fills its defaults and the result says where the run went", async () => {
	const session = new RpcSession(sandbox);
	try {
		const end = await session.prompt("delegate VIA=remote:{} first");
		assert.equal(text(end), "child done; users=[]\n\n[remote · run 1 in work]");
		assert.deepEqual(end.result.details.transport, { param: "remote", value: { ws: "work", run: 1 } });
		assert.equal(end.result.details.agent, "tester @work");
	} finally {
		await session.close();
	}
});

test("a named subagent keeps its transport, which derives each follow-up from the last run", async () => {
	const session = new RpcSession(sandbox);
	try {
		const first = await session.prompt("delegate NAME=scout VIA=remote:{} first");
		assert.equal(text(first), 'child done; users=[]\n\n[subagent "scout" · new]\n[remote · run 1 in work]');

		const second = await session.prompt("delegate NAME=scout second");
		assert.equal(text(second), 'child done; users=["second"]\n\n[subagent "scout" · continued, prompt 2]\n[remote · run 2 in work]');
		assert.deepEqual(second.result.details.transport, { param: "remote", value: { ws: "work", run: 2, from: 1 } });

		const again = await session.prompt("delegate NAME=scout VIA=remote:{} third");
		assert.match(text(again), /\[remote · run 3 in work\]$/, "repeating the transport on a follow-up continues it");

		const moved = await session.prompt('delegate NAME=scout VIA=remote:{"ws":"other"} fourth');
		assert.match(text(moved), /runs in work, not other/);
	} finally {
		await session.close();
	}
});

test("a named subagent cannot switch between local and a transport, or use one that cannot continue", async () => {
	const session = new RpcSession(sandbox);
	try {
		const bare = await session.prompt("delegate NAME=bare VIA=plain:{} first");
		assert.match(text(bare), /^`name` cannot be combined with `plain` yet\./);

		await session.prompt("delegate NAME=away VIA=remote:{} first");
		const plain = await session.prompt("delegate NAME=away VIA=plain:{} second");
		assert.match(text(plain), /^`name` cannot be combined with `plain` yet\./);

		const conflict = await session.prompt("delegate LOCAL VIA=remote:{} first");
		assert.match(text(conflict), /^`local` cannot be combined with `remote`\./);

		const many = await session.prompt("delegate VIA=remote:{} VIA=other:{} first");
		assert.match(text(many), /^Pass at most one transport, not `remote` and `other`\./);

		await session.prompt("delegate NAME=here first");
		const unseeded = await session.prompt("delegate NAME=here VIA=unseeded:{} second");
		assert.match(text(unseeded), /^`unseeded` cannot start from a session file, so subagent "here" cannot switch to it\./);

		const forked = await session.prompt("delegate FORK=here VIA=unseeded:{} second");
		assert.match(text(forked), /^`unseeded` cannot start from a session file, so `fork` cannot target it\./);
	} finally {
		await session.close();
	}
});

test("a fork works across local and transports, keeps model and tools, and leaves the source untouched", async () => {
	const session = new RpcSession(sandbox);
	const log = path.join(sandbox.agentDir, "fork-transport.jsonl");
	try {
		const loc = await session.prompt("delegate NAME=loc MODEL=fake/alternate TOOLS=read DECLARED");
		const locFile: string = loc.result.details.sessionFile;
		const locBefore = fs.readFileSync(locFile, "utf-8");
		assert.equal(text(loc), 'declared: read\n\n[subagent "loc" · new]');

		const rem = await session.prompt(`delegate NAME=rem FORK=loc VIA=remote:{"logFile":${JSON.stringify(log)}} second`);
		assert.match(text(rem), /child done; users=\["second"\]/);
		assert.equal(rem.result.details.model, "fake/alternate");
		assert.notEqual(rem.result.details.sessionFile, locFile);
		assert.match(fs.readFileSync(rem.result.details.sessionFile, "utf-8"), /declared: read/);
		assert.equal(fs.readFileSync(locFile, "utf-8"), locBefore);
		let entries = fs.readFileSync(log, "utf-8").trim().split("\n").map((line) => JSON.parse(line));
		assert.equal(entries[0].fromFile, locFile);
		assert.equal(entries[0].from, undefined);
		assert.equal(entries[0].model, "fake/alternate");
		assert.deepEqual(entries[0].tools, ["read"]);

		const remTools = await session.prompt("delegate NAME=rem DECLARED");
		assert.equal(text(remTools), 'declared: read\n\n[subagent "rem" · continued, prompt 2]\n[remote · run 2 in work]');
		entries = fs.readFileSync(log, "utf-8").trim().split("\n").map((line) => JSON.parse(line));
		assert.equal(entries[1].from, 1);
		assert.equal(entries[1].fromFile, undefined);

		const remFile: string = remTools.result.details.sessionFile;
		const remBefore = fs.readFileSync(remFile, "utf-8");
		const back = await session.prompt("delegate NAME=back FORK=rem third");
		assert.match(text(back), /child done; users=\["second","DECLARED","third"\]/);
		assert.equal(back.result.details.model, "fake/alternate");
		assert.equal(back.result.details.transport, undefined);
		assert.equal(fs.readFileSync(remFile, "utf-8"), remBefore);
		const backTools = await session.prompt("delegate NAME=back DECLARED");
		assert.match(text(backTools), /declared: read/);

		const rem2 = await session.prompt(`delegate NAME=rem2 FORK=rem VIA=remote:{"logFile":${JSON.stringify(log)}} fourth`);
		assert.match(text(rem2), /child done; users=\["second","DECLARED","fourth"\]/);
		assert.equal(rem2.result.details.model, "fake/alternate");
		assert.equal(fs.readFileSync(remFile, "utf-8"), remBefore);
		entries = fs.readFileSync(log, "utf-8").trim().split("\n").map((line) => JSON.parse(line));
		assert.equal(entries.at(-1).fromFile, remFile);
		assert.equal(entries.at(-1).from, undefined);

		const original = await session.prompt("delegate NAME=loc fifth");
		assert.doesNotMatch(text(original), /second/);

		const blind = await session.prompt('delegate NAME=blind VIA=remote:{"noSessionFile":true} first');
		assert.equal(blind.result.details.status, "done");
		const bad = await session.prompt("delegate NAME=bad FORK=blind second");
		assert.match(text(bad), /^Subagent "blind" has no local session file to fork from\./);
	} finally {
		await session.close();
	}
});

test("a named subagent can switch between local and transports and keeps its history, model, and tools", async () => {
	const session = new RpcSession(sandbox);
	const log = path.join(sandbox.agentDir, "switch-transport.jsonl");
	const sub = path.join(sandbox.cwd, "sub");
	fs.mkdirSync(sub, { recursive: true });
	try {
		const first = await session.prompt("delegate NAME=traveler MODEL=fake/alternate TOOLS=read first");
		const localFile1: string = first.result.details.sessionFile;
		const localBefore = fs.readFileSync(localFile1, "utf-8");

		const remote = await session.prompt(`delegate NAME=traveler VIA=remote:{"logFile":${JSON.stringify(log)}} second`);
		assert.equal(text(remote), 'child done; users=["second"]\n\n[subagent "traveler" · continued, prompt 2]\n[remote · run 1 in work]');
		assert.equal(remote.result.details.model, "fake/alternate");
		assert.equal(fs.readFileSync(localFile1, "utf-8"), localBefore);
		let entries = fs.readFileSync(log, "utf-8").trim().split("\n").map((line) => JSON.parse(line));
		assert.equal(entries[0].fromFile, localFile1);
		assert.equal(entries[0].from, undefined);

		const follow = await session.prompt("delegate NAME=traveler third");
		assert.equal(text(follow), 'child done; users=["second","third"]\n\n[subagent "traveler" · continued, prompt 3]\n[remote · run 2 in work]');
		entries = fs.readFileSync(log, "utf-8").trim().split("\n").map((line) => JSON.parse(line));
		assert.equal(entries[1].from, 1);
		assert.equal(entries[1].fromFile, undefined);
		const remoteFile: string = follow.result.details.sessionFile;
		const remoteBefore = fs.readFileSync(remoteFile, "utf-8");

		const other = await session.prompt("delegate NAME=traveler VIA=other:{} fourth");
		assert.equal(text(other), 'child done; users=["second","third","fourth"]\n\n[subagent "traveler" · continued, prompt 4]\n[other · run 1 in work]');
		assert.equal(fs.readFileSync(remoteFile, "utf-8"), remoteBefore);

		const local = await session.prompt(`delegate NAME=traveler LOCAL CWD=${sub} PWD`);
		assert.equal(text(local), `pwd=${sub}; users=["first","second","third","fourth","PWD"]\n\n[subagent "traveler" · continued, prompt 5]`);
		assert.equal(local.result.details.transport, undefined);
		assert.equal(local.result.details.model, "fake/alternate");
		const localFile2: string = local.result.details.sessionFile;

		const stayed = await session.prompt("delegate NAME=traveler DECLARED");
		assert.equal(text(stayed), 'declared: read\n\n[subagent "traveler" · continued, prompt 6]');
		assert.equal(stayed.result.details.sessionFile, localFile2);
	} finally {
		await session.close();
	}
});

test("continuing a named subagent whose session file is gone or missing fails before starting a child, both locally and on a transport", async () => {
	const session = new RpcSession(sandbox);
	try {
		const goneLocal = await session.prompt("delegate NAME=gone-local first");
		const goneLocalFile: string = goneLocal.result.details.sessionFile;
		fs.unlinkSync(goneLocalFile);
		const goneLocalText = /Subagent "gone-local" cannot continue because its session file is gone; use another name to start a new one\./;
		const localRetry = await session.prompt("delegate NAME=gone-local second");
		assert.match(text(localRetry), goneLocalText);
		assert.equal(localRetry.result.details?.runId, undefined);
		const localRemote = await session.prompt("delegate NAME=gone-local VIA=remote:{} second");
		assert.match(text(localRemote), goneLocalText);
		assert.equal(localRemote.result.details?.runId, undefined);
		const localFork = await session.prompt("delegate NAME=new-fork FORK=gone-local second");
		assert.match(text(localFork), /Subagent "gone-local" has no local session file to fork from\./);
		assert.equal(localFork.result.details?.runId, undefined);

		const goneRemote = await session.prompt("delegate NAME=gone-remote VIA=remote:{} first");
		const goneRemoteFile: string = goneRemote.result.details.sessionFile;
		fs.unlinkSync(goneRemoteFile);
		const goneRemoteText = /Subagent "gone-remote" cannot continue because its session file is gone; use another name to start a new one\./;
		const remoteRetry = await session.prompt("delegate NAME=gone-remote second");
		assert.match(text(remoteRetry), goneRemoteText);
		assert.equal(remoteRetry.result.details?.runId, undefined);
		const remoteLocal = await session.prompt("delegate NAME=gone-remote LOCAL second");
		assert.match(text(remoteLocal), goneRemoteText);
		assert.equal(remoteLocal.result.details?.runId, undefined);

		await session.prompt('delegate NAME=blind VIA=remote:{"noSessionFile":true} first');
		const blindText = /Subagent "blind" cannot continue because it has no local session file; use another name to start a new one\./;
		const blindRetry = await session.prompt("delegate NAME=blind second");
		assert.match(text(blindRetry), blindText);
		assert.equal(blindRetry.result.details?.runId, undefined);
		const blindLocal = await session.prompt("delegate NAME=blind LOCAL second");
		assert.match(text(blindLocal), blindText);
		assert.equal(blindLocal.result.details?.runId, undefined);
		const blindOther = await session.prompt("delegate NAME=blind VIA=other:{} second");
		assert.match(text(blindOther), blindText);
		assert.equal(blindOther.result.details?.runId, undefined);
	} finally {
		await session.close();
	}
});

test("cwd runs local and transport subagents in that directory and refuses a missing one", async () => {
	const other = path.join(sandbox.cwd, "other");
	fs.mkdirSync(other, { recursive: true });
	const session = new RpcSession(sandbox);
	try {
		const absolute = await session.prompt(`delegate CWD=${other} PWD`);
		assert.equal(text(absolute), `pwd=${other}; users=["PWD"]`);

		const relative = await session.prompt("delegate CWD=other PWD");
		assert.equal(text(relative), `pwd=${other}; users=["PWD"]`);

		const remote = await session.prompt(`delegate CWD=${other} VIA=remote:{} PWD`);
		assert.equal(text(remote), `pwd=${other}; users=["PWD"]\n\n[remote · run 1 in other]`);

		const missing = path.join(sandbox.cwd, "missing");
		const refused = await session.prompt(`delegate CWD=${missing} PWD`);
		assert.match(text(refused), new RegExp(`Working directory "${missing.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}" does not exist\\.`));
	} finally {
		await session.close();
	}
});

test("continuing a named local subagent with another cwd forks it there and keeps its history", async () => {
	const dirA = path.join(sandbox.cwd, "dir-a");
	const dirB = path.join(sandbox.cwd, "dir-b");
	fs.mkdirSync(dirA, { recursive: true });
	fs.mkdirSync(dirB, { recursive: true });
	const session = new RpcSession(sandbox);
	try {
		const first = await session.prompt(`delegate NAME=mover CWD=${dirA} alpha`);
		assert.equal(first.result.details.status, "done");

		const same = await session.prompt(`delegate NAME=mover CWD=${dirA} PWD`);
		assert.ok(text(same).startsWith(`pwd=${dirA}; users=["alpha","PWD"]`));
		assert.equal(same.result.details.sessionFile, first.result.details.sessionFile);

		const moved = await session.prompt(`delegate NAME=mover CWD=${dirB} PWD`);
		assert.ok(text(moved).startsWith(`pwd=${dirB}; users=["alpha","PWD","PWD"]`));
		assert.notEqual(moved.result.details.sessionFile, first.result.details.sessionFile);

		const stayed = await session.prompt("delegate NAME=mover PWD");
		assert.ok(text(stayed).startsWith(`pwd=${dirB}; users=["alpha","PWD","PWD","PWD"]`));
		assert.equal(stayed.result.details.sessionFile, moved.result.details.sessionFile);
	} finally {
		await session.close();
	}
});

test("finish runs after a done child, skips failed runs, and turns its error into a resumable run error", async () => {
	const dir = path.join(sandbox.cwd, "finish-dir");
	fs.mkdirSync(dir, { recursive: true });
	const session = new RpcSession(sandbox);
	try {
		const synced = await session.prompt(`delegate NAME=sync CWD=${dir} VIA=remote:{"touch":"synced.txt"} first`);
		assert.equal(synced.result.details.status, "done");
		assert.equal(fs.readFileSync(path.join(dir, "synced.txt"), "utf-8"), "brought back\n");

		const failed = await session.prompt(`delegate CWD=${dir} VIA=remote:{"touch":"never.txt"} FAIL`);
		assert.equal(failed.result.details.status, "error");
		assert.equal(fs.existsSync(path.join(dir, "never.txt")), false);

		const broken = await session.prompt(`delegate NAME=retry CWD=${dir} VIA=remote:{"failFinish":"pull-failed:disk-full"} first`);
		assert.equal(broken.result.details.status, "error");
		assert.match(text(broken), /^Subagent error: pull-failed:disk-full/);
		assert.equal(Boolean(broken.result.details.sessionFile), true);

		const resumed = await session.prompt(`delegate NAME=retry CWD=${dir} VIA=remote:{"touch":"after.txt"} second`);
		assert.equal(resumed.result.details.status, "done");
		assert.match(text(resumed), /users=\["second"\]/);
		assert.equal(fs.existsSync(path.join(dir, "after.txt")), true);
	} finally {
		await session.close();
	}
});

test("a stop or an abort ends a run whose finish never settles", async () => {
	const dir = path.join(sandbox.cwd, "hang-dir");
	fs.mkdirSync(dir, { recursive: true });

	const stopSession = new RpcSession(sandbox);
	try {
		const stopMarker = path.join(dir, "stop-marker");
		await stopSession.prompt(`delegate DEFER NAME=hanging VIA=remote:{"hangFinish":${JSON.stringify(stopMarker)}} first`);
		await waitForFile(stopMarker);
		await script(stopSession, 'await agent.get("hanging").stop();');
		const stopped = await result(stopSession, 0);
		assert.equal(stopped.details.status, "stopped");
		assert.match(stopped.text, /Stopped at your request/);
		assert.equal(fs.readFileSync(stopMarker, "utf-8"), "aborted");
	} finally {
		await stopSession.close();
	}

	const abortSession = new RpcSession(sandbox);
	try {
		const abortMarker = path.join(dir, "abort-marker");
		const ends = abortSession.events.filter(isSubagentEnd).length;
		const settled = abortSession.events.filter((e) => e.type === "agent_settled").length;
		await abortSession.send({
			type: "prompt",
			message: `delegate VIA=remote:{"hangFinish":${JSON.stringify(abortMarker)}} first`,
		});
		await waitForFile(abortMarker);
		await abortSession.send({ type: "abort" });
		await abortSession.waitFor(() => abortSession.events.filter((e) => e.type === "agent_settled").length > settled);
		const end = abortSession.events.filter(isSubagentEnd)[ends];
		assert.equal(end.result.details.status, "aborted");
		assert.match(text(end), /^Subagent aborted:/);
		assert.equal(fs.readFileSync(abortMarker, "utf-8"), "aborted");
	} finally {
		await abortSession.close();
	}
});
