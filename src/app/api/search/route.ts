// ============================================================================
// UNIFIED SEARCH API (PRD "Replace DDG with Yandex… unify all search api
// with adding type at argument", 2026-12-22).
//
// ONE route, FIVE types, THREE providers:
//   GET /api/search?q=…&type=web|images|reverse_image|videos|suggestions
//
// Provider priority (PRD §5 — exact):
//   1. Yandex — the self-hosted per-sandbox scraper (AkshayCoder48/
//      yandex-scraper fork, running on 127.0.0.1:8000 INSIDE the
//      acquired E2B sandbox; warm-up starts with every sandbox).
//   2. Miklium — first fallback (web / images / videos only).
//   3. DuckDuckGo — FINAL fallback (web / images / videos only).
//
// reverse_image and suggestions are Yandex-only: other providers record
// "unsupported" and are SKIPPED — never a cross-type answer (a request
// for images never returns web rows).
//
// Legacy aliases: the old /api/ddg-search route (removed 2026-12-22)
// used type=image|video — this route accepts image/video/images/videos
// identically so the headless in-sandbox runner and any stored tool
// calls keep working unchanged.
//
// Error contract (pinned by route.test.ts — same as the removed route):
//   - "No results" NEVER surfaces as an error: empty lists come back as
//     HTTP 200 with a friendly `note`.
//   - A backend that fails after its retries also returns HTTP 200 with
//     an empty payload + a friendly "busy" note. NO error blobs in chat.
//   - Raw provider names/bodies stay in the server log; the response's
//     `providers` trace carries machine-readable outcomes (PRD §11).
//
// Egress keys: the caller's BYOK E2B key (decrypted client-side, sent
// per-request as the x-e2b-key header — the same lane the old image/video
// searches used) or the server's E2B_API_KEY behind the server-key gate.
// LangSearch BYOK is retired with the old route (the chain is exactly
// Yandex → Miklium → DuckDuckGo per the PRD).
// ============================================================================

import { NextRequest, NextResponse } from "next/server";
import { extractClientIp } from "@/lib/search/ddg-egress";
import { gateServerEnvKey } from "@/lib/server-key-gate";
import { checkRateLimit, clientIpFrom, tooManyRequests } from "@/lib/rate-limit";
import {
  unifiedSearch,
  UNIFIED_SEARCH_TYPES,
  type UnifiedSearchType,
} from "@/lib/search/unified-search";
import { httpSandboxCacheKey, httpSandboxTarget } from "@/lib/search/yandex-sandbox";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/** Canonicalize the type — accepts the old ddg-search spellings too. */
export function canonicalType(raw: string): UnifiedSearchType | null {
  const v = (raw ?? "").trim().toLowerCase();
  switch (v) {
    case "web":
      return "web";
    case "images":
    case "image":
      return "images";
    case "reverse_image":
    case "reverse-image":
    case "reverse_image_search":
      return "reverse_image";
    case "videos":
    case "video":
      return "videos";
    case "suggestions":
    case "suggestion":
      return "suggestions";
    default:
      return null;
  }
}

/** Absolute origin for the internal /api/sandbox self-call (the yandex
 *  leg). APP_URL wins when parseable; the request's origin otherwise. */
function sandboxOrigin(req: NextRequest): string {
  const appUrl = process.env.APP_URL?.trim();
  if (appUrl) {
    try {
      return new URL(appUrl).origin;
    } catch {
      // malformed APP_URL — fall through
    }
  }
  return req.nextUrl.origin;
}

export async function GET(req: NextRequest) {
  // RATE LIMIT: the route drives upstream engines and (when a key
  // qualifies) sandbox execs — anonymous abuse stays bounded. 30/min/IP.
  {
    const rl = checkRateLimit(`search:${clientIpFrom(req)}`, 30, 60_000);
    if (!rl.ok) return tooManyRequests(rl.retryAfterSec);
  }

  const sp = req.nextUrl.searchParams;
  const query = (sp.get("q") ?? sp.get("query") ?? "").trim();
  const typeRaw = sp.get("type") ?? "web";
  const type = canonicalType(typeRaw);
  const limitRaw = Number.parseInt(sp.get("limit") ?? "10", 10);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 50) : 10;
  const pageRaw = Number.parseInt(sp.get("page") ?? "1", 10);
  const page = Number.isFinite(pageRaw) && pageRaw > 0 ? Math.min(pageRaw, 50) : 1;

  if (!query && type !== "reverse_image") {
    return NextResponse.json({ error: "Query is required" }, { status: 400 });
  }
  if (!type || !UNIFIED_SEARCH_TYPES.includes(type)) {
    return NextResponse.json(
      { error: `Unknown search type "${typeRaw}". Use one of: ${UNIFIED_SEARCH_TYPES.join(", ")}` },
      { status: 400 },
    );
  }

  // Per-type optional parameters (only the ones the underlying endpoint
  // supports — PRD §4 "Do not send unsupported parameters to endpoints").
  const domain = (sp.get("domain") ?? "").trim() || undefined;
  const language = (sp.get("language") ?? "").trim() || undefined;
  const regionRaw2 = Number.parseInt(sp.get("region") ?? sp.get("region_id") ?? "", 10);
  const regionId = Number.isFinite(regionRaw2) && regionRaw2 > 0 ? regionRaw2 : undefined;
  const sortBy = (sp.get("sort_by") ?? "").trim() || undefined;
  const safeRaw = (sp.get("safe_search") ?? "").trim().toLowerCase();
  const safeSearch =
    safeRaw === "true" || safeRaw === "1" || safeRaw === "yes"
      ? true
      : safeRaw === "false" || safeRaw === "0" || safeRaw === "no"
        ? false
        : undefined;
  const imageUrl = (sp.get("image") ?? "").trim() || undefined;
  if (type === "reverse_image" && !imageUrl) {
    return NextResponse.json({ error: "reverse_image search requires an image URL (?image=…)" }, { status: 400 });
  }

  // E2B egress key: BYOK header first, then the GATED server key (same
  // lane the old image/video searches used — no anonymous operator quota).
  // Restored 2026-12-24 follow-up PRD: the x-e2b-key BYOK contract (the
  // migration's "workspace" placeholder literal broke the sandbox egress
  // target wiring entirely).
  const e2bApiKey =
    (req.headers.get("x-e2b-key") ?? "").trim().slice(0, 200) ||
    (process.env.E2B_API_KEY?.trim() && gateServerEnvKey(req).allowed
      ? (process.env.E2B_API_KEY as string).trim()
      : "") ||
    "";

  const clientIp = extractClientIp(req.headers) ?? undefined;

  try {
    const origin = sandboxOrigin(req);
    const result = await unifiedSearch({
      query,
      type,
      limit,
      page,
      domain,
      language,
      regionId,
      sortBy,
      safeSearch,
      imageUrl,
      sandbox: e2bApiKey
        ? {
            cacheKey: httpSandboxCacheKey({ origin, apiKey: e2bApiKey }),
            target: httpSandboxTarget({ origin, apiKey: e2bApiKey }),
          }
        : null,
      clientIp,
    });

    // Response shape: the unified payload + the provider trace. Empty is
    // HTTP 200 with a note — never an error blob (the pinned contract).
    const count = Math.max(
      result.web?.length ?? 0,
      result.images?.length ?? 0,
      result.videos?.length ?? 0,
      result.suggestions?.length ?? 0,
      result.reverse?.pages.length ?? 0,
    );
    return NextResponse.json({
      query,
      type,
      provider: result.provider,
      providers: result.providers,
      count,
      ...(result.web ? { results: result.web } : {}),
      ...(result.images ? { images: result.images } : {}),
      ...(result.videos ? { videos: result.videos } : {}),
      ...(result.suggestions ? { suggestions: result.suggestions } : {}),
      ...(result.reverse ? { reverse: result.reverse } : {}),
      ...(result.note ? { note: result.note } : {}),
    });
  } catch (err) {
    // Last resort (unexpected explosion): sanitized 502 — provider names
    // and raw bodies stay in the server log, never in the chat.
    console.error("[api/search] unexpected failure:", err instanceof Error ? err.message : String(err));
    return NextResponse.json(
      { error: "Search is temporarily unavailable. Please try again in a moment." },
      { status: 502 },
    );
  }
}
