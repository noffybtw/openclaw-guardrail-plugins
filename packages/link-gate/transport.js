// Default network side of link-gate: DNS lookup and one HTTP GET per hop.
// Every request opens its own connection (`agent: false`, no pooled keep-alive socket can be reused)
// and that connection goes to the address the guard already checked (pinned lookup), so neither a
// second DNS answer nor an idle socket opened earlier to another address of the same name is used.
// Redirects are never followed here; gate.js checks every hop itself. The body is read up to a byte cap.
import http from "node:http";
import https from "node:https";
import { promises as dns } from "node:dns";

/**
 * @typedef {{ address: string, family: number }} Resolved
 * @typedef {{ url: string, address: string, family: number, headers: Record<string, string>,
 *   maxBytes: number, signal?: AbortSignal }} HopRequest
 * @typedef {{ status: number, location?: string, body: string, truncated?: boolean }} HopResponse
 */

/**
 * @param {string} hostname
 * @returns {Promise<Resolved[]>}
 */
export async function defaultResolve(hostname) {
  return dns.lookup(hostname, { all: true, verbatim: true });
}

/**
 * A `lookup` for http.request that always answers with the checked address.
 * Handles both callback shapes Node uses (`all: true` -> array).
 * @param {string} address
 * @param {number} family
 */
export function pinnedLookup(address, family) {
  return (_hostname, options, cb) => {
    if (typeof options === "function") {
      cb = options;
      options = {};
    }
    if (options && options.all) cb(null, [{ address, family }]);
    else cb(null, address, family);
  };
}

const REDIRECT = new Set([301, 302, 303, 307, 308]);

/**
 * Builds the hop request function. `modules` is injectable so tests can replace node:http/https.
 * @param {{ http?: typeof http, https?: typeof https }} [modules]
 * @returns {(req: HopRequest) => Promise<HopResponse>}
 */
export function makeRequest(modules = {}) {
  const mods = { "http:": modules.http || http, "https:": modules.https || https };
  return ({ url, address, family, headers, maxBytes, signal }) =>
    new Promise((resolve, reject) => {
      const u = new URL(url);
      const mod = mods[u.protocol];
      if (!mod) {
        reject(new Error(`protocol ${u.protocol} not allowed`));
        return;
      }
      if (signal && signal.aborted) {
        reject(Object.assign(new Error("aborted before the request"), { name: "AbortError", code: "ABORT_ERR" }));
        return;
      }
      let settled = false;
      const done = (fn, v) => {
        if (!settled) {
          settled = true;
          fn(v);
        }
      };
      const req = mod.request(u, { method: "GET", headers, agent: false, lookup: pinnedLookup(address, family), signal }, (res) => {
        const status = Number(res.statusCode) || 0;
        const location = typeof res.headers?.location === "string" ? res.headers.location : undefined;
        if (REDIRECT.has(status)) {
          done(resolve, { status, location, body: "" });
          res.destroy();
          return;
        }
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          if (settled) return;
          const room = maxBytes - size;
          if (chunk.length >= room) {
            chunks.push(chunk.subarray(0, room));
            done(resolve, { status, location, body: Buffer.concat(chunks).toString("utf8"), truncated: true });
            res.destroy();
            req.destroy();
            return;
          }
          chunks.push(chunk);
          size += chunk.length;
        });
        res.on("end", () => done(resolve, { status, location, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", (e) => done(reject, e));
      });
      req.on("error", (e) => done(reject, e));
      req.end();
    });
}
