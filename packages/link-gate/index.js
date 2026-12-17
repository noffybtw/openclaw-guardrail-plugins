// link-gate: message_sending hook. Checks the links of an outbound agent message and appends notes
// for dead links, refused (private or local) links, label/URL domain mismatches and unproven claims.
// Marks and lets the message through; it never blocks a message.
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { createLinkChecker, gateMessage, resolveConfig } from "./gate.js";
import { defaultResolve, makeRequest } from "./transport.js";

/** Config for this handler: the per-hook copy the gateway injects, else api.pluginConfig. */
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
/** ctx.agentId, else the `agent:<id>:` prefix of the session key. */
function agentOf(ctx) {
  if (ctx && ctx.agentId) return String(ctx.agentId);
  const sk = String((ctx && ctx.sessionKey) || "");
  return sk.startsWith("agent:") ? sk.split(":")[1] || "" : "";
}
const channelOf = (ctx) => String((ctx && (ctx.channelId || ctx.messageProvider)) || "").toLowerCase();
/** An empty list means every value. */
const listed = (list, value) => !list.length || (value !== "" && list.includes(value));

/**
 * @param {{ resolve?: Function, request?: Function, now?: () => number, timers?: object }} [deps]
 *   network functions and clock; tests pass fakes, the gateway gets the real ones
 */
export function createPlugin(deps = {}) {
  return {
    id: "link-gate",
    name: "Link Gate",
    description: "Checks links in outbound agent messages before they are sent and marks dead, refused or mislabeled links.",
    register(api) {
      const checker = createLinkChecker({
        resolve: deps.resolve || defaultResolve,
        request: deps.request || makeRequest(),
        now: deps.now,
        timers: deps.timers,
      });
      const budget = resolveConfig(pluginConfig(api, null)).totalBudgetMs;
      const warned = new Set();
      const warnOnce = (problems) => {
        for (const w of problems) {
          if (warned.has(w)) continue;
          warned.add(w);
          api.logger?.warn?.(`link-gate: config ${w}`);
        }
      };
      api.on(
        "message_sending",
        async (event, ctx) => {
          try {
            const cfg = resolveConfig(pluginConfig(api, event));
            warnOnce(cfg.problems);
            const agent = agentOf(ctx);
            if (!listed(cfg.channels, channelOf(ctx)) || !listed(cfg.agents, agent)) return;
            const text = typeof event?.content === "string" ? event.content : "";
            if (text.length < 8) return;
            const res = await gateMessage(text, cfg, checker);
            if (res.links.length || res.claims.length) {
              const bad = res.links.filter((u) => !u.ok).length;
              const refused = res.links.filter((u) => u.kind === "refused" || u.kind === "redirect-refused").length;
              api.logger?.info?.(`link-gate: agent=${agent || "?"} urls=${res.links.length} bad=${bad} refused=${refused} mismatches=${res.mismatches.length} claims=${res.claims.length}`);
            }
            if (res.changed) return { content: res.content };
          } catch (e) {
            api.logger?.warn?.(`link-gate: check failed, message sent without notes: ${e?.message || e}`);
          }
          return undefined;
        },
        { priority: 50, timeoutMs: budget + 1000 },
      );
    },
  };
}

export default definePluginEntry(createPlugin());
