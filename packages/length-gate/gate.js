// length-gate logic: count reply lines, classify the reply, build the next-turn reminder.
// No OpenClaw imports, so it runs under plain `node --test`.

export const DEFAULTS = Object.freeze({
  channels: [],
  agents: [],
  limit: 5,
  questionLimit: 14,
  breakdownLimit: 40,
  shortLimit: 3,
  allowMarkers: ["Breakdown:", "In detail:"],
  shortPatterns: ["\\bbriefly\\b", "\\bin short\\b", "\\bshort answer\\b", "\\btl;?dr\\b", "\\bin (?:a few|two|2) words\\b", "\\bkeep it short\\b"],
  reminderTtlHours: 24,
  ownerId: "",
  normalizeDashes: false,
  skipCronSessions: true,
  statsFile: "",
  texts: {
    reminder:
      "[length-gate] Your previous reply had {lines} non-empty lines (allowed {allowed}; normal cap {limit}). This one: result first, up to {limit} lines; long material goes to a file with a short pointer in chat. A requested breakdown starts with \"{marker}\".",
    shortHint: "[length-gate] The user asked for a short answer: {shortLimit} non-empty lines at most, a list goes on one line.",
    ownerTypo: "target looks like a typo of the owner id",
  },
});

const LIMITS = { limit: [1, 50], questionLimit: [1, 60], breakdownLimit: [1, 400], shortLimit: [1, 20], reminderTtlHours: [1, 168] };

/** @param {Record<string, any>} raw */
export function resolveConfig(raw) {
  const c = raw && typeof raw === "object" ? raw : {};
  const out = { ...DEFAULTS, texts: { ...DEFAULTS.texts, ...(c.texts && typeof c.texts === "object" ? c.texts : {}) } };
  for (const [k, [lo, hi]] of Object.entries(LIMITS)) {
    const v = Number(c[k]);
    if (c[k] !== undefined && Number.isInteger(v) && v >= lo && v <= hi) out[k] = v;
  }
  for (const k of ["channels", "agents", "allowMarkers", "shortPatterns"]) if (Array.isArray(c[k])) out[k] = c[k].map(String);
  for (const k of ["ownerId", "statsFile"]) if (typeof c[k] === "string" || typeof c[k] === "number") out[k] = String(c[k]);
  for (const k of ["normalizeDashes", "skipCronSessions"]) if (typeof c[k] === "boolean") out[k] = c[k];
  return out;
}

export const fill = (tpl, vars) => String(tpl).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));

/** Non-empty lines outside ``` code blocks. */
export function countLines(text) {
  const noCode = String(text || "").replace(/```[\s\S]*?```/g, "");
  return noCode.split("\n").filter((l) => l.trim().length > 0).length;
}

/**
 * @param {string} text
 * @param {ReturnType<typeof resolveConfig>} cfg
 * @returns {{ lines: number, allowed: number, over: boolean, kind: "normal" | "breakdown" | "questions" | "command" }}
 */
export function classify(text, cfg = DEFAULTS) {
  const t = String(text || "");
  const lines = countLines(t);
  const head = t.trimStart();
  const isBreakdown = cfg.allowMarkers.some((m) => m && head.startsWith(m));
  const qmarks = (t.match(/\?/g) || []).length;
  const optionLines = (t.match(/(^|\n)\s*(\d+[).]|[a-z][).]|[-*•])\s+\S/gi) || []).length;
  const isQuestionBatch = qmarks >= 2 && optionLines >= 3;
  const isCommandOutput = /^(```|\s*[{[])/.test(head);
  let allowed = cfg.limit;
  if (isBreakdown) allowed = cfg.breakdownLimit;
  else if (isQuestionBatch) allowed = cfg.questionLimit;
  const over = !isCommandOutput && lines > allowed;
  const kind = isBreakdown ? "breakdown" : isQuestionBatch ? "questions" : isCommandOutput ? "command" : "normal";
  return { lines, allowed, over, kind };
}

/** The user asked for a short answer in this prompt. */
export function wantsShort(prompt, patterns = DEFAULTS.shortPatterns) {
  const p = String(prompt || "");
  return patterns.some((src) => {
    try {
      return new RegExp(src, "i").test(p);
    } catch {
      return false;
    }
  });
}

/**
 * A short answer was asked for in this turn: the reply is measured against shortLimit.
 * Breakdowns and command output keep their own rule; an expectation older than an hour is ignored.
 */
export function applyExpect(v, exp, now) {
  if (!exp || now - (exp.ts || 0) > 3600000 || v.kind === "breakdown" || v.kind === "command") return v;
  const allowed = Math.min(v.allowed, Number(exp.limit) || DEFAULTS.shortLimit);
  return { ...v, allowed, over: v.lines > allowed, kind: v.kind === "normal" ? "short" : v.kind };
}

export function buildReminder(v, cfg = DEFAULTS) {
  return fill(cfg.texts.reminder, { lines: v.lines, allowed: v.allowed, limit: cfg.limit, marker: cfg.allowMarkers[0] || "" });
}

export function shortHint(cfg = DEFAULTS) {
  return fill(cfg.texts.shortHint, { shortLimit: cfg.shortLimit });
}

export function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
    prev = cur;
  }
  return prev[b.length];
}

/**
 * A numeric target one or two digits away from the owner id is a likely typo (the message would
 * go to a stranger). The owner id itself, groups, @names and an unset ownerId -> false.
 */
export function ownerIdTypo(to, ownerId) {
  if (!ownerId) return false;
  const id = String(to || "").trim().split(":").pop();
  if (!/^\d{5,15}$/.test(id) || id === String(ownerId)) return false;
  const d = editDistance(id, String(ownerId));
  return d >= 1 && d <= 2;
}

/** U+2014 / U+2013 -> "-" ; returns the new text and how many were replaced. */
export function replaceDashes(text) {
  const n = (String(text).match(/[—–]/g) || []).length;
  return { text: n ? String(text).replace(/[—–]/g, "-") : String(text), n };
}

/** ISO week label, e.g. 2026-W51, of a UTC time. */
export function isoWeek(ms) {
  const d = new Date(ms);
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return `${t.getUTCFullYear()}-W${String(Math.ceil(((t - y0) / 86400000 + 1) / 7)).padStart(2, "0")}`;
}
