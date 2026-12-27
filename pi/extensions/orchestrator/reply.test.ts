import assert from "node:assert/strict";
import test from "node:test";
import { parseBuild, parseReply, parseSections, SPEC_SECTIONS } from "./reply.ts";

const spec = (over: Record<string, string> = {}) =>
	SPEC_SECTIONS.map((name) => `## ${name}\n${over[name] ?? (name === "Review" ? "no: small" : `${name} text`)}`).join("\n");

test("a spec needs every section, and names the ones it misses", () => {
	const reply = parseReply(`Thinking aloud.\nVERDICT: spec\n${spec()}`, ["spec", "ask", "stop"]);
	assert.equal(reply.verdict, "spec");
	assert.equal(reply.spec?.review, false);
	assert.equal(reply.spec?.reviewWhy, "small");
	assert.match(reply.spec?.text ?? "", /^## Goal\n\nGoal text\n\n## Today/);
	assert.throws(() => parseReply(`VERDICT: spec\n${spec({ Tests: "", Today: " " })}`, ["spec"]), /misses these sections, or they are empty: `## Today`, `## Tests`\./);
});

test("a verdict that is missing or not possible here says what is", () => {
	assert.throws(() => parseReply("Looks good to me.", ["land", "ask"]), /no verdict line\. End it with one of `VERDICT: land`, `VERDICT: ask`/);
	assert.throws(() => parseReply("VERDICT: land\n## Why\nx", ["spec"]), /`VERDICT: land` is not possible here/);
});

test("the last verdict counts, however it is decorated", () => {
	const reply = parseReply("I could say VERDICT: stop, but no.\nVERDICT: ask\n## Question\na\n\n**VERDICT: land**\n## Why\n+12%", ["land", "ask", "stop"]);
	assert.equal(reply.verdict, "land");
	assert.equal(reply.sections.get("why"), "+12%");
	assert.equal(parseReply("### `VERDICT:` **stop** because\n## Why\nno gain", ["stop"]).verdict, "stop");
});

test("headings inside code fences belong to the section", () => {
	const sections = parseSections("## Change\n1. Write:\n````md\n## Tests\n```sh\n## run it\n```\n````\n## Tests\nreal");
	assert.match(sections.get("change") ?? "", /## Tests\n```sh\n## run it/);
	assert.equal(sections.get("tests"), "real");
});

test("the commit message loses its fence, and review accepts emphasis", () => {
	const reply = parseReply(`VERDICT: revise\n${spec({ Commit: "```\nparser: keep spans\n\nThey were lost.\n```", Review: "**Yes** - public API" })}`, ["revise"]);
	assert.equal(reply.spec?.commit, "parser: keep spans\n\nThey were lost.");
	assert.equal(reply.spec?.review, true);
	assert.equal(reply.spec?.reviewWhy, "public API");
	assert.throws(() => parseReply(`VERDICT: spec\n${spec({ Review: "maybe" })}`, ["spec"]), /must start with yes or no/);
});

test("an approval may hold one new commit message", () => {
	assert.equal(parseReply("VERDICT: land\n## Why\nx\n## Commit\n```\napp: one\n```", ["land"]).commit, "app: one");
	assert.equal(parseReply("VERDICT: land\n## Why\nx", ["land"]).commit, undefined);
	assert.throws(() => parseReply("VERDICT: land\n## Why\nx\n## Commit\nCommit 1: a\nCommit 2: b", ["land"]), /holds one message, for the last commit/);
});

test("one spec is one commit, and the error says how to get more", () => {
	const two = "Commit 1 (commit with `git commit -s`):\n```text\napp: one\n```\n\nCommit 2 (leave uncommitted):\n```text\napp: two\n```";
	for (const Commit of [two, "Commit 1: app: one\nCommit 2: app: two"]) {
		assert.throws(() => parseReply(`VERDICT: spec\n${spec({ Commit })}`, ["spec"]), /holds one message[^]*`VERDICT: next` takes the spec of the following one/);
	}
	const body = "```text\napp: keep commit 2 readable\n\nThe commit 1a2b3c4 broke it.\n```";
	assert.equal(parseReply(`VERDICT: next\n${spec({ Commit: body })}`, ["next"]).spec?.commit, "app: keep commit 2 readable\n\nThe commit 1a2b3c4 broke it.");
});

test("follow-ups come with any verdict and are not part of the spec", () => {
	const reply = parseReply(`VERDICT: spec\n${spec()}\n## Follow-ups\n- add a hit counter`, ["spec"]);
	assert.equal(reply.followUps, "- add a hit counter");
	assert.doesNotMatch(reply.spec?.text ?? "", /hit counter/);
});

test("an implementer is done unless it reports a mismatch", () => {
	assert.deepEqual(parseBuild("STATUS: done\nChanged a.ts."), { status: "done", report: "Changed a.ts." });
	assert.deepEqual(parseBuild("**STATUS: mismatch**\nStep 2: no such function."), { status: "mismatch", report: "Step 2: no such function." });
	assert.deepEqual(parseBuild("All good."), { status: "done", report: "All good." });
	assert.deepEqual(parseBuild("Changed a.ts.\nSTATUS: done"), { status: "done", report: "Changed a.ts.\nSTATUS: done" });
});
