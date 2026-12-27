// Orchestrator mode: /orchestrator turns this session into one that runs other agents. It adds the
// rules, the `delegate` loop, earlier compaction on large models, and results that arrive together.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AgentToolResult,
	defineTool,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { discoverAgents } from "../subagent/agents.ts";
import { collectTransports, type SubagentTransport } from "../subagent/transport.ts";
import { ASK_SCOUT } from "./brief.ts";
import { registerHandovers } from "./child.ts";
import { configPath, describeConfig, readConfig, type RepoConfig, setupText } from "./config.ts";
import { filesText, readRules } from "./files.ts";
import { AGENT_OPTIONS, type AgentSpec, findFlow, flowDirs, type JournalEntry, rehearse } from "./flow.ts";
import { Inbox, type Message } from "./inbox.ts";
import { type AgentResult, type Deps, newTask, reportText, resume, run, type Task } from "./loop.ts";
import { COMPACT_INSTRUCTIONS, compactLimit, GOAL_ENTRY, goalOf, goalText, MODE_ENTRY, modeOf } from "./mode.ts";
import { formatModels, modelFor, resolveFlowModels } from "./models.ts";
import { agentName, answerOf, createDeps, describeLive, describeTask, type Live, mayEdit, mentionedFiles, repoId } from "./runtime.ts";
import { continueTask, type FlowDeps, nameOf, runTask } from "./steps.ts";
import { formatLimitNotice, limitMinutes, type LookSnapshot, type PromptKind, validateMinutes, watchPrompt } from "./time.ts";

const DELIVER_EVENT = "deferred:deliver";
const JOBS_EVENT = "jobs:running";
const TASK_MESSAGE = "orchestrator-task";
const STATUS_KEY = "orchestrator";
const TOOLS = ["delegate", "tasks"];
const NAME = /^[A-Za-z0-9][\w.-]{0,57}$/;
const THREAD_NAME_MAX = 64;
const DEFAULT_FLOW = "default";
const READING = ["read", "bash", "grep", "find", "ls"];
const STATE_KEY = Symbol.for("pi.orchestrator.state");
const STATE_VERSION = 1;
const ROOT = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "orchestrator", "sessions");

// A /reload re-imports this module while tasks run, so they live process-wide, and the instance
// that is current sends their results.
interface State {
	version: number;
	on: boolean;
	compacting: boolean;
	closing: boolean;
	live: Map<string, Live>;
	inbox: Inbox;
	pi?: ExtensionAPI;
	ctx?: ExtensionContext;
	transports?: SubagentTransport[];
	onReady?: (() => void)[];
}

function sharedState(): State {
	const slot = globalThis as { [STATE_KEY]?: State };
	const current = slot[STATE_KEY];
	if (current?.version === STATE_VERSION) return current;
	const state: State = {
		version: STATE_VERSION,
		on: false,
		compacting: false,
		closing: false,
		live: new Map(),
		transports: [],
		inbox: new Inbox({
			send: (message, options) => state.pi?.sendMessage(message as Parameters<ExtensionAPI["sendMessage"]>[0], options),
			idle: () => state.ctx?.isIdle() === true,
			blocked: () => state.compacting || !state.pi,
		}),
	};
	slot[STATE_KEY] = state;
	return state;
}

const sessionRoot = (ctx: ExtensionContext) => path.join(ROOT, ctx.sessionManager.getSessionId());

function loadTasks(root: string): Task[] {
	const tasks: Task[] = [];
	for (const name of fs.existsSync(root) ? fs.readdirSync(root) : []) {
		try {
			const task: Task = JSON.parse(fs.readFileSync(path.join(root, name, "task.json"), "utf-8"));
			if (task.version === 1 || task.version === 2) tasks.push(task);
		} catch {}
	}
	return tasks.sort((a, b) => a.startedAt - b.startedAt);
}

function saveJson(file: string, value: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 1));
	fs.renameSync(`${file}.tmp`, file);
}

const saveTask = (root: string, task: Task) => saveJson(path.join(root, task.name, "task.json"), task);

// Each task runs its own copy of its flow, so an edit of the original never changes a running task,
// and the orchestrator can change this one task by editing the copy.
const flowFile = (root: string, name: string) => path.join(root, name, "flow.js");
const journalFile = (root: string, name: string) => path.join(root, name, "journal.json");

function loadJournal(root: string, name: string): JournalEntry[] {
	try {
		return JSON.parse(fs.readFileSync(journalFile(root, name), "utf-8"));
	} catch {
		return [];
	}
}

// Everything that can be wrong with a flow and is known before it starts is said here, because later
// it would only show after a spec has been paid for.
async function examine(
	ctx: ExtensionContext,
	name: string,
	code: string,
	args: Record<string, unknown>,
	task: Task,
	transports: SubagentTransport[],
): Promise<{ steps: string[]; agents: AgentSpec[] }> {
	const refuse = (why: string) => new Error(`Flow "${name}" was not started. ${why}`);
	const { steps, agents } = await rehearse(code, args, { name: task.name, goal: task.goal, context: task.context, worktree: task.worktree, from: task.from }).catch((error) => {
		throw refuse((error as Error).message);
	});
	const files = discoverAgents(ctx.cwd);
	const known: string[] = [...AGENT_OPTIONS, ...transports.map((t) => t.param)];
	for (const agent of agents) {
		const unknown = Object.keys(agent).filter((key) => key !== "role" && !known.includes(key));
		if (unknown.length > 0) throw refuse(`Unknown option${unknown.length === 1 ? "" : "s"} for ${nameOf(agent)}: ${unknown.join(", ")}. Known: ${known.join(", ")}.`);
		const chosen = transports.filter((t) => agent[t.param] !== undefined);
		if (chosen.length > 1) throw refuse(`${nameOf(agent)} cannot use more than one transport (${chosen.map((t) => t.param).join(", ")}).`);
		const transport = chosen[0];
		if (transport && !transport.resolve) throw refuse(`${nameOf(agent)} cannot use \`${transport.param}\`: that transport cannot continue named subagents.`);
		if (transport && agent.from && !transport.supportsFromFile) {
			throw refuse(`${nameOf(agent)} cannot use \`from\` with \`${transport.param}\`: that transport cannot start from a session file.`);
		}
		const file = files.find((known) => known.name === agent.role);
		if (!file) throw refuse(`There is no agent "${agent.role}". Known: ${files.map((file) => file.name).join(", ")}.`);
		const [provider, ...model] = (agent.model ?? "").split("/");
		if (agent.model && !ctx.modelRegistry.find(provider, model.join("/"))) throw refuse(`Unknown model "${agent.model}" for ${nameOf(agent)}; use an exact provider/model-id.`);
		const tools = agent.tools ?? (agent.asks ? [ASK_SCOUT] : file.tools);
		const asking = tools?.includes(ASK_SCOUT) ?? false;
		if (asking && !agent.asks) throw refuse(`${nameOf(agent)} can only ask, but has nobody to ask: give it \`asks: scout\`, or reading tools with \`tools: ${JSON.stringify(READING)}\`.`);
		if (agent.asks && !asking) throw refuse(`${nameOf(agent)} has a scout, but its \`tools\` leave out "${ASK_SCOUT}".`);
		if (agentName(task, agent).length > THREAD_NAME_MAX) throw refuse(`"${agentName(task, agent)}" is too long for the name of a subagent; use a shorter task name.`);
		const badMinutes = validateMinutes(agent.minutes, nameOf(agent));
		if (badMinutes) throw refuse(badMinutes);
	}
	return { steps, agents };
}

// Tasks from before flows have no steps to give a reasoner a brief, so theirs keeps on reading by
// itself, whatever tools its agent file allows by the time the task goes on.
const forLoop = (deps: FlowDeps): Deps => ({
	...deps,
	agent: (task, role, prompt) => deps.agent(task, role === "reasoner" ? { role, tools: READING, from: task.spec ? undefined : task.from } : { role }, prompt),
});

const textOf = (result: AgentToolResult<unknown>) => result.content.map((part) => (part.type === "text" ? part.text : "")).join("");

export default function orchestrator(pi: ExtensionAPI) {
	if (process.env.PI_SUBAGENT_CHILD === "1") return registerHandovers(pi);
	const state = sharedState();

	const refreshStatus = () => {
		const count = state.live.size;
		state.ctx?.ui.setStatus(STATUS_KEY, state.on ? `orchestrator${count > 0 ? ` · ${count} task${count === 1 ? "" : "s"}` : ""}` : undefined);
		state.pi?.events.emit(JOBS_EVENT, { source: "orchestrator", running: count });
	};

	const activate = (on: boolean) => {
		state.on = on;
		const active = pi.getActiveTools().filter((name) => !TOOLS.includes(name));
		pi.setActiveTools(on ? [...active, ...TOOLS] : active);
		refreshStatus();
	};

	// Every agent call goes through the subagent tool, so it shows up in /subagents and in `agent`,
	// and can be steered or stopped there like any other.
	const callAgent = async (ctx: ExtensionToolContext, live: Live, dir: string, agent: AgentSpec, prompt: string, kind?: PromptKind): Promise<AgentResult> => {
		const { task, controller } = live;
		const name = agentName(task, agent);
		live.agent = name;
		const call = async (extra: Record<string, unknown>) => {
			const { result, isError } = await ctx.executeTool("subagent", { name, task: prompt, cwd: task.worktree, ...extra }, { signal: controller.signal });
			return { result, text: textOf(result), isError };
		};
		let finished = false;
		const minutes = kind ? limitMinutes(agent, kind) : undefined;
		const stopWatch = minutes
			? watchPrompt({
					limitMs: Math.round(minutes * 60_000),
					onLimit: async (elapsedMs) => {
						let snap: LookSnapshot | undefined;
						try {
							const looked = await ctx.executeTool("subagent_control", { action: "look", target: name, steps: 6 });
							if (!looked.isError) snap = (JSON.parse(textOf(looked.result)) as { look?: LookSnapshot }).look;
						} catch {}
						if (finished || state.closing || controller.signal.aborted) return;
						const content = formatLimitNotice({
							task: task.name,
							agent: nameOf(agent),
							thread: name,
							step: task.step,
							kind: kind as PromptKind,
							elapsedMs,
							limitMinutes: minutes,
							look: snap,
						});
						state.inbox.offer({ customType: TASK_MESSAGE, content, display: true, details: { name: task.name, status: task.status, agent: name, notice: "time" } });
					},
				})
			: undefined;
		try {
			const transports = state.transports ?? [];
			const known: string[] = [...AGENT_OPTIONS, ...transports.map((item) => item.param)];
			const unknown = Object.keys(agent).filter((key) => key !== "role" && !known.includes(key));
			if (unknown.length > 0) {
				return { status: "error", text: `Unknown option${unknown.length === 1 ? "" : "s"} for ${nameOf(agent)}: ${unknown.join(", ")}. Known: ${known.join(", ")}.` };
			}
			const transport = transports.find((item) => agent[item.param] !== undefined);
			let via: Record<string, unknown> = {};
			if (transport) {
				const roleTools = agent.tools ?? discoverAgents(ctx.cwd).find((known) => known.name === agent.role)?.tools;
				const edits = mayEdit(roleTools);
				const files = mentionedFiles(task, dir, prompt);
				try {
					const value = transport.forTask ? transport.forTask(agent[transport.param], { worktree: task.worktree, files, edits }) : agent[transport.param];
					via = { [transport.param]: value };
				} catch (error) {
					return { status: "error", text: error instanceof Error ? error.message : String(error) };
				}
			}
			let model: string | undefined = agent.model;
			// Only an `as` copy without an explicit flow model needs the branch lookup here; if a
			// /reload is mid-swap, wait for session_start or abort instead of polling or leaking.
			if (!model && agent.as && agent.as !== agent.role) {
				for (;;) {
					try {
						model = modelFor(state.ctx ?? ctx, task, agent);
						break;
					} catch (error) {
						const stale = error instanceof Error && error.message.includes("stale after session replacement");
						if (!stale) return { status: "error", text: error instanceof Error ? error.message : String(error) };
						if (controller.signal.aborted || state.closing) return { status: "stopped", text: "stopped" };
						await new Promise<void>((resolve) => {
							const wake = () => {
								controller.signal.removeEventListener("abort", wake);
								resolve();
							};
							(state.onReady ??= []).push(wake);
							controller.signal.addEventListener("abort", wake, { once: true });
						});
						if (controller.signal.aborted || state.closing) return { status: "stopped", text: "stopped" };
					}
				}
			}
			const options = {
				agent: agent.role,
				...(model ? { model } : {}),
				...(agent.tools ? { tools: agent.tools } : {}),
				...via,
			};
			const fork = agent.from && task.costs?.[nameOf(agent)] === undefined ? { fork: agent.from } : {};
			let done = await call({ ...options, ...fork });
			if (done.isError && done.text.includes("already exists; omit `fork`")) done = await call(options);
			const details = done.result.details as { status?: string; cost?: number; steers?: string[]; model?: string; handover?: AgentResult["handover"] } | undefined;
			const usage = done.result.usage;
			if (usage) {
				const [provider, ...model] = (details?.model ?? "unknown/unknown").split("/");
				state.pi?.appendUsage({ kind: "subagent", provider, model: model.join("/"), usage, note: `@${name}` });
			}
			const status = done.isError ? "error" : (details?.status ?? "error");
			const text =
				done.isError && done.text.includes("cannot continue because")
					? `${done.text} Start a new task on this worktree, or give the role a new \`as\` name in the flow.`
					: status === "done"
						? answerOf(done.text)
						: done.text;
			return { status, text, cost: details?.cost, model: details?.model, steers: details?.steers, handover: details?.handover };
		} finally {
			finished = true;
			stopWatch?.();
			live.agent = undefined;
		}
	};

	const start = (ctx: ExtensionToolContext, root: string, task: Task, config: RepoConfig) => {
		const live: Live = { task, controller: new AbortController() };
		const save = (saved: Task) => {
			if (!state.closing) saveTask(root, saved);
			refreshStatus();
		};
		state.live.set(task.name, live);
		save(task);
		const dir = path.join(root, task.name);
		const deps = createDeps({ live, dir, config, callAgent: (agent, prompt, kind) => callAgent(ctx, live, dir, agent, prompt, kind), rules: () => readRules(root), save });
		const flow = task.flow && {
			code: fs.readFileSync(flowFile(root, task.name), "utf-8"),
			args: task.flow.args,
			journal: loadJournal(root, task.name),
			record: (journal: JournalEntry[]) => {
				if (!state.closing) saveJson(journalFile(root, task.name), journal);
			},
		};
		void (flow ? runTask(task, deps, flow) : run(task, forLoop(deps))).then(() => {
			state.live.delete(task.name);
			if (state.closing) return;
			if (live.controller.signal.aborted) Object.assign(task, { status: "stopped", why: "Stopped at your request.", interrupted: true });
			const content = reportText(task, Date.now());
			save(task);
			state.inbox.offer({ customType: TASK_MESSAGE, content, display: true, details: { name: task.name, status: task.status, waitingFor: task.waiting?.for } });
		});
	};

	pi.registerTool(
		defineTool({
			name: "delegate",
			label: "Delegate",
			description: [
				"Run one change from goal to push in the background: by default (`default` flow), a scout reads and briefs and a reasoner writes a spec, an implementer builds it, scripts check, commit, rebase, test and measure it, and the reasoner judges the result and lands, revises or drops it.",
				"The call returns at once. One message arrives when the task has ended, or earlier when its spec needs your review or the reasoner has a question.",
				"The steps are a flow, a short script: `flow` picks another one, `args` sets what it takes, such as other models.",
				"Start a task with `name`, `goal` and `worktree`. Continue one that waits, failed or was stopped with `name` and, when needed, `answer` or `accept`.",
				"Its agents are subagents called `<name>` (the reasoner), `<name>-impl` and `<name>-<role>`.",
			].join(" "),
			promptSnippet: "Run a change from goal to push with a reasoner and an implementer, in the background.",
			parameters: Type.Object({
				name: Type.String({ description: "Short name of the task, unique in this session." }),
				goal: Type.Optional(Type.String({ description: "What should be different afterwards, and why. Required for a new task." })),
				context: Type.Optional(Type.String({ description: "What the code does not say: measurements, decisions, related work, rules the user gave." })),
				worktree: Type.Optional(Type.String({ description: "Absolute path of a git worktree on a branch of its own. Required for a new task." })),
				base: Type.Optional(Type.String({ description: "Branch to land on, when it is not the repo config's." })),
				flow: Type.Optional(Type.String({ description: "Name of the flow, when it is not the default (`default`, unless the repo config names another, such as `direct`). For a task that exists: replaces its flow, and the steps before the first difference stay done." })),
				args: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: 'What the flow reads from `args`, for example { "implementer": "provider/model-id" }.' })),
				from: Type.Optional(Type.String({ description: 'Name of a finished subagent that has read the area; the role that reads in the flow starts as its copy, so it must be a "scout" when no flow is named (the default flow `default`), and a "reasoner" for `direct`.' })),
				answer: Type.Optional(Type.String({ description: "For a task that waits: the answer to the reasoner's question, or what to change in the spec." })),
				accept: Type.Optional(Type.Boolean({ description: "For a spec that waits for your review: build it as it is." })),
				stop: Type.Optional(Type.Boolean({ description: "Stop a running task. It can be continued later." })),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const root = sessionRoot(ctx);
				const name = params.name.trim();
				if (!NAME.test(name)) throw new Error(`Invalid task name "${name}": use 1-58 letters, digits, ".", "_" or "-".`);
				const live = state.live.get(name);
				if (params.stop) {
					if (!live) throw new Error(`Task "${name}" is not running.`);
					live.controller.abort(new Error("stopped"));
					return { content: [{ type: "text", text: `Stopping "${name}"; its message arrives when it has ended.` }], details: undefined };
				}
				if (live) throw new Error(`Task "${name}" is running (${live.task.step} step). Steer its agents with \`agent\`, or stop it.`);
				let task = loadTasks(root).find((other) => other.name === name);
				const fresh = !task;
				if (!task) {
					if (!params.goal?.trim() || !params.worktree) throw new Error(`There is no task "${name}" yet; a new one needs \`goal\` and \`worktree\`.`);
					task = newTask({ name, goal: params.goal.trim(), context: params.context?.trim(), worktree: path.resolve(params.worktree), base: params.base, from: params.from?.trim() }, Date.now());
				} else {
					if (params.goal) throw new Error(`Task "${name}" exists (${task.status}). Continue it without \`goal\`, or give the new task another name.`);
					if (!task.flow && (params.flow || params.args)) throw new Error(`Task "${name}" started before there were flows, so it has none to change.`);
				}
				const taken = [...state.live.values()].find((other) => other.task.worktree === task.worktree);
				if (taken) throw new Error(`Task "${taken.task.name}" already works in ${task.worktree}; give each task a worktree of its own.`);
				const id = await repoId(task.worktree);
				if (!id) throw new Error(`${task.worktree} is not a git worktree.`);
				const file = configPath(getAgentDir(), id);
				const config = readConfig(file);
				if (!config) throw new Error(setupText(file, task.worktree));
				// Files are only written once nothing can be wrong any more, so that a refused call leaves
				// the task as it was and can simply be made again.
				let plan = "";
				let code: string | undefined;
				if (fresh || task.flow) {
					const wanted = params.flow ?? (task.flow ? undefined : (config.flow ?? DEFAULT_FLOW));
					code = wanted ? findFlow(wanted, flowDirs(root, getAgentDir())).code : fs.readFileSync(flowFile(root, name), "utf-8");
					const inherited = task.flow && !params.flow ? task.flow.args : wanted === (config.flow ?? DEFAULT_FLOW) ? config.args : {};
					const flow = wanted ?? task.flow?.name ?? DEFAULT_FLOW;
					const args = { ...inherited, ...params.args };
					const { steps, agents } = await examine(ctx, flow, code, args, task, state.transports ?? []);
					Object.assign(task, { version: 2, flow: { name: flow, args, agents } });
					plan = ` with flow "${flow}" (${steps.join(" > ")})`;
				}
				const models = formatModels(resolveFlowModels(ctx, task, task.flow?.agents ?? [{ role: "reasoner" }, { role: "implementer" }]));
				const journal = loadJournal(root, name);
				if (!fresh) {
					if (task.status === "running") task.interrupted = true;
					if (task.flow) continueTask(task, journal, params, Date.now());
					else resume(task, params, Date.now());
				}
				if (code !== undefined) {
					saveJson(journalFile(root, name), journal);
					fs.writeFileSync(flowFile(root, name), code);
				}
				start(ctx, root, task, config);
				const what = fresh ? "Started" : "Continuing";
				return {
					content: [{ type: "text", text: `${what} "${name}"${plan} at the ${task.step} step.${models ? ` ${models}` : ""} One message arrives when it has ended or needs you. Go on with other work, or end your turn.` }],
					details: undefined,
				};
			},
			renderCall(args, theme) {
				const what = args.stop ? "stop" : args.accept ? "accept the spec" : (args.answer ?? args.goal ?? "continue");
				return new Text(`${theme.fg("toolTitle", theme.bold("delegate "))}${theme.fg("accent", `${args.name ?? ""} `)}${theme.fg("dim", what.replace(/\s+/g, " ").slice(0, 100))}`, 0, 0);
			},
		}),
	);

	pi.registerTool(
		defineTool({
			name: "tasks",
			label: "Tasks",
			description:
				"List this session's delegated tasks: status, step and how long it runs, the agent that works on it, and for scripts their log and how long it has been silent.",
			parameters: Type.Object({}),
			outputSchema: Type.Object({ tasks: Type.Array(Type.Any()) }),
			exposure: "codemode",
			async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
				const now = Date.now();
				const tasks = loadTasks(sessionRoot(ctx)).map((task) => {
					const live = state.live.get(task.name);
					if (live) return describeLive(live, now);
					return { ...describeTask(task, now), status: task.status === "running" ? "interrupted" : task.status };
				});
				const structured = JSON.parse(JSON.stringify({ tasks }));
				return { content: [{ type: "text", text: JSON.stringify(structured) }], structuredContent: structured, details: undefined };
			},
		}),
	);

	const configFor = async (cwd: string): Promise<{ file: string; config?: RepoConfig } | undefined> => {
		const id = await repoId(cwd);
		if (!id) return undefined;
		const file = configPath(getAgentDir(), id);
		return { file, config: readConfig(file) };
	};

	const summary = (ctx: ExtensionContext): string => {
		const now = Date.now();
		const lines = loadTasks(sessionRoot(ctx)).map((task) => {
			const live = state.live.has(task.name);
			const status = task.status === "running" && !live ? "interrupted" : task.waiting ? `waits for ${task.waiting.for === "review" ? "a review" : "an answer"}` : task.status;
			return `${task.name}: ${status}${live ? `, ${task.step} step` : ""}`;
		});
		return lines.join("\n") || "No tasks yet.";
	};

	const setGoal = (goal: string, ctx: ExtensionContext) => {
		if (!goal) {
			const current = goalOf(ctx.sessionManager.getBranch());
			return ctx.ui.notify(current ? `The goal: ${current}` : "No goal is set; /orchestrator goal <text> sets one.", "info");
		}
		const cleared = goal === "clear";
		pi.appendEntry(GOAL_ENTRY, { goal: cleared ? "" : goal });
		// The system prompt has it from the next run on; the message is for a run that goes on for hours.
		// It starts no turn, because the goal alone is not a request to do something now.
		const content = cleared ? "The user has removed the goal of this session." : `The user has set the goal of this session:\n\n${goalText(goal)}`;
		pi.sendMessage({ customType: TASK_MESSAGE, content, display: true }, { triggerTurn: false });
		ctx.ui.notify(`${cleared ? "The goal is removed" : "The goal is set"}${state.on ? "." : "; it applies while orchestrator mode is on."}`, "info");
	};

	pi.registerCommand("orchestrator", {
		description: "Switch this session into orchestrator mode; also: off, status, goal <text> (a goal only you can change), goal clear",
		getArgumentCompletions: (prefix) => {
			const items = ["on", "off", "status", "goal"].filter((value) => value.startsWith(prefix.trim())).map((value) => ({ value, label: value }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const wanted = args.trim() || "on";
			if (/^goal(\s|$)/.test(wanted)) return setGoal(wanted.slice("goal".length).trim(), ctx);
			if (wanted === "status") {
				const goal = goalOf(ctx.sessionManager.getBranch());
				return ctx.ui.notify(`Orchestrator mode is ${state.on ? "on" : "off"}.${goal ? `\nGoal: ${goal}` : ""}\n${summary(ctx)}`, "info");
			}
			if (wanted !== "on" && wanted !== "off") return ctx.ui.notify("Usage: /orchestrator [on|off|status|goal <text>]", "warning");
			const on = wanted === "on";
			if (on === state.on) return ctx.ui.notify(`Orchestrator mode is already ${wanted}.`, "info");
			pi.appendEntry(MODE_ENTRY, { on });
			activate(on);
			if (!on) {
				const running = state.live.size > 0 ? ` ${state.live.size} running task(s) go on and still report.` : "";
				return ctx.ui.notify(`Orchestrator mode is off.${running}`, "info");
			}
			ctx.ui.notify("Orchestrator mode is on.", "info");
			try {
				const repo = await configFor(ctx.cwd);
				if (repo && !repo.config) {
					state.inbox.offer({ customType: TASK_MESSAGE, content: setupText(repo.file, ctx.cwd), display: true });
				}
			} catch (error) {
				ctx.ui.notify((error as Error).message, "warning");
			}
		},
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (!state.on) return;
		const rules = fs.readFileSync(new URL("./rules.md", import.meta.url), "utf-8").trim();
		const repo = await configFor(ctx.cwd).catch(() => undefined);
		const facts = repo?.config ? `\n\nThis repo (config: ${repo.file}):\n${describeConfig(repo.config)}` : "";
		const root = sessionRoot(ctx);
		fs.mkdirSync(root, { recursive: true });
		const goal = goalOf(ctx.sessionManager.getBranch());
		event.systemPromptOptions.sections = {
			...event.systemPromptOptions.sections,
			orchestrator: `${rules}\n\n${filesText(root)}${facts}`,
			...(goal ? { session_goal: goalText(goal) } : {}),
		};
	});

	pi.events.on(DELIVER_EVENT, (data) => {
		const offer = data as { message: Message; taken: boolean };
		if (!state.on || offer.taken) return;
		offer.taken = true;
		state.inbox.offer(offer.message);
	});
	pi.on("turn_end", () => state.inbox.flush());

	// ctx.compact() aborts a running turn, so it is only called here, where none runs. What arrives
	// meanwhile waits in the inbox, because a turn that starts now would run into the compaction.
	pi.on("agent_settled", (_event, ctx) => {
		const limit = state.on && !state.compacting ? compactLimit(ctx.model?.id) : undefined;
		const tokens = ctx.getContextUsage()?.tokens ?? 0;
		if (limit === undefined || tokens <= limit) return state.inbox.flush();
		state.compacting = true;
		const done = () => {
			state.compacting = false;
			state.inbox.flush();
		};
		ctx.compact({
			customInstructions: `${COMPACT_INSTRUCTIONS}\n\nTasks right now:\n${summary(ctx)}`,
			onComplete: done,
			onError: (error) => {
				ctx.ui.notify(`Could not compact at ${limit} tokens: ${error.message}`, "warning");
				done();
			},
		});
	});

	pi.on("session_start", (_event, ctx) => {
		Object.assign(state, { pi, ctx, closing: false, transports: collectTransports(pi.events) });
		for (const wake of state.onReady?.splice(0) ?? []) wake();
		activate(modeOf(ctx.sessionManager.getBranch()));
		if (!state.on) return;
		const left = loadTasks(sessionRoot(ctx)).filter((task) => task.status === "running" && !state.live.has(task.name));
		if (left.length === 0) return;
		const names = left.map((task) => `- ${task.name} (${task.step} step): \`delegate({ name: "${task.name}" })\``).join("\n");
		pi.sendMessage(
			{ customType: TASK_MESSAGE, content: `These tasks were interrupted when pi ended. Continue them, unless they are no longer wanted:\n${names}`, display: true },
			{ deliverAs: "nextTurn" },
		);
	});
	pi.on("session_tree", (_event, ctx) => activate(modeOf(ctx.sessionManager.getBranch())));
	pi.on("session_shutdown", (event) => {
		if ((event as { reason?: string }).reason === "reload") {
			state.pi = undefined;
			return;
		}
		state.closing = true;
		for (const live of state.live.values()) live.controller.abort(new Error("the session ended"));
		state.live.clear();
		for (const wake of state.onReady?.splice(0) ?? []) wake();
	});
}
