import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { RepoConfig } from "./config.ts";
import { describeConfig } from "./config.ts";
import type { AgentSpec } from "./flow.ts";
import { type AgentResult, LAND, type StepResult, type Task } from "./loop.ts";
import { type FlowDeps, nameOf } from "./steps.ts";
import type { PromptKind } from "./time.ts";

// The scripts belong to this checkout, so a task runs the version that matches this code even
// where ~/.local/bin is not on PATH.
const BIN = path.resolve(path.dirname(fs.realpathSync(fileURLToPath(import.meta.url))), "..", "..", "..", "bin");
const CHECK = path.join(BIN, "orch-check");
const LAND_SCRIPT = path.join(BIN, "orch-land");

const MAX_OUTPUT = 6_000;
const MAX_DIFF = 40_000;
const MAX_WHOLE_DIFF = 250_000;
const TAIL: Record<string, number> = { check: 500, test: 2_000, measure: 8_000 };

const plain = (text: string) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
const tail = (text: string, max: number) => (text.length > max ? `…${text.slice(-max)}` : text);
const quoted = (text: string) => (/^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`);

export interface Ran {
	code: number;
	output: string;
	seconds: number;
}

export function command(file: string, args: string[], cwd: string, signal?: AbortSignal): Promise<Ran> {
	return new Promise((resolve, reject) => {
		const started = Date.now();
		// Its own process group, so stopping a task also ends the builds and tests the script started,
		// which would otherwise go on and hold their slot.
		const child = spawn(file, args, { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
		let output = "";
		const collect = (chunk: string) => {
			output = (output + chunk).slice(-200_000);
		};
		child.stdout.setEncoding("utf-8").on("data", collect);
		child.stderr.setEncoding("utf-8").on("data", collect);
		const stop = () => {
			try {
				if (child.pid) process.kill(-child.pid, "SIGTERM");
			} catch {}
		};
		if (signal?.aborted) stop();
		signal?.addEventListener("abort", stop, { once: true });
		child.on("error", reject);
		child.on("close", (code) => {
			signal?.removeEventListener("abort", stop);
			resolve({ code: code ?? 1, output: plain(output).trim(), seconds: Math.round((Date.now() - started) / 1000) });
		});
	});
}

export async function repoId(cwd: string): Promise<string | undefined> {
	const { code, output } = await command(CHECK, ["--dir", cwd, "--repo-id"], cwd).catch(() => ({ code: 1, output: "" }));
	return code === 0 ? output.trim() : undefined;
}

// The subagent tool appends who steered it and which thread it was after the answer, where they
// would end up inside the last section of a spec.
export function answerOf(text: string): string {
	return text
		.replace(/\n\n\[(?:subagent "[^"\n]*"|[\w-]+) · [^\]\n]*\](?=\s*(?:\n\[|$))[^]*$/, "")
		.replace(/\n\n---\n(?:You steered this subagent|The user sent this subagent extra instructions) while it ran:\n[^]*$/, "")
		.trim();
}

const STEP_LINE = /^(?:Error: )?(check|test|measure) (?:passed|failed with status (\d+)) \(\w+ ran (\d+)s, waited (\d+)s\)/gm;

export function stepResults(output: string, logs: string): StepResult[] {
	const results: StepResult[] = [];
	let from = 0;
	for (const match of output.matchAll(STEP_LINE)) {
		const [, step, status, ran] = match;
		const log = path.join(logs, `${step}.log`);
		const code = Number(status ?? 0);
		const errors = output.slice(from, match.index).trim();
		from = match.index + match[0].length;
		let full = "";
		try {
			full = plain(fs.readFileSync(log, "utf-8"));
		} catch {}
		results.push({ step, code, seconds: Number(ran), log, output: code ? tail(errors, MAX_OUTPUT) : tail(full.trim(), TAIL[step]) });
	}
	return results;
}

export interface Live {
	task: Task;
	controller: AbortController;
	agent?: string;
	log?: string;
}

export interface DepsInit {
	live: Live;
	dir: string;
	config: RepoConfig;
	callAgent(agent: AgentSpec, prompt: string, kind?: PromptKind): Promise<AgentResult>;
	rules(): string;
	save(task: Task): void;
}

export function agentName(task: Task, agent: AgentSpec): string {
	const name = nameOf(agent);
	if (name === "reasoner") return task.name;
	return `${task.name}-${name === "implementer" ? "impl" : name}`;
}

const EDIT_TOOLS = new Set(["edit", "write"]);

// Omitting `tools` leaves pi's defaults active, which include edit and write; an explicit tool
// list only permits edits when it names at least one of them.
export function mayEdit(tools: string[] | undefined): boolean {
	return tools === undefined || tools.some((tool) => EDIT_TOOLS.has(tool));
}

// Only files this task wrote outside its worktree and named in this prompt are handed to a
// transport, so unrelated or private host paths mentioned in text are never mirrored.
export function mentionedFiles(task: Task, dir: string, prompt: string): string[] {
	const candidates = new Set<string>();
	for (const result of task.results) if (result.log) candidates.add(result.log);
	if (task.spec?.file) candidates.add(task.spec.file);
	candidates.add(path.join(dir, "change.diff"));
	const worktree = path.resolve(task.worktree);
	return [...candidates].filter((file) => {
		if (!prompt.includes(file)) return false;
		const resolved = path.resolve(file);
		const rel = path.relative(worktree, resolved);
		if (!rel.startsWith("..") && !path.isAbsolute(rel)) return false;
		try {
			return fs.statSync(resolved).isFile();
		} catch {
			return false;
		}
	});
}

export function createDeps({ live, dir, config, callAgent, rules, save }: DepsInit): FlowDeps {
	const { signal } = live.controller;
	const logs = path.join(dir, "logs");
	fs.mkdirSync(logs, { recursive: true });
	const base = (task: Task) => (task.base ? ["--base", task.base] : []);
	const git = async (task: Task, ...args: string[]) => (await command("git", ["-C", task.worktree, ...args], task.worktree, signal)).output;
	const head = (task: Task) => git(task, "rev-parse", "--short", "HEAD");
	const start = (task: Task) => git(task, "merge-base", task.base ?? config.base, "HEAD");
	const commits = async (task: Task) => (await git(task, "log", "--reverse", "--format=%h %s", `${await start(task)}..HEAD`)).split("\n").filter(Boolean);
	const script = async (log: string, file: string, args: string[], task: Task): Promise<Ran> => {
		live.log = path.join(logs, log);
		try {
			const ran = await command(file, args, task.worktree, signal);
			if (signal.aborted) throw new Error("stopped");
			return ran;
		} finally {
			live.log = undefined;
		}
	};
	return {
		agent: (_task, agent, prompt, kind) => callAgent(agent, prompt, kind),
		head,
		async check(task) {
			const log = path.join(logs, "check.log");
			const ran = await script("check.log", CHECK, ["--dir", task.worktree, ...base(task), "--log", log], task);
			return { step: "check", code: ran.code, seconds: ran.seconds, output: tail(ran.output, MAX_OUTPUT), log };
		},
		async prepare(task, { measure } = {}) {
			const message = path.join(dir, "commit.txt");
			fs.writeFileSync(message, `${task.spec?.commit ?? task.goal}\n`);
			const args = ["--dir", task.worktree, ...base(task), "--message-file", message, "--logs", logs, ...(task.committed ? ["--amend"] : []), ...(measure === false ? ["--no-measure"] : [])];
			const ran = await script("test.log", LAND_SCRIPT, args, task);
			return { code: ran.code, output: tail(ran.output, MAX_OUTPUT), results: stepResults(ran.output, logs), commit: await head(task) };
		},
		async push(task) {
			const message = path.join(dir, "commit.txt");
			if (task.reword) fs.writeFileSync(message, `${task.spec?.commit}\n`);
			const args = ["--dir", task.worktree, ...base(task), "--logs", logs, "--push", ...(task.reword ? ["--message-file", message] : [])];
			const ran = await script("push.log", LAND_SCRIPT, args, task);
			return { step: "push", code: ran.code, seconds: ran.seconds, output: tail(ran.output, MAX_OUTPUT), ...(ran.code === 0 ? { commit: await head(task), commits: await commits(task) } : {}) };
		},
		changed: async (task) => (await git(task, "status", "--porcelain")) !== "",
		async diff(task, { whole } = {}) {
			// From where the branch left its base, because a task can have several commits, and one that is
			// judged alone hides what the earlier ones did.
			const from = await start(task);
			const list = `Commits:\n${(await commits(task)).map((commit) => `- ${commit}`).join("\n")}\n\n`;
			const diff = await git(task, "diff", from, "HEAD");
			if (diff.length <= (whole ? MAX_WHOLE_DIFF : MAX_DIFF)) return `${list}\`\`\`\`diff\n${diff}\n\`\`\`\``;
			const file = path.join(dir, "change.diff");
			fs.writeFileSync(file, diff);
			return `${list}The diff is large, so ${whole ? "ask your scout for the parts you need, it is" : "read it"} in ${file}. Overview:\n\n${await git(task, "diff", "--stat", from, "HEAD")}`;
		},
		saveSpec(_task, number, text) {
			const file = path.join(dir, `spec-${number}.md`);
			fs.writeFileSync(file, `${text}\n`);
			return file;
		},
		saveBrief(_task, number, text) {
			const file = path.join(dir, `brief-${number}.md`);
			fs.writeFileSync(file, `${text}\n`);
			return file;
		},
		rules,
		save,
		checkCommand: (task) => [CHECK, "--dir", task.worktree, ...base(task)].map(quoted).join(" "),
		commands: (task) => describeConfig(config, task.base),
		now: () => Date.now(),
	};
}

export function describeLive({ task, agent, log }: Live, now: number) {
	const seconds = (from: number) => Math.max(0, Math.round((now - from) / 1000));
	let silentSeconds: number | undefined;
	try {
		if (log) silentSeconds = Math.min(seconds(task.stepAt), seconds(fs.statSync(log).mtimeMs));
	} catch {
		silentSeconds = seconds(task.stepAt);
	}
	return { ...describeTask(task, now), agent, log, silentSeconds };
}

export function describeTask(task: Task, now: number) {
	return {
		name: task.name,
		goal: task.goal.replace(/\s+/g, " ").slice(0, 200),
		status: task.status,
		step: task.step,
		stepSeconds: Math.max(0, Math.round((now - task.stepAt) / 1000)),
		seconds: Math.max(0, Math.round((now - task.startedAt) / 1000)),
		waitingFor: task.waiting?.for,
		worktree: task.worktree,
		specs: task.spec?.number ?? 0,
		cost: Number(task.cost.toFixed(4)),
		costs: task.costs,
		models: task.models,
		flow: task.flow?.name,
	};
}

export { LAND };
