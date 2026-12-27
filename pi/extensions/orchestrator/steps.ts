import { type AgentSpec, type Call, Halt, isReasoning, type JournalEntry, runFlow, stepAt } from "./flow.ts";
import { type AgentResult, buildPrompt, conflictNote, type Deps, end, judgePrompt, LAND, LIMITS as LOOP_LIMITS, newRules, quote, retryNote, specPrompt, type StepResult, type Task, type Wait } from "./loop.ts";
import { parseBuild, parseReply, type Reply, type Verdict } from "./reply.ts";

export const LIMITS = { ...LOOP_LIMITS, runs: 60 } as const;

const SPECS: readonly Verdict[] = ["spec", "revise", "next", "ask", "stop"];
const VERDICTS: readonly Verdict[] = ["land", "revise", "next", "spec", "stop", "ask"];

export interface FlowDeps extends Omit<Deps, "agent" | "prepare"> {
	agent(task: Task, agent: AgentSpec, prompt: string): Promise<AgentResult>;
	prepare(task: Task, options?: { measure?: boolean }): ReturnType<Deps["prepare"]>;
	head(task: Task): Promise<string>;
}

interface Verification {
	repair?: AgentSpec;
	measure?: boolean;
}

export const nameOf = (agent: AgentSpec) => agent.as ?? agent.role;

// The steps a flow is made of. Each one keeps where it is in the task, so a restart in the middle of a
// step goes on there; the journal of the flow only knows the steps that have finished.
export function createSteps(task: Task, deps: FlowDeps): (call: Call, at: string) => Promise<unknown> {
	const go = (step: string, note?: string) => {
		Object.assign(task, { step, note, stepAt: deps.now() });
		task.history.push(`${new Date(deps.now()).toISOString()} ${step}`);
		deps.save(task);
	};
	const pause = (reason: Wait, during: "spec" | "judge", text: string): never => {
		Object.assign(task, { status: "waiting", waiting: { for: reason, during, text }, stepAt: deps.now() });
		deps.save(task);
		throw new Halt();
	};
	const finish = (status: "landed" | "stopped" | "failed", why: string): never => {
		end(task, deps, status, why);
		throw new Halt();
	};

	// One prompt to an agent. The limit is the last line of defence: a flow is a script that somebody
	// wrote for the occasion, and a loop in it that never ends would otherwise only show on the bill.
	const talk = async (agent: AgentSpec, prompt: string): Promise<string> => {
		const name = nameOf(agent);
		if ((task.runs ?? 0) >= LIMITS.runs) pause("runs", "spec", `Its agents have run ${task.runs} times. Look at what it is doing before it goes on.`);
		task.runs = (task.runs ?? 0) + 1;
		const intro = task.interrupted ? "You were interrupted. Look at what is already done, then go on.\n\n" : "";
		task.interrupted = undefined;
		const result = await deps.agent(task, agent, intro + prompt + newRules(task, deps, name));
		task.cost += result.cost ?? 0;
		task.costs = { ...task.costs, [name]: (task.costs?.[name] ?? 0) + (result.cost ?? 0) };
		if (agent.role === "implementer") task.steers.push(...(result.steers ?? []));
		if (result.status === "done") return result.text;
		task.interrupted = true;
		if (result.status === "stopped") return finish("stopped", `The ${name} was stopped while it worked on the ${task.step} step.`);
		return finish("failed", `The ${name} ended with an error: ${result.text}`);
	};

	const reason = async (agent: AgentSpec, prompt: string, allowed: readonly Verdict[]): Promise<Reply> => {
		// The step that asked may be a new one by now, when the flow was edited meanwhile. The answer of the
		// orchestrator then comes with the full prompt, because its note was only for the old step.
		let next = task.unread && !prompt.includes(task.unread) ? `${prompt}\n\n${task.unread}` : prompt;
		for (let tries = 0; ; tries++) {
			const text = await talk(agent, next);
			task.unread = undefined;
			try {
				const reply = parseReply(text, allowed);
				if (reply.followUps) task.followUps.push(reply.followUps);
				return reply;
			} catch (error) {
				if (tries >= LIMITS.reply) finish("failed", `The ${nameOf(agent)} did not reply in the agreed form. Its last reply:${quote(text)}`);
				next = (error as Error).message;
			}
		}
	};

	const take = (reply: Reply, during: "spec" | "judge") => {
		const spec = reply.spec;
		if (!spec) throw new Error(`a ${reply.verdict} verdict has no spec`);
		const number = (task.spec?.number ?? 0) + 1;
		task.spec = { number, file: deps.saveSpec(task, number, spec.text), text: spec.text, commit: spec.commit };
		task.attempts.check = 0;
		task.steers = [];
		if (spec.review) {
			task.note = undefined;
			pause("review", during, spec.reviewWhy || "The reasoner wants it reviewed.");
		}
		return task.spec;
	};

	const askSpec = async (agent: AgentSpec, prompt: string) => {
		if (task.accepted) return task.spec;
		const reply = await reason(agent, task.note ?? prompt, SPECS);
		if (reply.verdict === "ask") pause("question", "spec", reply.sections.get("question") ?? "");
		if (reply.verdict === "stop") finish("stopped", `The reasoner advises against it: ${reply.sections.get("why")}`);
		return take(reply, "spec");
	};

	// A spec that did not work out goes back to the reasoner, because the implementer must not improvise;
	// after a few corrections the goal itself is in doubt, and that is the orchestrator's call.
	const respec = async (agent: AgentSpec, problem: string, fresh: boolean) => {
		if (fresh) {
			task.attempts.spec++;
			go("spec", `${problem}\n\nReply with \`VERDICT: spec\` and the whole corrected spec, or \`ask\` or \`stop\`.`);
			if (task.attempts.spec > LIMITS.spec) pause("limit", "spec", `The spec was corrected ${LIMITS.spec} times and still does not work out. Last problem:${quote(problem)}`);
		}
		return askSpec(agent, problem);
	};

	const judge = async (agent: AgentSpec, input: { diff?: string; notes?: string }) => {
		if (task.accepted) return { is: task.pending, spec: task.spec };
		const prompt = judgePrompt(task, input.diff ?? "", input.notes);
		const reply = await reason(agent, task.note ?? prompt, task.pending ? SPECS : VERDICTS);
		const why = reply.sections.get("why") ?? "";
		if (reply.verdict === "ask") pause("question", task.pending ? "spec" : "judge", reply.sections.get("question") ?? "");
		if (reply.verdict === "stop") return { is: "stop", why };
		if (reply.verdict === "land") {
			task.approved = task.verified?.commit;
			return { is: "land", why, commit: reply.commit };
		}
		// `pending` is set once a new spec was counted, so that changes the orchestrator asks for in its
		// review do not count as another revision or another commit.
		if (!task.pending) {
			const next = reply.verdict === "next";
			if (next) {
				task.finished = (task.finished ?? 0) + 1;
				Object.assign(task, { committed: false, attempts: { check: 0, spec: 0, revise: 0 } });
				if (task.finished >= LIMITS.commits) pause("limit", "judge", `The task has ${task.finished} finished commits and the reasoner wants another one. Its new spec was not built.`);
			} else {
				task.attempts.revise++;
				if (task.attempts.revise > LIMITS.revise) pause("limit", "judge", `The reasoner wants to revise it a ${task.attempts.revise}th time. Its new spec was not built.`);
			}
			task.pending = next ? "next" : "revise";
		}
		return { is: task.pending, spec: take(reply, "judge") };
	};

	const retry = (output: string): string | undefined => {
		task.attempts.check++;
		if (task.attempts.check > LIMITS.check) return `The implementer could not get your spec through the check in ${LIMITS.check} attempts. The last errors:${quote(output)}`;
		go("build", retryNote(output));
		return undefined;
	};

	// Edits until the check passes. What the implementer cannot solve is returned as text for the
	// reasoner, because only a better spec helps then.
	const work = async (agent: AgentSpec): Promise<string | undefined> => {
		for (;;) {
			if (task.step !== "check") {
				const build = parseBuild(await talk(agent, buildPrompt(task, deps)));
				task.report = build.report;
				if (build.status === "mismatch") return `The implementer stopped, because the code does not match your spec:${quote(build.report)}`;
				if (!task.committed && !(await deps.changed(task))) return `The implementer changed nothing. Its report:${quote(build.report)}`;
				go("check");
			}
			const result = await deps.check(task);
			if (result.code === LAND.usage) finish("failed", result.output);
			if (result.code === 0) return undefined;
			const problem = retry(result.output);
			if (problem) return problem;
		}
	};
	const repairing = () => task.step === "build" || task.step === "check";

	const verify = async ({ repair, measure }: Verification) => {
		for (;;) {
			if (repairing()) {
				const problem = await work(repair as AgentSpec);
				if (problem) return { problem };
				go("test");
			}
			const { code, output, results, commit } = await deps.prepare(task, { measure });
			if (code !== LAND.usage && code !== LAND.commit) task.committed = true;
			task.commit = commit ?? task.commit;
			task.results = results;
			if (code === LAND.usage) finish("failed", output);
			if (code === LAND.conflict || code === LAND.commit || code === LAND.check) {
				if (!repair) return { problem: `The change could not be committed, rebased and checked:${quote(output)}` };
				const problem = code === LAND.conflict ? void go("build", conflictNote(task, output)) : retry(output);
				if (problem) return { problem };
				continue;
			}
			const failed = results.filter((result: StepResult) => result.code !== 0).map((result) => result.step);
			task.verified = { commit: await deps.head(task), failed };
			return { results, passed: failed.length === 0, diff: await deps.diff(task) };
		}
	};

	// The one step that publishes something, so what must hold for every flow is checked here: exactly
	// this commit went through check and test, and if something failed, a reasoner approved it anyway.
	const land = async ({ verdict, repair }: { verdict?: { why?: string; commit?: string }; repair?: AgentSpec }) => {
		if (repairing()) return { problem: await work(repair as AgentSpec) };
		const head = await deps.head(task);
		if (task.verified?.commit !== head) finish("failed", "Nothing was pushed: this commit has not been through check and test. A flow has to call `verify()` after every change and before `land()`.");
		if (task.verified?.failed.length && task.approved !== head) finish("failed", `Nothing was pushed: ${task.verified.failed.join(" and ")} failed on this commit, and no reasoner approved it.`);
		task.why = verdict?.why;
		if (verdict?.commit && task.spec) Object.assign(task, { reword: true, spec: { ...task.spec, commit: verdict.commit } });
		const result = await deps.push(task);
		task.commit = result.commit ?? task.commit;
		task.commits = result.commits ?? task.commits;
		if (result.code === 0) finish("landed", task.why ?? "");
		if (!repair || (result.code !== LAND.conflict && result.code !== LAND.check)) finish("failed", result.output);
		const problem = result.code === LAND.conflict ? void go("build", conflictNote(task, result.output)) : retry(result.output);
		return { problem: problem ?? (await work(repair as AgentSpec)) };
	};

	return async ({ name, input, agent }, at) => {
		const fresh = task.at !== at;
		if (fresh) Object.assign(task, { at, note: undefined, pending: undefined, accepted: undefined });
		const who = agent as AgentSpec;
		switch (name.slice(name.lastIndexOf(".") + 1)) {
			case "spec":
				if (fresh) go("spec");
				return askSpec(who, specPrompt(task, deps));
			case "respec":
				return respec(who, String(input), fresh);
			case "build":
				if (fresh) {
					const spec = input as Task["spec"];
					if (!spec?.text) throw new Error("`build` needs a spec, for example the one that `spec()` returned");
					Object.assign(task, { spec: { ...task.spec, ...spec } });
					go("build");
				}
				return { problem: await work(who) };
			case "verify":
				if (fresh) go("test");
				return verify((input ?? {}) as Verification);
			case "judge":
				if (fresh) go("judge");
				return judge(who, (input ?? {}) as { diff?: string; notes?: string });
			case "ask":
				if (fresh) go(nameOf(who));
				return { text: await talk(who, String(input)) };
			case "land":
				if (fresh) go("land");
				return land(input as Parameters<typeof land>[0]);
			case "stop":
				return finish("stopped", String(input ?? "The flow stopped it."));
			default:
				throw new Error(`there is no step "${name}"`);
		}
	};
}

export interface FlowInit {
	code: string;
	args: Record<string, unknown>;
	journal: JournalEntry[];
	record(journal: JournalEntry[]): void;
}

// Runs until the task has landed, ended, or needs the orchestrator. Code makes every handoff, so a
// whole round of spec, build, test and verdict costs the orchestrator's model nothing.
export async function runTask(task: Task, deps: FlowDeps, { code, args, journal, record }: FlowInit): Promise<Task> {
	const { name, goal, context, worktree, from } = task;
	try {
		await runFlow({ code, args, journal, record, task: { name, goal, context, worktree, from }, step: createSteps(task, deps) });
		end(task, deps, "stopped", "Its flow came to its end without `land()` or `stop()`.");
	} catch (error) {
		if (!(error instanceof Halt)) end(task, deps, "failed", `The ${task.step} step broke: ${error instanceof Error ? error.message : String(error)}`);
	}
	return task;
}

export interface Continue {
	answer?: string;
	accept?: boolean;
}

// An answer is for the reasoner. If it is not the reasoner's turn, its last step is opened again, so
// that it can decide anew, and the steps after that one are forgotten.
function reopen(task: Task, journal: JournalEntry[]): void {
	const current = task.at?.split(" ");
	if (current && isReasoning(current[1]) && Number(current[0]) >= journal.length) return;
	const last = journal.findLastIndex((entry) => isReasoning(entry.name));
	if (last < 0) return;
	const { is, spec } = journal[last].value as { is?: string; spec?: unknown };
	Object.assign(task, { at: stepAt(last, journal[last]), pending: spec ? is : undefined, accepted: undefined });
	journal.length = last;
}

// Errors here are read by the orchestrator's model, so each says which argument is missing, and the
// task stays as it was until the call is right.
export function continueTask(task: Task, journal: JournalEntry[], { answer, accept }: Continue, now: number): void {
	const text = answer?.trim();
	const { waiting } = task;
	if (task.status === "landed") throw new Error(`"${task.name}" has landed; give a new task a new name.`);
	if (waiting?.for === "runs" && accept) {
		if (text) throw new Error("Pass `accept: true` to go on as it is, or `answer` for the reasoner, not both.");
	} else if (waiting && accept) {
		if (waiting.for !== "review") throw new Error("`accept` is for a spec that waits for a review; pass `answer` instead.");
		if (text && task.spec) task.spec.text += `\n\n## From the orchestrator\n\n${text}`;
		Object.assign(task, { accepted: true, note: undefined });
	} else if (waiting) {
		if (!text) throw new Error(waiting.for === "review" ? "Pass `accept: true`, or `answer` with what to change in the spec." : "Pass `answer` for the reasoner.");
		reopen(task, journal);
		const intro = waiting.for === "review" ? "The orchestrator reviewed your spec and wants changes" : "The orchestrator answers";
		const verdicts = waiting.during === "judge" && !task.pending ? "`land`, `revise`, `next`, `stop` or `ask`" : "`spec`, `ask` or `stop`";
		task.unread = `${intro}:\n\n${text}`;
		task.note = `${task.unread}\n\nGo on, and reply with ${verdicts}.`;
	} else if (text) {
		reopen(task, journal);
		task.unread = `The orchestrator says:\n\n${text}`;
		task.note = `${task.unread}\n\nGo on, and reply with a verdict.`;
	}
	if (waiting?.for === "limit") task.attempts = { check: 0, spec: 0, revise: 0 };
	if (waiting) task.runs = 0;
	Object.assign(task, { status: "running", waiting: undefined, stepAt: now, why: undefined });
}
