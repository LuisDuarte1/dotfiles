import assert from "node:assert/strict";
import * as fs from "node:fs";
import test from "node:test";
import { type AgentResult, LAND, newTask, type Task } from "./loop.ts";
import { SPEC_SECTIONS } from "./reply.ts";
import { type FlowDeps, nameOf, runTask } from "./steps.ts";
import type { PromptKind } from "./time.ts";

const DIRECT = fs.readFileSync(new URL("./flows/direct.js", import.meta.url), "utf-8");
const spec = () => `VERDICT: spec\n${SPEC_SECTIONS.map((name) => `## ${name}\n${name === "Review" ? "no: small" : name === "Commit" ? "app: change it" : `${name} text`}`).join("\n")}`;
const LANDS = "VERDICT: land\n## Why\ngood";
const DONE = "STATUS: done\nChanged app.ts.";

function play(script: {
	agents: Record<string, (string | AgentResult)[]>;
	check?: number[];
	prepare?: number[];
	push?: number[];
}) {
	const prompts: { role: string; prompt: string; kind?: PromptKind }[] = [];
	let now = 0;
	const deps: FlowDeps = {
		agent: async (_task, agent, prompt, kind) => {
			const role = nameOf(agent);
			prompts.push({ role, prompt, kind });
			const answer = script.agents[role]?.shift();
			assert.ok(answer !== undefined, `unexpected call of ${role}`);
			return typeof answer === "string" ? { status: "done", text: answer, cost: 0.1 } : answer;
		},
		head: async () => "abc1234",
		check: async () => {
			const code = script.check?.shift() ?? 0;
			return { step: "check", code, seconds: 1, output: code ? "error: type mismatch" : "" };
		},
		prepare: async () => {
			const code = script.prepare?.shift() ?? 0;
			return { code, output: code ? "app.ts" : "", commit: "abc1234", results: [{ step: "test", code: 0, seconds: 2, output: "all passed", log: "/logs/test.log" }] };
		},
		push: async () => ({ step: "push", code: script.push?.shift() ?? 0, seconds: 1, output: "app.ts", commit: "abc1234" }),
		changed: async () => true,
		diff: async () => "+new line",
		saveBrief: (_task, number) => `/tasks/t/brief-${number}.md`,
		saveSpec: (_task, number) => `/tasks/t/spec-${number}.md`,
		save: () => {},
		checkCommand: (task) => `orch-check --dir ${task.worktree}`,
		commands: () => "check: make lint",
		rules: () => "",
		now: () => (now += 60_000),
	};
	return { deps, prompts };
}

const run = (code: string, deps: FlowDeps, over: Partial<Task> = {}) =>
	runTask(newTask({ version: 2, name: "t", goal: "make it fast", worktree: "/w", ...over }, 0), deps, { code, args: {}, journal: [], record: () => {} });

test("an implementer on a transport never gets the local check command across build, check repair, and conflict repair", async () => {
	const { deps, prompts } = play({
		agents: { reasoner: [spec(), LANDS, LANDS], implementer: [DONE, DONE, DONE] },
		check: [1, 0],
		push: [LAND.conflict, 0],
	});
	deps.checkCommand = () => {
		throw new Error("checkCommand must not be called");
	};
	const flow = DIRECT.replace('agent("implementer", { model: args.implementer })', 'agent("implementer", { model: args.implementer, container: {} })');
	assert.notEqual(flow, DIRECT);
	const t = await run(flow, deps);
	assert.equal(t.status, "landed", t.why ?? "");
	const impl = prompts.filter((p) => p.role === "implementer");
	assert.deepEqual(
		impl.map((p) => p.kind),
		["build", "repair", "conflict"],
	);
	for (const p of impl) {
		assert.doesNotMatch(p.prompt, /Check command|orch-check/);
		assert.match(p.prompt, /orchestrator's machine once your edits are back/);
		assert.match(p.prompt, /what the repo itself offers for a quick check/);
		assert.match(p.prompt, /not as a mismatch/);
	}
	assert.match(impl[1].prompt, /^The check still fails\. Fix this, and nothing else:\n\nerror: type mismatch/);
	assert.match(impl[2].prompt, /stopped at a conflict:\n\napp\.ts/);
});
