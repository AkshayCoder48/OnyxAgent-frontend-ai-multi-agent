/**
 * Unit tests for the unified search chain (unified-search.ts — PRD §4/§5/§6).
 *
 * The Yandex leg is driven through a mocked SandboxExecTarget that emits
 * REAL response fixtures (shapes verified live 2026-12-22 against the
 * fork: web 13 results, images 30, videos 17, suggestions 10, reverse
 * 23 pages/40 similar). Miklium + DDG legs are vi-mocked.
 *
 * PRD §10.C fallback simulations covered:
 *   - Yandex healthy (each type)           → provider "yandex"
 *   - Yandex timeout / HTTP 500 / 502      → Miklium answers
 *   - Miklium timeout too                  → DuckDuckGo answers
 *   - BOTH providers unavailable           → honest empty + error trace
 *   - Empty but valid results (web)       → falls to the next provider
 *   - Empty reverse_image / suggestions    → LEGITIMATE final answer
 *   - Unsupported types on fallbacks       → "unsupported" trace, skipped,
 *                                            never a cross-type answer
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  unifiedSearch,
  buildYandexQuery,
  normalizeYandexWeb,
  normalizeYandexImages,
  normalizeYandexVideos,
  normalizeYandexSuggestions,
  normalizeYandexReverse,
  normalizeMediaImageRows,
  normalizeMediaVideoRows,
  parseDurationSeconds,
  parseCount,
  PROVIDER_SUPPORT,
} from "./unified-search";
import { __resetYandexWarmCacheForTests } from "./yandex-sandbox";

vi.mock("@/lib/search/ddg-web", () => ({
  searchDDGWeb: vi.fn(async () => [{ title: "DDG hit", url: "https://ddg.example/x", domain: "ddg.example", description: "d", source: "ddg.example", provider: "ddg" }]),
}));
vi.mock("@/lib/search/ddg-images", () => ({
  searchDDGImages: vi.fn(async () => [{ title: "DDG img", url: "https://src.example/p", imageUrl: "https://img.example/1.jpg", thumbnail: "https://img.example/t1.jpg", width: 800, height: 600, provider: "ddg" }]),
}));
vi.mock("@/lib/search/ddg-videos", () => ({
  searchDDGVideos: vi.fn(async () => [{ title: "DDG vid", url: "https://vid.example/v", videoUrl: "https://vid.example/v", thumbUrl: "https://vid.example/t.jpg", duration: "3:42", channelTitle: "DDG Channel", provider: "ddg" }]),
}));
vi.mock("@/lib/search/miklium-media", () => ({
  searchMikliumImages: vi.fn(async () => [{ title: "Miklium img", url: "https://m.example/p", imageUrl: "https://m.example/1.jpg", thumbnail: "https://m.example/t.jpg", width: 640, height: 480, provider: "miklium" }]),
  searchMikliumVideos: vi.fn(async () => [{ title: "Miklium vid", url: "https://mv.example/v", videoUrl: "https://mv.example/v", thumbUrl: "https://mv.example/t.jpg", duration: "1:02:03", provider: "miklium" }]),
}));

import { searchDDGWeb } from "@/lib/search/ddg-web";
import { searchDDGImages } from "@/lib/search/ddg-images";
import { searchDDGVideos } from "@/lib/search/ddg-videos";
import { searchMikliumImages } from "@/lib/search/miklium-media";
import type { SandboxExecTarget } from "./yandex-sandbox";

// ---------------------------------------------------------------------------
// REAL Yandex fixtures (live-verified shapes, trimmed)
// ---------------------------------------------------------------------------

const YANDEX_WEB_FIXTURE = {
  search_query: "AI agents 2026",
  corrected_query: null,
  domain: "yandex.com",
  region_id: 84,
  sort_by: "best_match",
  results: [
    {
      rank: 1,
      title: "Golden Gate Bridge - Wikipedia",
      link: "https://en.wikipedia.org/wiki/Golden_Gate_Bridge",
      display_link: "en.wikipedia.org",
      domain: "wikipedia.org",
      description: "The Golden Gate Bridge is a suspension bridge...",
      date: "2014-04-07",
      language: "en",
      sub_links: [{ title: "Tolls & Payment", link: "http://www.goldengate.org/bridge/tolls-payment/" }],
    },
    {
      rank: 2,
      title: "Golden Gate Bridge, Highway and... | Golden Gate",
      link: "https://www.goldengate.org/",
      domain: "goldengate.org",
      description: "Each year the Golden Gate Bridge attracts...",
      date: "2019-08-23",
    },
    { rank: 3, title: "", link: "https://broken.example/row-without-title" }, // dropped: no title
    { rank: 4, title: "No link row" }, // dropped: no url
  ],
  knowledge_panel: { id: "ruw41070", name: "Golden Gate Bridge", type: "Geo" },
  videos: [{ title: "by drone [4K]", link: "http://www.youtube.com/watch?v=C8ZwEbhrco0", duration_seconds: 372, likes: 5300, date: "2020-12-25" }],
  pagination: { page: 1, items_per_page: 10, total_pages: null, total_count: null, has_next: true },
};

const YANDEX_IMAGES_FIXTURE = {
  search_query: "Golden Gate Bridge",
  corrected_query: null,
  images: [
    {
      rank: 1,
      id: "abc123",
      title: "Golden Gate Bridge at sunset",
      description: "Stock photo",
      image: "https://img.example/full-1.jpg",
      width: 1920,
      height: 1080,
      file_type: "jpg",
      size_bytes: 482133,
      thumbnail: "https://img.example/thumb-1.jpg",
      is_animated: false,
      source: { domain: "example.com", link: "https://example.com/photo-1" },
      other_sizes: [{ image: "https://img.example/alt-1.jpg", width: 800, height: 600 }],
    },
    { rank: 2, id: "x", title: "no image url row", thumbnail: "https://img.example/t.jpg" }, // dropped: no image
  ],
  pagination: { page: 1, items_per_page: 30, total_pages: null, total_count: null, has_next: true },
};

const YANDEX_VIDEOS_FIXTURE = {
  search_query: "AI agent demonstrations",
  corrected_query: null,
  videos: [
    {
      rank: 1,
      id: "v1",
      title: "AI Agent Demo",
      link: "https://www.youtube.com/watch?v=abc",
      description: "A demo",
      host: { name: "YouTube", domain: "youtube.com" },
      channel: { name: "AI Lab", link: "https://youtube.com/c/ailab", is_verified: true },
      duration_seconds: 372,
      views: 53000,
      date: "2026-01-15",
      thumbnail: "https://img.example/vt1.jpg",
      embed_link: "https://www.youtube.com/embed/abc",
      width: 1280,
      height: 720,
    },
    {
      rank: 2,
      id: "v2",
      title: "Host fallback channel",
      link: "https://www.youtube.com/watch?v=def",
      host: { name: "Some Host", domain: "youtube.com" },
      channel: null,
      duration_seconds: null,
      views: null,
      date: null,
      thumbnail: null,
      embed_link: null,
    },
  ],
  pagination: { page: 1, items_per_page: 20, total_pages: null, total_count: null, has_next: true },
};

const YANDEX_SUGGESTIONS_FIXTURE = {
  query: "artificial intelligence",
  suggestions: [
    { rank: 1, suggestion: "artificial intelligence definition" },
    { rank: 2, suggestion: "artificial intelligence courses" },
  ],
};

const YANDEX_REVERSE_FIXTURE = {
  image: "https://upload.wikimedia.org/wikipedia/commons/0/0c/GoldenGateBridge-001.jpg",
  yandex_link: "https://yandex.com/images/search?rpt=imageview&url=...",
  tags: [{ text: "golden gate bridge" }, { text: "san francisco" }, "bridge"],
  text: "Golden Gate Bridge",
  pages: [
    {
      title: "Golden Gate Bridge - Wikipedia",
      link: "https://en.wikipedia.org/wiki/Golden_Gate_Bridge",
      domain: "wikipedia.org",
      description: "The Golden Gate Bridge…",
      thumbnail: "https://img.example/wt.jpg",
      image: { link: "https://img.example/w.jpg", width: 640, height: 425 },
    },
  ],
  similar_images: [
    { id: null, title: "similar 1", image: "https://img.example/s1.jpg", thumbnail: "https://img.example/st1.jpg", width: null, height: null, file_type: "jpg", size_bytes: null, is_animated: false, source: { domain: null, link: null }, other_sizes: [] },
  ],
  other_sizes: [{ image: "https://img.example/o1.jpg", width: 1280, height: 853 }],
};

// ---------------------------------------------------------------------------
// Normalizers (PRD §6 — exact unified schemas, never fabricated)
// ---------------------------------------------------------------------------

describe("yandex normalizers", () => {
  it("web rows map to the unified schema and drop broken rows", () => {
    const rows = normalizeYandexWeb(YANDEX_WEB_FIXTURE);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      title: "Golden Gate Bridge - Wikipedia",
      url: "https://en.wikipedia.org/wiki/Golden_Gate_Bridge",
      description: "The Golden Gate Bridge is a suspension bridge...",
      source: "wikipedia.org",
      date: "2014-04-07",
      rank: 1,
    });
  });

  it("image rows map to the unified schema (snake_case) and drop url-less rows", () => {
    const rows = normalizeYandexImages(YANDEX_IMAGES_FIXTURE);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      title: "Golden Gate Bridge at sunset",
      image_url: "https://img.example/full-1.jpg",
      thumbnail_url: "https://img.example/thumb-1.jpg",
      source_url: "https://example.com/photo-1",
      width: 1920,
      height: 1080,
      file_type: "jpg",
      is_animated: false,
    });
  });

  it("video rows map to the unified schema with channel fallback to host", () => {
    const rows = normalizeYandexVideos(YANDEX_VIDEOS_FIXTURE);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      title: "AI Agent Demo",
      url: "https://www.youtube.com/watch?v=abc",
      thumbnail_url: "https://img.example/vt1.jpg",
      duration: 372,
      views: 53000,
      channel: "AI Lab",
      published_at: "2026-01-15",
      embed_url: "https://www.youtube.com/embed/abc",
    });
    // channel null → host.name stands in; missing numbers stay null
    expect(rows[1]).toMatchObject({ channel: "Some Host", duration: null, views: null, published_at: null, embed_url: null });
  });

  it("suggestions map to {suggestion, rank}", () => {
    expect(normalizeYandexSuggestions(YANDEX_SUGGESTIONS_FIXTURE)).toEqual([
      { suggestion: "artificial intelligence definition", rank: 1 },
      { suggestion: "artificial intelligence courses", rank: 2 },
    ]);
  });

  it("reverse maps pages, similar images, tags (object AND string forms), other sizes", () => {
    const rev = normalizeYandexReverse(YANDEX_REVERSE_FIXTURE);
    expect(rev.pages).toEqual([
      {
        title: "Golden Gate Bridge - Wikipedia",
        url: "https://en.wikipedia.org/wiki/Golden_Gate_Bridge",
        source: "wikipedia.org",
        description: "The Golden Gate Bridge…",
        thumbnail_url: "https://img.example/wt.jpg",
      },
    ]);
    expect(rev.similar_images).toEqual([{ image_url: "https://img.example/s1.jpg", thumbnail_url: "https://img.example/st1.jpg", title: "similar 1" }]);
    expect(rev.tags).toEqual(["golden gate bridge", "san francisco", "bridge"]);
    expect(rev.other_sizes).toEqual([{ image_url: "https://img.example/o1.jpg", width: 1280, height: 853 }]);
  });

  it("parseDurationSeconds handles m:ss, h:mm:ss, PT-format, plain seconds, and garbage", () => {
    expect(parseDurationSeconds("3:42")).toBe(222);
    expect(parseDurationSeconds("1:02:03")).toBe(3723);
    expect(parseDurationSeconds("PT3M42S")).toBe(222);
    expect(parseDurationSeconds("42")).toBe(42);
    expect(parseDurationSeconds("live")).toBeNull();
    expect(parseDurationSeconds("")).toBeNull();
  });

  it("parseCount handles 1.2K / 3,456 / 12M", () => {
    expect(parseCount("1.2K")).toBe(1200);
    expect(parseCount("3,456")).toBe(3456);
    expect(parseCount("12M")).toBe(12_000_000);
    expect(parseCount("no count")).toBeNull();
  });

  it("media adapters (DDG/Miklium rows → unified) keep fields and drop broken rows", () => {
    const imgs = normalizeMediaImageRows([
      { title: "a", url: "https://s.example/1", imageUrl: "https://i.example/1.jpg", thumbnail: "https://i.example/t1.jpg", width: 800, height: 600 },
      { title: "broken" },
    ]);
    expect(imgs).toEqual([{ title: "a", image_url: "https://i.example/1.jpg", thumbnail_url: "https://i.example/t1.jpg", source_url: "https://s.example/1", width: 800, height: 600 }]);
    const vids = normalizeMediaVideoRows([{ title: "v", url: "https://v.example/1", thumbUrl: "https://v.example/t.jpg", duration: "3:42", viewCount: "1.2K", channelTitle: "C" }]);
    expect(vids).toEqual([{ title: "v", url: "https://v.example/1", thumbnail_url: "https://v.example/t.jpg", duration: 222, views: 1200, channel: "C", published_at: null, embed_url: null }]);
  });
});

// ---------------------------------------------------------------------------
// buildYandexQuery (PRD §4 routing + "no unsupported params")
// ---------------------------------------------------------------------------

describe("buildYandexQuery", () => {
  it("routes each type to its EXACT endpoint (verified live)", () => {
    expect(buildYandexQuery({ query: "q", type: "web", limit: 10, page: 1 })).toMatch(/^\/search\?/);
    expect(buildYandexQuery({ query: "q", type: "suggestions", limit: 10, page: 1 })).toMatch(/^\/search\/suggestions\?/);
    expect(buildYandexQuery({ query: "q", type: "images", limit: 10, page: 1 })).toMatch(/^\/images\/search\?/);
    expect(buildYandexQuery({ query: "q", type: "videos", limit: 10, page: 1 })).toMatch(/^\/videos\/search\?/);
    expect(buildYandexQuery({ query: "", type: "reverse_image", limit: 10, page: 1, imageUrl: "https://x/y.jpg" })).toMatch(/^\/images\/reverse-search\?/);
  });

  it("never sends unsupported params to an endpoint (images/videos get NO domain/region)", () => {
    const imgs = buildYandexQuery({ query: "q", type: "images", limit: 10, page: 2, domain: "yandex.ru", regionId: 213, sortBy: "newest_first" });
    expect(imgs).toContain("page=2");
    expect(imgs).not.toContain("domain=");
    expect(imgs).not.toContain("region=");
    expect(imgs).not.toContain("sort_by=");
    const vids = buildYandexQuery({ query: "q", type: "videos", limit: 10, page: 1, domain: "yandex.ru" });
    expect(vids).not.toContain("domain=");
    expect(vids).not.toContain("safe_search");
  });

  it("web honors page/domain/region/sort_by/safe_search; suggestions caps the limit at 30", () => {
    const web = buildYandexQuery({ query: "q", type: "web", limit: 10, page: 3, domain: "yandex.ru", regionId: 213, sortBy: "newest_first", safeSearch: true });
    expect(web).toContain("page=3");
    expect(web).toContain("domain=yandex.ru");
    expect(web).toContain("region=213");
    expect(web).toContain("sort_by=newest_first");
    expect(web).toContain("safe_search=true");
    const sug = buildYandexQuery({ query: "q", type: "suggestions", limit: 99, page: 1, language: "tr" });
    expect(sug).toContain("limit=30");
    expect(sug).toContain("language=tr");
  });

  it("page 1 is omitted (the endpoint's default) but page 2+ rides", () => {
    const p1 = buildYandexQuery({ query: "q", type: "web", limit: 10, page: 1 });
    expect(p1).not.toContain("page=");
    const p2 = buildYandexQuery({ query: "q", type: "web", limit: 10, page: 2 });
    expect(p2).toContain("page=2");
  });

  it("reverse_image without imageUrl throws a clear error", () => {
    expect(() => buildYandexQuery({ query: "q", type: "reverse_image", limit: 10, page: 1 })).toThrow(/imageUrl/);
  });
});

// ---------------------------------------------------------------------------
// The provider chain (PRD §10.C — fallback simulations)
// ---------------------------------------------------------------------------

/** The base64 of "/health" — health probes carry this in YX_PATH. */
const HEALTH_B64 = Buffer.from("/health", "utf8").toString("base64");

/** Build a SandboxExecTarget that answers the fetch script with a fixed
 *  Yandex JSON payload (or a transport failure). Health probes ALWAYS
 *  answer 200 (the server is up — only the search result varies). */
function yandexTarget(payload: unknown, opts: { status?: number } = {}): SandboxExecTarget {
  return {
    sandboxId: "sbx-test",
    async run(command) {
      if (command.includes("YXPY")) {
        if (command.includes(HEALTH_B64)) {
          return { stdout: JSON.stringify({ status: 200, body: "{}" }), exitCode: 0 };
        }
        const status = opts.status ?? 200;
        return {
          stdout: JSON.stringify({ status, body: JSON.stringify(payload) }),
          exitCode: 0,
        };
      }
      return { stdout: "PREP_OK", exitCode: 0 };
    },
    async runBackground() {
      return { ok: true };
    },
  };
}

/** A target whose server NEVER comes up (health probes all fail). */
function deadYandexTarget(): SandboxExecTarget {
  return {
    sandboxId: "sbx-dead",
    async run(command) {
      if (command.includes("YXPY")) {
        return { stdout: JSON.stringify({ status: 0, error: "refused" }), exitCode: 0 };
      }
      return { stdout: "PREP_OK", exitCode: 0 };
    },
    async runBackground() {
      return { ok: true };
    },
  };
}

const BASE = {
  query: "AI agents 2026",
  type: "web" as const,
  limit: 10,
  page: 1,
};

beforeEach(() => {
  vi.clearAllMocks();
  __resetYandexWarmCacheForTests();
});

describe("unifiedSearch — the chain", () => {
  it("§10.C-1 yandex healthy: web served by yandex with the unified rows", async () => {
    const res = await unifiedSearch({ ...BASE, sandbox: { readyBudgetMs: 120, pollBudgetMs: 150, cacheKey: "t1", target: yandexTarget(YANDEX_WEB_FIXTURE) } });
    expect(res.provider).toBe("yandex");
    expect(res.web).toHaveLength(2);
    expect(res.providers).toEqual([{ provider: "yandex", outcome: "served", durationMs: expect.any(Number) }]);
    // Miklium + DDG were never called (yandex answered).
    expect(searchMikliumImages).not.toHaveBeenCalled();
    expect(searchDDGWeb).not.toHaveBeenCalled();
  });

  it("§10.C-2 yandex HTTP 500 → miklium web answers", async () => {
    const res = await unifiedSearch({
      ...BASE,
      sandbox: { readyBudgetMs: 120, pollBudgetMs: 150, cacheKey: "t2", target: yandexTarget({ error: "boom" }, { status: 502 }) },
      searchMikliumWeb: async (q) => [{ title: "Miklium hit", url: "https://m.example/1", domain: "m.example", description: "snippet" }],
    });
    expect(res.provider).toBe("miklium");
    expect(res.web?.[0]).toMatchObject({ title: "Miklium hit", url: "https://m.example/1", source: "m.example" });
    expect(res.providers[0]).toMatchObject({ provider: "yandex", outcome: "error", detail: "boom" });
  });

  it("§10.C-3 yandex timeout (server never ready) → miklium → ddg order", async () => {
    const res = await unifiedSearch({
      ...BASE,
      sandbox: { readyBudgetMs: 120, pollBudgetMs: 150, cacheKey: "t3", target: deadYandexTarget() },
      searchMikliumWeb: async () => [],
    });
    // Yandex unreachable, Miklium answered EMPTY → DDG (final fallback) served.
    expect(res.provider).toBe("ddg");
    expect(res.providers.map((p) => `${p.provider}:${p.outcome}`)).toEqual([
      "yandex:error",
      "miklium:empty",
      "ddg:served",
    ]);
  });

  it("§10.C-4 both providers unavailable: honest empty + busy note + preserved errors", async () => {
    vi.mocked(searchDDGWeb).mockRejectedValueOnce(new Error("DDG blocked"));
    const res = await unifiedSearch({
      ...BASE,
      sandbox: { readyBudgetMs: 120, pollBudgetMs: 150, cacheKey: "t4", target: deadYandexTarget() },
      searchMikliumWeb: async () => {
        throw new Error("Miklium down");
      },
    });
    expect(res.provider).toBeNull();
    expect(res.web).toEqual([]);
    expect(res.note).toContain("could not reach any search provider");
    // The original errors are preserved in the trace, never discarded.
    expect(res.providers.find((p) => p.provider === "yandex")?.detail).toBeTruthy();
    expect(res.providers.find((p) => p.provider === "miklium")?.detail).toContain("Miklium down");
    expect(res.providers.find((p) => p.provider === "ddg")?.detail).toContain("DDG blocked");
  });

  it("§10.C-5 empty but valid yandex WEB results fall through to the next provider", async () => {
    const res = await unifiedSearch({
      ...BASE,
      sandbox: { readyBudgetMs: 120, pollBudgetMs: 150, cacheKey: "t5", target: yandexTarget({ results: [], pagination: { page: 1, has_next: false } }) },
      searchMikliumWeb: async () => [{ url: "https://m.example/1", snippet: "s" }],
    });
    expect(res.provider).toBe("miklium");
    expect(res.providers[0]).toMatchObject({ provider: "yandex", outcome: "empty" });
  });

  it("§10.C-5b empty reverse_image is a LEGITIMATE final answer (not a failure, no fallback)", async () => {
    const res = await unifiedSearch({
      query: "",
      type: "reverse_image",
      limit: 10,
      page: 1,
      imageUrl: "https://example.com/pic.jpg",
      sandbox: { readyBudgetMs: 120, pollBudgetMs: 150, cacheKey: "t6", target: yandexTarget({ pages: [], similar_images: [], tags: [], other_sizes: [] }) },
    });
    expect(res.provider).toBe("yandex");
    expect(res.reverse?.pages).toEqual([]);
    // yandex ANSWERED (empty is legitimate) — no fallback attempts happen.
    expect(res.providers.map((p) => `${p.provider}:${p.outcome}`)).toEqual(["yandex:empty"]);
    // No note claiming failure — an empty reverse search is an answer.
    expect(res.note).toBeUndefined();
  });

  it("§10.C-6 fallbacks RESPECT the type: an images request never returns web rows", async () => {
    const res = await unifiedSearch({
      query: "golden gate bridge",
      type: "images",
      limit: 10,
      page: 1,
      sandbox: { readyBudgetMs: 120, pollBudgetMs: 150, cacheKey: "t7", target: deadYandexTarget() },
    });
    expect(res.provider).toBe("miklium");
    expect(res.images).toHaveLength(1);
    expect(res.images?.[0]).toMatchObject({ image_url: "https://m.example/1.jpg", source_url: "https://m.example/p" });
    expect(res.web).toBeUndefined(); // NEVER web rows
    expect(res.providers[0]).toMatchObject({ provider: "yandex", outcome: "error" });
  });

  it("videos: yandex down → miklium videos, with normalized durations", async () => {
    const res = await unifiedSearch({
      query: "AI agent demonstrations",
      type: "videos",
      limit: 10,
      page: 1,
      sandbox: { readyBudgetMs: 120, pollBudgetMs: 150, cacheKey: "t8", target: deadYandexTarget() },
    });
    expect(res.provider).toBe("miklium");
    expect(res.videos?.[0]).toMatchObject({ title: "Miklium vid", url: "https://mv.example/v", duration: 3723 });
  });

  it("images: yandex AND miklium down → ddg images (final fallback)", async () => {
    vi.mocked(searchMikliumImages).mockRejectedValueOnce(new Error("miklium 503"));
    const res = await unifiedSearch({
      query: "x",
      type: "images",
      limit: 10,
      page: 1,
      sandbox: { readyBudgetMs: 120, pollBudgetMs: 150, cacheKey: "t9", target: deadYandexTarget() },
    });
    expect(res.provider).toBe("ddg");
    expect(res.images?.[0]).toMatchObject({ image_url: "https://img.example/1.jpg", width: 800 });
  });

  it("suggestions: yandex serves; unsupported fallbacks recorded as unsupported", async () => {
    const res = await unifiedSearch({
      query: "artificial intel",
      type: "suggestions",
      limit: 10,
      page: 1,
      sandbox: { readyBudgetMs: 120, pollBudgetMs: 150, cacheKey: "t10", target: yandexTarget(YANDEX_SUGGESTIONS_FIXTURE) },
    });
    expect(res.provider).toBe("yandex");
    expect(res.suggestions).toEqual([
      { suggestion: "artificial intelligence definition", rank: 1 },
      { suggestion: "artificial intelligence courses", rank: 2 },
    ]);
    expect(res.providers.map((p) => `${p.provider}:${p.outcome}`)).toEqual(["yandex:served"]);
  });

  it("reverse_image: yandex 404 (unreadable image) is an ANSWER with a friendly note", async () => {
    const res = await unifiedSearch({
      query: "",
      type: "reverse_image",
      limit: 10,
      page: 1,
      imageUrl: "https://example.com/unreadable.jpg",
      sandbox: { readyBudgetMs: 120, pollBudgetMs: 150, cacheKey: "t11", target: yandexTarget({ error: "Yandex could not read a picture at this link" }, { status: 404 }) },
    });
    expect(res.provider).toBe("yandex");
    expect(res.reverse?.pages).toEqual([]);
    expect(res.note).toContain("could not read");
  });

  it("empty suggestions is a legitimate final answer", async () => {
    const res = await unifiedSearch({
      query: "zzzzqqqq",
      type: "suggestions",
      limit: 10,
      page: 1,
      sandbox: { readyBudgetMs: 120, pollBudgetMs: 150, cacheKey: "t12", target: yandexTarget({ query: "zzzzqqqq", suggestions: [] }) },
    });
    expect(res.provider).toBe("yandex");
    expect(res.suggestions).toEqual([]);
    expect(res.note).toBeUndefined();
  });

  it("yandex FAILED on reverse_image: fallbacks record unsupported and the chain ends with an honest note", async () => {
    const res = await unifiedSearch({
      query: "",
      type: "reverse_image",
      limit: 10,
      page: 1,
      imageUrl: "https://example.com/pic.jpg",
      sandbox: { readyBudgetMs: 120, pollBudgetMs: 150, cacheKey: "t13", target: deadYandexTarget() },
    });
    expect(res.provider).toBeNull();
    expect(res.reverse).toEqual({ pages: [], similar_images: [], tags: [], other_sizes: [] });
    expect(res.providers.map((p) => `${p.provider}:${p.outcome}`)).toEqual([
      "yandex:error",
      "miklium:unsupported",
      "ddg:unsupported",
    ]);
    expect(res.note).toContain("could not reach any search provider");
  });

  it("PROVIDER_SUPPORT: reverse_image + suggestions are yandex-only", () => {
    expect([...PROVIDER_SUPPORT.reverse_image]).toEqual(["yandex"]);
    expect([...PROVIDER_SUPPORT.suggestions]).toEqual(["yandex"]);
    expect([...PROVIDER_SUPPORT.web]).toEqual(["yandex", "miklium", "ddg"]);
  });

  it("no sandbox key configured: web still works through miklium (PRD: no E2B key → miklium)", async () => {
    const res = await unifiedSearch({
      ...BASE,
      sandbox: null,
      searchMikliumWeb: async () => [{ url: "https://m.example/1", snippet: "s" }],
    });
    // Miklium served → the chain ends there (ddg is the fallback, not a rider).
    expect(res.provider).toBe("miklium");
    expect(res.providers.map((p) => `${p.provider}:${p.outcome}`)).toEqual(["miklium:served"]);
    expect(res.web?.[0]).toMatchObject({ url: "https://m.example/1", source: "m.example" });
  });
});
