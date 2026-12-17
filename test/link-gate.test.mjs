// link-gate: link extraction, label/URL mismatch, unproven claims, page checks and the hook.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import { createLinkChecker, extractLinks, findUnprovenClaims, gateMessage, labelMismatch, resolveConfig, trimUrl } from "../packages/link-gate/gate.js";
import { makeRequest, pinnedLookup } from "../packages/link-gate/transport.js";
import { fixture, registerPackage, sessionKey, withField } from "./fake-api.mjs";

const PUBLIC_V6 = "2606:4700:4700::1111";
const v4 = (...o) => o.join(".");
const cfg = resolveConfig({});
function fakeNet(pages = {}) {
  const requested = [];
  return {
    requested,
    resolve: async () => [{ address: PUBLIC_V6, family: 6 }],
    request: async (req) => {
      requested.push(req.url);
      return pages[req.url] || { status: 200, body: "ok" };
    },
  };
}

test("extracts scheme links, bare domains and links on words; skips e-mail domains and file names", () => {
  const t = "See https://docs.example.org/a, acme.io and [the guide](https://guide.example.org/x). Mail a@mail.example.org, file NOTES.md, path tools.dev/run";
  const links = extractLinks(t);
  assert.deepEqual(links.map((l) => l.url), ["https://docs.example.org/a", "https://acme.io", "https://guide.example.org/x", "https://tools.dev/run"]);
  assert.equal(links[1].bare, true);
  assert.equal(links[2].label, "the guide");
});

test("parentheses: a Wikipedia-style URL keeps its pair, a wrapping parenthesis is dropped", () => {
  assert.equal(trimUrl("https://en.wikipedia.org/wiki/Foo_(bar))."), "https://en.wikipedia.org/wiki/Foo_(bar)");
  const links = extractLinks("(see https://a.example.org/x) and [Foo](https://en.wikipedia.org/wiki/Foo_(bar))");
  assert.deepEqual(links.map((l) => l.url), ["https://a.example.org/x", "https://en.wikipedia.org/wiki/Foo_(bar)"]);
  assert.equal(links[1].label, "Foo");
});

test("an IPv6 link in brackets is extracted whole, so the guard sees it", () => {
  assert.deepEqual(extractLinks("open http://[::1]:8080/admin now").map((l) => l.host), ["[::1]"]);
});

test("maxUrls, duplicates and skipHosts", () => {
  const t = "https://a.example.org/ https://a.example.org/ https://b.example.org/ https://c.example.org/ https://cdn.skip.example.net/x";
  assert.equal(extractLinks(t, { maxUrls: 2 }).length, 2);
  assert.deepEqual(extractLinks(t, { skipHosts: ["skip.example.net"] }).map((l) => l.host), ["a.example.org", "b.example.org", "c.example.org"]);
});

test("bad sample: a Markdown label that names one domain while the URL goes to another is flagged", async () => {
  const text = "Log in at [paypal.com](https://paypa1-login.example.net/verify) to confirm.";
  const r = await gateMessage(text, cfg, createLinkChecker(fakeNet()));
  assert.equal(r.mismatches.length, 1);
  assert.equal(r.changed, true);
  assert.match(r.content, /the label says paypal\.com, but the link goes to paypa1-login\.example\.net/);
});

test("label/URL mismatch rules: subdomains and www match, plain words and file names are not domains", () => {
  assert.deepEqual(labelMismatch("https://github.com/x", "https://evil.example.org/x"), { labelHost: "github.com", urlHost: "evil.example.org" });
  assert.deepEqual(labelMismatch("<a> docs at www.python.org", "https://pypi.example.net/"), { labelHost: "python.org", urlHost: "pypi.example.net" });
  assert.equal(labelMismatch("github.com", "https://www.github.com/x"), null);
  assert.equal(labelMismatch("python.org", "https://docs.python.org/3/"), null);
  assert.equal(labelMismatch("the guide", "https://evil.example.org/"), null);
  assert.equal(labelMismatch("README.md and Node.js", "https://evil.example.org/"), null);
});

test("an <a href> label is checked the same way", async () => {
  const r = await gateMessage('Open <a href="https://evil.example.org/x">bank.com</a> now.', cfg, createLinkChecker(fakeNet()));
  assert.equal(r.mismatches.length, 1);
});

test("dead pages: HTTP status, a dead-page marker, a jump to a listing page", async () => {
  const net = fakeNet({
    "https://jobs.example.org/job/42/frontend": { status: 200, body: "<h1>Sorry, this job has expired</h1>" },
    "https://shop.example.org/item/7": { status: 404, body: "" },
    "https://board.example.org/jobs/team/9": { status: 302, location: "https://board.example.org/", body: "" },
  });
  const text = "Apply: https://jobs.example.org/job/42/frontend, https://shop.example.org/item/7, [team](https://board.example.org/jobs/team/9)";
  const r = await gateMessage(text, cfg, createLinkChecker(net));
  const lines = r.content.split("\n\n")[1].split("\n");
  assert.equal(lines[0], "Link check: some links did not check out");
  assert.ok(lines.includes('- [jobs.example.org](https://jobs.example.org/job/42/frontend) - the page says "this job has expired"'));
  assert.ok(lines.includes("- [shop.example.org](https://shop.example.org/item/7) - HTTP 404"));
  assert.ok(lines.includes("- [team](https://board.example.org/jobs/team/9) - redirects to a general page: [link](https://board.example.org/)"));
});

test("a bare domain is checked with https and the note says it was given without a scheme", async () => {
  const r = await gateMessage("Use acme.io for that", cfg, createLinkChecker(fakeNet({ "https://acme.io/": { status: 500, body: "" } })));
  assert.match(r.content, /- \[acme\.io\]\(https:\/\/acme\.io\) - HTTP 500 \(given without https:\/\/\)/);
});

test("all links alive: unchanged, or one summary line when summaryWhenOk", async () => {
  const text = "Docs: https://docs.example.org/ and https://api.example.org/";
  const a = await gateMessage(text, cfg, createLinkChecker(fakeNet()));
  assert.equal(a.changed, false);
  const b = await gateMessage(text, resolveConfig({ summaryWhenOk: true }), createLinkChecker(fakeNet()));
  assert.equal(b.content, `${text}\n\nLink check: 2 of 2 links open`);
});

test("note texts come from config", async () => {
  const c = resolveConfig({ texts: { header: "Links to look at:", http: "status {status}" } });
  const r = await gateMessage("x https://shop.example.org/item/7", c, createLinkChecker(fakeNet({ "https://shop.example.org/item/7": { status: 410, body: "" } })));
  assert.match(r.content, /Links to look at:\n- \[shop\.example\.org\]\(https:\/\/shop\.example\.org\/item\/7\) - status 410$/);
});

test("unproven claims: a scheduled job without its id, a check without an OK line", () => {
  assert.deepEqual(findUnprovenClaims("Done. I scheduled a cron for Wednesday 19:00."), ["a scheduled job is claimed without its job id"]);
  assert.deepEqual(findUnprovenClaims("Scheduled the reminder, job id 3f6c1e2a-9b7d-4c1e."), []);
  assert.deepEqual(findUnprovenClaims("I checked the QR code with the decoder, all ok."), ["a check is claimed without the tool's OK line"]);
  assert.deepEqual(findUnprovenClaims("Checked with the linter: OK"), []);
  assert.deepEqual(findUnprovenClaims("I tested it with tests: 12 passed"), []);
  assert.deepEqual(findUnprovenClaims("x", [{ pattern: "(", need: "", label: "broken" }, { pattern: "x", need: "y", label: "fires" }]), ["fires"]);
});

test("timeout: a request that never answers ends as 'did not answer in time' when the injected timer fires", async () => {
  const pending = [];
  const timers = { setTimeout: (fn, ms) => (pending.push({ fn, ms }), pending.length), clearTimeout: () => undefined };
  let signal;
  const checker = createLinkChecker({
    resolve: async () => [{ address: PUBLIC_V6, family: 6 }],
    request: (req) => ((signal = req.signal), new Promise(() => undefined)),
    timers,
  });
  const p = checker.checkUrl("https://slow.example.org/", cfg, 4000);
  await new Promise((r) => setImmediate(r));
  assert.equal(pending.length, 1);
  assert.equal(pending[0].ms, 4000);
  pending[0].fn();
  const r = await p;
  assert.equal(r.kind, "timeout");
  assert.equal(r.reason, "did not answer in time");
  assert.equal(signal.aborted, true);
});

test("cache: a result is reused within cacheMinutes and fetched again after (injected clock)", async () => {
  let t = 0;
  const net = fakeNet();
  const checker = createLinkChecker({ ...net, now: () => t });
  await checker.checkUrl("https://a.example.org/", cfg);
  t += 9 * 60000;
  await checker.checkUrl("https://a.example.org/", cfg);
  assert.equal(net.requested.length, 1);
  t += 2 * 60000;
  await checker.checkUrl("https://a.example.org/", cfg);
  assert.equal(net.requested.length, 2);
});

test("the request gets the body cap and the configured headers", async () => {
  let seen;
  const checker = createLinkChecker({ resolve: async () => [{ address: PUBLIC_V6, family: 6 }], request: async (req) => ((seen = req), { status: 200, body: "x" }) });
  await checker.checkUrl("https://a.example.org/", resolveConfig({ maxBodyBytes: 4096, userAgent: "probe/1" }));
  assert.equal(seen.maxBytes, 4096);
  assert.equal(seen.headers["User-Agent"], "probe/1");
});

function fakeHttp(chunks, status = 200, headers = {}) {
  const calls = [];
  const mod = {
    request(url, opts, onResponse) {
      const req = new EventEmitter();
      const res = new EventEmitter();
      res.statusCode = status;
      res.headers = headers;
      res.destroyed = false;
      res.destroy = () => (res.destroyed = true);
      req.destroy = () => (req.destroyed = true);
      req.end = () => {
        opts.lookup(url.hostname, { all: true }, (err, list) => {
          calls.push({ url: url.href, list, res, req });
          onResponse(res);
          for (const c of chunks) {
            if (res.destroyed) break;
            res.emit("data", Buffer.from(c));
          }
          if (!res.destroyed) res.emit("end");
        });
      };
      return req;
    },
  };
  return { mod, calls };
}

test("default transport: reads at most maxBytes, then stops the stream", async () => {
  const big = Array.from({ length: 64 }, () => "a".repeat(16384));
  const { mod, calls } = fakeHttp(big);
  const r = await makeRequest({ https: mod })({ url: "https://big.example.org/", address: PUBLIC_V6, family: 6, headers: {}, maxBytes: 1000 });
  assert.equal(r.body.length, 1000);
  assert.equal(r.truncated, true);
  assert.equal(calls[0].res.destroyed, true);
  assert.equal(calls[0].req.destroyed, true);
});

test("default transport: many chunks smaller than maxBytes are capped on their sum, then the stream stops", async () => {
  const small = Array.from({ length: 2000 }, () => "a".repeat(500));
  const { mod, calls } = fakeHttp(small);
  const r = await makeRequest({ http: mod })({ url: "http://many.example.org/", address: PUBLIC_V6, family: 6, headers: {}, maxBytes: 1024 });
  assert.equal(r.body.length, 1024);
  assert.equal(r.truncated, true);
  assert.equal(calls[0].res.destroyed, true);
  assert.equal(calls[0].req.destroyed, true);
});

function listen(host, port, name) {
  return new Promise((done, fail) => {
    const state = { connections: 0 };
    const srv = http.createServer((req, res) => res.end(`answer from ${name}`));
    srv.on("connection", () => state.connections++);
    srv.once("error", fail);
    srv.listen(port, host, () => done({ srv, state, port: srv.address().port }));
  });
}

// The only test that opens sockets: two loopback listeners it starts itself. The URL host is
// localhost and the lookup is pinned, so no DNS query is made. A second loopback address
// (127/8 beyond the first) answers out of the box on Linux only, hence the skip elsewhere.
test(
  "default transport: two requests to one host name with different pins reach two addresses, no pooled socket is reused",
  { skip: process.platform !== "linux" && "needs a second loopback address (Linux)" },
  async () => {
    const pinA = v4(127, 0, 0, 2);
    const pinB = v4(127, 0, 0, 1);
    let a;
    let b;
    // B takes A's port number on the other address; retried if that port is taken there
    for (let i = 0; i < 5 && !b; i++) {
      a = await listen(pinA, 0, "A");
      b = await listen(pinB, a.port, "B").catch(() => {
        a.srv.close();
        return null;
      });
    }
    try {
      const request = makeRequest();
      const url = `http://localhost:${a.port}/x`;
      const r1 = await request({ url, address: pinA, family: 4, headers: {}, maxBytes: 1000 });
      const r2 = await request({ url, address: pinB, family: 4, headers: {}, maxBytes: 1000 });
      assert.deepEqual([r1.body, r2.body], ["answer from A", "answer from B"]);
      assert.deepEqual([a.state.connections, b.state.connections], [1, 1]);
      assert.deepEqual(Object.keys(http.globalAgent.freeSockets), []);
    } finally {
      for (const s of [a, b]) {
        s.srv.closeAllConnections();
        s.srv.close();
      }
      http.globalAgent.destroy();
    }
  },
);

test("default transport: a request with an already aborted signal is rejected before it connects", async () => {
  let called = 0;
  const ctrl = new AbortController();
  ctrl.abort();
  const mod = { request: () => (called++, new EventEmitter()) };
  await assert.rejects(makeRequest({ http: mod })({ url: "http://a.example.org/", address: PUBLIC_V6, family: 6, headers: {}, maxBytes: 10, signal: ctrl.signal }), { name: "AbortError" });
  assert.equal(called, 0);
});

test("default transport: connects to the pinned address and does not follow a redirect itself", async () => {
  const { mod, calls } = fakeHttp(["moved"], 302, { location: "http://localhost/" });
  const r = await makeRequest({ http: mod })({ url: "http://a.example.org/", address: PUBLIC_V6, family: 6, headers: {}, maxBytes: 1000 });
  assert.deepEqual(calls[0].list, [{ address: PUBLIC_V6, family: 6 }]);
  assert.deepEqual(r, { status: 302, location: "http://localhost/", body: "" });
  await assert.rejects(makeRequest()({ url: "ftp://a.example.org/", address: PUBLIC_V6, family: 6, headers: {}, maxBytes: 10 }), /not allowed/);
});

test("pinnedLookup answers both callback shapes with the checked address", () => {
  const l = pinnedLookup(PUBLIC_V6, 6);
  l("x", { all: true }, (e, list) => assert.deepEqual(list, [{ address: PUBLIC_V6, family: 6 }]));
  l("x", {}, (e, a, f) => assert.deepEqual([a, f], [PUBLIC_V6, 6]));
  l("x", (e, a, f) => assert.deepEqual([a, f], [PUBLIC_V6, 6]));
});

test("an empty dead marker from config is skipped with one warning; it does not mark every page dead", async () => {
  const c = resolveConfig({ deadMarkers: [""] });
  assert.deepEqual([c.deadMarkers, c.problems], [[], ["deadMarkers[0] is empty, skipped"]]);
  const r = await gateMessage("Docs: https://docs.example.org/", c, createLinkChecker(fakeNet()));
  assert.equal(r.changed, false);
  const p = await registerPackage("link-gate", { deadMarkers: ["", "page not found"] }, fakeNet());
  const fx = withField(fixture("message_sending"), "content", "Docs: https://docs.example.org/");
  assert.equal(await p.fire("message_sending", fx.event, fx.ctx), undefined);
  assert.equal(await p.fire("message_sending", fx.event, fx.ctx), undefined);
  assert.deepEqual(p.logs.filter((l) => l.level === "warn").map((l) => l.msg), ["link-gate: config deadMarkers[0] is empty, skipped"]);
});

test("config: out-of-range numbers fall back to the defaults", () => {
  const c = resolveConfig({ timeoutMs: 50, maxRedirects: 99, maxUrls: 3 });
  assert.equal(c.timeoutMs, 6000);
  assert.equal(c.maxRedirects, 5);
  assert.equal(c.maxUrls, 3);
});

test("hook: message_sending gets the notes appended; channel and agent filters apply", async () => {
  const net = fakeNet({ "https://shop.example.org/item/7": { status: 404, body: "" } });
  const p = await registerPackage("link-gate", { channels: ["telegram"], agents: ["main"] }, net);
  assert.deepEqual(p.registrations.map((r) => [r.name, r.opts.priority]), [["message_sending", 50]]);
  const fx = withField(fixture("message_sending"), "content", "Here: https://shop.example.org/item/7");
  const r = await p.fire("message_sending", fx.event, fx.ctx);
  assert.match(r.content, /HTTP 404$/);
  assert.equal(await p.fire("message_sending", fx.event, { ...fx.ctx, channelId: "discord" }), undefined);
  assert.equal(await p.fire("message_sending", fx.event, { ...fx.ctx, sessionKey: sessionKey("helper") }), undefined);
  assert.match(p.logs.find((l) => l.level === "info").msg, /urls=1 bad=1 refused=0/);
});

test("hook: a link to a private address is never requested and the message is marked", async () => {
  const net = fakeNet();
  const p = await registerPackage("link-gate", {}, net);
  const fx = withField(fixture("message_sending"), "content", "Admin panel: http://[::1]:8080/admin");
  const r = await p.fire("message_sending", fx.event, fx.ctx);
  assert.match(r.content, /not checked: loopback address/);
  assert.deepEqual(net.requested, []);
});

test("hook: the per-hook config copy (event.context.pluginConfig) wins over api.pluginConfig", async () => {
  const p = await registerPackage("link-gate", { summaryWhenOk: false }, fakeNet());
  const fx = withField(fixture("message_sending"), "content", "Docs: https://docs.example.org/");
  assert.equal(await p.fire("message_sending", fx.event, fx.ctx), undefined);
  const r = await p.fire("message_sending", { ...fx.event, context: { pluginConfig: { summaryWhenOk: true } } }, fx.ctx);
  assert.match(r.content, /Link check: 1 of 1 links open$/);
});
