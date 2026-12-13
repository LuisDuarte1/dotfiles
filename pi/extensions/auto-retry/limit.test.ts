import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_LIMIT, type LimitConfig, isLimitError, limitDelayMs, resetAtFromEvent, resetAtFromText } from "./limit.ts";

const NOW = Date.parse("2026-12-13T19:30:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

test("pi's codex message and the provider's own wording are both limits", () => {
  assert.equal(isLimitError("You have hit your ChatGPT usage limit (plus plan). Try again in ~123 min."), true);
  assert.equal(isLimitError("You've hit your usage limit. Upgrade to Pro or try again at 3:15 PM."), true);
  assert.equal(isLimitError("Codex error: usage_limit_reached"), true);
});

test("billing and other plans' quotas are not waits", () => {
  for (const message of [
    "insufficient_quota",
    "quota exceeded",
    "Monthly usage limit reached",
    "GoUsageLimitError",
    "FreeUsageLimitError",
    "billing hard limit reached",
  ]) {
    assert.equal(isLimitError(message), false, message);
  }
  assert.equal(isLimitError("error is not transient (fetch failed)"), false);
});

test("pi's rounded minutes become a reset from now", () => {
  assert.equal(resetAtFromText("Try again in ~123 min.", NOW), NOW + 123 * MINUTE);
  assert.equal(resetAtFromText("Try again in ~0 min.", NOW), NOW);
  assert.equal(resetAtFromText("no reset here", NOW), undefined);
});

test("a wall clock means the next occurrence, not today's past one", () => {
  const at3pm = (now: number) => resetAtFromText("try again at 3:15 PM", now);
  const morning = new Date(2026, 11, 13, 10, 0, 0);
  assert.equal(at3pm(morning.getTime()), new Date(2026, 11, 13, 15, 15, 0).getTime());

  const lateEvening = new Date(2026, 11, 13, 23, 30, 0);
  const next = new Date(at3pm(lateEvening.getTime())!);
  assert.equal(next.getDate(), 14);
  assert.equal(next.getHours(), 15);
  assert.equal(next.getMinutes(), 15);
});

test("midnight and noon keep their 12-hour meaning", () => {
  const noon = new Date("2026-12-13T09:00:00");
  assert.equal(new Date(resetAtFromText("try again at 12:00 PM", noon.getTime())!).getHours(), 12);

  const morning = new Date("2026-12-13T01:00:00");
  assert.equal(new Date(resetAtFromText("try again at 12:30 AM", morning.getTime())!).getHours(), 0);
});

test("the streamed codex error gives the epoch in seconds, or milliseconds", () => {
  const epochS = 1797000000;
  assert.equal(resetAtFromEvent({ type: "error", error: { code: "usage_limit_reached", resets_at: epochS } }), epochS * 1000);
  assert.equal(
    resetAtFromEvent({ type: "response.failed", response: { error: { resets_at: epochS * 1000 } } }),
    epochS * 1000,
  );
  assert.equal(resetAtFromEvent({ type: "response.output_text.delta", delta: "hi" }), undefined);
  assert.equal(resetAtFromEvent({ resets_at: "soon" }), undefined);
});

test("a reset within the cap waits until it, plus the slack", () => {
  const resetAt = NOW + 4 * HOUR;
  assert.equal(limitDelayMs({ resetAt, waitedMs: 0 }, NOW, DEFAULT_LIMIT), 4 * HOUR + DEFAULT_LIMIT.slackMs);
});

test("an already-open window retries after the slack, never immediately", () => {
  assert.equal(limitDelayMs({ resetAt: NOW - HOUR, waitedMs: 0 }, NOW, DEFAULT_LIMIT), DEFAULT_LIMIT.slackMs);
});

test("a reset past the cap is not waited for", () => {
  const config: LimitConfig = { ...DEFAULT_LIMIT, maxWaitMs: 6 * HOUR };
  assert.equal(limitDelayMs({ resetAt: NOW + 6 * HOUR + 1, waitedMs: 0 }, NOW, config), undefined);
  assert.equal(limitDelayMs({ resetAt: NOW + 3 * 24 * HOUR, waitedMs: 0 }, NOW, config), undefined);
});

test("without a reset, probes continue only while the cap leaves room", () => {
  const config: LimitConfig = { ...DEFAULT_LIMIT, probeMs: 15 * MINUTE, maxWaitMs: HOUR };
  assert.equal(limitDelayMs({ waitedMs: 30 * MINUTE }, NOW, config), 15 * MINUTE);
  assert.equal(limitDelayMs({ waitedMs: HOUR }, NOW, config), undefined);
});
