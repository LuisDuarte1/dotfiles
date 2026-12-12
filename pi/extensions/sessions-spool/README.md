# sessions-spool

Streams this session's JSONL to a store, opt-in per environment.

- Hooks (`session_start`, `turn_end`, `agent_settled`, `session_shutdown`) only cut **local**
  segments: no network I/O ever runs on a turn's path.
- A timer started at `session_start` uploads them; a failed store costs disk, not latency.
- `session_start` stops any previous uploader first, and `session_shutdown` stops this one (in-flight
  aborted, unfinished segments stay spooled): **nothing is sent on shutdown**.
- `/sessions` prints `sent / deferred (423, 429) / failed / pending` — plus the failure reason
  (`failed 8 (connect 8)`, `(http 8)`, `(timeout 8)`) when there is one — and a `DEGRADED` line if the
  spool cap ever dropped a segment; `/sessions off|on` is the kill switch.
- A `423` is the store's per-object **write lock**, not "already present" (measured: it only appears
  with concurrent PUTs of the same key, and a re-PUT of an existing object answers 201 and
  overwrites). A 423 keeps the segment and retries it; it is never a success and never a failure.

Configuration (highest precedence first):

| where | key |
|---|---|
| `~/.pi/agent/settings.json` | `sessionSink.endpoint`, `.digest`, `.maxSpoolBytes`, `.intervalMs` |
| environment | `PI_SESSIONS_SINK`, `PI_SESSIONS_HEADERS` (`K: v; K: v`) |
| default | **off** — no endpoint, no work |

The sandbox overlay writes `~/.config/dotfiles/pi/settings.d/10-sbx-sessions.json` pointing at the
in-cluster collector (write-only, no credential); a laptop opts in with the CF Access edge:

```sh
export PI_SESSIONS_SINK=https://sessions.canss.casa/pi-sessions
export PI_SESSIONS_HEADERS='CF-Access-Client-Id: …; CF-Access-Client-Secret: …'
```

Nothing here holds a secret: the edge credential comes from the environment (agenix / shell), and the
in-cluster door needs none. Design + measurements: `infrad/notes/plan-session-store.md`.
