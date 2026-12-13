# Wait out a ChatGPT plan limit, then retry

Scope: `pi/extensions/auto-retry`, provider `openai-codex`.

## Why

pi marks a plan limit non-retryable in two places — its own `NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN`
and the codex provider's `isTerminalRateLimitError` — so a turn ended with quota minutes away from
returning. The extension already blocks inside `agent_before_settle` and continues the same run
(`_startRun` is not re-entered, so `state` and the attempt count survive); all that was missing was a
delay derived from the reset instead of the 2-minute backoff cap.

## How the reset is read

| Path | Error text | Reset |
|---|---|---|
| HTTP 429 | `You have hit your ChatGPT usage limit (plus plan). Try again in ~123 min.` | from the text, pi rounds `resets_at` to minutes |
| in-stream `error` / `response.failed` | `Codex error: <message or code>` | `provider_stream_event` → `data…resets_at` (seconds) |
| no `resets_at` in the body | the same line without `Try again` | probed every 15 min |

Codex prefers WebSocket, where no HTTP status or header reaches pi, so the stream event is the only
exact reset there; `after_provider_response` is useless for in-stream errors. The provider's own
wording (`try again at 3:15 PM`) is read as the next local occurrence.

Only `openai-codex` is covered: the `openai` sign-in path's `subscription_sharing_usage_limit_exceeded`
carries no reset, and its token cannot read the quota either (no `chatgpt_account_id` claim, so
`chatgpt.com/backend-api/wham/usage` answers 401 `no_matching_rule`).

## Policy

- `limit.ts`: `isLimitError` (excludes billing and other plans' quotas), `resetAtFromText`,
  `resetAtFromEvent`, `limitDelayMs`.
- Wait = reset + 60s slack, floored at the slack, capped at 6h. 6h covers the 5-hour window; a
  weekly window reports days out, so it stops with the reset time instead of holding the run for days.
- No cap on the number of waits: each one is bounded, and Esc, a queued message, or the status widget
  end or report it.
- Limit waits bypass `MAX_DELAY_MS`; the queue is polled every 5s instead of 250ms while waiting.

Config: `PI_AUTO_RETRY_LIMIT_MAX_WAIT_MS`, `PI_AUTO_RETRY_LIMIT_SLACK_MS`, `PI_AUTO_RETRY_LIMIT_PROBE_MS`.

## Evidence

- `node --test limit.test.ts auth.test.ts deadline.test.ts` — 26 pass.
- `node --test subagent/test/retry.test.ts` — 5 pass, including "a ChatGPT usage limit waits for the
  window instead of ending the run" at 3.2s (slack shortened to 2s in the test env).

## Risks

- The wait lives in memory: closing pi mid-wait loses it and the failed message stays on resume.
- A wait past pi's 45-minute WebSocket session age reconnects on the retry, so the cache is cold.
- In a subagent the child holds its slot for the whole wait; no timeout kills it (only shutdown signals).

## Out of scope

The `openai` sign-in path, and proactive quota polling (`wham/usage`) — its token rejects the query.
