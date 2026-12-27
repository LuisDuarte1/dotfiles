import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const ASK_SCOUT = "ask_scout";
export const HAND_OVER = "hand_over";

const MAX_TOKENS = 60_000;
const CHARS_PER_TOKEN = 3.6;
const MAX_RUN_LINES = 400;
const RUN_TIMEOUT_MS = 120_000;

export interface Brief {
	text: string;
	tokens: number;
	quoted: number;
}

const FILE = /^\s*@@file\s+(\S+?)(?::(\d+)(?:-(\d+))?)?\s*$/;
const RUN = /^\s*@@run\s+(.+)$/;
const FENCE = /^\s*(`{3,}|~{3,})/;

function block(title: string, text: string): string {
	let fence = "```";
	while (text.includes(fence)) fence += "`";
	return `${fence} ${title}\n${text.replace(/\n+$/, "")}\n${fence}`;
}

// Turns a draft into the brief: code puts in every quote, so what the reasoner reads is what the file
// or the command says. A model that types a quote shortens it or gets a number wrong, and nobody sees it.
export function expand(root: string, draft: string): Brief {
	const errors: string[] = [];
	const parts: string[] = [];
	const seen = new Set<string>();
	let quoted = 0;
	let fence: string | undefined;
	const quote = (title: string, text: string) => {
		parts.push(block(title, text));
		quoted += text.length;
	};

	draft.split("\n").forEach((line, index) => {
		const at = `line ${index + 1}`;
		const marker = FENCE.exec(line)?.[1];
		if (fence) {
			if (marker?.startsWith(fence)) fence = undefined;
			return;
		}
		if (marker) {
			fence = marker;
			errors.push(`${at}: a code block that you typed. Use @@file or @@run, so that the text is copied and not written again.`);
			return;
		}
		const file = FILE.exec(line);
		const run = RUN.exec(line);
		if (file) {
			const [, name, from, to] = file;
			const full = path.resolve(root, name.replace(/^~(?=\/)/, os.homedir()));
			let lines: string[];
			try {
				lines = fs.readFileSync(full, "utf-8").split("\n");
			} catch (error) {
				errors.push(`${at}: ${(error as Error).message}`);
				return;
			}
			if (lines.at(-1) === "") lines.pop();
			const first = from ? Number(from) : 1;
			const last = Math.min(to ? Number(to) : from ? first : lines.length, lines.length);
			if (first < 1 || first > lines.length || last < first) {
				errors.push(`${at}: ${name} has ${lines.length} lines, asked for ${first}-${to ?? first}`);
				return;
			}
			const numbers = Array.from({ length: last - first + 1 }, (_, i) => first + i);
			// A place that is quoted twice is paid for in every later call of the reasoner.
			// The reference tells it where to look instead.
			if (numbers.every((number) => seen.has(`${full}:${number}`))) {
				parts.push(`(quoted above: ${name}:${first}-${last})`);
				return;
			}
			for (const number of numbers) seen.add(`${full}:${number}`);
			quote(`${name}:${first}-${last}`, numbers.map((number) => `${number} ${lines[number - 1]}`).join("\n"));
		} else if (run) {
			const { stdout, stderr, status, error } = spawnSync("bash", ["-c", run[1]], { cwd: root, encoding: "utf-8", timeout: RUN_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 });
			const count = (stdout ?? "").trimEnd().split("\n").length;
			if (error) errors.push(`${at}: ${error.message}: ${run[1]}`);
			else if (!stdout.trim()) errors.push(`${at}: no output (status ${status}): ${run[1]} ${stderr.slice(0, 300)}`.trim());
			else if (count > MAX_RUN_LINES) errors.push(`${at}: ${count} lines of output, at most ${MAX_RUN_LINES} are useful; narrow it down: ${run[1]}`);
			else quote(`$ ${run[1]}`, stdout);
		} else parts.push(line);
	});

	const text = parts.join("\n").trim();
	const tokens = Math.round(text.length / CHARS_PER_TOKEN);
	if (!text && errors.length === 0) errors.push("it is empty");
	if (tokens > MAX_TOKENS) errors.push(`about ${tokens} tokens, at most ${MAX_TOKENS} are allowed; leave out what matters least`);
	if (errors.length > 0) throw new Error(`Not handed over. Fix this and call it again with the whole text:\n${errors.map((error) => `- ${error}`).join("\n")}`);
	return { text, tokens, quoted: Math.round((100 * quoted) / text.length) };
}
