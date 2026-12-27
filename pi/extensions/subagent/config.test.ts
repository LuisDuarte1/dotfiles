import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chooseSubagentModel, DEFAULT_SUBAGENT_MODEL, loadConfig, resolveSubagentModel } from "./config.ts";
import { collectTransports, SUBAGENT_TRANSPORTS_EVENT, type TransportRegistry } from "./transport.ts";

const none = { agentModels: {} };

function configFile(content: string): string {
	const file = join(mkdtempSync(join(tmpdir(), "subagent-config-")), "subagent.json");
	writeFileSync(file, content);
	return file;
}

test("a missing config file means no overrides", () => {
	assert.deepEqual(loadConfig("/nonexistent/subagent.json"), none);
});

test("a broken config fails instead of silently picking another model", () => {
	assert.throws(() => loadConfig(configFile("{")), /subagent\.json/);
	assert.throws(() => loadConfig(configFile('{"agentModels":{"x":1}}')), /agentModels\.x/);
	assert.throws(() => loadConfig(configFile('{"defaultModel":""}')), /defaultModel/);
});

test("precedence: call override, then config pin, then agent frontmatter, then default", () => {
	const config = loadConfig(configFile('{"defaultModel":"p/default","agentModels":{"sec":"p/pinned"}}'));
	const sec = { name: "sec", model: "p/frontmatter" };
	assert.equal(resolveSubagentModel({ override: "p/call", agent: sec, config }), "p/call");
	assert.equal(resolveSubagentModel({ agent: sec, config }), "p/pinned");
	assert.equal(resolveSubagentModel({ agent: { name: "other", model: "p/frontmatter" }, config }), "p/frontmatter");
	assert.equal(resolveSubagentModel({ agent: { name: "other" }, config }), "p/default");
	assert.equal(resolveSubagentModel({ config: none }), DEFAULT_SUBAGENT_MODEL);
});

test("a Fable parent never delegates onto a Fable model", () => {
	const input = { override: "x/claude-fable-5-1", config: none };
	assert.equal(resolveSubagentModel({ ...input, parentModelId: "claude-fable-5" }), DEFAULT_SUBAGENT_MODEL);
	assert.equal(resolveSubagentModel({ ...input, parentModelId: "claude-opus-5-6" }), "x/claude-fable-5-1");
});

test("chooseSubagentModel: a copied role inherits the `as` role's pin or frontmatter, unless it has its own", () => {
	const config = loadConfig(configFile('{"defaultModel":"p/default","agentModels":{"reasoner":"p/pin","sec":"p/sec-pin"}}'));
	const viaPin = chooseSubagentModel({ agent: { name: "reasoner-copy" }, fallbackAgent: { name: "reasoner", model: "p/reasoner-front" }, config });
	assert.deepEqual(viaPin, { model: "p/pin", defaulted: false, fromFallbackAgent: "p/pin" });

	const viaFrontmatter = chooseSubagentModel({ agent: { name: "copy" }, fallbackAgent: { name: "other", model: "p/other-front" }, config });
	assert.deepEqual(viaFrontmatter, { model: "p/other-front", defaulted: false, fromFallbackAgent: "p/other-front" });

	const ownFrontmatter = chooseSubagentModel({ agent: { name: "reasoner-copy", model: "p/own-front" }, fallbackAgent: { name: "reasoner", model: "p/reasoner-front" }, config });
	assert.equal(ownFrontmatter.model, "p/own-front");
	assert.equal(ownFrontmatter.fromFallbackAgent, undefined);

	const ownPin = chooseSubagentModel({ agent: { name: "sec", model: "p/own-front" }, fallbackAgent: { name: "reasoner", model: "p/reasoner-front" }, config });
	assert.equal(ownPin.model, "p/sec-pin");
	assert.equal(ownPin.fromFallbackAgent, undefined);

	const overridden = chooseSubagentModel({ override: "p/call", agent: { name: "sec", model: "p/own-front" }, fallbackAgent: { name: "reasoner", model: "p/reasoner-front" }, config });
	assert.equal(overridden.model, "p/call");
	assert.equal(overridden.fromFallbackAgent, undefined);

	const defaulted = chooseSubagentModel({ agent: { name: "helper" }, fallbackAgent: { name: "ghost" }, config });
	assert.deepEqual(defaulted, { model: "p/default", defaulted: true });
	const builtin = chooseSubagentModel({ agent: { name: "helper" }, config: none });
	assert.deepEqual(builtin, { model: DEFAULT_SUBAGENT_MODEL, defaulted: true });

	const fable = chooseSubagentModel({ agent: { name: "copy" }, fallbackAgent: { name: "reasoner", model: "x/claude-fable-5-1" }, parentModelId: "claude-fable-5", config: none });
	assert.equal(fable.model, DEFAULT_SUBAGENT_MODEL);
	assert.equal(fable.defaulted, false);
});

test("transports answer the collection event; reserved and duplicate params are dropped", () => {
	const listeners: ((data: unknown) => void)[] = [];
	const events = { emit: (channel: string, data: unknown) => channel === SUBAGENT_TRANSPORTS_EVENT && listeners.forEach((l) => l(data)) };
	const transport = (param: string) => ({ param, schema: {} as never, label: () => "", createChild: () => ({}) as never });
	listeners.push((r) => (r as TransportRegistry).register(transport("remote")));
	listeners.push((r) => (r as TransportRegistry).register(transport("remote")));
	listeners.push((r) => assert.throws(() => (r as TransportRegistry).register(transport("task")), /reserved/));
	assert.deepEqual(collectTransports(events).map((t) => t.param), ["remote"]);
});
