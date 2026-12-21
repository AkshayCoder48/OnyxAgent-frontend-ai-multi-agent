// ============================================================================
// Media Proxy — same-origin relay for remote image thumbnails.
//
// WHY (user bug report 2026-12-20: "Some images of image and video search
// aren't visible… I think cors issue"): image/video search results come back
// with raw third-party image URLs (DDG thumbnails, Bing OIP thumbs, direct
// host images). Loading them straight from the browser fails three ways:
//
//   1. MIXED CONTENT — http:// thumbnails (e.g.
//      http://ancensored.com/files/images/vthumbs/….jpg) are blocked outright
//      when the app is served over https (and the app's CSP `img-src` only
//      allows https:, so even plain-http dev installs drop them silently).
//   2. HOTLINK PROTECTION — many hosts 403 any request whose Referer is
//      another site (the chat app's origin).
//   3. DEAD/HOSTILE HOSTS — some result thumbnails 404 or take forever,
//      which previously rendered a torn-image icon mid-carousel.
//
// THE FIX: this route fetches the image SERVER-SIDE (no Referer, a
// browser-like User-Agent, protocol fallback http↔https) and streams the
// bytes back SAME-ORIGIN, so the browser only ever talks to this app. The
// client renders `/api/media-proxy?url=…` (src/lib/media-proxy.ts) and gets
// a cacheable image that no CSP or hotlink rule can break.
//
// SAFETY (it must not become an open proxy):
//   - GET/HEAD only; http/https targets only.
//   - SSRF guard: hostname must resolve to PUBLIC addresses (DNS-checked)
//     — localhost, RFC1918 ranges, link-local, and the cloud metadata
//     endpoints are refused. Numeric-IP literals are checked directly.
//   - Response must be image/* or carry image magic bytes (SVG served as an
//     octet payload with nosniff — never text/html, which would let a third
//     party host scripts on our origin).
//   - Size cap (12 MB) + 12 s timeout + per-IP rate limit.
// ============================================================================

import { NextRequest } from "next/server";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { checkRateLimit, clientIpFrom, tooManyRequests } from "@/lib/rate-limit";
import { isPrivateAddress } from "@/lib/net-guard";

// `req.url` (not req.nextUrl) so the handler works under test harnesses that
// pass a plain Request — behavior is identical in production.
type AnyRequest = NextRequest | Request;

function urlOf(req: AnyRequest): URL {
  return new URL(req.url);
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BYTES = 12 * 1024 * 1024; // 12 MB — a thumbnail, not a disk.
const FETCH_TIMEOUT_MS = 12_000;
const CACHE_TTL = "public, max-age=86400, s-maxage=604800"; // 1d browser / 7d CDN.
const MAX_URL_LENGTH = 2048;

/** A browser-ish UA: some CDNs 403 the Node default UA on principle. */
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/**
 * SSRF guard — every address the hostname resolves to must be public.
 * Numeric literals skip DNS. Returns false when in doubt (fail closed).
 */
async function targetIsSafe(hostname: string): Promise<boolean> {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  // Literal localhost names never hit DNS — a resolver (or a hosts override)
  // must not be able to launder loopback into a public answer.
  if (host === "localhost" || host.endsWith(".localhost")) return false;
  if (host.endsWith(".internal") || host.endsWith(".local") || host === "metadata.google.internal")
    return false;
  if (isIP(host)) return !isPrivateAddress(host);
  try {
    const records = await lookup(host, { all: true, verbatim: true });
    if (records.length === 0) return false;
    return records.every((r) => !isPrivateAddress(r.address));
  } catch {
    return false; // NXDOMAIN / resolver failure — refuse.
  }
}

/**
 * A tiny transparent 1×1 PNG for dead upstreams — clients get a real image
 * byte stream (no torn-image icon), rendering as an empty muted tile the
 * onError handler or the placeholder below can replace.
 */
const PLACEHOLDER_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYGD4DwABBAEAX+i2AwAAAABJRU5ErkJggg==",
  "base64",
);

function errorResponse(status: number, message: string): Response {
  if (status === 404) {
    return new Response(new Uint8Array(PLACEHOLDER_PNG), {
      status: 200,
      headers: {
        "content-type": "image/png",
        "cache-control": "public, max-age=60",
        "x-media-proxy": "upstream-missing",
      },
    });
  }
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "content-type": "application/json", "x-media-proxy": message },
  });
}

function looksLikeSvg(prefix: Uint8Array): boolean {
  try {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(prefix);
    const t = text.trimStart();
    return t.startsWith("<svg") || t.startsWith("<?xml");
  } catch {
    return false;
  }
}

export async function GET(req: AnyRequest) {
  // Per-IP rate limit — 90 images / minute covers a search page bursting.
  const ip = clientIpFrom(req);
  const limit = checkRateLimit(`media-proxy:${ip}`, 90, 60_000);
  if (!limit.ok) return tooManyRequests(limit.retryAfterSec);

  const raw = urlOf(req).searchParams.get("url");
  if (!raw) return errorResponse(400, "Missing url parameter.");
  if (raw.length > MAX_URL_LENGTH) return errorResponse(414, "url too long.");

  let target: URL;
  try {
    target = new URL(raw);
  } catch {
    return errorResponse(400, "Invalid url.");
  }
  if (target.protocol !== "http:" && target.protocol !== "https:")
    return errorResponse(400, "Only http(s) images can be proxied.");

  if (!(await targetIsSafe(target.hostname)))
    return errorResponse(403, "Refusing to proxy private or unresolvable hosts.");

  // Protocol fallback: try the URL as-is, then the mirrored scheme — http
  // thumbs on https-only CDNs (and vice-versa) are common in search data.
  const attempts: string[] = [target.toString()];
  const flipped =
    target.protocol === "http:"
      ? target.toString().replace(/^http:/, "https:")
      : target.toString().replace(/^https:/, "http:");
  if (flipped !== attempts[0]) attempts.push(flipped);

  let upstream: Response | null = null;
  let lastError = "upstream fetch failed";
  for (const attempt of attempts) {
    try {
      // MANUAL redirects: every hop is re-validated by targetIsSafe — a
      // public host answering 302 → 169.254.169.254 / 10.x is refused at
      // the redirect, not blindly followed (redirect:"follow" would).
      let current = attempt;
      let res: Response | null = null;
      for (let hop = 0; hop <= 3; hop++) {
        const hopUrl = new URL(current);
        if (!(await targetIsSafe(hopUrl.hostname)))
          throw new Error("redirect to a private host");
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
        try {
          res = await fetch(current, {
            method: "GET",
            redirect: "manual",
            signal: controller.signal,
            headers: {
              // NO Referer by design (hotlink protection passes when absent),
              // and a browser-like UA so CDNs don't 403 the Node default.
              "user-agent": UA,
              accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
              "accept-language": "en-US,en;q=0.9",
            },
          });
        } finally {
          clearTimeout(timer);
        }
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers.get("location");
          if (!loc) break; // malformed redirect — fall through to the !ok path
          current = new URL(loc, current).toString();
          continue;
        }
        break;
      }
      if (!res) continue;
      if (res.ok) {
        upstream = res;
        break;
      }
      lastError = `upstream ${res.status}`;
      // A definite answer (403/404/410) — the other protocol won't save us.
      if ([403, 404, 410, 451].includes(res.status)) break;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  if (!upstream || !upstream.ok) return errorResponse(404, lastError);

  const contentType = ((upstream.headers.get("content-type") ?? "").split(";")[0] ?? "").trim().toLowerCase();
  // Size cap BEFORE buffering: a lying/streaming upstream must not be able
  // to OOM the server by streaming gigabytes before the cap is applied.
  const declaredLength = Number(upstream.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BYTES)
    return errorResponse(413, "image too large.");
  let body: Uint8Array;
  const reader = upstream.body?.getReader();
  if (!reader) {
    body = new Uint8Array(await upstream.arrayBuffer());
  } else {
    const chunks: Uint8Array[] = [];
    let total = 0;
    let overflow = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value?.byteLength ?? 0;
      if (total > MAX_BYTES) {
        overflow = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value!);
    }
    if (overflow) return errorResponse(413, "image too large.");
    body = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      body.set(c, off);
      off += c.byteLength;
    }
  }
  if (body.byteLength === 0) return errorResponse(404, "empty upstream body");

  const isImage = contentType.startsWith("image/");
  if (!isImage) {
    // Some hosts omit content-type on valid images — sniff magic bytes
    // instead of trusting a text/html default blindly.
    const magic = body.subarray(0, 12);
    const looksImage =
      (magic[0] === 0xff && magic[1] === 0xd8 && magic[2] === 0xff) || // JPEG
      (magic[0] === 0x89 && magic[1] === 0x50 && magic[2] === 0x4e && magic[3] === 0x47) || // PNG
      (magic[0] === 0x47 && magic[1] === 0x49 && magic[2] === 0x46) || // GIF
      (magic[0] === 0x52 && magic[1] === 0x49 && magic[2] === 0x46 && magic[8] === 0x57 && magic[9] === 0x45) || // WEBP (RIFF....WEBP)
      looksLikeSvg(magic); // "<svg" / "<?xml"
    if (!looksImage) return errorResponse(415, "Not an image.");
  }

  const headers = new Headers({
    // Unrecognized-but-magic-valid payloads ship as a neutral octet stream
    // (never a spoofable document type), nosniff pinned.
    "content-type": isImage ? contentType : "application/octet-stream",
    "content-length": String(body.byteLength),
    "cache-control": CACHE_TTL,
    "x-content-type-options": "nosniff",
    // Never let the payload act like a document on our origin.
    "content-security-policy": "default-src 'none'; sandbox",
  });
  return new Response(new Uint8Array(body), { status: 200, headers });
}

export async function HEAD(req: AnyRequest) {
  return GET(req);
}
