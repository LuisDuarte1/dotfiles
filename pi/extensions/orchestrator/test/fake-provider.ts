// Offline models for the orchestrator e2e tests: `fake/parent` runs the tool call or script in its
// prompt, `fake/reasoner` and `fake/implementer` follow directives in the task's goal.

import * as fs from "node:fs";
import { type AssistantMessage, createAssistantMessageEventStream, type JsonObject, type Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SECTIONS = ["Goal", "Today", "Change", "Edge cases", "Tests", "Leave alone", "Check and measure", "Done when"];

function textOf(message: Message): string {
	if (typeof message.content === "string") return message.content;
	return message.content.map((part) => ("text" in part ? part.text : "")).join("");
}

let calls = 0;
const text = (value: string): AssistantMessage["content"] => [{ type: "text", text: value }];
const call = (name: string, args: JsonObject): AssistantMessage["content"] => [{ type: "toolCall", id: `call_${++calls}_${Date.now()}`, name, arguments: args }];

function reply(model: string, content: AssistantMessage["content"], delayMs = 0) {
	const stream = createAssistantMessageEventStream();
	const output: AssistantMessage = {
		role: "assistant",
		content,
		api: "fake-api",
		provider: "fake",
		model,
		usage: { input: 100, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 101, cost: { input: 0.01, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } },
		stopReason: content.some((part) => part.type === "toolCall") ? "toolUse" : "stop",
		timestamp: Date.now(),
	};
	setTimeout(() => {
		stream.push({ type: "start", partial: { ...output, content: [] } });
		stream.push({ type: "done", reason: output.stopReason as "stop" | "toolUse", message: output });
		stream.end();
	}, delayMs);
	return stream;
}

// Quotes a file in its brief and a command in its answers, so a test can tell what was copied when: the
// length of the file is different before and after the change.
function scout(users: string[], answered: string[]): AssistantMessage["content"] {
	const last = users.at(-1) ?? "";
	const all = users.join("\n");
	const explicit = /EXPLICIT_WT:(\S+)/.exec(last)?.[1];
	if (!last.includes("hand")) return text(`read: ${last}`);
	const wt: JsonObject = explicit ? { worktree: explicit } : {};
	if (all.includes("BIGANSWER")) {
		if (!last.includes("The reasoner asks")) return call("hand_over", { ...wt, markdown: "The app.\n@@file big.txt\n@@file app.txt:1" });
		if (answered.length === 0) return call("hand_over", { ...wt, markdown: "Answer.\n@@file big.txt\n@@run wc -l app.txt" });
		return call("hand_over", {
			...wt,
			drop: [2],
			replace: [{ line: 1, text: `refused:${/at most 25000[^]*line 2: big\.txt/.test(answered.at(-1) ?? "") ? "yes" : "no"}` }],
		});
	}
	const answer = all.includes("SCRATCH") ? "@@run sh -c 'echo leftover > scratch.txt && wc -l app.txt'" : "@@run wc -l app.txt";
	return call("hand_over", { ...wt, markdown: last.includes("The reasoner asks") ? answer : "The app.\n@@file app.txt:1" });
}

const spec = (goal: string, review = "no: small", verdict = "spec", commit = "app: change it") =>
	`VERDICT: ${verdict}\n${SECTIONS.map((name) => `## ${name}\n${name} of: ${goal}`).join("\n")}\n## Commit\n${commit}\n\nBecause.\n## Review\n${review}`;

function reasoner(users: string[]): AssistantMessage["content"] {
	const last = users.at(-1) ?? "";
	const all = users.join("\n");
	if (!all.includes("Write the spec")) return text(`read: ${last}`);
	const goal = /# Goal\n\n(.*)/.exec(all)?.[1] ?? "";
	if ((goal.includes("CURIOUS") || goal.includes("BIGANSWER")) && !last.includes("Your scout answers")) return call("ask_scout", { questions: ["how long is it?"] });
	if (last.includes("Your scout answers") && all.includes("Judge it")) return text(`VERDICT: land\n## Why\n${/^\d+ app\.txt$/m.exec(last)?.[0]} after the change`);
	if (last.includes("Your scout answers")) return text(spec(`${/1 start/.exec(all)?.[0]} in the brief, ${/^\d+ app\.txt$/m.exec(last)?.[0]} before the change${/refused:\w+/.test(last) ? `, ${/refused:\w+/.exec(last)?.[0]}` : ""}`));
	if (last.includes("Judge it")) {
		if (goal.includes("TWICE")) {
			if (!all.includes("app: second")) return text(spec(goal, "no: small", "next", "app: second"));
			const commits = last.match(/^- [0-9a-f]+ app: /gm)?.length;
			return text(`VERDICT: land\n## Why\nsaw ${commits} commits and ${/\+change-1\n\+change-2/.test(last) ? "both changes" : "one change"}`);
		}
		if (goal.includes("ASK") && !last.includes("The orchestrator answers")) return text("VERDICT: ask\n## Question\nThere is no hit rate.");
		return text(`VERDICT: land\n## Why\nsaw ${/## measure: passed/.test(last) ? "the measurement" : "no measurement"}\n## Follow-ups\n- add a hit counter`);
	}
	if (last.includes("The orchestrator answers")) return text("VERDICT: land\n## Why\nanswered");
	const rules = goal.includes("RULES") ? ` knows: ${last.split("on top of the repo's own rules.")[1]?.trim()}` : "";
	return text(spec(`${goal}${rules} (${users.length} prompts)`, goal.includes("REVIEW") ? "yes: public API" : "no: small"));
}

// Only the first build in a worktree is slow: a task that goes on after a restart can get a new
// thread, which looks like a first run, and its test would sit out the whole sleep.
function implementer(users: string[], results: string[], turn: number): AssistantMessage["content"] {
	const all = users.join("\n");
	const last = users.at(-1) ?? "";
	if (users.length === 1 && users[0].includes("SLEEP8")) {
		if (turn === 0) return call("bash", { command: "echo prep", timeout: 30 });
		if (turn === 1) return call("bash", { command: `sleep 8; echo change-${users.length} >> app.txt`, timeout: 60 });
		return text(`STATUS: done\nChanged app.txt (${results.length}).`);
	}
	if (turn > 0) return text(`STATUS: done\nChanged app.txt (${results.length}).`);
	if (last.includes("stopped at a conflict")) {
		return call("bash", { command: "grep -q '^<<<<<<<' app.txt && printf 'upstream\\nchange-resolved\\n' > app.txt", timeout: 60 });
	}
	if (all.includes("CONFLICT")) return call("bash", { command: "printf 'change-1\\n' > app.txt", timeout: 60 });
	const worktree = /worktree (\S+?)\./.exec(all)?.[1];
	const marker = worktree ? `${worktree}.slow` : undefined;
	const slow = users.length === 1 && users[0].includes("SLOW") && (!marker || !fs.existsSync(marker));
	if (slow && marker) fs.writeFileSync(marker, "");
	return call("bash", { command: `${slow ? "sleep 30; " : ""}echo change-${users.length} >> app.txt`, timeout: 60 });
}

// pi appends a system message with only the sections that changed, so the newest message that has a
// rules or tools section says whether the text is still there.
function lastState(system: string, needle: string): boolean {
	const at = system.lastIndexOf(needle);
	const removed = Math.max(system.lastIndexOf('"orchestrator":null'), needle.startsWith("You are") ? -1 : system.lastIndexOf('"tools":"<tools>'));
	return at > removed;
}

export default function (pi: ExtensionAPI) {
	const model = (id: string) => ({
		id,
		name: id,
		reasoning: false,
		input: ["text"] as "text"[],
		cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 1_000,
	});
	pi.registerProvider("fake", {
		baseUrl: "http://127.0.0.1:9",
		apiKey: "x",
		api: "fake-api",
		models: ["parent", "reasoner", "implementer", "scout"].map(model),
		streamSimple: (m, context) => {
			const messages = context.messages.filter((x) => x.role !== "system") as Message[];
			const lastUser = messages.findLastIndex((x) => x.role === "user");
			const users = messages.filter((x) => x.role === "user").map(textOf);
			const answered = messages.slice(lastUser).filter((x) => x.role === "toolResult").map(textOf);
			if (m.id === "reasoner") return reply(m.id, reasoner(users));
			if (m.id === "scout") return reply(m.id, scout(users, answered));
			if (m.id === "implementer") return reply(m.id, implementer(users, messages.filter((x) => x.role === "toolResult").map(textOf), answered.length));
			const prompt = users.at(-1) ?? "";
			if (/summar/i.test(prompt) && prompt.length > 300) return reply(m.id, text("## Summary\nkept"), 1_500);
			const results = messages.slice(messages.findLastIndex((x) => x.role === "assistant") + 1).filter((x) => x.role === "user").map(textOf);
			if (answered.length > 0) return reply(m.id, text(`saw: ${answered.at(-1)}`));
			if (prompt.startsWith("script:")) return reply(m.id, call("codemode", { code: prompt.slice("script:".length) }));
			if (prompt.startsWith("delegate:")) return reply(m.id, call("delegate", JSON.parse(prompt.slice("delegate:".length))));
			if (prompt.startsWith("subagent:")) return reply(m.id, call("subagent", JSON.parse(prompt.slice("subagent:".length))));
			const system = context.messages.filter((x) => x.role === "system") as { sections?: Record<string, string | null> }[];
			const section = (name: string) => system.findLast((x) => x.sections && name in x.sections)?.sections?.[name] ?? undefined;
			if (prompt === "goal?") return reply(m.id, text(`goal=${section("session_goal")?.replace(/^<[^>]*>\s*/, "") ?? "none"}`));
			if (prompt === "files?") return reply(m.id, text(section("orchestrator") ?? "no section"));
			if (prompt === "system?") {
				const system = context.messages.filter((x) => x.role === "system").map((x) => JSON.stringify(x)).join("\n");
				return reply(m.id, text(`rules=${lastState(system, "You are in orchestrator mode")} delegate=${lastState(system, "with a reasoner and an implementer, in the background")}`));
			}
			return reply(m.id, text(`got ${results.length}: ${results.join(" | ")}`));
		},
	});
	pi.registerCommand("test-reload", { description: "Reload (test helper).", handler: async (_args, ctx) => ctx.reload() });
}
