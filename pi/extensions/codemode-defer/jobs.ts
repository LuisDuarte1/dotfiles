import type { CodemodeToolDetails, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const RESULT_MESSAGE = "codemode-result";
export const JOBS_EVENT = "jobs:running";
// A listener that sets `taken` sends the message itself, for example together with others.
// The subagent extension offers its deferred results through the same event.
const DELIVER_EVENT = "deferred:deliver";
const STATE_KEY = Symbol.for("pi.codemode-defer.state");
// Bump when the shape of DeferState or Job changes: a reload then starts a fresh state
// instead of handing the new code objects it cannot drive.
const STATE_VERSION = 1;

type Usage = NonNullable<Parameters<ExtensionAPI["appendUsage"]>[0]>["usage"];
type Content = Exclude<Parameters<ExtensionAPI["sendMessage"]>[0]["content"], string>;

export type JobStatus = "running" | "done" | "failed" | "cancelled";

export interface Job {
	id: string;
	callId: string;
	sessionId: string;
	label: string;
	startedAt: number;
	controller: AbortController;
	calls: CodemodeToolDetails["calls"];
	usage?: Usage;
	code?: string;
	live?: { name: string; text: string };
	status?: JobStatus;
	endedAt?: number;
	output?: string;
}

export interface Delivery {
	sessionId: string;
	content: Content;
	details: unknown;
	usage?: Usage;
}

// /reload re-imports this module, so running scripts and the results that end while no
// instance is live are kept process-wide and adopted by the next instance; it only gains fields.
export interface DeferState {
	version: number;
	jobs: Map<string, Job>;
	nextId: number;
	outbox: Delivery[];
	listeners: Set<() => void>;
	pi?: ExtensionAPI;
	sessionId?: string;
	finished?: Job[];
}

const MAX_FINISHED = 30;

export function sharedState(): DeferState {
	const slot = globalThis as { [STATE_KEY]?: DeferState };
	const current = slot[STATE_KEY];
	if (current?.version === STATE_VERSION) return current;
	const fresh: DeferState = { version: STATE_VERSION, jobs: new Map(), nextId: 1, outbox: [], listeners: new Set() };
	slot[STATE_KEY] = fresh;
	return fresh;
}

// A subagent child or a print run ends when its agent settles, so a result delivered later would
// be lost; there the script runs inline. Only the TUI and the parent's own RPC client get messages.
export function canDefer(mode: ExtensionContext["mode"], env: NodeJS.ProcessEnv = process.env): boolean {
	return env.PI_SUBAGENT_CHILD !== "1" && (mode === "tui" || mode === "rpc");
}

export function touched(state: DeferState): void {
	for (const listener of state.listeners) listener();
}

export function changed(state: DeferState): void {
	touched(state);
	state.pi?.events.emit(JOBS_EVENT, { source: "codemode-defer", running: state.jobs.size });
}

export function createJob(state: DeferState, init: Pick<Job, "callId" | "sessionId" | "label" | "code">): Job {
	const job: Job = { ...init, id: `cm-${state.nextId++}`, startedAt: Date.now(), controller: new AbortController(), calls: [], status: "running" };
	state.jobs.set(job.id, job);
	changed(state);
	return job;
}

export function finish(state: DeferState, job: Job, delivery: Delivery, ended: Pick<Job, "status" | "output">): void {
	Object.assign(job, ended, { endedAt: Date.now(), live: undefined });
	state.jobs.delete(job.id);
	state.finished = [job, ...(state.finished ?? []).filter((other) => other.sessionId === job.sessionId)].slice(0, MAX_FINISHED);
	changed(state);
	if (!state.pi) state.outbox.push(delivery);
	else if (delivery.sessionId === state.sessionId) send(state.pi, delivery);
}

function send(pi: ExtensionAPI, delivery: Delivery): void {
	const message = { customType: RESULT_MESSAGE, content: delivery.content, display: true, details: delivery.details };
	const offer = { message, taken: false };
	pi.events.emit(DELIVER_EVENT, offer);
	if (!offer.taken) pi.sendMessage(message, { triggerTurn: true, deliverAs: "steer" });
	if (delivery.usage) pi.appendUsage({ kind: "codemode", provider: "codemode", model: "deferred-script", usage: delivery.usage });
}

export function attach(state: DeferState, pi: ExtensionAPI, sessionId: string): void {
	if (sessionId !== state.sessionId) state.finished = [];
	state.pi = pi;
	state.sessionId = sessionId;
	const pending = state.outbox.splice(0);
	for (const delivery of pending) if (delivery.sessionId === sessionId) send(pi, delivery);
	changed(state);
}

// Results that end during a reload wait in the outbox; any other shutdown cancels the session's
// scripts, and their results, which belong to that session, are dropped.
export function detach(state: DeferState, reason: string | undefined): void {
	state.pi = undefined;
	if (reason === "reload") return;
	for (const job of state.jobs.values()) job.controller.abort(new Error("the session ended"));
	state.outbox.length = 0;
}

export function addUsage(a: Usage | undefined, b: Usage | undefined): Usage | undefined {
	if (!a || !b) return a ?? b;
	return {
		input: a.input + b.input,
		output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		totalTokens: a.totalTokens + b.totalTokens,
		cost: {
			input: a.cost.input + b.cost.input,
			output: a.cost.output + b.cost.output,
			cacheRead: a.cost.cacheRead + b.cost.cacheRead,
			cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
			total: a.cost.total + b.cost.total,
		},
	};
}
