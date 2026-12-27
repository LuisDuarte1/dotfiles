// The tools with which the agents of a task pass work on to each other. They end the turn, and their
// data goes to the loop. Agreeing on a text format instead lost questions: the model thought it had asked.

import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ASK_SCOUT, expand, HAND_OVER } from "./brief.ts";

const askScout = defineTool({
	name: ASK_SCOUT,
	label: "Ask scout",
	description:
		"Ask your scout for what is missing: who calls something, what a type looks like, which lines of a log mention a name, or the output of a test or measurement that you name. It finds and quotes; it does not judge or design. Your turn ends here and the answers are your next message, so ask everything you need at once.",
	promptSnippet: "Ask the scout, who has read the code, for what the brief leaves out",
	parameters: Type.Object({ questions: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "One question per item, each understandable on its own." }) }),
	defaultActive: false,
	async execute(_toolCallId, { questions }) {
		return { content: [{ type: "text", text: questions.map((question, i) => `${i + 1}. ${question}`).join("\n") }], details: { questions }, terminate: true };
	},
});

const handOver = defineTool({
	name: HAND_OVER,
	label: "Hand over",
	description: [
		"Hand a brief or answers over to the reasoner. Your turn ends here.",
		"In `markdown`, a line `@@file path:10-40` is replaced by those lines of the file, and a line `@@run command` by what the command prints, both copied by a program.",
		"Paths and commands are relative to `worktree`. It is refused, with the reasons, when a file, a range or an output does not exist, when you typed a code block yourself, or when it is too long.",
	].join(" "),
	promptSnippet: "Hand a brief or answers over to the reasoner, with quotes copied by a program",
	parameters: Type.Object({
		worktree: Type.String({ description: "Absolute path of the task's worktree." }),
		markdown: Type.String({ description: "The whole text, with @@file and @@run lines where code, logs, tables or numbers belong." }),
	}),
	defaultActive: false,
	async execute(_toolCallId, { worktree, markdown }) {
		const { text, tokens, quoted } = expand(worktree, markdown);
		return { content: [{ type: "text", text: `Handed over: about ${tokens} tokens, ${quoted}% of it quoted.` }], details: { text }, terminate: true };
	},
});

export function registerHandovers(pi: ExtensionAPI): void {
	pi.registerTool(askScout);
	pi.registerTool(handOver);
}
