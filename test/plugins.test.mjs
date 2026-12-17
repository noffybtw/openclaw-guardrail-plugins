// The three plugins together, their entry objects and their manifests.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, createFakeApi, fixture, loadPackage, withField } from "./fake-api.mjs";

const PACKAGES = ["length-gate", "link-gate", "leak-gate"];
const read = (...p) => readFileSync(join(ROOT, ...p), "utf8");
const PUBLIC_V6 = "2606:4700:4700::1111";

async function allThree(config = {}, status = 404) {
  const fake = createFakeApi(config);
  const net = {
    requested: [],
    resolve: async () => [{ address: PUBLIC_V6, family: 6 }],
    request: async (req) => (net.requested.push(req.url), { status, body: "" }),
  };
  let lengthState;
  for (const name of PACKAGES) {
    const mod = await loadPackage(name);
    mod.createPlugin(name === "link-gate" ? net : { onState: (s) => (lengthState = s) }).register(fake.api);
  }
  return { fake, net, state: () => lengthState };
}

test("pipeline: leak-gate cancels first, so the leaked text is neither counted nor link-checked", async () => {
  const { fake, net, state } = await allThree();
  const text = "Status, see https://shop.example.org/item/7\nNO_REPLY";
  const fx = withField(fixture("message_sending"), "content", text);
  const r = await fake.send("message_sending", fx.event, fx.ctx);
  assert.equal(r.cancelled, true);
  assert.deepEqual(net.requested, []);
  assert.deepEqual(state().weeks, {});
});

test("pipeline: a normal reply is measured on the agent's own text, then link-gate appends its note", async () => {
  const { fake, state } = await allThree();
  const fx = withField(fixture("message_sending"), "content", "Order page: https://shop.example.org/item/7");
  const r = await fake.send("message_sending", fx.event, fx.ctx);
  assert.equal(r.cancelled, false);
  assert.match(r.content, /^Order page: https:\/\/shop\.example\.org\/item\/7\n\nLink check: some links did not check out\n- .* - HTTP 404$/);
  const [week] = Object.values(state().weeks);
  assert.deepEqual(week.main, { replies: 1, over: 0, maxLines: 1 });
});

// fake.send() runs message_sending as OpenClaw 2026.7.35 does: every handler gets the original
// text and the last returned content wins, so a rewrite never reaches a lower-priority handler.
test("pipeline: with normalizeDashes and a dead link, link-gate's note re-sends the original text, so the dash rewrite is lost", async () => {
  const { fake } = await allThree({ normalizeDashes: true });
  const fx = withField(fixture("message_sending"), "content", "Order page — https://shop.example.org/item/7");
  const r = await fake.send("message_sending", fx.event, fx.ctx);
  assert.equal(r.content, "Order page — https://shop.example.org/item/7\n\nLink check: some links did not check out\n- [shop.example.org](https://shop.example.org/item/7) - HTTP 404");
});

test("pipeline: with normalizeDashes and no link note, the dash rewrite is what goes out", async () => {
  const { fake } = await allThree({ normalizeDashes: true }, 200);
  const fx = withField(fixture("message_sending"), "content", "Order page — https://shop.example.org/item/7");
  assert.equal((await fake.send("message_sending", fx.event, fx.ctx)).content, "Order page - https://shop.example.org/item/7");
});

test("pipeline: another plugin's redaction at priority 90 is lost when link-gate appends its note at 50", async () => {
  const redact = (e) => ({ content: e.content.replace("build box ci-7", "[redacted]") });
  const fx = withField(fixture("message_sending"), "content", "Logs of build box ci-7: https://shop.example.org/item/7");
  const dead = await allThree({}, 404);
  dead.fake.api.on("message_sending", redact, { priority: 90 });
  assert.match((await dead.fake.send("message_sending", fx.event, fx.ctx)).content, /^Logs of build box ci-7: .*\n\nLink check: /);
  const alive = await allThree({}, 200);
  alive.fake.api.on("message_sending", redact, { priority: 90 });
  assert.equal((await alive.fake.send("message_sending", fx.event, fx.ctx)).content, "Logs of [redacted]: https://shop.example.org/item/7");
});

for (const name of PACKAGES) {
  test(`${name}: default export is the plugin entry, ids match openclaw.plugin.json and package.json`, async () => {
    const mod = await loadPackage(name);
    const manifest = JSON.parse(read("packages", name, "openclaw.plugin.json"));
    const pkg = JSON.parse(read("packages", name, "package.json"));
    assert.equal(mod.default.id, name);
    assert.equal(manifest.id, name);
    assert.equal(typeof mod.default.register, "function");
    assert.deepEqual(pkg.openclaw.extensions, ["./index.js"]);
    assert.deepEqual(Object.keys(pkg.dependencies || {}), []);
    assert.ok(pkg.peerDependencies.openclaw);
    assert.equal(manifest.activation.onStartup, true);
    for (const f of pkg.files) assert.ok(read("packages", name, f).length > 0, f);
  });

  test(`${name}: every config key is in the schema and in the README config table`, async () => {
    const manifest = JSON.parse(read("packages", name, "openclaw.plugin.json"));
    const { DEFAULTS } = await import(`../packages/${name}/gate.js`);
    const schema = Object.keys(manifest.configSchema.properties).sort();
    assert.deepEqual(Object.keys(DEFAULTS).sort(), schema);
    assert.equal(manifest.configSchema.additionalProperties, false);
    const readme = read("README.md");
    const section = readme.split(`### ${name} config`)[1].split("\n### ")[0];
    for (const key of schema) assert.match(section, new RegExp(`^\\| \`${key}\` \\|`, "m"), `${name}.${key}`);
    const block = section.split("```json\n")[1].split("\n```")[0];
    assert.deepEqual(JSON.parse(block), JSON.parse(JSON.stringify(DEFAULTS)), "README defaults block = DEFAULTS");
  });
}
