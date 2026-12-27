import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, test } from "node:test";
import { type JsonEvent, makeSandbox, RpcSession, type Sandbox } from "./harness.ts";

let sandbox: Sandbox;
before(() => {
	sandbox = makeSandbox({ defer: true });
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

async function result(session: RpcSession, index: number, timeoutMs = 30_000): Promise<{ text: string; details: any }> {
	await session.waitFor(() => session.events.filter(isResult).length > index, timeoutMs);
	const event = session.events.filter(isResult)[index];
	await session.waitFor(() => session.events.slice(session.events.indexOf(event)).some((e) => e.type === "agent_settled"));
	const { message } = event;
	return { text: contentText(message.content), details: message.details };
}

const readProc = (pid: number, name: string) => {
	try {
		return fs.readFileSync(`/proc/${pid}/${name}`, "utf8");
	} catch {
		return "";
	}
};

function procsByMarker(marker: string): number[] {
	const pids: number[] = [];
	for (const entry of fs.readdirSync("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		const pid = Number(entry);
		if (pid === process.pid) continue;
		if (readProc(pid, "cmdline").includes(marker)) pids.push(pid);
	}
	return pids;
}

function ppid(pid: number): number {
	const stat = readProc(pid, "stat");
	const rest = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
	return Number(rest[1]);
}

async function waitUntil(check: () => boolean, timeoutMs: number, label: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

async function markedPair(marker: string): Promise<{ bash: number; all: number[] }> {
	let bash = -1;
	await waitUntil(
		() => {
			const all = procsByMarker(marker);
			bash = all.find((pid) => readProc(pid, "comm").trim() === "bash") ?? -1;
			return all.length >= 2 && bash !== -1;
		},
		10_000,
		`marked bash and node for ${marker}`,
	);
	return { bash, all: procsByMarker(marker) };
}

function killMarked(marker: string): void {
	for (const pid of procsByMarker(marker)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	}
}

test("a crashed child's marked command is killed", async () => {
	const marker = `no-orphans-crash-${process.pid}-${Date.now()}`;
	const file = path.join(sandbox.cwd, `${marker}.txt`);
	const session = new RpcSession(sandbox);
	try {
		const turn = session.prompt(`delegate CMD_MARK=${marker} CMD_FILE=${file}`);
		const { bash } = await markedPair(marker);
		process.kill(ppid(bash), "SIGKILL");
		const end = await turn;
		assert.equal(end.result.details.status, "error");
		await waitUntil(() => procsByMarker(marker).length === 0, 10_000, "marked processes to exit");
		assert.deepEqual(procsByMarker(marker), []);
		assert.equal(fs.existsSync(file), false);
	} finally {
		killMarked(marker);
		await session.close();
	}
});

test("a stuck child's marked command is killed after stop", async () => {
	const marker = `no-orphans-stuck-${process.pid}-${Date.now()}`;
	const file = path.join(sandbox.cwd, `${marker}.txt`);
	const session = new RpcSession(sandbox);
	try {
		const deferred = await session.prompt(`delegate DEFER NAME=stuck CMD_MARK=${marker} CMD_FILE=${file} BLOCK`);
		assert.equal(deferred.result.details.status, "running");
		await markedPair(marker);
		await new Promise((resolve) => setTimeout(resolve, 350));
		await script(session, 'await agent.get("stuck").stop();');
		const res = await result(session, 0);
		assert.equal(res.details.status, "stopped");
		await waitUntil(() => procsByMarker(marker).length === 0, 10_000, "marked processes to exit");
		assert.deepEqual(procsByMarker(marker), []);
		assert.equal(fs.existsSync(file), false);
	} finally {
		killMarked(marker);
		await session.close();
	}
});

test("a server started by a run that ended well is still alive", async () => {
	const marker = `no-orphans-server-${process.pid}-${Date.now()}`;
	const session = new RpcSession(sandbox);
	try {
		const end = await session.prompt(`delegate START_SERVER=${marker}`);
		assert.equal(end.result.details.status, "done");
		await waitUntil(() => procsByMarker(marker).length === 1, 2_000, "marked server to start");
		assert.equal(procsByMarker(marker).length, 1);
	} finally {
		killMarked(marker);
		await session.close();
	}
});

test("another run's command with another value is still alive", async () => {
	const keeper = `no-orphans-keeper-${process.pid}-${Date.now()}`;
	const doomed = `no-orphans-doomed-${process.pid}-${Date.now()}`;
	const fileA = path.join(sandbox.cwd, `${keeper}.txt`);
	const fileB = path.join(sandbox.cwd, `${doomed}.txt`);
	const session = new RpcSession(sandbox);
	try {
		await session.prompt(`delegate DEFER NAME=keeper CMD_MARK=${keeper} CMD_FILE=${fileA}`);
		await session.prompt(`delegate DEFER NAME=doomed CMD_MARK=${doomed} CMD_FILE=${fileB}`);
		await markedPair(keeper);
		const { bash } = await markedPair(doomed);
		process.kill(ppid(bash), "SIGKILL");
		const res = await result(session, 0);
		assert.equal(res.details.status, "error");
		await waitUntil(() => procsByMarker(doomed).length === 0, 10_000, "doomed processes to exit");
		assert.deepEqual(procsByMarker(doomed), []);
		assert.ok(procsByMarker(keeper).length >= 2);
	} finally {
		killMarked(keeper);
		killMarked(doomed);
		await session.close();
	}
});
