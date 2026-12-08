// Sink configuration. Three sources, in order: explicit settings key, environment, default off.
// No secrets live here: the edge variant reads its two CF Access headers from the environment.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_INTERVAL_MS = 15_000;

function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(path.join(os.homedir(), ".pi", "agent", "settings.json"), "utf8"));
  } catch {
    return {};
  }
}

export function parseHeaders(value) {
  const out = {};
  if (!value) return out;
  if (value.trim().startsWith("{")) return JSON.parse(value);
  for (const part of value.split(";")) {
    const i = part.indexOf(":");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

export function resolveSink(env = process.env) {
  const settings = readSettings().sessionSink || {};
  const disabled = fs.existsSync(path.join(env.PI_SESSIONS_STATE || path.join(env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "pi-sessions"), "disabled"));
  const endpoint = settings.endpoint || env.PI_SESSIONS_SINK || "";
  const headers = {
    ...parseHeaders(settings.headers),
    ...parseHeaders(env.PI_SESSIONS_HEADERS),
  };
  return {
    enabled: settings.enabled !== false && endpoint !== "" && !disabled,
    endpoint,
    headers,
    digest: settings.digest !== false,
    intervalMs: settings.intervalMs || DEFAULT_INTERVAL_MS,
    maxSpoolBytes: settings.maxSpoolBytes || 256 * 1024 * 1024,
    maxSegmentBytes: settings.maxSegmentBytes || 256 * 1024,
    disabledMarker: path.join(env.PI_SESSIONS_STATE || path.join(env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "pi-sessions"), "disabled"),
  };
}
