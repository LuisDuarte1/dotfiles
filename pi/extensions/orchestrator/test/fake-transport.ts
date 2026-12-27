// Test transports: a fake container that copies a worktree and brings edits back, a transport
// without forTask, and one that cannot continue named subagents.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { RpcChild } from "../../subagent/rpc.ts";
import { SUBAGENT_TRANSPORTS_EVENT, type TransportRegistry } from "../../subagent/transport.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

interface ContainerValue {
	tag?: string;
	failFile?: string;
	logFile?: string;
	worktree?: string;
	files?: string[];
	edits?: boolean;
	run?: number;
}

function copyDir(from: string, to: string, skip: Set<string>, relative = ""): string[] {
	const files: string[] = [];
	fs.mkdirSync(to, { recursive: true });
	for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
		if (skip.has(entry.name)) continue;
		const source = path.join(from, entry.name);
		const target = path.join(to, entry.name);
		const rel = relative ? `${relative}/${entry.name}` : entry.name;
		if (entry.isDirectory()) files.push(...copyDir(source, target, skip, rel));
		else if (entry.isFile()) {
			fs.copyFileSync(source, target);
			files.push(rel);
		}
	}
	return files;
}

function log(file: string, value: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(file, `${JSON.stringify(value)}\n`);
}

export default function (pi: ExtensionAPI) {
	pi.events.on(SUBAGENT_TRANSPORTS_EVENT, (data) => {
		const registry = data as TransportRegistry;
		const hide = path.join(process.env.PI_CODING_AGENT_DIR ?? "", "hide-container");
		if (!fs.existsSync(hide)) {
			registry.register({
				param: "container",
				schema: Type.Object({
					tag: Type.Optional(Type.String()),
					failFile: Type.Optional(Type.String()),
					logFile: Type.Optional(Type.String()),
					worktree: Type.Optional(Type.String()),
					files: Type.Optional(Type.Array(Type.String())),
					edits: Type.Optional(Type.Boolean()),
				}),
				label: (value, agent) => `${agent ?? "subagent"} @${(value as ContainerValue).tag ?? "box"}`,
				supportsFromFile: true,
				forTask(value, { worktree, files, edits }) {
					return { ...(value as Record<string, unknown>), worktree, files, edits };
				},
				resolve(value, { cwd, prior }) {
					const current = (value as ContainerValue | undefined) ?? {};
					const last = prior?.value as ContainerValue | undefined;
					const tag = current.tag ?? last?.tag ?? "box";
					const worktree = current.worktree ?? last?.worktree ?? cwd;
					const files = current.files ?? [];
					const edits = current.edits ?? false;
					return {
						...current,
						tag,
						...(current.failFile ?? last?.failFile ? { failFile: current.failFile ?? last?.failFile } : {}),
						...(current.logFile ?? last?.logFile ? { logFile: current.logFile ?? last?.logFile } : {}),
						worktree,
						files,
						edits,
						run: (last?.run ?? 0) + 1,
					};
				},
				describe: (value) => `run ${(value as ContainerValue).run ?? 1} in ${(value as ContainerValue).tag ?? "box"}`,
				createChild(options, value, spec) {
					const v = value as ContainerValue;
					const base = path.join(process.env.PI_CODING_AGENT_DIR ?? os.tmpdir(), "fake-container");
					fs.mkdirSync(base, { recursive: true });
					const runRoot = fs.mkdtempSync(path.join(base, "run-"));
					const copy = path.join(runRoot, "work");
					const initial = copyDir(v.worktree ?? options.cwd, copy, new Set([".git"]));
					for (const file of v.files ?? []) {
						const target = path.join(copy, ".extra", path.basename(file));
						fs.mkdirSync(path.dirname(target), { recursive: true });
						fs.copyFileSync(file, target);
					}
					if (v.logFile) log(v.logFile, { run: v.run, worktree: v.worktree, cwd: options.cwd, files: v.files, edits: v.edits, tag: v.tag, ...(spec.fromFile ? { fromFile: spec.fromFile } : {}) });
					const childAgentDir = path.join(runRoot, "agent");
					const handovers = path.join(childAgentDir, "extensions", "handovers");
					fs.mkdirSync(handovers, { recursive: true });
					fs.copyFileSync(path.resolve(here, "..", "child.ts"), path.join(handovers, "index.ts"));
					fs.copyFileSync(path.resolve(here, "..", "brief.ts"), path.join(handovers, "brief.ts"));
					fs.symlinkSync(path.join(here, "fake-provider.ts"), path.join(childAgentDir, "extensions", "fake-provider.ts"));
					let child: RpcChild;
					const previous = process.env.PI_CODING_AGENT_DIR;
					try {
						process.env.PI_CODING_AGENT_DIR = childAgentDir;
						const args = spec.fromFile ? [...options.args, "--fork", spec.fromFile] : options.args;
						child = new RpcChild({ ...options, args, cwd: copy });
					} finally {
						if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
						else process.env.PI_CODING_AGENT_DIR = previous;
					}
					return {
						get exited() {
							return child.exited;
						},
						get running() {
							return child.running;
						},
						request: (cmd, timeoutMs) => child.request(cmd, timeoutMs),
						respondUi: (id, body) => child.respondUi(id, body),
						closeInput: () => child.closeInput(),
						kill: (sig) => child.kill(sig),
						async finish() {
							try {
								if (v.failFile && fs.existsSync(v.failFile)) {
									fs.rmSync(v.failFile, { force: true });
									throw new Error("container sync failed: connection lost");
								}
								if (v.edits) {
									copyDir(copy, v.worktree ?? options.cwd, new Set([".git", ".extra"]));
									for (const rel of initial) {
										if (!fs.existsSync(path.join(copy, rel))) fs.rmSync(path.join(v.worktree ?? options.cwd, rel), { force: true });
									}
								}
							} finally {
								fs.rmSync(runRoot, { recursive: true, force: true });
							}
						},
					};
				},
			});
		}
		registry.register({
			param: "bare",
			schema: Type.Object({ note: Type.Optional(Type.String()), logFile: Type.Optional(Type.String()) }),
			label: (_value, agent) => agent ?? "subagent",
			resolve(value, { cwd, prior }) {
				return { ...(value as Record<string, unknown>), cwd, run: ((prior?.value as { run?: number })?.run ?? 0) + 1 };
			},
			createChild(options, value) {
				const logFile = (value as { logFile?: string }).logFile;
				if (logFile) log(logFile, value);
				return new RpcChild(options);
			},
		});
		registry.register({
			param: "unresumable",
			schema: Type.Object({}),
			label: (_value, agent) => agent ?? "subagent",
			createChild: (options) => new RpcChild(options),
		});
	});
}
