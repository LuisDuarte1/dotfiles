import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type JsonEvent, makeSandbox, RpcSession, type Sandbox } from "../../subagent/test/harness.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..", "..");

let sandbox: Sandbox;
let sessions = 0;
before(() => {
	sandbox = makeSandbox({ defer: true });
	const link = (from: string, to: string) => {
		fs.rmSync(path.join(sandbox.agentDir, to), { force: true });
		fs.symlinkSync(from, path.join(sandbox.agentDir, to));
	};
	link(path.join(here, ".."), "extensions/orchestrator");
	link(path.join(here, "fake-provider.ts"), "extensions/fake-provider.ts");
	for (const role of ["reasoner", "implementer"]) link(path.join(root, "pi", "agents", `${role}.md`), `agents/${role}.md`);
	const settings = JSON.parse(fs.readFileSync(path.join(sandbox.agentDir, "settings.json"), "utf-8"));
	settings.compaction = { enabled: true, keepRecentTokens: 1 };
	fs.writeFileSync(path.join(sandbox.agentDir, "settings.json"), JSON.stringify(settings));
	fs.writeFileSync(path.join(sandbox.agentDir, "subagent.json"), JSON.stringify({ agentModels: { reasoner: "fake/reasoner", implementer: "fake/implementer" } }));
	Object.assign(sandbox.env, {
		XDG_CACHE_HOME: path.join(sandbox.agentDir, "cache"),
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.com",
		GIT_COMMITTER_NAME: "Test",
		GIT_COMMITTER_EMAIL: "test@example.com",
	});
	delete sandbox.env.PI_SUBAGENT_CHILD;
});
after(() => sandbox.cleanup());

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: sandbox.env, encoding: "utf-8", stdio: "pipe" }).trim();

// A repo with an origin and one worktree per task, configured unless a test wants to see what
// happens without a config.
function makeRepo(name: string, config: Record<string, unknown> | undefined = { check: "true", test: "grep -q change app.txt", measure: "echo 42 ms" }) {
	const dir = path.join(sandbox.cwd, name);
	const [origin, main] = [path.join(dir, `${name}.git`), path.join(dir, name)];
	fs.mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q", "--bare", "-b", "main", origin);
	git(dir, "clone", "-q", origin, main);
	git(main, "checkout", "-q", "-b", "main");
	fs.writeFileSync(path.join(main, "app.txt"), "start\n");
	git(main, "add", "-A");
	git(main, "commit", "-q", "-m", "start");
	git(main, "push", "-q", "origin", "main");
	const id = execFileSync(path.join(root, "bin", "orch-check"), ["--dir", main, "--repo-id"], { env: sandbox.env, encoding: "utf-8" }).trim();
	const file = path.join(sandbox.agentDir, "orchestrator.d", `${id}.json`);
	if (config) {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, JSON.stringify({ base: "origin/main", ...config }));
	}
	const worktree = (branch: string) => {
		git(main, "worktree", "add", "-q", "-b", branch, path.join(dir, branch), "origin/main");
		return path.join(dir, branch);
	};
	return { main, file, worktree, landed: (branch: string) => git(main, "ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0] };
}

const open = (cwd: string, env: NodeJS.ProcessEnv = {}, args?: string[]) =>
	new RpcSession({ ...sandbox, cwd, env: { ...sandbox.env, ...env } }, "fake/parent", args ?? ["--session-dir", path.join(sandbox.agentDir, `s${++sessions}`)]);
const contentText = (content: string | { text?: string }[]) => (typeof content === "string" ? content : content.map((part) => part.text ?? "").join(""));
const isCustom = (type: string) => (e: JsonEvent) => e.type === "message_end" && e.message.role === "custom" && e.message.customType === type;
const isTask = isCustom("orchestrator-task");
const replies = (session: RpcSession) => session.events.filter((e) => e.type === "message_end" && e.message.role === "assistant").map((e) => contentText(e.message.content));

async function command(session: RpcSession, message: string): Promise<string> {
	const isNotice = (e: JsonEvent) => e.type === "extension_ui_request" && e.method === "notify";
	const seen = session.events.filter(isNotice).length;
	await session.send({ type: "prompt", message });
	await session.waitFor(() => session.events.filter(isNotice).length > seen);
	return session.events.filter(isNotice)[seen].message;
}

async function say(session: RpcSession, message: string): Promise<string> {
	await session.prompt(message);
	return replies(session).at(-1) ?? "";
}

// The task's message starts a turn, and a prompt sent before that turn settles would only steer it.
// So this waits for the settle that follows the message.
async function taskMessage(session: RpcSession, index: number): Promise<{ text: string; details: any }> {
	await session.waitFor(() => session.events.filter(isTask).length > index, 60_000);
	const event = session.events.filter(isTask)[index];
	await session.waitFor(() => session.events.slice(session.events.indexOf(event)).some((e) => e.type === "agent_settled"));
	return { text: contentText(event.message.content), details: event.message.details };
}

const delegate = (args: Record<string, unknown>) => `delegate:${JSON.stringify(args)}`;

test("the command switches the rules and the tool on and off, and a restart keeps the mode", async () => {
	const { main } = makeRepo("mode");
	const dir = path.join(sandbox.agentDir, "mode-session");
	let session = open(main, {}, ["--session-dir", dir]);
	try {
		assert.match(await say(session, "system?"), /^rules=false delegate=false/);
		assert.equal(await command(session, "/orchestrator"), "Orchestrator mode is on.");
		assert.match(await say(session, "system?"), /^rules=true delegate=true/);
	} finally {
		await session.close();
	}
	session = open(main, {}, ["--session-dir", dir, "--continue"]);
	try {
		assert.match(await say(session, "system?"), /^rules=true delegate=true/);
		assert.match(await command(session, "/orchestrator status"), /^Orchestrator mode is on\.\nNo tasks yet\./);
		assert.equal(await command(session, "/orchestrator off"), "Orchestrator mode is off.");
		assert.match(await say(session, "system?"), /^rules=false delegate=false/);
	} finally {
		await session.close();
	}
});

test("a repo without a config starts a turn that sets it up, and delegate refuses until then", async () => {
	const { main, worktree, file } = makeRepo("bare", undefined);
	fs.rmSync(file, { force: true });
	const session = open(main);
	try {
		await command(session, "/orchestrator");
		const { text } = await taskMessage(session, 0);
		assert.ok(text.includes(`has no config yet: ${file}`) || text.includes("no config yet"), text);
		assert.match(await say(session, delegate({ name: "t", goal: "x", worktree: worktree("t") })), /cannot check or land anything/);
	} finally {
		await session.close();
	}
});

test("a goal stays in the system prompt until the user removes it, also across a restart and a compaction", async () => {
	const { main } = makeRepo("goal");
	const dir = path.join(sandbox.agentDir, "goal-session");
	let session = open(main, {}, ["--session-dir", dir]);
	try {
		assert.equal(await command(session, "/orchestrator goal beat QuickJS"), "The goal is set; it applies while orchestrator mode is on.");
		assert.match(await say(session, "goal?"), /^goal=none/);
		await command(session, "/orchestrator");
		assert.match(await say(session, "goal?"), /^goal=beat QuickJS/);
		assert.match(await command(session, "/orchestrator status"), /\nGoal: beat QuickJS\n/);
	} finally {
		await session.close();
	}
	session = open(main, { PI_ORCHESTRATOR_COMPACT_AT: "50" }, ["--session-dir", dir, "--continue"]);
	try {
		await say(session, "hello");
		await session.waitFor((e) => e.type === "compaction_end");
		assert.match(await say(session, "goal?"), /^goal=beat QuickJS/);
		await session.waitFor(() => session.events.filter((e) => e.type === "compaction_end").length > 1);
		assert.equal(await command(session, "/orchestrator goal clear"), "The goal is removed.");
		assert.match(await say(session, "goal?"), /^goal=none/);
	} finally {
		await session.close();
	}
});

test("the session's rules reach the orchestrator and the agents of a task", async () => {
	const { main, worktree } = makeRepo("rules");
	const session = open(main);
	try {
		await command(session, "/orchestrator");
		const seen = await say(session, "files?");
		const file = /Rules: (\S+RULES\.md)/.exec(seen)?.[1];
		assert.ok(file, seen);
		fs.writeFileSync(file, "- never touch the parser\n");
		assert.match(await say(session, "files?"), /The session's rules now:\s+- never touch the parser/);
		await say(session, delegate({ name: "ruled", goal: "RULES REVIEW", worktree: worktree("ruled") }));
		assert.match((await taskMessage(session, 0)).text, /Goal of: RULES REVIEW knows: - never touch the parser/);
	} finally {
		await session.close();
	}
});

test("the starter watcher runs as the system prompt says, and wakes the session", async () => {
	const { main, worktree } = makeRepo("watched");
	const session = open(main);
	try {
		await command(session, "/orchestrator");
		await say(session, delegate({ name: "asks", goal: "REVIEW", worktree: worktree("asks") }));
		await taskMessage(session, 0);
		const start = /```js\n([^]*?)\n```/.exec(await say(session, "files?"))?.[1];
		assert.ok(start);
		await say(session, `script:${start.replace("{ atLeast: 5 }", "{ waiting: 1 }")}`);
		await session.waitFor(() => session.events.some(isCustom("codemode-result")), 60_000);
		assert.match(contentText(session.events.find(isCustom("codemode-result"))?.message.content), /task asks has been waiting \d+ min for you \(review\)\n\nThe watcher has ended/);
	} finally {
		await session.close();
	}
});

test("a task with two commits lands both, each with its own message", async () => {
	const { main, worktree, landed } = makeRepo("commits");
	const session = open(main);
	try {
		await command(session, "/orchestrator");
		const dir = worktree("two");
		await say(session, delegate({ name: "two", goal: "TWICE", worktree: dir }));
		const { text, details } = await taskMessage(session, 0);
		assert.equal(details.status, "landed", text);
		assert.deepEqual(git(dir, "log", "--format=%s", "-3").split("\n"), ["app: second", "app: change it", "start"]);
		assert.match(text, /Its commits:\n- [0-9a-f]+ app: change it\n- [0-9a-f]+ app: second/);
		assert.match(text, /saw 2 commits and both changes/);
		assert.equal(landed("two"), git(dir, "rev-parse", "HEAD"));
	} finally {
		await session.close();
	}
});

test("a delegated change lands, and one message tells the orchestrator", async () => {
	const { main, worktree, landed } = makeRepo("lands");
	const session = open(main);
	try {
		await command(session, "/orchestrator");
		const dir = worktree("speed");
		assert.match(await say(session, delegate({ name: "speed", goal: "make it fast", worktree: dir })), /^saw: Started "speed" at the spec step/);
		const { text, details } = await taskMessage(session, 0);
		assert.equal(details.status, "landed", text);
		assert.match(text, /^Task "speed" landed as [0-9a-f]+: app: change it[^]*saw the measurement[^]*check passed[^]*test passed[^]*measure passed[^]*1 spec, \$0\.0[45]\.[^]*- add a hit counter$/);
		assert.equal(landed("speed"), git(dir, "rev-parse", "HEAD"));
		assert.equal(git(dir, "log", "-1", "--format=%B"), "app: change it\n\nBecause.");
		assert.equal(session.events.filter(isTask).length, 1);
		const spent = session.events.filter((e) => e.type === "entry_appended" && e.entry?.kind === "subagent");
		assert.equal(spent.length, 3, "each agent run counts towards the session's cost");
	} finally {
		await session.close();
	}
});

test("a review and a question both pause the task until the orchestrator continues it", async () => {
	const { main, worktree, landed } = makeRepo("pauses");
	const session = open(main);
	try {
		await command(session, "/orchestrator");
		await say(session, delegate({ name: "api", goal: "REVIEW ASK", worktree: worktree("api") }));
		assert.match((await taskMessage(session, 0)).text, /waits for your review of its spec: public API/);
		assert.match(await say(session, 'script:return (await tools.tasks({})).tasks;'), /"status":\s*"waiting"[^]*"waitingFor":\s*"review"/);
		await say(session, delegate({ name: "api", accept: true }));
		assert.match((await taskMessage(session, 1)).text, /the reasoner cannot decide\.\n\nThere is no hit rate\./);
		assert.equal(landed("api"), "");
		await say(session, delegate({ name: "api", answer: "it is 93%" }));
		assert.equal((await taskMessage(session, 2)).details.status, "landed");
		assert.notEqual(landed("api"), "");
	} finally {
		await session.close();
	}
});

test("a reasoner that forks from a reader starts with what it read", async () => {
	const { main, worktree } = makeRepo("forks");
	const session = open(main);
	try {
		await command(session, "/orchestrator");
		await say(session, `subagent:${JSON.stringify({ name: "reader", agent: "reasoner", task: "read the parser" })}`);
		await say(session, delegate({ name: "one", goal: "REVIEW", worktree: worktree("one"), from: "reader" }));
		assert.match((await taskMessage(session, 0)).text, /Goal of: REVIEW \(2 prompts\)/);
	} finally {
		await session.close();
	}
});

test("a running task can be watched and stopped, and goes on from its step", async () => {
	const { main, worktree, landed } = makeRepo("stops");
	const session = open(main);
	try {
		await command(session, "/orchestrator");
		const dir = worktree("slow");
		await say(session, delegate({ name: "slow", goal: "SLOW", worktree: dir }));
		await session.waitFor(() => session.events.some((e) => e.type === "extension_ui_request" && e.method === "setStatus" && /1 task$/.test(e.statusText ?? "")));
		let seen = "";
		for (let i = 0; i < 50 && !seen.includes("sleep 30"); i++) {
			seen = await say(session, 'script:const t = (await tools.tasks({})).tasks[0]; return { t, a: t.agent ? await agent.get(t.agent).look() : null };');
		}
		assert.match(seen, /"step":\s*"build"[^]*"agent":\s*"slow-impl"[^]*sleep 30/);
		assert.match(await say(session, delegate({ name: "other", goal: "x", worktree: dir })), /already works in/);
		await say(session, 'script:await agent.get("slow-impl").stop();');
		const { text } = await taskMessage(session, 0);
		assert.match(text, /^Task "slow" stopped during the build step\.\n\nThe implementer was stopped/);

		await say(session, delegate({ name: "slow" }));
		assert.equal((await taskMessage(session, 1)).details.status, "landed");
		assert.notEqual(landed("slow"), "");
	} finally {
		await session.close();
	}
});

test("a task goes on across a /reload", async () => {
	const { main, worktree } = makeRepo("reloads", { check: "sleep 3" });
	const session = open(main);
	try {
		await command(session, "/orchestrator");
		await say(session, delegate({ name: "live", goal: "x", worktree: worktree("live") }));
		await session.send({ type: "prompt", message: "/test-reload" });
		const { details, text } = await taskMessage(session, 0);
		assert.equal(details.status, "landed", text);
		assert.match(await say(session, "system?"), /^rules=true/);
	} finally {
		await session.close();
	}
});

test("a task that a restart interrupted is announced and can be continued", async () => {
	const { main, worktree, landed } = makeRepo("restarts");
	const dir = path.join(sandbox.agentDir, "restart-session");
	let session = open(main, {}, ["--session-dir", dir]);
	try {
		await command(session, "/orchestrator");
		await say(session, delegate({ name: "cut", goal: "SLOW", worktree: worktree("cut") }));
		for (let i = 0; i < 50; i++) if ((await say(session, "script:return (await tools.tasks({})).tasks[0].agent;")).includes("cut-impl")) break;
	} finally {
		await session.close();
	}
	session = open(main, {}, ["--session-dir", dir, "--continue"]);
	try {
		assert.match(await say(session, "hello"), /These tasks were interrupted when pi ended[^]*- cut \(build step\)/);
		const before = session.events.filter(isTask).length;
		await say(session, delegate({ name: "cut" }));
		assert.equal((await taskMessage(session, before)).details.status, "landed");
		assert.notEqual(landed("cut"), "");
	} finally {
		await session.close();
	}
});

const DEFER = '// @options: {"defer": true}\n';

test("results that finish during a turn arrive together, in one turn", async () => {
	const { main } = makeRepo("together");
	const session = open(main);
	try {
		await command(session, "/orchestrator");
		for (const n of [1, 2, 3]) await say(session, `script:${DEFER}await tools.bash({ command: "sleep 2" }); return "result ${n}";`);
		const before = replies(session).length;
		await say(session, 'script:await tools.bash({ command: "sleep 4" }); return "slow";');
		await session.waitFor(() => session.events.filter(isCustom("codemode-result")).length === 3);
		await session.waitFor(() => replies(session).some((reply) => /result 3/.test(reply)));
		const after = replies(session).slice(before);
		assert.equal(after.length, 2, `one reply for the script call, one for all results: ${JSON.stringify(after)}`);
		assert.match(after[1], /result 1[^]*result 2[^]*result 3/);
	} finally {
		await session.close();
	}
});

test("above the limit it compacts between turns, and a result that arrives meanwhile is not lost", async () => {
	const { main } = makeRepo("compacts");
	const session = open(main, { PI_ORCHESTRATOR_COMPACT_AT: "50" });
	try {
		await command(session, "/orchestrator");
		const ends = () => session.events.filter((e) => e.type === "compaction_end");
		await session.send({ type: "prompt", message: `script:${DEFER}await tools.bash({ command: "sleep 1" }); return "late result";` });
		await session.waitFor(() => ends().length > 0);
		assert.equal(ends()[0].errorMessage, undefined);
		assert.ok(ends()[0].result, "it compacted");
		await session.waitFor(() => replies(session).some((reply) => /late result/.test(reply)));
		const start = session.events.findIndex((e) => e.type === "compaction_start");
		const end = session.events.findIndex((e) => e.type === "compaction_end");
		assert.equal(session.events.slice(start, end).some((e) => e.type === "agent_start"), false, "no turn started while it compacted");
	} finally {
		await session.close();
	}
});

test("without the mode nothing changes: each result has its turn, and nothing compacts early", async () => {
	const { main } = makeRepo("plain");
	const session = open(main, { PI_ORCHESTRATOR_COMPACT_AT: "50" });
	try {
		await say(session, `script:${DEFER}return "alone";`);
		await session.waitFor(() => replies(session).some((reply) => /alone/.test(reply)));
		assert.equal(session.events.some((e) => e.type === "compaction_start"), false);
	} finally {
		await session.close();
	}
});
