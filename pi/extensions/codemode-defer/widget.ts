import type { ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import type { DeferState } from "./jobs.ts";
import { Lines, widgetLines } from "./render.ts";

const WIDGET_KEY = "codemode-jobs";

// One line per deferred script above the editor; the 1s tick keeps the elapsed time moving
// while a script sits in a long tool call that reports nothing.
export class JobsWidget {
	private ui: ExtensionUIContext | undefined;
	private tui: TUI | undefined;
	private shown = false;
	private ticker: ReturnType<typeof setInterval> | undefined;
	private readonly listener = () => this.sync();

	constructor(private readonly state: DeferState) {
		state.listeners.add(this.listener);
	}

	bind(ctx: ExtensionContext): void {
		if (ctx.mode === "tui" && ctx.hasUI) this.ui = ctx.ui;
		this.sync();
	}

	dispose(): void {
		this.state.listeners.delete(this.listener); // a reload hands the jobs to the next instance's widget
		this.hide();
		this.ui = undefined;
	}

	private sync(): void {
		const busy = this.state.jobs.size > 0;
		if (busy && !this.shown) this.show();
		else if (!busy && this.shown) this.hide();
		else if (this.shown) this.tui?.requestRender();
	}

	private show(): void {
		if (!this.ui) return;
		try {
			this.ui.setWidget(WIDGET_KEY, (tui, theme) => {
				this.tui = tui;
				return new Lines((width) => widgetLines(this.state.jobs.values(), width, theme));
			});
		} catch {
			this.ui = undefined;
			return;
		}
		this.shown = true;
		this.ticker = setInterval(() => this.tui?.requestRender(), 1000);
		this.ticker.unref?.();
	}

	private hide(): void {
		if (this.ticker) clearInterval(this.ticker);
		this.ticker = undefined;
		if (this.shown) {
			try {
				this.ui?.setWidget(WIDGET_KEY, undefined);
			} catch {
				this.ui = undefined; // stale ctx after a session switch
			}
		}
		this.shown = false;
		this.tui = undefined;
	}
}
