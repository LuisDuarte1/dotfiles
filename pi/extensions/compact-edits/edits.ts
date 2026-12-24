const FILE_LISTS = /\n*<(read|modified)-files>[\s\S]*?<\/\1-files>/g;
const TURN = /\n*---\n+\*\*Turn Context \(split turn\):\*\*\n*/;

export const SYSTEM =
	"You are a context summarization assistant. Do not continue the conversation and do not answer questions in it. Output only the edits.";

/** pi's own summaries end with the turn they cut and with every file ever touched. The turn is
 * outdated by now, and the lists reached 57k tokens that each later request had to read again. */
export function split(summary: string): { lines: string[]; turn: string } {
	const [old, ...turn] = summary.replace(FILE_LISTS, "").split(TURN);
	return { lines: old.split("\n"), turn: turn.join("\n\n") };
}

export function prompt(lines: string[], turn: string, conversation: string, focus?: string): string {
	const size = lines.join("\n").length;
	const grown = ` The summary has grown to ${size} characters; get it below 70000 by deleting what matters least.`;
	return `<conversation>
${turn && `[Summary of the turn before]:\n${turn}\n\n`}${conversation}
</conversation>

<summary>
${lines.map((line, i) => `${i + 1}| ${line}`).join("\n")}
</summary>

The numbered lines are the running summary of a long session. After your edits it is all that is left of the conversation above, for the agent that goes on with the work. Bring it up to date with edits only: every line you do not mention stays exactly as it is, so never repeat a line that is still right.

Go through the summary once from top to bottom and check each line against the conversation. Change or delete every line that is no longer true, above all in the parts about progress, next steps and current state. Then add what is new: every instruction of the user, the latest state of each task with its branch and commit, what waits for what, decisions with their reason, what was tried and rejected with its numbers, and exact paths, hashes, numbers, commands and errors that later work needs.
Delete a line only when it is no longer true, or when its work is finished and cannot matter again; when in doubt, keep it. Never drop an instruction or preference of the user that still holds.${size > 80000 ? grown : ""}${focus ? `\n\nAdditional focus: ${focus}` : ""}

Use only these three commands, each at the start of a line:

@@ DELETE 12-14, 20
@@ REPLACE 31-32
the new text for these lines
@@ ADD 40
new lines that go after line 40`;
}

function range(spec: string, last: number): number[] {
	return spec.split(",").flatMap((part) => {
		const m = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/.exec(part);
		const from = Number(m?.[1]);
		const to = Number(m?.[2] ?? m?.[1]);
		if (!m || to > last || from > to) throw new Error(`no such lines: ${part.trim()}`);
		return Array.from({ length: to - from + 1 }, (_, i) => from + i);
	});
}

/** Throws on anything that is not a clean edit: the summary replaces the conversation for good,
 * so a reply that is only half understood must never become one. */
export function apply(lines: string[], reply: string): string {
	const added = new Map<number, string[]>();
	const dropped = new Set<number>();
	let into: string[] | undefined;
	let commands = 0;
	for (const line of reply.split("\n")) {
		const m = /^@@ (DELETE|REPLACE|ADD) (.*)$/.exec(line);
		if (!m) {
			if (into) into.push(line);
			else if (line.trim()) throw new Error(`not an edit: ${line.slice(0, 80)}`);
			continue;
		}
		commands++;
		const numbers = range(m[2], lines.length);
		into = undefined;
		if (m[1] !== "ADD") for (const n of numbers) dropped.add(n);
		if (m[1] === "DELETE") continue;
		const at = m[1] === "ADD" ? numbers[numbers.length - 1] : numbers[0];
		into = added.get(at) ?? [];
		added.set(at, into);
	}
	if (commands === 0) throw new Error("no edits");
	const out = [...(added.get(0) ?? [])];
	lines.forEach((line, i) => {
		if (!dropped.has(i + 1)) out.push(line);
		out.push(...(added.get(i + 1) ?? []));
	});
	const summary = out.join("\n").trim();
	if (summary.length < lines.join("\n").length / 2) throw new Error("the edits drop more than half of the summary");
	return summary;
}
