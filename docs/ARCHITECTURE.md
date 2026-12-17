# Architecture

Three independent plugins. Each package can be installed alone and imports nothing from the others; the few
lines they share (reading config, finding the agent id) are repeated on purpose.

```
packages/
  leak-gate/    index.js (hooks, held copies)      gate.js (decide: artifact, silent mix, stripped rest, report, path)
  length-gate/  index.js (hooks, state, counters)  gate.js (countLines, classify, reminder, short hint, owner typo)
  link-gate/    index.js (hook)                    gate.js (extract, label check, claims, guarded check per hop)
                address.js (IPv4/IPv6 parsing and range rules)  transport.js (DNS lookup, pinned HTTP GET, body cap)
test/
  fake-api.mjs  SDK stub (module resolve hook), recording api, send pipeline with the 2026.7.35 runner's merge rules
  fixtures/     hand-written event shapes + .meta.json
  *.test.mjs    one file per plugin, plugins.test.mjs for all three together and the manifests
```

`gate.js` of every package has no OpenClaw import and no I/O, so the logic is tested directly. `index.js`
exports `createPlugin(deps)` (clock, network functions, test views) and, as default, the entry the gateway
loads, built with the real dependencies.

## One outbound message

1. `llm_output` (leak-gate): the raw final texts of the turn. Texts that mix a silent token with other text are
   kept per agent and session for `silentTtlMinutes`; a clean final of the same session drops them.
2. `message_sending` / `reply_payload_sending`, highest priority first. On `message_sending` every plugin gets
   the original text and the last returned `content` is sent (OpenClaw 2026.7.35, see docs/HOOKS.md), so a
   link-gate note carries the original text, not length-gate's dash rewrite:
   - **leak-gate** (100): cancels harness artifacts, a silent token next to other text, the rest of a recorded
     text whose token the gateway stripped (same session), a raw sub-agent report, a configured internal path.
     With `heldDir` the text and its media URLs are written there (a one-line artifact is dropped without a
     copy); logs never hold message text.
   - **length-gate** (60): optional owner-id typo cancel; optional dash replacement; counts the final reply
     (cron sessions skipped). An over-long reply leaves a pending reminder.
   - **link-gate** (50, `message_sending` only): extracts links, checks each one (below), flags label/URL
     domain mismatches and unproven claims, appends one note block. Never cancels.
3. `before_prompt_build` (length-gate): the next turn of the agent gets the pending reminder and, when the
   prompt asks for a short answer, a hint; the next reply is then measured against `shortLimit`.

## Link check, per link

```
URL -> protocol http/https? -> no user:password? -> host literal?
        literal: address rules (address.js)            name: local name rules, then resolve
                                                          every resolved address must pass the rules
     -> request to the checked address (pinned lookup), body read up to maxBodyBytes, redirects not followed
     -> 3xx with Location: the next URL goes through the same steps (at most maxRedirects hops)
     -> status, dead-page markers, jump from a deep page to a listing page
```

The whole walk runs under one timer per link (`timeoutMs`, at most `totalBudgetMs`); on timeout the request
is aborted. Results are cached per plugin instance for `cacheMinutes`.

Address rules refuse: this-network, private, CGNAT, loopback, link-local (cloud metadata included), IETF
protocol, documentation, benchmarking, multicast, reserved and broadcast IPv4 ranges; for IPv6 everything
outside global unicast, plus unique local, link-local, site-local, multicast, documentation, Teredo and the
IPv4-to-IPv6 transition prefix. IPv4-mapped and NAT64 addresses are judged by the IPv4 address inside. The
WHATWG URL parser turns decimal, octal, hex and short IPv4 forms into a dotted quad before the rules run; a
numeric host that is still not a dotted quad is refused. Names refused without a lookup: `localhost` and
its variants, `*.localhost`, `*.local`, `*.localdomain`, `*.internal`, `*.home.arpa`, single-label names,
and any suffix in `blockedHostSuffixes`.
