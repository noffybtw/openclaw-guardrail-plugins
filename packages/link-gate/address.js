// Address rules for link-gate's fetch guard. Pure functions, no network.
// A link is fetched only when its host is a public unicast address, or a name whose every resolved
// address is one. Range tables are numeric so the source holds no address literals.

/** @typedef {{ blocked: boolean, reason: string, family: 0 | 4 | 6 }} Verdict */

// [first octets, prefix length, reason]
const V4_BLOCKED = [
  [[0, 0, 0, 0], 8, "this-network address"],
  [[10, 0, 0, 0], 8, "private address"],
  [[100, 64, 0, 0], 10, "carrier-grade NAT address"],
  [[127, 0, 0, 0], 8, "loopback address"],
  [[169, 254, 0, 0], 16, "link-local or cloud metadata address"],
  [[172, 16, 0, 0], 12, "private address"],
  [[192, 0, 0, 0], 24, "IETF protocol address"],
  [[192, 0, 2, 0], 24, "documentation address"],
  [[192, 88, 99, 0], 24, "6to4 relay address"],
  [[192, 168, 0, 0], 16, "private address"],
  [[198, 18, 0, 0], 15, "benchmarking address"],
  [[198, 51, 100, 0], 24, "documentation address"],
  [[203, 0, 113, 0], 24, "documentation address"],
  [[224, 0, 0, 0], 4, "multicast address"],
  [[240, 0, 0, 0], 4, "reserved or broadcast address"],
].map(([o, bits, reason]) => ({ base: ((o[0] * 256 + o[1]) * 256 + o[2]) * 256 + o[3], bits, reason }));

// Names that point at the local host or a local network, whatever a resolver says.
const LOCAL_NAMES = new Set(["localhost", "localhost.localdomain", "ip6-localhost", "ip6-loopback"]);
const LOCAL_SUFFIXES = [".localhost", ".local", ".localdomain", ".internal", ".home.arpa"];

/**
 * Strict dotted-quad IPv4 (the form the WHATWG URL parser and resolvers produce).
 * @param {string} s
 * @returns {number | null} the address as an unsigned 32-bit number
 */
export function parseIPv4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(s));
  if (!m) return null;
  let n = 0;
  for (const part of m.slice(1)) {
    if (part.length > 1 && part[0] === "0") return null;
    const v = Number(part);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

/**
 * IPv6 in any textual form: compressed, bracketed, with a zone id, or with a dotted IPv4 tail.
 * @param {string} input
 * @returns {number[] | null} eight 16-bit groups
 */
export function parseIPv6(input) {
  let s = String(input).trim().toLowerCase();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  if (!s.includes(":") || !/^[0-9a-f:.]+$/.test(s)) return null;
  const last = s.lastIndexOf(":");
  const tail = s.slice(last + 1);
  if (tail.includes(".")) {
    const v4 = parseIPv4(tail);
    if (v4 === null) return null;
    s = `${s.slice(0, last + 1)}${Math.floor(v4 / 65536).toString(16)}:${(v4 % 65536).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const split = (x) => (x === "" ? [] : x.split(":"));
  const head = split(halves[0]);
  const rest = halves.length === 2 ? split(halves[1]) : [];
  if ([...head, ...rest].some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  let groups;
  if (halves.length === 2) {
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return null;
    groups = [...head, ...Array(fill).fill("0"), ...rest];
  } else {
    if (head.length !== 8) return null;
    groups = head;
  }
  return groups.map((g) => parseInt(g, 16));
}

/**
 * @param {number} n IPv4 as an unsigned 32-bit number
 * @returns {Verdict}
 */
export function classifyIPv4(n) {
  for (const r of V4_BLOCKED) {
    const size = 2 ** (32 - r.bits);
    if (Math.floor(n / size) === Math.floor(r.base / size)) return { blocked: true, reason: r.reason, family: 4 };
  }
  return { blocked: false, reason: "public address", family: 4 };
}

/**
 * Only global unicast (2000::/3) outside the special blocks passes. IPv4-mapped and NAT64
 * addresses are judged by the IPv4 address they carry.
 * @param {number[]} g eight 16-bit groups
 * @returns {Verdict}
 */
export function classifyIPv6(g) {
  const v4of = () => g[6] * 65536 + g[7];
  const zeros = (from, to) => g.slice(from, to).every((x) => x === 0);
  const v6 = (blocked, reason) => ({ blocked, reason, family: /** @type {6} */ (6) });
  if (zeros(0, 5) && g[5] === 0xffff) {
    const r = classifyIPv4(v4of());
    return v6(r.blocked, `IPv4-mapped ${r.reason}`);
  }
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) {
    const r = classifyIPv4(v4of());
    return v6(r.blocked, `NAT64 ${r.reason}`);
  }
  if (zeros(0, 6)) return v6(true, zeros(6, 7) && g[7] === 1 ? "loopback address" : "unspecified or IPv4-compatible address");
  if ((g[0] & 0xfe00) === 0xfc00) return v6(true, "unique local address");
  if ((g[0] & 0xffc0) === 0xfe80) return v6(true, "link-local address");
  if ((g[0] & 0xffc0) === 0xfec0) return v6(true, "site-local address");
  if ((g[0] & 0xff00) === 0xff00) return v6(true, "multicast address");
  if ((g[0] & 0xe000) !== 0x2000) return v6(true, "reserved address");
  if (g[0] === 0x2001 && g[1] < 0x200) return v6(true, "IETF special address (Teredo and others)");
  if (g[0] === 0x2001 && g[1] === 0xdb8) return v6(true, "documentation address");
  if (g[0] === 0x3fff && g[1] < 0x1000) return v6(true, "documentation address");
  if (g[0] === 0x2002) return v6(true, "6to4 address");
  return v6(false, "public address");
}

/**
 * Verdict for a resolved or literal address string.
 * @param {string} address
 * @returns {Verdict}
 */
export function addressVerdict(address) {
  const v4 = parseIPv4(address);
  if (v4 !== null) return classifyIPv4(v4);
  const v6 = parseIPv6(address);
  if (v6 !== null) return classifyIPv6(v6);
  return { blocked: true, reason: "not an IP address", family: 0 };
}

/**
 * Verdict for a URL host before any lookup. Literal addresses are decided here; a name that
 * passes still has to resolve to public addresses only (see guardTarget in gate.js).
 * @param {string} hostname as given by `new URL(...).hostname`
 * @param {string[]} [extraSuffixes] more name suffixes to refuse (config `blockedHostSuffixes`)
 * @returns {Verdict & { name: boolean }}
 */
export function hostVerdict(hostname, extraSuffixes = []) {
  const h = String(hostname || "").toLowerCase().replace(/\.+$/, "");
  if (!h) return { blocked: true, reason: "empty host", family: 0, name: false };
  if (h.startsWith("[") || h.includes(":")) {
    const g = parseIPv6(h);
    return g ? { ...classifyIPv6(g), name: false } : { blocked: true, reason: "malformed IPv6 host", family: 0, name: false };
  }
  const v4 = parseIPv4(h);
  if (v4 !== null) return { ...classifyIPv4(v4), name: false };
  // The URL parser already turns decimal, octal, hex and short forms into a dotted quad; anything
  // numeric left here was not normalized and is refused instead of guessed.
  if (/^[0-9.]+$/.test(h) || /^0x[0-9a-f]+(\.|$)/.test(h)) return { blocked: true, reason: "numeric host in an unusual form", family: 0, name: false };
  if (LOCAL_NAMES.has(h)) return { blocked: true, reason: "local host name", family: 0, name: true };
  for (const s of [...LOCAL_SUFFIXES, ...extraSuffixes.map((x) => String(x).toLowerCase())]) {
    const suffix = s.startsWith(".") ? s : `.${s}`;
    if (h.endsWith(suffix) || h === suffix.slice(1)) return { blocked: true, reason: "local or internal host name", family: 0, name: true };
  }
  if (!h.includes(".")) return { blocked: true, reason: "single-label host name", family: 0, name: true };
  return { blocked: false, reason: "name", family: 0, name: true };
}
