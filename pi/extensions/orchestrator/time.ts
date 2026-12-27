export const PROMPT_KINDS = ["brief", "answers", "spec", "judge", "build", "conflict", "repair", "ask"] as const;
export type PromptKind = (typeof PROMPT_KINDS)[number];
export type MinutesSpec = number | Partial<Record<PromptKind, number>>;

export const DEFAULT_MINUTES: Record<PromptKind, number> = {
	brief: 10,
	answers: 6,
	spec: 25,
	judge: 15,
	build: 30,
	conflict: 10,
	repair: 10,
	ask: 15,
};

export interface LookSnapshot {
	status?: string;
	seconds?: number;
	now?: { doing: string; seconds: number; silentSeconds: number; output?: string };
	recent?: { secondsAgo: number; step: string; output?: string }[];
}

export interface LimitNotice {
	task: string;
	agent: string;
	thread: string;
	step: string;
	kind: PromptKind;
	elapsedMs: number;
	limitMinutes: number;
	look?: LookSnapshot;
}

export interface WatchOptions {
	limitMs: number;
	onLimit(elapsedMs: number): void | Promise<void>;
	tickMs?: number;
	sleepGapMs?: number;
	now?: () => number;
}

const validNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

export function limitMinutes(agent: { minutes?: MinutesSpec }, kind: PromptKind): number {
	if (typeof agent.minutes === "number") return agent.minutes;
	return agent.minutes?.[kind] ?? DEFAULT_MINUTES[kind];
}

export function validateMinutes(minutes: unknown, who: string): string | undefined {
	if (minutes === undefined) return undefined;
	if (validNumber(minutes)) return undefined;
	if (typeof minutes !== "object" || minutes === null || Array.isArray(minutes)) {
		return `Invalid \`minutes\` for ${who}: pass a positive number, or an object per prompt kind (${PROMPT_KINDS.join(", ")}).`;
	}
	for (const [kind, value] of Object.entries(minutes)) {
		if (!PROMPT_KINDS.includes(kind as PromptKind)) {
			return `Unknown prompt kind "${kind}" in \`minutes\` for ${who}. Known: ${PROMPT_KINDS.join(", ")}.`;
		}
		if (!validNumber(value)) {
			return `Invalid \`minutes.${kind}\` for ${who}: must be a positive number.`;
		}
	}
	return undefined;
}

const oneLine = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);

const fmtDuration = (ms: number): string => {
	const seconds = Math.max(1, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.round(seconds / 60);
	return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};

const fmtMinutes = (minutes: number): string => (minutes < 1 ? `${Math.max(1, Math.round(minutes * 60))}s` : `${Number(minutes.toFixed(2))} min`);

const fmtAgo = (seconds: number): string => (seconds < 60 ? `${seconds}s` : `${Math.round(seconds / 60)} min`);

export function formatLimitNotice({ task, agent, thread, step, kind, elapsedMs, limitMinutes: limit, look }: LimitNotice): string {
	const lines = [
		`Task "${task}": ${agent} (\`${thread}\`) has been running for ${fmtDuration(elapsedMs)} on the ${step} step (${kind} limit: ${fmtMinutes(limit)}). It is still running.`,
	];
	const doing = look?.now?.doing;
	if (doing) {
		const isCommand = doing.startsWith("bash:");
		const note = isCommand ? " (a command is running, which may be a benchmark, test, or queue for a slot)" : "";
		const timing = look.now ? ` — ${fmtAgo(look.now.seconds)}, silent ${fmtAgo(look.now.silentSeconds)}` : "";
		const nowLines = [`Now: ${oneLine(doing, 160)}${timing}${note}`];
		if (isCommand && look.now?.output) {
			const tail = look.now.output.trim().split("\n").slice(-5).join("\n");
			if (tail) nowLines.push(`Output:\n${tail}`);
		}
		lines.push(nowLines.join("\n"));
	}
	const recent = (look?.recent ?? []).slice(0, 6);
	if (recent.length > 0) {
		lines.push(`Last steps:\n${recent.map((item) => `- ${fmtAgo(item.secondsAgo)} ago: ${oneLine(item.step, 160)}`).join("\n")}`);
	}
	lines.push(
		`What you can do: let it go on (another notice arrives in ${fmtMinutes(limit)} if it is still running), steer it with \`agent.get("${thread}").steer("...")\`, stop it with \`agent.get("${thread}").stop()\` or \`delegate({ name: "${task}", stop: true })\`, or stop it and change its flow or model before continuing.`,
	);
	return lines.join("\n\n");
}

// Tracks active run time in ticks instead of one timer so laptop suspend gaps do not cause false
// notices, and notifies again after each additional interval while the prompt stays open.
export function watchPrompt({ limitMs, onLimit, tickMs, sleepGapMs, now = () => Date.now() }: WatchOptions): () => void {
	if (limitMs <= 0) return () => {};
	const step = tickMs ?? Math.min(5_000, Math.max(20, Math.floor(limitMs / 5)));
	const maxGap = sleepGapMs ?? Math.max(15_000, step * 10);
	let elapsedMs = 0;
	let nextAt = limitMs;
	let last = now();
	let closed = false;
	let busy = false;
	const timer = setInterval(() => {
		if (closed || busy) return;
		const current = now();
		const dt = current - last;
		last = current;
		if (dt <= 0 || dt > maxGap) return;
		elapsedMs += dt;
		if (elapsedMs < nextAt) return;
		while (nextAt <= elapsedMs) nextAt += limitMs;
		busy = true;
		void Promise.resolve(onLimit(elapsedMs))
			.catch(() => {})
			.finally(() => {
				busy = false;
			});
	}, step);
	timer.unref?.();
	return () => {
		closed = true;
		clearInterval(timer);
	};
}
