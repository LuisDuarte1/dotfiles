// Transports for the subagent e2e tests: the child still runs locally, but through the transport
// hooks, so defaults, named follow-ups and footers are checked offline.

import * as fs from "node:fs";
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
			}),
			label: (value, agent) => `${agent ?? "subagent"} @${(value as Value).ws}`,
			resolve(value, { cwd, prior }) {
				const { ws, touch, failFinish, hangFinish } = (value as { ws?: string; touch?: string; failFinish?: string; hangFinish?: string } | undefined) ?? {};
				const extra = { ...(touch ? { touch } : {}), ...(failFinish ? { failFinish } : {}), ...(hangFinish ? { hangFinish } : {}) };
				if (!prior) return { ws: ws ?? path.basename(cwd), run: 1, ...extra };
				const last = prior.value as Value;
				if (ws && ws !== last.ws) throw new Error(`runs in ${last.ws}, not ${ws}`);
				return { ws: last.ws, run: last.run + 1, ...(prior.continues ? { from: last.run } : {}), ...extra };
			},
			describe: (value) => `run ${(value as Value).run} in ${(value as Value).ws}`,
			createChild(options, value) {
				const { touch, failFinish, hangFinish } = value as Value;
				const child = new RpcChild(options);
				if (!touch && !failFinish && !hangFinish) return child;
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
	});
}
