// pi extension: stream this session's JSONL to a store, without ever standing in a turn's way.
//
// Contract (notes/plan-session-store.md §4):
//   * hooks only cut local segments (single-digit ms), never network I/O
//   * every handler is wrapped: a spool/upload fault must not fail a session
//   * uploads happen in a timer started at session_start, bounded and backed off
//   * /sessions shows the counters, /sessions off|on is the kill switch
//   * session_shutdown sends nothing (plan §4 item 6) and stops the uploader it started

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
  // Plan §4.5: a spool-cap drop is never silent.
  let dropped = 0;
  let droppedBytes = 0;
  let degraded = false;
  let dropLogged = false;

  const log = (msg: string) => {
    try {
      const dir = path.dirname(cfg.disabledMarker);
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, "spool.log"), `${new Date().toISOString()} ${msg}\n`);
    } catch {
      /* logging must never throw either */
    }
  };

  // One uploader at a time: a new session_start (a resumed/forked session, or pi reloading the
  // extension) used to leave the previous uploader and its timer running, so the old drain and the
  // new one fought over the same spool and nothing ever stopped. stop() aborts in-flight requests
  // (whatever is unfinished stays spooled) and refuses new work.
  const teardown = () => {
    if (timer) clearInterval(timer);
    timer = null;
    uploader?.stop();
    uploader = null;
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
      if (r.dropped > 0) {
        dropped += r.dropped;
        droppedBytes += r.droppedBytes;
        degraded = true;
        if (!dropLogged) {
          dropLogged = true;
          log(
            `spool cap hit: dropped the ${r.dropped} oldest unsent segment(s) (${r.droppedBytes} B) for ` +
              `${path.basename(sessionFile || "")}; the raw tier for them is lost, later turns continue`,
          );
        }
      }
      if (r.segments > 0) uploader?.kick();
    } catch (err: any) {
      log(`spool: ${err?.message || err}`);
    }
  };

  pi.on("session_start", (event: any, ctx: any) => {
    try {
      teardown();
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
      // Plan §4 item 6: no network here. The old code kicked the uploader, and because kick() defers with
      // setImmediate the request landed *after* the handler, i.e. a shutdown that "sends nothing"
      // still opened a PUT. Leftover segments are drained by the next session start.
      teardown();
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
        `segments  ${segments}  last cut ${lastFlushMs.toFixed(2)} ms  dropped ${dropped}`,
        s
          ? `${uploader!.summary()}  p50 ${s.p50?.toFixed(0) ?? "-"} ms  p95 ${s.p95?.toFixed(0) ?? "-"} ms`
          : "uploader  not armed",
        s?.lastError ? `last err  ${s.lastError}` : "",
        degraded ? `DEGRADED  spool cap dropped ${dropped} segment(s) (${Math.round(droppedBytes / 1024)} KiB) unsent` : "",
      ].filter(Boolean);
      ctx?.ui?.notify?.(lines.join("\n"), "info");
    },
  });
}
