/**
 * /api/search tests — the UNIFIED search route's HTTP contract.
 *
 * (Replaces the removed /api/ddg-search route test — the same pinned
 * contract, ported to the unified surface.)
 *
 *   1. "No results" → HTTP 200, empty payload, friendly `note`, no `error`.
 *   2. Every provider failing → STILL HTTP 200 with a friendly note +
 *      the providers[] trace (never a {"success":false,...} blob in chat).
 *   3. Legacy type aliases (image→images, video→videos) keep old callers
 *      (the headless runner, stored tool calls) working unchanged.
 *   4. reverse_image requires ?image=… (400 with a clear error).
 *   5. Unknown type → 400 listing the five types.
 *   6. The BYOK E2B key rides the x-e2b-key header; without it the route
 *      still answers (yandex leg simply unavailable → miklium/ddg).
 *   7. The provider trace + provider field surface in the response
 *      (PRD §11 observability) — with no secrets ever echoed.
 *
 * unifiedSearch itself is mocked (its chain is unit-tested in
 * unified-search.test.ts); this file pins the route layer only.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("@/lib/search/unified-search", () => ({
  unifiedSearch: vi.fn(),
  UNIFIED_SEARCH_TYPES: ["web", "images", "reverse_image", "videos", "suggestions"],
}));
vi.mock("@/lib/search/yandex-sandbox", () => ({
  httpSandboxTarget: vi.fn(() => ({ sandboxId: "sbx" })),
  httpSandboxCacheKey: vi.fn(() => "yandex|key"),
}));
vi.mock("@/lib/server-key-gate", () => ({
  gateServerEnvKey: vi.fn(() => ({ allowed: false })),
}));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: vi.fn(() => ({ ok: true })),
  clientIpFrom: vi.fn(() => "127.0.0.1"),
  tooManyRequests: vi.fn(() => new Response("rate limited", { status: 429 })),
}));
vi.mock("@/lib/search/ddg-egress", () => ({
  extractClientIp: vi.fn(() => null),
  isDDGRelayConfigured: vi.fn(() => false),
}));

import { GET, canonicalType } from "./route";
import { unifiedSearch } from "@/lib/search/unified-search";
import { httpSandboxTarget } from "@/lib/search/yandex-sandbox";

type RouteRequest = Parameters<typeof GET>[0];

function mkReq(params: Record<string, string>, headers: Record<string, string> = {}): RouteRequest {
  const url = new URL("http://localhost/api/search");
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return { nextUrl: url, headers: new Headers(headers) } as unknown as RouteRequest;
}

const unifiedSearchMock = vi.mocked(unifiedSearch);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("canonicalType (legacy aliases)", () => {
  it.each([
    ["web", "web"],
    ["images", "images"],
    ["image", "images"], // legacy ddg-search spelling
    ["videos", "videos"],
    ["video", "videos"], // legacy ddg-search spelling
    ["reverse_image", "reverse_image"],
    ["reverse-image", "reverse_image"],
    ["suggestions", "suggestions"],
    ["suggestion", "suggestions"],
    ["", null],
    ["nonsense", null],
  ])("%s → %s", (raw, expected) => {
    expect(canonicalType(raw)).toBe(expected);
  });
});

describe("GET /api/search", () => {
  it("happy path: yandex-served web results carry the provider + trace", async () => {
    unifiedSearchMock.mockResolvedValueOnce({
      type: "web",
      query: "AI agents 2026",
      provider: "yandex",
      providers: [{ provider: "yandex", outcome: "served", durationMs: 1800 }],
      web: [{ title: "Hit", url: "https://example.com", description: null, source: "example.com", date: null, rank: 1 }],
    });
    const res = await GET(mkReq({ q: "AI agents 2026", type: "web" }));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.provider).toBe("yandex");
    expect(body.count).toBe(1);
    expect(body.results[0]).toMatchObject({ title: "Hit", url: "https://example.com" });
    expect(body.providers).toEqual([{ provider: "yandex", outcome: "served", durationMs: 1800 }]);
    expect(body.error).toBeUndefined();
  });

  it("empty results are HTTP 200 with a friendly note — never an error blob", async () => {
    unifiedSearchMock.mockResolvedValueOnce({
      type: "web",
      query: "obscure query",
      provider: null,
      providers: [{ provider: "yandex", outcome: "empty", durationMs: 900 }],
      web: [],
      note: "No web results found for this query.",
    });
    const res = await GET(mkReq({ q: "obscure query" }));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.count).toBe(0);
    expect(body.note).toContain("No web results");
    expect(body.error).toBeUndefined();
  });

  it("every provider failing: still 200 + honest busy note + preserved trace", async () => {
    unifiedSearchMock.mockResolvedValueOnce({
      type: "images",
      query: "cats",
      provider: null,
      providers: [
        { provider: "yandex", outcome: "error", detail: "server-not-ready", durationMs: 12000 },
        { provider: "miklium", outcome: "error", detail: "timeout", durationMs: 9000 },
        { provider: "ddg", outcome: "error", detail: "blocked", durationMs: 4000 },
      ],
      images: [],
      note: "Image search could not reach any search provider just now. Please try again in a moment.",
    });
    const res = await GET(mkReq({ q: "cats", type: "images" }));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.note).toContain("could not reach any search provider");
    expect(body.providers).toHaveLength(3);
    expect(body.error).toBeUndefined();
  });

  it("legacy alias type=image routes as images to the unified chain", async () => {
    unifiedSearchMock.mockResolvedValueOnce({
      type: "images",
      query: "golden gate",
      provider: "yandex",
      providers: [],
      images: [{ title: "x", image_url: "https://i.example/1.jpg", thumbnail_url: "https://i.example/1.jpg", source_url: "", width: 1, height: 1 }],
    });
    const res = await GET(mkReq({ q: "golden gate", type: "image" }));
    expect(res.status).toBe(200);
    expect(unifiedSearchMock).toHaveBeenCalledWith(expect.objectContaining({ type: "images" }));
  });

  it("missing query → 400", async () => {
    const res = await GET(mkReq({ type: "web" }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("Query is required");
  });

  it("unknown type → 400 listing the five types", async () => {
    const res = await GET(mkReq({ q: "x", type: "gifs" }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("web, images, reverse_image, videos, suggestions");
  });

  it("reverse_image without image → 400; with image → 200", async () => {
    const noImage = await GET(mkReq({ type: "reverse_image", image: "" }));
    expect(noImage.status).toBe(400);
    expect((await noImage.json()).error).toContain("image URL");

    unifiedSearchMock.mockResolvedValueOnce({
      type: "reverse_image",
      query: "",
      provider: "yandex",
      providers: [],
      reverse: { pages: [], similar_images: [], tags: [], other_sizes: [] },
    });
    const ok = await GET(mkReq({ type: "reverse_image", image: "https://example.com/p.jpg" }));
    expect(ok.status).toBe(200);
    expect(unifiedSearchMock).toHaveBeenCalledWith(expect.objectContaining({ type: "reverse_image", imageUrl: "https://example.com/p.jpg" }));
  });

  it("BYOK x-e2b-key header wires the sandbox target into the chain", async () => {
    unifiedSearchMock.mockResolvedValueOnce({
      type: "web",
      query: "q",
      provider: "yandex",
      providers: [],
      web: [],
    });
    const res = await GET(mkReq({ q: "q" }, { "x-e2b-key": "e2b_test_key" }));
    expect(res.status).toBe(200);
    expect(unifiedSearchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sandbox: expect.objectContaining({ target: expect.anything() }),
      }),
    );
    expect(httpSandboxTarget).toHaveBeenCalledWith(expect.objectContaining({ apiKey: "e2b_test_key" }));
  });

  it("no E2B key: the chain runs with sandbox null (miklium-first), still 200", async () => {
    unifiedSearchMock.mockResolvedValueOnce({ type: "web", query: "q", provider: "miklium", providers: [], web: [] });
    const res = await GET(mkReq({ q: "q" }));
    expect(res.status).toBe(200);
    expect(unifiedSearchMock).toHaveBeenCalledWith(expect.objectContaining({ sandbox: null }));
  });

  it("type-specific params pass through to the chain (page/sort_by/domain/region/language/safe_search)", async () => {
    unifiedSearchMock.mockResolvedValueOnce({ type: "web", query: "q", provider: "yandex", providers: [], web: [] });
    await GET(
      mkReq({
        q: "q",
        type: "web",
        page: "2",
        sort_by: "newest_first",
        domain: "yandex.ru",
        region: "213",
        safe_search: "true",
      }),
    );
    expect(unifiedSearchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 2,
        sortBy: "newest_first",
        domain: "yandex.ru",
        regionId: 213,
        safeSearch: true,
      }),
    );
  });

  it("an unexpected chain explosion is a SANITIZED 502 (no provider text leak)", async () => {
    unifiedSearchMock.mockRejectedValueOnce(new Error("Yandex upstream secret detail http://internal"));
    const res = await GET(mkReq({ q: "q" }));
    const body = await res.json();
    expect(res.status).toBe(502);
    expect(body.error).toBe("Search is temporarily unavailable. Please try again in a moment.");
    expect(body.error).not.toContain("internal");
  });

  it("limit clamps at 50 and page clamps at 50", async () => {
    unifiedSearchMock.mockResolvedValue({ type: "web", query: "q", provider: "yandex", providers: [], web: [] });
    await GET(mkReq({ q: "q", limit: "500", page: "999" }));
    expect(unifiedSearchMock).toHaveBeenCalledWith(expect.objectContaining({ limit: 50, page: 50 }));
  });
});
