// length-gate: soft reply-length gate. message_sending and reply_payload_sending measure outbound
// replies (length is never cut); an over-long reply is remembered per agent and turned into a
// one-shot reminder in that agent's next turn (before_prompt_build). Weekly counters per agent stay
// in memory and, with `statsFile` set, are written to that file.
// Optional: cancel a send to a numeric target one or two digits off `ownerId`; replace long dashes.
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { writeFileSync } from "node:fs";
import { applyExpect, buildReminder, classify, isoWeek, ownerIdTypo, replaceDashes, resolveConfig, shortHint, wantsShort } from "./gate.js";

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
function agentOf(ctx, sessionKey) {
  if (ctx && ctx.agentId) return String(ctx.agentId);
  const sk = String(sessionKey || "");
  return sk.startsWith("agent:") ? sk.split(":")[1] || "" : "";
}
const listed = (list, value) => !list.length || (value !== "" && list.includes(value));
// The same final reply can reach both send hooks; it is counted once within this window.
const SAME_REPLY_MS = 120000;

/**
 * @param {{ now?: () => number, onState?: (state: object) => void }} [deps] clock and a view of
 *   the in-memory state; tests pass both
 */
export function createPlugin(deps = {}) {
  const now = deps.now || Date.now;
  return {
    id: "length-gate",
    name: "Length Gate",
    description: "Soft reply-length gate: counts over-long replies and reminds the agent in its next turn.",
    register(api) {
      const state = { pending: {}, expect: {}, weeks: {}, recent: new Map() };

      function saveStats(cfg) {
        if (!cfg.statsFile) return;
        try {
          writeFileSync(cfg.statsFile, JSON.stringify({ weeks: state.weeks }, null, 1));
        } catch (e) {
          api.logger?.warn?.(`length-gate: stats not written: ${e?.message || e}`);
        }
      }

      /** Counts one final reply of a listed agent. */
      function measure(cfg, agent, sessionKey, text) {
        if (!agent || !listed(cfg.agents, agent)) return;
        if (cfg.skipCronSessions && sessionKey.includes(":cron:")) return;
        const key = `${sessionKey || agent}\u0000${text}`;
        const t = now();
        for (const [k, at] of state.recent) if (t - at > SAME_REPLY_MS) state.recent.delete(k);
        if (state.recent.has(key)) return;
        state.recent.set(key, t);
        const v = applyExpect(classify(text, cfg), state.expect[agent], t);
        delete state.expect[agent];
        const wk = isoWeek(t);
        const w = (state.weeks[wk] = state.weeks[wk] || {});
        const a = (w[agent] = w[agent] || { replies: 0, over: 0, maxLines: 0 });
        a.replies += 1;
        a.maxLines = Math.max(a.maxLines, v.lines);
        if (v.over) {
          a.over += 1;
          state.pending[agent] = { lines: v.lines, allowed: v.allowed, kind: v.kind, ts: t };
          api.logger?.info?.(`length-gate: over agent=${agent} lines=${v.lines} allowed=${v.allowed} kind=${v.kind}`);
        }
        saveStats(cfg);
      }

      api.on(
        "message_sending",
        (event, ctx) => {
          try {
            const cfg = resolveConfig(pluginConfig(api, event));
            const channel = String((ctx && (ctx.channelId || ctx.messageProvider)) || "").toLowerCase();
            if (!listed(cfg.channels, channel)) return undefined;
            const sk = String((ctx && ctx.sessionKey) || "");
            const agent = agentOf(ctx, sk);
            if (ownerIdTypo(event?.to, cfg.ownerId)) {
              api.logger?.warn?.(`length-gate: send cancelled, target is one or two digits off the owner id (agent=${agent || "?"})`);
              return { cancel: true, cancelReason: cfg.texts.ownerTypo };
            }
            const raw = typeof event?.content === "string" ? event.content : "";
            if (!raw) return undefined;
            const d = cfg.normalizeDashes ? replaceDashes(raw) : { text: raw, n: 0 };
            measure(cfg, agent, sk, d.text);
            if (d.n) return { content: d.text };
          } catch (e) {
            api.logger?.warn?.(`length-gate: ${e?.message || e}`);
          }
          return undefined;
        },
        { priority: 60 },
      );

      // Streamed chat replies reach reply_payload_sending; only the final payload is measured.
      api.on(
        "reply_payload_sending",
        (event, ctx) => {
          try {
            const cfg = resolveConfig(pluginConfig(api, event));
            const channel = String(event?.channel || (ctx && (ctx.channelId || ctx.messageProvider)) || "").toLowerCase();
            if (!listed(cfg.channels, channel)) return undefined;
            const payload = event?.payload || {};
            const raw = typeof payload.text === "string" ? payload.text : "";
            if (!raw) return undefined;
            const sk = String(event?.sessionKey || (ctx && ctx.sessionKey) || "");
            const d = cfg.normalizeDashes ? replaceDashes(raw) : { text: raw, n: 0 };
            if (event?.kind === "final") measure(cfg, agentOf(ctx, sk), sk, d.text);
            if (d.n) return { payload: { ...payload, text: d.text } };
          } catch (e) {
            api.logger?.warn?.(`length-gate: ${e?.message || e}`);
          }
          return undefined;
        },
        { priority: 60 },
      );

      api.on("before_prompt_build", (event, ctx) => {
        try {
          const cfg = resolveConfig(pluginConfig(api, event));
          const sk = String((ctx && ctx.sessionKey) || "");
          const agent = agentOf(ctx, sk);
          if (!agent || !listed(cfg.agents, agent)) return undefined;
          const parts = [];
          const p = state.pending[agent];
          if (p) {
            delete state.pending[agent];
            if (now() - p.ts <= cfg.reminderTtlHours * 3600000) parts.push(buildReminder(p, cfg));
          }
          const cron = cfg.skipCronSessions && sk.includes(":cron:");
          // an expectation lives for one turn: a turn without the request clears a stale one
          if (!cron) delete state.expect[agent];
          if (!cron && wantsShort(event?.prompt, cfg.shortPatterns)) {
            parts.push(shortHint(cfg));
            state.expect[agent] = { limit: cfg.shortLimit, ts: now() };
          }
          if (parts.length) return { prependContext: parts.join("\n") };
        } catch (e) {
          api.logger?.warn?.(`length-gate: ${e?.message || e}`);
        }
        return undefined;
      });

      if (deps.onState) deps.onState(state);
    },
  };
}

export default definePluginEntry(createPlugin());
