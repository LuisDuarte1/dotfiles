import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const ASK_SCOUT = "ask_scout";
export const HAND_OVER = "hand_over";

export const MAX_BRIEF_TOKENS = 60_000;
export const MAX_ANSWER_TOKENS = 25_000;
const CHARS_PER_TOKEN = 3.6;
const MAX_RUN_LINES = 400;
const RUN_TIMEOUT_MS = 120_000;
const MAX_LARGEST_QUOTES = 10;

export interface Brief {
	text: string;
	tokens: number;
	quoted: number;
}

export interface DraftEdit {
	drop?: number[];
	replace?: { line: number; text: string }[];
}

// Edits a refused draft by its 1-based line numbers, so a scout that hit a size limit or a bad
// directive does not have to send the whole text again.
export function editDraft(draft: string, { drop = [], replace = [] }: DraftEdit): string {
	const lines = draft.split("\n");
	const bad = (line: number) => !Number.isInteger(line) || line < 1 || line > lines.length;
	const dropped = new Set<number>();
	for (const line of drop) {
		if (bad(line)) throw new Error(`Invalid line ${line} in \`drop\`: your last draft has ${lines.length} lines.`);
		dropped.add(line);
	}
	const replaced = new Map<number, string>();
	for (const item of replace) {
		if (bad(item.line)) throw new Error(`Invalid line ${item.line} in \`replace\`: your last draft has ${lines.length} lines.`);
		if (dropped.has(item.line)) throw new Error(`Line ${item.line} is in both \`drop\` and \`replace\`.`);
		if (replaced.has(item.line)) throw new Error(`Line ${item.line} appears twice in \`replace\`.`);
		replaced.set(item.line, item.text);
	}
	return lines
		.flatMap((line, index) => {
			const number = index + 1;
			if (dropped.has(number)) return [];
			return replaced.has(number) ? [replaced.get(number) as string] : [line];
		})
		.join("\n");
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
export function expand(root: string, draft: string, maxTokens = MAX_BRIEF_TOKENS, runTimeoutMs = RUN_TIMEOUT_MS): Brief {
	const errors: string[] = [];
	const parts: string[] = [];
	const seen = new Set<string>();
	const quotes: { line: number; title: string; tokens: number }[] = [];
	let quoted = 0;
	let fence: string | undefined;
	const quote = (line: number, title: string, text: string) => {
		const fenced = block(title, text);
		parts.push(fenced);
		quoted += text.length;
		quotes.push({ line, title, tokens: Math.round(fenced.length / CHARS_PER_TOKEN) });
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
			quote(index + 1, `${name}:${first}-${last}`, numbers.map((number) => `${number} ${lines[number - 1]}`).join("\n"));
		} else if (run) {
			const { stdout, stderr, status, signal, error } = spawnSync("bash", ["-c", run[1]], { cwd: root, encoding: "utf-8", timeout: runTimeoutMs, maxBuffer: 32 * 1024 * 1024 });
			const count = (stdout ?? "").trimEnd().split("\n").length;
			if (error) errors.push(`${at}: ${error.message}: ${run[1]}`);
			// Empty output is often the answer itself (e.g. a search with no callers), so record
			// it with the exit code instead of refusing; spawn failures and timeouts still refuse.
			else if (!stdout.trim()) {
				const note = `(no output, exit ${status ?? signal ?? "unknown"})`;
				const err = stderr?.trim() ? `\n${stderr.trim().slice(0, 300)}` : "";
				quote(index + 1, `$ ${run[1]}`, `${note}${err}`);
			} else if (count > MAX_RUN_LINES) errors.push(`${at}: ${count} lines of output, at most ${MAX_RUN_LINES} are useful; narrow it down: ${run[1]}`);
			else quote(index + 1, `$ ${run[1]}`, stdout);
		} else parts.push(line);
	});

	const text = parts.join("\n").trim();
	const tokens = Math.round(text.length / CHARS_PER_TOKEN);
	if (!text && errors.length === 0) errors.push("it is empty");
	if (tokens > maxTokens) {
		const biggest = [...quotes]
			.sort((a, b) => b.tokens - a.tokens)
			.slice(0, MAX_LARGEST_QUOTES)
			.map(({ line, title, tokens: size }) => `  line ${line}: ${title} (~${size} tokens)`);
		const list = biggest.length > 0 ? ` Largest quotes:\n${biggest.join("\n")}` : "";
		errors.push(`about ${tokens} tokens, at most ${maxTokens} are allowed; leave out what matters least.${list}`);
	}
	if (errors.length > 0) {
		throw new Error(
			`Not handed over. Fix this and call it again with \`markdown\`, or with \`drop\`/\`replace\` to edit your last draft:\n${errors.map((error) => `- ${error}`).join("\n")}`,
		);
	}
	return { text, tokens, quoted: Math.round((100 * quoted) / text.length) };
}
