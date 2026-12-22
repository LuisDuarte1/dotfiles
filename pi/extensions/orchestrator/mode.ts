export const MODE_ENTRY = "orchestrator-mode";
export const OPUS_COMPACT_AT = 300_000;

interface Entry {
	type: string;
	customType?: string;
	data?: unknown;
}

// The mode belongs to the conversation, so it is read from the branch: a restart, a reload and a
// fork keep it, and /tree back to before it was switched on also switches it off.
export function modeOf(branch: readonly Entry[]): boolean {
	const entry = branch.findLast((e) => e.type === "custom" && e.customType === MODE_ENTRY);
	return (entry?.data as { on?: boolean } | undefined)?.on === true;
}

// Each orchestrator turn re-reads the whole context, and Opus would only compact near 935k. Other
// models keep pi's own limit, which for them is already lower.
export function compactLimit(modelId: string | undefined, env: NodeJS.ProcessEnv = process.env): number | undefined {
	const override = Number(env.PI_ORCHESTRATOR_COMPACT_AT);
	if (override > 0) return override;
	return modelId && /claude-opus/.test(modelId) ? OPUS_COMPACT_AT : undefined;
}

export const COMPACT_INSTRUCTIONS = [
	"This session is an orchestrator that runs other agents. Keep, with names and exact values:",
	"every running, paused or waiting task and subagent, its goal, state and worktree;",
	"decisions and their reasons; rules the user gave for this session; what was promised to other people and what they were told;",
	"open follow-ups and questions; the current limits of the script that watches for stuck work; measured results that later work is compared with; and the next steps.",
	"Leave out code, diffs and logs; name the files instead.",
].join(" ");
