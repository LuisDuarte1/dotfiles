import assert from "node:assert/strict";
import test from "node:test";
import { type AgentResult, buildPrompt, conflictNote, type Deps, LAND, newTask, reportText, resume, retryNote, type Role, run, type Task } from "./loop.ts";
import { SPEC_SECTIONS } from "./reply.ts";

const spec = (verdict = "spec", over: Record<string, string> = {}) =>
	`VERDICT: ${verdict}\n${SPEC_SECTIONS.map((name) => `## ${name}\n${over[name] ?? (name === "Review" ? "no: small" : name === "Commit" ? "app: change it" : `${name} text`)}`).join("\n")}`;
const LANDS = "VERDICT: land\n## Why\n+12% (4 of 4 pairs)";
const DONE = "STATUS: done\nChanged app.ts.";

type Answer = string | AgentResult;

// Plays a script: each role answers with its next line, each command with its next exit status, and
// a command without one passes. The prompts are kept, because they are the whole interface.
function play(script: { reasoner: Answer[]; implementer?: Answer[]; check?: number[]; prepare?: number[]; push?: number[]; changed?: boolean[]; rules?: string[]; commits?: string[] }) {
	const prompts: { role: Role; prompt: string }[] = [];
	const saves: string[] = [];
	let now = 0;
	const next = (role: Role): AgentResult => {
		const answer = script[role]?.shift();
		assert.ok(answer !== undefined, `unexpected call of the ${role}`);
		return typeof answer === "string" ? { status: "done", text: answer, cost: 0.1 } : answer;
	};
	const deps: Deps = {
		agent: async (_task, role, prompt) => {
			prompts.push({ role, prompt });
			return next(role);
		},
		check: async () => {
			const code = script.check?.shift() ?? 0;
			return { step: "check", code, seconds: 1, output: code ? "error: type mismatch" : "" };
		},
		prepare: async () => {
			const code = script.prepare?.shift() ?? 0;
			const failed = code === LAND.test ? 1 : 0;
			return { code, output: code ? "app.ts" : "", commit: "abc1234", results: [{ step: "test", code: failed, seconds: 2, output: failed ? "1 failed" : "all passed", log: "/logs/test.log" }] };
		},
		push: async () => ({ step: "push", code: script.push?.shift() ?? 0, seconds: 1, output: "app.ts", commit: "abc1234", commits: script.commits }),
		changed: async () => script.changed?.shift() ?? true,
		diff: async () => "+new line",
		saveSpec: (_task, number) => `/tasks/t/spec-${number}.md`,
		save: (task) => void saves.push(`${task.step}:${task.status}`),
		checkCommand: (task) => `orch-check --dir ${task.worktree}`,
		commands: () => "check: make lint",
		rules: () => (script.rules && script.rules.length > 1 ? script.rules.shift() : script.rules?.[0]) ?? "",
		now: () => (now += 60_000),
	};
	return { deps, prompts, saves };
}

const task = (over: Partial<Task> = {}) => newTask({ name: "t", goal: "make it fast", worktree: "/w", ...over }, 0);
const steps = (t: Task) => t.history.map((line) => line.split(" ")[1]);

test("a change goes from goal to landed without the orchestrator", async () => {
	const { deps, prompts, saves } = play({ reasoner: [spec(), `${LANDS}\n## Follow-ups\n- add a hit counter`], implementer: [DONE] });
	const t = await run(task({ context: "hot path" }), deps);
	assert.equal(t.status, "landed");
	assert.deepEqual(steps(t), ["build", "check", "test", "judge", "land"]);
	assert.deepEqual(prompts.map((p) => p.role), ["reasoner", "implementer", "reasoner"]);
	assert.match(prompts[0].prompt, /# Goal\n\nmake it fast[^]*# Context\n\nhot path[^]*Worktree: \/w[^]*check: make lint/);
	assert.match(prompts[1].prompt, /Check command: `orch-check --dir \/w`[^]*## Goal\n\nGoal text/);
	assert.match(prompts[2].prompt, /\+new line[^]*## test: passed in 2s, full output: \/logs\/test\.log[^]*all passed[^]*Changed app\.ts\./);
	assert.equal(saves.at(-1), "land:landed");

	const report = reportText(t, 34 * 60_000);
	assert.match(report, /^Task "t" landed as abc1234: app: change it\n\nWhy the reasoner approved it:\n\n\+12%/);
	assert.match(report, /Last results: test passed \(2s\)\. Took 34 min, 1 spec, \$0\.30\./);
	assert.match(report, /follow-ups\. Decide on each one[^]*- add a hit counter$/);
});

test("check errors go back to the implementer, and after three attempts to the reasoner", async () => {
	const { deps, prompts } = play({ reasoner: [spec(), spec(), LANDS], implementer: [DONE, DONE, DONE, DONE, DONE], check: [1, 1, 1, 1, 0] });
	const t = await run(task(), deps);
	assert.equal(t.status, "landed");
	assert.equal(t.spec?.number, 2);
	assert.match(prompts[2].prompt, /^The check still fails\. Fix this, and nothing else:\n\nerror: type mismatch/);
	assert.match(prompts[5].prompt, /could not get your spec through the check in 3 attempts/);
	assert.match(prompts[6].prompt, /It replaces the earlier spec; your earlier edits are still in the worktree/);
});

test("a mismatch or an empty change goes back to the reasoner", async () => {
	const { deps, prompts } = play({ reasoner: [spec(), spec(), spec(), LANDS], implementer: ["STATUS: mismatch\nno function foo", DONE, DONE], changed: [false, true] });
	assert.equal((await run(task(), deps)).status, "landed");
	assert.match(prompts[2].prompt, /code does not match your spec:\n\nno function foo/);
	assert.match(prompts[4].prompt, /The implementer changed nothing/);
});

test("failed tests are judged by the reasoner, whose revised spec is built in the same worktree", async () => {
	const { deps, prompts } = play({ reasoner: [spec(), spec("revise"), LANDS], implementer: [DONE, DONE], prepare: [LAND.test, 0] });
	const t = await run(task(), deps);
	assert.equal(t.status, "landed");
	assert.match(prompts[2].prompt, /## test: FAILED \(status 1\)[^]*1 failed/);
	assert.deepEqual(steps(t), ["build", "check", "test", "judge", "build", "check", "test", "judge", "land"]);
});

test("next adds a commit to the task instead of amending the last one", async () => {
	const { deps, prompts } = play({ reasoner: [spec(), spec("next", { Commit: "app: two" }), spec("revise", { Commit: "app: two" }), LANDS], implementer: [DONE, DONE, DONE], commits: ["111 app: one", "abc1234 app: two"] });
	const committed: boolean[] = [];
	const prepare = deps.prepare;
	deps.prepare = async (t) => {
		committed.push(t.committed);
		return prepare(t);
	};
	const t = await run(task(), deps);
	assert.equal(t.status, "landed");
	assert.deepEqual(committed, [false, false, true], "new, new, then an amend of the second");
	assert.match(prompts[3].prompt, /It is the next change of this task; the earlier ones are finished/);
	assert.match(prompts[5].prompt, /It replaces the earlier spec/);
	assert.match(reportText(t, 0), /Its commits:\n- 111 app: one\n- abc1234 app: two/);
});

test("an approval can bring a better commit message than the spec had", async () => {
	const { deps } = play({ reasoner: [spec(), `${LANDS}\n## Commit\n\`\`\`\napp: change it\n\n12% faster.\n\`\`\``], implementer: [DONE] });
	const t = await run(task(), deps);
	assert.deepEqual([t.status, t.reword, t.spec?.commit], ["landed", true, "app: change it\n\n12% faster."]);
	const plain = await run(task(), play({ reasoner: [spec(), LANDS], implementer: [DONE] }).deps);
	assert.deepEqual([plain.reword, plain.spec?.commit], [undefined, "app: change it"]);
});

test("a task that stops after a finished commit says so", async () => {
	const { deps } = play({ reasoner: [spec(), spec("next"), "VERDICT: stop\n## Why\nthe second one gains nothing"], implementer: [DONE, DONE] });
	const t = await run(task(), deps);
	assert.match(reportText(t, 0), /gains nothing[^]*Its first 1 commit is finished and judged good, but not pushed\./);
});

test("a task with too many commits waits for the orchestrator", async () => {
	const { deps } = play({ reasoner: [spec(), ...Array.from({ length: 8 }, () => spec("next"))], implementer: Array.from({ length: 8 }, () => DONE) });
	assert.equal((await run(task(), deps)).waiting?.for, "limit");
});

test("the session's rules reach each agent once, and again when they change", async () => {
	const { deps, prompts } = play({ reasoner: [spec(), spec("revise"), LANDS], implementer: [DONE, DONE], rules: ["- no new dependencies", "- no new dependencies", "- no new dependencies", "- no new dependencies\n- lint only", ""] });
	assert.equal((await run(task(), deps)).status, "landed");
	const rules = prompts.map((p) => p.prompt.split("# Rules of this session")[1]);
	assert.match(rules[0], /They come from the user, on top of the repo's own rules\.\n\n- no new dependencies$/);
	assert.match(rules[1], /- no new dependencies$/);
	assert.equal(rules[2], undefined, "the reasoner has them already");
	assert.match(rules[3], /and replace the ones you got earlier\.\n\n- no new dependencies\n- lint only$/);
	assert.match(prompts[4].prompt, /no longer apply\.$/);
});

test("a spec flagged for review waits, and is built once accepted", async () => {
	const { deps, prompts } = play({ reasoner: [spec("spec", { Review: "yes: public API" }), LANDS], implementer: [DONE] });
	const t = await run(task(), deps);
	assert.equal(t.status, "waiting");
	assert.match(reportText(t, 0), /waits for your review of its spec: public API[^]*## Change\n\nChange text[^]*delegate\(\{ name: "t", accept: true \}\)/);
	assert.throws(() => resume(t, {}, 0), /Pass `accept: true`, or `answer`/);
	resume(t, { accept: true, answer: "keep the old name as an alias" }, 0);
	assert.equal((await run(t, deps)).status, "landed");
	assert.match(prompts[1].prompt, /## From the orchestrator\n\nkeep the old name as an alias$/);
});

test("changes asked for in a review go to the reasoner", async () => {
	const { deps, prompts } = play({ reasoner: [spec("spec", { Review: "yes: two designs" }), spec(), LANDS], implementer: [DONE] });
	const t = await run(task(), deps);
	resume(t, { answer: "take the other design" }, 0);
	assert.equal((await run(t, deps)).status, "landed");
	assert.match(prompts[1].prompt, /reviewed your spec and wants changes:\n\ntake the other design/);
});

test("a question pauses the task, and the answer continues the same verdict", async () => {
	const { deps, prompts } = play({ reasoner: [spec(), "VERDICT: ask\n## Question\nThere is no hit rate.", LANDS], implementer: [DONE] });
	const t = await run(task(), deps);
	assert.deepEqual([t.status, t.step, t.waiting?.for], ["waiting", "judge", "question"]);
	assert.match(reportText(t, 0), /is paused: the reasoner cannot decide\.\n\nThere is no hit rate\.[^]*start a task for what is missing first/);
	assert.throws(() => resume(t, { accept: true }, 0), /`accept` is for a spec/);
	resume(t, { answer: "the counter says 93%" }, 0);
	assert.equal((await run(t, deps)).status, "landed");
	assert.match(prompts[3].prompt, /^The orchestrator answers:\n\nthe counter says 93%[^]*`land`, `revise`, `next`, `stop` or `ask`/);
});

test("a conflict goes to the implementer, and the result is tested and judged again", async () => {
	const { deps, prompts } = play({ reasoner: [spec(), LANDS, LANDS], implementer: [DONE, DONE], push: [LAND.conflict, 0] });
	const t = await run(task(), deps);
	assert.equal(t.status, "landed");
	assert.match(prompts[3].prompt, /stopped at a conflict:\n\napp\.ts[^]*Do not run git/);
	assert.deepEqual(steps(t).slice(4), ["land", "build", "check", "test", "judge", "land"]);
});

test("too many revisions stop the loop, and an answer starts the count again", async () => {
	const { deps } = play({ reasoner: [spec(), ...Array.from({ length: 4 }, () => spec("revise")), LANDS], implementer: [DONE, DONE, DONE, DONE] });
	const t = await run(task(), deps);
	assert.equal(t.waiting?.for, "limit");
	assert.match(reportText(t, 0), /used up its attempts/);
	resume(t, { answer: "good enough, judge it as it is" }, 0);
	assert.equal(t.attempts.revise, 0);
	assert.equal((await run(t, deps)).status, "landed");
});

test("a reply without the agreed form is asked for again, then fails", async () => {
	const good = play({ reasoner: ["Here is my idea.", spec("spec", { Tests: "" }), spec(), LANDS], implementer: [DONE] });
	assert.equal((await run(task(), good.deps)).status, "landed");
	assert.match(good.prompts[1].prompt, /no verdict line/);
	assert.match(good.prompts[2].prompt, /`## Tests`/);

	const bad = play({ reasoner: ["a", "b", "c"] });
	const t = await run(task(), bad.deps);
	assert.equal(t.status, "failed");
	assert.match(t.why ?? "", /did not reply in the agreed form\. Its last reply:\n\nc/);
});

test("a stopped or failed agent ends the task at its step, and it can go on from there", async () => {
	const { deps, prompts } = play({ reasoner: [spec(), LANDS], implementer: [{ status: "stopped", text: "" }, DONE] });
	const t = await run(task(), deps);
	assert.deepEqual([t.status, t.step], ["stopped", "build"]);
	assert.match(reportText(t, 0), /stopped during the build step[^]*goes on from this step/);
	resume(t, {}, 0);
	assert.equal((await run(t, deps)).status, "landed");
	assert.match(prompts[2].prompt, /^You were interrupted\. Look at what is already done/);
	assert.throws(() => resume(t, {}, 0), /has landed; give a new task a new name/);
});

test("steers the implementer got are shown to the reasoner", async () => {
	const { deps, prompts } = play({ reasoner: [spec(), LANDS], implementer: [{ status: "done", text: DONE, steers: ["use a map"] }] });
	await run(task(), deps);
	assert.match(prompts[2].prompt, /# Messages the implementer got while it worked[^]*- use a map/);
});

test("buildPrompt omits the local check command when running on a transport", () => {
	let called = 0;
	const t = task({ spec: { number: 1, file: "/tasks/t/spec-1.md", text: "## Goal\n\nGoal text", commit: "app: change it" } });
	const { deps } = play({ reasoner: [] });
	deps.checkCommand = () => {
		called++;
		return "orch-check --dir /w";
	};
	const local = buildPrompt(t, deps);
	assert.equal(local, buildPrompt(t, deps, { onTransport: false }));
	assert.match(local, /Check command: `orch-check --dir \/w`/);
	assert.equal(called, 2);

	called = 0;
	const remote = buildPrompt(t, deps, { onTransport: true });
	assert.equal(called, 0);
	assert.doesNotMatch(remote, /Check command|orch-check/);
	assert.match(remote, /orchestrator's machine once your edits are back/);
	assert.match(remote, /what the repo itself offers for a quick check/);
	assert.match(remote, /not as a mismatch/);
	assert.match(remote, /## Goal\n\nGoal text/);

	t.note = retryNote("error: type mismatch");
	called = 0;
	const localRepair = buildPrompt(t, deps);
	assert.match(localRepair, /^The check still fails\. Fix this, and nothing else:\n\nerror: type mismatch/);
	assert.match(localRepair, /Check command: `orch-check --dir \/w`/);
	assert.ok(called > 0);
	called = 0;
	const remoteRepair = buildPrompt(t, deps, { onTransport: true });
	assert.match(remoteRepair, /^The check still fails\. Fix this, and nothing else:\n\nerror: type mismatch/);
	assert.doesNotMatch(remoteRepair, /Check command|orch-check/);
	assert.match(remoteRepair, /orchestrator's machine once your edits are back/);
	assert.equal(called, 0);

	t.note = conflictNote(t, "app.ts");
	called = 0;
	const remoteConflict = buildPrompt(t, deps, { onTransport: true });
	assert.match(remoteConflict, /stopped at a conflict:\n\napp\.ts/);
	assert.match(remoteConflict, /Do not run git/);
	assert.doesNotMatch(remoteConflict, /Check command|orch-check/);
	assert.match(remoteConflict, /orchestrator's machine once your edits are back/);
	assert.equal(called, 0);
});

test("reportText omits the spec count when a spec has no number", () => {
	const t = task({ status: "landed", spec: { text: "fix typo", commit: "docs: fix typo" }, cost: 0.1 });
	const report = reportText(t, 0);
	assert.match(report, /Took 0 min, \$0\.10\.$/);
	assert.doesNotMatch(report, /undefined|spec/);

	const withFlow = task({ status: "landed", spec: { text: "fix typo", commit: "docs: fix typo" }, cost: 0.1, flow: { name: "quick", args: {}, agents: [] } });
	const flowReport = reportText(withFlow, 0);
	assert.match(flowReport, /Took 0 min, flow `quick`, \$0\.10\.$/);
	assert.doesNotMatch(flowReport, /undefined/);

	const none = task({ status: "stopped", why: "no", spec: undefined });
	assert.match(reportText(none, 0), /Took 0 min, no spec, \$0\.00\.$/);
});

test("a config error or a broken step ends the task with the reason", async () => {
	const { deps } = play({ reasoner: [spec()], implementer: [DONE], prepare: [LAND.usage] });
	assert.equal((await run(task(), deps)).status, "failed");
	const broken = play({ reasoner: [spec()], implementer: [DONE] });
	broken.deps.check = async () => {
		throw new Error("no such file");
	};
	assert.match((await run(task(), broken.deps)).why ?? "", /The check step broke: no such file/);
});
