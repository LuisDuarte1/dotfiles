import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Test helper: `/test-reload` reloads this pi like /reload, and every session start is logged
// so a test can tell that the reload really happened.
export default function (pi: ExtensionAPI) {
	pi.registerCommand("test-reload", { handler: async (_args, ctx) => ctx.reload() });
	pi.on("session_start", (event) => {
		fs.appendFileSync(path.join(process.env.XDG_RUNTIME_DIR as string, "session-starts"), `${event.reason}\n`);
	});
}
