// Fake OpenClaw plugin api for the tests: records api.on registrations and replays hand-written
// event shapes (test/fixtures/*.json) through them. `openclaw` itself is not installed; the one SDK
// import the plugins make (definePluginEntry) is answered by a stub through a module resolve hook.
// Run as its own file (`node --test` does that for every file under test/), it tests itself.
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(HERE, "..");

// Same fields as definePluginEntry in OpenClaw 2026.7.35 (id, name, description, configSchema, register).
const STUB = "data:text/javascript," + encodeURIComponent(
  "export function definePluginEntry({ id, name, description, configSchema, register }) {" +
    " return { id, name, description, get configSchema() { return configSchema; }, register }; }",
);
let installed = false;
export function installSdkStub() {
  if (installed) return;
  installed = true;
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "openclaw/plugin-sdk/plugin-entry") return { url: STUB, shortCircuit: true };
      return next(specifier, context);
    },
  });
}

/** packages/<name>/index.js with the SDK stub in place */
export async function loadPackage(name) {
  installSdkStub();
  return import(pathToFileURL(join(ROOT, "packages", name, "index.js")).href);
}

/** OpenClaw's session key form, built here so no literal key sits in the sources. */
export const sessionKey = (agent, rest = "telegram:direct:4815162") => ["agent", agent, rest].join(":");

/** A fixture with the {agent} placeholder of its session key filled with "main". */
export function fixture(name) {
  return JSON.parse(readFileSync(join(HERE, "fixtures", `${name}.json`), "utf8").replaceAll("{agent}", "main"));
}

// Hook names the plugins may use (OpenClaw 2026.7.35 hook catalog, docs/plugins/hooks.md).
export const KNOWN_HOOKS = new Set(["message_sending", "reply_payload_sending", "before_prompt_build", "llm_output", "message_sent"]);

/**
 * @param {Record<string, unknown>} [pluginConfig]
 */
export function createFakeApi(pluginConfig = {}) {
  const registrations = [];
  const logs = [];
  const log = (level) => (msg) => logs.push({ level, msg: String(msg) });
  const api = {
    pluginConfig,
    logger: { info: log("info"), warn: log("warn"), error: log("error"), debug: log("debug") },
    on(name, handler, opts = {}) {
      if (!KNOWN_HOOKS.has(name)) throw new Error(`unknown hook ${name}`);
      registrations.push({ name, handler, opts, order: registrations.length });
    },
  };
  const handlersOf = (name) =>
    registrations
      .filter((r) => r.name === name)
      .sort((a, b) => (b.opts.priority || 0) - (a.opts.priority || 0) || a.order - b.order);

  /** Result of the first handler for `name` (one plugin per api in most tests). */
  async function fire(name, event, ctx) {
    const [h] = handlersOf(name);
    if (!h) throw new Error(`no handler for ${name}`);
    return h.handler(event, ctx);
  }

  /**
   * The send hooks as the OpenClaw 2026.7.35 runner runs them (dist/hook-runner-global-BXpscg9N.js:
   * runModifyingHook 514-530, runMessageSending 816-825, runReplyPayloadSending 776-800), handlers
   * in descending priority, `cancel: true` terminal:
   *   message_sending: EVERY handler gets the same original event; the last defined `content` wins
   *     (a rewrite does not reach lower-priority handlers; docs/plugins/hooks.md:536-537 says otherwise)
   *   reply_payload_sending: each handler gets the latest payload
   * -> { cancelled, reason, content | payload }
   */
  async function send(name, event, ctx) {
    if (name === "message_sending") {
      let content;
      for (const h of handlersOf(name)) {
        const r = await h.handler(event, ctx);
        if (!r) continue;
        if (r.cancel === true) return { cancelled: true, reason: r.cancelReason || "", by: h };
        content = r.content ?? content;
      }
      return { cancelled: false, content: content ?? event.content };
    }
    let payload = event.payload;
    for (const h of handlersOf(name)) {
      const r = await h.handler({ ...event, payload }, ctx);
      if (!r) continue;
      if (r.payload !== undefined) payload = r.payload;
      if (r.cancel === true) return { cancelled: true, reason: r.reason || "", by: h };
    }
    return { cancelled: false, payload };
  }

  return { api, registrations, logs, fire, send, handlersOf };
}

/** Loads one package and registers it on a fresh fake api. deps go to createPlugin. */
export async function registerPackage(name, pluginConfig = {}, deps = {}) {
  const mod = await loadPackage(name);
  const plugin = mod.createPlugin(deps);
  const fake = createFakeApi(pluginConfig);
  plugin.register(fake.api);
  return { ...fake, plugin, mod };
}

/** A fixture event with one field replaced, e.g. withText(fx, "content", "hi") */
export function withField(fx, field, value) {
  return { event: { ...fx.event, [field]: value }, ctx: { ...fx.ctx } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { default: test } = await import("node:test");
  const assert = (await import("node:assert/strict")).default;

  test("fake api records registrations with their options", () => {
    const f = createFakeApi({ a: 1 });
    f.api.on("message_sending", () => undefined, { priority: 7 });
    assert.equal(f.registrations.length, 1);
    assert.equal(f.registrations[0].opts.priority, 7);
    assert.deepEqual(f.api.pluginConfig, { a: 1 });
    assert.throws(() => f.api.on("no_such_hook", () => undefined), /unknown hook/);
  });

  test("fake send pipeline: priority order, every message_sending handler sees the original, last content wins, cancel terminal", async () => {
    const f = createFakeApi();
    const seen = [];
    f.api.on("message_sending", (e) => { seen.push(`low:${e.content}`); return undefined; }, { priority: 1 });
    f.api.on("message_sending", (e) => ({ content: `${e.content}!` }), { priority: 9 });
    const r = await f.send("message_sending", { to: "x", content: "hi" }, {});
    assert.deepEqual(seen, ["low:hi"]);
    assert.equal(r.content, "hi!");
    f.api.on("message_sending", (e) => ({ content: `${e.content}?` }), { priority: 3 });
    assert.equal((await f.send("message_sending", { to: "x", content: "hi" }, {})).content, "hi?");
    f.api.on("message_sending", () => ({ cancel: true, cancelReason: "stop" }), { priority: 5 });
    seen.length = 0;
    const r2 = await f.send("message_sending", { to: "x", content: "hi" }, {});
    assert.equal(r2.cancelled, true);
    assert.deepEqual(seen, []);
  });

  test("fake send pipeline: reply_payload_sending hands each handler the latest payload", async () => {
    const f = createFakeApi();
    f.api.on("reply_payload_sending", (e) => ({ payload: { ...e.payload, text: `${e.payload.text}!` } }), { priority: 9 });
    f.api.on("reply_payload_sending", (e) => ({ payload: { ...e.payload, text: `${e.payload.text}?` } }), { priority: 1 });
    const r = await f.send("reply_payload_sending", { kind: "final", payload: { text: "hi" } }, {});
    assert.deepEqual(r, { cancelled: false, payload: { text: "hi!?" } });
  });

  test("every fixture has a .meta.json that says the values are invented", () => {
    for (const name of ["message_sending", "reply_payload_sending", "llm_output", "before_prompt_build"]) {
      const fx = fixture(name);
      assert.ok(fx.event && fx.ctx, name);
      const meta = JSON.parse(readFileSync(join(HERE, "fixtures", `${name}.meta.json`), "utf8"));
      assert.match(meta.values, /invented/);
      assert.equal(meta.openclaw, "2026.7.35");
    }
  });
}
