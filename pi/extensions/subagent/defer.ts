import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { RunRegistry } from "./registry.ts";
import { Slots } from "./slots.ts";

export const RESULT_MESSAGE = "subagent-result";
// A listener that sets `taken` sends the message itself, for example together with others.
// The codemode-defer extension offers its results through the same event.
const DELIVER_EVENT = "deferred:deliver";
const STATE_KEY = Symbol.for("pi.subagent.state");
// Bump when the shape of SubagentState or RunRegistry changes: a reload then starts a fresh
// state instead of handing the new code objects it cannot drive.
const STATE_VERSION = 1;

export interface Delivery {
	sessionId: string;
	content: string;
	details: unknown;
	usage?: Parameters<ExtensionAPI["appendUsage"]>[0];
}

interface Job {
	sessionId: string;
	controller: AbortController;
}

// /reload re-imports this module, so the deferred runs, their registry and the results that
// end while no instance is live are kept process-wide and adopted by the next instance.
export interface SubagentState {
	version: number;
	registry: RunRegistry;
	slots: Slots;
	jobs: Set<Job>;
	outbox: Delivery[];
	pi?: ExtensionAPI;
	ctx?: ExtensionContext;
	sessionId?: string;
}

export function sharedState(maxLocalRuns: number): SubagentState {
	const slot = globalThis as { [STATE_KEY]?: SubagentState };
	const current = slot[STATE_KEY];
	if (current?.version === STATE_VERSION) return current;
	const fresh: SubagentState = {
		version: STATE_VERSION,
		registry: new RunRegistry(),
		slots: new Slots(maxLocalRuns),
		jobs: new Set(),
		outbox: [],
	};
	slot[STATE_KEY] = fresh;
	return fresh;
}

// A subagent child or a print run ends when its agent settles, so a result delivered later would
// be lost; there the call runs inline. Only the parent's own RPC client and the TUI get messages.
export function canDefer(mode: ExtensionContext["mode"], env: NodeJS.ProcessEnv = process.env): boolean {
	return env.PI_SUBAGENT_CHILD !== "1" && (mode === "tui" || mode === "rpc");
}

export function track(state: SubagentState, sessionId: string, controller: AbortController, work: Promise<Delivery>): void {
	const job = { sessionId, controller };
	state.jobs.add(job);
	void work.then((delivery) => {
		state.jobs.delete(job);
		deliver(state, delivery);
	});
}

function deliver(state: SubagentState, delivery: Delivery): void {
	if (!state.pi) state.outbox.push(delivery);
	else if (delivery.sessionId === state.sessionId) send(state.pi, delivery);
}

function send(pi: ExtensionAPI, delivery: Delivery): void {
	const message = { customType: RESULT_MESSAGE, content: delivery.content, display: true, details: delivery.details };
	const offer = { message, taken: false };
	pi.events.emit(DELIVER_EVENT, offer);
	if (!offer.taken) pi.sendMessage(message, { triggerTurn: true, deliverAs: "steer" });
	if (delivery.usage) pi.appendUsage(delivery.usage);
}

export function attach(state: SubagentState, pi: ExtensionAPI, ctx: ExtensionContext): void {
	state.pi = pi;
	state.ctx = ctx;
	state.sessionId = ctx.sessionManager.getSessionId();
	const pending = state.outbox.splice(0);
	for (const delivery of pending) if (delivery.sessionId === state.sessionId) send(pi, delivery);
}

// Results that end during a reload wait in the outbox; any other shutdown ends the session's
// deferred runs, and their results, which belong to that session, are dropped.
export function detach(state: SubagentState, reason: string | undefined): void {
	state.pi = undefined;
	state.ctx = undefined;
	if (reason === "reload") return;
	for (const job of state.jobs) job.controller.abort();
	state.jobs.clear();
	state.outbox.length = 0;
}
