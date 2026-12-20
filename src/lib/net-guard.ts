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

function isPrivateV6(ip: string): boolean {
  const low = ip.toLowerCase();
  if (low === "::" || low === "::1") return true; // unspecified + loopback
  if (low.startsWith("fe") || low.startsWith("fc") || low.startsWith("fd")) return true; // link-local + ULA
  if (low.startsWith("ff")) return true; // multicast
  if (low.startsWith("::ffff:") && low.slice(7).includes(".")) {
    return isPrivateV4(low.slice(7)); // IPv4-mapped
  }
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
 *  manual redirects (the caller re-validates each hop), hard timeout. */
export async function fetchGuarded(
  rawUrl: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<Response> {
  const { url, host } = assertSafeOutboundUrl(rawUrl);
  await resolvePublicHost(host);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? 15_000);
  try {
    return await fetch(url, { ...init, redirect: "manual", signal: controller.signal });
  } finally {
    clearTimeout(timer);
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

/** Read a response body up to maxBytes; throws past the cap. */
export async function readBodyCapped(
  res: Response,
  maxBytes = 2 * 1024 * 1024,
): Promise<Uint8Array> {
  const reader = res.body?.getReader();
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
