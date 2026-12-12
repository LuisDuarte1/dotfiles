// bg_do — xonsh code-mode tool for background-job orchestration. A persistent
// xonsh REPL (per session) runs agent code against an injected `bg` API.

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { connect as netConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionAPI,
	type ExtensionContext,
	formatSize,
	truncateTail,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { decodeFrame, type NotifyEvent, notifyMessage, routeFrame, runningCounter } from "./frames.ts";
import { BgInspector } from "./inspector.ts";
import { JobStore, killJob } from "./jobs.ts";
import { apiBlock, errorText, type InterruptCause } from "./messages.ts";
import { elapsed, notifyLabel, oneLine, statusLabel } from "./render.ts";
import { NotifyWidget } from "./widget.ts";

// Resolve sibling files relative to this module (works through the symlinked
// extensions dir). The engine is run by xonsh; USAGE.md is referenced for agents.
const HERE = dirname(fileURLToPath(import.meta.url));
const ENGINE_SRC = readFileSync(join(HERE, "bg_engine.xsh"), "utf8");
const USAGE_PATH = join(HERE, "USAGE.md");
const API_BLOCK = apiBlock(readFileSync(USAGE_PATH, "utf8"));

const DEFAULT_TIMEOUT_S = 120;
const MAX_TIMEOUT_S = 600;
const READY_TIMEOUT_MS = 20000;
// Other extensions (a sleep inhibitor) listen for this name with a bare number;
// renaming it or wrapping the payload breaks them silently.
const RUNNING_EVENT = "bg-do:running";

interface Frame {
	out?: string;
	err?: string | null;
}

interface Reply {
	out: string;
	err: string | null;
	cause?: InterruptCause;
}

// Models routinely send the bash tool's `timeout` (often as a string) instead of
// `timeout_seconds`; accept both and reject bad/oversized values loudly.
function resolveTimeoutS(params: Record<string, unknown>): number {
	const raw = params.timeout_seconds ?? params.timeout;
	if (raw === undefined || raw === null || raw === "") return DEFAULT_TIMEOUT_S;
	const n = typeof raw === "number" ? raw : Number(String(raw).trim());
	if (!Number.isFinite(n) || n <= 0) {
		throw new Error(`invalid timeout_seconds: ${JSON.stringify(raw)} (expected 1..${MAX_TIMEOUT_S} seconds)`);
	}
	if (n > MAX_TIMEOUT_S) {
		throw new Error(
			`timeout_seconds=${n} exceeds the ${MAX_TIMEOUT_S}s cap. Block for at most ${MAX_TIMEOUT_S}s ` +
				`(bg.wait(id, timeout=${MAX_TIMEOUT_S - 10}) with timeout_seconds=${MAX_TIMEOUT_S}) and block again in the next call ` +
				`until the job ends; with other work to do meanwhile, bg.notify it instead.`,
		);
	}
	return Math.max(1, n);
}

export default function bgDo(pi: ExtensionAPI) {
	let proc: ChildProcess | null = null;
	let conn: Socket | null = null;
	let ready: Promise<void> | null = null;
	let sockPath: string | null = null;
	let enginePid: number | undefined;
	let rxBuf = "";
	let pending: ((frame: Frame) => void) | null = null;
	let chain: Promise<Reply> = Promise.resolve({ out: "", err: null });

	const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
	const setRunning = runningCounter((n) => pi.events.emit(RUNNING_EVENT, n));
	const store = new JobStore();
	const widget = new NotifyWidget(store);
	const engineGone = () => {
		setRunning(0);
		store.set([]);
	};

	function sessionKey(ctx: ExtensionContext): string {
		let id = "default";
		try {
			id = ctx.sessionManager.getSessionId() || "default";
		} catch {}
		return id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80) || "default";
	}

	// Signal the engine's process group (by spawned handle, or by the pid learned
	// in the ready handshake after a reattach).
	function sigEngine(sig: NodeJS.Signals) {
		const pid = proc?.pid ?? enginePid;
		if (!pid) return;
		try {
			process.kill(-pid, sig);
		} catch {
			try {
				process.kill(pid, sig);
			} catch {}
		}
	}

	// A force-killed engine loses its job registry, so read the sidecar it appends to
	// and name the processes that outlived it instead of leaving the agent blind.
	function orphanJobs(): string {
		if (!sockPath) return "";
		const alive: string[] = [];
		try {
			for (const line of readFileSync(`${sockPath}.jobs`, "utf8").split("\n")) {
				if (!line.trim()) continue;
				const j = JSON.parse(line) as { id: string; pid: number; log: string };
				try {
					process.kill(j.pid, 0);
				} catch {
					continue;
				}
				alive.push(`${j.id} pid ${j.pid} log ${j.log}`);
			}
		} catch {
			return "";
		}
		if (!alive.length) return "";
		return ` Jobs that outlived it — tail their logs, kill with \`kill -- -<pid>\`: ${alive.join("; ")}.`;
	}

	function dropClient() {
		try {
			conn?.destroy();
		} catch {}
		conn = null;
		ready = null;
		rxBuf = "";
		const p = pending;
		pending = null;
		if (p) p({ err: `bg_do connection dropped${orphanJobs()}` });
		engineGone();
	}

	function deliverNotify(event: NotifyEvent) {
		try {
			pi.sendMessage(
				{ customType: "bg-do-notify", content: notifyMessage(event), display: true },
				{ triggerTurn: true, deliverAs: "steer" },
			);
		} catch {}
	}

	// Parse framed messages on a connected socket. `onReady` fires on the ready
	// handshake (carrying the engine pid); replies resolve the pending call.
	function attach(socket: Socket, onReady: (pid?: number) => void) {
		conn = socket;
		rxBuf = "";
		let live = false;
		socket.setEncoding("utf8");
		socket.on("data", (d: string) => {
			rxBuf += d;
			let idx = rxBuf.indexOf("\n");
			while (idx >= 0) {
				const line = rxBuf.slice(0, idx);
				rxBuf = rxBuf.slice(idx + 1);
				if (line.trim()) {
					const routed = routeFrame(decodeFrame(line));
					if (routed.kind === "ready") {
						live = true;
						onReady(routed.pid);
					} else if (routed.kind === "notify") {
						deliverNotify(routed.event);
					} else if (routed.kind === "jobs") {
						setRunning(routed.running);
					} else if (routed.kind === "table") {
						store.set(routed.jobs);
					} else if (routed.kind === "reply") {
						const p = pending;
						pending = null;
						if (p) p(routed);
					}
				}
				idx = rxBuf.indexOf("\n");
			}
		});
		// An engine that vanished cannot report its jobs ending, and a held count would
		// keep listeners (sleep inhibitors) active forever; a deliberate detach skips this.
		socket.on("close", () => {
			if (conn === socket) {
				conn = null;
				ready = null;
				if (live) engineGone();
			}
			const p = pending;
			pending = null;
			if (p) p({ err: `bg_do engine connection closed, so its job ids are gone.${orphanJobs()}` });
		});
		socket.on("error", () => {});
	}

	function connectClient(path: string, timeoutMs: number): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			const socket = netConnect(path);
			let settled = false;
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				socket.destroy();
				reject(new Error("connect timeout"));
			}, timeoutMs);
			socket.once("error", (e) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				reject(e);
			});
			socket.once("connect", () => {
				attach(socket, (pid) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					if (pid) enginePid = pid;
					resolve();
				});
			});
		});
	}

	// Reattach to an already-running engine (survives /reload) or spawn a fresh
	// detached one. Lazy + reused; on failure `ready` resets so the next call retries.
	function start(ctx: ExtensionContext): Promise<void> {
		if (ready) return ready;
		const p = (async () => {
			const key = sessionKey(ctx);
			const base = join(tmpdir(), `bgdo-${key}`);
			sockPath = `${base}.sock`;
			const enginePath = `${base}.xsh`;
			const logPath = `${base}.log`;

			try {
				await connectClient(sockPath, 2500);
				return;
			} catch {}

			writeFileSync(enginePath, ENGINE_SRC);
			let logFd: number | undefined;
			try {
				logFd = openSync(logPath, "a");
			} catch {}
			proc = spawn("xonsh", ["--no-rc", enginePath], {
				cwd: ctx.cwd,
				env: { ...process.env, BG_DO_SOCK: sockPath },
				detached: true,
				stdio: ["ignore", "ignore", logFd ?? "ignore"],
			});
			proc.on("error", () => {});
			proc.unref();

			const deadline = Date.now() + READY_TIMEOUT_MS;
			while (Date.now() < deadline) {
				try {
					await connectClient(sockPath, 2000);
					return;
				} catch {
					await delay(150);
				}
			}
			let tail = "";
			try {
				tail = readFileSync(logPath, "utf8").slice(-800);
			} catch {}
			const hint = tail ? "\n" + tail : "";
			throw new Error(
				"xonsh engine did not start (is xonsh installed and on PATH? in a sandbox, run `~/dotfiles/bin/sandbox-provision`)" +
					hint,
			);
		})();
		ready = p;
		p.catch(() => {
			if (ready === p) ready = null;
		});
		return p;
	}

	// Send one snippet, serialized behind any in-flight call. On timeout, SIGINT
	// interrupts the snippet; a hard deadline force-restarts a wedged engine.
	function sendCode(
		code: string,
		timeoutMs: number,
		ctx: ExtensionContext,
		signal?: AbortSignal,
	): Promise<Reply> {
		const task = () =>
			start(ctx).then(
				() =>
					new Promise<Reply>((resolve, reject) => {
						if (!conn) return reject(new Error("no xonsh connection"));
						let done = false;
						let cause: InterruptCause | undefined;
						const interrupt = (why: InterruptCause) => {
							cause ??= why;
							sigEngine("SIGINT");
						};
						const t1 = setTimeout(() => interrupt("timeout"), timeoutMs);
						const t2 = setTimeout(() => {
							if (done) return;
							done = true;
							pending = null;
							sigEngine("SIGKILL");
							dropClient();
							proc = null;
							enginePid = undefined;
							reject(
								new Error(
									`bg_do timed out after ${Math.round(timeoutMs / 1000)}s; engine restarted, so job ids are gone.${orphanJobs()}`,
								),
							);
						}, timeoutMs + 5000);
						const onAbort = () => interrupt("user");
						signal?.addEventListener("abort", onAbort, { once: true });
						pending = (frame: Frame) => {
							if (done) return;
							done = true;
							clearTimeout(t1);
							clearTimeout(t2);
							signal?.removeEventListener("abort", onAbort);
							resolve({ out: frame.out ?? "", err: frame.err ?? null, cause });
						};
						conn.write(`${Buffer.from(JSON.stringify({ code }), "utf8").toString("base64")}\n`);
					}),
			);
		chain = chain.then(task, task);
		return chain;
	}

	// Reload keeps the engine (and its jobs) alive — just detach. Any other reason
	// (quit/new/resume/fork) tells the engine to kill its jobs and exit.
	async function cleanup(reason?: string) {
		if (reason === "reload") {
			try {
				conn?.destroy();
			} catch {}
			conn = null;
			ready = null;
			proc = null;
			rxBuf = "";
			pending = null;
			return;
		}
		try {
			conn?.write(`${Buffer.from(JSON.stringify({ shutdown: true }), "utf8").toString("base64")}\n`);
		} catch {}
		await delay(200);
		sigEngine("SIGKILL");
		try {
			conn?.destroy();
		} catch {}
		conn = null;
		ready = null;
		proc = null;
		enginePid = undefined;
		rxBuf = "";
		pending = null;
		engineGone();
		try {
			if (sockPath) unlinkSync(`${sockPath}.jobs`);
		} catch {}
	}

	function truncateOut(text: string): string {
		const t = truncateTail(text, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
		if (!t.truncated) return text;
		return `${t.content}\n[output truncated: ${formatSize(t.outputBytes)} of ${formatSize(t.totalBytes)}]`;
	}

	pi.registerTool({
		name: "bg_do",
		label: "Background Do",
		description: [
			"LONG-RUNNING / non-terminating commands only (servers, watchers, `tail -f`, builds): xonsh",
			"code-mode with an injected `bg` API. One-shot commands: use the `bash` tool.",
			"Waiting on a job: with other work to do meanwhile, `bg.notify(id)` (or `bg.notify(id, regex)`) and do it;",
			"a message arrives when the job exits or a line matches, and starts a new turn if yours has ended.",
			`With nothing else to do, block: \`bg.wait(id, timeout=…)\` or \`bg.wait_for(id, regex, timeout=…)\`; past ${MAX_TIMEOUT_S}s, block again in the next call.`,
			...(API_BLOCK ? ["`bg` API:", API_BLOCK] : []),
			`Full usage, pipes and examples, read first: ${USAGE_PATH}`,
		].join("\n"),
		promptSnippet: "Background long-running commands (`bg` API).",
		parameters: Type.Object({
			code: Type.String({
				description: "xonsh code (`bg` API in scope); see USAGE.md",
			}),
			timeout_seconds: Type.Optional(
				Type.Number({
					description: `Max wall-clock seconds for the snippet (default ${DEFAULT_TIMEOUT_S}, max ${MAX_TIMEOUT_S}). Exceeding the max is an error, not a clamp — poll across calls instead.`,
				}),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			widget.bind(ctx);
			const timeoutMs = resolveTimeoutS(params as unknown as Record<string, unknown>) * 1000;
			const { out, err, cause } = await sendCode(params.code, timeoutMs, ctx, signal);
			if (err) {
				const detail = errorText({ code: params.code, err, cause, timeoutS: Math.round(timeoutMs / 1000) });
				const combined = (out ? `${out}\n` : "") + detail;
				throw new Error(truncateOut(combined));
			}
			const text = out.trim() ? truncateOut(out) : "(bg_do completed with no output)";
			return { content: [{ type: "text", text }], details: {} };
		},
		renderCall(args, theme, context) {
			// Show the whole snippet, not just the first line. Collapsed view caps at
			// COLLAPSED_MAX lines with a hint; ctrl+e (expanded) shows everything.
			const lines = (args.code ?? "").toString().split("\n");
			while (lines.length && lines[0].trim() === "") lines.shift();
			while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();

			let title = theme.fg("toolTitle", theme.bold("bg_do"));
			if (lines.length === 0) return new Text(title, 0, 0);
			if (lines.length > 1) title += theme.fg("dim", ` (${lines.length} lines)`);

			const COLLAPSED_MAX = 15;
			const showAll = context.expanded || lines.length <= COLLAPSED_MAX;
			const shown = showAll ? lines : lines.slice(0, COLLAPSED_MAX);
			// Style each line separately: TUI resets SGR per line, so styles set on
			// one line never carry to the next.
			const body = shown.map((l) => theme.fg("dim", `  ${l}`));
			if (!showAll) {
				const rest = lines.length - shown.length;
				body.push(theme.fg("dim", `  … +${rest} more line${rest === 1 ? "" : "s"} (ctrl+e to expand)`));
			}
			return new Text([title, ...body].join("\n"), 0, 0);
		},
	});

	let inspectorOpen = false;
	const openInspector = async (ctx: ExtensionContext, initialId?: string) => {
		if (inspectorOpen) return;
		inspectorOpen = true;
		try {
			await ctx.ui.custom<void>(
				(tui, theme, _keybindings, done) =>
					new BgInspector({ tui, theme, store, initialId, kill: (job) => killJob(job), done: () => done() }),
				{ overlay: true, overlayOptions: { width: "90%", maxHeight: "85%", anchor: "center" } },
			);
		} finally {
			inspectorOpen = false;
		}
	};

	// Both read the job table the engine pushes, never the snippet queue, so they still
	// answer while the agent is blocked in a long bg.wait.
	pi.registerCommand("bg", {
		description: "Inspect background jobs started by bg_do (optionally jump to bg-N)",
		getArgumentCompletions: (prefix) => {
			const items = store
				.all()
				.filter((job) => job.id.startsWith(prefix.trim()))
				.map((job) => ({ value: job.id, label: job.id, description: `[${statusLabel(job)}] ${oneLine(job.cmd, 60)}` }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const ref = args.trim();
			const id = /^\d+$/.test(ref) ? `bg-${ref}` : ref;
			if (ctx.mode === "tui") return openInspector(ctx, id || undefined);
			const now = Date.now();
			const lines = store.all().map((job) => {
				const notify = job.notify.length > 0 ? ` · notify ${notifyLabel(job.notify)}` : "";
				return `${job.id} [${statusLabel(job)}] ${elapsed(job, now)} ${oneLine(job.cmd, 120)}${notify}`;
			});
			ctx.ui.notify(lines.join("\n") || "No background jobs.", "info");
		},
	});
	pi.registerShortcut("alt+p", {
		description: "Inspect bg_do jobs",
		handler: async (ctx) => {
			if (ctx.mode === "tui") await openInspector(ctx);
		},
	});

	// The engine kills its jobs after 30 idle minutes without a client, and a reload drops the client, so
	// reattach at once instead of waiting for the next bg_do call; with no engine, stay lazy.
	pi.on("session_start", (_event, ctx) => {
		widget.bind(ctx);
		if (existsSync(join(tmpdir(), `bgdo-${sessionKey(ctx)}.sock`))) start(ctx).catch(() => {});
	});

	// Tear down the xonsh engine (and its job process groups) when the session ends.
	// killpg leaves no orphaned background processes behind.
	pi.on("session_shutdown", async (event) => {
		await cleanup((event as { reason?: string })?.reason);
		widget.dispose();
	});
}
