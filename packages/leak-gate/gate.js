// leak-gate logic: texts that must not reach the chat at all. No OpenClaw imports.
//  - harness artifacts: a whole message that is only a silent token or a runtime notice
//  - a silent token (NO_REPLY, ANNOUNCE_SKIP) on its own line next to real text
//  - the rest of such a text after the gateway stripped the token (matched against llm_output)
//  - a sub-agent's raw report: first line is a report path, or an internal announce header
//  - a configured internal path prefix anywhere in the text

export const DEFAULTS = Object.freeze({
  channels: [],
  agents: [],
  silentTokens: ["NO_REPLY", "ANNOUNCE_SKIP"],
  artifactPatterns: [
    "^\\s*(?:no response requested|no response needed|no reply needed|nothing to respond to)\\.?\\s*$",
    "^\\s*(?:\\u21aa\\ufe0f?\\s*)?model fallback(?: cleared)?:",
  ],
  reportPathPattern: "^/(?:[^/\\s]+/)+[^/\\s]+\\.md$",
  announceHeaders: ["[Internal task completion event]", "A background task completed. Use this result to reply"],
  internalPathPrefixes: [],
  silentTtlMinutes: 10,
  heldDir: "",
});

/**
 * Plugin config -> complete options.
 * @param {Record<string, any>} raw
 */
export function resolveConfig(raw) {
  const c = raw && typeof raw === "object" ? raw : {};
  const out = { ...DEFAULTS };
  for (const k of ["channels", "agents", "silentTokens", "artifactPatterns", "announceHeaders", "internalPathPrefixes"]) {
    if (Array.isArray(c[k])) out[k] = c[k].map(String);
  }
  if (typeof c.reportPathPattern === "string") out.reportPathPattern = c.reportPathPattern;
  if (typeof c.heldDir === "string") out.heldDir = c.heldDir;
  const ttl = Number(c.silentTtlMinutes);
  if (c.silentTtlMinutes !== undefined && Number.isFinite(ttl) && ttl >= 1 && ttl <= 120) out.silentTtlMinutes = ttl;
  return out;
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const safeRe = (src, flags) => {
  try {
    return new RegExp(src, flags);
  } catch {
    return null;
  }
};

/** The whole text is silent token lines only, or a runtime notice. */
export function isArtifact(text, cfg = DEFAULTS) {
  const t = String(text || "");
  const ls = silentLines(t, cfg.silentTokens);
  if (ls.some((l) => l.token) && ls.every((l) => l.token || !l.line.trim())) return true;
  return cfg.artifactPatterns.some((p) => {
    const re = safeRe(p, "i");
    return re ? re.test(t) : false;
  });
}

/**
 * Lines with a `token` field: the silent token on that line, or null. Lines inside ``` or ~~~
 * blocks never count; an indented token line does (the gateway strips an indented token too).
 * @param {string} text
 * @param {string[]} silentTokens
 */
export function silentLines(text, silentTokens = DEFAULTS.silentTokens) {
  const tokens = silentTokens.map(escapeRe).join("|");
  const re = tokens ? new RegExp(`^\\s*(?:\\*\\*)?(${tokens})(?:\\*\\*)?[.!]?\\s*$`, "i") : null;
  let fence = "";
  return String(text || "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => {
      const f = line.match(/^\s*(```|~~~)/);
      if (f && (!fence || f[1] === fence)) {
        fence = fence ? "" : f[1];
        return { line, token: null };
      }
      const m = fence || !re ? null : line.match(re);
      return { line, token: m ? m[1].toUpperCase() : null };
    });
}

/** A token line AND at least one other non-empty line -> the token, else null. */
export function silentMix(text, silentTokens = DEFAULTS.silentTokens) {
  const ls = silentLines(text, silentTokens);
  const tok = ls.find((l) => l.token);
  return tok && ls.some((l) => !l.token && l.line.trim()) ? tok.token : null;
}

export function withoutSilentLines(text, silentTokens = DEFAULTS.silentTokens) {
  return silentLines(text, silentTokens)
    .filter((l) => !l.token)
    .map((l) => l.line)
    .join("\n");
}

const norm = (t) =>
  String(t || "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .join("\n")
    .replace(/\s+/g, " ")
    .trim();

/**
 * The outgoing text is what the gateway made of a recorded raw text (token lines gone): the same
 * text, or a chunk of at least 40 characters of it (a long reply split into several messages).
 */
export function silentMatch(outText, rawText, silentTokens = DEFAULTS.silentTokens) {
  const o = norm(outText);
  const r = norm(withoutSilentLines(rawText, silentTokens));
  if (!o || !r) return false;
  return o === r || (o.length >= 40 && r.includes(o));
}

/** -> "path" | "announce" | null, judged on the first non-empty line (backticks and bold ignored). */
export function reportLeak(text, cfg = DEFAULTS) {
  const first = String(text || "").trimStart().split("\n")[0].trim();
  const bare = first.replace(/^[`*]+|[`*]+$/g, "");
  const re = cfg.reportPathPattern ? safeRe(cfg.reportPathPattern, "") : null;
  if (re && re.test(bare)) return "path";
  if (cfg.announceHeaders.some((h) => h && first.startsWith(h))) return "announce";
  return null;
}

/** First configured internal path prefix found anywhere in the text, else null. */
export function internalPath(text, prefixes = DEFAULTS.internalPathPrefixes) {
  const t = String(text || "");
  return prefixes.find((p) => p && t.includes(p)) || null;
}

/**
 * Decision for one outbound text.
 * @param {string} text
 * @param {ReturnType<typeof resolveConfig>} cfg
 * @param {{ text: string, sessionKey: string }[]} records raw llm_output texts of this agent (fresh only)
 * @param {string} sessionKey session of the send; "" = unknown
 * @returns {{ kind: string, why: string } | null}
 */
export function decide(text, cfg, records = [], sessionKey = "") {
  if (isArtifact(text, cfg)) return { kind: "artifact", why: "harness artifact" };
  const tok = silentMix(text, cfg.silentTokens);
  if (tok) return { kind: "silent-mix", why: `token ${tok} next to other text` };
  const same = records.filter((r) => silentMatch(text, r.text, cfg.silentTokens));
  if (same.some((r) => !r.sessionKey || !sessionKey || r.sessionKey === sessionKey)) {
    return { kind: "silent-strip", why: "rest of a text whose silent token the gateway stripped" };
  }
  const rep = reportLeak(text, cfg);
  if (rep) return { kind: "report", why: rep === "path" ? "raw sub-agent report (report path)" : "raw sub-agent report (announce header)" };
  const p = internalPath(text, cfg.internalPathPrefixes);
  if (p) return { kind: "internal-path", why: "internal path in the text" };
  return null;
}
