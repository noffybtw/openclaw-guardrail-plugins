// link-gate fetch guard: no request may reach a loopback, private, link-local, CGNAT, multicast,
// metadata or otherwise local address, written in any form, directly or through a redirect or DNS.
// The resolver and the request are fakes that record every call; nothing touches the network.
import test from "node:test";
import assert from "node:assert/strict";
import { addressVerdict, hostVerdict, parseIPv4, parseIPv6 } from "../packages/link-gate/address.js";
import { createLinkChecker, gateMessage, guardTarget, resolveConfig } from "../packages/link-gate/gate.js";

// Dotted IPv4 built from numbers (the source keeps no address literals outside the documentation ranges).
const v4 = (...o) => o.join(".");
const PUBLIC_V4 = v4(8, 8, 8, 8);
const PUBLIC_V6 = "2606:4700:4700::1111";

function recorder(dns = {}, pages = {}) {
  const resolved = [];
  const requested = [];
  return {
    resolved,
    requested,
    resolve: async (host) => {
      resolved.push(host);
      if (host in dns) return dns[host].map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
      return [{ address: PUBLIC_V6, family: 6 }];
    },
    request: async (req) => {
      requested.push({ url: req.url, address: req.address });
      const page = pages[req.url];
      if (page) return page;
      return { status: 200, body: "<html>fine</html>" };
    },
  };
}
const cfg = resolveConfig({});
const check = async (url, rec) => createLinkChecker({ resolve: rec.resolve, request: rec.request }).checkUrl(url, cfg);

const REFUSED_LITERALS = [
  ["IPv4 loopback", `http://${v4(127, 0, 0, 1)}/`],
  ["IPv4 private 10/8", `http://${v4(10, 0, 0, 1)}/admin`],
  ["IPv4 private 172.16/12", `http://${v4(172, 16, 5, 4)}/`],
  ["IPv4 private 192.168/16", `http://${v4(192, 168, 1, 1)}/`],
  ["cloud metadata", `http://${v4(169, 254, 169, 254)}/latest/meta-data/`],
  ["CGNAT", `http://${v4(100, 64, 0, 1)}/`],
  ["CGNAT metadata of another cloud", `http://${v4(100, 100, 100, 200)}/`],
  ["this-network", `http://${v4(0, 0, 0, 0)}/`],
  ["multicast", `http://${v4(224, 0, 0, 1)}/`],
  ["broadcast", `http://${v4(255, 255, 255, 255)}/`],
  ["decimal loopback", `http://${127 * 2 ** 24 + 1}/`],
  ["decimal private", `http://${10 * 2 ** 24 + 1}/`],
  ["hex loopback", "http://0x7f000001/"],
  ["dotted hex loopback", "http://0x7f.0x0.0x0.0x1/"],
  ["octal loopback", "http://0177.0.0.1/"],
  ["octal metadata", "http://0251.0376.0251.0376/"],
  ["short-form loopback", "http://127.1/"],
  ["IPv6 loopback", "http://[::1]/"],
  ["IPv6 unspecified", "http://[::]/"],
  ["IPv4-mapped loopback (hex)", "http://[::ffff:7f00:1]/"],
  ["IPv4-mapped private (dotted)", `http://[::ffff:${v4(10, 0, 0, 1)}]/`],
  ["IPv4-mapped metadata", "http://[::ffff:a9fe:a9fe]/"],
  ["IPv6 link-local", "http://[fe80::1]/"],
  ["IPv6 unique local", "http://[fc00::1]/"],
  ["IPv6 metadata (unique local)", "http://[fd00:ec2::254]/"],
  ["IPv6 multicast", "http://[ff02::1]/"],
  ["NAT64 private", "http://[64:ff9b::a00:1]/"],
  ["local-use NAT64 carrying a private IPv4 (outside 2000::/3)", "http://[64:ff9b:1::a00:1]/"],
  ["IPv4-translated loopback (outside 2000::/3)", `http://[::ffff:0:${v4(127, 0, 0, 1)}]/`],
  ["IPv6 discard-only prefix (outside 2000::/3)", "http://[100::1]/"],
  ["IPv6 documentation", "http://[2001:db8::1]/"],
  ["localhost", "http://localhost/"],
  ["LOCALHOST with a trailing dot", "http://LOCALHOST./"],
  ["*.localhost", "http://app.localhost/"],
  ["localhost.localdomain", "http://localhost.localdomain/"],
  ["mDNS .local", "http://printer.local/"],
  ["metadata .internal name", "http://metadata.google.internal/computeMetadata/v1/"],
  ["single-label intranet name", "http://router/"],
  ["user and password in the link", "http://user:secret@files.example.org/"],
  ["ftp scheme", "ftp://files.example.org/x"],
  ["file scheme", "file:///etc/passwd"],
  ["javascript scheme", "javascript:alert(1)"],
];

for (const [name, url] of REFUSED_LITERALS) {
  test(`refused before any lookup or request: ${name}`, async () => {
    const rec = recorder();
    const r = await check(url, rec);
    assert.equal(r.ok, false);
    assert.equal(r.kind, "refused", `${url} -> ${r.kind} ${r.reason}`);
    assert.match(r.reason, /^not checked: /);
    assert.deepEqual(rec.requested, []);
    assert.deepEqual(rec.resolved, []);
  });
}

const REFUSED_BY_DNS = [
  ["name resolving to a private IPv4", "intranet.example.org", [v4(10, 1, 2, 3)]],
  ["name resolving to IPv6 loopback", "v6.example.org", ["::1"]],
  ["name resolving to an IPv4-mapped loopback", "mapped.example.org", [`::ffff:${v4(127, 0, 0, 1)}`]],
  ["name with one public and one metadata address", "dual.example.org", [PUBLIC_V6, v4(169, 254, 169, 254)]],
  ["name resolving to a link-local address with a zone id", "zone.example.org", ["fe80::1%eth0"]],
  ["name resolving to a local-use NAT64 address", "nat64.example.org", ["64:ff9b:1::a00:1"]],
];
for (const [name, host, addrs] of REFUSED_BY_DNS) {
  test(`refused after the lookup, never requested: ${name}`, async () => {
    const rec = recorder({ [host]: addrs });
    const r = await check(`https://${host}/page`, rec);
    assert.equal(r.kind, "refused");
    assert.match(r.reason, /name that resolves to a/);
    assert.deepEqual(rec.resolved, [host]);
    assert.deepEqual(rec.requested, []);
  });
}

const REDIRECTS = [
  ["redirect to the metadata address", `http://${v4(169, 254, 169, 254)}/latest`],
  ["redirect to localhost", "http://localhost:8080/admin"],
  ["redirect to a name that resolves privately", "http://intranet.example.org/"],
  ["redirect to a decimal loopback", `http://${127 * 2 ** 24 + 1}/`],
  ["redirect to an IPv4-mapped IPv6 private", "http://[::ffff:c0a8:101]/"],
  ["redirect to a file link", "file:///etc/passwd"],
];
for (const [name, location] of REDIRECTS) {
  test(`every redirect hop is checked: ${name}`, async () => {
    const start = "https://short.example.org/r/1";
    const rec = recorder({ "intranet.example.org": [v4(10, 9, 8, 7)] }, { [start]: { status: 302, location, body: "" } });
    const r = await check(start, rec);
    assert.equal(r.kind, "redirect-refused", `${location} -> ${r.kind}`);
    assert.match(r.reason, /^not checked: redirects to a /);
    assert.deepEqual(rec.requested.map((x) => x.url), [start]);
  });
}

test("a relative redirect to a public page is followed and checked like the first hop", async () => {
  const start = "https://short.example.org/r/2";
  const rec = recorder({}, { [start]: { status: 301, location: "/final/page", body: "" } });
  const r = await check(start, rec);
  assert.equal(r.ok, true);
  assert.deepEqual(rec.requested.map((x) => x.url), [start, "https://short.example.org/final/page"]);
  assert.deepEqual(rec.resolved, ["short.example.org", "short.example.org"]);
});

test("hop limit: a redirect loop stops after maxRedirects hops", async () => {
  const loop = "https://loop.example.org/a";
  const rec = recorder({}, { [loop]: { status: 307, location: loop, body: "" } });
  const r = await createLinkChecker(rec).checkUrl(loop, resolveConfig({ maxRedirects: 3 }));
  assert.equal(r.kind, "too-many-redirects");
  assert.equal(rec.requested.length, 4);
});

test("the request connects to the address the guard checked (pinned), not to a new lookup", async () => {
  const rec = recorder({ "pin.example.org": [PUBLIC_V4] });
  await check("https://pin.example.org/x", rec);
  assert.deepEqual(rec.requested, [{ url: "https://pin.example.org/x", address: PUBLIC_V4 }]);
});

test("a refused address is never handed to the request, whatever the message holds", async () => {
  const rec = recorder(
    { "intranet.example.org": [v4(10, 1, 1, 1)], "ok.example.org": [PUBLIC_V4] },
    { "https://ok.example.org/go": { status: 302, location: `http://${v4(192, 168, 0, 10)}/`, body: "" } },
  );
  const urls = [...REFUSED_LITERALS.map(([, u]) => u).filter((u) => u.startsWith("http")), "https://intranet.example.org/", "https://ok.example.org/go"];
  const checker = createLinkChecker(rec);
  for (const u of urls) await checker.checkUrl(u, cfg);
  const text = `Links: ${urls.slice(0, 10).join(" ")} and [docs](https://ok.example.org/go)`;
  await gateMessage(text, resolveConfig({ maxUrls: 20 }), createLinkChecker(rec));
  assert.ok(rec.requested.length >= 1);
  for (const call of rec.requested) assert.equal(addressVerdict(call.address).blocked, false, `requested ${call.url} at ${call.address}`);
});

test("a name that does not resolve is a dead link, not a refusal", async () => {
  const rec = recorder({ "gone.example.org": [] });
  const r = await check("https://gone.example.org/", rec);
  assert.equal(r.kind, "error");
  assert.match(r.reason, /ENOTFOUND/);
});

test("guardTarget accepts a public literal and a public name", async () => {
  const rec = recorder({ "www.example.org": [PUBLIC_V6] });
  const a = await guardTarget(`http://${PUBLIC_V4}/`, rec.resolve);
  assert.equal(a.ok, true);
  assert.deepEqual(rec.resolved, []);
  const b = await guardTarget("https://www.example.org/", rec.resolve);
  assert.equal(b.ok, true);
  assert.equal(b.address, PUBLIC_V6);
  assert.equal(b.family, 6);
});

test("address parsers: strict IPv4, every IPv6 spelling", () => {
  assert.equal(parseIPv4(v4(1, 2, 3, 4)), 16909060);
  assert.equal(parseIPv4("01.2.3.4"), null);
  assert.equal(parseIPv4("256.1.1.1"), null);
  assert.equal(parseIPv4("1.2.3"), null);
  assert.deepEqual(parseIPv6("::1"), [0, 0, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(parseIPv6("[FE80::1%25eth0]"), [0xfe80, 0, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(parseIPv6(`::ffff:${v4(10, 0, 0, 1)}`), [0, 0, 0, 0, 0, 0xffff, 0x0a00, 1]);
  assert.equal(parseIPv6("1::2::3"), null);
  assert.equal(parseIPv6("12345::1"), null);
  assert.equal(parseIPv6("1:2:3:4:5:6:7"), null);
});

test("range edges: neighbours of the blocked ranges stay public", () => {
  for (const a of [v4(172, 15, 255, 255), v4(172, 32, 0, 1), v4(100, 63, 255, 255), v4(100, 128, 0, 1), v4(11, 0, 0, 1), v4(223, 255, 255, 255)]) {
    assert.equal(addressVerdict(a).blocked, false, a);
  }
  for (const a of [v4(172, 31, 255, 255), v4(100, 127, 255, 255), v4(169, 254, 0, 1), v4(198, 19, 0, 1)]) {
    assert.equal(addressVerdict(a).blocked, true, a);
  }
  assert.equal(addressVerdict(PUBLIC_V6).blocked, false);
  assert.equal(addressVerdict("::ffff:808:808").blocked, false);
  assert.equal(addressVerdict("2002:a00:1::1").blocked, true);
  assert.equal(addressVerdict("not-an-ip").blocked, true);
});

test("the note says why a link was refused", async () => {
  const rec = recorder();
  assert.equal((await check("http://localhost/", rec)).reason, "not checked: local host name");
  assert.equal((await check("http://ip6-loopback/", rec)).reason, "not checked: local host name");
  assert.equal((await check("http://router/", rec)).reason, "not checked: single-label host name");
  assert.equal((await check(`http://${v4(10, 0, 0, 1)}/`, rec)).reason, "not checked: private address");
});

test("a numeric host that the URL parser did not normalize is refused, not guessed", () => {
  for (const h of ["0x7f.1", "1.2.3", "0177.1"]) {
    assert.deepEqual([hostVerdict(h).blocked, hostVerdict(h).reason], [true, "numeric host in an unusual form"], h);
  }
});

test("blockedHostSuffixes from config: checkUrl refuses the name before any lookup or request", async () => {
  const rec = recorder();
  const r = await createLinkChecker(rec).checkUrl("https://wiki.corp.example/", resolveConfig({ blockedHostSuffixes: ["corp.example"] }));
  assert.equal(r.kind, "refused");
  assert.equal(r.reason, "not checked: local or internal host name");
  assert.deepEqual(rec.resolved, []);
  assert.deepEqual(rec.requested, []);
});

// The timer, the lookups and the requests are driven by hand, so the timer can fire between them.
function byHand() {
  const timers = { fire: [], setTimeout: (fn) => timers.fire.push(fn), clearTimeout: () => undefined };
  const answers = [];
  const replies = [];
  const requested = [];
  const checker = createLinkChecker({
    resolve: () => new Promise((done) => answers.push(done)),
    request: (req) => (requested.push(req.url), new Promise((done) => replies.push(done))),
    timers,
  });
  return { checker, timers, answers, replies, requested };
}
const flush = () => new Promise((r) => setImmediate(r));

test("timeout: a lookup that answers after the per-link timer fired starts no request", async () => {
  const s = byHand();
  const p = s.checker.checkUrl("https://slow-dns.example.org/", cfg, 1000);
  await flush();
  s.timers.fire[0]();
  s.answers[0]([{ address: PUBLIC_V4, family: 4 }]);
  assert.equal((await p).kind, "timeout");
  await flush();
  assert.deepEqual(s.requested, []);
});

test("timeout: a redirect that arrives after the per-link timer fired is not looked up or requested", async () => {
  const start = "https://short.example.org/r/3";
  const s = byHand();
  const p = s.checker.checkUrl(start, cfg, 1000);
  await flush();
  s.answers[0]([{ address: PUBLIC_V4, family: 4 }]);
  await flush();
  assert.deepEqual(s.requested, [start]);
  s.timers.fire[0]();
  s.replies[0]({ status: 302, location: "https://next.example.org/", body: "" });
  assert.equal((await p).kind, "timeout");
  await flush();
  assert.deepEqual([s.requested, s.answers.length], [[start], 1]);
});

test("extra blocked suffixes come from config", () => {
  assert.equal(hostVerdict("wiki.corp.example.org", ["corp.example.org"]).blocked, true);
  assert.equal(hostVerdict("wiki.example.org", ["corp.example.org"]).blocked, false);
});
