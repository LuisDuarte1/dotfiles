import type { TSchema } from "typebox";
import type { RpcChannel, RpcChildOptions } from "./rpc.ts";

// Other extensions add ways to run a subagent (e.g. in a remote container) by answering this
// event at session start; the tool then gains each transport's optional parameter.
export const SUBAGENT_TRANSPORTS_EVENT = "subagent:transports";

export interface ChildSpec {
	model?: string;
	thinking?: string;
	tools?: string[];
	systemPrompt?: string;
	fromFile?: string;
}

export interface TransportContext {
	cwd: string;
	prior?: { value: unknown; continues: boolean };
}

export interface TaskContext {
	worktree: string;
	files: string[];
	edits: boolean;
}

export interface SubagentTransport {
	param: string;
	schema: TSchema;
	label(value: unknown, agent: string | undefined): string;
	createChild(options: RpcChildOptions, value: unknown, spec: ChildSpec): RpcChannel;
	durable?: boolean;
	// True when `createChild` seeds a new run from `spec.fromFile` in its target cwd without
	// changing the source file; without it, forks and place switches to this transport are refused.
	supportsFromFile?: boolean;
	// Fills defaults, and on a named follow-up derives the next run from `prior` (`value` may then be
	// absent); without it `name` cannot use this transport. Synchronous: the call reserves the name after it.
	resolve?(value: unknown, context: TransportContext): unknown;
	describe?(value: unknown): string;
	// Purely turns a flow's transport value into what one task run needs (worktree, extra files,
	// whether edits come back); without it the orchestrator passes the flow's value unchanged.
	forTask?(value: unknown, context: TaskContext): unknown;
}

export interface TransportRegistry {
	register(transport: SubagentTransport): void;
}

const RESERVED = new Set(["task", "name", "agent", "model", "context", "defer", "fork", "tools", "cwd", "local"]);

export function collectTransports(events: { emit(channel: string, data: unknown): void }): SubagentTransport[] {
	const transports: SubagentTransport[] = [];
	const registry: TransportRegistry = {
		register(transport) {
			if (RESERVED.has(transport.param)) throw new Error(`subagent transport param "${transport.param}" is reserved`);
			if (!transports.some((t) => t.param === transport.param)) transports.push(transport);
		},
	};
	events.emit(SUBAGENT_TRANSPORTS_EVENT, registry);
	return transports;
}
