import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { DEFAULT_SUBAGENT_MODEL } from "../subagent/config.ts";
import type { AgentSpec } from "./flow.ts";
import type { ModelContext } from "./models.ts";

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === "@earendil-works/pi-coding-agent") {
			return {
				url: "data:text/javascript,export const getAgentDir=()=>\"\";export const parseFrontmatter=()=>({frontmatter:{},body:\"\"});",
				shortCircuit: true,
			};
		}
		return nextResolve(specifier, context);
	},
});

const { formatModels, resolveAgentModel } = await import("./models.ts");

const thread = (name: string, model?: string) =>
	({
		type: "message",
		timestamp: "2025-01-01T00:00:00Z",
		message: {
			role: "toolResult",
			toolName: "subagent",
			toolCallId: name,
			details: { thread: { name, prompt: 1 }, sessionFile: `/s/${name}`, ...(model ? { model } : {}) },
		},
	}) as never;

const task = { name: "t", costs: undefined as Record<string, number> | undefined };

function env(over: Partial<ModelContext> = {}): ModelContext {
	return {
		files: [
			{ name: "reasoner", model: "p/reasoner-front" },
			{ name: "reasoner-read" },
			{ name: "implementer" },
		],
		config: { defaultModel: "p/default", agentModels: { reasoner: "p/reasoner-pin" } },
		branch: [],
		parentModelId: "parent-model",
		...over,
	};
}

test("a copied role inherits the `as` role's pin or frontmatter without mutating the agent", () => {
	const agent: AgentSpec = { role: "reasoner-read", as: "reasoner" };
	const pinned = resolveAgentModel(task, agent, env());
	assert.deepEqual(pinned, { name: "reasoner", model: "p/reasoner-pin", defaulted: false, override: "p/reasoner-pin" });
	assert.equal(agent.model, undefined);

	const frontmatter = resolveAgentModel(task, agent, env({ config: { defaultModel: "p/default", agentModels: {} } }));
	assert.deepEqual(frontmatter, { name: "reasoner", model: "p/reasoner-front", defaulted: false, override: "p/reasoner-front" });
});

test("a copied role's own frontmatter or pin beats the `as` role's pin", () => {
	const ownFrontmatter = resolveAgentModel(
		task,
		{ role: "reasoner-read", as: "reasoner" },
		env({ files: [{ name: "reasoner-read", model: "p/read-front" }, { name: "reasoner", model: "p/reasoner-front" }] }),
	);
	assert.deepEqual(ownFrontmatter, { name: "reasoner", model: "p/read-front", defaulted: false, override: undefined });

	const ownPin = resolveAgentModel(
		task,
		{ role: "reasoner-read", as: "reasoner" },
		env({
			files: [{ name: "reasoner-read", model: "p/read-front" }, { name: "reasoner", model: "p/reasoner-front" }],
			config: { defaultModel: "p/default", agentModels: { reasoner: "p/reasoner-pin", "reasoner-read": "p/read-pin" } },
		}),
	);
	assert.deepEqual(ownPin, { name: "reasoner", model: "p/read-pin", defaulted: false, override: undefined });
});

test("an explicit flow model beats prior, source, own pin and `as` pin", () => {
	const agent: AgentSpec = { role: "reasoner-read", as: "reasoner", from: "area", model: "p/flow" };
	const resolved = resolveAgentModel(task, agent, env({ branch: [thread("t", "p/prior"), thread("area", "p/source")] }));
	assert.deepEqual(resolved, { name: "reasoner", model: "p/flow", defaulted: false, override: "p/flow" });
});

test("a continued thread keeps its prior model even when the `as` pin changes", () => {
	const resolved = resolveAgentModel(
		task,
		{ role: "reasoner-read", as: "reasoner" },
		env({ branch: [thread("t", "p/prior")], config: { defaultModel: "p/default", agentModels: { reasoner: "p/changed" } } }),
	);
	assert.deepEqual(resolved, { name: "reasoner", model: "p/prior", defaulted: false, override: undefined });
});

test("a forked thread keeps its source model", () => {
	const resolved = resolveAgentModel(task, { role: "reasoner", from: "area" }, env({ branch: [thread("area", "p/area")] }));
	assert.deepEqual(resolved, { name: "reasoner", model: "p/area", defaulted: false, override: undefined });
});

test("an unconfigured agent falls back to the configured or built-in default", () => {
	const configured = resolveAgentModel(task, { role: "helper" }, env());
	assert.deepEqual(configured, { name: "helper", model: "p/default", defaulted: true, override: undefined });
	const builtin = resolveAgentModel(task, { role: "helper" }, env({ config: { agentModels: {} } }));
	assert.deepEqual(builtin, { name: "helper", model: DEFAULT_SUBAGENT_MODEL, defaulted: true, override: undefined });
});

test("a Fable parent blocks a Fable `as` model", () => {
	const resolved = resolveAgentModel(
		task,
		{ role: "reasoner-read", as: "reasoner" },
		env({
			parentModelId: "claude-fable-5",
			config: { defaultModel: "p/default", agentModels: { reasoner: "x/claude-fable-5-1" } },
		}),
	);
	assert.deepEqual(resolved, { name: "reasoner", model: "p/default", defaulted: false, override: undefined });
});

test("formatModels lists every agent and notes default fallbacks", () => {
	assert.equal(formatModels([]), "");
	assert.equal(
		formatModels([
			{ name: "reasoner", model: "p/r", defaulted: false },
			{ name: "implementer", model: "p/i", defaulted: false },
		]),
		"Models: reasoner on p/r, implementer on p/i.",
	);
	assert.equal(
		formatModels([{ name: "helper", model: "p/default", defaulted: true }]),
		"Models: helper on p/default (default). No model is set for helper, so it falls back to the default.",
	);
	assert.equal(
		formatModels([
			{ name: "a", model: "p/default", defaulted: true },
			{ name: "b", model: "p/default", defaulted: true },
		]),
		"Models: a on p/default (default), b on p/default (default). No model is set for a, b, so they fall back to the default.",
	);
});
