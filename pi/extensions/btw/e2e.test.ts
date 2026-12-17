import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildSideSession } from "./fork.ts";
import { type BtwInfo, ENTRY_TYPE } from "./guard.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const hasPi = spawnSync("pi", ["--version"], { stdio: "ignore" }).status === 0;

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

interface JsonEvent {
	type: string;
	[key: string]: any;
}

// A throwaway agent dir loads only btw and the fake model, so the user's config, sessions and
// extensions are never touched; RPC lets the test answer the /btw promote confirm itself.
class Pi {
	readonly events: JsonEvent[] = [];
	private readonly proc: ChildProcess;
	private waiters: { match: (e: JsonEvent) => boolean; resolve: (e: JsonEvent) => void }[] = [];
	private nextId = 0;

	constructor(env: NodeJS.ProcessEnv, cwd: string, sessionArgs: string[]) {
		const args = ["--mode", "rpc", ...sessionArgs, "-nc", "-ns", "-np", "--model", "fake/btw"];
		this.proc = spawn("pi", args, { cwd, env, stdio: ["pipe", "pipe", "inherit"] });
		let buffer = "";
		this.proc.stdout?.on("data", (chunk) => {
			buffer += chunk;
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) if (line.trim()) this.dispatch(JSON.parse(line));
		});
	}

	private dispatch(event: JsonEvent): void {
		this.events.push(event);
		const ready = this.waiters.filter((w) => w.match(event));
		this.waiters = this.waiters.filter((w) => !ready.includes(w));
		for (const waiter of ready) waiter.resolve(event);
	}

	waitFor(match: (e: JsonEvent) => boolean, from = 0): Promise<JsonEvent> {
		const seen = this.events.slice(from).find(match);
		if (seen) return Promise.resolve(seen);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`timed out (${this.events.length} events seen)`)), 30_000);
			this.waiters.push({ match, resolve: (e) => (clearTimeout(timer), resolve(e)) });
		});
	}

	send(command: Record<string, unknown>): Promise<JsonEvent> {
		const id = `t${++this.nextId}`;
		const response = this.waitFor((e) => e.type === "response" && e.id === id);
		this.proc.stdin?.write(`${JSON.stringify({ ...command, id })}\n`);
		return response;
	}

	async tool(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
		const from = this.events.length;
		await this.send({ type: "prompt", message: `TOOL ${name} ${JSON.stringify(args)}` });
		await this.waitFor((e) => e.type === "agent_settled", from);
		const end = this.events.slice(from).find((e) => e.type === "tool_execution_end" && e.toolName === name);
		assert.ok(end, `no ${name} call ran`);
		const text = (end.result?.content ?? []).map((part: { text?: string }) => part.text ?? "").join("");
		return { isError: end.isError === true, text };
	}

	async section(): Promise<string> {
		const from = this.events.length;
		await this.send({ type: "prompt", message: "which section?" });
		await this.waitFor((e) => e.type === "agent_settled", from);
		const end = this.events.slice(from).findLast((e) => e.type === "message_end" && e.message.role === "assistant");
		return end?.message.content.map((part: { text?: string }) => part.text ?? "").join("") ?? "";
	}

	async promote(answer: boolean): Promise<string[]> {
		const from = this.events.length;
		const done = this.send({ type: "prompt", message: "/btw promote" });
		const confirm = await this.waitFor((e) => e.type === "extension_ui_request" && e.method === "confirm", from);
		this.proc.stdin?.write(`${JSON.stringify({ type: "extension_ui_response", id: confirm.id, confirmed: answer })}\n`);
		await done;
		return this.events
			.slice(from)
			.filter((e) => e.type === "extension_ui_request" && e.method === "notify")
			.map((e) => e.message);
	}

	close(): Promise<void> {
		return new Promise((resolve) => {
			this.proc.on("close", () => resolve());
			this.proc.stdin?.end();
		});
	}
}

function message(id: string, parentId: string | null, role: "user" | "assistant", text: string) {
	const assistant = {
		api: "fake-btw",
		provider: "fake",
		model: "btw",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
	};
	const body = { role, content: [{ type: "text", text }], timestamp: Date.now(), ...(role === "assistant" ? assistant : {}) };
	return { type: "message", id, parentId, timestamp: new Date().toISOString(), message: body };
}

function setup() {
	const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "btw-e2e-")));
	const agentDir = path.join(root, "agent");
	mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
	symlinkSync(here, path.join(agentDir, "extensions", "btw"));
	symlinkSync(path.join(here, "e2e-provider.ts"), path.join(agentDir, "extensions", "e2e-provider.ts"));
	const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", XDG_RUNTIME_DIR: root };
	for (const key of Object.keys(env)) if (key === "PI_CODING_AGENT" || key.startsWith("PI_BTW_")) delete env[key];

	const origin = path.join(root, "origin");
	git(root, "init", "-q", "-b", "main", origin);
	git(origin, "config", "user.email", "t@t");
	git(origin, "config", "user.name", "t");
	writeFileSync(path.join(origin, "a.txt"), "one\n");
	git(origin, "add", "-A");
	git(origin, "commit", "-qm", "init");
	writeFileSync(path.join(origin, "wip.txt"), "the main agent's uncommitted work\n");
	const worktree = path.join(root, "origin-side");
	git(origin, "worktree", "add", "-q", "-b", "tester/side", worktree);

	// The session as users end up with it: forked by hand into a worktree after a reboot wiped the
	// snapshot, so its only btw marker still describes the sandbox.
	const info: BtwInfo = { origin, root: path.join(root, "pi-btw", "origin-gone"), createdAt: "t0", head: git(origin, "rev-parse", "HEAD"), branch: "main" };
	const branch = [message("u1", null, "user", "why is replay slow?"), message("a1", "u1", "assistant", "the counter write commits first")];
	const side = buildSideSession({ branch, cwd: worktree, parentSession: undefined, info, name: "btw: why is replay slow?" });
	const sessionFile = path.join(root, side.fileName);
	writeFileSync(sessionFile, side.content);
	return { root, env, origin, worktree, sessionFile };
}

const originState = (origin: string) => ({
	head: git(origin, "rev-parse", "HEAD"),
	status: git(origin, "status", "--porcelain=v1"),
	a: readFileSync(path.join(origin, "a.txt"), "utf8"),
});

test("a side session moved to its own worktree: read-only until /btw promote, then fully usable there, also after resuming", { skip: !hasPi }, async () => {
	const s = setup();
	try {
		await transitionAndResume(s);
	} finally {
		rmSync(s.root, { recursive: true, force: true });
	}
});

async function transitionAndResume(s: ReturnType<typeof setup>): Promise<void> {
	const before = originState(s.origin);
	let pi = new Pi(s.env, s.worktree, ["--session", s.sessionFile]);
	try {
		let r = await pi.tool("bash", { command: "git status --short --branch" });
		assert.equal(r.isError, true);
		assert.match(r.text, /outside its sandbox.*run \/btw promote there/s);
		r = await pi.tool("write", { path: "fix.txt", content: "fixed\n" });
		assert.equal(r.isError, true);
		assert.equal(existsSync(path.join(s.worktree, "fix.txt")), false);
		assert.equal(await pi.section(), "section=unsandboxed");

		assert.deepEqual(await pi.promote(false), ["btw: not promoted; tools stay read-only"]);
		assert.equal((await pi.tool("bash", { command: "true" })).isError, true);

		const notes = await pi.promote(true);
		assert.match(notes.join("\n"), new RegExp(`promoted to ${s.worktree} \\(tester/side\\)`));
		const appended = pi.events.find((e) => e.type === "entry_appended" && e.entry.customType === ENTRY_TYPE);
		assert.equal(appended?.entry.data.promoted.worktree, s.worktree);

		r = await pi.tool("bash", { command: "git status --short --branch" });
		assert.equal(r.isError, false, r.text);
		assert.match(r.text, /## tester\/side/);
		r = await pi.tool("write", { path: "fix.txt", content: "fixed\n" });
		assert.equal(r.isError, false, r.text);
		assert.equal(readFileSync(path.join(s.worktree, "fix.txt"), "utf8"), "fixed\n");
		r = await pi.tool("edit", { path: path.join(s.origin, "a.txt"), edits: [{ oldText: "one", newText: "two" }] });
		assert.equal(r.isError, true);
		assert.match(r.text, new RegExp(`Your copy of this file is ${s.worktree}/a\\.txt`));
		assert.equal(await pi.section(), "section=promoted");
	} finally {
		await pi.close();
	}

	pi = new Pi(s.env, s.worktree, ["--session", s.sessionFile]);
	try {
		let r = await pi.tool("edit", { path: "fix.txt", edits: [{ oldText: "fixed", newText: "fixed again" }] });
		assert.equal(r.isError, false, r.text);
		assert.equal(readFileSync(path.join(s.worktree, "fix.txt"), "utf8"), "fixed again\n");
		r = await pi.tool("bash", { command: "git add -A && git commit -qm fix && git log -1 --format=%s" });
		assert.equal(r.isError, false, r.text);
		assert.equal(r.text.trim(), "fix");
		const { data } = await pi.send({ type: "get_messages" });
		const texts = data.messages.map((m: { content: unknown }) => JSON.stringify(m.content)).join("\n");
		assert.match(texts, /why is replay slow\?/);
		assert.match(texts, /the counter write commits first/);
		assert.equal(await pi.section(), "section=promoted");
	} finally {
		await pi.close();
	}

	pi = new Pi(s.env, s.origin, ["--fork", s.sessionFile]);
	try {
		const r = await pi.tool("bash", { command: "git status" });
		assert.equal(r.isError, true);
		assert.match(r.text, new RegExp(`must be resumed from ${s.worktree}, where it was promoted`));
	} finally {
		await pi.close();
	}
	assert.deepEqual(originState(s.origin), before);
}
