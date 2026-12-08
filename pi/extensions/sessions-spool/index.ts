// pi extension: stream this session's JSONL to a store, without ever standing in a turn's way.
//
// Contract (notes/plan-session-store.md §4):
//   * hooks only cut local segments (single-digit ms), never network I/O
//   * every handler is wrapped: a spool/upload fault must not fail a session
//   * uploads happen in a timer started at session_start, bounded and backed off
//   * /sessions shows the counters, /sessions off|on is the kill switch

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import path from "node:path";
import { resolveSink } from "./lib/config.mjs";
import { spoolOnce } from "./lib/spool.mjs";
import { createUploader } from "./lib/upload.mjs";

export default function sessionSpool(pi: ExtensionAPI) {
  const cfg = resolveSink();
  if (!cfg.enabled) return; // no endpoint: the extension is a no-op, zero cost

  let uploader: ReturnType<typeof createUploader> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let sessionFile: string | undefined;
  let sessionId: string | undefined;
  let cwd: string | undefined;
  let lastFlushMs = 0;
  let segments = 0;

  const log = (msg: string) => {
    try {
      const dir = path.dirname(cfg.disabledMarker);
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, "spool.log"), `${new Date().toISOString()} ${msg}\n`);
    } catch {
      /* logging must never throw either */
    }
  };

  // Local, bounded, never throws. This is the only thing a turn ever pays for.
  const flush = () => {
    if (!sessionFile || !sessionId) return;
    try {
      const r = spoolOnce({
        sessionFile,
        sessionId,
        cwd,
        digest: cfg.digest,
        maxSegmentBytes: cfg.maxSegmentBytes,
        maxSpoolBytes: cfg.maxSpoolBytes,
      });
      lastFlushMs = r.ms;
      segments += r.segments;
      if (r.segments > 0) uploader?.kick();
    } catch (err: any) {
      log(`spool: ${err?.message || err}`);
    }
  };

  pi.on("session_start", (event: any, ctx: any) => {
    try {
      sessionFile = ctx?.sessionManager?.getSessionFile?.();
      sessionId = ctx?.sessionManager?.getSessionId?.();
      cwd = ctx?.sessionManager?.getCwd?.() || ctx?.cwd;
      if (!sessionFile || !sessionId) return; // --no-session: nothing to stream
      uploader = createUploader({ endpoint: cfg.endpoint, headers: cfg.headers, onLog: log });
      timer = setInterval(() => {
        flush();
        uploader?.kick();
      }, cfg.intervalMs);
      (timer as any).unref?.();
      flush(); // pick up where a previous run stopped
      log(`armed session=${sessionId} endpoint=${cfg.endpoint}`);
    } catch (err: any) {
      log(`start: ${err?.message || err}`);
    }
  });

  const onTurn = () => {
    try {
      flush();
    } catch (err: any) {
      log(`turn: ${err?.message || err}`);
    }
  };
  pi.on("turn_end", onTurn as any);
  pi.on("agent_settled", onTurn as any);

  pi.on("session_shutdown", (() => {
    try {
      if (timer) clearInterval(timer);
      timer = null;
      // Deliberately no network here: leftover segments are drained by the next session start.
      uploader?.kick();
    } catch (err: any) {
      log(`shutdown: ${err?.message || err}`);
    }
  }) as any);

  pi.registerCommand("sessions", {
    description: "pi session store: status | off | on",
    handler: async (arg: string, ctx: any) => {
      const cmd = (arg || "").trim();
      if (cmd === "off" || cmd === "on") {
        try {
          if (cmd === "off") fs.writeFileSync(cfg.disabledMarker, new Date().toISOString());
          else fs.rmSync(cfg.disabledMarker, { force: true });
          ctx?.ui?.notify?.(`session store ${cmd === "off" ? "disabled" : "enabled"} (next start)`, "info");
        } catch (err: any) {
          log(`toggle: ${err?.message || err}`);
        }
        return;
      }
      const s = uploader ? uploader.stats() : null;
      const lines = [
        `sink      ${cfg.enabled ? cfg.endpoint : "(disabled)"}`,
        `session   ${sessionId ?? "-"}`,
        `segments  ${segments}  last cut ${lastFlushMs.toFixed(2)} ms`,
        s
          ? `sent ${s.ok}/${s.attempts}  pending ${s.pending}  ${Math.round(s.bytes / 1024)} KiB  p50 ${s.p50?.toFixed(0) ?? "-"} ms  p95 ${s.p95?.toFixed(0) ?? "-"} ms`
          : "uploader  not armed",
        s?.lastError ? `last err  ${s.lastError}` : "",
      ].filter(Boolean);
      ctx?.ui?.notify?.(lines.join("\n"), "info");
    },
  });
}
