# Hooks used, fields read, sources

Tested against OpenClaw 2026.7.35 (the version installed where these plugins were written). The tests do not
load OpenClaw: they replay hand-written event shapes (`test/fixtures/*.json`, each with a `.meta.json`) through
a fake `api` (`test/fake-api.mjs`). What OpenClaw itself does was read from its docs and its shipped type
definitions and code, listed per row below. Nothing here was re-run on a live gateway from this repo.

## Registration

| Item | What the plugins rely on | Source in OpenClaw 2026.7.35 |
|---|---|---|
| Entry point | `export default definePluginEntry({ id, name, description, register })` from `openclaw/plugin-sdk/plugin-entry`; `register(api)` calls `api.on(name, handler, opts)` | `docs/plugins/hooks.md` (Quick start); `dist/plugin-entry-*.js` (`definePluginEntry` returns `{ id, name, description, configSchema, register }`) |
| Order | handlers run in descending `priority`, same priority in registration order. leak-gate 100, length-gate 60, link-gate 50 | `docs/plugins/hooks.md` (Quick start); `dist/hook-runner-global-BXpscg9N.js:514-530` (`runModifyingHook`, sequential) |
| Rewrites | `message_sending`: every handler gets the same original event and the last defined `content` wins, so a rewrite does NOT reach lower-priority handlers. The docs say the opposite ("Rewritten `content` continues to lower-priority hooks", `docs/plugins/hooks.md:536-537`); the 2026.7.35 runtime does not (`dist/hook-runner-global-BXpscg9N.js:522` passes `event` to each handler, `:816-825` merges `content` as `next ?? prev`). The plugins and `test/fake-api.mjs` follow the runtime. `reply_payload_sending`: each handler gets the latest payload (docs and `dist/hook-runner-global-BXpscg9N.js:776-800` agree) | as listed in the cell |
| Hook timeout | `opts.timeoutMs`: the runner aborts that handler after the budget. link-gate sets its `totalBudgetMs` plus one second | `docs/plugins/hooks.md` (`api.on` options table) |
| Config | `api.pluginConfig` = `plugins.entries.<id>.config`; a handler reads `event.context.pluginConfig` when present and prefers it, else `api.pluginConfig` (for `api.on` hooks 2026.7.35 pushes the handler as is, `dist/registry-Dn5Krghd.js:4253-4257`, so the fallback is what runs) | `docs/plugins/sdk-overview.md` (api fields); `docs/plugins/hooks.md` ("Each hook receives `event.context.pluginConfig`"); `docs/gateway/configuration-reference.md` (`plugins.entries.<id>.config`) |
| Manifest | `openclaw.plugin.json` with `id`, `configSchema` (required), `activation.onStartup: true` | `docs/plugins/manifest.md` (top-level field reference, activation reference) |
| Package | `package.json` `openclaw.extensions: ["./index.js"]`, `openclaw` as a peer dependency | `docs/plugins/building-plugins.md` (package.json example) |
| Install | `openclaw plugins install ./packages/<id>`; a config change needs a gateway restart | `docs/plugins/manage-plugins.md`; `docs/gateway/configuration-reference.md` |
| Raw conversation access | `llm_output` reaches a non-bundled plugin only with `plugins.entries.<id>.hooks.allowConversationAccess: true` | `docs/plugins/hooks.md` (raw conversation hooks); `docs/gateway/configuration-reference.md` |

## Hooks

| Hook | Plugin | Event fields read | Context fields read | Result returned | Source |
|---|---|---|---|---|---|
| `message_sending` | all three | `to`, `content`, `context.pluginConfig` | `channelId` or `messageProvider`, `sessionKey`, `agentId` when present | `{ content }` to rewrite; `{ cancel: true, cancelReason }` to stop (terminal) | `docs/plugins/hooks.md` (Message hooks, Decision rules); `dist/hook-types-*.d.ts` (`PluginHookMessageSendingEvent`, `PluginHookMessageSendingResult`, `PluginHookMessageContext`) |
| `reply_payload_sending` | leak-gate, length-gate | `payload.text`, `payload.mediaUrl` / `mediaUrls` / `media`, `kind` (`"tool"`, `"block"`, `"final"`), `channel`, `sessionKey` | as above | `{ payload }` to rewrite; `{ cancel: true, reason }` | `docs/plugins/hooks.md`; `dist/hook-types-*.d.ts` (`PluginHookReplyPayloadSendingEvent`, `PluginHookReplyPayloadSendingResult`, `ReplyDispatchKind`) |
| `llm_output` | leak-gate | `assistantTexts` (string array) | `agentId`, `sessionKey` | nothing (observation only) | `docs/plugins/hooks.md` (catalog); `dist/hook-types-*.d.ts` (`PluginHookLlmOutputEvent`, `PluginHookAgentContext`) |
| `before_prompt_build` | length-gate | `prompt` | `agentId`, `sessionKey` | `{ prependContext }` | `docs/plugins/hooks.md` (Prompt and model hooks); `dist/hook-types-*.d.ts` (`PluginHookBeforePromptBuildEvent`, `PluginHookBeforePromptBuildResult`) |

## Facts the logic depends on

- **The agent id on the send hooks.** `PluginHookMessageContext` in 2026.7.35 has no `agentId` field; it has
  `sessionKey`, the same key the agent runtime and `llm_output` see. The plugins take `ctx.agentId` when a
  gateway passes it and otherwise the `<id>` of a session key that starts with `agent:<id>:`.
- **Silent tokens.** `NO_REPLY` is OpenClaw's silent reply token (`SILENT_REPLY_TOKEN` in the reply runtime;
  `docs/reference/session-management-compaction.md`, "Silent housekeeping"). `normalizeReplyPayload`
  (`dist/normalize-reply-*.js`) strips a leading token and a trailing one (`stripLeadingSilentToken`,
  `stripSilentToken`) and sends the rest, so the send hooks see only the rest. A token on a line in the middle,
  and `ANNOUNCE_SKIP` (used by the sub-agent announce flow), are not stripped and reach the send hooks.
  That is why leak-gate keeps the raw `llm_output` text for a short time.
- **Announce headers.** `[Internal task completion event]` and "A background task completed. Use this result
  to reply" are the headers of OpenClaw's task completion events (strings in the shipped code); a text that
  starts with one of them is internal.
- **`runId` on the send path.** Not populated for `message_sending` in 2026.7.35 (`PluginHookMessageContext`
  comment); `PluginHookReplyPayloadSendingEvent` has an optional `runId`. leak-gate keeps the `runId` of each
  `llm_output` record and, when a payload carries a `runId`, skips records of another run; otherwise it
  correlates by `sessionKey`.
- **Both send hooks for one reply.** A final reply can pass `reply_payload_sending` and `message_sending`;
  length-gate counts the same text of the same session once within a short window.
