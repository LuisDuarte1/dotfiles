import { estimateTokens, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { isContextOverflow } from "@earendil-works/pi-ai";
import { authRetriesAfter, isAuthError } from "./auth.ts";
import {
  DEFAULT_LIMIT,
  isLimitError,
  type LimitConfig,
  limitDelayMs,
  type LimitWait,
  resetAtFromEvent,
  resetAtFromText,
} from "./limit.ts";
import {
  type CacheTouch,
  cacheTtlMs,
  DEFAULT_DEADLINE,
  type DeadlineConfig,
  headerDeadline,
  lastCacheTouch,
  modelKey,
  touchFromMessage,
} from "./deadline.ts";

// Drop-in replacement for pi's built-in auto-retry: capped backoff on transient errors, and a wait
// until the window reopens on a ChatGPT plan limit (6h cap, probes when the error has no reset).

// Requires `retry.enabled: false` in settings.json so pi's built-in retry
// (uncapped exponential, max 3 attempts) does not race with this extension.

// Mirror of pi's _isRetryableError regex (overloaded, rate-limit, 5xx, network,
// websocket, fetch-failed, timeout, etc.) plus Anthropic/OpenAI SSE stream-cutoff variants.
const TRANSIENT_PATTERN =
  /overloaded|provider.?returned.?error|rate.?limit|too many requests|429|500|502|503|504|service.?unavailable|server.?error|internal.?error|network.?error|connection.?error|connection.?refused|connection.?lost|websocket.?closed|websocket.?error|other side closed|fetch failed|upstream.?connect|reset before headers|socket hang up|ended without|http2 request did not get a response|timed? out|timeout|terminated|retry delay|stream ended before message_stop|stream ended before content_block_stop|stream ended before a terminal response event|stream ended unexpectedly|unexpected end of stream|premature close/i;

// Backoff config. attempt N delay = min(BASE * 2^(N-1), MAX). Infinite attempts.
// 2s, 4s, 8s, 16s, 32s, 64s, 120s, 120s, ... — caps at 2 min as requested.
const BASE_DELAY_MS = 2_000;
const MAX_DELAY_MS = 120_000;

// The Anthropic SSE "stream ended before message_stop" cutoff retries on a flat
// 2s backoff plus up to +3s of random jitter, ignoring the attempt count.
const STREAM_STOP_PATTERN = /stream ended before message_stop/i;
const STREAM_STOP_BASE_MS = 2_000;
const STREAM_STOP_JITTER_MS = 3_000;

// This machine's own network failing (DNS, no route, resets) says nothing about provider load, so
// these retry on the flat base delay and pick up again as soon as the link is back.
const LOCAL_NETWORK_PATTERN =
  /\b(EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ENETDOWN|EADDRNOTAVAIL|ETIMEDOUT|ECONNRESET|UND_ERR_CONNECT_TIMEOUT)\b/;

// A dead connection otherwise hangs until pi's 5-minute idle timeout, but a cold prompt of 900k
// tokens needs well over a minute of prefill before any header, so the deadline scales with it.
const DEADLINE_CONFIG: DeadlineConfig = {
  ...DEFAULT_DEADLINE,
  baseMs: Number(process.env.PI_AUTO_RETRY_HEADERS_TIMEOUT_MS) || DEFAULT_DEADLINE.baseMs,
  tokensPerSec: Number(process.env.PI_AUTO_RETRY_PREFILL_TPS) || DEFAULT_DEADLINE.tokensPerSec,
  cachedTokensPerSec: Number(process.env.PI_AUTO_RETRY_CACHED_TPS) || DEFAULT_DEADLINE.cachedTokensPerSec,
};
const HEADERS_TIMEOUT_ERROR = "no response headers within";

// The codex window reopens on the provider's clock and pi rounds its message to the minute, so the
// retry leaves a minute of slack; a reset past the cap stops instead of holding the run for days.
const LIMIT_CONFIG: LimitConfig = {
  slackMs: Number(process.env.PI_AUTO_RETRY_LIMIT_SLACK_MS) || DEFAULT_LIMIT.slackMs,
  maxWaitMs: Number(process.env.PI_AUTO_RETRY_LIMIT_MAX_WAIT_MS) || DEFAULT_LIMIT.maxWaitMs,
  probeMs: Number(process.env.PI_AUTO_RETRY_LIMIT_PROBE_MS) || DEFAULT_LIMIT.probeMs,
};

// "Request timed out." already sat out a deadline (ours for headers, or the SDK's own), so backing
// off on top of it only delays the retry.
const REQUEST_TIMEOUT_PATTERN = /request timed out/i;

const RETRY_CUSTOM_TYPE = "auto-retry-kick";
const STATUS_KEY = "auto-retry";
const WIDGET_KEY = "auto-retry";

// Other extensions hook retries over pi.events: a `scheduled` listener may call waitFor() so the
// retry request waits for its work (e.g. fetching a header value) after the backoff elapses.
export const AUTO_RETRY_SCHEDULED = "auto-retry:scheduled";
export const AUTO_RETRY_RETRYING = "auto-retry:retrying";
export const AUTO_RETRY_RESET = "auto-retry:reset";

export interface AutoRetryScheduled {
  attempt: number;
  delayMs: number;
  error: string;
  provider: string | undefined;
  modelId: string | undefined;
  limitAt?: number;
  ctx: ExtensionContext;
  waitFor(work: Promise<unknown>): void;
}

export interface AutoRetryEvent {
  attempt: number;
  ctx: ExtensionContext;
}

function computeDelayMs(attempt: number, errorMessage: string): number {
  if (
    isAuthError(errorMessage) ||
    LOCAL_NETWORK_PATTERN.test(errorMessage) ||
    REQUEST_TIMEOUT_PATTERN.test(errorMessage) ||
    errorMessage.startsWith(HEADERS_TIMEOUT_ERROR)
  ) {
    return BASE_DELAY_MS;
  }
  // Flat 2s + jitter (0..3s) for the message_stop cutoff, regardless of attempt.
  if (STREAM_STOP_PATTERN.test(errorMessage)) {
    return STREAM_STOP_BASE_MS + Math.floor(Math.random() * STREAM_STOP_JITTER_MS);
  }
  // attempt is 1-indexed (first retry is attempt=1).
  const exp = BASE_DELAY_MS * 2 ** (attempt - 1);
  return Math.min(exp, MAX_DELAY_MS);
}

function fmtSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(0)}s`;
}

function fmtDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function fmtClock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function fmtTokens(n: number): string {
  return n >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`;
}

interface HeaderDeadline {
  baseUrl: string;
  ms: number;
  onTimeout(): void;
  onHeaders(): void;
}

// SDK clients capture globalThis.fetch when built and /reload re-runs the factory, so fetch is
// wrapped once per process and serves whichever instance armed the next provider request.
const SLOT = Symbol.for("pi.auto-retry.header-deadline");

function headerDeadlineSlot(): { armed?: HeaderDeadline } {
  const g = globalThis as typeof globalThis & { [SLOT]?: { armed?: HeaderDeadline } };
  if (g[SLOT]) return g[SLOT];
  const slot: { armed?: HeaderDeadline } = {};
  g[SLOT] = slot;
  const inner = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const deadline = slot.armed;
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!deadline || !url.startsWith(deadline.baseUrl)) return inner(input, init);
    slot.armed = undefined;
    const timer = new AbortController();
    const outer = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const id = setTimeout(() => {
      deadline.onTimeout();
      timer.abort(new Error(`${HEADERS_TIMEOUT_ERROR} ${fmtSeconds(deadline.ms)} (timed out)`));
    }, deadline.ms);
    const signal = outer ? AbortSignal.any([outer, timer.signal]) : timer.signal;
    return inner(input, { ...init, signal }).then(
      (response) => {
        clearTimeout(id);
        deadline.onHeaders();
        return response;
      },
      (error: unknown) => {
        clearTimeout(id);
        throw error;
      },
    );
  };
  return slot;
}

// Mirrors pi's gating (error + transient regex + NOT a context overflow) plus auth errors; their
// cap lives in message_end, so the context filter also hides the auth error that ended a chain.
function isRetryable(message: {
  stopReason?: string;
  errorMessage?: string;
  usage?: { input: number; cacheRead: number };
}, contextWindow?: number): boolean {
  if (message.stopReason !== "error") return false;
  if (!message.errorMessage) return false;
  // Context overflow needs compaction, not retry — never loop on it.
  if (isContextOverflow(message as any, contextWindow)) return false;
  return (
    isAuthError(message.errorMessage) ||
    TRANSIENT_PATTERN.test(message.errorMessage) ||
    LOCAL_NETWORK_PATTERN.test(message.errorMessage) ||
    isLimitError(message.errorMessage)
  );
}

interface RetryState {
  attempt: number;
  authRetries: number;
  lastError: string;
  pending: boolean;
  wake: ((proceed: boolean) => void) | null;
  limit?: LimitWait;
}

// pi emits no event when a message is queued mid-run, so a prompt typed during
// the backoff is noticed by polling instead.
const QUEUE_POLL_MS = 250;


export default function (pi: ExtensionAPI) {
  let state: RetryState | null = null;
  const headerSlot = headerDeadlineSlot();
  let chainTimeoutMs: number | undefined;
  let timedOut: { ms: number; cached: number; uncached: number } | undefined;
  let cacheTouch: CacheTouch | undefined;
  let streamResetAt: number | undefined;

  // Right after a compaction pi has no response usage to count from and reports null, so the
  // projected messages are estimated instead.
  const contextTokens = (ctx: ExtensionContext): number => {
    const tokens = ctx.getContextUsage()?.tokens;
    if (typeof tokens === "number") return tokens;
    return ctx.sessionManager.buildSessionProjection().messages.reduce((n, m) => n + estimateTokens(m), 0);
  };

  const reseedCache = (ctx: ExtensionContext) => {
    cacheTouch = lastCacheTouch(ctx.sessionManager.getBranch());
  };

  pi.on("before_provider_request", (_event, ctx) => {
    streamResetAt = undefined;
    const model = ctx.model;
    if (!model?.baseUrl) return;
    const deadline = headerDeadline(
      {
        now: Date.now(),
        model: modelKey(model.provider, model.id),
        contextTokens: contextTokens(ctx),
        cacheTtlMs: cacheTtlMs(model.promptCache, process.env.PI_CACHE_RETENTION),
        cache: cacheTouch,
        timedOutMs: chainTimeoutMs,
      },
      DEADLINE_CONFIG,
    );
    headerSlot.armed = {
      baseUrl: model.baseUrl,
      ms: deadline.ms,
      onTimeout: () => {
        chainTimeoutMs = deadline.ms;
        timedOut = deadline;
      },
      onHeaders: () => {
        chainTimeoutMs = undefined;
      },
    };
  });

  // On WebSocket no HTTP status reaches pi, so the epoch in the streamed error is the only reset.
  pi.on("provider_stream_event", (event) => {
    const hit = resetAtFromEvent(event.data);
    if (hit !== undefined) streamResetAt = hit;
  });

  // Idle cache warming re-sends the last prompt before it expires, which keeps that prompt cached
  // for another lifetime from now.
  pi.on("cache_warming_decision", (event) => {
    if (event.action === "warm" && cacheTouch) cacheTouch = { ...cacheTouch, at: Date.now() };
  });

  pi.on("session_compact", (_event, ctx) => reseedCache(ctx));
  pi.on("session_tree", (_event, ctx) => reseedCache(ctx));

  const resetUi = (ctx: ExtensionContext) => {
    ctx.ui.setStatus(STATUS_KEY, undefined);
    ctx.ui.setWidget(WIDGET_KEY, undefined);
  };

  const fullReset = (ctx: ExtensionContext) => {
    const s = state;
    s?.wake?.(false);
    state = null;
    chainTimeoutMs = undefined;
    resetUi(ctx);
    if (s) pi.events.emit(AUTO_RETRY_RESET, { attempt: s.attempt, ctx } satisfies AutoRetryEvent);
  };

  // Resolves true once the delay elapses or the user queues a message (retry now),
  // false when fullReset cancels the chain.
  const backoff = (s: RetryState, ms: number, hasQueued: () => boolean) =>
    new Promise<boolean>((resolve) => {
      const finish = (proceed: boolean) => {
        clearTimeout(timer);
        clearInterval(poll);
        s.wake = null;
        resolve(proceed);
      };
      const timer = setTimeout(() => finish(true), ms);
      // A limit wait runs for hours and the queue is polled only to cut it short, so it can be lazy.
      const poll = setInterval(() => hasQueued() && finish(true), ms > MAX_DELAY_MS ? 5_000 : QUEUE_POLL_MS);
      s.wake = finish;
    });

  pi.on("message_end", async (event, ctx) => {
    if (event.message.role !== "assistant") return;
    headerSlot.armed = undefined; // a WebSocket request never consumes it
    const timedOutDeadline = timedOut;
    timedOut = undefined;

    // pi already reports the abort, and the user chose to stop: announcing a recovery here
    // would claim the retried request succeeded.
    if (event.message.stopReason === "aborted") {
      if (state) fullReset(ctx);
      return;
    }

    // Successful assistant turn after one or more retries → announce recovery.
    // Any stopReason other than "error" counts as success (stop, toolUse, etc.).
    if (event.message.stopReason !== "error") {
      cacheTouch = touchFromMessage(event.message, Date.now()) ?? cacheTouch;
      if (state) {
        const n = state.attempt;
        ctx.ui.notify(
          `Recovered after ${n} retr${n === 1 ? "y" : "ies"}.`,
          "success",
        );
        fullReset(ctx);
      }
      return;
    }

    const errorMessage = event.message.errorMessage ?? "";
    const contextWindow = ctx.model?.contextWindow;
    const authRetries = authRetriesAfter(errorMessage, state?.authRetries ?? 0);
    const eventResetAt = streamResetAt;
    streamResetAt = undefined;
    if (!isRetryable(event.message as any, contextWindow) || authRetries === undefined) {
      if (state) {
        ctx.ui.notify(
          `Stopping auto-retry: error is not transient (${errorMessage || "unknown"}).`,
          "error",
        );
        fullReset(ctx);
      }
      return;
    }

    if (!state) {
      state = { attempt: 0, authRetries: 0, lastError: "", pending: false, wake: null };
    }
    state.attempt += 1;
    state.authRetries = authRetries;
    state.lastError = timedOutDeadline
      ? `${HEADERS_TIMEOUT_ERROR} ${fmtSeconds(timedOutDeadline.ms)} (~${fmtTokens(timedOutDeadline.cached)} cached + ${fmtTokens(timedOutDeadline.uncached)} uncached tokens)`
      : errorMessage;
    const waitedMs = state.limit?.waitedMs ?? 0;
    state.limit =
      !timedOutDeadline && !isAuthError(errorMessage) && isLimitError(errorMessage)
        ? { resetAt: resetAtFromText(errorMessage, Date.now()) ?? eventResetAt, waitedMs }
        : undefined;
    state.pending = true;
  });

  // Waiting inside the run, not on a detached timer, keeps agent_settled from
  // firing early; RPC hosts such as the subagent tool exit on it and kill the retry.
  pi.on("agent_before_settle", async (event, ctx) => {
    const s = state;
    if (!s?.pending) return;
    s.pending = false;

    const limit = s.limit;
    const delayMs = limit ? limitDelayMs(limit, Date.now(), LIMIT_CONFIG) : computeDelayMs(s.attempt, s.lastError);
    const windowCap = fmtDuration(LIMIT_CONFIG.maxWaitMs);
    if (delayMs === undefined) {
      const resetAt = limit?.resetAt;
      ctx.ui.notify(
        resetAt !== undefined
          ? `ChatGPT usage limit resets ${fmtClock(resetAt)} (in ${fmtDuration(resetAt - Date.now())}), past the ${windowCap} cap: not waiting.`
          : `ChatGPT usage limit still closed after ${windowCap} of probing: not waiting.`,
        "error",
      );
      fullReset(ctx);
      return;
    }
    const capped = delayMs >= MAX_DELAY_MS;
    const resumesAt = Date.now() + delayMs;

    const waits: Promise<unknown>[] = [];
    pi.events.emit(AUTO_RETRY_SCHEDULED, {
      attempt: s.attempt,
      delayMs,
      error: s.lastError,
      provider: ctx.model?.provider,
      modelId: ctx.model?.id,
      limitAt: limit ? resumesAt : undefined,
      ctx,
      waitFor: (work) => waits.push(work),
    } satisfies AutoRetryScheduled);

    ctx.ui.notify(
      limit
        ? `${s.lastError} Resuming ${fmtClock(resumesAt)} (in ${fmtDuration(delayMs)}).`
        : `Transient error: ${s.lastError}. Retrying in ${fmtSeconds(delayMs)} (attempt ${s.attempt}${capped ? ", capped" : ""}).`,
      "warning",
    );
    ctx.ui.setStatus(
      STATUS_KEY,
      limit
        ? `↻ limit resets ${fmtClock(resumesAt)} (${fmtDuration(delayMs)})`
        : `↻ retry #${s.attempt} in ${fmtSeconds(delayMs)}${capped ? " (capped)" : ""}`,
    );
    ctx.ui.setWidget(WIDGET_KEY, [
      limit ? `↻ ChatGPT usage limit — waiting for the window` : `↻ Transient provider error — auto-retry`,
      limit
        ? `   resumes ${fmtClock(resumesAt)} · in ${fmtDuration(delayMs)} · ${s.lastError}`
        : `   attempt ${s.attempt} · waiting ${fmtSeconds(delayMs)}${capped ? " (max)" : ""} · ${s.lastError}`,
    ]);

    if (!(await backoff(s, delayMs, () => ctx.hasPendingMessages())) || state !== s) return;
    if (limit) limit.waitedMs += delayMs;

    if (waits.length > 0) {
      await Promise.allSettled(waits);
      if (state !== s) return;
    }

    ctx.ui.setStatus(
      STATUS_KEY,
      `↻ retrying… (#${s.attempt})`,
    );
    ctx.ui.setWidget(WIDGET_KEY, [
      limit ? `↻ ChatGPT usage limit — retrying` : `↻ Transient provider error — retrying`,
      `   attempt ${s.attempt} · ${s.lastError}`,
    ]);
    pi.events.emit(AUTO_RETRY_RETRYING, { attempt: s.attempt, ctx } satisfies AutoRetryEvent);

    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message" as const,
          customType: RETRY_CUSTOM_TYPE,
          content: "",
          display: false,
          details: {
            attempt: s.attempt,
            lastError: s.lastError,
          },
        },
      ],
      continue: true,
    };
  });

  // Strip our retry-kick and our failed assistant messages from LLM context so
  // the model sees a clean conversation, exactly like pi's built-in retry does.
  pi.on("context", async (event, ctx) => {
    const contextWindow = ctx.model?.contextWindow;
    const messages = event.messages.filter((m) => {
      if (m.role === "custom" && (m as { customType?: string }).customType === RETRY_CUSTOM_TYPE) {
        return false;
      }
      if (m.role === "assistant" && isRetryable(m as any, contextWindow)) return false;
      return true;
    });
    return { messages };
  });

  // A chain left over from an aborted run must not leak into the next prompt's
  // recovery notice, nor into the state of extensions hooked on its events.
  pi.on("before_agent_start", async (_event, ctx) => {
    if (state) fullReset(ctx);
  });

  // Consume Esc only while a backoff is pending; otherwise return undefined so
  // pi's normal Esc handling (abort, autocomplete dismiss, ...) still runs.
  let unsubscribeInput: (() => void) | null = null;

  pi.on("session_start", async (_event, ctx) => {
    reseedCache(ctx);
    if (!ctx.hasUI) return;
    unsubscribeInput?.();
    unsubscribeInput = ctx.ui.onTerminalInput((data) => {
      if (!state?.wake) return undefined;
      if (!matchesKey(data, "escape")) return undefined;
      ctx.ui.notify("Auto-retry cancelled.", "info");
      fullReset(ctx);
      return { consume: true };
    });
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    unsubscribeInput?.();
    unsubscribeInput = null;
    fullReset(ctx);
  });
}
