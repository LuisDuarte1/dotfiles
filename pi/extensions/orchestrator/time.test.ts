import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_MINUTES, formatLimitNotice, limitMinutes, PROMPT_KINDS, validateMinutes, watchPrompt } from "./time.ts";

test("limitMinutes uses per-kind defaults and agent overrides", () => {
	const defaults: Record<string, number> = { brief: 10, answers: 6, spec: 25, judge: 15, build: 30, conflict: 10, repair: 10, ask: 15 };
	for (const kind of PROMPT_KINDS) assert.equal(limitMinutes({}, kind), defaults[kind]);
	for (const kind of PROMPT_KINDS) assert.equal(limitMinutes({ minutes: 7 }, kind), 7);
	for (const kind of PROMPT_KINDS) assert.equal(limitMinutes({ minutes: { brief: 12 } }, kind), kind === "brief" ? 12 : DEFAULT_MINUTES[kind]);
});

test("validateMinutes accepts valid limits and rejects bad ones", () => {
	assert.equal(validateMinutes(undefined, "a"), undefined);
	assert.equal(validateMinutes(5, "a"), undefined);
	assert.equal(validateMinutes({ brief: 12, answers: 3 }, "a"), undefined);
	for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "5", [], null]) {
		assert.match(validateMinutes(bad, "a") ?? "", /Invalid `minutes` for a/);
	}
	assert.match(validateMinutes({ bogus: 5 }, "a") ?? "", /Unknown prompt kind "bogus"/);
	assert.match(validateMinutes({ brief: 0 }, "a") ?? "", /Invalid `minutes\.brief` for a/);
	assert.match(validateMinutes({ brief: "5" }, "a") ?? "", /Invalid `minutes\.brief` for a/);
});

test("formatLimitNotice names the agent, step, recent work, and actions", () => {
	const notice = formatLimitNotice({
		task: "timed",
		agent: "implementer",
		thread: "timed-impl",
		step: "build",
		kind: "build",
		elapsedMs: 60_000,
		limitMinutes: 2,
		look: {
			now: { doing: "bash: sleep 4", seconds: 30, silentSeconds: 20, output: "line 1\nline 2\nline 3\nline 4\nline 5\nline 6" },
			recent: [{ secondsAgo: 45, step: "bash: echo prep" }],
		},
	});
	for (const part of [
		'Task "timed"',
		"implementer",
		"`timed-impl`",
		"build step",
		"build limit",
		"1 min",
		"Now: bash: sleep 4",
		"a command is running, which may be a benchmark, test, or queue for a slot",
		"Output:\nline 2\nline 3\nline 4\nline 5\nline 6",
		"Last steps:\n- 45s ago: bash: echo prep",
		"let it go on",
		'agent.get("timed-impl").steer("...")',
		'agent.get("timed-impl").stop()',
		'delegate({ name: "timed", stop: true })',
		"change its flow",
	]) {
		assert.ok(notice.includes(part), `missing ${part}: ${notice}`);
	}
	const model = formatLimitNotice({
		task: "t",
		agent: "reasoner",
		thread: "t",
		step: "spec",
		kind: "spec",
		elapsedMs: 5_000,
		limitMinutes: 25,
		look: { now: { doing: "waiting for model", seconds: 5, silentSeconds: 5 } },
	});
	assert.ok(model.includes("Now: waiting for model"));
	assert.doesNotMatch(model, /a command is running/);
});

test("watchPrompt fires at each interval, skips sleep gaps, and stops", async () => {
	const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
	let clock = 0;
	const fired: number[] = [];
	const stop = watchPrompt({ limitMs: 50, tickMs: 10, sleepGapMs: 100, now: () => clock, onLimit: (elapsed) => void fired.push(elapsed) });
	clock = 50;
	await wait(40);
	assert.deepEqual(fired, [50]);
	clock = 100;
	await wait(40);
	assert.deepEqual(fired, [50, 100]);
	clock = 500;
	await wait(40);
	assert.deepEqual(fired, [50, 100]);
	stop();
	clock = 600;
	await wait(40);
	assert.deepEqual(fired, [50, 100]);
});
