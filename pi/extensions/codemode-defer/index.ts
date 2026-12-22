// Replaces the built-in `codemode` with the same tool plus `"defer": true` in its options line,
// which runs the script in the background and delivers its output later as a message.

import {
	type AgentToolResult,
	type CodemodeToolDetails,
	createCodemodeExtension,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	addUsage,
	attach,
	canDefer,
	changed,
	createJob,
	type DeferState,
	type Delivery,
	detach,
	finish,
	type Job,
	RESULT_MESSAGE,
	sharedState,
	touched,
} from "./jobs.ts";
import { scriptLabel, takeDeferOption, withGlobals } from "./options.ts";
import { JobsInspector } from "./inspector.ts";
import { elapsed, resultLines, scriptOutput } from "./render.ts";
import { JobsWidget } from "./widget.ts";

const MAX_JOBS = 6;
// Other extensions add globals to every script by answering this event at session start with
// `register(name, code)`; the code is one line that sets a property of globalThis.
const GLOBALS_EVENT = "codemode:globals";
// Every deferred script holds one of codemode's process-wide workers (2 by default) until it
// ends, so foreground scripts get two more than the jobs can take.
process.env.PI_CODEMODE_MAX_WORKERS ??= String(MAX_JOBS + 2);

const DEFER_DOC = [
	'Background: start the script with `// @options: {"defer": true}` to run it in the background. The call',
	"returns at once and the script's output arrives later as a message, which starts a new turn if yours has",
	"ended. Use it for long work you do not need to wait on (builds, test runs, servers, subagents), and carry",
	"on with other work, or end your turn if there is none. `tools.jobs()` lists deferred scripts and",
	"`tools.jobs({ cancel: id })` stops one, killing its running commands. A server started by a deferred",
	"script runs until the script is cancelled: tee its output (`cmd 2>&1 | tee ~/.cache/jobs/<name>.log`)",
	"to read it, or wait on a line of it, from other scripts.",
].join(" ");

type CodemodeResult = AgentToolResult<CodemodeToolDetails>;
type CodemodeDefinition = Omit<ToolDefinition, "execute"> & {
	execute(
		toolCallId: string,
		params: { code: string },
		signal: AbortSignal | undefined,
		onUpdate: ((partial: CodemodeResult) => void) | undefined,
		ctx: ExtensionToolContext,
	): Promise<CodemodeResult>;
};

function textOf(content: { type: string; text?: string }[]): string {
	return content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("");
}

// takeDeferOption leaves a bare `//` where the options line was; the inspector shows the script
// as it would be written without it.
function shownCode(code: string): string {
	return code.startsWith("//\n") ? code.slice(3) : code;
}

// Scripts from before a restart survive only as their result messages on this branch, which
// forks and /tree carry along exactly like the rest of the conversation.
function pastJobs(ctx: ExtensionContext): Job[] {
	const jobs: Job[] = [];
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom_message" || entry.customType !== RESULT_MESSAGE) continue;
		const details = entry.details as ResultDetails | undefined;
		if (!details?.callId) continue;
		const endedAt = Date.parse(entry.timestamp);
		const text = typeof entry.content === "string" ? entry.content : textOf(entry.content);
		jobs.push({
			id: details.id,
			callId: details.callId,
			sessionId: ctx.sessionManager.getSessionId(),
			label: details.label,
			startedAt: endedAt - details.durationMs,
			endedAt,
			controller: new AbortController(),
			calls: details.calls ?? [],
			code: details.code,
			status: details.cancelled ? "cancelled" : details.failed ? "failed" : "done",
			output: scriptOutput(text),
		});
	}
	return jobs.reverse();
}

// The message details render the result in the transcript, and after a restart they are all
// that is left of the script, so the inspector rebuilds its history of earlier scripts from them.
interface ResultDetails {
	id: string;
	callId: string;
	label: string;
	failed: boolean;
	cancelled?: boolean;
	durationMs: number;
	calls: CodemodeToolDetails["calls"];
	code?: string;
	fullOutputPath?: string;
}

function resultDelivery(job: Job, result: CodemodeResult): Delivery {
	const failed = result.isError === true;
	return {
		sessionId: job.sessionId,
		content: [{ type: "text", text: `Deferred script ${job.id} ${failed ? "failed" : "finished"}:\n` }, ...result.content],
		details: {
			id: job.id,
			callId: job.callId,
			label: job.label,
			failed,
			cancelled: job.controller.signal.aborted,
			durationMs: Date.now() - job.startedAt,
			calls: result.details?.calls ?? job.calls,
			code: job.code,
			fullOutputPath: result.details?.fullOutputPath,
		} satisfies ResultDetails,
		usage: addUsage(result.usage, job.usage),
	};
}

function errorDelivery(job: Job, error: unknown): Delivery {
	const message = error instanceof Error ? error.message : String(error);
	return {
		sessionId: job.sessionId,
		content: [{ type: "text", text: `Deferred script ${job.id} failed: ${message}` }],
		details: {
			id: job.id,
			callId: job.callId,
			label: job.label,
			failed: true,
			cancelled: job.controller.signal.aborted,
			durationMs: Date.now() - job.startedAt,
			calls: job.calls,
			code: job.code,
		} satisfies ResultDetails,
		usage: job.usage,
	};
}

function withDefer(definition: CodemodeDefinition, state: DeferState, globals: Map<string, string>): CodemodeDefinition {
	return {
		...definition,
		description: `${definition.description}\n${DEFER_DOC}`,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const { code, defer } = takeDeferOption(params.code);
			const input = { ...params, code: withGlobals(code, globals.values()) };
			if (!defer) return definition.execute(toolCallId, input, signal, onUpdate, ctx);
			if (!canDefer(ctx.mode)) {
				const result = await definition.execute(toolCallId, input, signal, onUpdate, ctx);
				const note = "\n[ran inline: subagent children and print mode cannot receive deferred results]";
				return { ...result, content: [...result.content, { type: "text", text: note }] };
			}
			if (state.jobs.size >= MAX_JOBS) {
				throw new Error(`At most ${MAX_JOBS} deferred scripts run at once; wait for one's result or cancel one with tools.jobs({ cancel: id }).`);
			}
			const job = createJob(state, { callId: toolCallId, sessionId: ctx.sessionManager.getSessionId(), label: scriptLabel(code), code: shownCode(code) });
			// The script outlives this call, its turn and a /reload, so it runs on the job's own signal:
			// Esc no longer reaches it, and tools.jobs({ cancel }) or the end of the session stop it.
			const update = (partial: CodemodeResult) => {
				job.calls = partial.details?.calls ?? job.calls;
				touched(state);
			};
			const work = Promise.resolve()
				.then(() => definition.execute(toolCallId, input, job.controller.signal, update, ctx))
				.then(
					(result) => resultDelivery(job, result),
					(error) => errorDelivery(job, error),
				);
			void work.then((delivery) => {
				const { failed, cancelled } = delivery.details as ResultDetails;
				const status = cancelled ? "cancelled" : failed ? "failed" : "done";
				finish(state, job, delivery, { status, output: scriptOutput(textOf(delivery.content)) });
			});
			return {
				content: [
					{
						type: "text",
						text: `Deferred as ${job.id}: its output arrives as a message when the script ends, and starts a new turn if yours has ended. Continue with other work, or end your turn if there is none.`,
					},
				],
				details: { calls: [] },
			};
		},
	};
}

export default function codemodeDefer(pi: ExtensionAPI) {
	const state = sharedState();
	const widget = new JobsWidget(state);
	const globals = new Map<string, string>();
	// Upstream's options call pi when a running script needs it (store writes, tool lookups); after
	// a reload that must be the live instance, while registration stays on this one.
	const live = () => state.pi ?? pi;
	const proxy = new Proxy(pi, {
		get(target, prop) {
			if (prop === "registerTool") {
				return (definition: CodemodeDefinition) => target.registerTool(withDefer(definition, state, globals) as unknown as ToolDefinition);
			}
			if (prop === "on") return target.on.bind(target);
			const current = live();
			const value = Reflect.get(current, prop);
			return typeof value === "function" ? value.bind(current) : value;
		},
	});
	createCodemodeExtension()(proxy);

	pi.registerTool({
		name: "jobs",
		label: "Jobs",
		description:
			"List the deferred codemode scripts that are still running, or stop one with `cancel` (its id, e.g. `cm-1`). A cancelled script's running tool calls are aborted, killing their commands, and its partial output still arrives as a message.",
		parameters: Type.Object({ cancel: Type.Optional(Type.String({ description: "Id of the deferred script to stop." })) }),
		outputSchema: Type.Object({
			jobs: Type.Array(Type.Object({ id: Type.String(), label: Type.String(), seconds: Type.Number(), lastCall: Type.Optional(Type.String()) })),
			cancelled: Type.Optional(Type.String()),
		}),
		exposure: "codemode",
		async execute(_toolCallId, params) {
			let cancelled: string | undefined;
			if (params.cancel !== undefined) {
				const job = state.jobs.get(params.cancel.trim());
				if (!job) throw new Error(`No running deferred script "${params.cancel}"; running: ${[...state.jobs.keys()].join(", ") || "none"}.`);
				job.controller.abort(new Error("cancelled with tools.jobs({ cancel })"));
				cancelled = job.id;
			}
			const jobs = [...state.jobs.values()].map((job) => {
				const last = job.calls.at(-1);
				const seconds = Math.round((Date.now() - job.startedAt) / 1000);
				return { id: job.id, label: job.label, seconds, ...(last ? { lastCall: `${last.name} ${last.args} (${last.status})` } : {}) };
			});
			const structured = { jobs, ...(cancelled ? { cancelled } : {}) };
			const structuredContent = structured as unknown as AgentToolResult<undefined>["structuredContent"];
			return { content: [{ type: "text", text: JSON.stringify(structured) }], structuredContent, details: undefined };
		},
	});

	pi.registerMessageRenderer<{ id?: string; failed?: boolean; durationMs?: number }>(RESULT_MESSAGE, (message, options, theme) => {
		const text = typeof message.content === "string" ? message.content : textOf(message.content);
		return new Text(resultLines(message.details, text, options.expanded, theme, options.keyHint("app.tools.expand", "to expand")).join("\n"), 0, 0);
	});

	let inspectorOpen = false;
	const openInspector = async (ctx: ExtensionContext, initialId?: string) => {
		if (ctx.mode !== "tui") {
			const now = Date.now();
			const lines = [...state.jobs.values()].map((job) => `${job.id} · ${elapsed(job, now)} · ${job.label}`);
			if (ctx.hasUI) ctx.ui.notify(lines.join("\n") || "No deferred scripts are running.", "info");
			return;
		}
		if (inspectorOpen) return;
		inspectorOpen = true;
		try {
			const past = pastJobs(ctx);
			const cancel = (job: Job) => job.controller.abort(new Error("cancelled from the jobs inspector"));
			await ctx.ui.custom<void>(
				(tui, theme, _keybindings, done) => new JobsInspector({ tui, theme, state, pastJobs: past, initialId, cancel, done: () => done() }),
				{ overlay: true, overlayOptions: { width: "90%", maxHeight: "85%", anchor: "center" } },
			);
		} finally {
			inspectorOpen = false;
		}
	};

	pi.registerCommand("jobs", {
		description: "Inspect deferred codemode scripts (optionally jump to cm-N)",
		getArgumentCompletions: (prefix) => {
			const jobs = [...state.jobs.values(), ...(state.finished ?? [])];
			const items = jobs
				.filter((job) => job.id.startsWith(prefix.trim()))
				.map((job) => ({ value: job.id, label: job.id, description: `[${job.status ?? "running"}] ${job.label}` }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const ref = args.trim();
			return openInspector(ctx, /^\d+$/.test(ref) ? `cm-${ref}` : ref || undefined);
		},
	});
	pi.registerShortcut("alt+p", {
		description: "Inspect deferred codemode scripts",
		handler: async (ctx) => openInspector(ctx),
	});

	// The inspector shows what the call a script waits on has printed so far; a nested call's
	// partial result reaches no one else once the script's own call has returned.
	const jobOf = (toolCallId: string) => [...state.jobs.values()].find((job) => toolCallId.startsWith(`${job.callId}/`));
	pi.on("tool_execution_update", (event) => {
		const job = event.parentToolCallId ? jobOf(event.toolCallId) : undefined;
		if (!job || !Array.isArray(event.partialResult?.content)) return;
		job.live = { name: event.toolName, text: textOf(event.partialResult.content) };
		touched(state);
	});

	// A nested call's usage is added to its calling tool's result, which a deferred script has
	// already returned, so the script's own result carries it instead.
	pi.on("tool_execution_end", (event) => {
		if (!event.parentToolCallId || !event.result?.usage) return;
		for (const job of state.jobs.values()) {
			if (event.toolCallId.startsWith(`${job.callId}/`)) job.usage = addUsage(job.usage, event.result.usage);
		}
	});

	pi.on("session_start", (_event, ctx) => {
		pi.events.emit(GLOBALS_EVENT, { register: (name: string, code: string) => void globals.set(name, code) });
		widget.bind(ctx);
		attach(state, pi, ctx.sessionManager.getSessionId());
		// Ids restart with the process, so a resumed session would hand out cm-1 again next to
		// the earlier cm-1 the model and the inspector still see; continue after the highest.
		for (const job of pastJobs(ctx)) state.nextId = Math.max(state.nextId, Number(/^cm-(\d+)$/.exec(job.id)?.[1] ?? 0) + 1);
	});
	pi.on("session_shutdown", (event) => {
		detach(state, (event as { reason?: string }).reason);
		widget.dispose();
	});
}
