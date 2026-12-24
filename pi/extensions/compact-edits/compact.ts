import type { ExtensionContext, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { apply, prompt, split, SYSTEM } from "./edits.ts";

/** pi rewrites the whole summary at every compaction, up to 38k tokens and four minutes. Editing
 * it takes half the time, and facts that did not change cannot get lost on the way. */
export function compactByEdits(serialize: (messages: SessionBeforeCompactEvent["preparation"]["messagesToSummarize"]) => string) {
	return async ({ preparation: p, customInstructions, signal }: SessionBeforeCompactEvent, ctx: ExtensionContext) => {
		if (!p.previousSummary || !ctx.model) return;
		try {
			const { lines, turn } = split(p.previousSummary);
			const talk = serialize([...p.messagesToSummarize, ...p.turnPrefixMessages]);
			const text = prompt(lines, turn, talk, customInstructions);
			const reply = await ctx.modelRegistry
				.streamSimple(
					ctx.model,
					{ systemPrompt: SYSTEM, messages: [{ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }] },
					{ reasoning: "low", cacheRetention: "none", signal },
				)
				.result();
			if (reply.stopReason !== "stop") throw new Error(reply.errorMessage ?? reply.stopReason);
			const edits = reply.content.map((block) => (block.type === "text" ? block.text : "")).join("");
			const { firstKeptEntryId, tokensBefore } = p;
			return { compaction: { summary: apply(lines, edits), firstKeptEntryId, tokensBefore, usage: reply.usage } };
		} catch (error) {
			if (signal.aborted) return;
			const why = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(`Compaction by edits failed (${why}); pi now rewrites the whole summary.`, "warning");
		}
	};
}
