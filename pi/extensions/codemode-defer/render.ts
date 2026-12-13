import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth } from "@earendil-works/pi-tui";
import type { Job } from "./jobs.ts";

const PREVIEW_LINES = 6;
const SCRIPT_HEADER = /^Script (completed|failed)\nWall time [\d.]+ seconds\nOutput:\n/;

export class Lines implements Component {
	constructor(private readonly build: (width: number) => string[]) {}

	render(width: number): string[] {
		return this.build(width);
	}

	invalidate(): void {}
}

export function elapsed(job: Pick<Job, "startedAt">, now: number): string {
	const seconds = Math.max(0, Math.floor((now - job.startedAt) / 1000));
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

function oneLine(text: string, max: number): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function jobLine(job: Job, now: number, theme: Theme): string {
	const last = job.calls.at(-1);
	const activity = last ? theme.fg("dim", ` · ${last.name} ${oneLine(last.args, 120)} (${last.status})`) : "";
	return `${theme.fg("warning", "⏳")} ${theme.fg("accent", job.id)} ${theme.fg("muted", elapsed(job, now))} ${theme.fg("toolOutput", oneLine(job.label, 80))}${activity}`;
}

export function widgetLines(jobs: Iterable<Job>, width: number, theme: Theme, now = Date.now()): string[] {
	const lines = [...jobs].map((job) => truncateToWidth(jobLine(job, now, theme), width));
	if (lines.length > 0) lines.push(theme.fg("dim", truncateToWidth("  /jobs to list or cancel deferred scripts", width)));
	return lines;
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
	const output = text.replace(/^Deferred script \S+ (finished|failed):?\n?/, "").replace(SCRIPT_HEADER, "").trimEnd();
	const lines = output ? output.split("\n") : [theme.fg("muted", "(no output)")];
	if (expanded || lines.length <= PREVIEW_LINES) return [header, ...lines.map((line) => theme.fg("toolOutput", line))];
	const shown = lines.slice(0, PREVIEW_LINES).map((line) => theme.fg("toolOutput", line));
	return [header, ...shown, `${theme.fg("muted", `... (${lines.length - PREVIEW_LINES} more lines,`)} ${expandHint}${theme.fg("muted", ")")}`];
}
