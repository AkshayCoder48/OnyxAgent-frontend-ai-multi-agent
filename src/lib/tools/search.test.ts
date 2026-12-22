/**
 * THE unified `search` TOOL layer tests — the chat-facing contract
 * (replaces the removed ddg_search tool tests; same pinned rules).
 *
 *   1. empty results → success:true + count:0 + a friendly `message`
 *      (the model says "no images found" instead of an error blob).
 *   2. even a route 502 / network failure → STILL success:true + a
 *      friendly "couldn't be reached" message — a {"success":false,...,
 *      "error":...} blob is never emitted for any search type.
 *   3. the busy message is static text — a regressed route can never leak
 *      provider names or raw JSON bodies through it.
 *   4. each type's payload carries the right array key + the provider +
 *      the providers[] trace (PRD §11).
 *   5. web payloads keep the `kind: "web_search"` marker (the citation
 *      extractor's recognition hook).
 *   6. argument validation: missing query / missing imageUrl are friendly
 *      successes with guidance, not errors.
 *   7. the BYOK E2B key travels as the x-e2b-key HEADER, never the URL.
 *
 * The route is reached through a stubbed global fetch (no network).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import "./index"; // side-effect: registers every built-in tool
import { getTool } from "./registry";
import { settingsService } from "@/lib/services";

vi.mock("@/lib/services", () => ({
  settingsService: { getDecryptedSandboxKey: vi.fn(async () => "e2b_byok_key") },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Stub the /api/search route response (captures the request too). */
function stubRoute(body: unknown, status = 200) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const searchTool = () => {
  const t = getTool("search");
  if (!t) throw new Error("search tool not registered");
  return t;
};

async function run(args: Record<string, unknown>) {
  return searchTool().handler(args, { userId: "u1" } as never);
}

describe("the unified search tool", () => {
  it("is registered with the five-type enum", () => {
    const t = searchTool();
    const schema = t.parameters as { properties?: { type?: { enum?: string[] } }; required?: string[] };
    expect(schema.properties?.type?.enum).toEqual(["web", "images", "reverse_image", "videos", "suggestions"]);
    expect(schema.required).toContain("type");
  });

  it("web: returns the unified results + provider + trace + kind marker", async () => {
    const fetchMock = stubRoute({
      query: "AI agents 2026",
      type: "web",
      provider: "yandex",
      providers: [{ provider: "yandex", outcome: "served", durationMs: 1500 }],
      count: 2,
      results: [
        { title: "Hit 1", url: "https://example.com/1", description: "d1", source: "example.com", date: null, rank: 1 },
        { title: "Hit 2", url: "https://example.com/2", description: null, source: "example.com", date: "2026-01-01", rank: 2 },
      ],
    });
    const res = await run({ query: "AI agents 2026", type: "web" });
    expect(res.success).toBe(true);
    const out = res.output as Record<string, unknown>;
    expect(out.kind).toBe("web_search"); // citation-extractor hook
    expect(out.provider).toBe("yandex");
    expect(out.providers).toEqual([{ provider: "yandex", outcome: "served", durationMs: 1500 }]);
    expect((out.results as unknown[]).length).toBe(2);
    // BYOK key rode the HEADER, never the URL
    const [url, init] = (fetchMock as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).not.toContain("e2b");
    expect((init.headers as Record<string, string>)["x-e2b-key"]).toBe("e2b_byok_key");
  });

  it("images: the payload carries the images array key (snake_case rows)", async () => {
    stubRoute({
      query: "golden gate bridge",
      type: "images",
      provider: "yandex",
      providers: [],
      count: 1,
      images: [{ title: "Sunset", image_url: "https://i.example/1.jpg", thumbnail_url: "https://i.example/t.jpg", source_url: "https://s.example/1", width: 1920, height: 1080 }],
    });
    const res = await run({ query: "golden gate bridge", type: "images" });
    const out = res.output as { images: Array<Record<string, unknown>>; provider: string };
    expect(out.provider).toBe("yandex");
    expect(out.images[0]).toMatchObject({ image_url: "https://i.example/1.jpg", width: 1920 });
  });

  it("videos: the payload carries the videos array key", async () => {
    stubRoute({
      query: "AI agent demonstrations",
      type: "videos",
      provider: "yandex",
      providers: [],
      count: 1,
      videos: [{ title: "Demo", url: "https://www.youtube.com/watch?v=x", thumbnail_url: "https://i.example/vt.jpg", duration: 372, views: 53000, channel: "AI Lab", published_at: "2026-01-15", embed_url: null }],
    });
    const res = await run({ query: "AI agent demonstrations", type: "videos" });
    const out = res.output as { videos: Array<Record<string, unknown>> };
    expect(out.videos[0]).toMatchObject({ url: "https://www.youtube.com/watch?v=x", duration: 372 });
  });

  it("suggestions: the payload carries the suggestions array key", async () => {
    stubRoute({
      query: "artificial intel",
      type: "suggestions",
      provider: "yandex",
      providers: [],
      count: 2,
      suggestions: [{ suggestion: "artificial intelligence definition", rank: 1 }, { suggestion: "artificial intelligence courses", rank: 2 }],
    });
    const res = await run({ query: "artificial intel", type: "suggestions" });
    const out = res.output as { suggestions: unknown[] };
    expect(out.suggestions).toHaveLength(2);
  });

  it("reverse_image: passes imageUrl as ?image= to the route", async () => {
    const fetchMock = stubRoute({
      query: "https://example.com/pic.jpg",
      type: "reverse_image",
      provider: "yandex",
      providers: [],
      count: 1,
      reverse: { pages: [{ title: "P", url: "https://example.com/p", source: "example.com", description: null, thumbnail_url: null }], similar_images: [], tags: [], other_sizes: [] },
    });
    const res = await run({ type: "reverse_image", imageUrl: "https://example.com/pic.jpg" });
    const out = res.output as { reverse: { pages: unknown[] } };
    expect(out.reverse.pages).toHaveLength(1);
    const [url] = (fetchMock as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toContain("type=reverse_image");
    expect(url).toContain("image=https%3A%2F%2Fexample.com%2Fpic.jpg");
  });

  it("empty results → success:true + friendly message (no error blob)", async () => {
    stubRoute({
      query: "obscure query",
      type: "images",
      provider: null,
      providers: [{ provider: "yandex", outcome: "empty", durationMs: 800 }],
      count: 0,
      note: "No images found for this query.",
    });
    const res = await run({ query: "obscure query", type: "images" });
    expect(res.success).toBe(true);
    expect(res.error).toBeUndefined();
    const out = res.output as { results: unknown[]; count: number; message: string; providers: unknown[] };
    expect(out.count).toBe(0);
    // The route's note passes through (the tool never overrides an honest note)
    expect(out.message).toContain("No images found");
    expect(out.providers).toEqual([{ provider: "yandex", outcome: "empty", durationMs: 800 }]);
  });

  it("route 502 → STILL success:true with the static busy message (never a leak)", async () => {
    stubRoute({ error: "Search is temporarily unavailable. Please try again in a moment." }, 502);
    const res = await run({ query: "cats", type: "web" });
    expect(res.success).toBe(true);
    expect(res.error).toBeUndefined();
    const out = res.output as { message: string };
    expect(out.message).toContain("couldn't be reached");
    // static text — the route's error message never leaks through
    expect(out.message).not.toContain("temporarily unavailable");
  });

  it("missing query (non-reverse) → friendly guidance, not an error", async () => {
    const res = await run({ type: "web" });
    expect(res.success).toBe(true);
    const out = res.output as { message: string };
    expect(out.message).toContain("query was empty");
  });

  it("reverse_image without imageUrl → friendly guidance, not an error", async () => {
    const res = await run({ type: "reverse_image" });
    expect(res.success).toBe(true);
    const out = res.output as { message: string };
    expect(out.message).toContain("imageUrl");
  });

  it("safeSearch true rides as safe_search=true; page and sortBy ride for web", async () => {
    const fetchMock = stubRoute({ query: "q", type: "web", provider: "yandex", providers: [], count: 0, results: [] });
    await run({ query: "q", type: "web", safeSearch: true, page: 2, sortBy: "newest_first" });
    const [url] = (fetchMock as ReturnType<typeof vi.fn>).mock.calls[0] as [string];
    expect(url).toContain("safe_search=true");
    expect(url).toContain("page=2");
    expect(url).toContain("sort_by=newest_first");
  });

  it("string safeSearch spellings normalize (\"false\" → safe_search=false)", async () => {
    const fetchMock = stubRoute({ query: "q", type: "web", provider: "yandex", providers: [], count: 0, results: [] });
    await run({ query: "q", type: "web", safeSearch: "false" as unknown as boolean });
    const [url] = (fetchMock as ReturnType<typeof vi.fn>).mock.calls[0] as [string];
    expect(url).toContain("safe_search=false");
  });

  it("limit clamps at 50", async () => {
    const fetchMock = stubRoute({ query: "q", type: "web", provider: "yandex", providers: [], count: 0, results: [] });
    await run({ query: "q", type: "web", limit: 999 });
    const [url] = (fetchMock as ReturnType<typeof vi.fn>).mock.calls[0] as [string];
    expect(url).toContain("limit=50");
  });

  it("settingsService failures degrade to a keyless call (never crash the tool)", async () => {
    vi.mocked(settingsService.getDecryptedSandboxKey).mockRejectedValueOnce(new Error("db down"));
    const fetchMock = stubRoute({ query: "q", type: "web", provider: "yandex", providers: [], count: 0, results: [] });
    const res = await run({ query: "q", type: "web" });
    expect(res.success).toBe(true);
    const [, init] = (fetchMock as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>)["x-e2b-key"]).toBeUndefined();
  });
});
