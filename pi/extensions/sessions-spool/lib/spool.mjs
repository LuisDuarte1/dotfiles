// Spool: cut the growing session JSONL into immutable, gzip'd segments plus a redacted digest
// tier. Nothing here touches the network — that is the whole point (see notes/plan-session-store.md §4).

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { digestEntry } from "./digest.mjs";

export const DEFAULT_MAX_SEGMENT_BYTES = 256 * 1024;

// Bounded dedupe memory for the digest tier. A key is the *content* of the digest row, so the cap is
// a count of distinct emitted rows, not a count of file entries.
//
// Why bounded and why by content:
//   * the old state stored full entry ids (~39 B each incl. JSON quoting for a 36-char UUID, and the
//     README claimed 13 B): 10 000 ids = 392 KB of state, re-read and re-stringified on every turn —
//     18.4 ms of a turn_end (measure with `node harness/micro.mjs digest-state`). A 11-char base64
//     sha1 prefix is 66 bits, ~14 B quoted, so 4 096 of them is ~57 KB *regardless of session length*.
//   * the old state keyed on the bare id, so an entry that legitimately repeats an id with different
//     content (pi rewrites an entry, a tool retries) was dropped: measured 0 rows for a same-id
//     different-text line. Hashing the row (minus `gen`, which is what changes on a rewrite) keeps a
//     real repeat and still skips a true re-emission of an earlier generation.
// When the cap trips, the *oldest* hashes are evicted and `digestSeenTruncated` is set: a later gen
// bump (rewrite/fork/truncation) may then re-emit digest rows for entries older than the last 4 096.
// Raw is never deduped, so `cat segments == original file` and the raw tier is unaffected — the
// worst case is duplicate rows in a queryable, redacted tier, never a lost byte.
export const DIGEST_SEEN_CAP = 4096;

// How often the spool-cap check is allowed to walk the spool tree. `spoolSizeBytes()` walking every
// spool file on every turn is the remaining growth term in `spoolOnce` (plan §3.2); the walk is now
// at most once a second (or immediately, when the last known size is close to the cap), so the cap
// can be exceeded by at most one second of appends.
const CAP_CHECK_INTERVAL_MS = 1000;

export function stateRoot() {
  if (process.env.PI_SESSIONS_STATE) return process.env.PI_SESSIONS_STATE;
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  return path.join(base, "pi-sessions");
}

const spoolDir = (id) => path.join(stateRoot(), "spool", id);
const stateFile = (id) => path.join(stateRoot(), "state", `${id}.json`);

export function readState(id) {
  try {
    return JSON.parse(fs.readFileSync(stateFile(id), "utf8"));
  } catch {
    return null;
  }
}

function writeStateAtomic(id, state) {
  const f = stateFile(id);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, f);
}

/** Every spooled segment, oldest first, for the uploader. */
export function listSegments() {
  const root = path.join(stateRoot(), "spool");
  const out = [];
  let ids = [];
  try {
    ids = fs.readdirSync(root);
  } catch {
    return out;
  }
  for (const id of ids) {
    const gdirs = (() => {
      try {
        return fs.readdirSync(path.join(root, id));
      } catch {
        return [];
      }
    })();
    for (const gdir of gdirs) {
      const full = path.join(root, id, gdir);
      let names = [];
      try {
        names = fs.readdirSync(full).sort();
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith(".ndjson.gz")) continue; // tmp files and stray leftovers are not pending work
        let st;
        try {
          st = fs.statSync(path.join(full, name));
        } catch {
          continue; // a concurrent drain deleted/renamed it between readdir and stat
        }
        out.push({ sessionId: id, gen: gdir, name, file: path.join(full, name), bytes: st.size, mtimeMs: st.mtimeMs });
      }
    }
  }
  out.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
  return out;
}

// A segment that reached the store is dropped locally. Keeping it as a .sent file accumulated
// 8 319 files / 54 MB in one sandbox (sbx-infrad3, 2026-12-12 — and still growing) while 0 segments
// were pending: the cap could not see them and nothing ever removed them. A re-upload is never
// needed because the key is immutable and a re-PUT is idempotent (see upload.mjs).
export function markSent(segment) {
  try {
    fs.unlinkSync(segment.file);
  } catch {}
}

/**
 * Delete legacy `*.sent` files left by the old rename-on-success behaviour (they are already in the
 * store, so they are dead weight on disk). Best effort, depth-bounded, and *bounded per call*: the
 * real tree had 8 319 of them = 302 ms of unlink in one pass, far too much for a hook, so the caller
 * runs this in slices, from the timer and only while nothing is pending, until `more` is false.
 * @returns {{removed:number, more:boolean}}
 */
export function sweepSentFiles(limit = 2000) {
  let n = 0;
  let more = false;
  const walk = (dir, depth) => {
    if (n >= limit) {
      more = true;
      return;
    }
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (n >= limit) {
        more = true;
        return;
      }
      const f = path.join(dir, name);
      let st;
      try {
        st = fs.lstatSync(f);
      } catch {
        continue; // a concurrent drain removed it
      }
      if (st.isDirectory()) {
        if (depth < 3) walk(f, depth + 1);
      } else if (name.endsWith(".sent")) {
        try {
          fs.unlinkSync(f);
          n += 1;
        } catch {}
      }
    }
  };
  walk(path.join(stateRoot(), "spool"), 0);
  return { removed: n, more };
}

export function spoolSizeBytes() {
  let total = 0;
  for (const s of listSegments()) total += s.bytes;
  return total;
}

function chunkAtNewlines(buf, maxBytes) {
  const chunks = [];
  let start = 0;
  while (start < buf.length) {
    let end = Math.min(start + maxBytes, buf.length);
    if (end < buf.length) {
      const nl = buf.lastIndexOf(0x0a, end - 1);
      if (nl > start) end = nl + 1;
    }
    chunks.push(buf.subarray(start, end));
    start = end;
  }
  return chunks;
}

/**
 * 66-bit fingerprint of a digest row: the row's *content*, minus the one field that is expected to
 * change on every rewrite — `gen` — so a migration does not re-emit rows whose content it preserved.
 *
 * `cwd` stays **in** the key. It is part of the row a query sees, so it is content, not context: with
 * it stripped, a rewrite that changed only the working directory was deduped against the old row and
 * the store kept the stale `cwd` (measured: 0 rows and the old path for a `cd`-then-rewrite). The
 * cost of keeping it is one re-emit per entry *per cwd change* — a session started elsewhere, not a
 * per-turn cost — and the seen-set is capped, so the second rewrite of an unchanged path still
 * dedupes.
 */
function digestKey(row) {
  const { gen: _gen, ...rest } = row;
  return createHash("sha1").update(JSON.stringify(rest)).digest("base64").slice(0, 11);
}

// Last known pending size, so a turn does not walk the whole spool (see CAP_CHECK_INTERVAL_MS).
const capState = { at: 0, bytes: 0 };

/**
 * Cut everything appended since the last call into segments. Local disk only, single-digit ms.
 * @returns {{segments:number, bytes:number, ms:number, gen:number, offset:number, dropped:number,
 *            droppedBytes:number, digestRows:number, digestSeenSize:number, digestSeenTruncated:boolean}}
 */
export function spoolOnce(opts) {
  const t0 = process.hrtime.bigint();
  const {
    sessionFile,
    sessionId,
    cwd = null,
    digest = true,
    maxSegmentBytes = DEFAULT_MAX_SEGMENT_BYTES,
    maxSpoolBytes = 256 * 1024 * 1024,
  } = opts;
  const prev = sessionId ? readState(sessionId) : null;
  const none = {
    segments: 0,
    bytes: 0,
    ms: 0,
    gen: prev?.gen ?? 1,
    offset: prev?.offset ?? 0,
    dropped: 0,
    droppedBytes: 0,
    digestRows: 0,
    digestSeenSize: (prev?.digestSeen ?? []).length,
    digestSeenTruncated: prev?.digestSeenTruncated === true,
    rawGzBytes: 0,
    digestGzBytes: 0,
  };
  if (!sessionFile || !sessionId) return none;

  let st;
  try {
    st = fs.statSync(sessionFile);
  } catch {
    return none;
  }
  let gen = prev?.gen ?? 1;
  let offset = prev?.offset ?? 0;
  let seq = prev?.seq ?? 0;
  // Digest rows already emitted across *all* generations of this session, as content hashes. A
  // rewritten file (migration / fork / truncation) bumps gen and re-spools its whole prefix from
  // offset 0; the entry ids (and their rows) are unchanged, so without this the digest tier carries
  // every old row again (measured on a real session: gen=1 639 rows, gen=2 1 169 rows, 633 of them
  // re-emitted). Raw stays exact-by-range and is NOT deduped: cat segments == original file is a
  // hard rule, and a rewritten prefix is legitimately new bytes.
  const seen = Array.isArray(prev?.digestSeen) ? [...prev.digestSeen] : [];
  const seenSet = new Set(seen);
  let truncated = prev?.digestSeenTruncated === true;
  // Old state files carried full ids under `digestIds`; they are ignored (that id-only key is the
  // bug this replaces). One gen bump on a session that was in flight across the upgrade can
  // therefore re-emit its already-sent rows once.

  // A session file that got *smaller* was rewritten (v1→v3 migration on load, truncation). Byte
  // offsets from the old generation are meaningless, so start a new prefix instead of corrupting.
  let bumped = false;
  if (st.size < offset) {
    gen += 1;
    offset = 0;
    seq = 0;
    bumped = true;
  }
  // The bumped generation is state, and both early returns below happen *because* of it (a
  // truncation-to-empty means `size === offset === 0`; a rewrite whose last line is still partial
  // means `lastNl < 0`). Leaving without writing it back kept gen=1 / offset=141 on disk, so the next
  // call — after the rewrite grew the file past 141 B — spooled from the stale offset under the stale
  // gen: one segment `off=141-199` holding the tail of a line, i.e. a raw gen=1 prefix that is not the
  // file and digest rows that could not even be parsed (measured: 0 rows for the entry).
  const persistBump = () => {
    if (!bumped) return;
    writeStateAtomic(sessionId, {
      sessionId,
      sessionFile,
      cwd,
      gen,
      offset,
      seq,
      digestSeen: seen,
      digestSeenTruncated: truncated,
      updatedAt: new Date().toISOString(),
    });
    bumped = false;
  };
  if (st.size === offset) {
    persistBump();
    return { ...none, gen, offset };
  }

  const fd = fs.openSync(sessionFile, "r");
  let buf;
  try {
    buf = Buffer.allocUnsafe(st.size - offset);
    fs.readSync(fd, buf, 0, buf.length, offset);
  } finally {
    fs.closeSync(fd);
  }

  // Only complete lines: a partially written trailing line stays for the next call.
  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl < 0) {
    persistBump();
    return { ...none, gen, offset };
  }
  const usable = buf.subarray(0, lastNl + 1);

  // Spool cap: drop the oldest unsent segments rather than grow without bound. Plan §4.5: the drop
  // is never silent — the caller logs it once and shows a degraded flag (returned as `dropped`).
  let pending = null;
  if (Date.now() - capState.at >= CAP_CHECK_INTERVAL_MS || capState.bytes + usable.length > maxSpoolBytes) {
    pending = listSegments();
    capState.at = Date.now();
    capState.bytes = pending.reduce((a, s) => a + s.bytes, 0);
  }
  let dropped = 0;
  let droppedBytes = 0;
  if (capState.bytes + usable.length > maxSpoolBytes) {
    pending = pending || listSegments();
    for (const s of pending) {
      if (droppedBytes >= usable.length) break;
      try {
        fs.unlinkSync(s.file);
        dropped += 1;
        droppedBytes += s.bytes;
      } catch {}
    }
    capState.at = 0; // the size just changed a lot; re-walk next turn
  }

  const gdir = path.join(spoolDir(sessionId), `gen=${gen}`);
  fs.mkdirSync(gdir, { recursive: true });

  const chunks = chunkAtNewlines(usable, maxSegmentBytes);
  let written = 0;
  let rawGzBytes = 0;
  let digestGzBytes = 0;
  let digestRows = 0;
  for (const chunk of chunks) {
    seq += 1;
    const start = offset + written;
    const end = start + chunk.length;
    const base = `seg=${String(seq).padStart(6, "0")}__off=${start}-${end}`;
    const gz = zlib.gzipSync(chunk, { level: 6 });
    fs.writeFileSync(path.join(gdir, `${base}.ndjson.gz`), gz);
    rawGzBytes += gz.length;
    written += chunk.length;

    if (digest) {
      const rows = [];
      for (const line of chunk.toString("utf8").split("\n")) {
        if (!line) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        const row = digestEntry(entry, { sessionId, gen, cwd });
        if (!row) continue;
        const key = digestKey(row);
        if (seenSet.has(key)) continue; // this exact row was already emitted (an earlier generation)
        seen.push(key);
        seenSet.add(key);
        rows.push(JSON.stringify(row));
      }
      if (rows.length) {
        const dgz = zlib.gzipSync(Buffer.from(rows.join("\n") + "\n"), { level: 6 });
        fs.writeFileSync(path.join(gdir, `${base}.digest.ndjson.gz`), dgz);
        digestGzBytes += dgz.length;
        digestRows += rows.length;
      }
    }
  }

  // Keep the cap cache honest between walks: this process just added these bytes. Deletions by the
  // uploader are not subtracted (an over-estimate can only make the cap drop slightly early).
  capState.bytes += written;

  // Bounded: evict the oldest hashes first and remember that dedupe is now partial.
  while (seen.length > DIGEST_SEEN_CAP) {
    seenSet.delete(seen[0]);
    seen.shift();
    truncated = true;
  }

  writeStateAtomic(sessionId, {
    sessionId,
    sessionFile,
    cwd,
    gen,
    offset: offset + written,
    seq,
    digestSeen: seen,
    digestSeenTruncated: truncated,
    updatedAt: new Date().toISOString(),
  });

  return {
    segments: chunks.length,
    bytes: written,
    ms: Number(process.hrtime.bigint() - t0) / 1e6,
    gen,
    offset: offset + written,
    dropped,
    droppedBytes,
    digestRows,
    digestSeenSize: seen.length,
    digestSeenTruncated: truncated,
    rawGzBytes,
    digestGzBytes,
  };
}
