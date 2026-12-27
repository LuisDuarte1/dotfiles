import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { type Call, findFlow, type JournalEntry, rehearse, runFlow, usesTransport } from "./flow.ts";

const DIRECT = fs.readFileSync(new URL("./flows/direct.js", import.meta.url), "utf-8");
const task = { name: "t", goal: "g", worktree: "/w" };

async function play(code: string, journal: JournalEntry[] = [], answer: (call: Call) => unknown = () => ({}), silentMs?: number) {
	const called: string[] = [];
	const step = async (call: Call) => {
		called.push(call.name);
		return answer(call);
	};
	await runFlow({ code, args: { model: "p/m" }, task, journal, step, record: () => {}, silentMs });
	return called;
}

test("finished steps come from the journal, up to the first one that is different", async () => {
	const journal: JournalEntry[] = [];
	const flow = (second: string) => `const a = agent("a"); await a.ask("one"); await a.ask("${second}"); await a.ask("three");`;
	assert.deepEqual(await play(flow("two"), journal), ["a.ask", "a.ask", "a.ask"]);
	assert.deepEqual(await play(flow("two"), journal), []);
	assert.deepEqual(await play(flow("other"), journal), ["a.ask", "a.ask"]);
	assert.equal(journal.length, 3);
	assert.deepEqual(await play(flow("other"), journal.slice(0, 1)), ["a.ask", "a.ask"]);
});

test("another model for a later step does not repeat the earlier ones", async () => {
	const journal: JournalEntry[] = [];
	await play('await agent("a", { model: "p/x" }).ask("one");', journal);
	const seen: Call[] = [];
	await play('await agent("a", { model: "p/y" }).ask("one"); await agent("a", { model: "p/y", as: "b" }).ask("two");', journal, (call) => (seen.push(call), {}));
	assert.deepEqual(seen.map((call) => [call.name, call.agent]), [["b.ask", { role: "a", model: "p/y", as: "b" }]]);
});

test("changing a transport option does not repeat finished steps, and rehearsal keeps it", async () => {
	const journal: JournalEntry[] = [];
	await play('await agent("a", { container: { tag: "v1" } }).ask("one");', journal);
	const seen: Call[] = [];
	await play(
		'await agent("a", { container: { tag: "v2" } }).ask("one"); await agent("a", { container: { tag: "v2" }, as: "b" }).ask("two");',
		journal,
		(call) => (seen.push(call), {}),
	);
	assert.deepEqual(seen.map((call) => call.name), ["b.ask"]);
	assert.deepEqual(seen[0].agent?.container, { tag: "v2" });
	const { agents } = await rehearse('await agent("scout", { container: { tag: "x" } }).brief();', {}, task);
	assert.deepEqual(agents[0].container, { tag: "x" });
});

test("steps that a flow starts together run one after the other, and each gets its own result", async () => {
	let running = 0;
	let most = 0;
	const slow = async ({ input }: Call) => {
		most = Math.max(most, ++running);
		await new Promise((resolve) => setTimeout(resolve, 5));
		running--;
		return { text: `re ${input}` };
	};
	const journal: JournalEntry[] = [];
	await play('const a = agent("a"); const [x, y] = await Promise.all([a.ask("1"), a.ask("2")]); await a.ask(x.text + y.text);', journal, slow);
	assert.equal(most, 1);
	assert.deepEqual(journal.map((entry) => entry.value), [{ text: "re 1" }, { text: "re 2" }, { text: "re re 1re 2" }]);
});

test("a flow that hangs or never stops calling is ended, and pi stays responsive", async () => {
	let ticks = 0;
	const ticker = setInterval(() => ticks++, 10);
	await assert.rejects(play("while (true) {}", [], undefined, 200), /without calling a step/);
	clearInterval(ticker);
	assert.ok(ticks > 5, `${ticks} ticks`);
	await assert.rejects(play('for (;;) await agent("a").ask("again");'), /more than 300 steps/);
});

test("a flow has nothing that changes between two runs", async () => {
	for (const code of ["Date.now()", "new Date()", "Math.random()"]) await assert.rejects(play(code), /line 1: .*after a restart/, code);
	for (const code of ["process.exit()", "fetch('x')", "setTimeout(() => {}, 1)", "require('fs')", "await import('node:fs')"]) await assert.rejects(play(code), /The flow broke at line 1/, code);
	assert.deepEqual(await play("new Date(0).toISOString()"), []);
});

test("a rehearsal shows the steps and the agents, and finds mistakes before anything runs", async () => {
	const { steps, agents } = await rehearse(DIRECT, { implementer: "p/z" }, { ...task, from: "reader" });
	assert.deepEqual(steps, ["reasoner.spec", "implementer.build", "verify", "reasoner.judge", "land"]);
	assert.deepEqual(agents.map((agent) => [agent.role, agent.model, agent.from]), [["reasoner", undefined, "reader"], ["implementer", "p/z", undefined]]);
	await assert.rejects(rehearse(DIRECT.replace("implementer.build", "implementer.biuld"), {}, task), /line 7: implementer\.biuld is not a function/);
	await assert.rejects(rehearse(DIRECT, { implementor: "p/z" }, task), /does not use these args: implementor/);
	await assert.rejects(rehearse("const x = ;", {}, task), /line 1: Unexpected token/);
	await assert.rejects(rehearse(DIRECT.replace("spec = verdict.spec;", "spec = verdict.spec.txt.trim();"), {}, task), /line 19/);
});

test("usesTransport detects defined options outside AGENT_OPTIONS", () => {
	assert.equal(usesTransport({ role: "implementer" }), false);
	assert.equal(usesTransport({ role: "reasoner", as: "r2", model: "p/m", tools: ["read"], asks: { role: "scout", container: {} }, from: "prev", minutes: 10 }), false);
	assert.equal(usesTransport({ role: "implementer", container: undefined }), false);
	assert.equal(usesTransport({ role: "implementer", container: {} }), true);
	assert.equal(usesTransport({ role: "implementer", model: "p/m", sandbox: false }), true);
});

test("the first folder that has a flow wins, also for one that ships", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "flows-"));
	try {
		const [session, shipped] = [path.join(root, "session"), path.join(root, "shipped")];
		for (const dir of [session, shipped]) fs.mkdirSync(dir);
		fs.writeFileSync(path.join(shipped, "default.js"), "shipped");
		fs.writeFileSync(path.join(shipped, "direct.js"), "direct");
		assert.equal(findFlow("default", [session, shipped]).code, "shipped");
		fs.writeFileSync(path.join(session, "default.js"), "mine");
		assert.equal(findFlow("default", [session, shipped]).code, "mine");
		assert.throws(() => findFlow("other", [session, shipped]), /no flow "other"[^]*Known: default, direct/);
		assert.throws(() => findFlow("../x", [session]), /Invalid flow name/);
	} finally {
		fs.rmSync(root, { recursive: true });
	}
});
