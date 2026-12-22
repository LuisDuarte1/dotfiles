import { defineTool, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { listed, look, resolveTarget } from "./look.ts";
import type { RunRegistry } from "./registry.ts";
import type { RunState } from "./run.ts";

export const CONTROL_TOOL = "subagent_control";
export const CODEMODE_GLOBALS_EVENT = "codemode:globals";

export interface CodemodeGlobals {
	register(name: string, code: string): void;
}

// Scripts get `agent.get(name).steer(...)` instead of a tool with an action field. It is one line,
// and set on globalThis, so it moves no line numbers and a script's own `agent` still wins.
export const AGENT_GLOBAL = [
	`globalThis.agent??=(()=>{const c=(a)=>tools.${CONTROL_TOOL}(JSON.parse(JSON.stringify(a)));return{`,
	"list:async()=>(await c({action:'list'})).runs,",
	"get:(target)=>({",
	"steer:async(message,o={})=>{await c({action:'steer',target,message,when:o.when})},",
	"stop:async()=>{await c({action:'stop',target})},",
	"look:async(o={})=>(await c({action:'look',target,steps:o.steps})).look",
	"})}})();",
].join("");

export const AGENT_DOC = [
	"From codemode scripts, `agent` controls subagents, local and remote:",
	"`await agent.get(name or number).steer(message)` delivers a message after the current turn, and with `{ when: \"now\" }` it interrupts what the subagent is doing first;",
	"`.stop()` ends the run, and calling `subagent` with its name continues it;",
	"`.look({ steps })` returns what it is doing, for how long, its latest output and last steps; `await agent.list()` lists running and recent ones.",
].join(" ");

const Target = Type.Union([Type.String(), Type.Number()], { description: "Name, or run number." });

const label = (run: RunState) => (run.name ? `"${run.name}"` : `#${run.id}`);

export interface ControlDeps {
	registry: RunRegistry;
	past(ctx: ExtensionContext): RunState[];
	load(run: RunState): void;
}

export function createControlTool({ registry, past, load }: ControlDeps) {
	const reply = (structured: Record<string, unknown>) => ({
		content: [{ type: "text" as const, text: JSON.stringify(structured) }],
		structuredContent: JSON.parse(JSON.stringify(structured)),
		details: undefined,
	});
	return defineTool({
		name: CONTROL_TOOL,
		label: "Subagent control",
		description: `List, look into, steer or stop subagents. ${AGENT_DOC}`,
		parameters: Type.Object({
			action: Type.Union([Type.Literal("list"), Type.Literal("look"), Type.Literal("steer"), Type.Literal("stop")]),
			target: Type.Optional(Target),
			message: Type.Optional(Type.String()),
			when: Type.Optional(Type.Union([Type.Literal("turn"), Type.Literal("now")])),
			steps: Type.Optional(Type.Number()),
		}),
		outputSchema: Type.Object({
			runs: Type.Optional(Type.Array(Type.Any())),
			look: Type.Optional(Type.Any()),
			ok: Type.Optional(Type.Boolean()),
		}),
		exposure: "codemode",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const live = registry.all();
			if (params.action === "list") return reply({ runs: live.map((run) => listed(run)) });
			if (params.target === undefined) throw new Error("Which subagent? Pass its name or number.");
			const run = resolveTarget(params.target, live, past(ctx));
			if (params.action === "look") {
				load(run);
				return reply({ look: look(run, params.steps) });
			}
			const controls = registry.controlsFor(run.id);
			if (run.status !== "running" || !controls) {
				const how = run.name ? `; call subagent with name ${label(run)} to continue it` : "";
				throw new Error(`Subagent ${label(run)} already finished (${run.status})${how}.`);
			}
			if (params.action === "stop") {
				const error = await controls.stop("agent");
				if (error) throw new Error(`Could not stop ${label(run)}: ${error}`);
				return reply({ ok: true });
			}
			const message = params.message?.trim();
			if (!message) throw new Error("A steer needs a message.");
			if (params.when === "now" && !controls.interrupt) throw new Error("This run started before a reload and cannot be interrupted; stop() it instead.");
			run.agentSteers = [...(run.agentSteers ?? []), message];
			const error = await (params.when === "now" ? controls.interrupt?.(message) : controls.steer(message));
			if (error) throw new Error(`Could not steer ${label(run)}: ${error}`);
			return reply({ ok: true });
		},
	});
}
