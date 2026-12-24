import assert from "node:assert/strict";
import * as fs from "node:fs";
import test from "node:test";

type Limits = Record<string, unknown>;

// Runs watch.js as codemode would, with its globals replaced, and with a sleep that moves a fake clock
// on, so hours of watching take no time. The state functions get the seconds since the start.
function watcher(world: { agents?: (t: number) => unknown[]; tasks?: (t: number) => unknown[]; jobs?: (t: number) => unknown[] }) {
	const kept = new Map<string, unknown>();
	const start = Date.now();
	let t = 0;
	const code = fs.readFileSync(new URL("./watch.js", import.meta.url), "utf-8");
	const globals = {
		agent: {
			list: async () => world.agents?.(t) ?? [],
			get: () => ({ look: async () => ({ recent: [{ secondsAgo: 120, step: "bash: make\n  all" }] }) }),
		},
		tools: {
			tasks: async () => ({ tasks: world.tasks?.(t) ?? [] }),
			jobs: async () => ({ jobs: world.jobs?.(t) ?? [] }),
			bash: async () => {
				t += 15;
				if (t > 6 * 3600) throw new Error("watched for six hours");
			},
		},
		load: (key: string) => structuredClone(kept.get(key)),
		store: (key: string, value: unknown) => void kept.set(key, structuredClone(value)),
		Date: { now: () => start + t * 1000 },
	};
	const watch = new Function(...Object.keys(globals), `return eval(${JSON.stringify(code)})`)(...Object.values(globals)) as (limits?: Limits) => Promise<string>;
	return { watch, now: () => t };
}

test("a run over 30 minutes is reported with its last steps, and again only after a while", async () => {
	const { watch, now } = watcher({ agents: (t) => [{ name: "a-impl", status: "running", seconds: t, silentSeconds: 0, doing: "bash: make" }, { name: "b", status: "done", seconds: 9_999 }] });
	const report = await watch();
	assert.equal(now(), 1815);
	assert.match(report, /^a-impl has been running for 30 min, now: bash: make\n  2 min ago: bash: make all\n\nThe watcher has ended/);
	await watch();
	assert.equal(now(), 1815 + 900, "a restart remembers what it has reported");
});

test("silence, waiting and interrupted tasks and long scripts come in one message", async () => {
	const { watch } = watcher({
		agents: () => [{ name: "quiet", status: "running", seconds: 800, silentSeconds: 730, doing: "bash: check" }],
		tasks: () => [
			{ name: "t", status: "running", step: "test", log: "/logs/test.log", silentSeconds: 800, stepSeconds: 900 },
			{ name: "w", status: "waiting", waitingFor: "question", stepSeconds: 700 },
			{ name: "i", status: "interrupted", step: "build" },
			{ name: "fine", status: "waiting", waitingFor: "review", stepSeconds: 5_000 },
		],
		jobs: () => [{ id: "cm-1", label: 'const watch = eval("… watch.js")', seconds: 90_000 }, { id: "cm-2", label: "build", seconds: 4_000 }],
	});
	const lines = (await watch({ skip: ["fine"] })).split("\n\n")[0].split("\n");
	assert.deepEqual(lines, [
		"quiet has been silent for 12 min, in: bash: check",
		"task t: its test script has been silent for 13 min, log: /logs/test.log",
		"task w has been waiting 12 min for you (question)",
		"task i was interrupted at its build step; continue it or drop it",
		"script cm-2 has been running for 67 min: build",
	]);
});

test("too few tasks are only reported when it lasts", async () => {
	const running = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `t${i}`, status: "running", step: "spec", stepSeconds: 1 }));
	const { watch, now } = watcher({ tasks: (t) => running(t < 1_000 ? (t < 200 ? 2 : 5) : 3) });
	assert.match(await watch({ atLeast: 5 }), /^only 3 of 5 tasks have been running for 5 min; start the next, or work on better metrics/);
	assert.ok(now() >= 1_300, "the first gap was too short to report");
});

test("a watcher that cannot see anything says so instead of staying silent", async () => {
	const { watch, now } = watcher({
		agents: () => {
			throw new Error("gone");
		},
	});
	assert.match(await watch(), /^the watcher itself fails: Error: gone/);
	assert.equal(now(), 60);
});
