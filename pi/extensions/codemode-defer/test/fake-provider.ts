// Offline provider for the e2e tests: `fake/parent` runs the script that follows "script:" in the
// prompt through codemode, and reports the tool results and deferred messages it gets back.

import { type AssistantMessage, createAssistantMessageEventStream, type Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function textOf(message: Message): string {
	if (typeof message.content === "string") return message.content;
	return message.content.map((part) => ("text" in part ? part.text : "")).join("");
}

let calls = 0;

function reply(content: AssistantMessage["content"]) {
	const stream = createAssistantMessageEventStream();
	const output: AssistantMessage = {
		role: "assistant",
		content,
		api: "fake-api",
		provider: "fake",
		model: "parent",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: content.some((part) => part.type === "toolCall") ? "toolUse" : "stop",
		timestamp: Date.now(),
	};
	queueMicrotask(() => {
		stream.push({ type: "start", partial: { ...output, content: [] } });
		stream.push({ type: "done", reason: output.stopReason as "stop" | "toolUse", message: output });
		stream.end();
	});
	return stream;
}

export default function (pi: ExtensionAPI) {
	pi.registerProvider("fake", {
		baseUrl: "http://127.0.0.1:9",
		apiKey: "x",
		api: "fake-api",
		models: [
			{
				id: "parent",
				name: "parent",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 100_000,
				maxTokens: 1_000,
			},
		],
		streamSimple: (_model, context) => {
			const messages = context.messages.filter((x) => x.role !== "system") as Message[];
			const lastUser = messages.findLastIndex((x) => x.role === "user");
			const prompt = textOf(messages[lastUser]);
			if (prompt.startsWith("Deferred script")) return reply([{ type: "text", text: `got: ${prompt}` }]);
			const answered = messages.slice(lastUser).filter((x) => x.role === "toolResult").map(textOf);
			if (answered.length > 0) return reply([{ type: "text", text: `saw: ${answered.at(-1)}` }]);
			if (!prompt.startsWith("script:")) return reply([{ type: "text", text: "idle" }]);
			const code = prompt.slice("script:".length);
			return reply([{ type: "toolCall", id: `call_${++calls}_${Date.now()}`, name: "codemode", arguments: { code } }]);
		},
	});
}
