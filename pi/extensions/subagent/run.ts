import type { AssistantMessage, Message, Usage } from "@earendil-works/pi-ai";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";

export type RunStatus = "running" | "done" | "error" | "aborted" | "stopped";

interface ItemBase {
	rev: number;
	at?: number;
}
export interface TextItem extends ItemBase {
	kind: "text" | "thinking";
	text: string;
}
export interface ToolItem extends ItemBase {
	kind: "tool";
	id: string;
	name: string;
	args: string;
	output: string;
	state: "pending" | "running" | "done" | "error";
	startedAt?: number;
	outputAt?: number;
	endedAt?: number;
}
export interface UserItem extends ItemBase {
	kind: "user";
	text: string;
}
export interface NoteItem extends ItemBase {
	kind: "note";
	text: string;
	level: "info" | "warning" | "error";
}
export interface Handover {
	tool: string;
	text: string;
	data: unknown;
}
export type TranscriptItem = TextItem | ToolItem | UserItem | NoteItem;

export interface RunState {
	id: number;
	name?: string;
	callId?: string;
	replayAfter?: string;
	agent?: string;
	model?: string;
	task: string;
	context?: string;
	startedAt: number;
	endedAt?: number;
	status: RunStatus;
	turns: number;
	usage: Usage;
	activity: string;
	transcript: TranscriptItem[];
	pending: string[];
	steers: string[];
	lastAssistant?: AssistantMessage;
	sessionFile?: string;
	stderr: string;
	sawPrompt: boolean;
	blocks?: Map<number, TranscriptItem>;
	handover?: Handover[];
	// Optional because a /reload hands runs made by older code to this one, and those lack them:
	// when events happened, where the run is, and what the parent agent (not the user) did to it.
	eventAt?: number;
	activityAt?: number;
	outputAt?: number;
	where?: string;
	agentSteers?: string[];
	stoppedBy?: "user" | "agent";
}

const MAX_ITEMS = 400;
const MAX_TEXT = 20_000;
const MAX_TOOL_OUTPUT = 4_000;

export function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export function addUsage(total: Usage, usage: Usage | undefined): void {
	if (!usage) return;
	total.input += usage.input;
	total.output += usage.output;
	total.cacheRead += usage.cacheRead;
	total.cacheWrite += usage.cacheWrite;
	total.totalTokens += usage.totalTokens;
	total.cost.input += usage.cost.input;
	total.cost.output += usage.cost.output;
	total.cost.cacheRead += usage.cost.cacheRead;
	total.cost.cacheWrite += usage.cost.cacheWrite;
	total.cost.total += usage.cost.total;
}

export interface RunInit {
	id: number;
	task: string;
	name?: string;
	callId?: string;
	agent?: string;
	model?: string;
	context?: string;
}

export function createRun(init: RunInit): RunState {
	return {
		...init,
		startedAt: Date.now(),
		status: "running",
		turns: 0,
		usage: emptyUsage(),
		activity: "starting",
		transcript: [],
		pending: [],
		steers: [],
		stderr: "",
		sawPrompt: false,
	};
}

export function oneLine(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const clipTail = (text: string, max: number) => (text.length > max ? `…${text.slice(-max)}` : text);

export function summarizeArgs(name: string, args: unknown): string {
	const a = (args ?? {}) as Record<string, unknown>;
	const str = (key: string) => (typeof a[key] === "string" ? (a[key] as string) : undefined);
	let summary: string | undefined;
	switch (name) {
		case "bash":
			summary = str("command");
			break;
		case "read":
		case "write":
		case "edit":
			summary = str("path") ?? str("file_path");
			break;
		case "grep":
			summary = [str("pattern"), str("path")].filter(Boolean).join(" in ");
			break;
		case "find":
		case "ls":
			summary = str("pattern") ?? str("path");
			break;
		case "subagent":
			summary = str("task");
			break;
		case "web_search":
			summary = str("query");
			break;
	}
	return oneLine(summary ?? JSON.stringify(a), 160);
}

export function lastText(message: AssistantMessage | undefined): string {
	if (!message) return "";
	for (let i = message.content.length - 1; i >= 0; i--) {
		const part = message.content[i];
		if (part.type === "text" && part.text.trim()) return part.text;
	}
	return "";
}

function messageText(message: Message): string {
	if (typeof message.content === "string") return message.content;
	return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function push<T extends TranscriptItem>(run: RunState, item: T): T {
	item.at ??= run.eventAt ?? Date.now();
	run.transcript.push(item);
	if (run.transcript.length > MAX_ITEMS) run.transcript.splice(0, run.transcript.length - MAX_ITEMS);
	return item;
}

function findTool(run: RunState, id: string): ToolItem | undefined {
	for (let i = run.transcript.length - 1; i >= 0; i--) {
		const item = run.transcript[i];
		if (item.kind === "tool" && item.id === id) return item;
	}
	return undefined;
}

function toolFor(run: RunState, id: string, name: string, args: unknown): ToolItem {
	return (
		findTool(run, id) ??
		push(run, { kind: "tool", id, name, args: summarizeArgs(name, args), output: "", state: "pending", rev: 0 })
	);
}

function toolResultText(result: unknown): string {
	const content = (result as { content?: { type: string; text?: string }[] } | undefined)?.content;
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";
}

function itemsFromMessage(run: RunState, message: AssistantMessage): void {
	for (const part of message.content) {
		if (part.type === "text" && part.text.trim()) push(run, { kind: "text", text: part.text, rev: 0 });
		else if (part.type === "thinking" && part.thinking.trim()) push(run, { kind: "thinking", text: part.thinking, rev: 0 });
		else if (part.type === "toolCall") toolFor(run, part.id, part.name, part.arguments);
	}
}

// Mutates `run` in place: the inspector and tool row re-read it on every render, so
// copying a transcript of hundreds of items per streamed delta would be wasted work.
export function applyEvent(run: RunState, event: JsonAgentSessionEvent, now = Date.now()): RunState {
	const activity = run.activity;
	run.eventAt = now;
	reduce(run, event, now);
	if (run.activity !== activity) run.activityAt = now;
	return run;
}

function setOutput(item: ToolItem, output: string, now: number): void {
	const clipped = clipTail(output, MAX_TOOL_OUTPUT);
	if (clipped !== item.output) item.outputAt = now;
	item.output = clipped;
}

function reduce(run: RunState, event: JsonAgentSessionEvent, now: number): void {
	switch (event.type) {
		case "message_start":
			if (event.message.role === "assistant") {
				run.blocks = new Map();
				run.handover = undefined;
				run.activity = "waiting for model";
			}
			break;
		case "message_update": {
			const e = event.assistantMessageEvent;
			const blocks = (run.blocks ??= new Map());
			run.outputAt = now;
			if (e.type === "text_start" || e.type === "thinking_start") {
				const kind = e.type === "text_start" ? "text" : "thinking";
				blocks.set(e.contentIndex, push(run, { kind, text: "", rev: 0 }));
				run.activity = kind === "text" ? "writing" : "thinking";
			} else if (e.type === "text_delta" || e.type === "thinking_delta") {
				const item = blocks.get(e.contentIndex);
				if (item && (item.kind === "text" || item.kind === "thinking")) {
					item.text = clipTail(item.text + e.delta, MAX_TEXT);
					item.rev++;
				}
			} else if (e.type === "text_end" || e.type === "thinking_end") {
				const item = blocks.get(e.contentIndex);
				if (item && (item.kind === "text" || item.kind === "thinking")) {
					item.text = clipTail(e.content, MAX_TEXT);
					item.rev++;
				}
			} else if (e.type === "toolcall_start") {
				blocks.set(e.contentIndex, toolFor(run, e.id, e.toolName, {}));
				run.activity = `calling ${e.toolName}`;
			} else if (e.type === "toolcall_end") {
				const item = toolFor(run, e.toolCall.id, e.toolCall.name, e.toolCall.arguments);
				item.args = summarizeArgs(e.toolCall.name, e.toolCall.arguments);
				item.rev++;
			}
			break;
		}
		case "message_end": {
			const message = event.message as Message;
			if (message.role === "assistant") {
				if (!run.blocks || run.blocks.size === 0) itemsFromMessage(run, message);
				run.blocks = undefined;
				run.lastAssistant = message;
				// Record the model that actually answered rather than only what was requested, so
				// details.model and usage entries reflect the session's real model.
				if (message.provider && message.model) run.model = `${message.provider}/${message.model}`;
				addUsage(run.usage, message.usage);
				if (message.stopReason === "error") {
					push(run, { kind: "note", level: "error", text: message.errorMessage ?? "model error", rev: 0 });
				} else if (message.stopReason === "aborted") {
					push(run, { kind: "note", level: "warning", text: "aborted", rev: 0 });
				}
			} else if (message.role === "user") {
				if (!run.sawPrompt) {
					run.sawPrompt = true;
				} else {
					const text = messageText(message);
					run.steers.push(text);
					push(run, { kind: "user", text, rev: 0 });
				}
			} else if (message.role === "toolResult") {
				const item = toolFor(run, message.toolCallId, message.toolName, {});
				setOutput(item, messageText(message), now);
				item.state = message.isError ? "error" : "done";
				item.endedAt ??= now;
				item.rev++;
			}
			break;
		}
		case "tool_execution_start": {
			const item = toolFor(run, event.toolCallId, event.toolName, event.args);
			item.state = "running";
			item.startedAt = now;
			item.rev++;
			run.activity = `${event.toolName}: ${summarizeArgs(event.toolName, event.args)}`;
			break;
		}
		case "tool_execution_update": {
			const item = toolFor(run, event.toolCallId, event.toolName, event.args);
			setOutput(item, toolResultText(event.partialResult), now);
			item.rev++;
			break;
		}
		case "tool_execution_end": {
			const item = toolFor(run, event.toolCallId, event.toolName, {});
			setOutput(item, toolResultText(event.result), now);
			item.state = event.isError ? "error" : "done";
			item.endedAt = now;
			item.rev++;
			run.activity = "waiting for model";
			// A tool that ends the turn is the child's last word, and its data is what the parent waits for.
			// If the run goes on after all, the next assistant message drops it again.
			const result = event.result as { terminate?: boolean; details?: unknown } | undefined;
			if (result?.terminate && !event.isError) (run.handover ??= []).push({ tool: event.toolName, text: toolResultText(result), data: result.details });
			break;
		}
		case "turn_end":
			if ((event.message as Partial<AssistantMessage>).stopReason !== "aborted") run.turns++;
			break;
		case "queue_update":
			run.pending = [...event.steering, ...event.followUp];
			break;
		case "auto_retry_start":
			push(run, {
				kind: "note",
				level: "warning",
				text: `retrying (${event.attempt}/${event.maxAttempts}): ${event.errorMessage}`,
				rev: 0,
			});
			break;
		case "compaction_start":
			push(run, { kind: "note", level: "info", text: `compacting context (${event.reason})`, rev: 0 });
			break;
		case "compaction_end":
			if (event.errorMessage) push(run, { kind: "note", level: "error", text: event.errorMessage, rev: 0 });
			break;
		case "agent_settled":
			run.activity = "settled";
			break;
	}
}

export function addNote(run: RunState, level: NoteItem["level"], text: string): void {
	push(run, { kind: "note", level, text, rev: 0 });
}

interface SessionEntry {
	type?: string;
	id?: string;
	cwd?: string;
	timestamp?: string;
	message?: Message;
}

function parseEntries(jsonl: string): SessionEntry[] {
	const entries: SessionEntry[] = [];
	for (const line of jsonl.split("\n")) {
		if (!line.trim()) continue;
		try {
			entries.push(JSON.parse(line));
		} catch {}
	}
	return entries;
}

export function lastEntryId(jsonl: string): string | undefined {
	return parseEntries(jsonl).findLast((entry) => entry.type !== "session" && entry.id)?.id;
}

export function sessionCwd(jsonl: string): string | undefined {
	const header = parseEntries(jsonl).find((entry) => entry.type === "session");
	return typeof header?.cwd === "string" && header.cwd ? header.cwd : undefined;
}

// Rebuilds a finished run from its session file, so runs from before a restart can be inspected
// like live ones. `after` skips earlier calls of a named thread that share this file.
export function replaySession(run: RunState, jsonl: string, after?: string): RunState {
	const entries = parseEntries(jsonl);
	const start = after === undefined ? 0 : entries.findIndex((entry) => entry.id === after) + 1;
	for (const entry of entries.slice(start)) {
		const at = Date.parse(entry.timestamp ?? "") || Date.now();
		run.eventAt = at;
		if (entry.type === "compaction") {
			addNote(run, "info", "context compacted");
			continue;
		}
		if (entry.type !== "message" || !entry.message) continue;
		const message = entry.message;
		if (message.role === "assistant") {
			applyEvent(run, { type: "message_start", message }, at);
			applyEvent(run, { type: "message_end", message }, at);
			run.turns++;
		} else if (message.role === "user" || message.role === "toolResult") {
			applyEvent(run, { type: "message_end", message }, at);
		}
	}
	run.activity = "";
	return run;
}

export function formatDuration(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
	return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

export function formatTokens(n: number): string {
	if (n < 1000) return `${n}`;
	if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
	return `${(n / 1_000_000).toFixed(1)}M`;
}

export function formatCost(n: number): string {
	return n < 0.01 && n > 0 ? "<$0.01" : `$${n.toFixed(2)}`;
}

export function shortModel(model: string | undefined): string | undefined {
	return model?.slice(model.lastIndexOf("/") + 1);
}

export function runStats(run: RunState, now = Date.now()): string {
	const parts = [
		shortModel(run.model),
		formatDuration((run.endedAt ?? now) - run.startedAt),
		`${run.turns} turn${run.turns === 1 ? "" : "s"}`,
		`${formatTokens(run.usage.totalTokens)} tok`,
		run.usage.cost.total > 0 ? formatCost(run.usage.cost.total) : undefined,
	];
	return parts.filter(Boolean).join(" · ");
}

const steerList = (steers: string[]) => steers.map((steer) => `- ${oneLine(steer, 500)}`).join("\n");

// The parent model only sees this text, so it must learn about user steering or a
// user stop here; otherwise it may "fix" a deliberate change of direction.
export function resultText(run: RunState): string {
	const handed = run.handover?.map(({ tool, text }) => `It ended its turn with \`${tool}\`:\n\n${text}`) ?? [];
	const output = [lastText(run.lastAssistant), ...handed].filter(Boolean).join("\n\n");
	let text: string;
	if (run.status === "done") {
		text = output || "(no output)";
	} else if (run.status === "stopped") {
		const turns = `${run.turns} turn${run.turns === 1 ? "" : "s"}`;
		const by = run.stoppedBy === "agent" ? "at your request" : "by the user";
		text = `Stopped ${by} after ${turns}.${output ? ` Partial output:\n\n${output}` : " No output yet."}`;
	} else {
		text = `Subagent ${run.status}: ${run.lastAssistant?.errorMessage || run.stderr.trim() || output || "no output"}`;
	}
	const own = new Set(run.agentSteers);
	const [yours, users] = [run.steers.filter((steer) => own.has(steer)), run.steers.filter((steer) => !own.has(steer))];
	if (yours.length > 0) text += `\n\n---\nYou steered this subagent while it ran:\n${steerList(yours)}`;
	if (users.length > 0) text += `\n\n---\nThe user sent this subagent extra instructions while it ran:\n${steerList(users)}`;
	return text;
}
