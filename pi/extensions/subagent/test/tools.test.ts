import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, test } from "node:test";
import { type JsonEvent, makeSandbox, RpcSession, type Sandbox } from "./harness.ts";

let sandbox: Sandbox;
before(() => {
	sandbox = makeSandbox({ codemode: true });
	fs.writeFileSync(path.join(sandbox.agentDir, "agents", "asker.md"), "---\ndescription: May only finish\nmodel: fake/child\ntools: finish\n---\nYou finish.\n");
});
after(() => sandbox.cleanup());

const text = (end: JsonEvent) => end.result.content[0].text.split("\n\n[subagent")[0];

async function withSession(use: (session: RpcSession) => Promise<void>, args?: string[]) {
	const session = new RpcSession(sandbox, "fake/parent", args);
	try {
		await use(session);
	} finally {
		await session.close();
	}
}

test("a subagent has exactly the tools of its agent file, or the ones of the call", () =>
	withSession(async (session) => {
		assert.equal(text(await session.prompt("delegate AGENT=asker DECLARED")), "declared: finish");
		assert.equal(text(await session.prompt("delegate AGENT=asker TOOLS=read,grep DECLARED")), "declared: grep,read");
		assert.match(text(await session.prompt("delegate DECLARED")), /bash.*read/);
	}));

test("a tool it was not given cannot be called, also in a follow-up and in a fork", () =>
	withSession(async (session) => {
		for (const prompt of ["AGENT=asker ESCAPE", "TOOLS=read NAME=a ESCAPE", "NAME=a ESCAPE", "FORK=a NAME=b ESCAPE", "NAME=b ESCAPE"]) {
			const answer = text(await session.prompt(`delegate ${prompt}`));
			assert.match(answer, /^tried: .*bash.*not/i, prompt);
			assert.doesNotMatch(answer, /escaped/, prompt);
		}
		assert.equal(text(await session.prompt("delegate NAME=b DECLARED")), "declared: read");
		assert.equal(text(await session.prompt("delegate NAME=b TOOLS=bash ESCAPE")), "tried: escaped\n");
	}));

test("what a tool hands over at the end of a turn reaches the caller, and stays out of the session's entries", async () => {
	const dir = path.join(sandbox.agentDir, "handover-session");
	await withSession(async (session) => {
		const end = await session.prompt("delegate AGENT=asker FINISH");
		assert.deepEqual(end.result.details.handover.map((h: { tool: string; data: unknown }) => [h.tool, h.data]), [["finish", { value: "one" }], ["finish", { value: "two" }]]);
		assert.equal(end.result.details.turns, 1);
		assert.match(text(end), /^Finishing\.\n\nIt ended its turn with `finish`:\n\nvalue: one\n\nIt ended/);

		await session.prompt("delegate AGENT=asker NAME=kept SCRIPT FINISH");
	}, ["--session-dir", dir]);
	const entries = fs.readdirSync(dir).flatMap((file) => fs.readFileSync(path.join(dir, file), "utf-8").trim().split("\n").map((line) => JSON.parse(line)));
	const kept = entries.find((e) => e.customType === "subagent-run");
	assert.equal(kept.data.details.thread.name, "kept");
	assert.equal(kept.data.details.handover, undefined);
});
