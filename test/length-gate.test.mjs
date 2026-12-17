// length-gate: line counting, reply classes, the next-turn reminder, the short-answer hint,
// the owner id typo guard and the weekly counters.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyExpect, classify, countLines, isoWeek, ownerIdTypo, replaceDashes, resolveConfig, wantsShort } from "../packages/length-gate/gate.js";
import { fixture, registerPackage, sessionKey, withField } from "./fake-api.mjs";

const cfg = resolveConfig({});
const lines = (n, first = "line") => Array.from({ length: n }, (_, i) => (i === 0 ? first : `line ${i + 1}`)).join("\n");

test("bad sample: a 41-line reply without the allow marker is counted as over the limit", () => {
  const v = classify(lines(41, "Here is everything I found"), cfg);
  assert.deepEqual(v, { lines: 41, allowed: 5, over: true, kind: "normal" });
});

test("the allow marker raises the cap to breakdownLimit, and 41 lines are over it too", () => {
  assert.deepEqual(classify(lines(40, "Breakdown: the causes"), cfg), { lines: 40, allowed: 40, over: false, kind: "breakdown" });
  assert.equal(classify(lines(41, "Breakdown: the causes"), cfg).over, true);
  assert.equal(classify(lines(41, "In detail: why"), cfg).allowed, 40);
  assert.equal(classify(lines(10, "Breakdown: x"), resolveConfig({ allowMarkers: ["Deep dive:"] })).over, true);
});

test("the allow marker counts only at the start of the reply", () => {
  const text = ["Here is the list", "Breakdown: below", "In detail: more", lines(38)].join("\n");
  assert.deepEqual(classify(text, cfg), { lines: 41, allowed: 5, over: true, kind: "normal" });
});

const CASES = [
  ["one word", "ok", false],
  ["blank lines do not count", "Done.\n\nfile tmp/a.txt, 13 bytes\n\nchecked with ls -la", false],
  ["six lines", lines(6), true],
  ["five lines", lines(5), false],
  ["code block lines do not count", "```\n1\n2\n3\n4\n5\n6\n7\n```\noutput above", false],
  ["question batch up to 14 lines", "Before I build it:\n1) which shops? a) one b) two\n2) how often? a) hourly b) daily\n3) threshold? a) 5 b) 10\nMy pick: a/b/a.\n6\n7\n8", false],
  ["command output is never over", `{\n${lines(20)}\n}`, false],
];
for (const [name, text, over] of CASES) {
  test(`classify: ${name}`, () => assert.equal(classify(text, cfg).over, over));
}

test("countLines ignores empty lines and fenced code", () => {
  assert.equal(countLines("a\n\n  \nb\n```\nc\nd\n```\ne"), 3);
});

test("short-answer requests: English defaults, configurable patterns", () => {
  for (const p of ["what can you do, briefly?", "how much do I spend? in short", "tl;dr of the video", "TLDR please", "in two words: status?", "keep it short"]) assert.equal(wantsShort(p), true, p);
  for (const p of ["tell me about the short film", "briefing notes for Monday", "hello"]) assert.equal(wantsShort(p), false, p);
  assert.equal(wantsShort("kurz bitte", ["\\bkurz\\b"]), true);
  assert.equal(wantsShort("x", ["("]), false);
});

test("applyExpect: a short request caps the reply at shortLimit for an hour, not for breakdowns", () => {
  const now = 10 * 3600000;
  assert.equal(applyExpect(classify("a\nb\nc\nd", cfg), { limit: 3, ts: now }, now).over, true);
  assert.equal(applyExpect(classify("a\nb\nc", cfg), { limit: 3, ts: now }, now).over, false);
  assert.equal(applyExpect(classify("a\nb\nc\nd", cfg), { limit: 3, ts: now - 7200000 }, now).over, false);
  assert.equal(applyExpect(classify("Breakdown: x\nb\nc\nd", cfg), { limit: 3, ts: now }, now).over, false);
});

test("owner id typo guard: one or two digits off is a typo; off by default", () => {
  const owner = "4815162";
  assert.equal(ownerIdTypo("4815163", owner), true);
  assert.equal(ownerIdTypo("telegram:4815126", owner), true);
  assert.equal(ownerIdTypo(owner, owner), false);
  assert.equal(ownerIdTypo("7300219", owner), false);
  assert.equal(ownerIdTypo("@someone", owner), false);
  assert.equal(ownerIdTypo("4815163", ""), false);
});

test("owner id typo guard: two digits off is still a typo, three digits off is another id", async () => {
  const owner = "4815162";
  assert.equal(ownerIdTypo("4815199", owner), true);
  assert.equal(ownerIdTypo("4815999", owner), false);
  assert.equal(ownerIdTypo("telegram:4819992", owner), false);
  const p = await registerPackage("length-gate", { ownerId: owner });
  const fx = fixture("message_sending");
  assert.equal((await p.fire("message_sending", { ...fx.event, to: "telegram:4815199" }, fx.ctx)).cancel, true);
  assert.equal(await p.fire("message_sending", { ...fx.event, to: "telegram:4815999" }, fx.ctx), undefined);
});

test("dash replacement and ISO week labels", () => {
  assert.deepEqual(replaceDashes("a — b – c"), { text: "a - b - c", n: 2 });
  assert.equal(isoWeek(Date.UTC(2026, 11, 17)), "2026-W51");
  assert.equal(isoWeek(Date.UTC(2027, 0, 1)), "2026-W53");
});

test("hook: an over-long reply leaves a one-shot reminder for the next turn of that agent", async () => {
  let t = Date.UTC(2026, 11, 17, 9);
  let state;
  const p = await registerPackage("length-gate", {}, { now: () => t, onState: (s) => (state = s) });
  const fx = withField(fixture("message_sending"), "content", lines(41, "Here is everything"));
  assert.equal(await p.fire("message_sending", fx.event, fx.ctx), undefined);
  assert.deepEqual(state.weeks["2026-W51"].main, { replies: 1, over: 1, maxLines: 41 });
  const bx = fixture("before_prompt_build");
  const r = await p.fire("before_prompt_build", bx.event, bx.ctx);
  assert.match(r.prependContext, /^\[length-gate\] Your previous reply had 41 non-empty lines \(allowed 5; normal cap 5\)/);
  assert.match(r.prependContext, /starts with "Breakdown:"/);
  assert.equal(await p.fire("before_prompt_build", bx.event, bx.ctx), undefined);
});

test("hook: a reminder older than reminderTtlHours is dropped (injected clock)", async () => {
  let t = 0;
  const p = await registerPackage("length-gate", { reminderTtlHours: 2 }, { now: () => t });
  const fx = withField(fixture("message_sending"), "content", lines(9));
  await p.fire("message_sending", fx.event, fx.ctx);
  t = 3 * 3600000;
  const bx = fixture("before_prompt_build");
  assert.equal(await p.fire("before_prompt_build", bx.event, bx.ctx), undefined);
});

test("hook: a short request adds the hint and the next reply is measured against shortLimit", async () => {
  let state;
  const p = await registerPackage("length-gate", {}, { now: () => 1000, onState: (s) => (state = s) });
  const bx = fixture("before_prompt_build");
  const r = await p.fire("before_prompt_build", { ...bx.event, prompt: "status, briefly?" }, bx.ctx);
  assert.match(r.prependContext, /short answer: 3 non-empty lines at most/);
  const px = fixture("reply_payload_sending");
  await p.fire("reply_payload_sending", { ...px.event, payload: { text: "a\nb\nc\nd" } }, px.ctx);
  assert.equal(state.pending.main.allowed, 3);
  assert.equal(state.pending.main.kind, "short");
});

test("hook: the same final reply through both send hooks is counted once", async () => {
  let state;
  const p = await registerPackage("length-gate", {}, { now: () => 5000, onState: (s) => (state = s) });
  const text = lines(7);
  const fx = withField(fixture("message_sending"), "content", text);
  const px = fixture("reply_payload_sending");
  await p.fire("reply_payload_sending", { ...px.event, payload: { text } }, px.ctx);
  await p.fire("message_sending", fx.event, fx.ctx);
  const [week] = Object.values(state.weeks);
  assert.equal(week.main.replies, 1);
});

test("hook: only final payloads count; cron sessions and other agents are skipped", async () => {
  let state;
  const p = await registerPackage("length-gate", { agents: ["main"] }, { now: () => 0, onState: (s) => (state = s) });
  const px = fixture("reply_payload_sending");
  await p.fire("reply_payload_sending", { ...px.event, kind: "block", payload: { text: lines(9) } }, px.ctx);
  await p.fire("reply_payload_sending", { ...px.event, sessionKey: sessionKey("main", "cron:nightly"), payload: { text: lines(9) } }, { ...px.ctx, sessionKey: sessionKey("main", "cron:nightly") });
  await p.fire("reply_payload_sending", { ...px.event, sessionKey: sessionKey("helper"), payload: { text: lines(9) } }, { ...px.ctx, sessionKey: sessionKey("helper") });
  assert.deepEqual(state.weeks, {});
});

test("hook: a send to a near-miss of ownerId is cancelled; the owner id itself passes", async () => {
  const p = await registerPackage("length-gate", { ownerId: "4815162" });
  const fx = fixture("message_sending");
  assert.equal(await p.fire("message_sending", fx.event, fx.ctx), undefined);
  const r = await p.fire("message_sending", { ...fx.event, to: "telegram:4815163" }, fx.ctx);
  assert.deepEqual(r, { cancel: true, cancelReason: "target looks like a typo of the owner id" });
});

test("hook: dashes are replaced only with normalizeDashes", async () => {
  const fx = withField(fixture("message_sending"), "content", "ready — see below");
  const off = await registerPackage("length-gate");
  assert.equal(await off.fire("message_sending", fx.event, fx.ctx), undefined);
  const on = await registerPackage("length-gate", { normalizeDashes: true });
  assert.deepEqual(await on.fire("message_sending", fx.event, fx.ctx), { content: "ready - see below" });
  const px = fixture("reply_payload_sending");
  assert.deepEqual(await on.fire("reply_payload_sending", { ...px.event, payload: { text: "a – b" } }, px.ctx), { payload: { text: "a - b" } });
});

test("hook: weekly counters are written to statsFile when it is set", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "length-stats-")), "stats.json");
  const p = await registerPackage("length-gate", { statsFile: file }, { now: () => Date.UTC(2026, 11, 17) });
  const fx = withField(fixture("message_sending"), "content", lines(2));
  await p.fire("message_sending", fx.event, fx.ctx);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { weeks: { "2026-W51": { main: { replies: 1, over: 0, maxLines: 2 } } } });
});
