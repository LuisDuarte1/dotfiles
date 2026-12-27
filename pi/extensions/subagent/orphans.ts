import { randomBytes } from "node:crypto";
import * as fs from "node:fs";

export const RUN_ENV = "PI_SUBAGENT_RUN";

export const newRunId = () => `${process.pid}-${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;

export function pidsForRun(runId: string, procRoot = "/proc"): number[] {
	const target = `${RUN_ENV}=${runId}`;
	let entries: string[];
	try {
		entries = fs.readdirSync(procRoot);
	} catch {
		return [];
	}
	const pids: number[] = [];
	for (const entry of entries) {
		if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
		try {
			if (fs.readFileSync(`${procRoot}/${entry}/environ`, "utf8").split("\0").includes(target)) pids.push(Number(entry));
		} catch {}
	}
	return pids;
}

// A crashed or SIGKILLed child leaves detached bash shells behind; scanning twice catches
// anything forked between the first scan and the kills, and is a no-op without /proc.
export function killOrphans(runId: string, procRoot = "/proc"): void {
	for (let pass = 0; pass < 2; pass++) {
		const pids = pidsForRun(runId, procRoot);
		if (pids.length === 0) return;
		for (const pid of pids) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
	}
}
