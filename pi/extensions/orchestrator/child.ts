// The tools with which the agents of a task pass work on to each other. They end the turn, and their
// data goes to the loop. Agreeing on a text format instead lost questions: the model thought it had asked.

import * as fs from "node:fs";
import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ASK_SCOUT, editDraft, expand, HAND_OVER, MAX_ANSWER_TOKENS, MAX_BRIEF_TOKENS } from "./brief.ts";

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

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (part && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : ""))
		.join("");
}

// Answers carry a tighter budget than the initial brief, and scanning the branch keeps the right
// limit even after a retry, steer, or resumed session.
function limitFromBranch(ctx: ExtensionContext): number {
	const branch = ctx.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const text = messageText(entry.message.content);
		if (text.includes("The reasoner asks:\n\n")) return MAX_ANSWER_TOKENS;
		if (text.includes("Write the brief for a spec")) return MAX_BRIEF_TOKENS;
	}
	return MAX_BRIEF_TOKENS;
}

export function registerHandovers(pi: ExtensionAPI): void {
	let lastDraft: string | undefined;
	pi.on("before_agent_start", () => {
		lastDraft = undefined;
	});
	pi.registerTool(askScout);
	pi.registerTool(
		defineTool({
			name: HAND_OVER,
			label: "Hand over",
			description: [
				"Hand a brief or answers over to the reasoner. Your turn ends here.",
				"In `markdown`, a line `@@file path:10-40` is replaced by those lines of the file, and a line `@@run command` by what the command prints, both copied by a program.",
				"Paths and commands are relative to `worktree`. A command that prints nothing is kept with its exit code. It is refused, with the reasons, when a file or range does not exist, when a command fails to start, times out or prints too many lines, when you typed a code block yourself, or when it is too long.",
				"After a refusal you may omit `markdown` and pass `drop` or `replace` to edit your last draft by its 1-based line numbers instead of sending the whole text again.",
			].join(" "),
			promptSnippet: "Hand a brief or answers over to the reasoner, with quotes copied by a program",
			parameters: Type.Object({
				worktree: Type.Optional(Type.String({ description: "Path of the task's worktree; defaults to the current working directory." })),
				markdown: Type.Optional(
					Type.String({
						description: "The whole text, with @@file and @@run lines where code, logs, tables or numbers belong. Omit to edit your last refused draft with `drop` or `replace`.",
					}),
				),
				drop: Type.Optional(Type.Array(Type.Number(), { description: "1-based line numbers to remove from your last refused draft." })),
				replace: Type.Optional(
					Type.Array(
						Type.Object({
							line: Type.Number({ description: "1-based line number in your last refused draft." }),
							text: Type.String({ description: "Replacement text for that line." }),
						}),
						{ description: "Lines to replace in your last refused draft." },
					),
				),
			}),
			defaultActive: false,
			async execute(_toolCallId, { worktree, markdown, drop, replace }, _signal, _onUpdate, ctx) {
				const editing = (drop?.length ?? 0) > 0 || (replace?.length ?? 0) > 0;
				if (markdown !== undefined && editing) throw new Error("Pass either `markdown` or `drop`/`replace`, not both.");
				let draft: string;
				if (markdown !== undefined) {
					draft = markdown;
				} else {
					if (lastDraft === undefined) throw new Error("There is no refused draft to edit; pass `markdown`.");
					if (!editing) throw new Error("Pass `markdown`, or `drop`/`replace` to edit your last draft.");
					draft = editDraft(lastDraft, { drop, replace });
				}
				lastDraft = draft;
				const root = worktree && fs.existsSync(worktree) ? worktree : ctx.cwd;
				const { text, tokens, quoted } = expand(root, draft, limitFromBranch(ctx));
				lastDraft = undefined;
				return { content: [{ type: "text", text: `Handed over: about ${tokens} tokens, ${quoted}% of it quoted.` }], details: { text }, terminate: true };
			},
		}),
	);
}

export default registerHandovers;
