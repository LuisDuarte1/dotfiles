import { copyToClipboard, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type Focusable, matchesKey, type TUI, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { DeferState, Job } from "./jobs.ts";
import { callLine, jobHeader, oneLine } from "./render.ts";

export interface InspectorOptions {
	tui: TUI;
	theme: Theme;
	state: DeferState;
	pastJobs: Job[];
	initialId?: string;
	cancel: (job: Job) => void;
	done: () => void;
}

const HEIGHT_RATIO = 0.85;
const LIVE_OUTPUT_LINES = 400;

// Mirrors the subagent inspector: a list of the session's deferred scripts, and a detail view
// with the script, its tool calls and the output of the call running now, or the final output.
export class JobsInspector implements Component, Focusable {
	focused = false;
	private readonly opts: InspectorOptions;
	private readonly listener = () => this.opts.tui.requestRender();
	private readonly ticker: ReturnType<typeof setInterval>;
	private view: "list" | "detail" = "list";
	private selected = 0;
	private current: Job | undefined;
	private scroll = 0;
	private flash = "";
	private openedDirectly = false;
	private cancelArmed = false;

	constructor(opts: InspectorOptions) {
		this.opts = opts;
		opts.state.listeners.add(this.listener);
		this.ticker = setInterval(this.listener, 1000);
		this.ticker.unref?.();
		const initial = opts.initialId === undefined ? undefined : this.entries().find((job) => job.id === opts.initialId);
		if (initial) {
			this.openedDirectly = true;
			this.open(initial);
		}
	}

	dispose(): void {
		clearInterval(this.ticker);
		this.opts.state.listeners.delete(this.listener);
	}

	invalidate(): void {}

	private entries(): Job[] {
		const live = [...this.opts.state.jobs.values()].reverse();
		const finished = this.opts.state.finished ?? [];
		const known = new Set([...live, ...finished].map((job) => job.callId));
		return [...live, ...finished, ...this.opts.pastJobs.filter((job) => !known.has(job.callId))];
	}

	private open(job: Job): void {
		this.current = job;
		this.view = "detail";
		this.scroll = 0;
		this.flash = "";
	}

	private back(): void {
		if (this.view === "detail" && !this.openedDirectly) {
			this.view = "list";
			this.current = undefined;
		} else {
			this.opts.done();
		}
	}

	handleInput(data: string): void {
		this.flash = "";
		const armed = this.cancelArmed;
		this.cancelArmed = false;
		if (matchesKey(data, "escape") || data === "q") return this.back();
		if (this.view === "list") this.handleListInput(data);
		else if (data === "x") this.requestCancel(armed);
		else this.handleDetailInput(data);
		this.opts.tui.requestRender();
	}

	private handleListInput(data: string): void {
		const entries = this.entries();
		if (matchesKey(data, "up") || data === "k") this.selected = Math.max(0, this.selected - 1);
		else if (matchesKey(data, "down") || data === "j") this.selected = Math.min(entries.length - 1, this.selected + 1);
		else if (matchesKey(data, "enter")) {
			const job = entries[this.selected];
			if (job) this.open(job);
		}
	}

	private handleDetailInput(data: string): void {
		const page = Math.max(1, this.height() - 6);
		if (matchesKey(data, "up") || data === "k") this.scroll += 1;
		else if (matchesKey(data, "down") || data === "j") this.scroll = Math.max(0, this.scroll - 1);
		else if (matchesKey(data, "pageUp")) this.scroll += page;
		else if (matchesKey(data, "pageDown")) this.scroll = Math.max(0, this.scroll - page);
		else if (matchesKey(data, "home") || data === "g") this.scroll = Number.MAX_SAFE_INTEGER;
		else if (matchesKey(data, "end") || data === "G") this.scroll = 0;
		else if (data === "o") this.copyScript();
	}

	private running(job: Job | undefined): job is Job {
		return job !== undefined && this.opts.state.jobs.get(job.id) === job;
	}

	private requestCancel(armed: boolean): void {
		const job = this.current;
		if (!this.running(job)) {
			this.flash = "this script is no longer running";
		} else if (!armed) {
			this.cancelArmed = true;
			this.flash = `press x again to cancel ${job.id} (its running commands are killed)`;
		} else {
			this.opts.cancel(job);
			this.flash = `cancelling ${job.id}; its partial output arrives as a message`;
		}
	}

	private copyScript(): void {
		const code = this.current?.code;
		if (!code) {
			this.flash = "the script is not known for this run";
			return;
		}
		copyToClipboard(code).then(
			() => {
				this.flash = "copied the script";
				this.opts.tui.requestRender();
			},
			() => {
				this.flash = "copy failed";
				this.opts.tui.requestRender();
			},
		);
	}

	private height(): number {
		return Math.max(12, Math.floor(this.opts.tui.terminal.rows * HEIGHT_RATIO));
	}

	render(width: number): string[] {
		const inner = Math.max(20, width - 4);
		const height = this.height();
		const { title, body, footer } = this.view === "detail" && this.current ? this.renderDetail(inner, height) : this.renderList(height);
		return this.frame(width, inner, title, body, footer);
	}

	private renderList(height: number): { title: string; body: string[]; footer: string } {
		const { theme } = this.opts;
		const entries = this.entries();
		const now = Date.now();
		this.selected = Math.min(this.selected, Math.max(0, entries.length - 1));
		const rows: string[] = [];
		entries.forEach((job, i) => {
			const marker = i === this.selected ? theme.fg("accent", "▸ ") : "  ";
			rows.push(marker + jobHeader(job, now, theme));
			const last = job.calls.at(-1);
			const detail = this.running(job) && last ? `${last.name} ${last.args} (${last.status})` : (job.output?.split("\n").find((l) => l.trim()) ?? "");
			rows.push(`    ${theme.fg("dim", oneLine(detail || "(no output)", 500))}`);
		});
		if (rows.length === 0) rows.push(theme.fg("muted", "No deferred codemode scripts in this session yet."));

		const available = height - 3;
		const start = Math.max(0, Math.min(this.selected * 2 - Math.floor(available / 2), rows.length - available));
		return {
			title: "Deferred scripts",
			body: rows.slice(start, start + available),
			footer: theme.fg("dim", "↑↓ select · enter open · esc close"),
		};
	}

	private detailLines(job: Job, width: number): string[] {
		const { theme } = this.opts;
		const section = (name: string) => theme.fg("muted", name);
		const lines: string[] = [];
		if (job.code) {
			lines.push(section("script:"));
			for (const line of job.code.split("\n")) lines.push(...wrapTextWithAnsi(theme.fg("dim", `  ${line}`), width));
			lines.push("");
		}
		lines.push(section(`tool calls (${job.calls.length}):`));
		for (const call of job.calls) lines.push(...wrapTextWithAnsi(`  ${callLine(call, theme)}`, width));
		if (job.calls.length === 0) lines.push(theme.fg("dim", "  none yet"));
		const live = this.running(job) ? job.live : undefined;
		const output = live ? live.text : job.output;
		if (output !== undefined) {
			lines.push("", section(live ? `output of the running ${live.name} call:` : "output:"));
			const text = output.split("\n").slice(-LIVE_OUTPUT_LINES);
			for (const line of text) lines.push(...(line ? wrapTextWithAnsi(theme.fg("toolOutput", line), width) : [""]));
		}
		return lines;
	}

	private renderDetail(inner: number, height: number): { title: string; body: string[]; footer: string } {
		const { theme } = this.opts;
		const job = this.current as Job;
		const running = this.running(job);
		const header = [jobHeader(job, Date.now(), theme), theme.fg("borderMuted", "─".repeat(inner))];
		const lines = this.detailLines(job, inner);
		const available = Math.max(1, height - 3 - header.length);
		this.scroll = Math.min(this.scroll, Math.max(0, lines.length - available));
		const end = lines.length - this.scroll;
		const body = [...header, ...lines.slice(Math.max(0, end - available), end)];
		const position = this.scroll > 0 ? ` · ↓ ${this.scroll} more` : running ? " · following" : "";
		const hints = `${running ? "x cancel · " : ""}↑↓ PgUp PgDn scroll · g/G top/end · o copy script · esc back`;
		return {
			title: `Deferred script ${job.id}${position}`,
			body,
			footer: theme.fg(this.flash ? "warning" : "dim", this.flash || hints),
		};
	}

	private frame(width: number, inner: number, title: string, body: string[], footer: string): string[] {
		const { theme } = this.opts;
		const border = (s: string) => theme.fg("border", s);
		const pad = (s: string) => {
			const clipped = truncateToWidth(s, inner);
			return clipped + " ".repeat(Math.max(0, inner - visibleWidth(clipped)));
		};
		const titleText = ` ${title} `;
		const top = border("╭─") + theme.fg("accent", titleText) + border(`${"─".repeat(Math.max(0, width - 3 - visibleWidth(titleText)))}╮`);
		const rows = body.map((line) => `${border("│")} ${pad(line)} ${border("│")}`);
		const available = this.height() - 3;
		while (rows.length < available) rows.push(`${border("│")} ${pad("")} ${border("│")}`);
		const foot = `${border("│")} ${pad(footer)} ${border("│")}`;
		return [top, ...rows, foot, border(`╰${"─".repeat(Math.max(0, width - 2))}╯`)];
	}
}
