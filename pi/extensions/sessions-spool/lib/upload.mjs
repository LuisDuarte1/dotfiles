// Uploader: drains the spool to an HTTP store (write-only collector in-cluster, CF Access at the
// edge). Lives behind a timer, never on a session hook path. Every request is bounded.
//
// Idempotency: a segment key is immutable and a re-PUT is a no-op overwrite, so we deliberately do
// NOT send If-None-Match: * — it would only make the server reject an already-present segment and
// give us a status code to special-case for no benefit. SeaweedFS answers a re-PUT of an existing
// object with 423 Locked (a conditional PUT would be 412); both mean "already there" and count as
// success here, never as a failure to retry forever.

import fs from "node:fs";
import os from "node:os";
import { listSegments, markSent, readState, stateRoot, sweepSentFiles } from "./spool.mjs";

const uid = typeof process.getuid === "function" ? process.getuid() : 0;
// PI_SESSIONS_HARNESS=1 (set only by the measurement rig) tags the host segment so replay data is
// separable by key instead of polluting the real session tree.
const harness = process.env.PI_SESSIONS_HARNESS === "1" ? "-harness" : "";
export const hostLabel = `${(os.hostname() || "unknown").replace(/[^A-Za-z0-9_.-]/g, "-")}-uid${uid}${harness}`;

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

export function keyFor(segment, host = hostLabel) {
  const state = readState(segment.sessionId) || {};
  const dt = dayOf(segment.mtimeMs);
  const gen = segment.gen.replace(/^gen=/, "");
  const kind = segment.name.includes(".digest.") ? "digest" : "raw";
  return `${kind}/v1/dt=${dt}/host=${host}/session=${segment.sessionId}/gen=${gen}/${segment.name}`;
}

// One async mutex for the whole process. Two uploaders can overlap for a moment (a fresh
// session_start creates a new uploader while the previous one is still finishing a drain) and both
// then drain the same spool; without the lock they list the same files, both PUT them, and the
// first markSent() makes the second's readFileSync throw ENOENT (measured: 33 "open ENOENT" lines
// in ~/.local/state/pi-sessions/spool.log). The lock serialises list -> send -> markSent.
let lock = Promise.resolve();
// Process-wide: the legacy `.sent` sweep runs once, not once per uploader.
let swept = false;
function withSpoolLock(fn) {
  const run = lock.then(fn, fn);
  lock = run.then(() => {}, () => {});
  return run;
}

// Retry-After is either delta-seconds or an HTTP-date. Capped at the backoff ceiling: the spool is
// the queue, so waiting longer than maxBackoffMs buys nothing.
function retryAfterMs(value, capMs) {
  if (!value) return 0;
  const secs = Number(value);
  const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(value) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.min(capMs, Math.round(ms));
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
    timeouts: 0,
    bytes: 0,
    dropped: 0,
    sweptSent: 0,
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

  const pushLatency = (ms) => {
    stats.latencyMs.push(ms);
    if (stats.latencyMs.length > 500) stats.latencyMs.shift();
  };

  async function send(segment) {
    const key = keyFor(segment);
    let body;
    try {
      body = fs.readFileSync(segment.file);
    } catch (err) {
      if (err?.code === "ENOENT") return true; // a concurrent drain already sent it
      throw err;
    }
    const t0 = process.hrtime.bigint();
    stats.attempts += 1;
    const ac = new AbortController();
    inflight.add(ac);
    let res;
    try {
      res = await fetch(`${base}/${key}`, {
        method: "PUT",
        headers: {
          "content-type": "application/x-ndjson",
          "content-encoding": "gzip",
          "x-sbx-session": segment.sessionId,
          ...headers,
        },
        body,
        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ac.signal]),
      });
    } catch (err) {
      // Bounded by timeoutMs, or cut short by stop(). Both are classified, not dumped raw: the old
      // message ("The operation was aborted due to timeout") named neither the bound nor the cause.
      pushLatency(Number(process.hrtime.bigint() - t0) / 1e6);
      if (stopped) throw Object.assign(new Error("aborted at shutdown"), { stopped: true });
      if (err?.name === "TimeoutError" || err?.name === "AbortError") {
        stats.timeouts += 1;
        throw new Error(`timeout after ${timeoutMs} ms`);
      }
      throw new Error(`connect: ${err?.cause?.code || err?.cause?.message || err?.message || err}`);
    } finally {
      inflight.delete(ac);
    }
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    pushLatency(ms);
    // 412 (If-None-Match precondition) and 423 (SeaweedFS "Locked" on an existing object) both
    // mean the segment is already in the store: idempotent success, not a failure.
    if (res.ok || res.status === 412 || res.status === 423) {
      stats.ok += 1;
      if (res.ok) stats.bytes += body.length; // an already-present segment transferred nothing
      stats.lastOkAt = new Date().toISOString();
      markSent(segment);
      try {
        await res.body?.cancel?.();
      } catch {
        /* the body of a success is empty; releasing the socket is best effort */
      }
      return true;
    }
    const text = await res.text().catch(() => "");
    throw Object.assign(new Error(`HTTP ${res.status} ${text.slice(0, 120)}`), {
      status: res.status,
      retryAfterMs: retryAfterMs(res.headers.get("retry-after"), maxBackoffMs),
    });
  }

  async function drainOnce() {
    if (!base) return;
    // Legacy `.sent` files (rename-on-success) are already in the store: reclaim them here, off the
    // hook path and bounded per call (8 319 of them = 302 ms of unlink in one pass).
    if (!swept) {
      try {
        // 500-file slices with an event-loop turn between them: the real legacy tree (8 333 files,
        // 54 MB) is ~430 ms in total, and a drain must not block the loop for that long at once.
        for (let i = 0; i < 8 && !swept; i++) {
          const r = sweepSentFiles(500);
          stats.sweptSent += r.removed;
          if (!r.more) swept = true;
          else await new Promise((res) => setImmediate(res));
        }
      } catch {
        swept = true; // never retry a broken sweep
      }
    }
    if (Date.now() < nextAttemptAt) return;
    const pending = listSegments();
    if (!pending.length) return;
    let i = 0;
    let anyFail = false;
    let hinted = 0;
    const worker = async () => {
      while (i < pending.length && !stopped) {
        const seg = pending[i++];
        try {
          await send(seg);
        } catch (err) {
          if (err?.stopped) return; // shutdown: not a failure, the segment stays spooled
          anyFail = true;
          failures += 1;
          stats.failed += 1;
          stats.lastError = String(err?.message || err);
          hinted = Math.max(hinted, err?.retryAfterMs || 0);
          onLog(`upload failed ${seg.name}: ${stats.lastError}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, worker));
    if (anyFail) {
      // Exponential up to the *configured* ceiling (the old `2**min(failures,6)*500` topped out at
      // 32 s whatever maxBackoffMs said), jittered so N pi processes on one host do not retry in
      // lockstep, and stretched when the server sends Retry-After.
      const grown = 500 * 2 ** Math.min(failures, 10);
      const wait = Math.min(maxBackoffMs, Math.max(grown, hinted));
      nextAttemptAt = Date.now() + Math.round(wait * (0.5 + Math.random() * 0.5));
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
        await withSpoolLock(drainOnce);
      } while (queued);
    } finally {
      running = false;
    }
  }

  return {
    /** Fire-and-forget: safe to call from a timer or a session hook. */
    kick() {
      if (stopped) return;
      // Deferred on purpose: an async function runs synchronously until its first await, so a
      // kick() from a turn_end used to execute the drain's whole sync prefix inside the hook —
      // including, on the very first request, undici's dispatcher init (measured 145 ms of a
      // turn_end that should cost single-digit ms). setImmediate puts all of it after the handler.
      setImmediate(() => {
        if (stopped) return;
        void drain().catch((err) => onLog(`drain: ${err?.message || err}`));
      });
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
      const pending = listSegments(); // one walk, not two
      let bytes = 0;
      for (const s of pending) bytes += s.bytes;
      return {
        ...stats,
        latencyMs: undefined,
        p50: q(50),
        p95: q(95),
        max: l.length ? l[l.length - 1] : null,
        pending: pending.length,
        spoolBytes: bytes,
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
        // Respect the backoff gate instead of spinning at a fixed 100 ms.
        await new Promise((r) => setTimeout(r, Math.max(50, Math.min(1000, nextAttemptAt - Date.now()))));
      }
    },
  };
}
