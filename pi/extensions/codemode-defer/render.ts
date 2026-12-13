import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth } from "@earendil-works/pi-tui";
import type { Job, JobStatus } from "./jobs.ts";

const PREVIEW_LINES = 6;
const SCRIPT_HEADER = /^Script (completed|failed)\nWall time [\d.]+ seconds\nOutput:\n/;

export class Lines implements Component {
	constructor(private readonly build: (width: number) => string[]) {}

	render(width: number): string[] {
		return this.build(width);
	}

	invalidate(): void {}
}

export function elapsed(job: Pick<Job, "startedAt" | "endedAt">, now: number): string {
	const seconds = Math.max(0, Math.floor(((job.endedAt ?? now) - job.startedAt) / 1000));
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

export function oneLine(text: string, max: number): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function statusIcon(status: JobStatus | undefined, theme: Theme): string {
	switch (status ?? "running") {
		case "running":
			return theme.fg("warning", "⏳");
		case "done":
			return theme.fg("success", "✓");
		case "cancelled":
			return theme.fg("warning", "■");
		default:
			return theme.fg("error", "✗");
	}
}

export function jobHeader(job: Job, now: number, theme: Theme): string {
	const status = job.status ?? "running";
	const label = status === "running" ? "" : ` ${theme.fg("muted", `[${status}]`)}`;
	return `${statusIcon(status, theme)} ${theme.fg("accent", job.id)}${label} ${theme.fg("muted", elapsed(job, now))} ${theme.fg("toolOutput", oneLine(job.label, 80))}`;
}

export function jobLine(job: Job, now: number, theme: Theme): string {
	const last = job.calls.at(-1);
	const activity = last ? theme.fg("dim", ` · ${last.name} ${oneLine(last.args, 120)} (${last.status})`) : "";
	return `${jobHeader(job, now, theme)}${activity}`;
}

export function widgetLines(jobs: Iterable<Job>, width: number, theme: Theme, now = Date.now()): string[] {
	const lines = [...jobs].map((job) => truncateToWidth(jobLine(job, now, theme), width));
	if (lines.length > 0) lines.push(theme.fg("dim", truncateToWidth("  alt+p or /jobs to inspect", width)));
	return lines;
}

const CALL_ICONS: Record<string, [string, Parameters<Theme["fg"]>[0]]> = {
	running: ["…", "warning"],
	ok: ["✓", "success"],
	error: ["✗", "error"],
	cancelled: ["⊘", "muted"],
};

export function callLine(call: Job["calls"][number], theme: Theme): string {
	const [icon, color] = CALL_ICONS[call.status] ?? ["?", "muted"];
	const took = call.durationMs === undefined ? "" : theme.fg("dim", ` ${(call.durationMs / 1000).toFixed(1)}s`);
	const error = call.error ? theme.fg("error", ` ${oneLine(call.error, 300)}`) : "";
	return `${theme.fg(color, icon)} ${theme.fg("toolTitle", call.name)} ${theme.fg("muted", oneLine(call.args, 300))}${took}${error}`;
}

// The output of a deferred script, without the header the message carries for the model or
// codemode's own "Script completed" header.
export function scriptOutput(text: string): string {
	return text.replace(/^Deferred script \S+ (finished|failed):?\n?/, "").replace(SCRIPT_HEADER, "").trimEnd();
}

// The message repeats codemode's own header for the model; the transcript shows the output
// under one line that says which script it was, whether it failed and how long it ran.
export function resultLines(
	details: { id?: string; failed?: boolean; durationMs?: number } | undefined,
	text: string,
	expanded: boolean,
	theme: Theme,
	expandHint: string,
): string[] {
	const icon = details?.failed ? theme.fg("error", "✗") : theme.fg("success", "✓");
	const took = details?.durationMs === undefined ? "" : theme.fg("muted", ` · ${(details.durationMs / 1000).toFixed(1)}s`);
	const header = `${icon} ${theme.fg("toolTitle", theme.bold("deferred script"))} ${theme.fg("accent", details?.id ?? "")}${took}`;
	const output = scriptOutput(text);
	const lines = output ? output.split("\n") : [theme.fg("muted", "(no output)")];
	if (expanded || lines.length <= PREVIEW_LINES) return [header, ...lines.map((line) => theme.fg("toolOutput", line))];
	const shown = lines.slice(0, PREVIEW_LINES).map((line) => theme.fg("toolOutput", line));
	return [header, ...shown, `${theme.fg("muted", `... (${lines.length - PREVIEW_LINES} more lines,`)} ${expandHint}${theme.fg("muted", ")")}`];
}
