import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

export interface Sandbox {
	agentDir: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
	cleanup(): void;
}

// A throwaway PI_CODING_AGENT_DIR with this extension in place of the built-in codemode, a fake
// provider that runs the scripts it is given, and a /test-reload command.
export function makeSandbox(): Sandbox {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-defer-e2e-"));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "work");
	fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
	fs.mkdirSync(cwd);
	fs.symlinkSync(path.resolve(here, ".."), path.join(agentDir, "extensions", "codemode-defer"));
	fs.symlinkSync(path.join(here, "fake-provider.ts"), path.join(agentDir, "extensions", "fake-provider.ts"));
	fs.symlinkSync(path.join(here, "reloader.ts"), path.join(agentDir, "extensions", "reloader.ts"));
	const settings = { defaultTools: ["+codemode"], extensions: ["-builtin:codemode"] };
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify(settings));
	const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", XDG_RUNTIME_DIR: root };
	delete env.PI_CODING_AGENT;
	delete env.PI_RELOAD_BROADCAST;
	delete env.PI_SUBAGENT_CHILD;
	delete env.PI_CODEMODE_MAX_WORKERS;
	return { agentDir, cwd, env, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

export interface JsonEvent {
	type: string;
	[key: string]: any;
}

export class RpcSession {
	readonly events: JsonEvent[] = [];
	private readonly proc: ReturnType<typeof spawn>;
	private waiters: { match: (e: JsonEvent) => boolean; resolve: (e: JsonEvent) => void }[] = [];
	private nextId = 0;

	constructor(sandbox: Sandbox) {
		this.proc = spawn("pi", ["--mode", "rpc", "--no-session", "-nc", "-ns", "-np", "--model", "fake/parent"], { cwd: sandbox.cwd, env: sandbox.env });
		let buffer = "";
		this.proc.stdout?.on("data", (chunk) => {
			buffer += chunk;
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) if (line.trim()) this.dispatch(JSON.parse(line));
		});
	}

	private dispatch(event: JsonEvent): void {
		this.events.push(event);
		const ready = this.waiters.filter((w) => w.match(event));
		this.waiters = this.waiters.filter((w) => !ready.includes(w));
		for (const waiter of ready) waiter.resolve(event);
	}

	send(command: Record<string, unknown>): Promise<JsonEvent> {
		const id = `t${++this.nextId}`;
		const response = this.waitFor((e) => e.type === "response" && e.id === id);
		this.proc.stdin?.write(`${JSON.stringify({ ...command, id })}\n`);
		return response;
	}

	waitFor(match: (e: JsonEvent) => boolean, timeoutMs = 30_000): Promise<JsonEvent> {
		const seen = this.events.find(match);
		if (seen) return Promise.resolve(seen);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`timed out waiting for event (${this.events.length} seen)`)), timeoutMs);
			this.waiters.push({ match, resolve: (e) => (clearTimeout(timer), resolve(e)) });
		});
	}

	settled(): number {
		return this.events.filter((e) => e.type === "agent_settled").length;
	}

	// Resolves to the codemode result of the turn the prompt started, once that turn has settled.
	async prompt(message: string): Promise<JsonEvent> {
		const settled = this.settled();
		const ends = this.events.filter(isCodemodeEnd).length;
		await this.send({ type: "prompt", message });
		await this.waitFor(() => this.settled() > settled);
		return this.events.filter(isCodemodeEnd)[ends];
	}

	close(): Promise<void> {
		return new Promise((resolve) => {
			this.proc.on("close", () => resolve());
			this.proc.stdin?.end();
		});
	}
}

export const isCodemodeEnd = (e: JsonEvent) => e.type === "tool_execution_end" && e.toolName === "codemode" && !e.parentToolCallId;
export const isResult = (e: JsonEvent) => e.type === "message_end" && e.message.role === "custom" && e.message.customType === "codemode-result";

export function textOf(message: { content: string | { type: string; text?: string }[] } | undefined): string {
	if (!message) return "";
	return typeof message.content === "string" ? message.content : message.content.map((part) => part.text ?? "").join("");
}
