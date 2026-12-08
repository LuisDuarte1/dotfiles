# sessions-spool

Streams this session's JSONL to a store, opt-in per environment.

- Hooks (`session_start`, `turn_end`, `agent_settled`, `session_shutdown`) only cut **local**
  segments: no network I/O ever runs on a turn's path.
- A timer started at `session_start` uploads them; a failed store costs disk, not latency.
- `/sessions` prints the counters, `/sessions off|on` is the kill switch.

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
