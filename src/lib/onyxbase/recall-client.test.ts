/**
 * OnyxBase Recall integration tests (PRD "Onyx Recall Integration"):
 * the OFFICIAL API contract (agent surface), auth modes, citation metadata,
 * duplicate-chunk removal, empty results, invalid credentials, timeouts,
 * bounded retries, effective-space resolution and the request-level search
 * cache. The transport is a mocked global fetch — no network, no real key.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RecallClient,
  RecallError,
  resetRecallPacersForTests,
  type RecallSpace,
} from "./recall-client";
import { kbGet, kbSave, kbSearch, resetKBSpaceCacheForTests, resolveKBSpace, type KBClients } from "./kb-store";

// ---------------------------------------------------------------------------
// Fetch mocking.
// ---------------------------------------------------------------------------

type MockCall = { method: string; url: URL; headers: Record<string, string>; body?: unknown };

let calls: MockCall[] = [];

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });
}

function mockFetch(handler: (call: MockCall) => Response | Promise<Response>) {
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL(String(input));
    calls.push({
      method: (init?.method ?? "GET").toUpperCase(),
      url,
      headers: Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>),
      ),
      body: init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined,
    });
    return handler(calls[calls.length - 1]);
  };
  vi.stubGlobal("fetch", vi.fn(impl));
}

const realFetch = globalThis.fetch;

beforeEach(() => {
  calls = [];
  resetKBSpaceCacheForTests();
  resetRecallPacersForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  globalThis.fetch = realFetch;
});

const BASE = "https://onyxbase-chi.vercel.app";

// ---------------------------------------------------------------------------
// Auth + transport.
// ---------------------------------------------------------------------------

describe("RecallClient — the official API contract", () => {
  it("authenticates with the API key (Authorization: Bearer) on every call", async () => {
    mockFetch(() => jsonResponse({ spaces: [{ id: "sp_1", name: "Docs" }] }));
    const c = new RecallClient({ apiKey: "kv_live_test", baseUrl: BASE });
    await c.listSpaces();
    expect(calls[0].headers.Authorization).toBe("Bearer kv_live_test");
    expect(calls[0].method).toBe("GET");
    expect(calls[0].url.pathname).toBe("/api/recall/spaces");
  });

  it("supports the documented read-only share token (X-Share-Token)", async () => {
    mockFetch(() => jsonResponse({ spaces: [] }));
    const c = new RecallClient({ shareToken: "st_ro_test", baseUrl: BASE });
    await c.listSpaces();
    expect(calls[0].headers["X-Share-Token"]).toBe("st_ro_test");
    expect(calls[0].headers.Authorization).toBeUndefined();
  });

  it("requires a credential at construction (never sends anonymous KB calls)", () => {
    expect(() => new RecallClient({ baseUrl: BASE })).toThrow(RecallError);
  });

  it("lists spaces — tolerant of the documented projection shapes", async () => {
    mockFetch(() => jsonResponse({ spaces: [{ id: "sp_1", name: "Docs", documentCount: 4 }, { id: "sp_2", name: "Specs" }] }));
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE });
    const spaces = await c.listSpaces();
    expect(spaces.map((s) => s.id)).toEqual(["sp_1", "sp_2"]);
    expect(spaces[0].documentCount).toBe(4);
  });

  it("rejects malformed (non-JSON) responses — invalid retrieval data never reaches the model", async () => {
    mockFetch(() => new Response("<html>gateway error</html>", { status: 200 }));
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE });
    await expect(c.listSpaces()).rejects.toMatchObject({ code: "MALFORMED_RESPONSE" });
  });

  it("falls back cleanly when GET /api/recall/spaces returns 405/404", async () => {
    mockFetch((call) => {
      if (call.method === "GET" && call.url.pathname === "/api/recall/spaces") {
        return jsonResponse({ error: "method_not_allowed" }, { status: 405 });
      }
      if (call.method === "GET" && call.url.pathname === "/api/fusion/recall/spaces") {
        return jsonResponse({ success: true, data: { spaces: [{ id: "sp_fb", name: "Fallback" }] }, error: null });
      }
      return jsonResponse({ spaces: [] });
    });
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE, retrySleep: noSleep });
    const spaces = await c.listSpaces();
    expect(spaces.map((s) => s.id)).toEqual(["sp_fb"]);
  });
});

// ---------------------------------------------------------------------------
// Search — the documented body, citations, dedup, empty results.
// ---------------------------------------------------------------------------

describe("RecallClient.search — retrieval with citation metadata", () => {
  it("posts the documented search body (space_id, query, limit, search_mode=hybrid)", async () => {
    mockFetch(() => jsonResponse({ results: [] }));
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE });
    await c.search({ space_id: "sp_1", query: "deploy conventions", limit: 10 });
    expect(calls[0].url.pathname).toBe("/api/recall/search");
    expect(calls[0].body).toEqual({
      space_id: "sp_1",
      query: "deploy conventions",
      limit: 10,
      search_mode: "hybrid",
    });
  });

  it("returns chunks with FULL citation metadata, sorted by score", async () => {
    mockFetch(() =>
      jsonResponse({
        results: [
          { document_id: "d1", filename: "conventions.md", content: "B", score: 0.42, heading: null, chunk_id: "c2" },
          { document_id: "d1", filename: "conventions.md", content: "A", score: 0.9, heading: "Deploy", page: 3, chunk_id: "c1" },
        ],
      }),
    );
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE });
    const chunks = await c.search({ space_id: "sp_1", query: "deploy" });
    expect(chunks).toHaveLength(2);
    expect(chunks[0].score).toBeGreaterThanOrEqual(chunks[1].score);
    expect(chunks[0]).toMatchObject({
      document_id: "d1",
      filename: "conventions.md",
      heading: "Deploy",
      page: 3,
      chunk_id: "c1",
    });
  });

  it("removes EXACT duplicate chunks (same chunk_id, and identical content)", async () => {
    mockFetch(() =>
      jsonResponse({
        results: [
          { document_id: "d1", filename: "a.md", content: "same text", score: 0.9, chunk_id: "c1" },
          { document_id: "d1", filename: "a.md", content: "same text", score: 0.5, chunk_id: "c1" },
          { document_id: "d2", filename: "b.md", content: "same text", score: 0.4, chunk_id: "c2" },
          { document_id: "d3", filename: "c.md", content: "different", score: 0.3, chunk_id: "c3" },
        ],
      }),
    );
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE });
    const chunks = await c.search({ space_id: "sp", query: "x" });
    expect(chunks.map((x) => x.chunk_id)).toEqual(["c1", "c3"]);
  });

  it("empty search results → [] (never an error — the chat continues)", async () => {
    mockFetch(() => jsonResponse({ results: [] }));
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE });
    expect(await c.search({ space_id: "sp", query: "nothing" })).toEqual([]);
  });

  it("empty query short-circuits without a request", async () => {
    mockFetch(() => jsonResponse({ results: [] }));
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE });
    expect(await c.search({ space_id: "sp", query: "   " })).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Documents — list, ingest, delete (the documented shapes).
// ---------------------------------------------------------------------------

describe("RecallClient documents", () => {
  it("lists documents per space (GET ?space=)", async () => {
    mockFetch(() => jsonResponse({ documents: [{ id: "d1", filename: "notes.md", chunks: 4, updated_at: "2026-12-01T10:00:00Z" }] }));
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE });
    const docs = await c.listDocuments("sp_1");
    expect(calls[0].method).toBe("GET");
    expect(calls[0].url.searchParams.get("space")).toBe("sp_1");
    expect(docs[0]).toMatchObject({ id: "d1", filename: "notes.md", chunks: 4 });
  });

  it("ingests a text document (POST {spaceId, space_id, filename, text} — both spellings)", async () => {
    mockFetch(() => jsonResponse({ id: "d9", filename: "Decision.md", chunks: 2 }));
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE });
    const doc = await c.ingestDocument({ spaceId: "sp_1", text: "Use pnpm.", filename: "Decision.md" });
    expect(calls[0].url.pathname).toBe("/api/recall/documents");
    expect(calls[0].body).toMatchObject({
      spaceId: "sp_1",
      space_id: "sp_1", // the search surface speaks snake_case — send both
      filename: "Decision.md",
      text: "Use pnpm.",
    });
    expect(doc.id).toBe("d9");
  });

  it("rejects an ingest of empty text", async () => {
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE });
    await expect(c.ingestDocument({ spaceId: "sp", text: "  " })).rejects.toBeInstanceOf(RecallError);
  });

  it("deletes by id (DELETE ?id=)", async () => {
    mockFetch(() => new Response(null, { status: 204 }));
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE });
    await c.deleteDocument("d1");
    expect(calls[0].method).toBe("DELETE");
    expect(calls[0].url.searchParams.get("id")).toBe("d1");
  });

  it("fetches ONE document with its chunks for the detail view (mgmt ?id=)", async () => {
    mockFetch(() =>
      jsonResponse({
        document: { id: "d1", filename: "a.md" },
        chunks: [
          { document_id: "d1", filename: "a.md", content: "part 1", score: 1, chunk_id: "c2" },
          { document_id: "d1", filename: "a.md", content: "part 2", score: 1, chunk_id: "c1" },
        ],
      }),
    );
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE });
    const got = await c.getDocument("d1");
    expect(calls[0].url.pathname).toBe("/api/fusion/recall/documents");
    expect(calls[0].url.searchParams.get("id")).toBe("d1");
    expect(got?.chunks.map((x) => x.chunk_id)).toEqual(["c1", "c2"]);
  });

  it("unwraps {success:true, data:{document:{...}}, error:null} on ingest without throwing", async () => {
    mockFetch(() =>
      jsonResponse({
        success: true,
        data: { document: { documentId: "d_env", filename: "probe.md", chunks: 1 } },
        error: null,
      }),
    );
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE });
    const doc = await c.ingestDocument({ spaceId: "sp_1", text: "Hello", filename: "probe.md" });
    expect(doc.id).toBe("d_env");
    expect(doc.filename).toBe("probe.md");
  });

  it("recovers ingested document id via listDocuments when 2xx envelope omits id", async () => {
    mockFetch((call) => {
      if (call.method === "POST" && call.url.pathname === "/api/recall/documents") {
        return jsonResponse({ success: true, data: { accepted: true }, error: null });
      }
      if (call.method === "GET" && call.url.pathname === "/api/recall/documents") {
        return jsonResponse({
          documents: [{ id: "d_listed", filename: "probe.md", chunks: 2 }],
        });
      }
      return jsonResponse({});
    });
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE });
    const doc = await c.ingestDocument({ spaceId: "sp_1", text: "Hello", filename: "probe.md" });
    expect(doc.id).toBe("d_listed");
    expect(doc.chunks).toBe(2);
  });

  it("falls back to /api/recall/documents?id= and reads nested document.chunks", async () => {
    mockFetch((call) => {
      if (call.url.pathname === "/api/fusion/recall/documents") {
        return jsonResponse({ error: "not_found" }, { status: 404 });
      }
      return jsonResponse({
        success: true,
        data: {
          document: {
            id: "d_nested",
            filename: "nested.md",
            chunks: [
              { chunk_id: "c1", text: "Alpha section" },
              { chunk_id: "c2", chunk_text: "Beta section" },
            ],
          },
        },
        error: null,
      });
    });
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE });
    const got = await c.getDocument("d_nested");
    expect(got?.chunks.map((c) => c.content)).toEqual(["Alpha section", "Beta section"]);
  });

  it("kbGet reconstructs content via Recall search when getDocument returns 0 chunks", async () => {
    const clients = fakeClients((call) => {
      if (call.url.pathname === "/api/fusion/recall/documents") {
        return jsonResponse({
          document: { id: "d_empty", filename: "audit.md", spaceId: "sp_agent" },
          chunks: [],
        });
      }
      if (call.url.pathname === "/api/recall/search") {
        return jsonResponse({
          results: [
            { document_id: "d_empty", filename: "audit.md", content: "Chunk one", chunk_id: "c1", score: 0.9 },
            { document_id: "d_other", filename: "other.md", content: "Ignore me", chunk_id: "c9", score: 0.95 },
            { document_id: "d_empty", filename: "audit.md", content: "Chunk two", chunk_id: "c2", score: 0.8 },
          ],
        });
      }
      return jsonResponse({ spaces: [{ id: "sp_agent", name: "Onyx Agent" }] });
    });
    const doc = await kbGet(clients, "d_empty");
    expect(doc).not.toBeNull();
    expect(doc?.content).toContain("Chunk one");
    expect(doc?.content).toContain("Chunk two");
    expect(doc?.content).not.toContain("Ignore me");
    expect(doc?.chunks).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Failure model (PRD §6).
// ---------------------------------------------------------------------------

describe("RecallClient failure model", () => {
  it("invalid credentials (401) → an honest integration error, NEVER retried", async () => {
    mockFetch(() => jsonResponse({ error: "key_expired" }, { status: 401 }));
    const c = new RecallClient({ apiKey: "bad", baseUrl: BASE });
    const err = await c.listSpaces().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RecallError);
    expect((err as RecallError).code).toBe("key_expired");
    expect(calls).toHaveLength(1); // 4xx is not retried
  });

  it("429 rate limits retry up to FIVE times, honoring Retry-After", async () => {
    let n = 0;
    mockFetch(() => {
      n += 1;
      return n <= 5
        ? jsonResponse({ error: "rate_limited" }, { status: 429, headers: { "Retry-After": "0" } })
        : jsonResponse({ spaces: [] });
    });
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE, retrySleep: noSleep });
    expect(await c.listSpaces()).toEqual([]);
    expect(n).toBe(6); // the initial attempt + 5 retries — the provider's own
    // Retry-After (0s) was honored, so the ladder never guessed a window
  });

  it("5xx transient failures retry through the 5-retry policy", async () => {
    let n = 0;
    mockFetch(() => {
      n += 1;
      return n <= 5
        ? new Response("boom", { status: 500 })
        : jsonResponse({ results: [] });
    });
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE, retrySleep: noSleep });
    expect(await c.search({ space_id: "sp", query: "x" })).toEqual([]);
    expect(n).toBe(6);
  });

  it("a persistent 5xx fails after the FIFTH retry (6 attempts, never more)", async () => {
    mockFetch(() => new Response("boom", { status: 502 }));
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE, retrySleep: noSleep });
    await expect(c.listSpaces()).rejects.toMatchObject({ code: "http_error", status: 502 });
    expect(calls).toHaveLength(6); // bounded — an infinite loop is impossible
  });

  it("network failure / timeout → TIMEOUT error after the 5 retries", async () => {
    mockFetch(() => {
      throw new DOMException("The operation was aborted.", "AbortError");
    });
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE, timeoutMs: 25, retrySleep: noSleep });
    const err = await c.listSpaces().catch((e: unknown) => e);
    expect((err as RecallError).code).toBe("TIMEOUT");
    expect(calls).toHaveLength(6);
  });
});

// ---------------------------------------------------------------------------
// Store — effective space + the request-level search cache.
// ---------------------------------------------------------------------------

/** The test sleep hook — the 5-retry ladder never actually waits. */
const noSleep = async () => undefined;

/** A fake clients pair: a RecallClient on a mock fetch + a null-ish files
 *  client (the store's files passthrough is untouched by these tests). */
function fakeClients(handler: (call: MockCall) => Response | Promise<Response>): KBClients {
  mockFetch(handler);
  return {
    recall: new RecallClient({ apiKey: "k", baseUrl: BASE, retrySleep: noSleep }),
    files: {} as unknown as KBClients["files"],
    baseUrl: BASE,
  };
}

describe("kb-store — effective space + caching (PRD §7)", () => {
  it("picks the existing 'Onyx Agent' space, never creating a duplicate", async () => {
    const clients = fakeClients(() =>
      jsonResponse({ spaces: [{ id: "sp_other", name: "Personal" }, { id: "sp_agent", name: "Onyx Agent" }] }),
    );
    const space = await resolveKBSpace(clients);
    expect(space?.id).toBe("sp_agent");
    expect(calls).toHaveLength(1); // no create, no second list
  });

  it("falls back to the FIRST existing space when the default is absent", async () => {
    const clients = fakeClients(() => jsonResponse({ spaces: [{ id: "sp_first", name: "Docs" }] }));
    expect((await resolveKBSpace(clients))?.id).toBe("sp_first");
  });

  it("bootstraps the default space via the documented management endpoint when none exists", async () => {
    const clients = fakeClients((call) => {
      if (call.url.pathname === "/api/recall/spaces") {
        return jsonResponse({ spaces: [] });
      }
      if (call.url.pathname === "/api/fusion/recall/spaces") {
        return jsonResponse({ id: "sp_new", name: "Onyx Agent", searchMode: "hybrid" });
      }
      return jsonResponse({});
    });
    const space = await resolveKBSpace(clients);
    expect(space?.id).toBe("sp_new");
    const create = calls.find((c) => c.url.pathname === "/api/fusion/recall/spaces");
    expect(create).toBeDefined();
    expect(create?.body).toMatchObject({ name: "Onyx Agent", searchMode: "hybrid" });
  });

  it("caches the SAME (space, query) search request-side — one Recall call per turn", async () => {
    let searches = 0;
    const clients = fakeClients((call) => {
      if (call.url.pathname === "/api/recall/spaces") {
        return jsonResponse({ spaces: [{ id: "sp_agent", name: "Onyx Agent" }] });
      }
      searches += 1;
      return jsonResponse({
        results: [{ document_id: "d1", filename: "a.md", content: "hit", score: 0.9, chunk_id: "c1" }],
      });
    });
    const first = await kbSearch(clients, { query: "deploy" });
    const second = await kbSearch(clients, { query: "deploy" });
    expect(first).toHaveLength(1);
    expect(second).toEqual(first);
    expect(searches).toBe(1); // the cached result — no duplicate Recall search
    // A different query is a different request.
    await kbSearch(clients, { query: "different" });
    expect(searches).toBe(2);
    // noCache (the UI search box) always re-queries.
    await kbSearch(clients, { query: "deploy", noCache: true });
    expect(searches).toBe(3);
  });

  it("search results carry citation metadata for the model to cite", async () => {
    const clients = fakeClients((call) => {
      if (call.url.pathname === "/api/recall/spaces") {
        return jsonResponse({ spaces: [{ id: "sp_agent", name: "Onyx Agent" }] });
      }
      return jsonResponse({
        results: [{ document_id: "d1", filename: "conventions.md", content: `Deploy via ${"x".repeat(20)}`, score: 0.87, heading: "Deploy", page: 2, chunk_id: "c9" }],
      });
    });
    const [hit] = await kbSearch(clients, { query: "deploy conventions" });
    expect(hit).toMatchObject({
      documentId: "d1",
      title: "conventions.md",
      heading: "Deploy",
      page: 2,
      chunkId: "c9",
      score: 0.87,
    });
    expect(hit.excerpt).toContain("Deploy via");
  });

  it("empty search results → [] (the chat continues without context)", async () => {
    const clients = fakeClients(() => jsonResponse({ results: [] }));
    expect(await kbSearch(clients, { query: "nothing here" })).toEqual([]);
  });

  it("save ingests into the effective space with a title-derived filename", async () => {
    const created: MockCall[] = [];
    const clients = fakeClients((call) => {
      if (call.url.pathname === "/api/recall/spaces") {
        return jsonResponse({ spaces: [{ id: "sp_agent", name: "Onyx Agent" }] });
      }
      created.push(call);
      return jsonResponse({ id: "d_new", filename: "Deploy notes.md", chunks: 2 });
    });
    const saved = await kbSave(clients, { title: "Deploy notes", content: "Use pnpm." });
    expect(saved.title).toBe("Deploy notes.md");
    expect(created[0].body).toMatchObject({
      spaceId: "sp_agent",
      filename: "Deploy notes.md",
      text: "Use pnpm.",
    });
  });
});

// ---------------------------------------------------------------------------
// createSpace — TWO documented surfaces, tolerant parsing (the 2026-12-08
// "no space available" live incident: a fresh account's bootstrap create
// died on the management surface alone and every save failed).
// ---------------------------------------------------------------------------

describe("RecallClient.createSpace — surfaces + tolerant parsing", () => {
  it("creates via the AGENT surface (POST /api/recall/spaces) when it answers", async () => {
    mockFetch(() => jsonResponse({ id: "sp_new", name: "Research", searchMode: "hybrid" }));
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE });
    const space = await c.createSpace({ name: "Research" });
    expect(space?.id).toBe("sp_new");
    expect(calls).toHaveLength(1); // no management-surface fallback needed
    expect(calls[0].url.pathname).toBe("/api/recall/spaces");
    expect(calls[0].body).toMatchObject({ name: "Research" });
  });

  it("parses an envelope-wrapped create answer ({success, data})", async () => {
    mockFetch(() => jsonResponse({ success: true, data: { id: "sp_x", name: "Research" } }));
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE });
    expect((await c.createSpace({ name: "Research" }))?.id).toBe("sp_x");
  });

  it("parses a {space: …} wrapped create answer", async () => {
    mockFetch(() => jsonResponse({ space: { id: "sp_y", name: "Research" } }));
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE });
    expect((await c.createSpace({ name: "Research" }))?.id).toBe("sp_y");
  });

  it("picks the named space out of a LIST answer (a raced duplicate create)", async () => {
    mockFetch(() =>
      jsonResponse({ spaces: [{ id: "sp_other", name: "Onyx Agent" }, { id: "sp_mine", name: "Research" }] }),
    );
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE });
    expect((await c.createSpace({ name: "Research" }))?.id).toBe("sp_mine");
  });

  it("falls back to the MANAGEMENT surface when the agent surface rejects the create", async () => {
    mockFetch((call) => {
      if (call.url.pathname === "/api/recall/spaces") {
        return jsonResponse({ error: "validation" }, { status: 400 });
      }
      return jsonResponse({ id: "sp_mgmt", name: "Research", searchMode: "hybrid" });
    });
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE, retrySleep: noSleep });
    const space = await c.createSpace({ name: "Research" });
    expect(space?.id).toBe("sp_mgmt");
    const fusion = calls.find((x) => x.url.pathname === "/api/fusion/recall/spaces");
    expect(fusion).toBeDefined();
    expect(fusion?.body).toMatchObject({ name: "Research", searchMode: "hybrid" });
  });

  it("an envelope-wrapped space LIST still lists (the invisible-spaces regression)", async () => {
    mockFetch(() => jsonResponse({ success: true, data: { spaces: [{ id: "sp_1", name: "Docs" }] } }));
    const c = new RecallClient({ apiKey: "k", baseUrl: BASE });
    const spaces = await c.listSpaces();
    expect(spaces.map((s) => s.id)).toEqual(["sp_1"]);
  });
});

// ---------------------------------------------------------------------------
// Space discovery + citations reach the MODEL (tool wiring pins).
// ---------------------------------------------------------------------------

describe("the knowledge_base tool exposes the retrieval pipeline", () => {
  it("wires space discovery + cited retrieval + save into the tool surface", async () => {
    const fs = await import("node:fs");
    const src = fs.readFileSync("src/lib/tools/knowledge_base.ts", "utf8");
    // Space discovery (PRD §2 step 3) is a tool action the model can call.
    expect(src).toContain('"list_spaces"');
    // Search results cite: the citation line carries filename + heading +
    // page + score + document id + chunk id.
    expect(src).toContain("function citationLine");
    expect(src).toMatch(/heading[^}]*page/);
    expect(src).toContain("doc ${r.documentId");
    // Retrieved chunks are what the model reads (context injection).
    expect(src).toContain("results: results.map(citationLine)");
    // Space-aware search: the model can target any discovered space.
    expect(src).toContain("space_id: spaceId");
    // Saves ride the effective Recall space.
    expect(src).toContain("kbSave(clients, {");
    // Failures are tool RESULTS (the chat is never corrupted).
    expect(src).toContain('error: "KB_OPERATION_FAILED"');
    // The API key never enters the tool schema/args.
    expect(src).not.toMatch(/api_key.*type:\s*"string"/);
  });
});
