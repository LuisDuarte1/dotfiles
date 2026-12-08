// Normalise one pi session entry into a row that SQL can answer questions with.
// The raw tier keeps the exact bytes; this tier only has to be *queryable* and free of secrets.

const SECRET_PATTERNS = [
  // cloudflare access service tokens, gh tokens, aws keys, generic bearer/sk- keys
  [/\bCF-Access-Client-(Id|Secret)\s*[:=]\s*\S+/gi, "CF-Access-Client-$1:<redacted>"],
  [/\b(gh[pousr]_[A-Za-z0-9]{16,})/g, "gh:<redacted>"],
  [/\b(AKIA[0-9A-Z]{16})/g, "aws:<redacted>"],
  [/\b(sk-[A-Za-z0-9_-]{12,})/g, "sk:<redacted>"],
  [/\b(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g, "jwt:<redacted>"],
  [/(AGE-SECRET-KEY-1[0-9A-Z]{20,})/g, "age:<redacted>"],
  [/(-----BEGIN [A-Z ]*PRIVATE KEY-----)[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----)/g, "$1<redacted>$2"],
];

export function redact(text) {
  if (typeof text !== "string" || text === "") return "";
  let out = text;
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  return out;
}

// First line of an error, collapsed: this is the clustering key for "what keeps failing".
export function errorSignature(text) {
  const first = redact(String(text || "")).split("\n").find((l) => l.trim() !== "") || "";
  return first
    .replace(/0x[0-9a-f]+/gi, "0x")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b\d{2,}\b/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

const pathsIn = (s) => {
  const out = new Set();
  const re = /(?:^|[\s"'(])((?:\/|~\/)[\w.@%+-]+\/[\w.@%/+-]*[\w.@%+-]?)/g;
  let m;
  while ((m = re.exec(String(s || ""))) !== null) out.add(m[1]);
  return [...out];
};

const textOf = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (b && typeof b.text === "string" ? b.text : b && typeof b.thinking === "string" ? b.thinking : ""))
    .join("\n");
};

/** @returns {object|null} one flat, redacted row */
export function digestEntry(entry, ctx) {
  if (!entry || typeof entry !== "object") return null;
  const base = {
    session: ctx.sessionId,
    gen: ctx.gen,
    entry_id: entry.id || null,
    parent_id: entry.parentId || null,
    ts: entry.timestamp || null,
    type: entry.type || null,
  };
  if (entry.type === "message") {
    const m = entry.message || {};
    const role = m.role || null;
    const text = textOf(m.content);
    const tools = Array.isArray(m.content) ? m.content.filter((b) => b && b.type === "toolCall") : [];
    const files = new Set(pathsIn(text));
    for (const t of tools) for (const p of pathsIn(JSON.stringify(t.arguments || {}))) files.add(p);
    const toolResult = role === "toolResult";
    return {
      ...base,
      role,
      tool: toolResult ? m.toolName || null : tools.map((t) => t.name).join(",") || null,
      is_error: toolResult ? m.isError === true : m.stopReason === "error" ? true : false,
      duration_ms: typeof m.durationMs === "number" ? m.durationMs : null,
      err_sig: toolResult || m.stopReason === "error" ? errorSignature(text) : "",
      text_len: text.length,
      cmd_prefix: tools.length ? String(tools[0].arguments?.command || "").split("\n")[0].slice(0, 80) : "",
      files_touched: [...files].slice(0, 20),
      model: m.model || null,
      provider: m.provider || null,
      tokens_in: m.usage?.input ?? null,
      tokens_out: m.usage?.output ?? null,
      cost: m.usage?.cost?.total ?? null,
      cwd: ctx.cwd || null,
    };
  }
  // model_change / thinking_level_change / compaction / branch_summary / custom ...
  const rest = { ...base, role: null, tool: null, is_error: false, files_touched: [] };
  if (entry.type === "model_change") rest.model = entry.modelId || null;
  if (entry.type === "thinking_level_change") rest.cmd_prefix = `thinking=${entry.thinkingLevel}`;
  return rest;
}
