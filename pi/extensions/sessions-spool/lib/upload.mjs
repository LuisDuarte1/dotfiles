// Uploader: drains the spool to an HTTP store (write-only collector in-cluster, CF Access at the
// edge). Lives behind a timer, never on a session hook path. Every request is bounded.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listSegments, markSent, readState, stateRoot } from "./spool.mjs";

const uid = typeof process.getuid === "function" ? process.getuid() : 0;
export const hostLabel = `${(os.hostname() || "unknown").replace(/[^A-Za-z0-9_.-]/g, "-")}-uid${uid}`;

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

export function keyFor(segment) {
  const state = readState(segment.sessionId) || {};
  const dt = dayOf(segment.mtimeMs);
  const gen = segment.gen.replace(/^gen=/, "");
  const kind = segment.name.includes(".digest.") ? "digest" : "raw";
  return `${kind}/v1/dt=${dt}/host=${hostLabel}/session=${segment.sessionId}/gen=${gen}/${segment.name}`;
}

export function createUploader({
  endpoint,
  headers = {},
  concurrency = 4,
  timeoutMs = 10_000,
  maxBackoffMs = 60_000,
  onLog = () => {},
} = {}) {
  const stats = {
    attempts: 0,
    ok: 0,
    failed: 0,
    bytes: 0,
    dropped: 0,
    latencyMs: [],
    lastError: null,
    lastOkAt: null,
    fetchedAt: null,
  };
  let running = false;
  let queued = false;
  let stopped = false;
  const inflight = new Set();
  let failures = 0;
  let nextAttemptAt = 0;

  const base = (endpoint || "").replace(/\/+$/, "");

  async function send(segment) {
    const key = keyFor(segment);
    const body = fs.readFileSync(segment.file);
    const t0 = process.hrtime.bigint();
    stats.attempts += 1;
    const ac = new AbortController();
    inflight.add(ac);
    const res = await fetch(`${base}/${key}`, {
      method: "PUT",
      headers: {
        "content-type": "application/x-ndjson",
        "content-encoding": "gzip",
        "x-sbx-session": segment.sessionId,
        ...headers,
      },
      body,
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ac.signal]),
    }).finally(() => inflight.delete(ac));
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    stats.latencyMs.push(ms);
    if (stats.latencyMs.length > 500) stats.latencyMs.shift();
    if (res.ok || res.status === 412) {
      stats.ok += 1;
      stats.bytes += body.length;
      stats.lastOkAt = new Date().toISOString();
      markSent(segment);
      return true;
    }
    const text = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} ${text.slice(0, 120)}`);
  }

  async function drainOnce() {
    if (!base) return;
    if (Date.now() < nextAttemptAt) return;
    const pending = listSegments().filter((s) => !s.name.endsWith(".sent"));
    if (!pending.length) return;
    let i = 0;
    let anyFail = false;
    const worker = async () => {
      while (i < pending.length) {
        const seg = pending[i++];
        try {
          await send(seg);
        } catch (err) {
          anyFail = true;
          failures += 1;
          stats.failed += 1;
          stats.lastError = String(err?.message || err);
          onLog(`upload failed ${seg.name}: ${stats.lastError}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, worker));
    if (anyFail) {
      nextAttemptAt = Date.now() + Math.min(maxBackoffMs, 2 ** Math.min(failures, 6) * 500);
    } else {
      failures = 0;
      nextAttemptAt = 0;
    }
  }

  async function drain() {
    if (running) {
      queued = true;
      return;
    }
    running = true;
    try {
      do {
        queued = false;
        await drainOnce();
      } while (queued);
    } finally {
      running = false;
    }
  }

  return {
    /** Fire-and-forget: safe to call from a timer or a session hook. */
    kick() {
      if (stopped) return;
      void drain().catch((err) => onLog(`drain: ${err?.message || err}`));
    },
    /** Abort in-flight requests and refuse new work. Anything not finished stays pending. */
    stop() {
      stopped = true;
      for (const ac of inflight) ac.abort();
      inflight.clear();
    },
    stats() {
      const l = [...stats.latencyMs].sort((a, b) => a - b);
      const q = (p) => (l.length ? l[Math.min(l.length - 1, Math.floor((p / 100) * l.length))] : null);
      return {
        ...stats,
        latencyMs: undefined,
        p50: q(50),
        p95: q(95),
        max: l.length ? l[l.length - 1] : null,
        pending: listSegments().filter((s) => !s.name.endsWith(".sent")).length,
        spoolBytes: (() => {
          let n = 0;
          for (const s of listSegments()) n += s.bytes;
          return n;
        })(),
        stateRoot: stateRoot(),
      };
    },
    /** Wait for the queue to *drain*, not merely for a drain to be running (a kick may be in
     *  flight; the old version returned while requests were still outstanding). */
    async flush(timeoutMs = 30_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        await drain();
        const pending = listSegments().length;
        if (pending === 0 || Date.now() >= deadline) return pending;
        await new Promise((r) => setTimeout(r, 100));
      }
    },
  };
}
