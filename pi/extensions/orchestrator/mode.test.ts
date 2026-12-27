import assert from "node:assert/strict";
import test from "node:test";
import { compactLimit } from "./mode.ts";

test("an orchestrator on Opus or Neon compacts at 300k, others at pi's own limit", () => {
	for (const id of ["claude-opus-5-6", "gemini-4-neon"]) assert.equal(compactLimit(id, {}), 300_000, id);
	for (const id of ["gpt-6.3-astra", "claude-fable-5-1", undefined]) assert.equal(compactLimit(id, {}), undefined, `${id}`);
	assert.equal(compactLimit("gpt-6.3-astra", { PI_ORCHESTRATOR_COMPACT_AT: "50" }), 50);
});
