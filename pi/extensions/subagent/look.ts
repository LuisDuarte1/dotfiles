import { oneLine, type RunState, type RunStatus, type TranscriptItem } from "./run.ts";

const DEFAULT_STEPS = 5;
const MAX_STEPS = 100;
const OUTPUT_LINES = 10;
const OUTPUT_CHARS = 1_200;
const REPORT_CHARS = 6_000;

export interface LookStep {
	secondsAgo: number;
	step: string;
	output?: string;
}

// Scripts that watch for stuck runs read this, so durations are plain seconds to compare, and
// `silentSeconds` tells a slow command that still prints from one that may hang.
export interface Look {
	name?: string;
	id?: number;
	agent?: string;
	model?: string;
	where: string;
	status: RunStatus | "queued";
	task: string;
	seconds: number;
	turns: number;
	contextTokens: number;
	cost: number;
	now?: { doing: string; seconds: number; silentSeconds: number; output?: string };
	recent: LookStep[];
	said?: string;
	pendingSteers: string[];
	steers: string[];
	endedSecondsAgo?: number;
	report?: string;
	session?: string;
}

export type ListedRun = Pick<Look, "name" | "id" | "agent" | "where" | "status" | "seconds" | "cost"> & {
	doing?: string;
	doingSeconds?: number;
	silentSeconds?: number;
};

const seconds = (from: number, to: number) => Math.max(0, Math.round((to - from) / 1000));

function tail(text: string): string | undefined {
	const lines = text.trimEnd().split("\n").slice(-OUTPUT_LINES).join("\n");
	const clipped = lines.length > OUTPUT_CHARS ? `…${lines.slice(-OUTPUT_CHARS)}` : lines;
	return clipped.trim() ? clipped : undefined;
}

function contextTokens(run: RunState): number {
	const usage = run.lastAssistant?.usage;
	return usage ? usage.input + usage.cacheRead + usage.cacheWrite + usage.output : 0;
}

export function statusOf(run: RunState): Look["status"] {
	return run.status === "running" && run.activity.startsWith("queued behind") ? "queued" : run.status;
}

function current(run: RunState, now: number): Look["now"] {
	if (run.status !== "running") return undefined;
	const tool = run.transcript.findLast((item) => item.kind === "tool" && item.state === "running");
	const since = (tool?.kind === "tool" ? tool.startedAt : undefined) ?? run.activityAt ?? run.startedAt;
	const heard = tool?.kind === "tool" ? tool.outputAt : run.outputAt;
	return {
		doing: tool?.kind === "tool" ? `${tool.name}: ${tool.args}` : run.activity || "starting",
		seconds: seconds(since, now),
		silentSeconds: seconds(Math.max(since, heard ?? 0), now),
		output: tool?.kind === "tool" ? tail(tool.output) : undefined,
	};
}

function describe(item: TranscriptItem): { step: string; output?: string } | undefined {
	switch (item.kind) {
		case "tool": {
			const step = `${item.name}: ${item.args}${item.state === "error" ? " (failed)" : ""}`;
			return { step, output: item.state === "error" ? tail(item.output) : undefined };
		}
		case "text":
			return { step: `said: ${oneLine(item.text, 200)}` };
		case "user":
			return { step: `steered: ${oneLine(item.text, 200)}` };
		case "note":
			return { step: oneLine(item.text, 200) };
		default:
			return undefined;
	}
}

function recentSteps(run: RunState, now: number, count: number): LookStep[] {
	const steps: LookStep[] = [];
	for (let i = run.transcript.length - 1; i >= 0 && steps.length < count; i--) {
		const item = run.transcript[i];
		if (item.kind === "tool" && item.state === "running") continue;
		const described = describe(item);
		if (!described) continue;
		const at = (item.kind === "tool" ? item.endedAt : undefined) ?? item.at ?? run.startedAt;
		steps.push({ secondsAgo: seconds(at, now), ...described });
	}
	return steps;
}

export function listed(run: RunState, now = Date.now()): ListedRun {
	const doing = current(run, now);
	return {
		name: run.name,
		id: run.id || undefined,
		agent: run.agent,
		where: run.where ?? "local",
		status: statusOf(run),
		seconds: seconds(run.startedAt, run.endedAt ?? now),
		cost: Number(run.usage.cost.total.toFixed(4)),
		doing: doing?.doing,
		doingSeconds: doing?.seconds,
		silentSeconds: doing?.silentSeconds,
	};
}

export function look(run: RunState, steps = DEFAULT_STEPS, now = Date.now()): Look {
	const { doing: _doing, doingSeconds: _seconds, silentSeconds: _silent, ...base } = listed(run, now);
	const text = run.transcript.findLast((item) => item.kind === "text");
	const said = text?.kind === "text" ? text.text.trim() : undefined;
	const ended = run.status !== "running";
	const report = ended && said ? said.slice(0, REPORT_CHARS) : undefined;
	return {
		...base,
		model: run.model,
		task: oneLine(run.task, 300),
		turns: run.turns,
		contextTokens: contextTokens(run),
		now: current(run, now),
		recent: recentSteps(run, now, Math.min(MAX_STEPS, Math.max(1, Math.floor(steps)))),
		said: ended || !said ? undefined : oneLine(said, 500),
		pendingSteers: run.pending,
		steers: run.steers,
		endedSecondsAgo: run.endedAt === undefined ? undefined : seconds(run.endedAt, now),
		report,
		session: run.sessionFile,
	};
}

export function resolveTarget(target: string | number, live: RunState[], past: RunState[]): RunState {
	const text = String(target).trim();
	const name = text.replace(/^@/, "");
	const id = /^#?(\d+)$/.exec(text)?.[1];
	const named = [...live, ...past].filter((run) => run.name === name);
	const found = named.find((run) => run.status === "running") ?? named[0] ?? (id ? live.find((run) => run.id === Number(id)) : undefined);
	if (found) return found;
	const known = [...new Set([...live, ...past].map((run) => run.name ?? `#${run.id}`))].slice(0, 20);
	throw new Error(`No subagent ${text}. Known: ${known.join(", ") || "none"}.`);
}
