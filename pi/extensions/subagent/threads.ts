import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { RESULT_MESSAGE } from "./defer.ts";

export const NAME_PATTERN = /^[A-Za-z0-9][\w.-]{0,63}$/;

export interface ThreadDetails {
	name: string;
	agent?: string;
	prompt: number;
	after?: string;
	tools?: string[];
}

export interface TransportRef {
	param: string;
	value: unknown;
}

export interface ThreadRef {
	sessionFile: string;
	agent?: string;
	model?: string;
	prompts: number;
	transport?: TransportRef;
	tools?: string[];
}

type BranchEntry = ReturnType<ExtensionContext["sessionManager"]["getBranch"]>[number];

// Calls made from a codemode script get no tool result in the transcript, so a named one
// would lose its thread and its history; their runs are kept as this custom entry instead.
export const RUN_ENTRY = "subagent-run";

export interface RunRecord<D> {
	callId: string;
	details: D;
	timestamp: string;
}

// Every subagent call on the branch, oldest first. A later record of the same call replaces
// the earlier one and moves to the end, so readers see each call once, in its latest state.
export function runRecords<D>(branch: readonly BranchEntry[]): RunRecord<D>[] {
	const records = new Map<string, RunRecord<D>>();
	const add = (callId: string, details: unknown, timestamp: string) => {
		if (!details || typeof details !== "object") return;
		records.delete(callId);
		records.set(callId, { callId, details: details as D, timestamp });
	};
	for (const entry of branch) {
		if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "subagent") {
			add(entry.message.toolCallId, entry.message.details, entry.timestamp);
		} else if (entry.type === "custom" && entry.customType === RUN_ENTRY) {
			const data = entry.data as { callId?: unknown; details?: unknown } | undefined;
			if (typeof data?.callId === "string") add(data.callId, data.details, entry.timestamp);
		} else if (entry.type === "custom_message" && entry.customType === RESULT_MESSAGE) {
			const details = entry.details as { callId?: unknown } | undefined;
			if (typeof details?.callId === "string") add(details.callId, details, entry.timestamp);
		}
	}
	return [...records.values()];
}

// The parent branch is the thread index: forks and clones of the parent copy it, and
// /tree back to before a name existed forgets it, exactly like the parent's own context.
export function findThread(branch: readonly BranchEntry[], name: string): ThreadRef | undefined {
	let found: ThreadRef | undefined;
	for (const { details } of runRecords<{ thread?: ThreadDetails; sessionFile?: string; model?: string; transport?: TransportRef }>(branch)) {
		if (details.thread?.name !== name || !details.sessionFile) continue;
		found = {
			sessionFile: details.sessionFile,
			agent: details.thread.agent,
			model: details.model,
			prompts: details.thread.prompt,
			transport: details.transport,
			tools: details.thread.tools,
		};
	}
	return found;
}

export function threadFooter(thread: ThreadDetails, expired: boolean): string {
	if (expired) return `[subagent "${thread.name}" · its earlier session is gone, so this started a new one]`;
	if (thread.prompt === 1) return `[subagent "${thread.name}" · new]`;
	return `[subagent "${thread.name}" · continued, prompt ${thread.prompt}]`;
}
