import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { SHIPPED } from "./flow.ts";

const MAX_RULES = 12_000;
const WATCHER = path.join(path.dirname(fs.realpathSync(fileURLToPath(import.meta.url))), "watch.js");

export const notesFile = (root: string) => path.join(root, "NOTES.md");
export const rulesFile = (root: string) => path.join(root, "RULES.md");

export function readRules(root: string): string {
	try {
		return fs.readFileSync(rulesFile(root), "utf-8").trim().slice(0, MAX_RULES);
	} catch {
		return "";
	}
}

// Part of the system prompt, so the paths and the rules are still known after a compaction, and the
// user finds both files in the same place in every session.
export function filesText(root: string): string {
	const rules = readRules(root);
	return [
		"Files of this session:",
		`- Notes: ${notesFile(root)}. Yours: state, decisions, open follow-ups, promises, the watcher's limits, next steps. Keep it short and current, and read it after a compaction.`,
		`- Rules: ${rulesFile(root)}. What the user decides about how this session works, one list item each. Every agent of a task gets this file by itself with its next prompt; other subagents need its path in their task.`,
		`- Flows: ${path.join(root, "flows")}/<name>.js, yours to write; those in ~/.pi/agent/orchestrator.d/flows/ are for every session, and ${SHIPPED} has the ones that ship, with a README on how to write one.`,
		`- Starter for the watcher of rule 12: ${WATCHER}. Run it in the background like this, with your own limits:`,
		"```js",
		'// @options: {"defer": true, "timeout_ms": 86400000}',
		`const watch = eval((await tools.bash({ command: "cat ${WATCHER}", timeout: 30 })).output);`,
		"return await watch({ atLeast: 5 });",
		"```",
		rules ? `\nThe session's rules now:\n\n${rules}` : "\nThe session has no rules of its own yet.",
	].join("\n");
}
