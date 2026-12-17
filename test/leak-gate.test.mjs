// leak-gate: control tokens, harness notices, raw reports and internal paths never reach the chat.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, isArtifact, reportLeak, resolveConfig, silentMatch, silentMix, withoutSilentLines } from "../packages/leak-gate/gate.js";
import { fixture, registerPackage, sessionKey, withField } from "./fake-api.mjs";

const cfg = resolveConfig({});

const MIX = [
  ["status, then NO_REPLY", "Status: waiting for three jobs.\nNO_REPLY", "NO_REPLY"],
  ["NO_REPLY first", "NO_REPLY\n\nWhat was done in this turn", "NO_REPLY"],
  ["NO_REPLY in the middle, indented", "line\n  NO_REPLY  \nmore", "NO_REPLY"],
  ["bold token", "result\n**NO_REPLY**", "NO_REPLY"],
  ["ANNOUNCE_SKIP", "result\nANNOUNCE_SKIP", "ANNOUNCE_SKIP"],
  ["CRLF line ends", "result\r\nNO_REPLY\r\n", "NO_REPLY"],
  ["lower case", "result\nno_reply", "NO_REPLY"],
  ["after a closed code block", "Example:\n~~~\ncode\n~~~\nNO_REPLY", "NO_REPLY"],
  ["token only", "NO_REPLY", null],
  ["token named in a sentence", "result: I do not use NO_REPLY here", null],
  ["token in backticks", "`NO_REPLY`\nin backticks", null],
  ["token inside a ``` block", "Example:\n```\nNO_REPLY\n```\nthat is how a silent turn ends", null],
  ["token inside a ~~~ block with ``` in it", "Example:\n~~~\n```\nNO_REPLY\n~~~\ninside", null],
  ["token glued to text", "NO_REPLYtext\nmore", null],
];
for (const [name, text, expected] of MIX) {
  test(`silentMix: ${name}`, () => assert.equal(silentMix(text), expected));
}

test("bad sample: a reply that mixes a NO_REPLY line with real text is cancelled, not sent as is", async () => {
  const p = await registerPackage("leak-gate");
  const text = "Status: the build is waiting for review.\nNO_REPLY";
  const fx = withField(fixture("message_sending"), "content", text);
  assert.deepEqual(await p.fire("message_sending", fx.event, fx.ctx), { cancel: true, cancelReason: "token NO_REPLY next to other text" });
  const px = fixture("reply_payload_sending");
  const r = await p.fire("reply_payload_sending", { ...px.event, payload: { text } }, px.ctx);
  assert.equal(r.cancel, true);
});

test("the mix is cancelled for every agent by default, not only for a listed one", async () => {
  const p = await registerPackage("leak-gate");
  const fx = withField(fixture("message_sending"), "content", "Done for now.\nNO_REPLY");
  for (const agent of ["main", "helper", "night-cron"]) {
    const r = await p.fire("message_sending", fx.event, { ...fx.ctx, sessionKey: sessionKey(agent) });
    assert.equal(r && r.cancel, true, agent);
  }
});

test("llm_output records the raw text; the gateway-stripped rest is cancelled in its session only", async () => {
  let t = 0;
  const p = await registerPackage("leak-gate", {}, { now: () => t });
  const lx = fixture("llm_output");
  const raw = "Step 3 of 6 closed, waiting for review.\n\nNO_REPLY";
  const rest = "Step 3 of 6 closed, waiting for review.";
  await p.fire("llm_output", { ...lx.event, assistantTexts: [raw] }, lx.ctx);
  const px = fixture("reply_payload_sending");
  const r = await p.fire("reply_payload_sending", { ...px.event, payload: { text: rest } }, px.ctx);
  assert.equal(r.cancel, true);
  assert.match(r.reason, /stripped/);
  const other = { ...px.event, sessionKey: sessionKey("main", "cron:digest"), payload: { text: rest } };
  assert.equal(await p.fire("reply_payload_sending", other, { ...px.ctx, sessionKey: sessionKey("main", "cron:digest") }), undefined);
});

test("a clean next final of the same session drops the record, so the same words pass", async () => {
  const p = await registerPackage("leak-gate", {}, { now: () => 0 });
  const lx = fixture("llm_output");
  const words = "Noted, waiting for the builder.";
  await p.fire("llm_output", { ...lx.event, assistantTexts: [`${words}\nNO_REPLY`] }, lx.ctx);
  const fx = withField(fixture("message_sending"), "content", words);
  assert.equal((await p.fire("message_sending", fx.event, fx.ctx)).cancel, true);
  await p.fire("llm_output", { ...lx.event, assistantTexts: [words] }, lx.ctx);
  assert.equal(await p.fire("message_sending", fx.event, fx.ctx), undefined);
});

test("a record older than silentTtlMinutes no longer holds (injected clock)", async () => {
  let t = 0;
  const p = await registerPackage("leak-gate", {}, { now: () => t });
  const lx = fixture("llm_output");
  await p.fire("llm_output", { ...lx.event, assistantTexts: ["Old status line from a while ago.\nNO_REPLY"] }, lx.ctx);
  const fx = withField(fixture("message_sending"), "content", "Old status line from a while ago.");
  t = 9 * 60000;
  assert.equal((await p.fire("message_sending", fx.event, fx.ctx)).cancel, true);
  t = 11 * 60000;
  assert.equal(await p.fire("message_sending", fx.event, fx.ctx), undefined);
});

test("silentMatch: same text after stripping, whitespace differences, chunks of 40+ characters", () => {
  const raw = "Status: waiting for three jobs, one summary at the end.\n\nNO_REPLY";
  assert.equal(silentMatch("Status: waiting for three jobs, one summary at the end.", raw), true);
  assert.equal(silentMatch("Status:  waiting for three jobs, one summary at the end. ", raw), true);
  assert.equal(silentMatch("Something else entirely.", raw), false);
  const c40 = "x".repeat(40);
  assert.equal(silentMatch(c40, `${c40} tail\nNO_REPLY`), true);
  assert.equal(silentMatch(c40.slice(1), `${c40} tail\nNO_REPLY`), false);
  assert.equal(withoutSilentLines("a\nNO_REPLY\nb\n```\nNO_REPLY\n```"), "a\nb\n```\nNO_REPLY\n```");
});

test("artifacts: token-only texts and runtime notices; a sentence that mentions them is not one", () => {
  for (const t of ["NO_REPLY", "NO_REPLY\nNO_REPLY", "**ANNOUNCE_SKIP**", "No response requested.", "↪️ Model Fallback: provider-b/model-x (selected provider-a/model-y)", "Model fallback cleared: provider-a/model-y"]) {
    assert.equal(isArtifact(t, cfg), true, t);
  }
  for (const t of ["Done, reply below. No response requested.", "ok", "The site is up. Model Fallback: there was a spare"]) {
    assert.equal(isArtifact(t, cfg), false, t);
  }
});

test("artifact caption on a media payload: the media goes, the caption does not", async () => {
  const p = await registerPackage("leak-gate");
  const px = fixture("reply_payload_sending");
  const r = await p.fire("reply_payload_sending", { ...px.event, payload: { text: "NO_REPLY", mediaUrl: "media/chart.png" } }, px.ctx);
  assert.deepEqual(r, { payload: { text: "", mediaUrl: "media/chart.png" } });
});

const REPORTS = [
  ["report path on the first line", "/srv/agents/reviewer/tmp/run-7/REPORT.md\n3 findings", "path"],
  ["report path in backticks", "`/srv/agents/reviewer/tmp/run-7/REVIEW.md`\nsummary", "path"],
  ["announce header", "[Internal task completion event]\nsource: subagent", "announce"],
  ["second announce header", "A background task completed. Use this result to reply to the user.\n\nsource: subagent", "announce"],
  ["path inside a sentence", "The report is in /srv/agents/reviewer/tmp/run-7/REPORT.md", null],
  ["path on line two", "Done.\n/srv/agents/reviewer/tmp/run-7/REPORT.md", null],
  ["not a Markdown file", "/srv/agents/reviewer/tmp/run-7/out.txt\noutput", null],
];
for (const [name, text, expected] of REPORTS) {
  test(`reportLeak: ${name}`, () => assert.equal(reportLeak(text, cfg), expected));
}

test("internal path prefixes from config cancel a text anywhere; none by default", () => {
  const text = "Saved it under /srv/agents/private/notes.txt for later.";
  assert.equal(decide(text, cfg), null);
  assert.deepEqual(decide(text, resolveConfig({ internalPathPrefixes: ["/srv/agents/"] })), { kind: "internal-path", why: "internal path in the text" });
});

test("cancelled texts go to heldDir when it is set, and the log never holds the text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "leak-held-"));
  const p = await registerPackage("leak-gate", { heldDir: join(dir, "held") }, { now: () => Date.UTC(2026, 11, 17, 8, 0, 0) });
  const text = "Private status line.\nNO_REPLY";
  const fx = withField(fixture("message_sending"), "content", text);
  await p.fire("message_sending", fx.event, fx.ctx);
  const files = readdirSync(join(dir, "held"));
  assert.deepEqual(files, ["main-2026-12-17T08-00-00-000Z-1.txt"]);
  assert.equal(readFileSync(join(dir, "held", files[0]), "utf8"), text);
  assert.ok(p.logs.every((l) => !l.msg.includes("Private status")));
  assert.match(p.logs[0].msg, /silent-mix cancelled \(send\) agent=main held=yes/);
});

test("without heldDir nothing is written: no held copy, no write warning", async () => {
  const p = await registerPackage("leak-gate");
  const fx = withField(fixture("message_sending"), "content", "Private status line.\nNO_REPLY");
  assert.equal((await p.fire("message_sending", fx.event, fx.ctx)).cancel, true);
  assert.deepEqual(p.logs, [{ level: "info", msg: "leak-gate: silent-mix cancelled (send) agent=main" }]);
});

test("plain replies pass both send hooks untouched", async () => {
  const p = await registerPackage("leak-gate");
  const fx = fixture("message_sending");
  assert.equal(await p.fire("message_sending", fx.event, fx.ctx), undefined);
  const px = fixture("reply_payload_sending");
  assert.equal(await p.fire("reply_payload_sending", px.event, px.ctx), undefined);
});

test("agents filter: a listed agent list leaves the others alone", async () => {
  const p = await registerPackage("leak-gate", { agents: ["main"] });
  const fx = withField(fixture("message_sending"), "content", "Status.\nNO_REPLY");
  assert.equal((await p.fire("message_sending", fx.event, fx.ctx)).cancel, true);
  assert.equal(await p.fire("message_sending", fx.event, { ...fx.ctx, sessionKey: sessionKey("helper") }), undefined);
});

test("registrations: llm_output plus both send hooks at the highest priority of the three plugins", async () => {
  const p = await registerPackage("leak-gate");
  assert.deepEqual(p.registrations.map((r) => [r.name, r.opts.priority]), [["llm_output", undefined], ["message_sending", 100], ["reply_payload_sending", 100]]);
});
