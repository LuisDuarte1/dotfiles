import * as fs from "node:fs";
import type { RpcExtensionUIRequest } from "@earendil-works/pi-coding-agent";
import type { RunControls } from "./registry.ts";
import { type RpcChannel, RpcChild, type RpcChildOptions, type RpcResponseRecord, type UiResponseBody } from "./rpc.ts";
import { addNote, applyEvent, oneLine, type RunState, type RunStatus } from "./run.ts";

const STDERR_LIMIT = 20_000;
const SHUTDOWN_GRACE_MS = 5_000;
// An interrupt waits until the aborted tool call has cleaned up, and for a remote run also for the
// slower link, so it gets more time than a plain request.
const INTERRUPT_MS = 15_000;
const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
// reload-broadcast sets this status before aborting a child to reload it and clears it as the run
// continues, so an agent_settled while it is set is a pause, not the end of the run.
const RELOAD_STATUS_KEY = "reload-broadcast";

export interface RunChildOptions {
	run: RunState;
	command: string;
	args: string[];
	cwd: string;
	prompt: string;
	signal?: AbortSignal;
	onChange: () => void;
	onControls?: (controls: RunControls | undefined) => void;
	forwardDialog?: (request: RpcExtensionUIRequest) => Promise<UiResponseBody>;
	createChild?: (options: RpcChildOptions) => RpcChannel;
	// A durable child keeps running when this call is aborted: abort detaches, and calling again with the
	// same remote run id reattaches instead of starting over.
	durable?: boolean;
}

const fileOf = (stats: RpcResponseRecord) => (stats.data as { sessionFile?: string } | undefined)?.sessionFile;
const failure = (response: RpcResponseRecord) => (response.success ? undefined : (response.error ?? "failed"));

function dialogTitle(request: RpcExtensionUIRequest): string {
	return "title" in request ? request.title : request.method;
}

function describeAnswer(body: UiResponseBody): string {
	if ("cancelled" in body) return "cancelled";
	if ("confirmed" in body) return body.confirmed ? "yes" : "no";
	return oneLine(body.value, 80);
}

const delay = (ms: number) =>
	new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ms).unref());

export async function runChild(options: RunChildOptions): Promise<void> {
	const { run, signal, onChange } = options;
	let markSettled!: () => void;
	const settled = new Promise<void>((resolve) => {
		markSettled = resolve;
	});

	let reloading = false;
	const handleUi = (request: RpcExtensionUIRequest, respond: (body: UiResponseBody) => void) => {
		if (request.method === "setStatus" && request.statusKey === RELOAD_STATUS_KEY) {
			reloading = request.statusText !== undefined;
			if (reloading) addNote(run, "info", "reloading pi; the run continues after it");
			onChange();
		} else if (request.method === "notify") {
			addNote(run, request.notifyType ?? "info", request.message);
			onChange();
		} else if (DIALOG_METHODS.has(request.method)) {
			const forward = options.forwardDialog;
			if (!forward) {
				addNote(run, "warning", `dialog "${dialogTitle(request)}" cancelled (no UI)`);
				respond({ cancelled: true });
				onChange();
				return;
			}
			run.activity = `waiting for you: ${dialogTitle(request)}`;
			onChange();
			forward(request).then(
				(body) => {
					addNote(run, "info", `asked "${dialogTitle(request)}" → ${describeAnswer(body)}`);
					respond(body);
					onChange();
				},
				() => respond({ cancelled: true }),
			);
		}
	};

	let closing = false;
	let stopped = false;
	let interrupting = false;
	let paused = false;
	let sawSettled = false;
	let killed = false;
	const timers: ReturnType<typeof setTimeout>[] = [];
	const schedule = (fn: () => void, ms: number) => {
		const timer = setTimeout(fn, ms);
		timer.unref();
		timers.push(timer);
	};
	const end = () => {
		sawSettled = true;
		closing = true;
		options.onControls?.(undefined);
		markSettled();
	};
	const whenOpen = async (action: () => Promise<RpcResponseRecord>) =>
		closing ? "the subagent already finished" : failure(await action());
	const terminate = () => {
		if (!child.running) return;
		addNote(run, "warning", "it did not stop, so it is being killed");
		onChange();
		if (child.terminate) return child.terminate();
		killed = true;
		child.closeInput();
		child.kill("SIGTERM");
		schedule(() => child.kill("SIGKILL"), SHUTDOWN_GRACE_MS);
	};
	// pi's own steer waits for the running tool call. Aborting settles the child, which normally ends
	// the run, so `interrupting` marks that settle as a pause until the new prompt is accepted.
	const interrupt = async (text: string): Promise<string | undefined> => {
		if (closing) return "the subagent already finished";
		if (interrupting) return "another interrupt is still being delivered";
		interrupting = true;
		try {
			const aborted = failure(await child.request({ type: "abort" }, INTERRUPT_MS));
			if (aborted) return `it did not stop what it is doing (${aborted}); stop() ends it`;
			const refused = failure(await child.request({ type: "prompt", message: text }, INTERRUPT_MS));
			if (refused && paused) end();
			return refused;
		} finally {
			interrupting = paused = false;
		}
	};
	const controls: RunControls = {
		steer: (text) => whenOpen(() => child.request({ type: "steer", message: text }, SHUTDOWN_GRACE_MS)),
		interrupt,
		followUp: (text) => whenOpen(() => child.request({ type: "follow_up", message: text }, SHUTDOWN_GRACE_MS)),
		stop: async (by = "user") => {
			if (closing) return "the subagent already finished";
			stopped = true;
			run.stoppedBy = by;
			addNote(run, "warning", by === "agent" ? "stopped by the parent agent" : "stopped by the user");
			onChange();
			const refused = failure(await child.request({ type: "abort" }, SHUTDOWN_GRACE_MS));
			if (refused) terminate();
			return undefined;
		},
	};

	const childOptions: RpcChildOptions = {
		command: options.command,
		args: options.args,
		cwd: options.cwd,
		onEvent: (event) => {
			applyEvent(run, event);
			if (event.type === "turn_end" && !run.sessionFile && sessionFile && fs.existsSync(sessionFile)) run.sessionFile = sessionFile;
			if (event.type === "agent_settled" && !reloading) {
				if (interrupting && !stopped) paused = true;
				else end();
			}
			onChange();
		},
		onUiRequest: (request) => handleUi(request, (body) => child.respondUi(request.id, body)),
		onStderr: (chunk) => {
			run.stderr = (run.stderr + chunk).slice(-STDERR_LIMIT);
		},
	};
	const child: RpcChannel = options.createChild ? options.createChild(childOptions) : new RpcChild(childOptions);

	let sessionFile: string | undefined;
	let aborted = false;
	let finishing: AbortController | undefined;
	const onAbort = () => {
		aborted = true;
		if (finishing) {
			finishing.abort();
			return;
		}
		if (options.durable) {
			addNote(run, "info", "detached; the remote run keeps going");
			child.kill("SIGHUP");
			return;
		}
		void child.request({ type: "abort" }, SHUTDOWN_GRACE_MS).then(() => child.closeInput());
		schedule(() => {
			if (!child.running) return;
			killed = true;
			child.kill("SIGTERM");
		}, SHUTDOWN_GRACE_MS);
		schedule(() => {
			if (!child.running) return;
			killed = true;
			child.kill("SIGKILL");
		}, 2 * SHUTDOWN_GRACE_MS);
	};
	if (signal?.aborted) onAbort();
	else signal?.addEventListener("abort", onAbort, { once: true });

	try {
		options.onControls?.(controls);
		const prepared = await child.prepare?.();
		const accepted: RpcResponseRecord = prepared?.resumed
			? { type: "response", command: "prompt", success: true }
			: await child.request({ type: "prompt", message: options.prompt });
		// A killed child cannot say where its session is at the end, and without the file its name
		// could not be continued, so the path is asked for while it runs.
		if (accepted.success) void child.request({ type: "get_session_stats" }, SHUTDOWN_GRACE_MS).then((stats) => {
			sessionFile ??= fileOf(stats);
		});
		if (accepted.success) await Promise.race([settled, child.exited]);
		else run.stderr += `prompt rejected: ${accepted.error ?? "unknown error"}\n`;

		if (child.running) {
			sessionFile = fileOf(await child.request({ type: "get_session_stats" }, SHUTDOWN_GRACE_MS)) ?? sessionFile;
		}
		if (sessionFile && fs.existsSync(sessionFile)) run.sessionFile = sessionFile;
		if (!run.sessionFile && prepared?.sessionFile && fs.existsSync(prepared.sessionFile)) run.sessionFile = prepared.sessionFile;
		child.closeInput();
		if ((await Promise.race([child.exited, delay(SHUTDOWN_GRACE_MS)])) === undefined) {
			if (!options.durable) killed = true;
			child.kill("SIGTERM");
			if ((await Promise.race([child.exited, delay(SHUTDOWN_GRACE_MS)])) === undefined) {
				if (!options.durable) killed = true;
				child.kill("SIGKILL");
			}
		}
		const exitCode = await child.exited;

		const last = run.lastAssistant;
		const lostDurable = options.durable === true && !sawSettled; // a remote run that ended unsettled lost its channel
		const failed = lostDurable || !accepted.success || !last || !sawSettled || last.stopReason === "error" || last.stopReason === "aborted";
		let status: RunStatus = aborted ? "aborted" : stopped ? "stopped" : failed ? "error" : "done";
		if (status === "error" && !last?.errorMessage && !run.stderr.trim()) run.stderr = `subagent exited ${exitCode}`;
		if (lostDurable && last?.errorMessage) run.stderr = `${run.stderr}${last.errorMessage}\n`;
		if (status === "done" && child.finish) {
			const finishAbort = new AbortController();
			finishing = finishAbort;
			run.activity = "finishing";
			options.onControls?.({
				steer: async () => "the subagent already finished",
				followUp: async () => "the subagent already finished",
				stop: async (by = "user") => {
					if (stopped) return undefined;
					stopped = true;
					run.stoppedBy = by;
					addNote(run, "warning", by === "agent" ? "stopped by the parent agent" : "stopped by the user");
					onChange();
					finishAbort.abort();
					return undefined;
				},
			});
			onChange();
			const cancelled = new Promise<never>((_, reject) => {
				finishAbort.signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
			});
			const work = Promise.resolve().then(() => child.finish?.(finishAbort.signal));
			// A finish that rejects after stop or abort won the race must not crash Node.
			// The run's status is already decided by the stop or abort.
			work.catch(() => {});
			try {
				await Promise.race([work, cancelled]);
			} catch (error) {
				if (aborted) {
					status = "aborted";
				} else if (stopped) {
					status = "stopped";
				} else {
					status = "error";
					const message = (error instanceof Error ? error.message : String(error)) || "finish failed";
					run.stderr = `${run.stderr}${message}\n`.slice(-STDERR_LIMIT);
				}
			} finally {
				finishing = undefined;
			}
		}
		run.status = status;
	} finally {
		closing = true;
		for (const timer of timers) clearTimeout(timer);
		options.onControls?.(undefined);
		signal?.removeEventListener("abort", onAbort);
		if (child.running) {
			if (!options.durable) killed = true;
			child.kill("SIGKILL");
		}
		// Only a crashed or forcibly killed local child can leave running commands behind;
		// runs that settled or aborted in time are left alone so servers they started survive.
		if (!options.durable && (!sawSettled || killed)) child.killDescendants?.();
		run.endedAt = Date.now();
		run.activity = "";
		onChange();
	}
}
