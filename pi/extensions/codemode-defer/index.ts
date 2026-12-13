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
} from "./jobs.ts";
import { scriptLabel, takeDeferOption } from "./options.ts";
import { elapsed, resultLines } from "./render.ts";
import { JobsWidget } from "./widget.ts";

const MAX_JOBS = 6;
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
			durationMs: Date.now() - job.startedAt,
			calls: result.details?.calls ?? job.calls,
			fullOutputPath: result.details?.fullOutputPath,
		},
		usage: addUsage(result.usage, job.usage),
	};
}

function errorDelivery(job: Job, error: unknown): Delivery {
	const message = error instanceof Error ? error.message : String(error);
	return {
		sessionId: job.sessionId,
		content: [{ type: "text", text: `Deferred script ${job.id} failed: ${message}` }],
		details: { id: job.id, callId: job.callId, label: job.label, failed: true, durationMs: Date.now() - job.startedAt, calls: job.calls },
		usage: job.usage,
	};
}

function withDefer(definition: CodemodeDefinition, state: DeferState): CodemodeDefinition {
	return {
		...definition,
		description: `${definition.description}\n${DEFER_DOC}`,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const { code, defer } = takeDeferOption(params.code);
			const input = { ...params, code };
			if (!defer) return definition.execute(toolCallId, input, signal, onUpdate, ctx);
			if (!canDefer(ctx.mode)) {
				const result = await definition.execute(toolCallId, input, signal, onUpdate, ctx);
				const note = "\n[ran inline: subagent children and print mode cannot receive deferred results]";
				return { ...result, content: [...result.content, { type: "text", text: note }] };
			}
			if (state.jobs.size >= MAX_JOBS) {
				throw new Error(`At most ${MAX_JOBS} deferred scripts run at once; wait for one's result or cancel one with tools.jobs({ cancel: id }).`);
			}
			const job = createJob(state, { callId: toolCallId, sessionId: ctx.sessionManager.getSessionId(), label: scriptLabel(code) });
			// The script outlives this call, its turn and a /reload, so it runs on the job's own signal:
			// Esc no longer reaches it, and tools.jobs({ cancel }) or the end of the session stop it.
			const update = (partial: CodemodeResult) => {
				job.calls = partial.details?.calls ?? job.calls;
				changed(state);
			};
			const work = Promise.resolve()
				.then(() => definition.execute(toolCallId, input, job.controller.signal, update, ctx))
				.then(
					(result) => resultDelivery(job, result),
					(error) => errorDelivery(job, error),
				);
			void work.then((delivery) => finish(state, job, delivery));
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
	// Upstream's options call pi when a running script needs it (store writes, tool lookups); after
	// a reload that must be the live instance, while registration stays on this one.
	const live = () => state.pi ?? pi;
	const proxy = new Proxy(pi, {
		get(target, prop) {
			if (prop === "registerTool") {
				return (definition: CodemodeDefinition) => target.registerTool(withDefer(definition, state) as unknown as ToolDefinition);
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

	pi.registerCommand("jobs", {
		description: "List deferred codemode scripts, or stop one: /jobs cancel <id>",
		getArgumentCompletions: (prefix) => {
			const items = [...state.jobs.values()]
				.map((job) => ({ value: `cancel ${job.id}`, label: `cancel ${job.id}`, description: job.label }))
				.filter((item) => item.value.startsWith(prefix.trim()));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx: ExtensionContext) => {
			const id = /^cancel\s+(\S+)$/.exec(args.trim())?.[1];
			if (id) {
				const job = state.jobs.get(id);
				if (!job) return ctx.ui.notify(`No running deferred script ${id}.`, "warning");
				job.controller.abort(new Error("cancelled with /jobs"));
				return ctx.ui.notify(`Cancelling ${id}; its partial output arrives as a message.`, "info");
			}
			const now = Date.now();
			const lines = [...state.jobs.values()].map((job) => `${job.id} · ${elapsed(job, now)} · ${job.label}`);
			ctx.ui.notify(lines.join("\n") || "No deferred scripts are running.", "info");
		},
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
		widget.bind(ctx);
		attach(state, pi, ctx.sessionManager.getSessionId());
	});
	pi.on("session_shutdown", (event) => {
		detach(state, (event as { reason?: string }).reason);
		widget.dispose();
	});
}
