// link-gate logic: find the links in an outbound message, check each one, append notes for the
// links that did not check out, for Markdown labels that name another domain than the link, and
// for action claims without proof. No OpenClaw imports, so it runs under plain `node --test`.
import { addressVerdict, hostVerdict } from "./address.js";

export const DEFAULTS = Object.freeze({
  channels: [],
  agents: [],
  timeoutMs: 6000,
  totalBudgetMs: 12000,
  maxUrls: 8,
  maxRedirects: 5,
  maxBodyBytes: 262144,
  cacheMinutes: 10,
  summaryWhenOk: false,
  skipHosts: [],
  blockedHostSuffixes: [],
  userAgent: "Mozilla/5.0 (compatible; openclaw-link-gate/1.0)",
  acceptLanguage: "en;q=0.9,*;q=0.5",
  deadMarkers: [
    "page not found",
    "no longer available",
    "no longer accepting applications",
    "this job has expired",
    "job has been closed",
    "position has been filled",
  ],
  claimRules: [
    {
      pattern: "\\b(?:scheduled|created|added|set up)\\b[^.\\n]{0,40}\\b(?:cron|reminder|scheduled job)",
      need: "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}|\\bjob id\\b|\\bid[:=]\\s*\\S+",
      label: "a scheduled job is claimed without its job id",
    },
    {
      pattern: "\\b(?:verified|checked|scanned|tested|linted)\\b[^.\\n]{0,40}\\b(?:linter|scanner|decoder|link checker|tests?)\\b",
      need: "\\bOK\\b|\\bPASS(?:ED)?\\b|\\b\\d+ passed\\b",
      label: "a check is claimed without the tool's OK line",
    },
  ],
  texts: {
    header: "Link check: some links did not check out",
    okSummary: "Link check: {n} of {n} links open",
    line: "- {link} - {reason}",
    bare: " (given without https://)",
    http: "HTTP {status}",
    marker: 'the page says "{marker}"',
    listing: "redirects to a general page: {to}",
    refused: "not checked: {why}",
    redirectRefused: "not checked: redirects to a {why}",
    tooManyRedirects: "more than {max} redirects",
    timeout: "did not answer in time",
    error: "did not open ({code})",
    mismatch: "- the label says {labelHost}, but the link goes to {urlHost}: {link}",
    claim: "Not proven: {label}",
  },
});

const LIMITS = {
  timeoutMs: [1000, 20000],
  totalBudgetMs: [2000, 30000],
  maxUrls: [1, 20],
  maxRedirects: [0, 10],
  maxBodyBytes: [1024, 4194304],
  cacheMinutes: [0, 1440],
};

/**
 * Plugin config (any shape) -> complete options with defaults; out-of-range numbers fall back.
 * @param {Record<string, any>} raw
 */
export function resolveConfig(raw) {
  const c = raw && typeof raw === "object" ? raw : {};
  const out = { ...DEFAULTS, texts: { ...DEFAULTS.texts, ...(c.texts && typeof c.texts === "object" ? c.texts : {}) } };
  for (const [k, [lo, hi]] of Object.entries(LIMITS)) {
    const v = Number(c[k]);
    if (c[k] !== undefined && Number.isFinite(v) && v >= lo && v <= hi) out[k] = v;
  }
  for (const k of ["channels", "agents", "skipHosts", "blockedHostSuffixes", "deadMarkers", "claimRules"]) {
    if (Array.isArray(c[k])) out[k] = c[k];
  }
  for (const k of ["userAgent", "acceptLanguage"]) if (typeof c[k] === "string" && c[k]) out[k] = c[k];
  if (typeof c.summaryWhenOk === "boolean") out.summaryWhenOk = c.summaryWhenOk;
  // an empty marker is in every page and would mark every link dead: skipped, reported once by the hook
  out.problems = [];
  out.deadMarkers = out.deadMarkers.filter((mk, i) => {
    if (String(mk ?? "").trim()) return true;
    out.problems.push(`deadMarkers[${i}] is empty, skipped`);
    return false;
  });
  return out;
}

/** "{name}" placeholders -> values */
export const fill = (tpl, vars) => String(tpl).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
const md = (word, url) => `[${String(word).replace(/[[\]]/g, "")}](${url})`;

const TLDS = "com|net|org|io|dev|ai|app|co|me|info|biz|us|uk|eu|de|fr|es|it|nl|be|ch|at|se|no|fi|dk|pl|cz|sk|hu|ro|ua|ca|au|nz|jp|in|br|tv|xyz|online|site|shop|store|tech|cloud|page|link|jobs|gg|so|ly|to|cc|edu|gov";
// 1) with a scheme (an IPv6 host in brackets included); 2) a domain with any TLD followed by a path;
// 3) a bare domain with a known TLD.
const URL_RE = new RegExp(
  `(?<![@\\w/.])(?:https?:\\/\\/(?:\\[[0-9a-f:.%]+\\])?[^\\s<>"'\\]]*|(?:[a-z0-9-]+\\.)+[a-z]{2,10}\\/[^\\s<>"'\\]]+|(?:[a-z0-9-]+\\.)+(?:${TLDS})(?![a-z0-9-]|\\.[a-z0-9]))`,
  "gi",
);
const MD_LINK_RE = /\[([^\]\n]+)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)/g;
const A_TAG_RE = /<a\s[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;

/** Trailing punctuation off; a closing parenthesis only when it has no opening one in the URL. */
export function trimUrl(raw) {
  let s = String(raw).replace(/[.,;:!?'"»]+$/, "");
  const count = (ch) => s.split(ch).length - 1;
  while (s.endsWith(")") && count(")") > count("(")) s = s.slice(0, -1).replace(/[.,;:!?'"»]+$/, "");
  return s;
}

/**
 * Links that sit on a word: `[word](url)` and `<a href="url">word</a>` -> Map(url -> word).
 * @param {string} text
 */
export function markupLinks(text) {
  const map = new Map();
  const t = String(text || "");
  for (const m of t.matchAll(MD_LINK_RE)) if (!map.has(m[2])) map.set(m[2], m[1].trim());
  for (const m of t.matchAll(A_TAG_RE)) if (!map.has(m[1])) map.set(m[1], m[2].replace(/<[^>]+>/g, "").trim());
  return map;
}

/**
 * @typedef {{ shown: string, url: string, host: string, bare: boolean, label: string }} Link
 * @param {string} text
 * @param {{ maxUrls?: number, skipHosts?: string[] }} [opts]
 * @returns {Link[]}
 */
export function extractLinks(text, opts = {}) {
  const max = opts.maxUrls || DEFAULTS.maxUrls;
  const skip = (opts.skipHosts || []).map((h) => String(h).toLowerCase());
  const marked = markupLinks(text);
  const out = [];
  const seen = new Set();
  for (const m of String(text || "").matchAll(URL_RE)) {
    const raw = trimUrl(m[0]);
    const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    let u;
    try {
      u = new URL(withScheme);
    } catch {
      continue;
    }
    const host = u.hostname.toLowerCase();
    if (skip.some((s) => host === s || host.endsWith(`.${s}`))) continue;
    const key = withScheme.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ shown: raw, url: withScheme, host, bare: !/^https?:\/\//i.test(raw), label: marked.get(raw) || "" });
    if (out.length >= max) break;
  }
  return out;
}

const LABEL_DOMAIN = /(https?:\/\/|www\.)?((?:[a-z0-9-]+\.)+([a-z]{2,63}))(?![a-z0-9-])/gi;
const KNOWN_TLD = new RegExp(`^(?:${TLDS})$`, "i");
const site = (h) => String(h).toLowerCase().replace(/\.+$/, "").replace(/^www\./, "");
/** Same site when equal or one is a subdomain of the other. */
export const sameSite = (a, b) => {
  const x = site(a);
  const y = site(b);
  return x === y || x.endsWith(`.${y}`) || y.endsWith(`.${x}`);
};

/**
 * A label that names a domain different from where the link goes -> { labelHost, urlHost }, else null.
 * A domain in a label counts when it has a scheme or `www.`, or ends in a known TLD.
 * @param {string} label
 * @param {string} url
 */
export function labelMismatch(label, url) {
  let urlHost;
  try {
    urlHost = new URL(url).hostname;
  } catch {
    return null;
  }
  for (const m of String(label || "").matchAll(LABEL_DOMAIN)) {
    if (!m[1] && !KNOWN_TLD.test(m[3])) continue;
    let labelHost;
    try {
      labelHost = new URL(`http://${m[2]}`).hostname;
    } catch {
      continue;
    }
    if (!sameSite(labelHost, urlHost)) return { labelHost: site(labelHost), urlHost: site(urlHost) };
  }
  return null;
}

/**
 * @param {string} text
 * @param {{ pattern: string, need: string, label: string }[]} rules pattern is case-insensitive, need is not
 * @returns {string[]} labels of the rules that fire
 */
export function findUnprovenClaims(text, rules = DEFAULTS.claimRules) {
  const t = String(text || "");
  const out = [];
  for (const r of rules) {
    try {
      if (new RegExp(r.pattern, "i").test(t) && !new RegExp(r.need).test(t)) out.push(String(r.label));
    } catch {
      // a broken rule from config is skipped, the others still run
    }
  }
  return out;
}

function listingRedirect(from, to) {
  try {
    const a = new URL(from);
    const b = new URL(to);
    if (a.hostname !== b.hostname) return false;
    const pa = a.pathname.split("/").filter(Boolean);
    const pb = b.pathname.split("/").filter(Boolean);
    return pa.length >= 2 && pb.length < pa.length - 1;
  } catch {
    return false;
  }
}

/**
 * Decides whether one URL may be requested, before the request. Literal hosts are judged directly;
 * a name is resolved and refused when ANY of its addresses is blocked.
 * @param {string} href
 * @param {(host: string) => Promise<{ address: string, family?: number }[]>} resolve
 * @param {string[]} [extraSuffixes]
 * @returns {Promise<{ ok: true, url: URL, address: string, family: number } | { ok: false, refused: boolean, why: string }>}
 */
export async function guardTarget(href, resolve, extraSuffixes = []) {
  let u;
  try {
    u = new URL(href);
  } catch {
    return { ok: false, refused: false, why: "malformed link" };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, refused: true, why: `${u.protocol} link` };
  if (u.username || u.password) return { ok: false, refused: true, why: "link with a user name or password" };
  const hv = hostVerdict(u.hostname, extraSuffixes);
  if (hv.blocked) return { ok: false, refused: true, why: hv.reason };
  if (!hv.name) return { ok: true, url: u, address: u.hostname.replace(/^\[|\]$/g, ""), family: hv.family };
  let list;
  try {
    list = await resolve(u.hostname);
  } catch (e) {
    return { ok: false, refused: false, why: String((e && (e.code || e.message)) || "lookup failed").slice(0, 60) };
  }
  if (!Array.isArray(list) || !list.length) return { ok: false, refused: false, why: "ENOTFOUND" };
  for (const a of list) {
    const v = addressVerdict(String(a && a.address));
    if (v.blocked) return { ok: false, refused: true, why: `name that resolves to a ${v.reason}` };
  }
  const first = list[0];
  return { ok: true, url: u, address: String(first.address), family: Number(first.family) || (String(first.address).includes(":") ? 6 : 4) };
}

const REDIRECT = new Set([301, 302, 303, 307, 308]);

/**
 * One checker per plugin instance: its own cache, its own network functions and clock.
 * @param {{ resolve: Function, request: Function, now?: () => number,
 *   timers?: { setTimeout: Function, clearTimeout: Function } }} deps
 */
export function createLinkChecker(deps) {
  const { resolve, request } = deps;
  const now = deps.now || Date.now;
  const timers = deps.timers || { setTimeout, clearTimeout };
  const cache = new Map();

  async function walk(url, cfg, signal) {
    const texts = cfg.texts;
    const timedOut = () => ({ ok: false, kind: "timeout", status: 0, finalUrl: url, reason: texts.timeout });
    let current = url;
    for (let hop = 0; ; hop++) {
      // after the per-link timer fired no new request starts (the lookup of a hop can outlast it)
      if (signal.aborted) return timedOut();
      const g = await guardTarget(current, resolve, cfg.blockedHostSuffixes);
      if (!g.ok) {
        if (g.refused) {
          const tpl = hop ? texts.redirectRefused : texts.refused;
          return { ok: false, kind: hop ? "redirect-refused" : "refused", status: 0, finalUrl: current, reason: fill(tpl, { why: g.why }) };
        }
        return { ok: false, kind: "error", status: 0, finalUrl: current, reason: fill(texts.error, { code: g.why }) };
      }
      if (signal.aborted) return timedOut();
      let res;
      try {
        res = await request({
          url: g.url.href,
          address: g.address,
          family: g.family,
          headers: { "User-Agent": cfg.userAgent, "Accept-Language": cfg.acceptLanguage },
          maxBytes: cfg.maxBodyBytes,
          signal,
        });
      } catch (e) {
        const code = String((e && (e.code || e.name || e.message)) || "network error").slice(0, 60);
        return { ok: false, kind: "error", status: 0, finalUrl: current, reason: fill(texts.error, { code }) };
      }
      const status = Number(res && res.status) || 0;
      if (REDIRECT.has(status) && res.location) {
        if (hop >= cfg.maxRedirects) {
          return { ok: false, kind: "too-many-redirects", status, finalUrl: current, reason: fill(texts.tooManyRedirects, { max: cfg.maxRedirects }) };
        }
        try {
          current = new URL(String(res.location), g.url).href;
        } catch {
          return { ok: false, kind: "error", status, finalUrl: current, reason: fill(texts.error, { code: "bad redirect" }) };
        }
        continue;
      }
      const body = String((res && res.body) || "").slice(0, cfg.maxBodyBytes).toLowerCase();
      const marker = cfg.deadMarkers.find((mk) => body.includes(String(mk).toLowerCase()));
      const listing = listingRedirect(url, current);
      const live = status >= 200 && status < 400;
      if (!live) return { ok: false, kind: "http", status, finalUrl: current, reason: fill(texts.http, { status }) };
      if (marker) return { ok: false, kind: "marker", status, finalUrl: current, reason: fill(texts.marker, { marker }) };
      if (listing) return { ok: false, kind: "listing", status, finalUrl: current, reason: fill(texts.listing, { to: md("link", current) }) };
      return { ok: true, kind: "ok", status, finalUrl: current, reason: "" };
    }
  }

  /**
   * @param {string} url
   * @param {ReturnType<typeof resolveConfig>} cfg
   * @param {number} timeoutMs
   */
  async function checkUrl(url, cfg, timeoutMs = cfg.timeoutMs) {
    const t0 = now();
    const hit = cache.get(url);
    if (hit && t0 - hit.at < cfg.cacheMinutes * 60000) return hit.result;
    const ctrl = new AbortController();
    let timer;
    const timeout = new Promise((done) => {
      timer = timers.setTimeout(() => {
        ctrl.abort();
        done({ ok: false, kind: "timeout", status: 0, finalUrl: url, reason: cfg.texts.timeout });
      }, timeoutMs);
    });
    let result;
    try {
      result = await Promise.race([walk(url, cfg, ctrl.signal), timeout]);
    } finally {
      timers.clearTimeout(timer);
    }
    cache.set(url, { at: now(), result });
    if (cache.size > 500) cache.delete(cache.keys().next().value);
    return result;
  }

  return { checkUrl, cache };
}

/**
 * Checks one outbound text. Returns the new content when a note was added.
 * @param {string} text
 * @param {ReturnType<typeof resolveConfig>} cfg
 * @param {ReturnType<typeof createLinkChecker>} checker
 */
export async function gateMessage(text, cfg, checker) {
  const links = extractLinks(text, cfg);
  const claims = findUnprovenClaims(text, cfg.claimRules);
  const mismatches = [];
  for (const l of links) {
    const m = l.label ? labelMismatch(l.label, l.url) : null;
    if (m) mismatches.push({ ...l, ...m });
  }
  if (!links.length && !claims.length) return { changed: false, content: text, links: [], claims, mismatches };
  const timeoutMs = Math.min(cfg.timeoutMs, cfg.totalBudgetMs);
  const results = await Promise.all(links.map(async (l) => ({ ...l, ...(await checker.checkUrl(l.url, cfg, timeoutMs)) })));
  const t = cfg.texts;
  const lines = [];
  const bad = results.filter((r) => !r.ok);
  if (bad.length) {
    lines.push(t.header);
    for (const b of bad) {
      lines.push(fill(t.line, { link: md(b.label || b.host.replace(/^www\./, ""), b.url), reason: b.reason }) + (b.bare ? t.bare : ""));
    }
  } else if (results.length && cfg.summaryWhenOk) {
    lines.push(fill(t.okSummary, { n: results.length }));
  }
  for (const m of mismatches) lines.push(fill(t.mismatch, { labelHost: m.labelHost, urlHost: m.urlHost, link: md(m.label, m.url) }));
  for (const c of claims) lines.push(fill(t.claim, { label: c }));
  if (!lines.length) return { changed: false, content: text, links: results, claims, mismatches };
  return { changed: true, content: `${text}\n\n${lines.join("\n")}`, links: results, claims, mismatches };
}
