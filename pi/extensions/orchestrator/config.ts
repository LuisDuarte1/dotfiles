import * as fs from "node:fs";
import * as path from "node:path";

export interface RepoConfig {
	format?: string | Record<string, string>;
	check: string;
	test?: string;
	measure?: string;
	base: string;
	push?: string;
	slots?: number;
	measureSlots?: number;
	commitFlags?: string;
	flow?: string;
	args?: Record<string, unknown>;
}

export const configPath = (agentDir: string, repo: string) => path.join(agentDir, "orchestrator.d", `${repo}.json`);

export function readConfig(file: string): RepoConfig | undefined {
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf-8");
	} catch {
		return undefined;
	}
	let config: RepoConfig;
	try {
		config = JSON.parse(raw);
	} catch (error) {
		throw new Error(`${file}: ${(error as Error).message}`);
	}
	for (const key of ["check", "base"] as const) {
		if (typeof config?.[key] !== "string" || !config[key].trim()) throw new Error(`${file}: \`${key}\` must be a command or branch`);
	}
	if (config.flow !== undefined && typeof config.flow !== "string") throw new Error(`${file}: \`flow\` must be the name of a flow`);
	if (config.args !== undefined && (typeof config.args !== "object" || config.args === null || Array.isArray(config.args))) throw new Error(`${file}: \`args\` must be an object`);
	return config;
}

export function describeConfig(config: RepoConfig, base = config.base): string {
	const commands = (["check", "test", "measure"] as const).map((key) => `- ${key}: ${config[key] ? `\`${config[key]}\`` : "(none configured)"}`);
	return [`Base: ${base}`, "What runs on the change before it lands:", ...commands].join("\n");
}

export function setupText(file: string, cwd: string): string {
	return [
		`Orchestrator mode is on, but this repo has no config yet: ${file}. Without it, \`delegate\` cannot check or land anything.`,
		`Work it out now for the repo in ${cwd}, from its AGENTS.md, CONTRIBUTING.md, build files and CI. The repo's own rules win over everything else. Write JSON with:`,
		[
			'- `format`: a formatter that runs locally and fixes files in place, as `{ "<glob>": "<command with {files}>" }`, for example `{ "*.rs": "rustfmt {files}" }`. Leave it out if there is none.',
			"- `check` (required): compile and lint, only what changed if the tools can. `$ORCH_FILES` has the changed files, one per line, and `$ORCH_BASE` the base. With Bazel, run this and the next two in shared worktrees (rule 16).",
			"- `test`: the tests that must pass before a push, scoped to the change if possible.",
			"- `measure`: a benchmark or similar, if the project has one.",
			"- `base` (required): the branch work lands on, such as `origin/main`.",
			"- `push`: the remote to push branches to (default `origin`). `commitFlags`: extra flags such as `-s`. `slots`: how many checks and tests may run at once here (default 3), and `measureSlots` how many measurements (default 1; more only if they do not disturb each other, as on remote machines). `flow` and `args`: the flow that tasks run by default, only if the user wants another one.",
		].join("\n"),
		"Then run each command once in a worktree, in the background, with `orch-check --dir <worktree> --step <check|test|measure>`. Fix the config until they work, and show the user the config and how long each step took. Ask only what you cannot find out.",
	].join("\n\n");
}
