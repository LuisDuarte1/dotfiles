import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type JsonEvent, makeSandbox, RpcSession, type Sandbox } from "../../subagent/test/harness.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..", "..");

// Tests that edit files in `agentDir` (such as `subagent.json` or `hide-container`) get their own
// sandbox so concurrent tests never observe each other's temporary overrides.
function createSandbox(): Sandbox {
	const box = makeSandbox({ defer: true });
	const link = (from: string, to: string) => {
		fs.rmSync(path.join(box.agentDir, to), { force: true });
		fs.symlinkSync(from, path.join(box.agentDir, to));
	};
	link(path.join(here, ".."), "extensions/orchestrator");
	link(path.join(here, "fake-provider.ts"), "extensions/fake-provider.ts");
	link(path.join(here, "fake-transport.ts"), "extensions/fake-transport.ts");
	link(path.join(root, "pi", "extensions", "bash-timeout.ts"), "extensions/bash-timeout.ts");
	for (const role of ["reasoner", "implementer", "scout"]) link(path.join(root, "pi", "agents", `${role}.md`), `agents/${role}.md`);
	const settings = JSON.parse(fs.readFileSync(path.join(box.agentDir, "settings.json"), "utf-8"));
	settings.compaction = { enabled: true, keepRecentTokens: 1 };
	fs.writeFileSync(path.join(box.agentDir, "settings.json"), JSON.stringify(settings));
	fs.writeFileSync(path.join(box.agentDir, "subagent.json"), JSON.stringify({ agentModels: { reasoner: "fake/reasoner", implementer: "fake/implementer", scout: "fake/scout" } }));
	Object.assign(box.env, {
		XDG_CACHE_HOME: path.join(box.agentDir, "cache"),
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.com",
		GIT_COMMITTER_NAME: "Test",
		GIT_COMMITTER_EMAIL: "test@example.com",
	});
	return box;
}

let sandbox: Sandbox;
let sessions = 0;
before(() => {
	sandbox = createSandbox();
});
after(() => sandbox.cleanup());

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: sandbox.env, encoding: "utf-8", stdio: "pipe" }).trim();

// A repo with an origin and one worktree per task, configured unless a test wants to see what
// happens without a config.
function makeRepo(name: string, config: Record<string, unknown> | undefined = { check: "true", test: "grep -q change app.txt", measure: "echo 42 ms" }, box: Sandbox = sandbox) {
	const dir = path.join(box.cwd, name);
	const [origin, main] = [path.join(dir, `${name}.git`), path.join(dir, name)];
	fs.mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q", "--bare", "-b", "main", origin);
	git(dir, "clone", "-q", origin, main);
	git(main, "checkout", "-q", "-b", "main");
	fs.writeFileSync(path.join(main, "app.txt"), "start\n");
	git(main, "add", "-A");
	git(main, "commit", "-q", "-m", "start");
	git(main, "push", "-q", "origin", "main");
	const id = execFileSync(path.join(root, "bin", "orch-check"), ["--dir", main, "--repo-id"], { env: box.env, encoding: "utf-8" }).trim();
	const file = path.join(box.agentDir, "orchestrator.d", `${id}.json`);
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

const open = (cwd: string, env: NodeJS.ProcessEnv = {}, args?: string[], box: Sandbox = sandbox) =>
	new RpcSession({ ...box, cwd, env: { ...box.env, ...env } }, "fake/parent", args ?? ["--session-dir", path.join(box.agentDir, `s${++sessions}`)]);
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

// Each test has a repo and a session of its own and mostly waits for pi to start, so they overlap.
// Eight at a time keeps the suite under 40s without starving other checkouts on the same machine.
describe("orchestrator", { concurrency: 8 }, () => {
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
			assert.match(await say(session, 'script:await tools.bash({ command: "true" });'), /timeout/i);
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

	test("a delegated change lands with the flow of the repo config, and one message tells the orchestrator", async () => {
		const { main, worktree, landed } = makeRepo("lands", { check: "true", test: "grep -q change app.txt", measure: "echo 42 ms", flow: "direct" });
		const session = open(main);
		try {
			await command(session, "/orchestrator");
			const dir = worktree("speed");
			assert.match(await say(session, delegate({ name: "speed", goal: "make it fast", worktree: dir })), /^saw: Started "speed" with flow "direct" \(reasoner\.spec > implementer\.build > verify > reasoner\.judge > land\) at the spec step\. Models: reasoner on fake\/reasoner, implementer on fake\/implementer\. One message/);
			const { text, details } = await taskMessage(session, 0);
			assert.equal(details.status, "landed", text);
			assert.match(text, /^Task "speed" landed as [0-9a-f]+: app: change it[^]*saw the measurement[^]*check passed[^]*test passed[^]*measure passed[^]*flow `direct` \(reasoner with read, bash, grep, find, ls\), 1 spec, \$0\.0[45] \(reasoner on fake\/reasoner \$0\.02, implementer on fake\/implementer \$0\.02\)\.[^]*- add a hit counter$/);
			assert.equal(landed("speed"), git(dir, "rev-parse", "HEAD"));
			assert.equal(git(dir, "log", "-1", "--format=%B"), "app: change it\n\nBecause.");
			assert.equal(session.events.filter(isTask).length, 1);
			const spent = session.events.filter((e) => e.type === "entry_appended" && e.entry?.kind === "subagent");
			assert.equal(spent.length, 3, "each agent run counts towards the session's cost");
		} finally {
			await session.close();
		}
	});

	const flowsDir = async (session: RpcSession) => {
		const dir = /Flows: (\S+)\/<name>\.js/.exec(await say(session, "files?"))?.[1];
		assert.ok(dir);
		fs.mkdirSync(dir, { recursive: true });
		return dir;
	};
	test("a task that names no flow gets a scout, and its reasoner decides from a brief, from answers and from what it looks up", async () => {
		const { main, worktree, landed } = makeRepo("briefs");
		const session = open(main);
		try {
			await command(session, "/orchestrator");
			const root = path.dirname(await flowsDir(session));
			assert.match(await say(session, delegate({ name: "brief", goal: "CURIOUS", worktree: worktree("brief") })), /\(scout\.brief > reasoner\.spec > implementer\.build > verify > reasoner\.judge > land\)/);
			const { text, details } = await taskMessage(session, 0);
			assert.equal(details.status, "landed", text);
			assert.match(text, /2 app\.txt after the change[^]*flow `default` \(reasoner with read, grep, find, ls, ask_scout\), 1 spec, \$0\.\d+ \([^)]*scout on fake\/scout \$0\.0/);
			assert.match(fs.readFileSync(path.join(root, "brief", "spec-1.md"), "utf-8"), /1 start in the brief, 1 app\.txt before the change/);
			assert.match(fs.readFileSync(path.join(root, "brief", "brief-1.md"), "utf-8"), /^The app\.\n``` app\.txt:1-1\n1 start\n```\n$/);
			assert.notEqual(landed("brief"), "");
			const runs = session.events.filter((e) => e.type === "entry_appended" && e.entry?.customType === "subagent-run").map((e) => e.entry.data.details);
			const reasoner = runs.filter((run) => run.agent === "reasoner");
			assert.deepEqual(reasoner.map((run) => run.thread.tools), Array(4).fill(["read", "grep", "find", "ls", "ask_scout"]));
			assert.equal(new Set(reasoner.map((run) => run.sessionFile)).size, 1, "the session that wrote the spec also judges");
			const first = JSON.parse(fs.readFileSync(reasoner[0].sessionFile, "utf-8").split("\n").find((line) => line.includes("toolsAdded")) ?? "{}");
			assert.deepEqual(first.message.toolsAdded.map((tool: { name: string }) => tool.name).sort(), ["ask_scout", "find", "grep", "ls", "read"]);
		} finally {
			await session.close();
		}
	});

	test("scout answers have a 25000 token limit and hand_over can edit its last refused draft", async () => {
		const { main, worktree, landed } = makeRepo("answers");
		const session = open(main);
		try {
			await command(session, "/orchestrator");
			const root = path.dirname(await flowsDir(session));
			const dir = worktree("big");
			fs.writeFileSync(path.join(dir, "big.txt"), "word ".repeat(22_000));
			assert.match(await say(session, delegate({ name: "big", goal: "BIGANSWER", worktree: dir, flow: "default" })), /\(scout\.brief > reasoner\.spec > implementer\.build > verify > reasoner\.judge > land\)/);
			const { text, details } = await taskMessage(session, 0);
			assert.equal(details.status, "landed", text);
			assert.match(fs.readFileSync(path.join(root, "big", "brief-1.md"), "utf-8"), /big\.txt:1-1/);
			const answers = fs.readFileSync(path.join(root, "big", "brief-2.md"), "utf-8");
			assert.match(answers, /refused:yes/);
			assert.match(answers, /app\.txt/);
			assert.doesNotMatch(answers, /big\.txt/);
			assert.notEqual(landed("big"), "");
		} finally {
			await session.close();
		}
	});

	test("a scout that has read an area can be the start of a task", async () => {
		const { main, worktree } = makeRepo("areas");
		const session = open(main);
		try {
			await command(session, "/orchestrator");
			assert.match(await say(session, `subagent:${JSON.stringify({ name: "area", agent: "scout", task: "look at the app" })}`), /read: look at the app/);
			await say(session, delegate({ name: "from", goal: "REVIEW", worktree: worktree("from"), flow: "default", from: "area" }));
			assert.match((await taskMessage(session, 0)).text, /waits for your review/);
			const runs = session.events.filter((e) => e.type === "entry_appended" && e.entry?.customType === "subagent-run").map((e) => e.entry.data.details);
			assert.match(fs.readFileSync(runs.find((run) => run.agent === "scout").sessionFile, "utf-8"), /look at the app/);
		} finally {
			await session.close();
		}
	});

	const SECOND = 'const { text } = await agent("reasoner", { as: "second", model: args.second }).ask(`look at ${task.name}`);';

	test("an orchestrator can write its own flow, and a wrong one is refused before anything runs", async () => {
		const { main, worktree, landed } = makeRepo("flows");
		const session = open(main);
		try {
			await command(session, "/orchestrator");
			const dir = await flowsDir(session);
			const flow = `const reasoner = agent("reasoner", { tools: ["read"] }), implementer = agent("implementer");
await implementer.build(await reasoner.spec());
const work = await verify({ repair: implementer, measure: false });
${SECOND}
await land(await reasoner.judge({ ...work, notes: text }));`;
			fs.writeFileSync(path.join(dir, "quick.js"), flow);
			fs.writeFileSync(path.join(dir, "typo.js"), flow.replace("implementer.build", "implementer.biuld"));
			fs.writeFileSync(path.join(dir, "nobody.js"), 'await agent("nobody").ask("hello");');
			fs.writeFileSync(path.join(dir, "deaf.js"), 'await agent("reasoner", { asks: agent("scout"), tools: ["read"] }).spec();');
			fs.writeFileSync(path.join(dir, "lost.js"), 'await agent("reasoner", { tools: ["ask_scout"] }).spec();');
			const start = (args: Record<string, unknown>) => say(session, delegate({ name: "own", goal: "make it fast", worktree: path.join(path.dirname(main), "own"), ...args }));
			worktree("own");
			assert.match(await start({ flow: "typo" }), /Flow "typo" was not started\. The flow broke at line 2: implementer\.biuld is not a function/);
			assert.match(await start({ flow: "missing" }), /There is no flow "missing"[^]*Known: [^]*quick[^]*direct/);
			assert.match(await start({ flow: "nobody" }), /There is no agent "nobody"\. Known: [^]*reasoner/);
			assert.match(await start({ flow: "deaf" }), /reasoner has a scout, but its `tools` leave out "ask_scout"/);
			assert.match(await start({ flow: "lost" }), /reasoner can only ask, but has nobody to ask: give it `asks: scout`/);
			assert.match(await start({ flow: "quick", args: { second: "fake/none" } }), /Unknown model "fake\/none" for second/);
			assert.match(await start({ flow: "quick", args: { secnd: "fake/reasoner" } }), /does not use these args: secnd/);
			assert.match(await say(session, "script:return (await tools.tasks({})).tasks.length;"), /saw: [^]*0/);

			assert.match(await start({ flow: "quick", args: { second: "fake/reasoner" } }), /with flow "quick" \(reasoner\.spec > implementer\.build > verify > second\.ask > reasoner\.judge > land\)/);
			const { text, details } = await taskMessage(session, 0);
			assert.equal(details.status, "landed", text);
			assert.match(text, /saw no measurement[^]*flow `quick` \(reasoner with read; second on fake\/reasoner\)[^]*second on fake\/reasoner \$0\.01/);
			assert.notEqual(landed("own"), "");
		} finally {
			await session.close();
		}
	});

	test("a slow prompt wakes the orchestrator repeatedly without stopping the agent, and invalid minutes are refused", async () => {
		const { main, worktree, landed } = makeRepo("timedflow");
		const session = open(main);
		try {
			await command(session, "/orchestrator");
			const dir = await flowsDir(session);
			const timed = `const reasoner = agent("reasoner", { tools: ["read"] });
const implementer = agent("implementer", { minutes: 0.05 });
await implementer.build(await reasoner.spec());
const work = await verify({ repair: implementer });
await land(await reasoner.judge(work));`;
			fs.writeFileSync(path.join(dir, "timed.js"), timed);
			fs.writeFileSync(path.join(dir, "badnum.js"), timed.replace("minutes: 0.05", "minutes: -1"));
			fs.writeFileSync(path.join(dir, "badkey.js"), timed.replace("minutes: 0.05", "minutes: { bogus: 5 }"));
			const worktreeDir = worktree("timed");
			const start = (flow: string) => say(session, delegate({ name: "timed", goal: "SLEEP8", worktree: worktreeDir, flow }));
			assert.match(await start("badnum"), /was not started.*minutes/);
			assert.match(await start("badkey"), /was not started.*Unknown prompt kind/);
			assert.match(await start("timed"), /Started "timed"/);
			const messages = () => session.events.filter(isTask).map((e) => ({ text: contentText(e.message.content), details: e.message.details as { status?: string; notice?: string; agent?: string } }));
			await session.waitFor(() => messages().some((m) => m.details?.status === "landed"), 60_000);
			const all = messages();
			const notices = all.filter((m) => m.details?.notice === "time");
			assert.ok(notices.length >= 2, JSON.stringify(all));
			assert.equal(notices[0].details.status, "running");
			assert.match(notices[0].text, /Task "timed": implementer \(`timed-impl`\) has been running for [^]* on the build step \(build limit: [^)]+\)/);
			assert.match(notices[0].text, /Now: bash: sleep 8[^]*a command is running, which may be a benchmark, test, or queue for a slot/);
			assert.match(notices[0].text, /Last steps:\n- [^]* ago: bash: echo prep/);
			assert.match(notices[0].text, /let it go on/);
			assert.match(notices[0].text, /steer/);
			assert.match(notices[0].text, /stop/);
			assert.match(notices[0].text, /change its flow/);
			assert.equal(all.at(-1)?.details.status, "landed", all.at(-1)?.text ?? "");
			assert.notEqual(landed("timed"), "");
		} finally {
			await session.close();
		}
	});

	test("the flow of a waiting task can get another step", async () => {
		const { main, worktree } = makeRepo("edited");
		const session = open(main);
		try {
			await command(session, "/orchestrator");
			const root = path.dirname(await flowsDir(session));
			await say(session, delegate({ name: "late", goal: "ASK", worktree: worktree("late"), flow: "direct" }));
			assert.match((await taskMessage(session, 0)).text, /There is no hit rate/);
			const copy = path.join(root, "late", "flow.js");
			const line = "const verdict = await reasoner.judge(work);";
			const before = fs.readFileSync(copy, "utf-8");
			fs.writeFileSync(copy, before.replace(line, "oops("));
			assert.match(await say(session, delegate({ name: "late", answer: "93%" })), /was not started\. The flow broke/);
			fs.writeFileSync(copy, before.replace(line, `${SECOND} const verdict = await reasoner.judge({ ...work, notes: text });`));
			assert.match(await say(session, delegate({ name: "late", answer: "93%", args: { second: "fake/reasoner" } })), /verify > second\.ask > reasoner\.judge/);
			const { text, details } = await taskMessage(session, 1);
			assert.equal(details.status, "landed", text);
			const names = JSON.parse(fs.readFileSync(path.join(root, "late", "journal.json"), "utf-8")).map((entry: { name: string }) => entry.name);
			assert.deepEqual(names, ["reasoner.spec", "implementer.build", "verify", "second.ask", "reasoner.judge"]);
		} finally {
			await session.close();
		}
	});

	test("a task from before flows goes on in the old loop, and its reasoner can still read", async () => {
		const { main, worktree } = makeRepo("before");
		const session = open(main);
		try {
			await command(session, "/orchestrator");
			const root = path.dirname(await flowsDir(session));
			const old = { version: 1, name: "old", goal: "make it fast", worktree: worktree("old"), status: "running", step: "spec", attempts: { check: 0, spec: 0, revise: 0 }, committed: false, results: [], steers: [], followUps: [], cost: 0, startedAt: 1, stepAt: 1, history: [] };
			fs.mkdirSync(path.join(root, "old"), { recursive: true });
			fs.writeFileSync(path.join(root, "old", "task.json"), JSON.stringify(old));
			assert.match(await say(session, delegate({ name: "old", flow: "direct" })), /started before there were flows/);
			assert.match(await say(session, delegate({ name: "old" })), /^saw: Continuing "old" at the spec step/);
			const { text, details } = await taskMessage(session, 0);
			assert.equal(details.status, "landed", text);
			const runs = session.events.filter((e) => e.type === "entry_appended" && e.entry?.customType === "subagent-run").map((e) => e.entry.data.details);
			assert.deepEqual(runs.map((run) => [run.agent, run.thread.tools?.includes("bash")]), [["reasoner", true], ["implementer", undefined], ["reasoner", true]]);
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
			const review = await taskMessage(session, 0);
			assert.match(review.text, /waits for your review of its spec: public API/);
			assert.match(review.text, /reasoner on fake\/reasoner \$0\.01/);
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

	test("a copied role inherits the `as` model, keeps it across a continuation, and a default fallback is noted", async () => {
		const box = createSandbox();
		const { main, worktree, landed } = makeRepo("copiedmodels", undefined, box);
		const session = open(main, {}, undefined, box);
		const subagentFile = path.join(box.agentDir, "subagent.json");
		const copyFile = path.join(box.agentDir, "agents", "reasoner-copy.md");
		const helperFile = path.join(box.agentDir, "agents", "helper.md");
		const writeModels = (reasoner: string) =>
			fs.writeFileSync(subagentFile, JSON.stringify({ defaultModel: "fake/scout", agentModels: { reasoner, implementer: "fake/implementer", scout: "fake/scout" } }));
		try {
			writeModels("fake/reasoner");
			fs.copyFileSync(path.join(root, "pi", "agents", "reasoner.md"), copyFile);
			fs.writeFileSync(helperFile, "---\ndescription: Helper.\n---\nYou help.\n");
			await command(session, "/orchestrator");
			const dir = await flowsDir(session);
			const flow = `const reasoner = agent("reasoner-copy", { as: "reasoner", tools: ["read"] });
const helper = agent("helper");
const implementer = agent("implementer");
let spec = await reasoner.spec();
let work = await implementer.build(spec);
const { text } = await helper.ask(\`look at \${task.name}\`);
if (!work.problem) work = await verify({ repair: implementer });
const verdict = await reasoner.judge({ ...work, notes: text });
if (verdict.is === "land") await land(verdict, { repair: implementer });`;
			fs.writeFileSync(path.join(dir, "copied.js"), flow);
			const start = await say(session, delegate({ name: "copy", goal: "REVIEW", worktree: worktree("copy"), flow: "copied" }));
			assert.match(start, /reasoner on fake\/reasoner/);
			assert.match(start, /helper on fake\/scout \(default\)/);
			assert.match(start, /implementer on fake\/implementer/);
			assert.match(start, /No model is set for helper, so it falls back to the default\./);
			const waiting = await taskMessage(session, 0);
			assert.match(waiting.text, /reasoner on fake\/reasoner \$0\.01/);
			assert.match(await say(session, "script:return (await tools.tasks({})).tasks;"), /"models":\s*\{\s*"reasoner":\s*"fake\/reasoner"\s*\}/);

			writeModels("fake/scout");
			const cont = await say(session, delegate({ name: "copy", accept: true }));
			assert.match(cont, /reasoner on fake\/reasoner/);
			const done = await taskMessage(session, 1);
			assert.equal(done.details.status, "landed", done.text);
			assert.match(done.text, /reasoner on fake\/reasoner/);
			assert.match(done.text, /implementer on fake\/implementer/);
			assert.match(done.text, /helper on fake\/scout/);
			const tasks = await say(session, "script:return (await tools.tasks({})).tasks;");
			assert.match(tasks, /"reasoner":\s*"fake\/reasoner"/);
			assert.match(tasks, /"implementer":\s*"fake\/implementer"/);
			assert.match(tasks, /"helper":\s*"fake\/scout"/);
			assert.notEqual(landed("copy"), "");
		} finally {
			await session.close();
			box.cleanup();
		}
	});

	test("a reasoner that forks from a reader starts with what it read", async () => {
		const { main, worktree } = makeRepo("forks");
		const session = open(main);
		try {
			await command(session, "/orchestrator");
			await say(session, `subagent:${JSON.stringify({ name: "reader", agent: "reasoner", task: "read the parser" })}`);
			await say(session, delegate({ name: "one", goal: "REVIEW", worktree: worktree("one"), flow: "direct", from: "reader" }));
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
			assert.match(text, /reasoner on fake\/reasoner/);
			assert.match(text, /implementer on fake\/implementer/);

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
			const cut = worktree("cut");
			await say(session, delegate({ name: "cut", goal: "SLOW", worktree: cut }));
			// The marker says that the slow command was handed out. A pi that ends before that would leave
			// the sleep to the continued task, and this test would wait for all of it.
			for (let i = 0; i < 300 && !fs.existsSync(`${cut}.slow`); i++) await new Promise((resolve) => setTimeout(resolve, 100));
			assert.ok(fs.existsSync(`${cut}.slow`), "the implementer got its slow command");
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
			for (const n of [1, 2, 3]) await say(session, `script:${DEFER}await tools.bash({ command: "sleep 2", timeout: 30 }); return "result ${n}";`);
			const before = replies(session).length;
			await say(session, 'script:await tools.bash({ command: "sleep 4", timeout: 30 }); return "slow";');
			await session.waitFor(() => session.events.filter(isCustom("codemode-result")).length === 3);
			await session.waitFor(() => replies(session).some((reply) => /result 3/.test(reply)));
			const after = replies(session).slice(before);
			assert.equal(after.length, 2, `one reply for the script call, one for all results: ${JSON.stringify(after)}`);
			assert.match(after[1], /^got 3: /);
			for (const n of [1, 2, 3]) assert.match(after[1], new RegExp(`result ${n}`));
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
			await session.send({ type: "prompt", message: `script:${DEFER}await tools.bash({ command: "sleep 1", timeout: 30 }); return "late result";` });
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

	test("rehearsal refuses unknown options, multiple transports, unresumable transports, and from with a transport", async () => {
		const { main, worktree } = makeRepo("rehearsal");
		const session = open(main);
		try {
			await command(session, "/orchestrator");
			const dir = await flowsDir(session);
			fs.writeFileSync(path.join(dir, "unknown.js"), 'await agent("reasoner", { bogus: {} }).spec();');
			fs.writeFileSync(path.join(dir, "many.js"), 'await agent("reasoner", { container: {}, bare: {} }).spec();');
			fs.writeFileSync(path.join(dir, "stuck.js"), 'await agent("reasoner", { unresumable: {} }).spec();');
			fs.writeFileSync(path.join(dir, "forked.js"), 'await agent("reasoner", { bare: {}, from: "x" }).spec();');
			const wt = worktree("bad");
			const start = (flow: string) => say(session, delegate({ name: "bad", goal: "x", worktree: wt, flow }));
			assert.match(await start("unknown"), /Unknown option for reasoner: bogus\. Known: as, model, tools, asks, from, minutes, container, bare, unresumable\./);
			assert.match(await start("many"), /reasoner cannot use more than one transport \(container, bare\)\./);
			assert.match(await start("stuck"), /reasoner cannot use `unresumable`: that transport cannot continue named subagents\./);
			assert.match(await start("forked"), /reasoner cannot use `from` with `bare`: that transport cannot start from a session file\./);
			assert.match(await say(session, "script:return (await tools.tasks({})).tasks.length;"), /saw: [^]*0/);
		} finally {
			await session.close();
		}
	});

	test("a flow runs its agents through transports with forTask, standalone handovers, and edits brought back", async () => {
		const { main, worktree, landed } = makeRepo("boxes");
		const session = open(main);
		const logs = path.join(sandbox.agentDir, "boxes-transport.jsonl");
		const bareLog = path.join(sandbox.agentDir, "boxes-bare.jsonl");
		try {
			await command(session, "/orchestrator");
			const dir = await flowsDir(session);
			const root = path.dirname(dir);
			const flow = `const scout = agent("scout", { model: args.scout, from: task.from, container: { tag: "scout", logFile: args.log } });
const reasoner = agent("reasoner", { model: args.reasoner, asks: scout, container: { tag: "reasoner", logFile: args.log } });
const implementer = agent("implementer", { model: args.implementer, container: { tag: "implementer", logFile: args.log } });
const checker = agent("reasoner", { as: "check", tools: ["read"], bare: { note: "raw", logFile: args.bare } });

let spec = await reasoner.spec({ brief: await scout.brief() });
let work = await implementer.build(spec);
for (;;) {
	if (!work.problem) work = await verify({ repair: implementer });
	if (work.problem) {
		spec = await reasoner.respec(work.problem);
	} else {
		await checker.ask("ok");
		const verdict = await reasoner.judge(work);
		if (verdict.is === "stop") await stop("stopped");
		if (verdict.is === "land") {
			work = await land(verdict, { repair: implementer });
			continue;
		}
		spec = verdict.spec;
	}
	work = await implementer.build(spec);
}`;
			fs.writeFileSync(path.join(dir, "boxed.js"), flow);
			const wt = worktree("box");
			await say(session, delegate({ name: "box", goal: "CURIOUS SCRATCH", worktree: wt, flow: "boxed", args: { log: logs, bare: bareLog } }));
			const { text, details } = await taskMessage(session, 0);
			assert.equal(details.status, "landed", text);
			assert.match(text, /2 app\.txt after the change/);
			assert.notEqual(landed("box"), "");
			assert.equal(fs.existsSync(path.join(wt, "scratch.txt")), false);
			assert.doesNotMatch(git(main, "ls-tree", "-r", "--name-only", "origin/box"), /scratch\.txt/);

			const entries = fs.readFileSync(logs, "utf-8").trim().split("\n").map((line) => JSON.parse(line));
			const scoutRuns = entries.filter((entry) => entry.tag === "scout");
			const brief = scoutRuns[0];
			assert.equal(brief.worktree, wt);
			assert.equal(brief.cwd, wt);
			assert.equal(brief.edits, false);
			assert.deepEqual(brief.files, []);
			const taskLogs = path.join(root, "box", "logs");
			const testFile = path.join(taskLogs, "test.log");
			const measureFile = path.join(taskLogs, "measure.log");
			const asked = scoutRuns.find((entry) => entry.files?.includes(testFile) && entry.files?.includes(measureFile));
			assert.ok(asked, JSON.stringify(scoutRuns));
			assert.equal(asked.edits, false);
			const reasonerJudge = entries.find((entry) => entry.tag === "reasoner" && entry.edits === false && entry.files?.includes(testFile) && entry.files?.includes(measureFile));
			assert.ok(reasonerJudge, JSON.stringify(entries));
			const impl = entries.filter((entry) => entry.tag === "implementer");
			assert.ok(impl.length >= 1);
			assert.equal(impl[0].worktree, wt);
			assert.equal(impl[0].edits, true);
			assert.deepEqual(impl[0].files, []);

			const bare = JSON.parse(fs.readFileSync(bareLog, "utf-8").trim());
			assert.equal(bare.note, "raw");
			assert.equal(bare.cwd, wt);
			assert.equal(bare.edits, undefined);
			assert.equal(bare.worktree, undefined);
		} finally {
			await session.close();
		}
	});

	test("a flow's from works across local and transport scouts", async () => {
		const { main, worktree } = makeRepo("from-transport");
		const session = open(main);
		const log = path.join(sandbox.agentDir, "from-transport.jsonl");
		try {
			await command(session, "/orchestrator");
			const dir = await flowsDir(session);
			await say(session, `subagent:${JSON.stringify({ name: "local-area", agent: "scout", task: "look at the local area" })}`);
			const localDetails = session.events
				.filter((e) => e.type === "tool_execution_end" && e.toolName === "subagent" && e.result?.details?.thread?.name === "local-area")
				.map((e) => e.result.details)
				.at(-1);
			const localFile: string = localDetails.sessionFile;
			const localBefore = fs.readFileSync(localFile, "utf-8");
			const boxedFlow = `const scout = agent("scout", { from: task.from, container: { tag: "scout", logFile: args.log } });
const reasoner = agent("reasoner", { asks: scout });
await reasoner.spec({ brief: await scout.brief() });`;
			fs.writeFileSync(path.join(dir, "boxed-from.js"), boxedFlow);
			await say(session, delegate({ name: "from-boxed", goal: "REVIEW", worktree: worktree("from-boxed"), flow: "boxed-from", from: "local-area", args: { log } }));
			assert.match((await taskMessage(session, 0)).text, /waits for your review/);
			const entries = fs.readFileSync(log, "utf-8").trim().split("\n").map((line) => JSON.parse(line));
			const scoutEntry = entries.find((entry) => entry.tag === "scout");
			assert.ok(scoutEntry, JSON.stringify(entries));
			assert.equal(scoutEntry.fromFile, localFile);
			const boxedRuns = session.events
				.filter((e) => e.type === "entry_appended" && e.entry?.customType === "subagent-run")
				.map((e) => e.entry.data.details);
			const boxedScout = boxedRuns.find((run) => run.thread?.name === "from-boxed-scout" && run.transport?.param === "container");
			assert.ok(boxedScout, JSON.stringify(boxedRuns.map((run) => [run.thread?.name, run.transport?.param])));
			assert.match(fs.readFileSync(boxedScout.sessionFile, "utf-8"), /look at the local area/);
			assert.equal(fs.readFileSync(localFile, "utf-8"), localBefore);

			await say(session, `subagent:${JSON.stringify({ name: "box-area", agent: "scout", task: "look at the boxed area", container: { tag: "pre" } })}`);
			const boxDetails = session.events
				.filter((e) => e.type === "tool_execution_end" && e.toolName === "subagent" && e.result?.details?.thread?.name === "box-area")
				.map((e) => e.result.details)
				.at(-1);
			const boxFile: string = boxDetails.sessionFile;
			const boxBefore = fs.readFileSync(boxFile, "utf-8");
			await say(session, delegate({ name: "from-local", goal: "REVIEW", worktree: worktree("from-local"), flow: "default", from: "box-area" }));
			assert.match((await taskMessage(session, 1)).text, /waits for your review/);
			const localRuns = session.events
				.filter((e) => e.type === "entry_appended" && e.entry?.customType === "subagent-run")
				.map((e) => e.entry.data.details);
			const localScout = localRuns.find((run) => run.thread?.name === "from-local-scout" && run.transport === undefined);
			assert.ok(localScout, JSON.stringify(localRuns.map((run) => [run.thread?.name, run.transport?.param])));
			assert.match(fs.readFileSync(localScout.sessionFile, "utf-8"), /look at the boxed area/);
			assert.equal(fs.readFileSync(boxFile, "utf-8"), boxBefore);
		} finally {
			await session.close();
		}
	});

	test("a transport finish failure stops the task before check and can be continued", async () => {
		const { main, worktree, landed } = makeRepo("syncerr");
		const session = open(main);
		const failFile = path.join(sandbox.agentDir, "sync-fail");
		try {
			await command(session, "/orchestrator");
			const dir = await flowsDir(session);
			const flow = `const reasoner = agent("reasoner");
const implementer = agent("implementer", { container: { failFile: ${JSON.stringify(failFile)} } });
const spec = await reasoner.spec();
const work = await implementer.build(spec);
if (work.problem) await stop(work.problem);
const done = await verify({ repair: implementer, measure: false });
if (done.problem) await stop(done.problem);
await land(await reasoner.judge(done));`;
			fs.writeFileSync(path.join(dir, "syncerr.js"), flow);
			const wt = worktree("sync");
			fs.writeFileSync(failFile, "fail");
			await say(session, delegate({ name: "sync", goal: "make it fast", worktree: wt, flow: "syncerr" }));
			const failed = await taskMessage(session, 0);
			assert.equal(failed.details.status, "failed", failed.text);
			assert.match(failed.text, /failed during the build step[^]*container sync failed: connection lost/);
			const root = path.dirname(await flowsDir(session));
			assert.equal(fs.existsSync(path.join(root, "sync", "logs", "check.log")), false);

			await say(session, delegate({ name: "sync" }));
			const done = await taskMessage(session, 1);
			assert.equal(done.details.status, "landed", done.text);
			assert.notEqual(landed("sync"), "");
		} finally {
			fs.rmSync(failFile, { force: true });
			await session.close();
		}
	});

	test("a rebase conflict is repaired by an implementer running through a transport", async () => {
		const { main, worktree, landed } = makeRepo("conflicts");
		const session = open(main);
		try {
			await command(session, "/orchestrator");
			const dir = await flowsDir(session);
			const flow = `const reasoner = agent("reasoner", { tools: ["read", "bash", "grep", "find", "ls"] });
const implementer = agent("implementer", { container: {} });
let spec = await reasoner.spec();
let work = await implementer.build(spec);
for (;;) {
	if (!work.problem) work = await verify({ repair: implementer });
	if (work.problem) {
		spec = await reasoner.respec(work.problem);
	} else {
		const verdict = await reasoner.judge(work);
		if (verdict.is === "stop") await stop("stopped");
		if (verdict.is === "land") {
			work = await land(verdict, { repair: implementer });
			continue;
		}
		spec = verdict.spec;
	}
	work = await implementer.build(spec);
}`;
			fs.writeFileSync(path.join(dir, "conflict.js"), flow);
			const wt = worktree("conflict");
			fs.writeFileSync(path.join(main, "app.txt"), "upstream\n");
			git(main, "add", "-A");
			git(main, "commit", "-q", "-m", "upstream");
			git(main, "push", "-q", "origin", "main");
			await say(session, delegate({ name: "conflict", goal: "CONFLICT", worktree: wt, flow: "conflict" }));
			const { text, details } = await taskMessage(session, 0);
			assert.equal(details.status, "landed", text);
			assert.equal(git(main, "show", "origin/conflict:app.txt"), "upstream\nchange-resolved");
			assert.notEqual(landed("conflict"), "");
		} finally {
			await session.close();
		}
	});

	test("transports remain available after a /reload, and a transport that disappears fails the step instead of running locally", async () => {
		const box = createSandbox();
		try {
			const { main, worktree, landed } = makeRepo("reloaded", undefined, box);
			const session = open(main, {}, undefined, box);
			const hideFile = path.join(box.agentDir, "hide-container");
			try {
				await command(session, "/orchestrator");
				const dir = await flowsDir(session);
				const simple = `const reasoner = agent("reasoner", { tools: ["read"] });
const implementer = agent("implementer", { container: {} });
await implementer.build(await reasoner.spec());
const work = await verify({ repair: implementer, measure: false });
await land(await reasoner.judge(work));`;
				fs.writeFileSync(path.join(dir, "boxed.js"), simple);
				await session.send({ type: "prompt", message: "/test-reload" });
				await session.prompt("hello");
				await say(session, delegate({ name: "one", goal: "make it fast", worktree: worktree("one"), flow: "boxed" }));
				const first = await taskMessage(session, 0);
				assert.equal(first.details.status, "landed", first.text);
				assert.notEqual(landed("one"), "");
			} finally {
				await session.close();
				fs.rmSync(hideFile, { force: true });
			}

			const secondRepo = makeRepo("vanishing", { check: "sleep 4" }, box);
			const second = open(secondRepo.main, {}, undefined, box);
			const secondHide = path.join(box.agentDir, "hide-container");
			try {
				await command(second, "/orchestrator");
				const dir = await flowsDir(second);
				const flow = `const reasoner = agent("reasoner", { tools: ["read"] }), implementer = agent("implementer");
await implementer.build(await reasoner.spec());
const work = await verify({ repair: implementer, measure: false });
const second = agent("reasoner", { as: "second", tools: ["read"], container: {} });
const { text } = await second.ask("look at " + task.name);
await land(await reasoner.judge({ ...work, notes: text }));`;
				fs.writeFileSync(path.join(dir, "vanish.js"), flow);
				const wt = secondRepo.worktree("vanish");
				await say(second, delegate({ name: "vanish", goal: "make it fast", worktree: wt, flow: "vanish" }));
				let seen = "";
				for (let i = 0; i < 100; i++) {
					seen = await say(second, "script:return (await tools.tasks({})).tasks[0];");
					if (/"step":\s*"check"/.test(seen)) break;
					await new Promise((resolve) => setTimeout(resolve, 100));
				}
				assert.match(seen, /"step":\s*"check"/);
				fs.writeFileSync(secondHide, "hide");
				await second.send({ type: "prompt", message: "/test-reload" });
				const failed = await taskMessage(second, 0);
				assert.equal(failed.details.status, "failed", failed.text);
				assert.match(failed.text, /failed during the second step[^]*Unknown option for second: container/);
				fs.rmSync(secondHide, { force: true });
				await second.send({ type: "prompt", message: "/test-reload" });
				await second.prompt("hello");
				await say(second, delegate({ name: "vanish" }));
				const done = await taskMessage(second, 1);
				assert.equal(done.details.status, "landed", done.text);
				assert.notEqual(secondRepo.landed("vanish"), "");
			} finally {
				fs.rmSync(secondHide, { force: true });
				await second.close();
			}
		} finally {
			box.cleanup();
		}
	});

	test("child.ts and brief.ts work as a standalone extension without PI_SUBAGENT_CHILD", () => {
		const dir = fs.mkdtempSync(path.join(sandbox.cwd, "standalone-"));
		const agentDir = path.join(dir, "agent");
		const wt = path.join(dir, "work");
		const handovers = path.join(agentDir, "extensions", "handovers");
		fs.mkdirSync(handovers, { recursive: true });
		fs.mkdirSync(wt, { recursive: true });
		fs.copyFileSync(path.join(here, "..", "child.ts"), path.join(handovers, "index.ts"));
		fs.copyFileSync(path.join(here, "..", "brief.ts"), path.join(handovers, "brief.ts"));
		fs.symlinkSync(path.join(here, "fake-provider.ts"), path.join(agentDir, "extensions", "fake-provider.ts"));
		fs.writeFileSync(path.join(wt, "app.txt"), "hello\n");
		const env: NodeJS.ProcessEnv = { ...sandbox.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" };
		delete env.PI_SUBAGENT_CHILD;
		delete env.PI_RELOAD_BROADCAST;
		const run = (args: string[]) => {
			const done = spawnSync("pi", ["--mode", "json", "--no-session", "-nc", "-ns", "-np", ...args], { cwd: wt, env, encoding: "utf-8" });
			assert.equal(done.status, 0, done.stderr);
			return done.stdout.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
		};
		try {
			const hand = run(["--model", "fake/scout", "--tools", "hand_over,ask_scout", "hand EXPLICIT_WT:/no/such/host/worktree"]);
			const handEnd = hand.find((e) => e.type === "tool_execution_end" && e.toolName === "hand_over");
			assert.ok(handEnd, JSON.stringify(hand));
			assert.equal(handEnd.isError, false);
			assert.equal(handEnd.result.terminate, true);
			assert.match(handEnd.result.details.text, /1 hello/);

			const asked = run(["--model", "fake/reasoner", "--tools", "hand_over,ask_scout", "Write the spec\n# Goal\n\nCURIOUS"]);
			const askEnd = asked.find((e) => e.type === "tool_execution_end" && e.toolName === "ask_scout");
			assert.ok(askEnd, JSON.stringify(asked));
			assert.equal(askEnd.isError, false);
			assert.equal(askEnd.result.terminate, true);
			assert.deepEqual(askEnd.result.details.questions, ["how long is it?"]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

});
