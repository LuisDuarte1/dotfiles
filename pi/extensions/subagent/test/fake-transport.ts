// Transports for the subagent e2e tests: the child still runs locally, but through the transport
// hooks, so defaults, named follow-ups and footers are checked offline.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { RpcChild } from "../rpc.ts";
import { SUBAGENT_TRANSPORTS_EVENT, type TransportRegistry } from "../transport.ts";

interface Value {
	ws: string;
	run: number;
	from?: number;
	touch?: string;
	failFinish?: string;
	hangFinish?: string;
	noSessionFile?: boolean;
	logFile?: string;
}

function logLine(file: string, value: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(file, `${JSON.stringify(value)}\n`);
}

function transportArgs(args: string[], sessionDir: string, fromFile?: string): string[] {
	const next = [...args];
	const index = next.indexOf("--session-dir");
	if (index !== -1 && index + 1 < next.length) next[index + 1] = sessionDir;
	if (fromFile) next.push("--fork", fromFile);
	return next;
}

export default function (pi: ExtensionAPI) {
	pi.events.on(SUBAGENT_TRANSPORTS_EVENT, (data) => {
		const registry = data as TransportRegistry;
		registry.register({
			param: "remote",
			schema: Type.Object({
				ws: Type.Optional(Type.String()),
				touch: Type.Optional(Type.String()),
				failFinish: Type.Optional(Type.String()),
				hangFinish: Type.Optional(Type.String()),
				noSessionFile: Type.Optional(Type.Boolean()),
				logFile: Type.Optional(Type.String()),
			}),
			label: (value, agent) => `${agent ?? "subagent"} @${(value as Value).ws}`,
			supportsFromFile: true,
			resolve(value, { cwd, prior }) {
				const current = (value as { ws?: string; touch?: string; failFinish?: string; hangFinish?: string; noSessionFile?: boolean; logFile?: string } | undefined) ?? {};
				const { ws, touch, failFinish, hangFinish, noSessionFile, logFile } = current;
				const extra = {
					...(touch ? { touch } : {}),
					...(failFinish ? { failFinish } : {}),
					...(hangFinish ? { hangFinish } : {}),
					...(noSessionFile !== undefined ? { noSessionFile } : {}),
					...(logFile !== undefined ? { logFile } : {}),
				};
				if (!prior) return { ws: ws ?? path.basename(cwd), run: 1, ...extra };
				const last = prior.value as Value;
				if (ws && ws !== last.ws) throw new Error(`runs in ${last.ws}, not ${ws}`);
				const carried = {
					...(noSessionFile === undefined && last.noSessionFile !== undefined ? { noSessionFile: last.noSessionFile } : {}),
					...(logFile === undefined && last.logFile !== undefined ? { logFile: last.logFile } : {}),
				};
				return { ws: last.ws, run: last.run + 1, ...(prior.continues ? { from: last.run } : {}), ...carried, ...extra };
			},
			describe: (value) => `run ${(value as Value).run} in ${(value as Value).ws}`,
			createChild(options, value, spec) {
				const v = value as Value;
				if (v.from !== undefined && spec.fromFile !== undefined) throw new Error("remote received both from and fromFile");
				if (v.logFile) {
					logLine(v.logFile, { run: v.run, ws: v.ws, from: v.from, fromFile: spec.fromFile, model: spec.model, tools: spec.tools });
				}
				const remoteDir = path.join(process.env.PI_CODING_AGENT_DIR ?? os.tmpdir(), "remote-sessions");
				const child = new RpcChild({ ...options, args: transportArgs(options.args, remoteDir, spec.fromFile) });
				const { touch, failFinish, hangFinish, noSessionFile } = v;
				if (!touch && !failFinish && !hangFinish && !noSessionFile) return child;
				return {
					get exited() {
						return child.exited;
					},
					get running() {
						return child.running;
					},
					async request(cmd, timeoutMs) {
						const response = await child.request(cmd, timeoutMs);
						if (noSessionFile && cmd.type === "get_session_stats") {
							return {
								...response,
								data: {
									...(response.data as Record<string, unknown> | undefined),
									sessionFile: path.join(os.tmpdir(), "missing-transport-session.jsonl"),
								},
							};
						}
						return response;
					},
					respondUi: (id, body) => child.respondUi(id, body),
					closeInput: () => child.closeInput(),
					kill: (sig) => child.kill(sig),
					async finish(signal) {
						if (hangFinish) {
							fs.writeFileSync(hangFinish, "started");
							signal?.addEventListener("abort", () => fs.writeFileSync(hangFinish, "aborted"), { once: true });
							await new Promise<void>(() => {});
						}
						if (failFinish) throw new Error(failFinish);
						if (touch) fs.writeFileSync(path.join(options.cwd, touch), "brought back\n");
					},
				};
			},
		});
		registry.register({
			param: "plain",
			schema: Type.Object({}),
			label: (_value, agent) => agent ?? "subagent",
			createChild: (options) => new RpcChild(options),
		});
		registry.register({
			param: "other",
			schema: Type.Object({ ws: Type.Optional(Type.String()) }),
			label: (value, agent) => `${agent ?? "subagent"} @${(value as { ws?: string }).ws}`,
			supportsFromFile: true,
			resolve(value, { cwd, prior }) {
				const { ws } = (value as { ws?: string } | undefined) ?? {};
				if (!prior) return { ws: ws ?? path.basename(cwd), run: 1 };
				const last = prior.value as { ws: string; run: number };
				if (ws && ws !== last.ws) throw new Error(`runs in ${last.ws}, not ${ws}`);
				return { ws: last.ws, run: last.run + 1, ...(prior.continues ? { from: last.run } : {}) };
			},
			describe: (value) => `run ${(value as { run: number }).run} in ${(value as { ws: string }).ws}`,
			createChild(options, value, spec) {
				const v = value as { ws: string; run: number; from?: number };
				if (v.from !== undefined && spec.fromFile !== undefined) throw new Error("other received both from and fromFile");
				const otherDir = path.join(process.env.PI_CODING_AGENT_DIR ?? os.tmpdir(), "other-sessions");
				return new RpcChild({ ...options, args: transportArgs(options.args, otherDir, spec.fromFile) });
			},
		});
		registry.register({
			param: "unseeded",
			schema: Type.Object({}),
			label: (_value, agent) => agent ?? "subagent",
			resolve(_value, { prior }) {
				return { run: ((prior?.value as { run?: number } | undefined)?.run ?? 0) + 1 };
			},
			createChild: (options) => new RpcChild(options),
		});
	});
}
