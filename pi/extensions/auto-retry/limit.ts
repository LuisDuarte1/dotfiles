export interface LimitConfig {
  slackMs: number;
  maxWaitMs: number;
  probeMs: number;
}

// 6h covers the 5-hour window; a weekly one reports days out, and that must stop rather than hold.
export const DEFAULT_LIMIT: LimitConfig = { slackMs: 60_000, maxWaitMs: 6 * 3_600_000, probeMs: 15 * 60_000 };

export interface LimitWait {
  resetAt?: number;
  waitedMs: number;
}

// Excluded: billing and other plans' quotas, which pi also refuses to retry and whose windows differ.
const NON_LIMIT_PATTERN =
  /insufficient_quota|quota exceeded|billing|GoUsageLimitError|FreeUsageLimitError|Monthly usage limit reached/i;
const LIMIT_PATTERN = /usage[ _]limit|usage_limit_reached|try again in ~\d+ min/i;

// Codex plan limits end pi's retry on purpose ("not transient"), and only the codex messages carry
// the window's reset, so this classification is what lets the turn survive until quota returns.
export function isLimitError(errorMessage: string): boolean {
  return LIMIT_PATTERN.test(errorMessage) && !NON_LIMIT_PATTERN.test(errorMessage);
}

// pi formats the codex `resets_at` to the nearest minute ("Try again in ~123 min"); the provider's
// own wording uses a wall clock ("try again at 3:15 PM"), which can only mean the next occurrence.
const IN_MINUTES = /try again in ~(\d+) min/i;
const AT_CLOCK = /try again at (\d{1,2}):(\d{2})\s*(am|pm)?/i;

export function resetAtFromText(errorMessage: string, now: number): number | undefined {
  const minutes = IN_MINUTES.exec(errorMessage);
  if (minutes) return now + Number(minutes[1]) * 60_000;

  const clock = AT_CLOCK.exec(errorMessage);
  if (!clock) return;
  let hours = Number(clock[1]);
  const meridiem = clock[3]?.toLowerCase();
  if (meridiem === "pm" && hours < 12) hours += 12;
  if (meridiem === "am" && hours === 12) hours = 0;
  const at = new Date(now);
  at.setHours(hours, Number(clock[2]), 0, 0);
  if (at.getTime() <= now) at.setDate(at.getDate() + 1);
  return at.getTime();
}

const SECONDS_CEILING = 1e11;

// On the WebSocket transport no HTTP status or header ever reaches pi, so the epoch in the stream
// event is the only exact reset for those errors; it is seconds, occasionally milliseconds.
export function resetAtFromEvent(data: unknown, depth = 0): number | undefined {
  if (depth > 6 || data === null || typeof data !== "object") return;
  if (Array.isArray(data)) {
    for (const item of data) {
      const hit = resetAtFromEvent(item, depth + 1);
      if (hit !== undefined) return hit;
    }
    return;
  }
  for (const [key, value] of Object.entries(data)) {
    if (key === "resets_at" && typeof value === "number" && Number.isFinite(value) && value > 0) {
      return value < SECONDS_CEILING ? value * 1_000 : value;
    }
    const hit = resetAtFromEvent(value, depth + 1);
    if (hit !== undefined) return hit;
  }
}

// Waiting past the cap would hold the run open for days, so it stops with the reset time instead;
// a body without `resets_at` is probed at a fixed interval, bounded by the same cap.
export function limitDelayMs(wait: LimitWait, now: number, config: LimitConfig): number | undefined {
  if (wait.resetAt !== undefined) {
    const until = wait.resetAt + config.slackMs - now;
    if (until > config.maxWaitMs) return;
    return Math.max(until, config.slackMs);
  }
  return wait.waitedMs + config.probeMs <= config.maxWaitMs ? config.probeMs : undefined;
}
