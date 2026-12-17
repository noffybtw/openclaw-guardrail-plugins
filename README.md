# openclaw-guardrail-plugins - three outbound guardrails for OpenClaw agents

[![ci](https://github.com/noffybtw/openclaw-guardrail-plugins/actions/workflows/ci.yml/badge.svg)](https://github.com/noffybtw/openclaw-guardrail-plugins/actions/workflows/ci.yml)

## What it does
An agent that answers people in a chat sometimes sends a reply that is far too long, a link that is dead or
goes somewhere else than its label says, or text that was never meant for the user: a `NO_REPLY` control
token next to real text, a raw sub-agent report, an internal path. These three
[OpenClaw](https://github.com/openclaw/openclaw) gateway plugins sit on the send path and catch that before the user sees it:

- **length-gate** counts over-long replies, never cuts them, and reminds the agent in its next turn.
- **link-gate** checks every link before the message goes out and appends a short note for dead links,
  links to private or local addresses (never fetched), Markdown labels that name another domain than the link,
  and action claims without proof. It marks and lets the message through.
- **leak-gate** cancels texts that must not reach the chat at all.

## Architecture
```mermaid
flowchart LR
  L[llm_output] --> G[gateway hooks]
  G -->|message_sending| LG[link-gate: extract, fetch, mark dead]
  G -->|message_sending / reply_payload_sending| NG[length-gate: classify, stats]
  G -->|before_prompt_build| RM[next-turn reminder]
  G --> LK[leak-gate: control tokens, internal paths]
  LG & NG & LK --> OUT[message to user]
```
Each plugin registers typed hooks with `api.on(...)`. leak-gate runs first on both send hooks (highest
priority) and cancels; length-gate measures the agent's own text next; link-gate runs last and appends its
notes. leak-gate also reads `llm_output`, because the gateway strips a leading or trailing `NO_REPLY` before
the send hooks run, so only the raw output shows that the rest was meant to stay silent. length-gate keeps
the reminder in memory and hands it to `before_prompt_build`. No plugin calls an LLM; every decision is plain
code (line counts, regular expressions, address rules, HTTP status). Hook fields used and their sources:
[docs/HOOKS.md](docs/HOOKS.md); modules and data flow: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Key decisions
| Decision | Options considered | Why this one | Trade-off |
|---|---|---|---|
| leak-gate is its own plugin with the highest priority | keep the leak checks inside length-gate | a cancel is terminal, so it has to run before anything counts or fetches the text; operators can run it alone | three plugins to install instead of two |
| link-gate resolves the name, checks every address, connects to the checked address, and checks every redirect hop itself | `fetch` with `redirect: "follow"` and a list of forbidden host names | a public name or a redirect can lead to a private address; pinning the connection to the checked address leaves no second DNS answer to swap in | uses `node:http`/`node:https` instead of `fetch`; no proxy support |
| link-gate marks and lets the message through | hold messages with dead links | a false "dead" verdict must not eat a correct reply | the user still sees the bad link, with a note |
| leak-gate cancels the whole text | strip the token and send the rest | the text next to a silent token is the agent's note to itself, not a reply | a mixed text that was a real reply is lost; `heldDir` keeps a copy for the operator |
| Owner id, markers, texts, paths and language are config with English defaults | hard-coded values | one install works for any gateway and any chat language | longer config reference |
| State (reminders, counters, raw-output records) lives in memory | a state file next to the plugin | no chat text is written to disk unless the operator sets `heldDir` or `statsFile` | a gateway restart drops pending reminders and records |
| Plain ESM JavaScript with JSDoc, no build | TypeScript with a build step | the gateway loads `index.js` directly; what is reviewed is what runs | no static type check |

## How quality is checked
- Tests: `npm test` (= bare `node --test`) runs every file under `test/` against the real functions and hooks;
  the hooks get a fake `api` (`test/fake-api.mjs`) that records `api.on` registrations and replays
  hand-written event shapes from `test/fixtures/`; 152 tests passed [R1] on a fresh clone.
- Bad samples, each a test on the real code:
  a reply that mixes a `NO_REPLY` line with real text is cancelled, not sent (`test/leak-gate.test.mjs`);
  a link to a loopback, private, link-local, CGNAT, multicast or metadata address, in any spelling (decimal,
  octal, hex, short form, IPv4-mapped IPv6, NAT64, `localhost` names), through a name that resolves there, or
  through a redirect hop, is never fetched (`test/link-ssrf.test.mjs`, table-driven, with a fake resolver and
  a fake request that record every call);
  a Markdown label that says one domain while the URL goes to another is flagged (`test/link-gate.test.mjs`);
  a reply of forty-one lines without the allow marker is counted as over the limit (`test/length-gate.test.mjs`).
- Each of these tests was shown red on a deliberately broken copy of the code (guard removed, redirect hop not
  re-checked, token mix let through, over-long reply not counted, mismatch not flagged) before release.
- No test waits on the wall clock: timeouts, caches and expiry use an injected clock or timer.
- Eval: no eval: the plugins have no model output of their own to grade.
- Cost and latency: no live run; nothing here calls an LLM or a paid API.
- CI: a GitHub Actions workflow in the official Node 22 image runs the tests and the README numbers check,
  offline, no secrets (not run yet, see the limits below).

## Failure modes and limits
- Unit-tested against hand-written event shapes taken from OpenClaw 2026.7.35 (its hook type definitions and
  docs), not re-run on a live gateway from this repo. A later OpenClaw release may rename or reshape a field.
- The default network transport (`packages/link-gate/transport.js`) is tested with a fake `http` module, plus
  one test that pins two requests to two loopback listeners it starts itself (Linux only, skipped elsewhere,
  because a second loopback address needs no setup only there); no test reaches the network. DNS goes through
  the operating system resolver (`dns.lookup`).
- link-gate does not limit ports and ignores proxy environment variables. A page that needs JavaScript to show
  "not found" is judged by its HTTP status only. Dead-page markers and claim rules are English regular
  expressions; other languages need config.
- The label/URL check has no public suffix list: it compares host names and their subdomains, so a label that
  is only a shared suffix (a bare second-level country domain) is not flagged.
- leak-gate's match of a gateway-stripped text needs `hooks.allowConversationAccess` for `llm_output`; without
  it a reply whose only token was leading or trailing goes out (the token itself is gone). A cancelled text is
  not retried by the gateway. Records live in memory and are lost on restart.
- Media goes with a cancelled message: when leak-gate cancels a `message_sending` text or a reply payload
  (not just an artifact caption), its media is not sent either; with `heldDir` the held copy lists the media URLs.
- A `message_sending` rewrite does not reach lower-priority handlers on 2026.7.35 (every handler gets the
  original text, the last returned `content` wins), so when link-gate appends its note it re-sends the
  original text, dropping length-gate's dash rewrite and any redaction by a plugin above it.
- length-gate counts non-empty lines outside fenced code; it cannot tell a list the user asked for from a
  rambling reply. `ctx.agentId` is not part of the typed message context in 2026.7.35, so the agent id comes
  from the `agent:<id>:` prefix of the session key; a session key without it leaves the agent unknown, and
  length-gate then does not count that reply.
- The CI image tag `node:22-bookworm` is not pinned by digest.
- CI (.github/workflows/ci.yml) has not run on a GitHub runner yet: python3 inside the node:22-bookworm image, the checkout step inside the container and the badge are unverified until the first run.
- Not exercised on a gateway from this repo: openclaw plugins install, the SDK import of a local plugin, the extra named export createPlugin, the priority order across the three plugins, and a reply made of two silent-token lines.
- With agents set, leak-gate and link-gate skip a send whose session key has no agent:<id>: prefix (the send context carries no agent id in 2026.7.35), so such a message goes out unchecked.

## Run it
Tests (Node 22, nothing to install):
```bash
git clone https://github.com/noffybtw/openclaw-guardrail-plugins.git
cd openclaw-guardrail-plugins
npm test
python3 scripts/check_results.py
```

Install into an OpenClaw gateway, one plugin per directory (the gateway provides the `openclaw` peer
dependency):
```bash
openclaw plugins install ./packages/leak-gate
openclaw plugins install ./packages/length-gate
openclaw plugins install ./packages/link-gate
```
Then configure them under `plugins.entries.<id>` in the gateway config and restart the gateway
(config changes need a restart). Example:
```json
{
  "plugins": {
    "entries": {
      "leak-gate": {
        "hooks": { "allowConversationAccess": true },
        "config": { "internalPathPrefixes": ["/srv/agents/"] }
      },
      "length-gate": { "config": { "agents": ["main"], "limit": 6 } },
      "link-gate": { "config": { "channels": ["telegram"], "summaryWhenOk": true } }
    }
  }
}
```

## Configuration
Every key is optional. An empty `channels` or `agents` list means all. Texts take `{placeholders}` as in the
defaults below.

### length-gate config

| Key | Type | What it does |
|---|---|---|
| `channels` | array of strings | Channel ids to act on (empty = all) |
| `agents` | array of strings | Agent ids to act on (empty = all) |
| `limit` | integer | Non-empty lines allowed in a normal reply |
| `questionLimit` | integer | Lines allowed in a batch of questions with options |
| `breakdownLimit` | integer | Lines allowed in a reply that starts with an allow marker |
| `shortLimit` | integer | Lines allowed when the user asked for a short answer |
| `allowMarkers` | array of strings | Reply openings that allow breakdownLimit |
| `shortPatterns` | array of strings | Regular expressions (case-insensitive) that mark a request for a short answer |
| `reminderTtlHours` | integer | A pending reminder older than this is dropped |
| `ownerId` | string | Owner's numeric chat id; a send to a target one or two digits off it is cancelled (empty = off) |
| `normalizeDashes` | boolean | Replace long and medium dashes with a plain hyphen in outbound text |
| `skipCronSessions` | boolean | Do not measure replies of cron sessions |
| `statsFile` | string | Path of a JSON file for the weekly counters (empty = memory only) |
| `texts` | object | Note and reminder texts; {placeholders} are filled in |

Defaults:

```json
{
  "channels": [],
  "agents": [],
  "limit": 5,
  "questionLimit": 14,
  "breakdownLimit": 40,
  "shortLimit": 3,
  "allowMarkers": [
    "Breakdown:",
    "In detail:"
  ],
  "shortPatterns": [
    "\\bbriefly\\b",
    "\\bin short\\b",
    "\\bshort answer\\b",
    "\\btl;?dr\\b",
    "\\bin (?:a few|two|2) words\\b",
    "\\bkeep it short\\b"
  ],
  "reminderTtlHours": 24,
  "ownerId": "",
  "normalizeDashes": false,
  "skipCronSessions": true,
  "statsFile": "",
  "texts": {
    "reminder": "[length-gate] Your previous reply had {lines} non-empty lines (allowed {allowed}; normal cap {limit}). This one: result first, up to {limit} lines; long material goes to a file with a short pointer in chat. A requested breakdown starts with \"{marker}\".",
    "shortHint": "[length-gate] The user asked for a short answer: {shortLimit} non-empty lines at most, a list goes on one line.",
    "ownerTypo": "target looks like a typo of the owner id"
  }
}
```

### link-gate config

| Key | Type | What it does |
|---|---|---|
| `channels` | array of strings | Channel ids to act on (empty = all) |
| `agents` | array of strings | Agent ids to act on (empty = all) |
| `timeoutMs` | integer | Time limit per link, all hops included |
| `totalBudgetMs` | integer | Upper bound for checking one message |
| `maxUrls` | integer | Links checked per message |
| `maxRedirects` | integer | Redirect hops followed per link (each hop is checked) |
| `maxBodyBytes` | integer | Bytes of a page read to look for dead-page markers |
| `cacheMinutes` | integer | How long a link result is reused |
| `summaryWhenOk` | boolean | Append a one-line summary when every link is alive |
| `skipHosts` | array of strings | Hosts (and their subdomains) that are never checked |
| `blockedHostSuffixes` | array of strings | More host name suffixes to refuse, on top of the built-in local names |
| `userAgent` | string | User-Agent header of the check request |
| `acceptLanguage` | string | Accept-Language header of the check request |
| `deadMarkers` | array of strings | Page texts (case-insensitive) that mark a dead page |
| `claimRules` | array of objects | Unproven-claim rules: pattern (case-insensitive) without need (case-sensitive) -> note with label |
| `texts` | object | Note and reminder texts; {placeholders} are filled in |

Defaults:

```json
{
  "channels": [],
  "agents": [],
  "timeoutMs": 6000,
  "totalBudgetMs": 12000,
  "maxUrls": 8,
  "maxRedirects": 5,
  "maxBodyBytes": 262144,
  "cacheMinutes": 10,
  "summaryWhenOk": false,
  "skipHosts": [],
  "blockedHostSuffixes": [],
  "userAgent": "Mozilla/5.0 (compatible; openclaw-link-gate/1.0)",
  "acceptLanguage": "en;q=0.9,*;q=0.5",
  "deadMarkers": [
    "page not found",
    "no longer available",
    "no longer accepting applications",
    "this job has expired",
    "job has been closed",
    "position has been filled"
  ],
  "claimRules": [
    {
      "pattern": "\\b(?:scheduled|created|added|set up)\\b[^.\\n]{0,40}\\b(?:cron|reminder|scheduled job)",
      "need": "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}|\\bjob id\\b|\\bid[:=]\\s*\\S+",
      "label": "a scheduled job is claimed without its job id"
    },
    {
      "pattern": "\\b(?:verified|checked|scanned|tested|linted)\\b[^.\\n]{0,40}\\b(?:linter|scanner|decoder|link checker|tests?)\\b",
      "need": "\\bOK\\b|\\bPASS(?:ED)?\\b|\\b\\d+ passed\\b",
      "label": "a check is claimed without the tool's OK line"
    }
  ],
  "texts": {
    "header": "Link check: some links did not check out",
    "okSummary": "Link check: {n} of {n} links open",
    "line": "- {link} - {reason}",
    "bare": " (given without https://)",
    "http": "HTTP {status}",
    "marker": "the page says \"{marker}\"",
    "listing": "redirects to a general page: {to}",
    "refused": "not checked: {why}",
    "redirectRefused": "not checked: redirects to a {why}",
    "tooManyRedirects": "more than {max} redirects",
    "timeout": "did not answer in time",
    "error": "did not open ({code})",
    "mismatch": "- the label says {labelHost}, but the link goes to {urlHost}: {link}",
    "claim": "Not proven: {label}"
  }
}
```

### leak-gate config

| Key | Type | What it does |
|---|---|---|
| `channels` | array of strings | Channel ids to act on (empty = all) |
| `agents` | array of strings | Agent ids to act on (empty = all) |
| `silentTokens` | array of strings | Control tokens that mean 'send nothing' |
| `artifactPatterns` | array of strings | Regular expressions (case-insensitive) for whole-message runtime notices |
| `reportPathPattern` | string | Regular expression for a first line that is a report path (empty = off) |
| `announceHeaders` | array of strings | First-line prefixes of internal task announcements |
| `internalPathPrefixes` | array of strings | Path prefixes that must never appear in a chat message |
| `silentTtlMinutes` | integer | How long a raw llm_output text is kept for matching |
| `heldDir` | string | Absolute directory where cancelled texts and their media URLs are written (empty = not written; a relative path or one under /proc, /sys or /dev turns held copies off with one warning) |

Defaults:

```json
{
  "channels": [],
  "agents": [],
  "silentTokens": [
    "NO_REPLY",
    "ANNOUNCE_SKIP"
  ],
  "artifactPatterns": [
    "^\\s*(?:no response requested|no response needed|no reply needed|nothing to respond to)\\.?\\s*$",
    "^\\s*(?:\\u21aa\\ufe0f?\\s*)?model fallback(?: cleared)?:[^\\n]*\\s*$"
  ],
  "reportPathPattern": "^/(?:[^/\\s]+/)+[^/\\s]+\\.md$",
  "announceHeaders": [
    "[Internal task completion event]",
    "A background task completed. Use this result to reply"
  ],
  "internalPathPrefixes": [],
  "silentTtlMinutes": 10,
  "heldDir": ""
}
```

## Stack
- Node.js built-ins only at runtime (`node:http`, `node:https`, `node:dns`, `node:fs`) - no runtime dependencies
- `openclaw` as a peer dependency - the gateway provides `definePluginEntry` and calls the hooks
- Node 22 built-in `node --test` and `node:module` resolve hooks - tests only
- Python 3 standard library - `scripts/check_results.py` (README numbers)

## How this was built
Designed and reviewed by Yaroslav Kostyk; code written with Claude Code agents under review (see commit trailers).

## License
MIT
