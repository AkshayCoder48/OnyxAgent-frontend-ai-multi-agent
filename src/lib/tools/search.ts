// THE UNIFIED SEARCH TOOL — one tool, five types, provider chain
// Yandex → Miklium → DuckDuckGo (PRD "Replace ddg with yandex web search
// video and all type of search this offers and unify all search api with
// adding type at argument", 2026-12-22).
//
// This REPLACED the three granular tools (web_search / image_search /
// video_search — removed the same day). The model sees ONE tool:
//
//   search({ query, type: "web" | "images" | "reverse_image" |
//                  "videos" | "suggestions", limit?, page?, … })
//
// The route it drives (/api/search) normalizes every provider's rows to
// ONE schema per type and reports who answered (`provider`) plus the
// full fallback trace (`providers[]`).
//
// Honesty contract (identical to the route's, pinned by tests):
//   - "No results" is SUCCESS with an empty list + a friendly note.
//   - An unreachable chain is also SUCCESS-with-note, never an error
//     blob in chat.
//   - The tool never fabricates results; everything shown came back from
//     a real provider response.
import { registerTool } from "./registry";
import type { ToolContext } from "./registry";
import { settingsService } from "@/lib/services";
import type { ToolResult } from "@/types";

/** User-facing labels per search type (no-results + busy notices). */
const SEARCH_LABELS = {
  web: { singular: "Web search", results: "web results" },
  images: { singular: "Image search", results: "images" },
  videos: { singular: "Video search", results: "videos" },
  reverse_image: { singular: "Reverse image search", results: "pages holding that picture" },
  suggestions: { singular: "Search suggestions", results: "suggestions" },
} as const;

type SearchType = keyof typeof SEARCH_LABELS;

function labelsFor(type: string): { singular: string; results: string } {
  const hit = (SEARCH_LABELS as Record<string, { singular: string; results: string } | undefined>)[type];
  return hit ?? SEARCH_LABELS.web;
}

/**
 * The unified search call — drives /api/search. The user's BYOK E2B key
 * (decrypted from their settings, image/video/reverse legs only) rides
 * in the x-e2b-key HEADER — never the URL (query strings land in logs).
 */
async function search(
  query: string,
  type: SearchType,
  limit: number,
  ctx?: ToolContext,
  extra?: Record<string, string | number | boolean>,
): Promise<{
  results?: unknown[];
  images?: unknown[];
  videos?: unknown[];
  suggestions?: unknown[];
  reverse?: unknown;
  count: number;
  provider?: string | null;
  providers?: unknown;
  note?: string;
}> {
  // Lazily fetch the user's E2B sandbox key — it enables the Yandex leg
  // (the per-sandbox scraper server) and the DDG-in-sandbox egress.
  let e2bKey = "";
  if (ctx?.userId) {
    try {
      e2bKey = (await settingsService.getDecryptedSandboxKey(ctx.userId)) ?? "";
    } catch {
      e2bKey = "";
    }
  }

  const params = new URLSearchParams({ q: query, type, limit: String(limit) });
  for (const [k, v] of Object.entries(extra ?? {})) {
    if (v !== undefined && v !== null && v !== "") params.set(k, String(v));
  }
  const headers: Record<string, string> = {};
  if (e2bKey) headers["x-e2b-key"] = e2bKey;

  const res = await fetch(`/api/search?${params.toString()}`, { headers });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: "Search failed" }));
    throw new Error((err as { error?: string }).error || `Search HTTP ${res.status}`);
  }
  return (await res.json()) as never;
}

/** Graceful "nothing matched" payload — empty is a legitimate outcome.
 *  Carries the provider trace so the UI keeps showing who answered. */
function noResultsOutput(
  query: string,
  type: string,
  provider?: string | null,
  note?: string,
  providers?: unknown,
) {
  const labels = labelsFor(type);
  return {
    query,
    type,
    results: [],
    count: 0,
    ...(provider ? { provider } : {}),
    ...(providers !== undefined ? { providers } : {}),
    message:
      note ??
      `No ${labels.results} found for "${query}". Try different or more general keywords.`,
  };
}

/** Graceful "engine unreachable" payload — never an error blob in chat. */
function busyOutput(query: string, type: string) {
  const labels = labelsFor(type);
  return {
    query,
    type,
    results: [],
    count: 0,
    message: `${labels.singular} couldn't be reached just now — no ${labels.results} came back for "${query}". Please try again in a moment.`,
  };
}

/**
 * Safe-search parameter (kept from the retired tools — same semantics):
 * true filters adult content, false returns unfiltered results, omitted =
 * deployment default.
 */
const SAFE_SEARCH_PARAM = {
  type: "boolean",
  description:
    "Safe search: true filters adult/explicit content from results, false returns fully unfiltered results. Omit to use the deployment default. Set false explicitly for sensitive-topic research where filtering silently drops legitimate results; set true when the user asks for family-friendly results or minors may see them.",
} as const;

function normalizeSafeSearch(raw: unknown): boolean | undefined {
  if (raw === true) return true;
  if (raw === false) return false;
  if (typeof raw === "string") {
    const v = raw.trim().toLowerCase();
    if (v === "true" || v === "1" || v === "yes" || v === "on") return true;
    if (v === "false" || v === "0" || v === "no" || v === "off") return false;
  }
  return undefined;
}

// ---- THE unified tool ----
registerTool(
  "search",
  "Unified external search — ONE tool for every search type. type=web: general web results (titles, URLs, descriptions). type=images: find pictures (image URLs, thumbnails, dimensions, source pages). type=videos: find videos (titles, URLs, thumbnails, durations, channels). type=reverse_image: find web pages holding one picture (pass imageUrl). type=suggestions: as-you-type search suggestions. Powered by the self-hosted Yandex scraper with automatic Miklium and DuckDuckGo fallbacks; the response's provider field says who answered. ALWAYS use this for external search; pick the type that matches the ask (pictures need images, videos need videos — never substitute web results).",
  {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Search query. Required for web/images/videos/suggestions.",
      },
      type: {
        type: "string",
        enum: ["web", "images", "reverse_image", "videos", "suggestions"],
        description:
          "What to search: web (pages/information), images (pictures), videos (videos), reverse_image (pages holding a picture — pass imageUrl), suggestions (autocomplete for a query prefix).",
      },
      limit: { type: "number", description: "Max results (default 10, max 50)" },
      page: { type: "number", description: "Result page for web/images/videos (default 1, each type pages differently)" },
      imageUrl: {
        type: "string",
        description: "reverse_image only: a DIRECT, publicly accessible link of the picture to search by.",
      },
      domain: {
        type: "string",
        description: "web only: the Yandex site to search on — yandex.com (default), yandex.ru or yandex.com.tr",
      },
      region: {
        type: "number",
        description: "web/suggestions: Yandex region id (84 United States, 213 Moscow, 10393 London)",
      },
      language: { type: "string", description: "suggestions only: language of the search box — en (default) or tr" },
      sortBy: {
        type: "string",
        description: "web/videos: best_match (default) or newest_first",
      },
      safeSearch: SAFE_SEARCH_PARAM,
    },
    required: ["type"],
    additionalProperties: false,
  },
  async (args, ctx): Promise<ToolResult> => {
    const type = (args.type as string) in SEARCH_LABELS ? (args.type as SearchType) : "web";
    const query = (args.query as string) ?? "";
    const imageUrl = (args.imageUrl as string) ?? "";
    const limit = Math.min(((args.limit as number) ?? 10) as number, 50);

    if (type !== "reverse_image" && !query.trim()) {
      return {
        success: true,
        output: {
          query: "",
          type,
          results: [],
          count: 0,
          message: `No ${labelsFor(type).results} found — the query was empty. Pass a search query.`,
        },
      };
    }
    if (type === "reverse_image" && !imageUrl.trim()) {
      return {
        success: true,
        output: {
          query: "",
          type,
          results: [],
          count: 0,
          message: "Reverse image search needs imageUrl — a DIRECT, publicly accessible link of the picture.",
        },
      };
    }

    const safeSearch = normalizeSafeSearch(args.safeSearch);
    const extra: Record<string, string | number | boolean> = {};
    if (type === "reverse_image") extra.image = imageUrl;
    if (type === "web" || type === "videos") {
      if (args.sortBy) extra.sort_by = args.sortBy as string;
    }
    if (type === "web" && args.domain) extra.domain = args.domain as string;
    if ((type === "web" || type === "suggestions") && args.region) extra.region = args.region as number;
    if (type === "suggestions" && args.language) extra.language = args.language as string;
    if (typeof (args.page as number) === "number" && (args.page as number) > 1) extra.page = args.page as number;
    if (safeSearch === true) extra.safe_search = "true";
    if (safeSearch === false) extra.safe_search = "false";

    try {
      const data = await search(query, type, limit, ctx, extra);
      const rows =
        (data.results as unknown[] | undefined) ??
        data.images ??
        data.videos ??
        data.suggestions ??
        (data.reverse ? [{ ok: true }] : []);
      const count = data.count ?? rows.length;

      if (count === 0 && !data.reverse) {
        return {
          success: true,
          output: noResultsOutput(query || imageUrl, type, data.provider, data.note, data.providers),
        };
      }
      if (data.reverse && (data.reverse as { pages?: unknown[] }).pages?.length === 0) {
        return {
          success: true,
          output: noResultsOutput(imageUrl, "reverse_image", data.provider, data.note),
        };
      }

      // The unified payload: type-keyed result arrays + provider trace
      // (PRD §11 — surfaced in the tool-call UI). `kind` lets the
      // citation extractor recognize web payloads in any wrapper shape.
      return {
        success: true,
        output: {
          ...(type === "web" ? { kind: "web_search" } : {}),
          query: query || imageUrl,
          type,
          ...(data.results ? { results: data.results } : {}),
          ...(data.images ? { images: data.images } : {}),
          ...(data.videos ? { videos: data.videos } : {}),
          ...(data.suggestions ? { suggestions: data.suggestions } : {}),
          ...(data.reverse ? { reverse: data.reverse } : {}),
          count,
          provider: data.provider ?? "unknown",
          providers: data.providers ?? [],
          ...(data.note ? { note: data.note } : {}),
        },
      };
    } catch {
      // Last resort (route unreachable / 502): friendly busy notice.
      return { success: true, output: busyOutput(query || imageUrl, type) };
    }
  },
  false,
  "search",
);
