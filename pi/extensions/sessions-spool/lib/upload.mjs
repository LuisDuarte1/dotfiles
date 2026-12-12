// Uploader: drains the spool to an HTTP store (write-only collector in-cluster, CF Access at the
// edge). Lives behind a timer, never on a session hook path. Every request is bounded.
//
// What the store actually answers (measured 2026-12-12 through svc/pi-sessions, read back through
// Cloudflare Access with the pi-sessions service token — receipts: notes/session-store-receipts.md §7):
//
//   PUT of a key that does NOT exist  -> 201, and the object is visible through the edge immediately
//   PUT of a key that DOES exist     -> 201 again, and it OVERWRITES (last write wins)
//   same key, several concurrent     -> 423 for the losers (5/8 for a tiny object, 5/6 for 190 KiB)
//   distinct keys, concurrent        -> 201 for all eight
//
// So **423 is SeaweedFS's per-object write lock, not "already present"**. A 423 says nothing about
// whether the object exists, and nothing about what it holds. The previous version treated 423 as
// idempotent success and unlinked the segment: with the object absent (the lock holder aborted, or
// 423 arrived from a PUT that never landed) that deletes the only copy of those bytes. A 423 therefore
// keeps the file, is retried soon, and is *not* a failure (notes/plan-sessions-hardening.md §3.3:
// "423/429 honour Retry-After and back off THAT SEGMENT only").
//
// 412 is kept as a defensive branch but cannot happen: this client has never sent If-None-Match and
// the collector forwards only content-type/content-encoding, so the upstream has no precondition to
// evaluate. It costs one comparison and documents the intent.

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Per-segment deferral (423/429): the segment stays spooled and is retried after a short, growing
// delay. Budget per drain, so a lock that does not clear costs one timer slot and not the queue.
const DEFER_BASE_MS = 250;
const DEFER_MAX_MS = 4000;
const DEFER_BUDGET_MS = 2500;
const DEFER_MAX_PASSES = 8;

// Retry policy for *failures* (5xx, refused, timeout): one increment per drain pass, not per segment
// — with concurrency 4 the old per-segment counter hit the ceiling after ~2 passes. 500 ms doubling,
// capped by maxBackoffMs.
const BACKOFF_BASE_MS = 500;

// Legacy `.sent` sweep: 500-file slices with an event-loop turn between them, only from a timer and
// only when nothing is pending. No slice count limit per process (the old `i < 8` walked 4 000 files
// and gave up, so a 100 k tree was re-walked from the top by every process).
const SWEEP_SLICE = 500;
const SWEEP_MAX_SLICES = 2000;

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
    okAlreadyPresent: 0,
    deferred: 0,
    deferred423: 0,
    deferred429: 0,
    failed: 0,
    failHttp: 0,
    failConnect: 0,
    failTimeout: 0,
    failOther: 0,
    timeouts: 0, // requests that hit the AbortSignal.timeout bound (a subset of `failed`)
    bytes: 0,
    sweptSent: 0,
    latencyMs: [],
    lastError: null,
    lastOkAt: null,
    lastDeferredAt: null,
    lastGateMs: 0, // the failure-backoff wait that was just applied (before elapsed time)
    lastDeferMs: 0, // the per-segment wait a 423/429 just asked for
  };
  let running = false;
  let queued = false;
  let stopped = false;
  const inflight = new Set();
  // Per-uploader mutex, deliberately NOT process-wide: two uploaders in one process belong to two
  // sessions and drain two spools. A process-wide lock made a slow drain hold everyone else's
  // uploads (measured: 8 tiny segments took 3.2 s behind a 2 s drain). The residual duplicate-PUT
  // case — two uploaders that happen to touch the same segment — is handled where it belongs: a 423
  // is deferred, a second PUT of the same bytes is idempotent, and ENOENT means already sent.
  let lock = Promise.resolve();
  let swept = false;
  let sweeping = false;
  let failures = 0;
  let failGateUntil = 0; // after a failed pass (exponential, jittered)
  let softGateUntil = 0; // after a 429 (server-wide budget; Retry-After at least as long as asked)
  const deferred = new Map(); // key -> { until, attempt }
  const loggedDefer = new Set(); // one log line per key, not 267

  const gateUntil = () => Math.max(failGateUntil, softGateUntil);

  const base = (endpoint || "").replace(/\/+$/, "");

  const pushLatency = (ms) => {
    stats.latencyMs.push(ms);
    if (stats.latencyMs.length > 500) stats.latencyMs.shift();
  };

  /** @returns {Promise<"ok"|"deferred">} throws on a real failure */
  async function send(segment) {
    const key = keyFor(segment);
    let body;
    try {
      body = fs.readFileSync(segment.file);
    } catch (err) {
      if (err?.code === "ENOENT") return "ok"; // a concurrent drain already sent it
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
        throw Object.assign(new Error(`timeout after ${timeoutMs} ms`), { kind: "timeout" });
      }
      throw Object.assign(new Error(`connect: ${err?.cause?.code || err?.cause?.message || err?.message || err}`), {
        kind: "connect",
      });
    } finally {
      inflight.delete(ac);
    }
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    pushLatency(ms);

    if (res.ok) {
      stats.ok += 1;
      stats.bytes += body.length;
      stats.lastOkAt = new Date().toISOString();
      deferred.delete(key); // it is in the store as of this 2xx
      markSent(segment);
      try {
        await res.body?.cancel?.();
      } catch {
        /* an empty body; releasing the socket is best effort */
      }
      return "ok";
    }

    if (res.status === 412) {
      // Cannot happen today (no If-None-Match is sent, the collector forwards no conditional
      // header). If a future door does honour it, 412 means "already there" — then, and only then,
      // is dropping the local copy safe.
      stats.ok += 1;
      stats.okAlreadyPresent += 1;
      stats.lastOkAt = new Date().toISOString();
      deferred.delete(key);
      markSent(segment);
      try {
        await res.body?.cancel?.();
      } catch {
        /* see above */
      }
      return "ok";
    }

    if (res.status === 423 || res.status === 429) {
      // Keep the file. Not a failure, not a reason to stop the drain: this segment waits.
      const hint = retryAfterMs(res.headers.get("retry-after"), maxBackoffMs);
      const attempt = (deferred.get(key)?.attempt ?? 0) + 1;
      const wait = Math.min(DEFER_MAX_MS, Math.max(hint, DEFER_BASE_MS * 2 ** (attempt - 1)));
      deferred.set(key, { until: Date.now() + wait, attempt });
      stats.lastDeferMs = wait;
      stats.deferred += 1;
      if (res.status === 423) stats.deferred423 += 1;
      else stats.deferred429 += 1;
      // A 429 is the collector's *global* budget answering, so it also sets a short process gate —
      // but it never touches the failure counter/exponential (that is for real errors).
      if (res.status === 429) softGateUntil = Math.max(softGateUntil, Date.now() + wait);
      stats.lastDeferredAt = new Date().toISOString();
      if (!loggedDefer.has(key)) {
        loggedDefer.add(key);
        onLog(`deferred ${res.status} ${segment.name}: segment kept, retrying in ${wait} ms${hint ? ` (Retry-After ${hint} ms)` : ""}`);
      }
      try {
        await res.body?.cancel?.();
      } catch {
        /* drain the tiny error body without buffering it */
      }
      return "deferred";
    }

    const text = await res.text().catch(() => "");
    const err = Object.assign(new Error(`HTTP ${res.status} ${text.slice(0, 120)}`), {
      status: res.status,
      retryAfterMs: retryAfterMs(res.headers.get("retry-after"), maxBackoffMs),
      kind: "http",
    });
    throw err;
  }

  /** Legacy `.sent` cleanup. Only from a drain that found nothing to send, never inside the lock. */
  async function sweepIfIdle() {
    if (swept || sweeping || stopped) return;
    sweeping = true;
    try {
      for (let slices = 0; slices < SWEEP_MAX_SLICES; slices++) {
        const r = sweepSentFiles(SWEEP_SLICE);
        stats.sweptSent += r.removed;
        if (!r.more) {
          swept = true;
          return;
        }
        // One event-loop turn between slices: the real tree (8 333 files, 54 MB) is ~430 ms of
        // unlink in total, and pi's own loop must not be blocked for that.
        await new Promise((res) => setImmediate(res));
        if (stopped) return;
      }
      swept = true; // >1 M files: the next process continues, not this one
    } catch {
      swept = true; // never retry a broken sweep
    } finally {
      sweeping = false;
    }
  }

  const hasWaitingDeferral = () => {
    const now = Date.now();
    for (const d of deferred.values()) if (d.until > now) return true;
    return false;
  };

  async function pass(now) {
    const pending = listSegments();
    const ready = [];
    const pendingKeys = new Set();
    let soonest = Infinity;
    for (const seg of pending) {
      const key = keyFor(seg);
      pendingKeys.add(key);
      const d = deferred.get(key);
      if (!d || d.until <= now) ready.push(seg);
      else soonest = Math.min(soonest, d.until);
    }
    // Forget deferrals whose segment no longer exists (another uploader sent it, or the cap dropped
    // it): otherwise the map only ever grows and drainOnce keeps waiting for a phantom.
    for (const key of deferred.keys()) if (!pendingKeys.has(key)) deferred.delete(key);
    if (!ready.length) return { ready: 0, anyFail: false, soonest };
    let i = 0;
    let anyFail = false;
    let hinted = 0;
    const worker = async () => {
      while (i < ready.length && !stopped) {
        const seg = ready[i++];
        try {
          await send(seg);
        } catch (err) {
          if (err?.stopped) return; // shutdown: not a failure, the segment stays spooled
          anyFail = true;
          stats.failed += 1;
          if (err?.kind === "timeout") stats.failTimeout += 1; // `timeouts` was already counted in send()
          else if (err?.kind === "connect") stats.failConnect += 1;
          else if (err?.kind === "http") stats.failHttp += 1;
          else stats.failOther += 1;
          stats.lastError = String(err?.message || err);
          hinted = Math.max(hinted, err?.retryAfterMs || 0);
          onLog(`upload failed ${seg.name}: ${stats.lastError}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, ready.length) }, worker));
    if (anyFail) {
      failures += 1;
      // Exponential counted per *pass*; jitter applied to the exponential term only, so a server's
      // Retry-After is honoured at least as long as it asked (the old code multiplied the whole
      // wait — hint included — by 0.5–1.0, turning a 2 s hint into ~1 s).
      const grown = BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 10);
      const jittered = Math.round(grown * (0.7 + Math.random() * 0.6));
      const wait = Math.min(maxBackoffMs, Math.max(hinted, jittered));
      stats.lastGateMs = wait;
      failGateUntil = now + wait;
    } else {
      failures = 0;
      failGateUntil = 0;
    }
    return { ready: ready.length, anyFail, soonest };
  }

  async function drainOnce() {
    if (!base) return;
    if (Date.now() < gateUntil()) return;
    const deadline = Date.now() + DEFER_BUDGET_MS;
    for (let n = 0; n < DEFER_MAX_PASSES; n++) {
      const now = Date.now();
      const r = await pass(now);
      if (stopped) return;
      if (r.anyFail) return; // a real failure: back off globally, the timer comes back
      const pending = listSegments();
      if (!pending.length) return; // idle; the caller sweeps .sent outside this lock
      if (!hasWaitingDeferral()) return; // ready work remains only because of `stopped`/concurrency
      if (Date.now() >= deadline) return; // still locked: next timer tick or flush()
      const wait = Number.isFinite(r.soonest) ? r.soonest - Date.now() : 0;
      if (wait > 0) await sleep(Math.min(wait, Math.max(0, deadline - Date.now())));
      if (Date.now() < gateUntil()) return;
    }
  }

  async function drain() {
    if (running) {
      queued = true;
      return;
    }
    running = true;
    const withLock = (fn) => {
      const run = lock.then(fn, fn);
      lock = run.then(() => {}, () => {});
      return run;
    };
    try {
      do {
        queued = false;
        await withLock(drainOnce);
      } while (queued);
    } finally {
      running = false;
    }
    // Idle-only, lock-free `.sent` sweep: it must not sit between two uploaders' sends.
    if (!swept && !stopped && !listSegments().length) void sweepIfIdle();
  }


  function snapshot() {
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
      deferredQueue: deferred.size,
      deferredKeysLogged: loggedDefer.size,
      nextAttemptInMs: Math.max(0, gateUntil() - Date.now()),
      nextDeferredInMs: (() => {
        const soonest = [...deferred.values()].reduce((a, d) => Math.min(a, d.until), Infinity);
        return Number.isFinite(soonest) ? Math.max(0, soonest - Date.now()) : 0;
      })(),
      stateRoot: stateRoot(),
    };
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
    /** Abort in-flight requests, stop the timer's work. Anything not finished stays pending. */
    stop() {
      stopped = true;
      for (const ac of inflight) ac.abort();
      inflight.clear();
    },
    get stopped() {
      return stopped;
    },
    stats: snapshot,
    /** One line for a footer / `/sessions`: ok / deferred (why) / failed (why), and what is pending. */
    summary: () => {
      const s = snapshot();
      // Per-reason failures are what separates "the sink is down" (connect) from "the sink answers
      // 5xx" (http) from "the sink is slow" (timeout); only shown when something actually failed, so
      // the healthy line stays one short row.
      const why = s.failed
        ? [
            s.failHttp ? `http ${s.failHttp}` : "",
            s.failConnect ? `connect ${s.failConnect}` : "",
            s.failTimeout ? `timeout ${s.failTimeout}` : "",
            s.failOther ? `other ${s.failOther}` : "",
          ]
            .filter(Boolean)
            .join(", ")
        : "";
      const parts = [
        `sent ${s.ok}/${s.attempts}`,
        `deferred ${s.deferred} (423 ${s.deferred423}, 429 ${s.deferred429})`,
        `failed ${s.failed}${why ? ` (${why})` : ""}`,
        `pending ${s.pending}`,
        `${Math.round(s.bytes / 1024)} KiB`,
      ];
      if (s.nextAttemptInMs) parts.push(`next try ${Math.round(s.nextAttemptInMs / 100) / 10}s`);
      return parts.join("  ");
    },
    /** Wait for the queue to *drain*, not merely for a drain to be running (a kick may be in
     *  flight; the old version returned while requests were still outstanding). */
    async flush(timeoutMs = 30_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        await drain();
        const pending = listSegments().length;
        if (pending === 0 || Date.now() >= deadline) return pending;
        // Respect both gates (failure backoff, 429 gate) and the earliest deferral, instead of
        // spinning at a fixed 100 ms.
        const gate = gateUntil() - Date.now();
        const soonest = [...deferred.values()].reduce((a, d) => Math.min(a, d.until), Infinity);
        const deferral = Number.isFinite(soonest) ? soonest - Date.now() : 0;
        await sleep(Math.max(50, Math.min(1000, Math.max(gate, deferral))));
      }
    },
  };
}
