// The loop of tasks that started before flows. It stays until those are done; new tasks run in
// steps.ts, which shares the task, its prompts and its report with this file.
import type { AgentSpec } from "./flow.ts";
import { type Build, parseBuild, parseReply, type Reply, type Verdict } from "./reply.ts";

export type Step = "spec" | "build" | "check" | "test" | "judge" | "land";
export type Status = "running" | "waiting" | "landed" | "stopped" | "failed";
export type Role = "reasoner" | "implementer";
export type Wait = "review" | "question" | "limit" | "runs";

export interface StepResult {
	step: string;
	code: number;
	seconds: number;
	output: string;
	log?: string;
}

// Saved as JSON after every step, so a task that a restart interrupted goes on where it was;
// fields may be added, but one that changes its meaning needs a new version.
export interface Task {
	version: 1 | 2;
	name: string;
	goal: string;
	context?: string;
	worktree: string;
	base?: string;
	from?: string;
	status: Status;
	step: string;
	waiting?: { for: Wait; during: "spec" | "judge"; text: string };
	spec?: { number?: number; file?: string; text: string; commit: string };
	note?: string;
	attempts: { check: number; spec: number; revise: number };
	committed: boolean;
	// Finished commits below the one the current spec is for, and the session rules each role has seen;
	// both are missing in tasks that an older version saved.
	finished?: number;
	rulesSent?: Record<string, string>;
	interrupted?: boolean;
	results: StepResult[];
	report?: string;
	steers: string[];
	why?: string;
	reword?: boolean;
	commit?: string;
	commits?: string[];
	followUps: string[];
	cost: number;
	startedAt: number;
	stepAt: number;
	history: string[];
	// Version 2, a task that runs a flow: which one, where in it the task is, and what its steps know.
	// `verified` and `approved` say which commit was tested, and which one a reasoner wants to land.
	flow?: { name: string; args: Record<string, unknown>; agents: AgentSpec[] };
	at?: string;
	pending?: "revise" | "next";
	accepted?: boolean;
	verified?: { commit: string; failed: string[] };
	approved?: string;
	unread?: string;
	asked?: string[];
	briefs?: number;
	asks?: number;
	runs?: number;
	costs?: Record<string, number>;
	models?: Record<string, string>;
}

export interface AgentResult {
	status: string;
	text: string;
	steers?: string[];
	cost?: number;
	model?: string;
	handover?: { tool: string; data: unknown }[];
}

export interface Deps {
	agent(task: Task, role: Role, prompt: string): Promise<AgentResult>;
	check(task: Task): Promise<StepResult>;
	prepare(task: Task): Promise<{ code: number; output: string; results: StepResult[]; commit?: string }>;
	push(task: Task): Promise<StepResult & { commit?: string; commits?: string[] }>;
	changed(task: Task): Promise<boolean>;
	diff(task: Task, options?: { whole?: boolean }): Promise<string>;
	saveSpec(task: Task, number: number, text: string): string;
	save(task: Task): void;
	checkCommand(task: Task): string;
	commands(task: Task): string;
	rules(): string;
	now(): number;
}

export const LAND = { usage: 2, commit: 10, conflict: 11, check: 12, test: 13, measure: 14, push: 15 } as const;

export const LIMITS = { check: 3, spec: 3, revise: 3, reply: 2, commits: 8 } as const;

export function newTask(init: Pick<Task, "name" | "goal" | "worktree"> & Partial<Task>, now: number): Task {
	return {
		version: 1,
		status: "running",
		step: "spec",
		attempts: { check: 0, spec: 0, revise: 0 },
		committed: false,
		results: [],
		steers: [],
		followUps: [],
		cost: 0,
		startedAt: now,
		stepAt: now,
		history: [],
		...init,
	};
}

export const quote = (text: string) => `\n\n${text.trim()}\n`;

type Texts = Pick<Deps, "commands" | "checkCommand" | "rules">;

export function specPrompt(task: Task, deps: Texts, brief?: string): string {
	if (task.note) return task.note;
	const reading = brief ? "Your scout has read the code there." : "Read the code there too, by absolute path: your own working directory may be another checkout.";
	return [
		"Write the spec for this task. Reply with `VERDICT: spec`, or `ask` or `stop`.",
		`# Goal\n\n${task.goal}`,
		task.context ? `# Context\n\n${task.context}` : undefined,
		`# Where\n\nWorktree: ${task.worktree}\nThe change is made there. ${reading}\n\n${deps.commands(task)}`,
		brief ? `# The brief of your scout\n\nPaths are relative to the worktree. A program copied every code block.\n\n${brief}` : undefined,
	]
		.filter(Boolean)
		.join("\n\n");
}

const TRANSPORT_CHECK =
	"The configured check and test run on the orchestrator's machine once your edits are back; run what the repo itself offers for a quick check. If the spec names a check or test command that is missing here, treat it as running later on the orchestrator's machine, not as a mismatch.";

export function buildPrompt(task: Task, deps: Texts, { onTransport = false }: { onTransport?: boolean } = {}): string {
	const check = onTransport ? TRANSPORT_CHECK : `Check command: \`${deps.checkCommand(task)}\``;
	if (task.note) return `${task.note}\n\n${check}`;
	const earlier = (task.spec?.number ?? 1) > 1 ? " It replaces the earlier spec; your earlier edits are still in the worktree." : "";
	const again = task.finished && !task.committed ? " It is the next change of this task; the earlier ones are finished and already in the worktree." : earlier;
	return `Carry out this spec in the worktree ${task.worktree}.${again}\n\n${check}\n\n${task.spec?.text}`;
}

export function judgePrompt(task: Task, diff: string, notes?: string): string {
	if (task.note) return task.note;
	const results = task.results
		.map((r) => `## ${r.step}: ${r.code === 0 ? "passed" : `FAILED (status ${r.code})`} in ${r.seconds}s${r.log ? `, full output: ${r.log}` : ""}\n\n${r.output.trim() || "(no output)"}`)
		.join("\n\n");
	const steers = task.steers.length > 0 ? `# Messages the implementer got while it worked\n\nThey may differ from your spec.\n\n${task.steers.map((s) => `- ${s}`).join("\n")}` : undefined;
	return [
		"Your spec is built and tested. Judge it: reply with `VERDICT: land`, `revise`, `next`, `stop` or `ask`. If the commit message should say something else now, for example measured numbers, add the whole new message to `land` as `## Commit`.",
		`# The whole task so far\n\n${diff}`,
		`# Results\n\n${results || "(nothing ran)"}`,
		`# The implementer's report\n\n${task.report || "(none)"}`,
		steers,
		notes?.trim() ? `# Notes from others who looked at it\n\n${notes.trim()}` : undefined,
	]
		.filter(Boolean)
		.join("\n\n");
}

function go(task: Task, deps: Deps, step: Step, note?: string): void {
	task.step = step;
	task.note = note;
	task.stepAt = deps.now();
	task.history.push(`${new Date(deps.now()).toISOString()} ${step}`);
	deps.save(task);
}

function wait(task: Task, deps: Deps, reason: Wait, during: "spec" | "judge", text: string): void {
	task.status = "waiting";
	task.waiting = { for: reason, during, text };
	task.stepAt = deps.now();
	deps.save(task);
}

export function end(task: Task, deps: Pick<Deps, "save" | "now">, status: "landed" | "stopped" | "failed", why: string): void {
	task.status = status;
	task.why = why;
	task.stepAt = deps.now();
	deps.save(task);
}

// Every agent gets the session's rules with its first prompt, and again with the next one after they
// changed, so a rule the user gives now also reaches the tasks that are already running.
export function newRules(task: Task, deps: Texts, role: string): string {
	const rules = deps.rules().trim();
	const sent = task.rulesSent?.[role] ?? "";
	if (rules === sent) return "";
	task.rulesSent = { ...task.rulesSent, [role]: rules };
	if (!rules) return "\n\nThe rules of this session that you got earlier no longer apply.";
	return `\n\n# Rules of this session\n\nThey come from the user, on top of the repo's own rules${sent ? ", and replace the ones you got earlier" : ""}.\n\n${rules}`;
}

async function ask(task: Task, deps: Deps, role: Role, prompt: string): Promise<string | undefined> {
	const intro = task.interrupted ? "You were interrupted. Look at what is already done, then go on.\n\n" : "";
	task.interrupted = undefined;
	const result = await deps.agent(task, role, intro + prompt + newRules(task, deps, role));
	task.cost += result.cost ?? 0;
	if (result.model) {
		task.costs = { ...task.costs, [role]: (task.costs?.[role] ?? 0) + (result.cost ?? 0) };
		task.models = { ...task.models, [role]: result.model };
	}
	if (role === "implementer") task.steers.push(...(result.steers ?? []));
	if (result.status === "done") return result.text;
	task.interrupted = true;
	if (result.status === "stopped") end(task, deps, "stopped", `The ${role} was stopped while it worked on the ${task.step} step.`);
	else end(task, deps, "failed", `The ${role} ended with an error: ${result.text}`);
	return undefined;
}

async function reason(task: Task, deps: Deps, prompt: string, allowed: readonly Verdict[]): Promise<Reply | undefined> {
	let next = prompt;
	for (let tries = 0; ; tries++) {
		const text = await ask(task, deps, "reasoner", next);
		if (text === undefined) return undefined;
		try {
			const reply = parseReply(text, allowed);
			if (reply.followUps) task.followUps.push(reply.followUps);
			return reply;
		} catch (error) {
			if (tries >= LIMITS.reply) {
				end(task, deps, "failed", `The reasoner did not reply in the agreed form. Its last reply:${quote(text)}`);
				return undefined;
			}
			next = (error as Error).message;
		}
	}
}

function takeSpec(task: Task, deps: Deps, reply: Reply, during: "spec" | "judge"): void {
	const spec = reply.spec;
	if (!spec) return;
	const number = (task.spec?.number ?? 0) + 1;
	task.spec = { number, file: deps.saveSpec(task, number, spec.text), text: spec.text, commit: spec.commit };
	task.attempts.check = 0;
	task.steers = [];
	if (spec.review) {
		task.note = undefined;
		return wait(task, deps, "review", during, spec.reviewWhy || "The reasoner wants it reviewed.");
	}
	go(task, deps, "build");
}

// A spec that did not work out goes back to the reasoner, because the implementer must not improvise;
// after a few corrections the goal itself is in doubt, and that is the orchestrator's call.
function respec(task: Task, deps: Deps, problem: string): void {
	task.attempts.spec++;
	if (task.attempts.spec > LIMITS.spec) return wait(task, deps, "limit", "spec", `The spec was corrected ${LIMITS.spec} times and still does not work out. Last problem:${quote(problem)}`);
	go(task, deps, "spec", `${problem}\n\nReply with \`VERDICT: spec\` and the whole corrected spec, or \`ask\` or \`stop\`.`);
}

async function specStep(task: Task, deps: Deps): Promise<void> {
	const reply = await reason(task, deps, specPrompt(task, deps), ["spec", "revise", "next", "ask", "stop"]);
	if (!reply) return;
	if (reply.verdict === "ask") return wait(task, deps, "question", "spec", reply.sections.get("question") ?? "");
	if (reply.verdict === "stop") return end(task, deps, "stopped", `The reasoner advises against it: ${reply.sections.get("why")}`);
	takeSpec(task, deps, reply, "spec");
}

async function buildStep(task: Task, deps: Deps): Promise<void> {
	const text = await ask(task, deps, "implementer", buildPrompt(task, deps));
	if (text === undefined) return;
	const build: Build = parseBuild(text);
	task.report = build.report;
	if (build.status === "mismatch") return respec(task, deps, `The implementer stopped, because the code does not match your spec:${quote(build.report)}`);
	if (!task.committed && !(await deps.changed(task))) return respec(task, deps, `The implementer changed nothing. Its report:${quote(build.report)}`);
	go(task, deps, "check");
}

function checkFailed(task: Task, deps: Deps, output: string): void {
	task.attempts.check++;
	if (task.attempts.check > LIMITS.check) {
		return respec(task, deps, `The implementer could not get your spec through the check in ${LIMITS.check} attempts. The last errors:${quote(output)}`);
	}
	go(task, deps, "build", retryNote(output));
}

export const retryNote = (output: string) => `The check still fails. Fix this, and nothing else:${quote(output)}`;

export function conflictNote(task: Task, output: string): string {
	const files = `Rebasing your change onto the newest base stopped at a conflict:${quote(output)}`;
	return `${files}\nThe conflict markers are in the files in ${task.worktree}. Edit them so that both sides keep their intent, and remove the markers. Do not run git; the rebase continues by itself when you are done.`;
}

const conflicted = (task: Task, deps: Deps, output: string) => go(task, deps, "build", conflictNote(task, output));

async function checkStep(task: Task, deps: Deps): Promise<void> {
	const result = await deps.check(task);
	if (result.code === LAND.usage) return end(task, deps, "failed", result.output);
	if (result.code !== 0) return checkFailed(task, deps, result.output);
	go(task, deps, "test");
}

async function testStep(task: Task, deps: Deps): Promise<void> {
	const { code, output, results, commit } = await deps.prepare(task);
	if (code !== LAND.usage && code !== LAND.commit) task.committed = true;
	task.commit = commit ?? task.commit;
	task.results = results;
	if (code === LAND.usage) return end(task, deps, "failed", output);
	if (code === LAND.conflict) return conflicted(task, deps, output);
	if (code === LAND.commit || code === LAND.check) return checkFailed(task, deps, output);
	go(task, deps, "judge");
}

async function judgeStep(task: Task, deps: Deps): Promise<void> {
	const prompt = judgePrompt(task, task.note ? "" : await deps.diff(task));
	const reply = await reason(task, deps, prompt, ["land", "revise", "next", "spec", "stop", "ask"]);
	if (!reply) return;
	if (reply.verdict === "ask") return wait(task, deps, "question", "judge", reply.sections.get("question") ?? "");
	if (reply.verdict === "stop") return end(task, deps, "stopped", `The reasoner advises against landing it: ${reply.sections.get("why")}`);
	if (reply.verdict === "land") {
		task.why = reply.sections.get("why");
		if (reply.commit && task.spec) Object.assign(task, { reword: true, spec: { ...task.spec, commit: reply.commit } });
		return go(task, deps, "land");
	}
	if (reply.verdict === "next") {
		task.finished = (task.finished ?? 0) + 1;
		Object.assign(task, { committed: false, attempts: { check: 0, spec: 0, revise: 0 } });
		if (task.finished >= LIMITS.commits) return wait(task, deps, "limit", "judge", `The task has ${task.finished} finished commits and the reasoner wants another one. Its new spec was not built.`);
		return takeSpec(task, deps, reply, "judge");
	}
	task.attempts.revise++;
	if (task.attempts.revise > LIMITS.revise) return wait(task, deps, "limit", "judge", `The reasoner wants to revise it a ${task.attempts.revise}th time. Its new spec was not built.`);
	takeSpec(task, deps, reply, "judge");
}

async function landStep(task: Task, deps: Deps): Promise<void> {
	const result = await deps.push(task);
	task.commit = result.commit ?? task.commit;
	task.commits = result.commits ?? task.commits;
	if (result.code === 0) return end(task, deps, "landed", task.why ?? "");
	if (result.code === LAND.conflict) return conflicted(task, deps, result.output);
	if (result.code === LAND.check) return checkFailed(task, deps, result.output);
	end(task, deps, "failed", result.output);
}

const STEPS: Record<Step, (task: Task, deps: Deps) => Promise<void>> = {
	spec: specStep,
	build: buildStep,
	check: checkStep,
	test: testStep,
	judge: judgeStep,
	land: landStep,
};

// Runs until the task has landed, ended, or needs the orchestrator. Code makes every handoff, so a
// whole round of spec, build, test and verdict costs the orchestrator's model nothing.
export async function run(task: Task, deps: Deps): Promise<Task> {
	while (task.status === "running") {
		try {
			await STEPS[task.step as Step](task, deps);
		} catch (error) {
			end(task, deps, "failed", `The ${task.step} step broke: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return task;
}

export interface Continue {
	answer?: string;
	accept?: boolean;
}

// Errors here are read by the orchestrator's model, so each says which argument is missing, and the
// task stays as it was until the call is right.
export function resume(task: Task, { answer, accept }: Continue, now: number): void {
	const text = answer?.trim();
	const waiting = task.waiting;
	if (task.status === "landed") throw new Error(`"${task.name}" has landed; give a new task a new name.`);
	if (waiting) {
		if (accept) {
			if (waiting.for !== "review") throw new Error("`accept` is for a spec that waits for a review; pass `answer` instead.");
			if (text && task.spec) task.spec.text += `\n\n## From the orchestrator\n\n${text}`;
			Object.assign(task, { step: "build", note: undefined });
		} else {
			if (!text) throw new Error(waiting.for === "review" ? "Pass `accept: true`, or `answer` with what to change in the spec." : "Pass `answer` for the reasoner.");
			const intro = waiting.for === "review" ? "The orchestrator reviewed your spec and wants changes" : "The orchestrator answers";
			const verdicts = waiting.during === "judge" && waiting.for !== "review" ? "`land`, `revise`, `next`, `stop` or `ask`" : "`spec`, `ask` or `stop`";
			const step = waiting.during === "judge" && waiting.for !== "review" ? "judge" : "spec";
			Object.assign(task, { step, note: `${intro}:\n\n${text}\n\nGo on, and reply with ${verdicts}.` });
		}
		if (waiting.for === "limit") task.attempts = { check: 0, spec: 0, revise: 0 };
	} else if (text) {
		Object.assign(task, { step: task.committed ? "judge" : "spec", note: `The orchestrator says:\n\n${text}\n\nGo on, and reply with a verdict.` });
	}
	Object.assign(task, { status: "running", waiting: undefined, stepAt: now, why: undefined });
}

const duration = (ms: number) => {
	const minutes = Math.round(ms / 60_000);
	return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};

// Whether a variation is worth it only shows in what it costs, so the flow, every model and tool list
// that it sets, and the cost of each agent are always named together.
function flowText({ flow }: Task): string {
	if (!flow) return "";
	const set = flow.agents
		.filter((agent) => agent.model || agent.tools)
		.map((agent) => `${agent.as ?? agent.role}${agent.model ? ` on ${agent.model}` : ""}${agent.tools ? ` with ${agent.tools.join(", ")}` : ""}`);
	return `flow \`${flow.name}\`${set.length > 0 ? ` (${set.join("; ")})` : ""}, `;
}

function costText({ costs, models }: Task): string {
	const names = [...new Set([...Object.keys(costs ?? {}), ...Object.keys(models ?? {})])];
	if (names.length === 0) return "";
	if (names.length === 1 && !models?.[names[0]]) return "";
	const items = names
		.sort((a, b) => (costs?.[b] ?? 0) - (costs?.[a] ?? 0))
		.map((name) => {
			const model = models?.[name] ? ` on ${models[name]}` : "";
			const cost = costs?.[name] !== undefined ? ` $${costs[name].toFixed(2)}` : "";
			return `${name}${model}${cost}`;
		});
	return ` (${items.join(", ")})`;
}

// The one message the orchestrator gets about a task. The follow-ups come last, where they are not
// overlooked, because it has to decide on each of them.
export function reportText(task: Task, now: number): string {
	const call = (args: string) => `\`delegate({ name: "${task.name}", ${args} })\``;
	const lines: string[] = [];
	if (task.status === "landed") {
		lines.push(`Task "${task.name}" landed${task.commit ? ` as ${task.commit}` : ""}: ${task.spec?.commit.split("\n")[0] ?? task.goal}`);
		if ((task.commits?.length ?? 0) > 1) lines.push(`Its commits:\n${task.commits?.map((commit) => `- ${commit}`).join("\n")}`);
		if (task.why) lines.push(`Why the reasoner approved it:\n\n${task.why}`);
	} else if (task.waiting?.for === "review") {
		lines.push(`Task "${task.name}" waits for your review of its spec: ${task.waiting.text}`);
		lines.push(`${task.spec?.text}`);
		lines.push(`Accept it with ${call("accept: true")}, or say what to change with ${call('answer: "..."')}.`);
	} else if (task.waiting?.for === "runs") {
		lines.push(`Task "${task.name}" is paused during the ${task.step} step. ${task.waiting.text}`);
		lines.push(`Let it go on with ${call("accept: true")}, tell the reasoner what to change with ${call('answer: "..."')}, or change its flow first.`);
	} else if (task.waiting) {
		const what = task.waiting.for === "question" ? "is paused: the reasoner cannot decide." : "is paused: it used up its attempts.";
		lines.push(`Task "${task.name}" ${what}\n\n${task.waiting.text}`);
		lines.push(`Answer it, ask the user, or start a task for what is missing first. Then continue it with ${call('answer: "..."')}.`);
	} else {
		lines.push(`Task "${task.name}" ${task.status} during the ${task.step} step.\n\n${task.why}`);
		if (task.finished) lines.push(`Its first ${task.finished} commit${task.finished === 1 ? " is" : "s are"} finished and judged good, but not pushed.`);
		lines.push(`Its worktree is ${task.worktree}. \`delegate({ name: "${task.name}" })\` goes on from this step, and \`answer\` gives the reasoner new instructions.`);
	}
	const ran = task.results.map((r) => `${r.step} ${r.code === 0 ? "passed" : "failed"} (${r.seconds}s)`).join(", ");
	const rounds = task.spec ? (typeof task.spec.number === "number" ? `${task.spec.number} spec${task.spec.number === 1 ? "" : "s"}, ` : "") : "no spec, ";
	lines.push(`${ran ? `Last results: ${ran}. ` : ""}Took ${duration(now - task.startedAt)}, ${flowText(task)}${rounds}$${task.cost.toFixed(2)}${costText(task)}.`);
	if (task.followUps.length > 0) {
		lines.push(`The reasoner's follow-ups. Decide on each one: start it now, keep it for later, or drop it with a reason.\n\n${task.followUps.join("\n")}`);
		task.followUps = [];
	}
	return lines.join("\n\n");
}
