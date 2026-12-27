import * as path from "node:path";
import { type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { type AgentConfig, discoverAgents } from "../subagent/agents.ts";
import { chooseSubagentModel, loadConfig, type SubagentConfig } from "../subagent/config.ts";
import { findThread } from "../subagent/threads.ts";
import type { AgentSpec } from "./flow.ts";
import type { Task } from "./loop.ts";
import { agentName } from "./runtime.ts";
import { nameOf } from "./steps.ts";

export interface AgentModel {
	name: string;
	model: string;
	defaulted: boolean;
	override?: string;
}

export interface ModelContext {
	files: readonly Pick<AgentConfig, "name" | "model">[];
	config: SubagentConfig;
	branch: Parameters<typeof findThread>[0];
	parentModelId?: string;
}

export function resolveAgentModel(task: Pick<Task, "name" | "costs">, agent: AgentSpec, env: ModelContext): AgentModel {
	const name = nameOf(agent);
	const prior = findThread(env.branch, agentName(task as Task, agent));
	const source = !prior && agent.from && task.costs?.[name] === undefined ? findThread(env.branch, agent.from) : undefined;
	const file = env.files.find((known) => known.name === agent.role);
	const fallbackFile = agent.as && agent.as !== agent.role ? env.files.find((known) => known.name === agent.as) : undefined;
	const fallbackAgent = agent.as && agent.as !== agent.role ? { name: agent.as, model: fallbackFile?.model } : undefined;
	const choice = chooseSubagentModel({
		override: agent.model ?? prior?.model ?? source?.model,
		agent: file ?? { name: agent.role },
		fallbackAgent,
		parentModelId: env.parentModelId,
		config: env.config,
	});
	// Only pass `model` to `subagent` for an explicit flow override or an `as` fallback, so omitting
	// it otherwise lets `subagent` preserve `prior?.model` and `source?.model` on continuations.
	const override = agent.model ?? (choice.fromFallbackAgent && choice.model === choice.fromFallbackAgent ? choice.fromFallbackAgent : undefined);
	return { name, model: choice.model, defaulted: choice.defaulted, override };
}

function loadModelContext(ctx: ExtensionContext): ModelContext {
	return {
		files: discoverAgents(ctx.cwd),
		config: loadConfig(path.join(getAgentDir(), "subagent.json")),
		branch: ctx.sessionManager.getBranch(),
		parentModelId: ctx.model?.id,
	};
}

export function resolveFlowModels(ctx: ExtensionContext, task: Pick<Task, "name" | "costs">, agents: readonly AgentSpec[]): AgentModel[] {
	const env = loadModelContext(ctx);
	return agents.map((agent) => resolveAgentModel(task, agent, env));
}

export function modelFor(ctx: ExtensionContext, task: Pick<Task, "name" | "costs">, agent: AgentSpec): string | undefined {
	return resolveAgentModel(task, agent, loadModelContext(ctx)).override;
}

export function formatModels(models: readonly AgentModel[]): string {
	if (models.length === 0) return "";
	const list = models.map(({ name, model, defaulted }) => `${name} on ${model}${defaulted ? " (default)" : ""}`).join(", ");
	const defaulted = models.filter((entry) => entry.defaulted).map((entry) => entry.name);
	const note =
		defaulted.length === 0
			? ""
			: ` No model is set for ${defaulted.join(", ")}, so ${defaulted.length === 1 ? "it falls" : "they fall"} back to the default.`;
	return `Models: ${list}.${note}`;
}
