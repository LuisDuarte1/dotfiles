// Subagent tool: runs `pi --mode rpc` in its own context window and returns only its final text.
// RPC (not JSON mode) keeps a live channel to the child and its session file is kept for inspection.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AgentToolResult,
	defineTool,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	getMarkdownTheme,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { Container, Markdown, Spacer, Text, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { type TProperties, Type } from "typebox";
import { type AgentConfig, discoverAgents } from "./agents.ts";
import { loadConfig, resolveSubagentModel } from "./config.ts";
import { AGENT_DOC, AGENT_GLOBAL, CODEMODE_GLOBALS_EVENT, type CodemodeGlobals, createControlTool } from "./control.ts";
import { attach, canDefer, type Delivery, detach, RESULT_MESSAGE, type SubagentState, sharedState, track } from "./defer.ts";
import { forwardDialog } from "./dialogs.ts";
import { SubagentInspector } from "./inspector.ts";
import { COMPACT, Lines, runHeader, statusIcon, transcriptLines } from "./render.ts";
import {
	createRun,
	formatCost,
	formatDuration,
	formatTokens,
	type Handover,
	lastEntryId,
	lastText,
	oneLine,
	replaySession,
	resultText,
	type RunState,
	type RunStatus,
	sessionCwd,
	shortModel,
} from "./run.ts";
import { runChild } from "./runner.ts";
import { findThread, NAME_PATTERN, RUN_ENTRY, runRecords, type ThreadDetails, threadFooter, type ThreadRef, type TransportRef } from "./threads.ts";
import { collectTransports, type SubagentTransport } from "./transport.ts";
import { SubagentWidget } from "./widget.ts";

const SESSIONS_ROOT = path.join(getAgentDir(), "subagent-sessions");
const CONFIG_FILE = path.join(getAgentDir(), "subagent.json");
const SESSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const PROGRESS_INTERVAL_MS = 250;
const LIVE_TRANSCRIPT_LINES = 30;
// Each local subagent is a whole pi process plus its MCP servers: an unbounded fan-out of 146
// exhausted RAM and swap and froze the machine. Remote ones cost nothing here, so only local queue.
const MAX_LOCAL_RUNS = Number(process.env.PI_SUBAGENT_MAX_RUNS) || 30;

interface SubagentDetails {
	runId?: number;
	agent?: string;
	agentSource?: "user" | "project";
	task: string;
	context?: string;
	status: RunStatus;
	model?: string;
	turns?: number;
	tokens?: number;
	cost?: number;
	durationMs?: number;
	stderr: string;
	sessionFile?: string;
	steers?: string[];
	thread?: ThreadDetails;
	transport?: TransportRef;
	deferred?: boolean;
	callId?: string;
	handover?: Handover[];
}

function detailsFor(
	run: RunState,
	agentSource: AgentConfig["source"] | undefined,
	thread?: ThreadDetails,
	transport?: TransportRef,
): SubagentDetails {
	return {
		thread,
		transport,
		runId: run.id,
		agent: run.agent,
		agentSource,
		task: run.task,
		context: run.context,
		status: run.status,
		model: run.model,
		turns: run.turns,
		tokens: run.usage.totalTokens,
		cost: run.usage.cost.total,
		durationMs: (run.endedAt ?? Date.now()) - run.startedAt,
		stderr: run.stderr,
		sessionFile: run.sessionFile,
		steers: run.steers.length > 0 ? run.steers : undefined,
		handover: run.handover,
	};
}

// Resolve how to re-invoke pi from inside an extension.
// Mirrors the upstream subagent example so it works under both `node dist/cli.js` and the compiled bun binary.
function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	if (currentScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}
	const execName = path.basename(process.execPath).toLowerCase();
	if (/^(node|bun)(\.exe)?$/.test(execName)) {
		return { command: "pi", args };
	}
	return { command: process.execPath, args };
}

async function writeTempPrompt(name: string, body: string): Promise<{ dir: string; filePath: string }> {
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = name.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(dir, `prompt-${safeName}.md`);
	await fs.promises.writeFile(filePath, body, { encoding: "utf-8", mode: 0o600 });
	return { dir, filePath };
}

async function pruneOldSessions(): Promise<void> {
	const cutoff = Date.now() - SESSION_RETENTION_MS;
	const entries = await fs.promises.readdir(SESSIONS_ROOT, { withFileTypes: true }).catch(() => []);
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const dir = path.join(SESSIONS_ROOT, entry.name);
		const stat = await fs.promises.stat(dir).catch(() => undefined);
		if (stat && stat.mtimeMs < cutoff) await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

function statsLine(details: SubagentDetails, theme: Theme): string {
	const parts = [
		shortModel(details.model),
		details.durationMs === undefined ? undefined : formatDuration(details.durationMs),
		details.turns === undefined ? undefined : `${details.turns} turn${details.turns === 1 ? "" : "s"}`,
		details.tokens === undefined ? undefined : `${formatTokens(details.tokens)} tok`,
		details.cost ? formatCost(details.cost) : undefined,
	].filter(Boolean);
	return parts.length > 0 ? theme.fg("muted", ` · ${parts.join(" · ")}`) : "";
}

// A deferred result arrives as a message, not a tool result, so its cost would not reach the
// session totals unless it is recorded on its own.
function usageRecord(run: RunState): Delivery["usage"] {
	if (!run.usage.totalTokens && !run.usage.cost.total) return undefined;
	const separator = run.model?.indexOf("/") ?? -1;
	const provider = run.model && separator > 0 ? run.model.slice(0, separator) : "unknown";
	const model = run.model && separator > 0 ? run.model.slice(separator + 1) : (run.model ?? "unknown");
	return { kind: "subagent", provider, model, usage: run.usage, note: `#${run.id}${run.name ? ` @${run.name}` : ""}` };
}

function renderLive(run: RunState, expanded: boolean, theme: Theme) {
	return new Lines((width) => {
		const lines = [truncateToWidth(runHeader(run, theme), width)];
		if (run.activity) lines.push(truncateToWidth(theme.fg("dim", `  ${oneLine(run.activity, 300)}`), width));
		if (!expanded) return lines;
		lines.push(...wrapTextWithAnsi(theme.fg("muted", "Task: ") + theme.fg("dim", run.task), width), "");
		lines.push(...transcriptLines(run.transcript, width, theme, COMPACT).slice(-LIVE_TRANSCRIPT_LINES));
		return lines;
	});
}

interface SubagentParams {
	task: string;
	name?: string;
	agent?: string;
	model?: string;
	context?: string;
	cwd?: string;
	defer?: boolean;
	fork?: string;
	tools?: string[];
	local?: boolean;
	[transport: string]: unknown;
}

function subagentParameters(transports: SubagentTransport[]) {
	const properties: TProperties = {
		task: Type.String({ description: "What the subagent should do." }),
		name: Type.Optional(
			Type.String({
				description:
					'Optional stable name for this subagent (e.g. "auth-explorer"). Calling again with the same name continues its session with full history: send only the follow-up, and omit agent/model to keep them.',
			}),
		),
		agent: Type.Optional(
			Type.String({
				description:
					"Optional agent name (filename without .md) loaded from ~/.pi/agent/agents or .pi/agents. The agent's frontmatter supplies model + tools and its body becomes the system prompt.",
			}),
		),
		model: Type.Optional(
			Type.String({
				description: "Optional provider/model-id override for this call; otherwise uses the agent's model or the default. Fable parents still cannot delegate to Fable models.",
				minLength: 1,
			}),
		),
		tools: Type.Optional(
			Type.Array(Type.String(), {
				description: "Optional list of the only tools it gets, instead of those of its agent file. A named subagent keeps it for follow-ups.",
				minItems: 1,
			}),
		),
		context: Type.Optional(
			Type.String({
				description:
					"Optional context (file paths, prior findings, constraints) to forward so the subagent can act without re-discovering them.",
			}),
		),
		cwd: Type.Optional(
			Type.String({
				description: "Optional working directory for the subagent (absolute, or relative to this session's directory); defaults to this session's directory.",
				minLength: 1,
			}),
		),
		defer: Type.Optional(
			Type.Boolean({
				description:
					"Run in the background: the call returns at once, and the result arrives later as a message that starts a new turn if yours has ended. Use it when you have other work meanwhile.",
			}),
		),
		fork: Type.Optional(
			Type.String({
				description:
					"Name of an earlier subagent to start from: the new one gets a copy of everything it saw, and reuses its prompt cache, while the original stays as it is. Use it when several tasks need the same code read first; omit agent/model to keep them.",
			}),
		),
	};
	if (transports.length > 0) {
		properties.local = Type.Optional(
			Type.Boolean({
				description: "Run locally, switching a named subagent back from a transport while keeping its history.",
			}),
		);
	}
	for (const transport of transports) properties[transport.param] = Type.Optional(transport.schema);
	return Type.Object(properties);
}

function createSubagentTool(pi: ExtensionAPI, state: SubagentState, widget: SubagentWidget, transports: SubagentTransport[]) {
	const { registry, slots } = state;
	return defineTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate a focused subtask to an isolated `pi` subprocess and receive only its final text answer.",
			"Useful to keep your own context window small when exploring code, summarizing files, or running self-contained analyses.",
			"Pass `agent` to use a configured agent definition from ~/.pi/agent/agents/<name>.md or .pi/agents/<name>.md",
			"(YAML frontmatter with `description`, optional `model`, optional `tools`; body is the system prompt). When `agent` is omitted, runs as a generic subagent with the default model and tools.",
			"Pass `model` as provider/model-id to override the agent's model for this call without changing its prompt or tools.",
			"When neither a model override nor an agent model is configured, the subagent uses the configured default model.",
			"The subagent cannot see this session's history, so pass any relevant facts, paths, or prior findings via `context`.",
			"Pass `name` to keep a subagent for follow-ups: a later call with the same name resumes it with everything it already saw and found.",
			"Names belong to this session; a named subagent runs one task at a time.",
			"Pass `defer: true` to keep working while it runs: its result arrives as a message, and if you have nothing else to do, end your turn instead of waiting.",
			`At most ${MAX_LOCAL_RUNS} local subagents run at once; further calls wait for a free slot.`,
			AGENT_DOC,
		].join(" "),
		promptSnippet: "Spawn an isolated subagent for a focused subtask; returns only its final text.",
		parameters: subagentParameters(transports),

		async execute(toolCallId, rawParams, signal, onUpdate, ctx): Promise<AgentToolResult<SubagentDetails>> {
			const params = rawParams as SubagentParams;
			const rawCwd = params.cwd?.trim();
			if (params.cwd !== undefined && !rawCwd) throw new Error("Working directory cannot be empty.");
			const cwd = rawCwd ? path.resolve(ctx.cwd, rawCwd) : ctx.cwd;
			if (rawCwd) {
				let isDir = false;
				try {
					isDir = fs.statSync(cwd).isDirectory();
				} catch {}
				if (!isDir) throw new Error(`Working directory "${cwd}" does not exist.`);
			}
			const chosen = transports.filter((t) => params[t.param] !== undefined);
			if (chosen.length > 1) throw new Error(`Pass at most one transport, not ${chosen.map((t) => `\`${t.param}\``).join(" and ")}.`);
			const explicit = chosen[0];
			const wantsLocal = params.local === true;
			if (wantsLocal && explicit) throw new Error(`\`local\` cannot be combined with \`${explicit.param}\`.`);
			const name = params.name?.trim();
			const prior = name === undefined ? undefined : findThread(ctx.sessionManager.getBranch(), name);
			let transport: SubagentTransport | undefined = explicit;
			let switching = false;
			const source = params.fork === undefined ? undefined : forkSource(ctx, registry, params.fork, { name, prior, agent: params.agent });
			if (name !== undefined) {
				if (!NAME_PATTERN.test(name)) throw new Error(`Invalid subagent name "${name}": use 1-64 letters, digits, ".", "_" or "-".`);
				if (prior) {
					const was = prior.transport;
					const continued = was ? transports.find((t) => t.param === was.param) : undefined;
					if (wantsLocal) {
						transport = undefined;
					} else if (explicit) {
						transport = explicit;
					} else {
						if (was && !continued) {
							throw new Error(`Subagent "${name}" ran with \`${was.param}\`, which this session does not offer; pass \`local: true\` to continue it locally, or use another name.`);
						}
						transport = continued;
					}
					switching = (transport?.param ?? undefined) !== (was?.param ?? undefined);
				}
				if (transport && !transport.resolve) throw new Error(`\`name\` cannot be combined with \`${transport.param}\` yet.`);
				if (registry.liveNamed(name)) {
					throw new Error(`Subagent "${name}" is still running; wait for its result before sending it more, or use another name.`);
				}
				if (prior && params.agent !== undefined && params.agent !== prior.agent) {
					const was = prior.agent ? `agent "${prior.agent}"` : "a generic subagent";
					throw new Error(`Subagent "${name}" runs as ${was}; omit \`agent\` to continue it, or use another name.`);
				}
			}
			if (source && transport && !transport.supportsFromFile) {
				throw new Error(`\`${transport.param}\` cannot start from a session file, so \`fork\` cannot target it.`);
			}

			const agentName = params.agent ?? prior?.agent ?? source?.agent;
			let agent: AgentConfig | undefined;
			if (agentName) {
				const agents = discoverAgents(ctx.cwd);
				agent = agents.find((a) => a.name === agentName);
				if (!agent) {
					const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
					throw new Error(`Unknown agent "${agentName}". Available: ${available}.`);
				}
			}

			const modelOverride = params.model?.trim();
			if (modelOverride !== undefined) {
				const separator = modelOverride.indexOf("/");
				const provider = modelOverride.slice(0, separator);
				const modelId = modelOverride.slice(separator + 1);
				if (separator <= 0 || !ctx.modelRegistry.find(provider, modelId)) {
					throw new Error(`Unknown model override "${modelOverride}". Use an exact provider/model-id.`);
				}
			}

			const subagentModel = resolveSubagentModel({
				override: modelOverride ?? prior?.model ?? source?.model,
				agent,
				parentModelId: ctx.model?.id,
				config: loadConfig(CONFIG_FILE),
			});

			// The child is started with exactly these, so a tool that is missing here cannot be called at all.
			// Follow-ups and forks keep them, because changed tools would also lose the prompt cache.
			const ownTools = params.tools ?? prior?.tools ?? source?.tools;
			const tools = ownTools ?? agent?.tools;

			const priorFile = usableSessionFile(prior?.sessionFile);
			if (prior && !priorFile) {
				const why = prior.sessionFile ? "its session file is gone" : "it has no local session file";
				throw new Error(`Subagent "${name}" cannot continue because ${why}; use another name to start a new one.`);
			}
			if (switching && transport && !transport.supportsFromFile) {
				throw new Error(`\`${transport.param}\` cannot start from a session file, so subagent "${name}" cannot switch to it.`);
			}
			const sameTransport = Boolean(transport && prior?.transport && prior.transport.param === transport.param);
			const priorRun = sameTransport ? { value: prior!.transport!.value, continues: true } : undefined;
			const seedFile = transport ? (source?.sessionFile ?? (switching ? priorFile : undefined)) : undefined;
			const transportValue = transport?.resolve
				? transport.resolve(params[transport.param], { cwd, prior: priorRun })
				: transport && params[transport.param];
			const transportRef = transport ? { param: transport.param, value: transportValue } : undefined;

			// Nothing above may await: the liveNamed check and this create must be atomic, or two
			// parallel calls with one name would both resume the same session file.
			widget.bind(ctx);
			// Pi numbers nested calls "<parent>/<n>" and starts again once the parent's turn has ended, so a
			// background script reuses ids, and each run would replace the record of the one before.
			const nested = toolCallId.includes("/");
			const callId = nested ? `${toolCallId}@${Date.now().toString(36)}` : toolCallId;
			const run = registry.create({
				task: params.task,
				name,
				callId,
				agent: transport ? transport.label(transportValue, agentName) : agentName,
				model: subagentModel,
				context: params.context,
			});

			run.where = transport?.param ?? "local";

			const sessionId = ctx.sessionManager.getSessionId();
			const sessionDir = path.resolve(SESSIONS_ROOT, sessionId);
			const thread: ThreadDetails | undefined =
				name === undefined ? undefined : { name, agent: agent?.name, prompt: prior ? prior.prompts + 1 : 1, ...(ownTools ? { tools: ownTools } : {}) };
			const details = () => detailsFor(run, agent?.source, thread, transportRef);
			const deferred = params.defer === true && canDefer(ctx.mode);
			const { hasUI } = ctx; // a deferred run can outlive this ctx through a /reload
			// A deferred run outlives this call and its turn, so Esc no longer reaches it; it is
			// stopped from /subagents, and ends with the session instead.
			const controller = deferred ? new AbortController() : undefined;
			// `own` lets a script stop a run that still waits for a slot and has no child to tell yet.
			// Such a run ends as "stopped", with a result, where an aborted call throws.
			const own = new AbortController();
			const outer = controller?.signal ?? signal;
			const runSignal = outer ? AbortSignal.any([outer, own.signal]) : own.signal;
			const report = deferred ? undefined : onUpdate;

			let lastProgress = 0;
			const progress = (force = false) => {
				const now = Date.now();
				if (!report || run.status !== "running" || (!force && now - lastProgress < PROGRESS_INTERVAL_MS)) return;
				lastProgress = now;
				report({ content: [{ type: "text", text: lastText(run.lastAssistant) || "(running...)" }], details: details() });
			};

			const work = async (): Promise<AgentToolResult<SubagentDetails>> => {
				const ticker = report ? setInterval(() => progress(true), 1000) : undefined;
				ticker?.unref?.();
				progress(true);

				const args = ["--mode", "rpc", "--session-dir", sessionDir];
				if (subagentModel) args.push("--model", subagentModel);
				if (agent?.thinking) args.push("--thinking", agent.thinking);
				if (tools && tools.length > 0) args.push("--tools", tools.join(","));

				let tmp: { dir: string; filePath: string } | undefined;
				let release: (() => void) | undefined;
				try {
					const startFile = priorFile ?? source?.sessionFile;
					const startText = startFile ? await fs.promises.readFile(startFile, "utf-8").catch(() => "") : "";
					if (thread && startFile) thread.after = lastEntryId(startText);
					const sameLocal = !transport && !prior?.transport;
					const priorCwd = priorFile && rawCwd && sameLocal ? sessionCwd(startText) : undefined;
					const sameCwd = !rawCwd || (priorCwd !== undefined && path.resolve(priorCwd) === cwd);
					const continuedCwd =
						!rawCwd && priorFile && sameLocal && path.dirname(priorFile) === sessionDir && sameCwd ? sessionCwd(startText) : undefined;
					const childCwd = continuedCwd ? path.resolve(continuedCwd) : cwd;
					if (!transport) {
						if (source) {
							args.push("--fork", source.sessionFile);
						} else if (!priorFile) {
							args.push("--name", `subagent: ${name ? `${name}: ` : ""}${oneLine(params.task, 60)}`);
						} else if (sameLocal && path.dirname(priorFile) === sessionDir && sameCwd) {
							args.push("--session", priorFile);
							const now = new Date();
							await fs.promises.utimes(sessionDir, now, now).catch(() => {}); // appending does not bump the dir mtime pruning reads
						} else {
							args.push("--fork", priorFile); // inherited from a forked parent, moved to another cwd, or switched from a transport
						}
					} else if (sameTransport && priorFile) {
						// Real transports continue via `prior`; this keeps in-process test transports working.
						// Cross-place seeds omit `--fork` here so they reach a transport only via `spec.fromFile`.
						args.push("--fork", priorFile);
					}
					if (agent?.systemPrompt.trim()) {
						tmp = await writeTempPrompt(agent.name, agent.systemPrompt);
						args.push("--append-system-prompt", tmp.filePath);
					}
					const prompt = params.context
						? `Context from parent agent:\n${params.context}\n\nTask:\n${params.task}`
						: params.task;
					if (!transport) {
						if (slots.full) {
							run.activity = `queued behind ${MAX_LOCAL_RUNS} running subagents`;
							registry.attach(run.id, {
								steer: async () => "it still waits for a free slot; its task can only be changed once it runs",
								followUp: async () => "it still waits for a free slot",
								stop: async (by = "user") => {
									run.stoppedBy = by;
									own.abort();
									return undefined;
								},
							});
							registry.changed();
						}
						release = await slots.acquire(runSignal).catch((error) => {
							run.status = own.signal.aborted ? "stopped" : "aborted";
							if (own.signal.aborted) return undefined;
							throw error;
						});
						if (own.signal.aborted) return { content: [{ type: "text", text: resultText(run) }], details: details(), usage: run.usage };
						registry.detach(run.id);
						run.activity = "starting";
					}
					const invocation = getPiInvocation(args);
					const spec = {
						model: subagentModel,
						thinking: agent?.thinking,
						tools,
						systemPrompt: agent?.systemPrompt,
						...(seedFile ? { fromFile: seedFile } : {}),
					};
					await runChild({
						run,
						createChild: transport ? (o) => transport.createChild(o, transportValue, spec) : undefined,
						durable: transport?.durable === true,
						command: invocation.command,
						args: invocation.args,
						cwd: childCwd,
						prompt,
						signal: runSignal,
						onChange: () => {
							registry.changed();
							progress();
						},
						onControls: (controls) => (controls ? registry.attach(run.id, controls) : registry.detach(run.id)),
						forwardDialog: hasUI ? (request) => forwardDialog(state.ctx ?? ctx, run, request, runSignal) : undefined,
					});
				} finally {
					release?.();
					if (ticker) clearInterval(ticker);
					if (run.status === "running") run.status = "error"; // a throw must not leave the name busy
					registry.finish(run);
					// Only nested calls lack a tool result in the transcript, so only they need the entry that keeps
					// their thread. What was handed over is left out: it can be long, and the caller has it already.
					if (nested) (state.pi ?? pi).appendEntry(RUN_ENTRY, { callId, details: { ...details(), handover: undefined } });
					if (tmp) await fs.promises.rm(tmp.dir, { recursive: true, force: true }).catch(() => {});
				}

				const footers = [
					thread ? threadFooter(thread) : undefined,
					transport?.describe ? `[${transport.param} · ${transport.describe(transportValue)}]` : undefined,
				].filter((line) => line !== undefined);
				const footer = footers.length > 0 ? `\n\n${footers.join("\n")}` : "";
				return { content: [{ type: "text", text: resultText(run) + footer }], details: details(), usage: run.usage };
			};

			if (!controller) {
				const result = await work();
				if (params.defer !== true) return result;
				const text = result.content[0]?.type === "text" ? result.content[0].text : "";
				const note = "\n\n[ran inline: subagent children and print mode cannot receive deferred results]";
				return { ...result, content: [{ type: "text", text: text + note }] };
			}

			const ref = runRefLabel(run);
			const delivery = work().then(
				(result): Delivery => ({
					sessionId,
					content: `Deferred subagent ${ref} finished (${run.status}):\n\n${result.content[0]?.type === "text" ? result.content[0].text : ""}`,
					details: { ...result.details, deferred: true, callId },
					usage: usageRecord(run),
				}),
				(error): Delivery => ({
					sessionId,
					content: `Deferred subagent ${ref} failed: ${error instanceof Error ? error.message : String(error)}`,
					details: { ...details(), deferred: true, callId },
					usage: usageRecord(run),
				}),
			);
			track(state, sessionId, controller, delivery);
			return {
				content: [
					{
						type: "text",
						text: `Deferred as subagent ${ref}: its result arrives as a message when it ends, and starts a new turn if yours has ended. Continue with other work, or end your turn if there is none.`,
					},
				],
				details: { ...details(), deferred: true, callId },
			};
		},

		renderCall(args, theme) {
			const task = (args.task ?? "...").toString();
			const preview = task.length > 80 ? `${task.slice(0, 80)}...` : task;
			const agentTag = args.agent ? theme.fg("accent", `${args.agent} `) : "";
			const nameTag = args.name ? theme.fg("accent", `@${args.name} `) : "";
			return new Text(
				theme.fg("toolTitle", theme.bold("subagent ")) + nameTag + agentTag + theme.fg("dim", preview),
				0,
				0,
			);
		},

		renderResult(result, { expanded, isPartial }, theme) {
			const detail = result.details as SubagentDetails | undefined;
			const run = detail?.runId !== undefined ? registry.get(detail.runId) : undefined;
			// Run ids restart with the process, so after a restart run #1 may be another call's run;
			// a deferred call only owns the run that carries its call id.
			const live = run && (isPartial || (detail?.deferred && run.callId === detail.callId)) ? run : undefined;
			if (live?.status === "running") return renderLive(live, expanded, theme);
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			if (!detail?.deferred) return renderStatic(detail, text, detail?.status ?? (isPartial ? "running" : "done"), expanded, theme);
			const label = live ? `deferred · ${live.status}` : "deferred";
			return renderStatic(detail, text, live?.status ?? "running", expanded, theme, label);
		},
	});
}

function renderStatic(detail: SubagentDetails | undefined, text: string, status: RunStatus, expanded: boolean, theme: Theme, label: string = status) {
	const nameLabel = detail?.thread ? ` ${theme.fg("accent", `@${detail.thread.name}`)}` : "";
	const agentLabel = detail?.agent
		? `${nameLabel} ${theme.fg("accent", detail.agent)}${theme.fg("muted", detail.agentSource ? ` (${detail.agentSource})` : "")}`
		: nameLabel;
	const header = `${statusIcon(status, theme)} ${theme.fg("toolTitle", theme.bold("subagent"))}${agentLabel} ${theme.fg("muted", `[${label}]`)}${detail ? statsLine(detail, theme) : ""}`;

	if (!expanded) {
		const preview = text.split("\n").slice(0, 3).join("\n");
		const body = preview.trim() || (status === "running" ? "(running...)" : "(no output)");
		return new Text(`${header}\n${theme.fg("toolOutput", body)}`, 0, 0);
	}

	const container = new Container();
	container.addChild(new Text(header, 0, 0));
	if (detail?.task) {
		container.addChild(new Spacer(1));
		container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", detail.task), 0, 0));
	}
	if (detail?.context) {
		container.addChild(new Spacer(1));
		container.addChild(new Text(theme.fg("muted", "Context:"), 0, 0));
		container.addChild(new Text(theme.fg("dim", detail.context), 0, 0));
	}
	if (text.trim()) {
		container.addChild(new Spacer(1));
		container.addChild(new Markdown(text.trim(), 0, 0, getMarkdownTheme()));
	}
	if (detail?.sessionFile) {
		container.addChild(new Spacer(1));
		container.addChild(new Text(theme.fg("muted", "Session: ") + theme.fg("dim", `pi --session ${detail.sessionFile}`), 0, 0));
	}
	return container;
}

// Runs from before a restart only survive as run records on this branch;
// their transcripts are replayed from the child session file when opened.
function pastRuns(ctx: ExtensionContext): RunState[] {
	const runs: RunState[] = [];
	for (const { callId, details, timestamp } of runRecords<SubagentDetails>(ctx.sessionManager.getBranch())) {
		if (!details.sessionFile) continue;
		const run = createRun({
			id: 0,
			task: details.task,
			name: details.thread?.name,
			callId,
			agent: details.agent,
			model: details.model,
			context: details.context,
		});
		const endedAt = Date.parse(timestamp);
		Object.assign(run, {
			replayAfter: details.thread?.after,
			status: details.status,
			turns: details.turns ?? 0,
			sessionFile: details.sessionFile,
			endedAt,
			startedAt: endedAt - (details.durationMs ?? 0),
			activity: "",
			stderr: details.stderr,
		});
		run.usage.totalTokens = details.tokens ?? 0;
		run.usage.cost.total = details.cost ?? 0;
		runs.push(run);
	}
	return runs.reverse();
}

function loadPast(run: RunState): void {
	if (run.transcript.length > 0 || !run.sessionFile) return;
	try {
		const replayed = replaySession(createRun({ id: 0, task: run.task }), fs.readFileSync(run.sessionFile, "utf-8"), run.replayAfter);
		run.transcript = replayed.transcript;
		run.steers = replayed.steers;
	} catch (error) {
		run.stderr = `cannot read ${run.sessionFile}: ${(error as Error).message}`;
	}
}

type RunRef = { id: number } | { name: string };

function parseRef(text: string, requireSigil = false): { ref?: RunRef; rest: string } {
	const trimmed = text.trim();
	const match = (requireSigil ? /^(?:#(\d+)|@([\w.-]+))(?=\s|$)/ : /^(?:#?(\d+)|@([\w.-]+))(?=\s|$)/).exec(trimmed);
	if (!match) return { rest: trimmed };
	const ref = match[1] !== undefined ? { id: Number(match[1]) } : { name: match[2] };
	return { ref, rest: trimmed.slice(match[0].length).trim() };
}

function usableSessionFile(file: string | undefined): string | undefined {
	if (!file) return undefined;
	const resolved = path.resolve(file);
	try {
		const stat = fs.statSync(resolved);
		return stat.isFile() && stat.size > 0 ? resolved : undefined;
	} catch {
		return undefined;
	}
}

// A fork copies a finished session file, so its source must not be writing to it;
// keeping agent and model is what lets the copy reuse the source's prompt cache.
function forkSource(
	ctx: ExtensionContext,
	registry: SubagentState["registry"],
	name: string,
	call: { name?: string; prior?: ThreadRef; agent?: string },
): ThreadRef & { sessionFile: string } {
	const target = name.trim();
	const source = findThread(ctx.sessionManager.getBranch(), target);
	if (call.prior) throw new Error(`Subagent "${call.name}" already exists; omit \`fork\` to continue it, or use another name.`);
	if (registry.liveNamed(target)) throw new Error(`Subagent "${name}" is still running; fork it once it has finished.`);
	if (!source) throw new Error(`No finished subagent "${name}" to fork from.`);
	const sessionFile = usableSessionFile(source.sessionFile);
	if (!sessionFile) throw new Error(`Subagent "${name}" has no local session file to fork from.`);
	if (call.agent !== undefined && call.agent !== source.agent) {
		throw new Error(`Subagent "${name}" runs as ${source.agent ? `agent "${source.agent}"` : "a generic subagent"}; omit \`agent\` to fork it.`);
	}
	return { ...source, sessionFile };
}

const refLabel = (ref: RunRef) => ("id" in ref ? `#${ref.id}` : `@${ref.name}`);
const runRefLabel = (run: RunState) => `#${run.id}${run.name ? ` @${run.name}` : ""}`;

export default function (pi: ExtensionAPI) {
	const state = sharedState(MAX_LOCAL_RUNS);
	const { registry } = state;
	const widget = new SubagentWidget(registry);
	pi.registerTool(createSubagentTool(pi, state, widget, []));
	pi.registerTool(createControlTool({ registry, past: pastRuns, load: loadPast }));
	pi.events.on(CODEMODE_GLOBALS_EVENT, (data) => (data as CodemodeGlobals).register("agent", AGENT_GLOBAL));
	pi.registerMessageRenderer<SubagentDetails>(RESULT_MESSAGE, (message, { expanded }, theme) => {
		const text = typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
		const body = text.replace(/^Deferred subagent [^\n]*\n\n/, "");
		return renderStatic(message.details, body, message.details?.status ?? "done", expanded, theme);
	});
	let transportsCollected = false;

	let inspectorOpen = false;
	const openInspector = async (ctx: ExtensionContext, initialRunId?: number) => {
		if (ctx.mode !== "tui") {
			if (ctx.hasUI) ctx.ui.notify("The subagent inspector needs the terminal UI.", "warning");
			return;
		}
		if (inspectorOpen) return;
		inspectorOpen = true;
		try {
			const past = pastRuns(ctx);
			await ctx.ui.custom<void>(
				(tui, theme, _keybindings, done) =>
					new SubagentInspector({ tui, theme, registry, pastRuns: past, loadPast, initialRunId, done: () => done() }),
				{ overlay: true, overlayOptions: { width: "90%", maxHeight: "85%", anchor: "center" } },
			);
		} finally {
			inspectorOpen = false;
		}
	};

	const findRun = (ref: RunRef) =>
		"id" in ref ? registry.get(ref.id) : (registry.liveNamed(ref.name) ?? registry.all().find((run) => run.name === ref.name));

	const runCompletions = (prefix: string, runs = registry.all()): AutocompleteItem[] | null => {
		const describe = (run: RunState) => `[${run.status}] ${oneLine(run.task, 60)}`;
		const byId = runs.map((run) => ({ value: `#${run.id}`, label: runRefLabel(run), description: describe(run) }));
		const latestByName = new Map<string, RunState>();
		for (const run of runs) if (run.name && !latestByName.has(run.name)) latestByName.set(run.name, run);
		const byName = [...latestByName].map(([name, run]) => ({ value: `@${name}`, label: `@${name}`, description: describe(run) }));
		const items = [...byName, ...byId].filter((item) => item.value.startsWith(prefix.trim()));
		return items.length > 0 ? items : null;
	};

	pi.registerCommand("subagents", {
		description: "Inspect running and finished subagents (optionally jump to #id or @name)",
		getArgumentCompletions: runCompletions,
		handler: async (args, ctx) => {
			const { ref } = parseRef(args);
			return openInspector(ctx, ref ? findRun(ref)?.id : undefined);
		},
	});
	pi.registerCommand("steer", {
		description: "Steer a running subagent: /steer [#id|@name] <message>",
		getArgumentCompletions: (prefix) => (/^(#?\d*|@[\w.-]*)$/.test(prefix.trim()) ? runCompletions(prefix, registry.live()) : null),
		handler: async (args, ctx) => {
			const notify = (message: string, level: "info" | "warning" = "warning") => ctx.ui.notify(message, level);
			const { ref, rest: message } = parseRef(args, true);
			const live = registry.live();
			const target = ref ? findRun(ref) : live.length === 1 ? live[0] : undefined;
			if (!message) return notify("Usage: /steer [#id|@name] <message>");
			if (!target) {
				if (ref) return notify(`No subagent ${refLabel(ref)}.`);
				if (live.length === 0) return notify("No subagent is running.");
				return notify(`Several subagents are running (${live.map(runRefLabel).join(", ")}); use /steer #<id> <message>.`);
			}
			const controls = registry.controlsFor(target.id);
			if (target.status !== "running" || !controls) return notify(`Subagent #${target.id} already finished.`);
			const error = await controls.steer(message);
			if (error) return notify(`Steer failed: ${error}`);
			notify(`Queued for #${target.id}; it is delivered after the subagent's current step.`, "info");
		},
	});
	pi.registerShortcut("alt+s", {
		description: "Inspect subagents",
		handler: async (ctx) => openInspector(ctx),
	});

	// Every extension's factory has run by session start, whatever the load order, so this is the
	// first point where transports can answer; re-registering replaces the tool's schema.
	pi.on("session_start", (_event, ctx) => {
		attach(state, pi, ctx);
		if (!transportsCollected) {
			transportsCollected = true;
			const transports = collectTransports(pi.events);
			if (transports.length > 0) pi.registerTool(createSubagentTool(pi, state, widget, transports));
		}
		registry.clearFinished();
		widget.bind(ctx);
		void pruneOldSessions();
	});
	pi.on("session_shutdown", (event) => {
		detach(state, (event as { reason?: string }).reason);
		widget.dispose();
	});
}
