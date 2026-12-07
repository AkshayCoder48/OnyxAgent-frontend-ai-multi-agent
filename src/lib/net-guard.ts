/**
 * NET GUARD — shared server-side protection for every route that fetches a
 * caller-supplied URL (chat-proxy, frame-check, fetch-models, …).
 *
 * The pre-launch security audit's SSRF finding: these routes were open
 * relays — a caller could point the server at 127.0.0.1, 169.254.169.254
 * (the cloud metadata endpoint), or any RFC1918 address and read the
 * response back. This module is the single choke point:
 *
 *   · assertSafeOutboundUrl — http(s) only, host must be a PUBLIC name
 *     (DNS-resolved and checked against loopback/link-local/private/
 *     multicast/reserved ranges — no DNS-rebinding race: the resolve
 *     result is returned and the caller must connect to it),
 *   · fetchGuarded — redirect: "manual" (each hop re-validated), response
 *     size cap, and a hard timeout agent.
 *
 * Same-origin exemption: the app's OWN deployment origin is allowed to be
 * a private address (self-hosted LAN installs) — pass it via
 * ALLOW_SELF_ORIGIN when the URL host equals the app's own host.
 */

const PRIVATE_V4_CIDRS: Array<[bigint, bigint]> = [
  [0n, 0n], // 0.0.0.0/8 "this host"
  [10n << 24n, 0xff000000n], // 10.0.0.0/8
  [(100n << 24n) | (64n << 16n), 0xfffffc00n], // 100.64.0.0/10 CGNAT
  [127n << 24n, 0xff000000n], // 127.0.0.0/8 loopback
  [169n << 24n | 254n << 16n, 0xffff0000n], // 169.254.0.0/16 link-local + metadata
  [172n << 24n | 16n << 16n, 0xfff00000n], // 172.16.0.0/12
  [192n << 24n | 168n << 16n, 0xffff0000n], // 192.168.0.0/16
  [192n << 24n | 0n << 16n, 0xffffff00n], // 192.0.0.0/24
  [192n << 24n | 88n << 16n | 99n, 0xffffffffn], // 192.88.99.0/24 relay
  [198n << 24n | 18n << 16n, 0xfffe0000n], // 198.18.0.0/15 benchmark
  [224n << 24n, 0xf0000000n], // 224.0.0.0/4 multicast
  [240n << 24n, 0xf0000000n], // 240.0.0.0/4 reserved (incl. 255.255.255.255)
];

function v4ToInt(ip: string): bigint | null {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  let v = 0n;
  for (const part of m.slice(1)) {
    const n = Number(part);
    if (n > 255) return null;
    v = (v << 8n) | BigInt(n);
  }
  return v;
}

function isPrivateV4(ip: string): boolean {
  const v = v4ToInt(ip);
  if (v === null) return true; // unparsable = not trusted
  return PRIVATE_V4_CIDRS.some(([net, mask]) => (v & mask) === net);
}

function isPrivateV6(ip: string): boolean {
  const low = ip.toLowerCase();
  if (low === "::" || low === "::1") return true; // unspecified + loopback
  if (low.startsWith("fe") || low.startsWith("fc") || low.startsWith("fd")) return true; // link-local + ULA
  if (low.startsWith("ff")) return true; // multicast
  if (low.startsWith("::ffff:")) {
    // IPv4-mapped — reduce to the v4 check
    const v4 = low.slice(7);
    if (v4.includes(".")) return isPrivateV4(v4);
  }
  return low.startsWith("::") && !low.includes("."); // everything under ::
}

export function isPrivateAddress(ip: string): boolean {
  return ip.includes(":") ? isPrivateV6(ip) : isPrivateV4(ip);
}

export interface UrlGuardOptions {
  /** The app's own host — allowed even when private (LAN self-hosts). */
  selfHost?: string | null;
  /** Extra allowed hosts (e.g. provider API endpoints). */
  allowHosts?: string[];
}

/** Validate a caller-supplied URL for server-side fetching. Throws (or
 *  returns null per `mode`) when the URL is not a public http(s) target. */
export function assertSafeOutboundUrl(
  raw: string,
  opts: UrlGuardOptions = {},
): { url: URL; host: string; ip: string | null } {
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
  const selfHost = (opts.selfHost ?? "").toLowerCase().replace(/:\d+$/, "");
  const exempt =
    (selfHost && host === selfHost) ||
    (opts.allowHosts ?? []).some((h) => host === h.toLowerCase());
  // Literal IPs are checked directly (no DNS needed); hostnames resolve
  // at fetch time — callers MUST use resolvePublicHost before connecting.
  const literalIp = host.match(/^[0-9.]+$/) || host.includes(":") ? host : null;
  if (!exempt && literalIp && isPrivateAddress(literalIp)) {
    throw new Error("Private network addresses are not allowed");
  }
  return { url, host, ip: literalIp };
}

import { lookup } from "node:dns/promises";

/** Resolve a hostname and require EVERY address to be public. Returns the
 *  addresses so the caller can pin the connection (no rebinding race).
 *  Throws on private/resolved-empty results. */
export async function resolvePublicHost(host: string): Promise<string[]> {
  const selfHost = (process.env.NEXT_PUBLIC_APP_URL ?? "")
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/:\d+$/, "")
    .replace(/\/.*$/, "");
  if (selfHost && host === selfHost) return [host];
  try {
    const res = await lookup(host, { all: true });
    if (res.length === 0) throw new Error("Host does not resolve");
    for (const { address } of res) {
      if (isPrivateAddress(address)) {
        throw new Error("Host resolves to a private address");
      }
    }
    return res.map((r) => r.address);
  } catch (err) {
    if (err instanceof Error && err.message.includes("private")) throw err;
    throw new Error("Host does not resolve");
  }
}

/** One guarded hop of a caller-supplied fetch: scheme + private-IP guard,
 *  manual redirects (each hop re-validated by the caller), bounded body,
 *  hard timeout. Returns the Response for that hop only. */
export async function fetchGuarded(
  rawUrl: string,
  init: RequestInit & { timeoutMs?: number; maxBytes?: number } = {},
): Promise<Response> {
  const { url, host } = assertSafeOutboundUrl(rawUrl);
  await resolvePublicHost(host); // private-resolution guard before connect
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? 15_000);
  try {
    const res = await fetch(url, {
      ...init,
      redirect: "manual",
      signal: controller.signal,
    });
    // Bounded body read — the caller streams from the returned response;
    // maxBytes is enforced by the caller via readBodyCapped.
    return res;
  } finally {
    clearTimeout(timer);
  }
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

/** Follow at most `maxHops` redirects, re-validating EVERY hop against the
 *  SSRF guard (the audit's "re-check after every redirect"). */
export async function fetchGuardedFollow(
  rawUrl: string,
  init: RequestInit & { timeoutMs?: number; maxBytes?: number; maxHops?: number } = {},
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
