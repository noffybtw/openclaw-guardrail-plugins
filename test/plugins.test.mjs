// The three plugins together, their entry objects and their manifests.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, createFakeApi, fixture, loadPackage, withField } from "./fake-api.mjs";

const PACKAGES = ["length-gate", "link-gate", "leak-gate"];
const read = (...p) => readFileSync(join(ROOT, ...p), "utf8");
const PUBLIC_V6 = "2606:4700:4700::1111";

async function allThree(config = {}) {
  const fake = createFakeApi(config);
  const net = {
    requested: [],
    resolve: async () => [{ address: PUBLIC_V6, family: 6 }],
    request: async (req) => (net.requested.push(req.url), { status: 404, body: "" }),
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
