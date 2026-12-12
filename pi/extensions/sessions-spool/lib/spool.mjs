// Spool: cut the growing session JSONL into immutable, gzip'd segments plus a redacted digest
// tier. Nothing here touches the network — that is the whole point (see notes/plan-session-store.md §4).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { digestEntry } from "./digest.mjs";

export const DEFAULT_MAX_SEGMENT_BYTES = 256 * 1024;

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
 * runs this from the timer, in slices, until `more` is false.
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
 * Cut everything appended since the last call into segments. Local disk only, single-digit ms.
 * @returns {{segments:number, bytes:number, ms:number, gen:number, offset:number}}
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
  const none = { segments: 0, bytes: 0, ms: 0, gen: readState(sessionId)?.gen ?? 1, offset: readState(sessionId)?.offset ?? 0, digestRows: 0, rawGzBytes: 0, digestGzBytes: 0 };
  if (!sessionFile || !sessionId) return none;

  let st;
  try {
    st = fs.statSync(sessionFile);
  } catch {
    return none;
  }
  const prev = readState(sessionId);
  let gen = prev?.gen ?? 1;
  let offset = prev?.offset ?? 0;
  let seq = prev?.seq ?? 0;
  // Entry ids already emitted to the digest tier across *all* generations of this session. A
  // rewritten file (migration / fork / truncation) bumps gen and re-spools its whole prefix from
  // offset 0; the entries keep their ids, so without this the digest tier carries every old row
  // again (measured on a real session: gen=1 639 rows, gen=2 1 169 rows, 633 of them re-emitted).
  // Raw stays exact-by-range
  // and is NOT deduped: cat segments == original file is a hard rule, and a rewritten prefix is
  // legitimately new bytes. Only the digest tier dedupes, by entry id. The set is ~13 B per entry
  // in the state file (530 entries ≈ 7 KiB): the one unbounded term there, and cheap.
  const digestSeen = new Set(Array.isArray(prev?.digestIds) ? prev.digestIds : []);

  // A session file that got *smaller* was rewritten (v1→v3 migration on load, truncation). Byte
  // offsets from the old generation are meaningless, so start a new prefix instead of corrupting.
  if (st.size < offset) {
    gen += 1;
    offset = 0;
    seq = 0;
  }
  if (st.size === offset) return { ...none, gen, offset };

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
  if (lastNl < 0) return { ...none, gen, offset };
  const usable = buf.subarray(0, lastNl + 1);

  // Spool cap: drop the oldest unsent segments rather than grow without bound.
  if (spoolSizeBytes() + usable.length > maxSpoolBytes) {
    const pending = listSegments();
    let freed = 0;
    for (const s of pending) {
      if (freed >= usable.length) break;
      try {
        fs.unlinkSync(s.file);
        freed += s.bytes;
      } catch {}
    }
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
        if (entry?.id && digestSeen.has(entry.id)) continue; // already in an earlier generation
        const row = digestEntry(entry, { sessionId, gen, cwd });
        if (row) rows.push(JSON.stringify(row));
        if (entry?.id) digestSeen.add(entry.id);
      }
      if (rows.length) {
        const dgz = zlib.gzipSync(Buffer.from(rows.join("\n") + "\n"), { level: 6 });
        fs.writeFileSync(path.join(gdir, `${base}.digest.ndjson.gz`), dgz);
        digestGzBytes += dgz.length;
        digestRows += rows.length;
      }
    }
  }

  writeStateAtomic(sessionId, {
    sessionId,
    sessionFile,
    cwd,
    gen,
    offset: offset + written,
    seq,
    digestIds: [...digestSeen],
    updatedAt: new Date().toISOString(),
  });

  return {
    segments: chunks.length,
    bytes: written,
    ms: Number(process.hrtime.bigint() - t0) / 1e6,
    gen,
    offset: offset + written,
    digestRows,
    rawGzBytes,
    digestGzBytes,
  };
}
