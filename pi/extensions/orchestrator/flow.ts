import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import type { MinutesSpec } from "./time.ts";

export const AGENT_OPTIONS = ["as", "model", "tools", "asks", "from", "minutes"] as const;

export interface AgentSpec {
	role: string;
	as?: string;
	model?: string;
	tools?: string[];
	asks?: AgentSpec;
	from?: string;
	minutes?: MinutesSpec;
	[option: string]: unknown;
}

const BUILTIN_OPTIONS: ReadonlySet<string> = new Set(["role", ...AGENT_OPTIONS]);

// Any defined option outside the built-ins is a transport parameter; unknown ones are already
// refused by rehearsal and before any agent runs.
export function usesTransport(agent: AgentSpec): boolean {
	return Object.keys(agent).some((key) => !BUILTIN_OPTIONS.has(key) && agent[key] !== undefined);
}

export interface Call {
	name: string;
	input: unknown;
	agent?: AgentSpec;
	read?: string[];
}

export interface JournalEntry {
	name: string;
	key: string;
	value: unknown;
}

export interface FlowTask {
	name: string;
	goal: string;
	context?: string;
	worktree: string;
	from?: string;
}

interface FlowRun {
	code: string;
	args: Record<string, unknown>;
	task: FlowTask;
	journal: JournalEntry[];
	step(call: Call, at: string): Promise<unknown>;
	record(journal: JournalEntry[]): void;
	silentMs?: number;
}

// Thrown by a step that ends the run of the flow: the task has ended, or waits for the orchestrator.
// The task itself says which, so nothing else is needed here.
export class Halt extends Error {}

const WORKER = new URL("./flow-worker.mjs", import.meta.url);
const SILENT_MS = 10_000;
const MAX_STEPS = 300;

const verb = (name: string) => name.slice(name.lastIndexOf(".") + 1);
export const isReasoning = (name: string) => ["spec", "respec", "judge"].includes(verb(name));
export const stepAt = (index: number, entry: { key: string }) => `${index} ${entry.key}`;

// A model or a tool is left out on purpose: changing it in a running task is meant for the next
// steps, and must not make the finished ones run again.
const keyOf = ({ name, input }: Call) => `${name} ${createHash("sha256").update(JSON.stringify(input) ?? "").digest("hex").slice(0, 16)}`;

// The flow always runs from the top. Steps the journal knows get their recorded result, so it goes
// on where it was; from the first step that is different, for example in an edited flow, all are new.
export function runFlow({ code, args, task, journal, step, record, silentMs = SILENT_MS }: FlowRun): Promise<{ read: string[] }> {
	return new Promise((resolve, reject) => {
		const worker = new Worker(WORKER, { workerData: { code, args, task } });
		let timer: NodeJS.Timeout | undefined;
		let open = 0;
		const settle = (finish: () => void) => {
			clearTimeout(timer);
			void worker.terminate();
			finish();
		};
		const watch = () => {
			clearTimeout(timer);
			if (open === 0) timer = setTimeout(() => settle(() => reject(new Error(`The flow has computed for ${silentMs / 1000}s without calling a step.`))), silentMs);
		};
		const answer = async (id: number, call: Call) => {
			if (id >= MAX_STEPS) throw new Error(`The flow has called more than ${MAX_STEPS} steps.`);
			const key = keyOf(call);
			if (journal[id]?.key !== key) {
				journal.length = Math.min(journal.length, id);
				const value = await step(call, stepAt(id, { key }));
				journal[id] = { name: call.name, key, value: JSON.parse(JSON.stringify(value ?? {})) };
				record(journal);
			}
			worker.postMessage({ id, value: journal[id].value });
		};
		let queue = Promise.resolve();
		watch();
		worker.on("error", (error) => settle(() => reject(error)));
		worker.on("message", (message: { id: number; done?: boolean; error?: string; read: string[] } & Call) => {
			if (message.done) {
				return settle(() => (message.error ? reject(new Error(`The flow broke at ${message.error}`)) : resolve({ read: message.read })));
			}
			open++;
			clearTimeout(timer);
			// One after the other, also when a flow starts several at once, because the steps share the
			// worktree and the state of the task.
			queue = queue
				.then(() => answer(message.id, message))
				.then(
					() => {
						open--;
						watch();
					},
					(error) => settle(() => reject(error)),
				);
		});
	});
}

export interface Rehearsal {
	steps: string[];
	agents: AgentSpec[];
}

const PLAYS = [["land"], ["revise", "land"]];

// Runs the flow with made-up results before anything costs money. It only sees the branches it takes,
// but a typo, a wrong argument or an unknown model is nearly always on one of them.
export async function rehearse(code: string, args: Record<string, unknown>, task: FlowTask): Promise<Rehearsal> {
	const agents = new Map<string, AgentSpec>();
	const meet = (agent: AgentSpec | undefined) => {
		if (!agent) return;
		agents.set(agent.as ?? agent.role, agent);
		meet(agent.asks);
	};
	const read = new Set<string>();
	let steps: string[] = [];
	for (const play of PLAYS) {
		const verdicts = [...play];
		const taken: string[] = [];
		const spec = { number: 1, text: "spec", commit: "commit", file: "spec-1.md" };
		const step = async ({ name, input, agent, read: seen = [] }: Call) => {
			for (const arg of seen) read.add(arg);
			taken.push(name);
			meet(agent);
			meet((input as { repair?: AgentSpec } | undefined)?.repair);
			if (name === "land" || name === "stop") throw new Halt();
			if (verb(name) === "judge") {
				const is = verdicts.shift() ?? "land";
				return { is, why: "why", ...(is === "land" ? {} : { spec }) };
			}
			return { spec, respec: spec, verify: { results: [], diff: "diff", passed: true }, ask: { text: "answer" }, brief: { text: "brief" } }[verb(name)] ?? {};
		};
		const done = await runFlow({ code, args, task, journal: [], step, record: () => {} }).catch((error) => {
			if (error instanceof Halt) return { read: [] };
			throw error;
		});
		for (const arg of done.read) read.add(arg);
		if (steps.length === 0) steps = taken;
	}
	const unread = Object.keys(args).filter((arg) => !read.has(arg));
	if (unread.length > 0) throw new Error(`The flow does not use these args: ${unread.join(", ")}.`);
	return { steps, agents: [...agents.values()] };
}

export interface Flow {
	name: string;
	file: string;
	code: string;
}

export const SHIPPED = path.join(path.dirname(fs.realpathSync(new URL(import.meta.url))), "flows");
const FLOW_NAME = /^[A-Za-z0-9][\w-]{0,40}$/;

export const flowDirs = (root: string, agentDir: string) => [path.join(root, "flows"), path.join(agentDir, "orchestrator.d", "flows"), SHIPPED];

// The first match wins, also for the default: that is how an orchestrator replaces the loop for its
// session, and how one that has proved itself replaces it everywhere.
export function findFlow(name: string, dirs: readonly string[]): Flow {
	if (!FLOW_NAME.test(name)) throw new Error(`Invalid flow name "${name}": use the file name without .js.`);
	for (const dir of dirs) {
		const file = path.join(dir, `${name}.js`);
		if (fs.existsSync(file)) return { name, file, code: fs.readFileSync(file, "utf-8") };
	}
	const known = new Set(dirs.flatMap((dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : [])).filter((file) => file.endsWith(".js")).map((file) => file.slice(0, -3)));
	throw new Error(`There is no flow "${name}" in ${dirs.join(", ")}. Known: ${[...known].join(", ")}.`);
}
