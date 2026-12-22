/**
 * UNIFIED SEARCH — ONE tool, FIVE types, THREE providers (PRD "Replace DDG
 * with Yandex… unify all search api with adding type at argument",
 * 2026-12-22).
 *
 *   type: web          → /search                 (web results)
 *   type: images       → /images/search          (image search)
 *   type: reverse_image→ /images/reverse-search  (search by picture)
 *   type: videos       → /videos/search          (video search)
 *   type: suggestions  → /search/suggestions     (as-you-type suggestions)
 *
 * PROVIDER PRIORITY (PRD §5, exact):
 *   1. Yandex  — the self-hosted per-sandbox scraper (yandex-sandbox.ts).
 *   2. Miklium — first fallback (web, images, videos only).
 *   3. DuckDuckGo — FINAL fallback (web, images, videos only).
 *
 *   Yandex is the ONLY provider that can answer reverse_image and
 *   suggestions — for those types a fallback that does not support them is
 *   recorded as "unsupported" and SKIPPED (never a cross-type answer: a
 *   request for images never returns web rows, PRD §5's critical rule).
 *
 * NORMALIZATION (PRD §6): every provider's rows are mapped to ONE unified
 * schema per type before the chain sees them, so the caller cannot tell
 * (and never needs to care) which provider answered. Missing fields are
 * left null/absent — NEVER fabricated.
 *
 * HONESTY CONTRACTS:
 *   - Empty-but-valid Yandex results on web/images/videos DO fall through
 *     to the next provider (a page of zero hits from a keyword-less query
 *     can still be a served answer on another engine — PRD §5 "evaluate
 *     the response and fallback if appropriate").
 *   - Empty reverse_image / suggestions results are LEGITIMATE final
 *     answers (no match / no suggestions) — never a failure (PRD §5).
 *   - Every provider attempt is recorded in `providers[]` with its real
 *     outcome (served / empty / unsupported / error:<reason>) and duration
 *     — the original error is preserved for diagnosis, never discarded
 *     (PRD §5 "Do not silently discard the original error", §11).
 */

import { searchDDGWeb } from "@/lib/search/ddg-web";
import { searchDDGImages } from "@/lib/search/ddg-images";
import { searchDDGVideos } from "@/lib/search/ddg-videos";
import { searchMikliumImages, searchMikliumVideos, type MikliumImageRow, type MikliumVideoRow } from "@/lib/search/miklium-media";
import type { DDGImageResult } from "@/lib/search/ddg-images";
import type { DDGVideoResult } from "@/lib/search/ddg-videos";
import type { DDGWebResult } from "@/lib/search/ddg-web";
import {
  YANDEX_ENDPOINTS,
  awaitYandexReady,
  buildYandexCallCommand,
  execYandexFetch,
  invalidateYandexWarmState,
  type SandboxExecTarget,
} from "@/lib/search/yandex-sandbox";

// ---------------------------------------------------------------------------
// Unified result schemas (PRD §6 — exact)
// ---------------------------------------------------------------------------

export interface UnifiedWebResult {
  title: string;
  url: string;
  description: string | null;
  source: string;
  date: string | null;
  rank: number;
}

export interface UnifiedImageResult {
  title: string;
  image_url: string;
  thumbnail_url: string;
  source_url: string;
  width: number | null;
  height: number | null;
  /** Provider extras preserved where useful (PRD §6) — never fabricated. */
  file_type?: string | null;
  is_animated?: boolean;
}

export interface UnifiedVideoResult {
  title: string;
  url: string;
  thumbnail_url: string | null;
  /** Seconds (number) — null when the provider gives none/no parse. */
  duration: number | null;
  views: number | null;
  channel: string | null;
  published_at: string | null;
  embed_url: string | null;
}

export interface UnifiedSuggestionResult {
  suggestion: string;
  rank: number;
}

export interface UnifiedReverseImagePage {
  title: string;
  url: string;
  source: string;
  description: string | null;
  thumbnail_url: string | null;
}

export interface UnifiedReverseImageSize {
  image_url: string;
  width: number | null;
  height: number | null;
}

export interface UnifiedReverseImageResult {
  /** Pages on the web holding the picture. */
  pages: UnifiedReverseImagePage[];
  /** Similar pictures Yandex found (URLs). */
  similar_images: Array<{ image_url: string; thumbnail_url: string | null; title: string | null }>;
  /** Yandex's tags for the picture. */
  tags: string[];
  /** Other sizes of the picture that were found. */
  other_sizes: UnifiedReverseImageSize[];
}

/** The five search types (PRD §4 — exact enum). */
export type UnifiedSearchType = "web" | "images" | "reverse_image" | "videos" | "suggestions";

export const UNIFIED_SEARCH_TYPES: readonly UnifiedSearchType[] = [
  "web",
  "images",
  "reverse_image",
  "videos",
  "suggestions",
];

/** One provider attempt — the observability trace (PRD §11). */
export interface ProviderAttempt {
  provider: "yandex" | "miklium" | "ddg";
  outcome: "served" | "empty" | "unsupported" | "error";
  /** Machine-readable reason on error (preserved, never discarded). */
  detail?: string;
  durationMs: number;
}

/** What a unified search returns — type-specific payload + the trace. */
export interface UnifiedSearchResponse {
  type: UnifiedSearchType;
  query: string;
  provider: "yandex" | "miklium" | "ddg" | null;
  /** The provider attempts in order (PRD §11). */
  providers: ProviderAttempt[];
  web?: UnifiedWebResult[];
  images?: UnifiedImageResult[];
  videos?: UnifiedVideoResult[];
  suggestions?: UnifiedSuggestionResult[];
  reverse?: UnifiedReverseImageResult;
  /** Provider said the query legitimately matched nothing. */
  note?: string;
}

// ---------------------------------------------------------------------------
// Yandex raw row shapes (verified live 2026-12-22 + yandex/parsers.py)
// ---------------------------------------------------------------------------

interface YandexWebRow {
  rank?: number;
  title?: string;
  link?: string;
  display_link?: string;
  domain?: string;
  description?: string;
  date?: string;
  language?: string;
  sub_links?: Array<{ title?: string; link?: string }>;
}

interface YandexImageRow {
  rank?: number;
  id?: string;
  title?: string;
  description?: string;
  image?: string;
  width?: number | null;
  height?: number | null;
  file_type?: string | null;
  size_bytes?: number | null;
  thumbnail?: string;
  is_animated?: boolean;
  source?: { domain?: string | null; link?: string | null } | null;
  other_sizes?: Array<{ image?: string; width?: number | null; height?: number | null }>;
}

interface YandexVideoRow {
  rank?: number;
  id?: string;
  title?: string;
  link?: string;
  description?: string;
  host?: { name?: string | null; domain?: string | null };
  channel?: { name?: string; link?: string; is_verified?: boolean } | null;
  duration_seconds?: number | null;
  views?: number | null;
  date?: string | null;
  thumbnail?: string | null;
  embed_link?: string | null;
}

interface YandexSuggestionsRow {
  rank?: number;
  suggestion?: string;
}

interface YandexReversePageRow {
  title?: string;
  link?: string;
  domain?: string | null;
  description?: string;
  thumbnail?: string;
  image?: { link?: string; width?: number | null; height?: number | null } | null;
}

interface YandexSimilarRow {
  id?: string | null;
  title?: string;
  description?: string | null;
  image?: string;
  width?: number | null;
  height?: number | null;
  file_type?: string | null;
  size_bytes?: number | null;
  thumbnail?: string;
  is_animated?: boolean;
  source?: { domain?: string | null; link?: string | null };
  other_sizes?: Array<{ image?: string; width?: number | null; height?: number | null }>;
}

interface YandexReverseRaw {
  image?: string;
  yandex_link?: string | null;
  tags?: Array<string | { text?: string } | null>;
  text?: string | null;
  pages?: YandexReversePageRow[];
  similar_images?: YandexSimilarRow[];
  other_sizes?: Array<{ image?: string; width?: number | null; height?: number | null }>;
}

// ---------------------------------------------------------------------------
// Normalizers — Yandex → unified (PRD §6). Pure, total (never throw), and
// they NEVER fabricate: absent fields become null / drop the row.
// ---------------------------------------------------------------------------

function toInt(v: unknown): number | null {
  const n = typeof v === "string" ? Number.parseInt(v, 10) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : null;
}

function toStr(v: unknown): string {
  return typeof v === "string" ? v : "";
}

export function normalizeYandexWeb(raw: unknown): UnifiedWebResult[] {
  const rows = Array.isArray((raw as { results?: unknown })?.results) ? (raw as { results: unknown[] }).results : [];
  const out: UnifiedWebResult[] = [];
  let rank = 0;
  for (const r of rows) {
    if (!r || typeof r !== "object") continue;
    const row = r as YandexWebRow;
    const url = toStr(row.link);
    const title = toStr(row.title);
    if (!url || !title) continue;
    out.push({
      title,
      url,
      description: row.description ? toStr(row.description) : null,
      source: toStr(row.domain) || toStr(row.display_link),
      date: row.date ? toStr(row.date) : null,
      rank: toInt(row.rank) ?? ++rank,
    });
  }
  return out;
}

export function normalizeYandexImages(raw: unknown): UnifiedImageResult[] {
  const rows = Array.isArray((raw as { images?: unknown })?.images) ? (raw as { images: unknown[] }).images : [];
  const out: UnifiedImageResult[] = [];
  for (const r of rows) {
    if (!r || typeof r !== "object") continue;
    const row = r as YandexImageRow;
    const imageUrl = toStr(row.image);
    if (!imageUrl) continue;
    out.push({
      title: toStr(row.title),
      image_url: imageUrl,
      thumbnail_url: toStr(row.thumbnail) || imageUrl,
      source_url: toStr(row.source?.link),
      width: toInt(row.width),
      height: toInt(row.height),
      ...(row.file_type ? { file_type: row.file_type } : {}),
      ...(typeof row.is_animated === "boolean" ? { is_animated: row.is_animated } : {}),
    });
  }
  return out;
}

export function normalizeYandexVideos(raw: unknown): UnifiedVideoResult[] {
  const rows = Array.isArray((raw as { videos?: unknown })?.videos) ? (raw as { videos: unknown[] }).videos : [];
  const out: UnifiedVideoResult[] = [];
  for (const r of rows) {
    if (!r || typeof r !== "object") continue;
    const row = r as YandexVideoRow;
    const url = toStr(row.link);
    if (!url) continue;
    out.push({
      title: toStr(row.title),
      url,
      thumbnail_url: row.thumbnail ? toStr(row.thumbnail) : null,
      duration: toInt(row.duration_seconds),
      views: toInt(row.views),
      channel: row.channel?.name ? toStr(row.channel.name) : row.host?.name ? toStr(row.host.name) : null,
      published_at: row.date ? toStr(row.date) : null,
      embed_url: row.embed_link ? toStr(row.embed_link) : null,
    });
  }
  return out;
}

export function normalizeYandexSuggestions(raw: unknown): UnifiedSuggestionResult[] {
  const rows = Array.isArray((raw as { suggestions?: unknown })?.suggestions)
    ? (raw as { suggestions: unknown[] }).suggestions
    : [];
  const out: UnifiedSuggestionResult[] = [];
  let rank = 0;
  for (const r of rows) {
    const text =
      typeof r === "string"
        ? r
        : r && typeof r === "object"
          ? toStr((r as YandexSuggestionsRow).suggestion)
          : "";
    if (!text) continue;
    out.push({ suggestion: text, rank: toInt((r as YandexSuggestionsRow)?.rank) ?? ++rank });
  }
  return out;
}

export function normalizeYandexReverse(raw: unknown): UnifiedReverseImageResult {
  const d = (raw ?? {}) as YandexReverseRaw;
  const pages: UnifiedReverseImagePage[] = [];
  for (const p of d.pages ?? []) {
    const url = toStr(p?.link);
    if (!url) continue;
    pages.push({
      title: toStr(p.title),
      url,
      source: toStr(p.domain),
      description: p.description ? toStr(p.description) : null,
      thumbnail_url: p.thumbnail ? toStr(p.thumbnail) : null,
    });
  }
  const similar = (d.similar_images ?? []).map((s) => ({
    image_url: toStr(s?.image),
    thumbnail_url: s?.thumbnail ? toStr(s.thumbnail) : null,
    title: s?.title ? toStr(s.title) : null,
  })).filter((s) => s.image_url);
  const tags = (d.tags ?? [])
    .map((t) => (typeof t === "string" ? t : t && typeof t === "object" ? toStr((t as { text?: string }).text) : ""))
    .filter(Boolean);
  const other_sizes: UnifiedReverseImageSize[] = (d.other_sizes ?? [])
    .map((o) => ({ image_url: toStr(o?.image), width: toInt(o?.width), height: toInt(o?.height) }))
    .filter((o) => o.image_url);
  return { pages, similar_images: similar, tags, other_sizes };
}

// ---------------------------------------------------------------------------
// Fallback-provider adapters (DDG / Miklium rows → unified, PRD §6)
// ---------------------------------------------------------------------------

function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

export function normalizeMediaImageRows(rows: ReadonlyArray<{ title?: string; url?: string; imageUrl?: string; thumbnail?: string; width?: number; height?: number; source?: string }>): UnifiedImageResult[] {
  const out: UnifiedImageResult[] = [];
  for (const r of rows) {
    const imageUrl = toStr(r.imageUrl);
    if (!imageUrl) continue;
    out.push({
      title: toStr(r.title),
      image_url: imageUrl,
      thumbnail_url: toStr(r.thumbnail) || imageUrl,
      source_url: toStr(r.url),
      width: toInt(r.width),
      height: toInt(r.height),
    });
  }
  return out;
}

export function normalizeMediaVideoRows(
  rows: ReadonlyArray<{
    title?: string;
    url?: string;
    videoUrl?: string;
    thumbUrl?: string;
    thumbnail?: string;
    duration?: string;
    viewCount?: string;
    channelTitle?: string;
  }>,
): UnifiedVideoResult[] {
  const out: UnifiedVideoResult[] = [];
  for (const r of rows) {
    const url = toStr(r.url || r.videoUrl);
    if (!url) continue;
    out.push({
      title: toStr(r.title),
      url,
      thumbnail_url: r.thumbUrl || r.thumbnail ? toStr(r.thumbUrl || r.thumbnail) : null,
      duration: parseDurationSeconds(toStr(r.duration)),
      views: parseCount(toStr(r.viewCount)),
      channel: r.channelTitle ? toStr(r.channelTitle) : null,
      published_at: null,
      embed_url: null,
    });
  }
  return out;
}

/** "3:42" / "1:02:03" / "PT3M42S" → seconds; null when unparseable. */
export function parseDurationSeconds(text: string): number | null {
  if (!text) return null;
  const hms = text.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
  if (hms) {
    const h = hms[1] ? Number.parseInt(hms[1], 10) : 0;
    return h * 3600 + Number.parseInt(hms[2]!, 10) * 60 + Number.parseInt(hms[3]!, 10);
  }
  const iso = text.trim().match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
  if (iso && (iso[1] || iso[2] || iso[3])) {
    return (iso[1] ? Number.parseInt(iso[1]!, 10) * 3600 : 0) + (iso[2] ? Number.parseInt(iso[2]!, 10) * 60 : 0) + (iso[3] ? Number.parseInt(iso[3]!, 10) : 0);
  }
  const plain = Number.parseInt(text, 10);
  return Number.isFinite(plain) && /^\d+$/.test(text.trim()) ? plain : null;
}

/** "1.2K" / "3,456" / "12 views" → number; null when unparseable. */
export function parseCount(text: string): number | null {
  if (!text) return null;
  const m = text.replace(/,/g, "").trim().match(/^([\d.]+)\s*([KMB])?\b/i);
  if (!m) return null;
  const base = Number.parseFloat(m[1]!);
  if (!Number.isFinite(base)) return null;
  const mult = m[2] ? { k: 1e3, m: 1e6, b: 1e9 }[m[2].toLowerCase()] ?? 1 : 1;
  return Math.round(base * mult);
}

// ---------------------------------------------------------------------------
// The provider chain (PRD §4 routing + §5 priority + §5 fallback rules)
// ---------------------------------------------------------------------------

/** Per-type provider support matrix (PRD §5 — fallbacks respect the type). */
export const PROVIDER_SUPPORT: Record<UnifiedSearchType, ReadonlySet<"yandex" | "miklium" | "ddg">> = {
  web: new Set(["yandex", "miklium", "ddg"] as const),
  images: new Set(["yandex", "miklium", "ddg"] as const),
  videos: new Set(["yandex", "miklium", "ddg"] as const),
  reverse_image: new Set(["yandex"] as const),
  suggestions: new Set(["yandex"] as const),
};

/** Parameters the chain understands (all optional except query/type). */
export interface UnifiedSearchParams {
  query: string;
  type: UnifiedSearchType;
  limit: number;
  page: number;
  /** Yandex-only knobs (PRD §4 "add optional parameters when supported"). */
  domain?: string;
  language?: string;
  regionId?: number;
  sortBy?: string;
  safeSearch?: boolean;
  /** reverse_image: the direct public image URL. */
  imageUrl?: string;
  /** Egress plumbing for the sandbox-resident Yandex server (yandex-sandbox.ts). */
  sandbox?: {
    cacheKey: string;
    target: SandboxExecTarget;
    /** Budgets (test injection; production defaults live in callYandex). */
    readyBudgetMs?: number;
    pollBudgetMs?: number;
  } | null;
  /** Miklium web-search helper (kept injectable for tests). */
  searchMikliumWeb?: (query: string, limit: number) => Promise<Array<{ title?: string; url?: string; domain?: string; description?: string }>>;
  /** Client IP for the DDG legs (egress semantics unchanged). */
  clientIp?: string;
}

/** Build the Yandex endpoint path + querystring for a search (PRD §4
 *  routing — EXACT endpoint names from the fork, verified live). Never
 *  sends a param the endpoint doesn't support. */
export function buildYandexQuery(
  params: Pick<UnifiedSearchParams, "query" | "type" | "limit" | "page" | "domain" | "language" | "regionId" | "sortBy" | "safeSearch" | "imageUrl">,
): string {
  const q = new URLSearchParams();
  q.set("query", params.query);
  switch (params.type) {
    case "web": {
      if (params.page > 1) q.set("page", String(params.page));
      if (params.domain) q.set("domain", params.domain);
      if (params.regionId) q.set("region", String(params.regionId));
      if (params.sortBy) q.set("sort_by", params.sortBy);
      if (params.safeSearch === true) q.set("safe_search", "true");
      return `${YANDEX_ENDPOINTS.web}?${q.toString()}`;
    }
    case "suggestions": {
      q.set("limit", String(Math.max(1, Math.min(params.limit, 30))));
      if (params.regionId) q.set("region", String(params.regionId));
      if (params.language) q.set("language", params.language);
      return `${YANDEX_ENDPOINTS.suggestions}?${q.toString()}`;
    }
    case "images": {
      if (params.page > 1) q.set("page", String(params.page));
      if (params.safeSearch === true) q.set("safe_search", "true");
      return `${YANDEX_ENDPOINTS.images}?${q.toString()}`;
    }
    case "videos": {
      if (params.page > 1) q.set("page", String(params.page));
      if (params.sortBy) q.set("sort_by", params.sortBy);
      return `${YANDEX_ENDPOINTS.videos}?${q.toString()}`;
    }
    case "reverse_image": {
      if (!params.imageUrl) throw new Error("reverse_image search requires imageUrl");
      q.set("image", params.imageUrl);
      if (params.page > 1) q.set("page", String(params.page));
      return `${YANDEX_ENDPOINTS.reverse_image}?${q.toString()}`;
    }
  }
}

interface YandexCallOutcome {
  ok: boolean;
  status: number;
  json: unknown | null;
  error?: string;
}

/**
 * ONE Yandex call: bounded readiness await → fetch script exec → parse.
 * A dead server mid-life (crashed between calls) triggers ONE bounded
 * re-bootstrap + retry (crash recovery, PRD §3).
 */
async function callYandex(pathAndQuery: string, params: UnifiedSearchParams): Promise<YandexCallOutcome> {
  const sbx = params.sandbox;
  if (!sbx) return { ok: false, status: 0, json: null, error: "no-sandbox" };
  const started = Date.now();
  const ready = () => awaitYandexReady(sbx.cacheKey, sbx.target, sbx.readyBudgetMs ?? 12_000, sbx.pollBudgetMs);
  if (!(await ready())) {
    return { ok: false, status: 0, json: null, error: "server-not-ready" };
  }
  let line = await execYandexFetch(sbx.target, buildYandexCallCommand(pathAndQuery, 70), 80);
  // Crash recovery: the server answered readiness but died / refused now.
  if (!line || line.status === 0) {
    invalidateYandexWarmState(sbx.cacheKey);
    if (!(await ready())) {
      return { ok: false, status: 0, json: null, error: line?.error ? `down-after-restart:${line.error}` : "down-after-restart" };
    }
    line = await execYandexFetch(sbx.target, buildYandexCallCommand(pathAndQuery, 70), 80);
  }
  const durationMs = Date.now() - started;
  if (!line) return { ok: false, status: 0, json: null, error: "no-output" };
  if (line.status === 0) return { ok: false, status: 0, json: null, error: line.error ?? "transport" };
  if (line.status === 404) {
    // Yandex's legitimate "no such thing" (e.g. unreadable reverse-image URL)
    // — an ANSWER, not a provider failure. Body carries the reason.
    let body: unknown = null;
    try {
      body = line.body ? JSON.parse(line.body) : null;
    } catch {
      body = null;
    }
    return { ok: true, status: 404, json: body, error: (body as { error?: string } | null)?.error };
  }
  if (line.status >= 500 || line.status === 400) {
    let detail = "";
    try {
      detail = String((JSON.parse(line.body ?? "{}") as { error?: string }).error ?? "").slice(0, 120);
    } catch {
      detail = `http-${line.status}`;
    }
    return { ok: false, status: line.status, json: null, error: detail || `http-${line.status}` };
  }
  if (line.status !== 200) {
    return { ok: false, status: line.status, json: null, error: `http-${line.status}` };
  }
  try {
    return { ok: true, status: 200, json: JSON.parse(line.body ?? "null"), error: undefined };
  } catch {
    return { ok: false, status: line.status, json: null, error: "bad-json" };
  }
}

/**
 * THE UNIFIED SEARCH. Walks yandex → miklium → ddg (per the type's support
 * matrix), normalizes every answer, and records the full provider trace.
 * Never throws for provider failures — a chain where every leg fails
 * returns provider:null with the honest trace + note.
 */
export async function unifiedSearch(params: UnifiedSearchParams): Promise<UnifiedSearchResponse> {
  const trace: ProviderAttempt[] = [];
  const response: UnifiedSearchResponse = {
    type: params.type,
    query: params.query,
    provider: null,
    providers: trace,
  };
  const support = PROVIDER_SUPPORT[params.type];

  // ---- 1) Yandex (primary — all five types) ----------------------------
  // No sandbox egress (no E2B key on this deployment) → the yandex leg is
  // UNAVAILABLE, not an error: skip it (the trace records nothing — there
  // was no attempt) and the chain starts at Miklium, exactly like the old
  // route's "no E2B key → Miklium answers" contract.
  if (support.has("yandex") && params.sandbox) {
    const started = Date.now();
    try {
      const path = buildYandexQuery(params);
      const outcome = await callYandex(path, params);
      if (outcome.ok && outcome.status === 200) {
        switch (params.type) {
          case "web": {
            const rows = normalizeYandexWeb(outcome.json).slice(0, params.limit);
            response.web = rows;
            if (rows.length > 0) {
              response.provider = "yandex";
              trace.push({ provider: "yandex", outcome: "served", durationMs: Date.now() - started });
              return response;
            }
            trace.push({ provider: "yandex", outcome: "empty", durationMs: Date.now() - started });
            break; // → miklium
          }
          case "images": {
            const rows = normalizeYandexImages(outcome.json).slice(0, params.limit);
            response.images = rows;
            if (rows.length > 0) {
              response.provider = "yandex";
              trace.push({ provider: "yandex", outcome: "served", durationMs: Date.now() - started });
              return response;
            }
            trace.push({ provider: "yandex", outcome: "empty", durationMs: Date.now() - started });
            break;
          }
          case "videos": {
            const rows = normalizeYandexVideos(outcome.json).slice(0, params.limit);
            response.videos = rows;
            if (rows.length > 0) {
              response.provider = "yandex";
              trace.push({ provider: "yandex", outcome: "served", durationMs: Date.now() - started });
              return response;
            }
            trace.push({ provider: "yandex", outcome: "empty", durationMs: Date.now() - started });
            break;
          }
          case "suggestions": {
            // Empty suggestions is a LEGITIMATE final answer (PRD §5).
            const rows = normalizeYandexSuggestions(outcome.json).slice(0, params.limit);
            response.suggestions = rows;
            response.provider = "yandex";
            trace.push({ provider: "yandex", outcome: rows.length ? "served" : "empty", durationMs: Date.now() - started });
            return response;
          }
          case "reverse_image": {
            // Empty / 404 reverse results are LEGITIMATE final answers —
            // an image with no matches is not a broken API (PRD §5).
            const rev = normalizeYandexReverse(outcome.json ?? {});
            response.reverse = rev;
            response.provider = "yandex";
            trace.push({ provider: "yandex", outcome: rev.pages.length || rev.similar_images.length ? "served" : "empty", durationMs: Date.now() - started });
            return response;
          }
        }
      } else if (outcome.status === 404) {
        // A 404 body IS an answer (e.g. unreadable reverse-image link).
        response.reverse = params.type === "reverse_image" ? normalizeYandexReverse({}) : undefined;
        response.note = outcome.error || "Yandex could not read that image link.";
        response.provider = "yandex";
        trace.push({ provider: "yandex", outcome: "served", detail: outcome.error, durationMs: Date.now() - started });
        return response;
      } else {
        trace.push({ provider: "yandex", outcome: "error", detail: outcome.error ?? `http-${outcome.status}`, durationMs: Date.now() - started });
      }
    } catch (err) {
      trace.push({
        provider: "yandex",
        outcome: "error",
        detail: err instanceof Error ? err.message.slice(0, 120) : "unknown",
        durationMs: Date.now() - started,
      });
    }
  }

  // ---- 2) Miklium (first fallback — web / images / videos) -------------
  if (support.has("miklium")) {
    const started = Date.now();
    try {
      if (params.type === "web") {
        const fn = params.searchMikliumWeb ?? searchMikliumWebDefault;
        const rows = await fn(params.query, params.limit);
        const unified = rows
          .filter((r) => r.url)
          .map((r, i) => ({
            title: r.title || domainOf(r.url ?? ""),
            url: r.url ?? "",
            description: r.description ?? null,
            source: r.domain || domainOf(r.url ?? ""),
            date: null,
            rank: i + 1,
          }));
        response.web = unified;
        if (unified.length > 0) {
          response.provider = "miklium";
          trace.push({ provider: "miklium", outcome: "served", durationMs: Date.now() - started });
          return response;
        }
        trace.push({ provider: "miklium", outcome: "empty", durationMs: Date.now() - started });
      } else if (params.type === "images") {
        const rows = await searchMikliumImages(params.query, params.limit);
        const unified = normalizeMediaImageRows(rows).slice(0, params.limit);
        response.images = unified;
        if (unified.length > 0) {
          response.provider = "miklium";
          trace.push({ provider: "miklium", outcome: "served", durationMs: Date.now() - started });
          return response;
        }
        trace.push({ provider: "miklium", outcome: "empty", durationMs: Date.now() - started });
      } else if (params.type === "videos") {
        const rows = await searchMikliumVideos(params.query, params.limit);
        const unified = normalizeMediaVideoRows(rows).slice(0, params.limit);
        response.videos = unified;
        if (unified.length > 0) {
          response.provider = "miklium";
          trace.push({ provider: "miklium", outcome: "served", durationMs: Date.now() - started });
          return response;
        }
        trace.push({ provider: "miklium", outcome: "empty", durationMs: Date.now() - started });
      }
    } catch (err) {
      trace.push({
        provider: "miklium",
        outcome: "error",
        detail: err instanceof Error ? err.message.slice(0, 120) : "unknown",
        durationMs: Date.now() - started,
      });
    }
  } else if (params.type === "reverse_image" || params.type === "suggestions") {
    trace.push({ provider: "miklium", outcome: "unsupported", durationMs: 0 });
  }

  // ---- 3) DuckDuckGo (FINAL fallback — web / images / videos) -----------
  if (support.has("ddg")) {
    const started = Date.now();
    try {
      if (params.type === "web") {
        const rows = await searchDDGWeb(params.query, params.limit, { clientIp: params.clientIp, safeSearch: params.safeSearch });
        const unified: UnifiedWebResult[] = rows
          .filter((r): r is DDGWebResult & { url: string } => !!r.url)
          .map((r, i) => ({
            title: r.title,
            url: r.url,
            description: r.description ?? null,
            source: r.source || r.domain || domainOf(r.url),
            date: null,
            rank: i + 1,
          }));
        response.web = unified;
        if (unified.length > 0) {
          response.provider = "ddg";
          trace.push({ provider: "ddg", outcome: "served", durationMs: Date.now() - started });
          return response;
        }
        trace.push({ provider: "ddg", outcome: "empty", durationMs: Date.now() - started });
      } else if (params.type === "images") {
        const rows = await searchDDGImages(params.query, params.limit, { clientIp: params.clientIp, safeSearch: params.safeSearch });
        const unified = normalizeMediaImageRows(rows as DDGImageResult[]).slice(0, params.limit);
        response.images = unified;
        if (unified.length > 0) {
          response.provider = "ddg";
          trace.push({ provider: "ddg", outcome: "served", durationMs: Date.now() - started });
          return response;
        }
        trace.push({ provider: "ddg", outcome: "empty", durationMs: Date.now() - started });
      } else if (params.type === "videos") {
        const rows = await searchDDGVideos(params.query, params.limit, { clientIp: params.clientIp, safeSearch: params.safeSearch });
        const unified = normalizeMediaVideoRows(rows as DDGVideoResult[]).slice(0, params.limit);
        response.videos = unified;
        if (unified.length > 0) {
          response.provider = "ddg";
          trace.push({ provider: "ddg", outcome: "served", durationMs: Date.now() - started });
          return response;
        }
        trace.push({ provider: "ddg", outcome: "empty", durationMs: Date.now() - started });
      }
    } catch (err) {
      trace.push({
        provider: "ddg",
        outcome: "error",
        detail: err instanceof Error ? err.message.slice(0, 120) : "unknown",
        durationMs: Date.now() - started,
      });
    }
  } else if (params.type === "reverse_image" || params.type === "suggestions") {
    trace.push({ provider: "ddg", outcome: "unsupported", durationMs: 0 });
  }

  // ---- Every compatible provider tried — honest empty/failure ----------
  // The type-keyed array ALWAYS exists (even when no provider answered) so
  // callers can index it without guards.
  if (params.type === "web" && response.web === undefined) response.web = [];
  if (params.type === "images" && response.images === undefined) response.images = [];
  if (params.type === "videos" && response.videos === undefined) response.videos = [];
  if (params.type === "suggestions" && response.suggestions === undefined) response.suggestions = [];
  if (params.type === "reverse_image" && response.reverse === undefined) {
    response.reverse = { pages: [], similar_images: [], tags: [], other_sizes: [] };
  }
  const anyError = trace.some((t) => t.outcome === "error");
  response.note = anyError
    ? `${labelFor(params.type)} could not reach any search provider just now. Please try again in a moment.`
    : `No ${pluralFor(params.type)} found for this query.`;
  return response;
}

function labelFor(type: UnifiedSearchType): string {
  switch (type) {
    case "web": return "Web search";
    case "images": return "Image search";
    case "videos": return "Video search";
    case "reverse_image": return "Reverse image search";
    case "suggestions": return "Search suggestions";
  }
}

function pluralFor(type: UnifiedSearchType): string {
  switch (type) {
    case "web": return "web results";
    case "images": return "images";
    case "videos": return "videos";
    case "reverse_image": return "pages holding that picture";
    case "suggestions": return "suggestions";
  }
}

// Miklium web-search client — moved VERBATIM from the old /api/ddg-search
// route (proven in production since 2026-10-31; same contract, new home).
async function searchMikliumWebDefault(
  query: string,
  limit: number,
): Promise<Array<{ title?: string; url?: string; domain?: string; description?: string }>> {
  const res = await fetch("https://miklium.vercel.app/api/search", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      search: [query],
      type: "default",
      maxSmallSnippets: Math.min(limit, 10),
      maxLargeSnippets: 0,
    }),
    signal: AbortSignal.timeout(9_000),
  });
  const bodyText = await res.text().catch(() => "");
  if (res.status === 404 && /no results/i.test(bodyText)) return [];
  if (/\"error\"\s*:\s*\"[^\"]*no results[^\"]*\"/i.test(bodyText)) return [];
  if (!res.ok) {
    throw new Error(`Miklium web search HTTP ${res.status}: ${bodyText.slice(0, 200) || res.statusText}`);
  }
  let data: { success?: boolean; error?: string; results?: Array<Record<string, unknown>> };
  try {
    data = JSON.parse(bodyText) as typeof data;
  } catch {
    throw new Error("Miklium web search returned invalid JSON");
  }
  if (data && data.success === false) {
    if (data.error && /no results/i.test(String(data.error))) return [];
    throw new Error(`Miklium web search error: ${String(data.error ?? "unknown")}`);
  }
  const byUrl = new Map<string, { title?: string; url?: string; domain?: string; description?: string }>();
  for (const item of data?.results ?? []) {
    const url = String(item.url ?? "");
    if (!url) continue;
    const snippet = String(item.snippet ?? "");
    const existing = byUrl.get(url);
    if (!existing) {
      const domain = domainOf(url);
      byUrl.set(url, { title: domain || url, url, domain, description: snippet });
    } else if (snippet.length > (existing.description?.length ?? 0)) {
      existing.description = snippet;
    }
  }
  return Array.from(byUrl.values()).slice(0, limit);
}
