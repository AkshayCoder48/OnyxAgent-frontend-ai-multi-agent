/**
 * NET GUARD — shared server-side protection for every route that fetches a
 * caller-supplied URL (chat-proxy, frame-check, fetch-models, …).
 *
 * The pre-launch security audit's SSRF finding: these routes were open
 * relays — a caller could point the server at 127.0.0.1, 169.254.169.254
 * (the cloud metadata endpoint), or any RFC1918 address and read the
 * response back. This module is the single choke point:
 *
 *   · assertSafeOutboundUrl — http(s) only, literal IPs must be public;
 *   · resolvePublicHost — DNS-resolve a hostname and require EVERY
 *     address to be public (kills DNS-rebinding into private ranges);
 *   · fetchGuarded / fetchGuardedFollow — manual redirects (each hop
 *     re-validated), hard timeout, bounded body reads.
 *
 * IPv4 math uses plain Numbers (a.b.c.d → ≤ 2^32, well within
 * MAX_SAFE_INTEGER) — no BigInt, so the file compiles under the repo's
 * pre-ES2020 tsconfig target.
 */

function v4ToNum(ip: string): number | null {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  let v = 0;
  for (const part of m.slice(1)) {
    const n = Number(part);
    if (n > 255) return null;
    v = v * 256 + n;
  }
  return v;
}

/** [network, mask] as unsigned 32-bit numbers. */
const PRIVATE_V4: Array<[number, number]> = [
  [0x00000000, 0xff000000], // 0.0.0.0/8 "this host"
  [0x0a000000, 0xff000000], // 10.0.0.0/8
  [0x64400000, 0xffc00000], // 100.64.0.0/10 CGNAT
  [0x7f000000, 0xff000000], // 127.0.0.0/8 loopback
  [0xa9fe0000, 0xffff0000], // 169.254.0.0/16 link-local + cloud metadata
  [0xac100000, 0xfff00000], // 172.16.0.0/12
  [0xc0a80000, 0xffff0000], // 192.168.0.0/16
  [0xc0000000, 0xffffff00], // 192.0.0.0/24
  [0xc0586300, 0xffffff00], // 192.88.99.0/24 relay
  [0xc6120000, 0xfffe0000], // 198.18.0.0/15 benchmark
  [0xe0000000, 0xf0000000], // 224.0.0.0/4 multicast
  [0xf0000000, 0xf0000000], // 240.0.0.0/4 reserved (incl. 255.255.255.255)
];

function isPrivateV4(ip: string): boolean {
  const v = v4ToNum(ip);
  if (v === null) return true; // unparsable = not trusted
  return PRIVATE_V4.some(([net, mask]) => (v & mask) === (net & mask));
}

/** Normalize an IPv6 literal ending in a dotted quad (e.g. "::127.0.0.1" or
 * "::ffff:10.0.0.1") into pure-hextet form so expansion is uniform. The
 * WHATWG URL parser canonicalizes such hosts to hex ("::7f00:1"), so both
 * spellings must be handled. */
function normalizeDottedV6Tail(ip: string): string {
  const m = /^(.*:)?(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (!m) return ip;
  const parts = m[2]!.split(".").map(Number);
  if (parts.some((n) => n > 255)) return ip;
  const high = ((parts[0]! << 8) | parts[1]!).toString(16);
  const low = ((parts[2]! << 8) | parts[3]!).toString(16);
  return `${m[1] ?? ""}${high}:${low}`;
}

/** Expand an IPv6 literal into exactly 8 hextets; null when unparsable. */
function expandV6(ip: string): number[] | null {
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const parse = (s: string): number[] =>
    s === "" ? [] : s.split(":").map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : -1));
  const head = parse(halves[0] ?? "");
  const tail = halves.length === 2 ? parse(halves[1] ?? "") : [];
  if (head.includes(-1) || tail.includes(-1)) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const fill = halves.length === 2 ? new Array<number>(missing).fill(0) : [];
  return [...head, ...fill, ...tail];
}

/** IPv6 addresses whose low 32 bits embed an IPv4 address ROUTE to IPv4
 * space and must inherit the v4 private-range checks:
 *  · ::/96 v4-compatible — includes "::127.0.0.1" and its hex twin
 *    "::7f00:1" (the URL parser's canonical spelling of the same address);
 *  · 64:ff9b::/96 NAT64 (well-known prefix) — routes to the v4 internet.
 * Returns "a.b.c.d" when such an address is embedded, else null. */
function embeddedV4(hextets: number[]): string | null {
  const low32 = `${hextets[6]! >> 8}.${hextets[6]! & 0xff}.${hextets[7]! >> 8}.${hextets[7]! & 0xff}`;
  if (hextets.slice(0, 5).every((x) => x === 0) && hextets[5] === 0xffff) {
    return low32; // ::ffff:0:0/96 IPv4-mapped
  }
  if (hextets.slice(0, 6).every((x) => x === 0)) return low32; // ::/96 v4-compatible
  if (hextets[0] === 0x64 && hextets[1] === 0xff9b && hextets.slice(2, 6).every((x) => x === 0)) {
    return low32; // 64:ff9b::/96 NAT64
  }
  return null;
}

function isPrivateV6(ip: string): boolean {
  const low = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (low === "::" || low === "::1") return true; // unspecified + loopback
  if (low.startsWith("fe") || low.startsWith("fc") || low.startsWith("fd")) return true; // link-local + ULA
  if (low.startsWith("ff")) return true; // multicast
  const hextets = expandV6(normalizeDottedV6Tail(low));
  if (!hextets) return true; // unparsable = not trusted
  const embedded = embeddedV4(hextets);
  if (embedded) return isPrivateV4(embedded); // v4-compatible / mapped / NAT64
  return false;
}

export function isPrivateAddress(ip: string): boolean {
  return ip.includes(":") ? isPrivateV6(ip) : isPrivateV4(ip);
}

export interface UrlGuardOptions {
  /** Extra allowed hosts (e.g. provider API endpoints). */
  allowHosts?: string[];
}

/** Validate a caller-supplied URL for server-side fetching: http(s) only
 *  and any LITERAL address must be public. Throws with a plain message. */
export function assertSafeOutboundUrl(
  raw: string,
  opts: UrlGuardOptions = {},
): { url: URL; host: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http(s) URLs are allowed");
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if ((opts.allowHosts ?? []).some((h) => host === h.toLowerCase())) {
    return { url, host };
  }
  const isLiteralAddress = /^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(":");
  if (isLiteralAddress && isPrivateAddress(host)) {
    throw new Error("Private network addresses are not allowed");
  }
  return { url, host };
}

import { lookup } from "node:dns/promises";

/** Resolve a hostname and require EVERY address to be public (the app's
 *  own configured origin is exempt — self-hosted LAN installs). Throws on
 *  private resolutions (DNS rebinding into internal ranges). */
export async function resolvePublicHost(host: string): Promise<string[]> {
  const selfHost = (process.env.NEXT_PUBLIC_APP_URL ?? "")
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/:\d+$/, "")
    .replace(/\/.*$/, "");
  if (selfHost && host === selfHost) return [host];
  const res = await lookup(host, { all: true });
  if (res.length === 0) throw new Error("Host does not resolve");
  for (const { address } of res) {
    if (isPrivateAddress(address)) {
      throw new Error("Host resolves to a private address");
    }
  }
  return res.map((r) => r.address);
}

/** One guarded hop: scheme + private-address guard, DNS resolution guard,
 *  manual redirects (the caller re-validates each hop), hard timeout.
 *  A caller-provided AbortSignal is honored alongside the timeout — the
 *  request is aborted when EITHER fires (a client disconnect must not leave
 *  the upstream fetch + socket running). */
export async function fetchGuarded(
  rawUrl: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<Response> {
  const { url, host } = assertSafeOutboundUrl(rawUrl);
  await resolvePublicHost(host);
  const { timeoutMs = 15_000, signal: external, ...rest } = init;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }
  try {
    return await fetch(url, { ...rest, redirect: "manual", signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (external) external.removeEventListener("abort", onExternalAbort);
  }
}

/** Follow at most `maxHops` redirects, re-validating EVERY hop. */
export async function fetchGuardedFollow(
  rawUrl: string,
  init: RequestInit & { timeoutMs?: number; maxHops?: number } = {},
): Promise<Response> {
  let current = rawUrl;
  const maxHops = init.maxHops ?? 3;
  for (let hop = 0; hop <= maxHops; hop++) {
    const res = await fetchGuarded(current, init);
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) return res;
      current = new URL(loc, current).toString();
      continue;
    }
    return res;
  }
  throw new Error("Too many redirects");
}

/** Read a response body up to maxBytes; throws past the cap. Accepts any
 * Response-shaped object (DOM Response, undici Response, …) — only the
 * body reader is used. */
export async function readBodyCapped(
  res: { body?: unknown },
  maxBytes = 2 * 1024 * 1024,
): Promise<Uint8Array> {
  // Loosely typed so both the DOM Response and undici's Response (whose
  // body is ReadableStream<any>) pass structurally.
  const reader = (res.body as ReadableStream<Uint8Array> | null | undefined)?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value?.byteLength ?? 0;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error("Response exceeds the size limit");
    }
    chunks.push(value!);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}
