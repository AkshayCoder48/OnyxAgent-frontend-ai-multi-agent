/**
 * Stateless streaming CORS proxy for OpenAI-compatible AI providers.
 *
 * The browser cannot call most AI provider endpoints directly because of CORS
 * (e.g. `failed to fetch`). This route forwards the request server-side and
 * streams the response back, transparently adding permissive CORS headers so
 * the browser is happy.
 *
 * Design constraints:
 *   - NO database, NO auth, NO logging of request bodies.
 *   - The user's API key is passed through from the client (encrypted at rest
 *     on the client side; we only see it in transit to the upstream provider).
 *   - Stateless — every request is self-contained.
 */
import { NextResponse } from "next/server";
import {
  Agent,
  fetch as undiciFetch,
  type Response as UndiciResponse,
} from "undici";
import { lookup as dnsLookup } from "node:dns";
import { isPrivateAddress } from "@/lib/net-guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Vercel-only hint — self-hosted `next start` has NO function timeout, so
// this number only matters when deployed on Vercel. The Hobby plan caps
// Serverless Functions at maxDuration 300 ("must have a maxDuration between
// 1 and 300" — the old 800 broke `vercel deploy`), so 300 is the ceiling
// while still keeping the streaming guard stack (zero-timeout dispatcher
// below) comfortable for max-thinking models.
export const maxDuration = 300;

/**
 * SSRF CONNECT GUARD (2026-12-21 hacker-audit) — dns.lookup wrapper that
 * refuses ANY private/loopback/link-local resolution, pinned into both
 * undici Agents below so EVERY connection the proxy makes (the initial
 * request AND every redirect hop, at CONNECT time — no DNS-rebinding
 * TOCTOU window) is validated.
 *
 * Closes the three holes the old literal-IP-only check missed:
 *   1. hostname bypass — "localhost", "metadata.google.internal",
 *      "127.0.0.1.nip.io" and any DNS name resolving into RFC1918 space
 *      sailed straight through (the code comment even claimed net-guard
 *      covered them — it was never imported);
 *   2. redirect bypass — undici's default redirect:"follow" happily
 *      followed a public host's 30x into 169.254.169.254;
 *   3. DNS rebinding — resolve-then-connect races.
 *
 * The app's own configured origin stays exempt (self-hosted LAN installs
 * legitimately relay to themselves — same rule as net-guard's
 * resolvePublicHost).
 */
const SELF_HOST = (process.env.NEXT_PUBLIC_APP_URL ?? "")
  .toLowerCase()
  .replace(/^https?:\/\//, "")
  .replace(/:\d+$/, "")
  .replace(/\/.*$/, "");

type GuardedLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address?: unknown,
  family?: number,
) => void;

function guardedLookup(
  hostname: string,
  options: { all?: boolean } & Record<string, unknown>,
  callback: GuardedLookupCallback,
): void {
  const wantAll = options?.all === true;
  dnsLookup(
    hostname,
    { ...options, all: true },
    (err, addresses) => {
      if (err) {
        callback(err as NodeJS.ErrnoException);
        return;
      }
      const list = (addresses ?? []) as Array<{ address: string; family: number }>;
      const exempt = !!(SELF_HOST && hostname.toLowerCase() === SELF_HOST);
      if (!exempt) {
        for (const a of list) {
          if (isPrivateAddress(a.address)) {
            const e = new Error(
              `Blocked: ${hostname} resolves to a private network address`,
            ) as NodeJS.ErrnoException;
            e.code = "EACCES";
            callback(e);
            return;
          }
        }
      }
      if (wantAll) callback(null, list);
      else callback(null, list[0]?.address ?? "", list[0]?.family ?? 4);
    },
  );
}

const CONNECT_GUARD = { timeout: 30_000, lookup: guardedLookup } as const;

/**
 * ZERO-TIMEOUT STREAM DISPATCHER — the fix for "Stream read failed on any
 * number below 600s".
 *
 * Node's global fetch is undici, and undici ships DEFAULT dispatcher
 * timeouts that killed long-reasoning streams long before any application
 * logic ran:
 *   - headersTimeout = 300s — kills the request if the provider hasn't sent
 *     response HEADERS within 5 minutes. Max-thinking models legitimately
 *     sit silent for minutes BEFORE the first byte, so healthy streams died
 *     at the ~5-minute mark with a socket-level "Headers Timeout Error".
 *   - bodyTimeout = 300s — kills a response body that stays silent between
 *     chunks for 5 minutes (long silent thinking phases inside a stream).
 * Neither is configurable through fetch() options — they live on the
 * dispatcher — so the fix is an explicit undici Agent with both set to 0:
 * a stream now lives exactly as long as the provider keeps the connection
 * open. Connection ESTABLISHMENT stays bounded (30s) so dead/unreachable
 * hosts still fail fast instead of hanging forever.
 *
 * Module-scoped on purpose: ONE agent (and its connection pool) for the
 * whole process — creating an Agent per request would leak sockets under
 * streaming load.
 */
const STREAM_AGENT = new Agent({
  headersTimeout: 0,
  bodyTimeout: 0,
  connect: CONNECT_GUARD,
});

/**
 * BOUNDED DISPATCHER for the GET leg (catalogs, model lists, web_fetch,
 * skill downloads): the GET lane is used for JSON/metadata requests where
 * an upstream that accepts the connection then goes silent has nothing
 * worth waiting for — headers must land within 60s and the body must keep
 * moving (60s between chunks), or the route answers a 504 so the client's
 * own timeout semantics stay meaningful. Without this, a hung upstream
 * pinned the GET request open forever (self-hosted `next start` has no
 * function timeout) and the CALLER (web_fetch tool, skill installer —
 * none of which pass a signal) hung with it.
 * The POST lane keeps STREAM_AGENT: model streams legitimately sit silent
 * for minutes, and the CLIENT runtime already owns idle-timeout + abort.
 */
const BOUNDED_GET_AGENT = new Agent({
  headersTimeout: 60_000,
  bodyTimeout: 60_000,
  connect: CONNECT_GUARD,
});

/**
 * Headers that we forward from the incoming client request to the upstream
 * AI provider. We always include Authorization + Content-Type, plus any
 * provider-specific hints the client attached (x-oai-*, anthropic-*).
 */
const FORWARDABLE_PREFIXES = ["x-oai-", "anthropic-"] as const;

/**
 * Response headers from the upstream that should pass through to the client
 * alongside the body. These include rate-limit information and model metadata
 * that the client may want to display.
 *
 * `retry-after` is passed through too (HTTP-standard throttle guidance) —
 * without it the runtime's rate-limit ladder re-hit a still-closed window
 * on its own 5s→120s schedule instead of honoring the provider's answer.
 */
const PASSTHROUGH_RESPONSE_PREFIXES = [
  "x-ratelimit-",
  "x-model",
  "x-provider",
] as const;
const PASSTHROUGH_RESPONSE_EXACT = ["retry-after"] as const;

function isForwardableHeader(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower === "authorization") return true;
  if (lower === "content-type") return true;
  return FORWARDABLE_PREFIXES.some((p) => lower.startsWith(p));
}

function isPassthroughResponseHeader(name: string): boolean {
  const lower = name.toLowerCase();
  if (PASSTHROUGH_RESPONSE_EXACT.includes(lower as (typeof PASSTHROUGH_RESPONSE_EXACT)[number])) {
    return true;
  }
  return PASSTHROUGH_RESPONSE_PREFIXES.some((p) =>
    p.endsWith("-") ? lower.startsWith(p) : lower === p,
  );
}

/**
 * Build a CORS preflight / response header set.
 */
function corsHeaders(): Record<string, string> {
  // SAME-ORIGIN ONLY (pre-launch audit 6.2): the wildcard "*" made this
  // proxy callable from ANY website the visitor had open — an attacker
  // page could drive the relay with its own keys. With the app origin
  // pinned, only same-origin pages can use the proxy; deployments that
  // need cross-origin use set NEXT_PUBLIC_APP_URL.
  const origin = process.env.NEXT_PUBLIC_APP_URL?.trim().replace(/\/+$/, "");
  return {
    ...(origin ? { "access-control-allow-origin": origin } : {}),
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers":
      "Content-Type, Authorization, x-target-url, x-oai-*, anthropic-*",
    "access-control-max-age": "86400",
  };
}

/**
 * Validate that the given URL string is an http(s) URL we can safely proxy to.
 * Returns the parsed URL or null if invalid.
 */
function safeParseTargetUrl(raw: string | null): URL | null {
  if (!raw) return null;
  let url: URL | null = null;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return null;
  }
  // SSRF GUARD (pre-launch audit 5.4 + 2026-12-21 hacker-audit): literal
  // private IPs are blocked here; hostnames and every redirect hop are
  // guarded at CONNECT time by the guardedLookup pinned into both undici
  // Agents (see CONNECT_GUARD above) — "localhost",
  // "metadata.google.internal", 30x-into-169.254.169.254 and
  // DNS-rebinding-into-RFC1918 are all refused.
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if ([a, b, Number(m[3]), Number(m[4])].some((p) => p > 255)) return null;
    if (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || // CGNAT
      (a === 169 && b === 254) || // link-local + cloud metadata
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19))
    ) {
      return null;
    }
  } else if (
    host === "::1" || host === "::" || host.startsWith("fe") ||
    host.startsWith("fc") || host.startsWith("fd") || host.startsWith("ff") ||
    host.startsWith("::ffff:")
  ) {
    return null; // IPv6 loopback / link-local / ULA / multicast / v4-mapped
  }
  return url;
}

export async function OPTIONS(): Promise<NextResponse> {
  return new NextResponse(null, {
    status: 204,
    headers: corsHeaders(),
  });
}

// GET proxy — used for fetching the SkillsMP catalog and other GET APIs that
// don't support CORS. The target URL is passed in the x-target-url header.
export async function GET(
  request: Request,
): Promise<NextResponse | Response> {
  // Try header first, then ?url= query param as fallback.
  let targetUrl = safeParseTargetUrl(request.headers.get("x-target-url"));
  if (!targetUrl) {
    const urlParam = new URL(request.url).searchParams.get("url");
    if (urlParam) {
      targetUrl = safeParseTargetUrl(urlParam);
    }
  }
  if (!targetUrl) {
    return NextResponse.json(
      { error: "Missing or invalid target URL. Pass via x-target-url header or ?url= query param." },
      { status: 400, headers: corsHeaders() },
    );
  }

  // RATE LIMIT (pre-launch audit 6.1): 60 relayed GETs per IP per minute —
  // the proxy must never become a free scraping / amplification relay.
  {
    const { checkRateLimit, clientIpFrom, tooManyRequests } = await import("@/lib/rate-limit");
    const rl = checkRateLimit(`chat-proxy-get:${clientIpFrom(request)}`, 60, 60_000);
    if (!rl.ok) return tooManyRequests(rl.retryAfterSec);
  }

  const forwardHeaders: Record<string, string> = {
    Accept: "application/json, text/plain, */*",
  };

  const authHeader = request.headers.get("authorization");
  if (authHeader) {
    forwardHeaders["authorization"] = authHeader;
  }

  let upstream: UndiciResponse;
  try {
    // BOUNDED_GET_AGENT (see above): GET lanes are metadata/JSON — bounded
    // headers + body timeouts, so a silent upstream can never hang the
    // route (and its callers) forever.
    upstream = await undiciFetch(targetUrl.toString(), {
      method: "GET",
      headers: forwardHeaders,
      dispatcher: BOUNDED_GET_AGENT,
    });
  } catch (err: unknown) {
    const isTimeout =
      err instanceof Error &&
      (/timeout/i.test(err.message) || err.name === "TimeoutError");
    const message = err instanceof Error ? err.message : "Unknown network error";
    return NextResponse.json(
      {
        error: isTimeout
          ? `Upstream did not respond within the 60s limit: ${message}`
          : `Failed to reach upstream: ${message}`,
      },
      { status: isTimeout ? 504 : 502, headers: corsHeaders() },
    );
  }

  const responseHeaders: Record<string, string> = {
    ...corsHeaders(),
    "content-type": upstream.headers.get("content-type") ?? "application/json",
    "cache-control": "no-store",
  };

  // Bounded + error-handled body read (2026-12-21 bug-hunt): a raw
  // un-caught upstream.text() 500s the route on a mid-read body timeout
  // and buffers an unbounded body into memory.
  let text: string;
  try {
    const { readBodyCapped } = await import("@/lib/net-guard");
    const bytes = await readBodyCapped(upstream, 2 * 1024 * 1024);
    text = new TextDecoder().decode(bytes);
  } catch (readErr) {
    const message = readErr instanceof Error ? readErr.message : "body read failed";
    return NextResponse.json(
      { error: `Failed to read upstream response: ${message}` },
      { status: 502, headers: corsHeaders() },
    );
  }
  return new NextResponse(text, {
    status: upstream.status,
    headers: responseHeaders,
  });
}

export async function POST(
  request: Request,
): Promise<NextResponse | Response> {
  // RATE LIMIT (2026-12-21 bug-hunt): the GET lane is limited (60/min) but
  // the POST relay — an anonymous fetch to any public http(s) target with
  // the response streamed back — was not. Same per-IP limit as GET.
  {
    const { checkRateLimit, clientIpFrom, tooManyRequests } = await import("@/lib/rate-limit");
    const rl = checkRateLimit(`chat-proxy-post:${clientIpFrom(request)}`, 60, 60_000);
    if (!rl.ok) return tooManyRequests(rl.retryAfterSec);
  }

  // Read the raw body as text — we never inspect or log it. Capped at 4 MB:
  // a hostile/oversized body must not be buffered whole into memory
  // (the platform's own body limit is often far larger).
  const declaredLen = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLen) && declaredLen > 4 * 1024 * 1024) {
    return NextResponse.json(
      { error: "Request body too large." },
      { status: 413, headers: corsHeaders() },
    );
  }
  let body: string;
  try {
    body = await request.text();
    if (body.length > 4 * 1024 * 1024) {
      return NextResponse.json(
        { error: "Request body too large." },
        { status: 413, headers: corsHeaders() },
      );
    }
  } catch {
    return NextResponse.json(
      { error: "Failed to read request body." },
      { status: 400, headers: corsHeaders() },
    );
  }

  // Try in order: ?url= query param → x-target-url header.
  // (?url= is primary — Vercel can't strip query params)
  const urlObj = new URL(request.url);
  let targetUrl = safeParseTargetUrl(urlObj.searchParams.get("url"));
  if (!targetUrl) {
    targetUrl = safeParseTargetUrl(request.headers.get("x-target-url"));
  }
  if (!targetUrl) {
    return NextResponse.json(
      {
        error:
          "Missing or invalid target URL. Must be an http(s) URL passed via ?url= query param or x-target-url header.",
      },
      { status: 400, headers: corsHeaders() },
    );
  }

  // ALWAYS strip _targetUrl from the body if present — it's an internal field
  // that must never reach the upstream AI provider (causes "Unsupported parameter" errors).
  try {
    const parsed = JSON.parse(body) as { _targetUrl?: string };
    if (parsed._targetUrl) {
      delete parsed._targetUrl;
      body = JSON.stringify(parsed);
    }
  } catch {
    // body is not JSON — skip
  }

  // Build the forward headers. We only forward what's explicitly allow-listed
  // to avoid leaking internal headers (and to avoid breaking upstream with
  // browser-added headers like `origin`/`referer`).
  const forwardHeaders: Record<string, string> = {
    "content-type": "application/json",
    // Explicitly tell the upstream we want streaming — some providers
    // (FreeGPT/freeaixyz4all) check this header to decide whether to
    // stream or buffer the entire response.
    "accept": "text/event-stream",
  };

  const authHeader = request.headers.get("authorization");
  if (authHeader) {
    forwardHeaders["authorization"] = authHeader;
  }

  for (const [name, value] of request.headers.entries()) {
    if (isForwardableHeader(name) && name.toLowerCase() !== "content-type") {
      forwardHeaders[name.toLowerCase()] = value;
    }
  }

  // Accept header is already set to text/event-stream above.
  // Don't override it with the q=0.9 fallback — some providers
  // check for exact "text/event-stream" to enable streaming.

  let upstream: UndiciResponse;
  try {
    // STREAM_AGENT (see above): headersTimeout/bodyTimeout are BOTH 0 —
    // undici's 300s defaults were killing silent max-thinking streams at
    // the ~5-minute mark ("Stream read failed on any number below 600s").
    upstream = await undiciFetch(targetUrl.toString(), {
      method: "POST",
      headers: forwardHeaders,
      body,
      // `duplex: "half"` is required by undici when a request body is
      // present and a no-op otherwise. undici's own RequestInit types
      // include `duplex`, so no @ts-expect-error is needed here (the old
      // directive applied to the GLOBAL fetch's DOM-lib types).
      duplex: "half",
      // CRITICAL: Prevent Node's undici from buffering the upstream response.
      // Without this, undici reads the entire response into memory before
      // making it available to `upstream.body.getReader()`. This is the
      // equivalent of `curl -N` (no-buffer) — we want each chunk flushed
      // to the client the moment it arrives from the upstream provider.
      cache: "no-store",
      dispatcher: STREAM_AGENT,
    });
  } catch (err: unknown) {
    if (err instanceof Error && err.name === "AbortError") {
      return NextResponse.json(
        { error: "Client aborted the request." },
        { status: 499, headers: corsHeaders() },
      );
    }
    const message =
      err instanceof Error ? err.message : "Unknown network error";
    return NextResponse.json(
      { error: `Failed to reach upstream AI provider: ${message}` },
      { status: 502, headers: corsHeaders() },
    );
  }

  // ---- Error response: pass upstream content-type so clients can parse it ----
  if (!upstream.ok || !upstream.body) {
    const upstreamContentType =
      upstream.headers.get("content-type") ?? "application/json";

    const responseHeaders: Record<string, string> = {
      ...corsHeaders(),
      "content-type": upstreamContentType,
      "cache-control": "no-store",
    };

    // Pass through rate-limit headers even on errors so clients can back off.
    for (const [name, value] of upstream.headers.entries()) {
      if (isPassthroughResponseHeader(name)) {
        responseHeaders[name.toLowerCase()] = value;
      }
    }

    const errorBody = await upstream.text().catch(() => "");
    return new NextResponse(errorBody || null, {
      status: upstream.status,
      headers: responseHeaders,
    });
  }

  // ---- Success: stream the response body straight through ----
  const responseHeaders: Record<string, string> = {
    ...corsHeaders(),
    "content-type":
      upstream.headers.get("content-type") ??
      "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    // CRITICAL: Tell Vercel's edge/Node proxy to NOT buffer the response.
    // Without this, Vercel buffers the entire SSE stream and delivers it
    // all at once — killing the real-time streaming experience.
    "x-vercel-no-buffering": "1",
    "x-accel-buffering": "no",
  };

  // Pass through rate-limit + model metadata headers.
  for (const [name, value] of upstream.headers.entries()) {
    if (isPassthroughResponseHeader(name)) {
      responseHeaders[name.toLowerCase()] = value;
    }
  }

  // CRITICAL: Use an identity TransformStream to force immediate flushing.
  // Without this, Node's response pipeline may buffer chunks (like curl
  // without -N). The TransformStream passes each chunk through unchanged
  // but forces the readable side to be "pull-based" — each chunk is
  // flushed to the client the moment it arrives from the upstream.
  const passthrough = new TransformStream({
    transform(chunk, controller) {
      // Pass chunk through immediately — no buffering, no delay.
      controller.enqueue(chunk);
    },
    flush(controller) {
      controller.terminate();
    },
  });

  // undici's types declare `body` as node:stream/web's ReadableStream while
  // lib.dom's TransformStream / NextResponse expect the DOM ReadableStream —
  // in Node they are the SAME WHATWG class at runtime, so bridge the two
  // declaration worlds with one cast.
  const upstreamBody = upstream.body as ReadableStream<Uint8Array> | null;
  const streamedBody = upstreamBody?.pipeThrough(passthrough);

  return new NextResponse(streamedBody, {
    status: upstream.status,
    headers: responseHeaders,
  });
}
