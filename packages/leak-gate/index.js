// leak-gate: cancels outbound texts that must not reach the chat (see gate.js for the classes).
// llm_output records raw final texts that mix a silent token with other text, because the gateway
// strips a leading or trailing token before the send hooks run; the send hooks then recognise the
// rest. llm_output needs plugins.entries.leak-gate.hooks.allowConversationAccess=true.
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decide, heldDirProblem, resolveConfig, silentMix } from "./gate.js";

function pluginConfig(api, event) {
  const own = event && event.context && event.context.pluginConfig;
  if (own && typeof own === "object") return own;
  try {
    const c = typeof api.pluginConfig === "function" ? api.pluginConfig() : api.pluginConfig;
    return c && typeof c === "object" ? c : {};
  } catch {
    return {};
  }
}
function agentOf(ctx) {
  if (ctx && ctx.agentId) return String(ctx.agentId);
  const sk = String((ctx && ctx.sessionKey) || "");
  return sk.startsWith("agent:") ? sk.split(":")[1] || "" : "";
}
const channelOf = (ctx, event) => String((event && event.channel) || (ctx && (ctx.channelId || ctx.messageProvider)) || "").toLowerCase();
const listed = (list, value) => !list.length || (value !== "" && list.includes(value));
/** mediaUrl / mediaUrls of a reply payload or of message_sending metadata */
function mediaOf(o) {
  const urls = [];
  if (o && typeof o.mediaUrl === "string" && o.mediaUrl) urls.push(o.mediaUrl);
  if (o && Array.isArray(o.mediaUrls)) urls.push(...o.mediaUrls.filter((u) => typeof u === "string" && u));
  return [...new Set(urls)];
}
const nonEmptyLines = (text) => String(text).split("\n").filter((l) => l.trim()).length;

/**
 * @param {{ now?: () => number }} [deps] clock; tests pass a fake one
 */
export function createPlugin(deps = {}) {
  const now = deps.now || Date.now;
  return {
    id: "leak-gate",
    name: "Leak Gate",
    description: "Stops silent tokens, harness notices, raw sub-agent reports and internal paths from reaching the chat.",
    register(api) {
      /** agent -> [{ ts, sessionKey, runId, text }] raw mixed texts seen in llm_output */
      const records = new Map();
      let held = 0;
      const fresh = (agent, cfg) => (records.get(agent) || []).filter((r) => now() - r.ts <= cfg.silentTtlMinutes * 60000);
      const warned = new Set();
      const warnOnce = (problems) => {
        for (const w of problems) {
          if (warned.has(w)) continue;
          warned.add(w);
          api.logger?.warn?.(`leak-gate: config ${w}`);
        }
      };
      /** heldDir -> usable; each value is checked once, the configured one right here at register time */
      const heldDirs = new Map();
      const heldDirOk = (dir) => {
        if (!heldDirs.has(dir)) {
          const why = heldDirProblem(dir);
          if (why) api.logger?.warn?.(`leak-gate: config heldDir ${why}, held copies are off`);
          heldDirs.set(dir, !why);
        }
        return heldDirs.get(dir);
      };
      heldDirOk(resolveConfig(pluginConfig(api, null)).heldDir);

      /** Writes the cancelled text and the media URLs that went with it; -> file or "" */
      function park(cfg, agent, text, media) {
        if (!cfg.heldDir) return "";
        if (!heldDirOk(cfg.heldDir)) return "";
        try {
          mkdirSync(cfg.heldDir, { recursive: true, mode: 0o700 });
          const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
          const file = join(cfg.heldDir, `${(agent || "unknown").replace(/[^\w-]/g, "_")}-${stamp}-${++held}.json`);
          writeFileSync(file, `${JSON.stringify({ text: String(text), mediaUrls: media }, null, 1)}\n`, { mode: 0o600 });
          return file;
        } catch (e) {
          api.logger?.warn?.(`leak-gate: could not write the held text: ${e?.message || e}`);
          return "";
        }
      }

      /**
       * -> null (send) or the decision; logs without the message text. A record of another run is
       * skipped when the send carries a runId. Only a one-line artifact is dropped without a copy.
       */
      function check(event, ctx, { text, src, sessionKey, runId, media }) {
        const cfg = resolveConfig(pluginConfig(api, event));
        warnOnce(cfg.problems);
        const agent = agentOf(ctx);
        if (!listed(cfg.channels, channelOf(ctx, src === "payload" ? event : null)) || !listed(cfg.agents, agent)) return null;
        const recs = fresh(agent, cfg).filter((r) => !runId || !r.runId || r.runId === runId);
        const d = decide(text, cfg, recs, sessionKey);
        if (!d) return null;
        const file = d.kind === "artifact" && nonEmptyLines(text) <= 1 ? "" : park(cfg, agent, text, media);
        api.logger?.info?.(`leak-gate: ${d.kind} cancelled (${src}) agent=${agent || "?"}${file ? " held=yes" : ""}`);
        return d;
      }

      api.on("llm_output", (event, ctx) => {
        try {
          const cfg = resolveConfig(pluginConfig(api, event));
          const agent = agentOf(ctx);
          if (!listed(cfg.agents, agent)) return;
          const texts = (Array.isArray(event?.assistantTexts) ? event.assistantTexts : []).filter((t) => typeof t === "string");
          if (!texts.length) return;
          const sk = String((ctx && ctx.sessionKey) || "");
          const runId = String(event?.runId || (ctx && ctx.runId) || "");
          // this session's new raw final replaces its old records; a clean final just drops them
          const keep = fresh(agent, cfg).filter((r) => r.sessionKey !== sk);
          const mixed = texts.filter((t) => silentMix(t, cfg.silentTokens)).map((text) => ({ ts: now(), sessionKey: sk, runId, text }));
          records.set(agent, [...keep, ...mixed].slice(-20));
        } catch (e) {
          api.logger?.warn?.(`leak-gate: ${e?.message || e}`);
        }
      });

      api.on(
        "message_sending",
        (event, ctx) => {
          try {
            const text = typeof event?.content === "string" ? event.content : "";
            if (!text) return undefined;
            const sessionKey = String((ctx && ctx.sessionKey) || "");
            const d = check(event, ctx, { text, src: "send", sessionKey, runId: "", media: mediaOf(event?.metadata) });
            if (d) return { cancel: true, cancelReason: d.why };
          } catch (e) {
            api.logger?.warn?.(`leak-gate: ${e?.message || e}`);
          }
          return undefined;
        },
        { priority: 100 },
      );

      api.on(
        "reply_payload_sending",
        (event, ctx) => {
          try {
            const payload = event?.payload || {};
            const text = typeof payload.text === "string" ? payload.text : "";
            if (!text) return undefined;
            const sessionKey = String(event?.sessionKey || (ctx && ctx.sessionKey) || "");
            const runId = String(event?.runId || "");
            const d = check(event, ctx, { text, src: "payload", sessionKey, runId, media: mediaOf(payload) });
            if (!d) return undefined;
            const media = payload.mediaUrl || (Array.isArray(payload.mediaUrls) && payload.mediaUrls.length) || payload.media;
            // an artifact caption on a media reply: the media still goes, without the caption
            if (d.kind === "artifact" && media) return { payload: { ...payload, text: "" } };
            return { cancel: true, reason: d.why };
          } catch (e) {
            api.logger?.warn?.(`leak-gate: ${e?.message || e}`);
          }
          return undefined;
        },
        { priority: 100 },
      );
    },
  };
}

export default definePluginEntry(createPlugin());
