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
// THE FIX: this route fetches the image SERVER-SIDE (browser-like
// User-Agent + an adaptive Referer ladder, protocol fallback http↔https) and
// streams the bytes back SAME-ORIGIN, so the browser only ever talks to this
// app. The client renders `/api/media-proxy?url=…` (src/lib/media-proxy.ts)
// and gets a cacheable image that no CSP or hotlink rule can break.
//
// HOTLINK LADDER (user report 2026-12-22: "media proxy BLOCKS instead of
// proxying — rule34.xxx images fail through the proxy while direct links
// work"): some hosts do the OPPOSITE of classic hotlink protection — they
// REQUIRE a same-site Referer and 403/serve an HTML anti-bot page to any
// Referer-less request. The ladder tries, per protocol: (1) no Referer,
// (2) a same-site Referer (the target's own origin — what a browser on
// the host's own page sends), (3) an explicit ?ref= page URL when the
// caller supplied one. Only after a body genuinely proves to be an image
// does the relay answer 200.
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

/** Cap how many total upstream fetch attempts one relay may make
 *  (2 protocols × 3 Referer variants = 6 worst case). Defensive only. */
const MAX_FETCH_ATTEMPTS = 6;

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

/** True when the buffered body is provably an image (magic bytes or
 *  image/* content-type). An HTML anti-hotlink page fails here. */
function bodyIsImage(contentType: string, body: Uint8Array): boolean {
  if (contentType.startsWith("image/")) return true;
  const magic = body.subarray(0, 12);
  return (
    (magic[0] === 0xff && magic[1] === 0xd8 && magic[2] === 0xff) || // JPEG
    (magic[0] === 0x89 && magic[1] === 0x50 && magic[2] === 0x4e && magic[3] === 0x47) || // PNG
    (magic[0] === 0x47 && magic[1] === 0x49 && magic[2] === 0x46) || // GIF
    (magic[0] === 0x52 && magic[1] === 0x49 && magic[2] === 0x46 && magic[8] === 0x57 && magic[9] === 0x45) || // WEBP (RIFF....WEBP)
    looksLikeSvg(magic) // "<svg" / "<?xml"
  );
}

/** One upstream fetch (manual redirects, every hop SSRF-revalidated).
 *  Returns the final hop response or throws. `referer` may be undefined
 *  (no Referer header) or a same-site/explicit page URL. */
async function fetchUpstream(
  startUrl: string,
  referer: string | undefined,
): Promise<Response> {
  let current = startUrl;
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
          // Browser-like UA + sec-fetch fingerprint — some hosts 403 the
          // Node default UA or non-image fetch contexts on principle.
          "user-agent": UA,
          accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
          "accept-language": "en-US,en;q=0.9",
          ...(referer
            ? { referer, "sec-fetch-site": "same-site" }
            : { "sec-fetch-site": "cross-site" }),
          "sec-fetch-dest": "image",
          "sec-fetch-mode": "no-cors",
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
  return res ?? new Response(null, { status: 599 });
}

/** Buffer the body with the 12 MB cap BEFORE validating — a lying/streaming
 *  upstream must not OOM the server. `null` body + reason tells the caller
 *  whether to 413 (overflow) or just try the next Referer rung (empty). */
async function bufferCapped(
  upstream: Response,
): Promise<{ ok: true; body: Uint8Array } | { ok: false; reason: "overflow" | "empty" }> {
  const declaredLength = Number(upstream.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BYTES)
    return { ok: false, reason: "overflow" };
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
    if (overflow) return { ok: false, reason: "overflow" };
    body = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      body.set(c, off);
      off += c.byteLength;
    }
  }
  return body.byteLength === 0 ? { ok: false, reason: "empty" } : { ok: true, body };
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

  // Explicit ?ref= page URL (validated http(s)) — the caller's idea of the
  // page the image came from. Used as Referer in the third ladder rung.
  let explicitReferer: string | undefined;
  const rawRef = urlOf(req).searchParams.get("ref");
  if (rawRef) {
    try {
      const refUrl = new URL(rawRef);
      if (refUrl.protocol === "http:" || refUrl.protocol === "https:")
        explicitReferer = refUrl.href;
    } catch {
      // invalid ref — ignored, the ladder still runs
    }
  }

  // Protocol fallback: try the URL as-is, then the mirrored scheme — http
  // thumbs on https-only CDNs (and vice-versa) are common in search data.
  const protocols: string[] = [target.toString()];
  const flipped =
    target.protocol === "http:"
      ? target.toString().replace(/^http:/, "https:")
      : target.toString().replace(/^https:/, "http:");
  if (flipped !== protocols[0]) protocols.push(flipped);

  let lastError = "upstream fetch failed";
  let lastStatus415 = false; // remember "was an image-shaped request but HTML came back"
  let fetches = 0;

  attemptLadder: for (const attemptUrl of protocols) {
    const u = new URL(attemptUrl);
    const sameSiteReferer = `${u.origin}/`;
    // Referer ladder: (1) none — beats classic hotlink protection;
    // (2) same-site — beats hosts that REQUIRE their own Referer
    // (rule34.xxx & friends); (3) explicit ?ref= page when given.
    const referers: Array<string | undefined> = [undefined, sameSiteReferer];
    if (explicitReferer && explicitReferer !== sameSiteReferer)
      referers.push(explicitReferer);
    for (const referer of referers) {
      if (fetches >= MAX_FETCH_ATTEMPTS) break attemptLadder;
      fetches++;
      let res: Response;
      try {
        // MANUAL redirects inside: every hop is re-validated by
        // targetIsSafe — a public host answering 302 → 169.254.169.254 /
        // 10.x is refused at the redirect, not blindly followed.
        res = await fetchUpstream(attemptUrl, referer);
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        break; // network-level failure — next protocol
      }
      if (!res.ok) {
        lastError = `upstream ${res.status}`;
        if ([404, 410, 451].includes(res.status)) break attemptLadder; // definite
        if (res.status === 403) continue; // hotlink/auth — next Referer rung
        break; // other statuses — next protocol
      }
      // OK — but an anti-hotlink host often "answers" 200 with an HTML
      // page; only a provably-image body counts as success.
      const buffered = await bufferCapped(res);
      if (!buffered.ok) {
        if (buffered.reason === "overflow") return errorResponse(413, "image too large.");
        lastError = "empty upstream body";
        continue; // empty body — try the next Referer rung
      }
      const body = buffered.body;
      const contentType = ((res.headers.get("content-type") ?? "").split(";")[0] ?? "").trim().toLowerCase();
      if (!bodyIsImage(contentType, body)) {
        lastError = "upstream answered with a non-image (anti-hotlink?)";
        lastStatus415 = true;
        continue; // HTML block page — next Referer rung often fixes it
      }
      const isImage = contentType.startsWith("image/");
      const headers = new Headers({
        // Unrecognized-but-magic-valid payloads ship as a neutral octet
        // stream (never a spoofable document type), nosniff pinned.
        "content-type": isImage ? contentType : "application/octet-stream",
        "content-length": String(body.byteLength),
        "cache-control": CACHE_TTL,
        "x-content-type-options": "nosniff",
        // Never let the payload act like a document on our origin.
        "content-security-policy": "default-src 'none'; sandbox",
      });
      return new Response(new Uint8Array(body), { status: 200, headers });
    }
  }

  return errorResponse(lastStatus415 ? 415 : 404, lastError);
}

export async function HEAD(req: AnyRequest) {
  return GET(req);
}
