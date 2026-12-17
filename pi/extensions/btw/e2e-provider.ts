// Offline model for the btw e2e test: `TOOL <name> <json>` makes one call to that tool, and the
// reply after it names the btw section of the system prompt, so no real model is ever called.

import {
	type Api,
	type AssistantMessage,
	createAssistantMessageEventStream,
	type JsonObject,
	type Message,
	type Model,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function textOf(message: Message | undefined): string {
	if (!message) return "";
	if (typeof message.content === "string") return message.content;
	return message.content.map((part) => ("text" in part ? part.text : "")).join("");
}

function reply(m: Model<Api>, content: AssistantMessage["content"]) {
	const stream = createAssistantMessageEventStream();
	const output: AssistantMessage = {
		role: "assistant",
		content,
		api: m.api,
		provider: m.provider,
		model: m.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: content.some((part) => part.type === "toolCall") ? "toolUse" : "stop",
		timestamp: Date.now(),
	};
	queueMicrotask(() => {
		const partial: AssistantMessage = { ...output, content: [] };
		stream.push({ type: "start", partial });
		content.forEach((block, contentIndex) => {
			partial.content.push(block);
			if (block.type === "text") {
				stream.push({ type: "text_start", contentIndex, partial });
				stream.push({ type: "text_delta", contentIndex, delta: block.text, partial });
				stream.push({ type: "text_end", contentIndex, content: block.text, partial });
			} else if (block.type === "toolCall") {
				stream.push({ type: "toolcall_start", contentIndex, partial });
				stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(block.arguments), partial });
				stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial });
			}
		});
		stream.push({ type: "done", reason: output.stopReason as "stop" | "toolUse", message: output });
		stream.end();
	});
	return stream;
}

let calls = 0;

export default function (pi: ExtensionAPI) {
	pi.registerProvider("fake", {
		baseUrl: "http://127.0.0.1:9",
		apiKey: "x",
		api: "fake-btw",
		models: [
			{
				id: "btw",
				name: "btw",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 100_000,
				maxTokens: 1_000,
			},
		],
		streamSimple: (m, context) => {
			const messages = context.messages as Message[];
			const last = messages.findLastIndex((x) => x.role === "user");
			const tool = /^TOOL (\w+) (.*)$/s.exec(textOf(messages[last]));
			if (tool && !messages.slice(last).some((x) => x.role === "toolResult")) {
				const args = JSON.parse(tool[2]) as JsonObject;
				return reply(m, [{ type: "toolCall", id: `call_${++calls}_${Date.now()}`, name: tool[1], arguments: args }]);
			}
			let btw: string | null | undefined;
			for (const x of messages) if (x.role === "system" && x.sections && "btw" in x.sections) btw = x.sections.btw;
			const section = btw?.includes("promoted into its own git worktree")
				? "promoted"
				: btw?.includes("running outside its sandbox")
					? "unsandboxed"
					: "none";
			return reply(m, [{ type: "text", text: `section=${section}` }]);
		},
	});
}
