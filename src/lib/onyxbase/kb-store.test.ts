// @vitest-environment jsdom
/**
 * KB store reliability tests — the "every call will fail" fixes:
 *   • a TRANSIENT space-resolution failure is NEVER cached and propagates
 *     (the model must see "the KB is down", not "no knowledge matched")
 *   • "genuinely no space" is cached only briefly (30s), not 5 minutes
 *   • the effective space is cached ACROSS client instances (a fresh
 *     client is built per tool call — an instance-keyed cache never hit)
 *   • save/list accept an explicit space with no default-space resolution
 *   • create_space creates + notifies + invalidates the cache
 *   • every mutation fires the KB change event (the UI's live refresh)
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RecallClient, resetRecallPacersForTests } from "./recall-client";
import {
  KB_CHANGED_EVENT,
  kbCreateSpace,
  kbDelete,
  kbList,
  kbSave,
  kbSearch,
  resetKBSpaceCacheForTests,
  resolveKBSpace,
  type KBClients,
} from "./kb-store";

interface MockCall {
  method: string;
  url: URL;
  body?: unknown;
}

let calls: MockCall[] = [];

function mockFetch(handler: (call: MockCall) => Response): void {
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL(String(input));
    const call: MockCall = {
      method: (init?.method ?? "GET").toUpperCase(),
      url,
      body: init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined,
    };
    calls.push(call);
    return handler(call);
  };
  vi.stubGlobal("fetch", impl);
}

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** The test sleep hook — the 5-retry ladder never actually waits. */
const noSleep = async () => undefined;

/** Hand-built clients on a UNIQUE base URL per test (isolated pacer + space
 *  cache keys; userId pins the space-cache key). */
function clients(base: string, handler: (call: MockCall) => Response): KBClients {
  mockFetch(handler);
  return {
    recall: new RecallClient({ apiKey: "k", baseUrl: base, retrySleep: noSleep }),
    files: {} as unknown as KBClients["files"],
    baseUrl: base,
    userId: base,
  };
}

beforeEach(() => {
  calls = [];
  resetKBSpaceCacheForTests();
  resetRecallPacersForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resolveKBSpace — the failure-cache fix", () => {
  it("a TRANSIENT failure is never cached — the next call retries immediately", async () => {
    let attempts = 0;
    const c = clients("https://t1.test", (call) => {
      if (call.url.pathname === "/api/recall/spaces") {
        attempts++;
        return jsonResponse({ error: "upstream unavailable" }, 503);
      }
      return jsonResponse({});
    });
    await expect(resolveKBSpace(c)).rejects.toThrow();
    await expect(resolveKBSpace(c)).rejects.toThrow();
    // 6 attempts per resolution (initial + the 5-retry policy) × 2 calls —
    // a cached null (the old 5-minute poison) would have fired ZERO.
    expect(attempts).toBe(12);
  });

  it("kbSearch propagates a transient failure — 'down' must not read as 'empty'", async () => {
    const c = clients("https://t2.test", () => jsonResponse({ error: "upstream unavailable" }, 503));
    await expect(kbSearch(c, { query: "deploy" })).rejects.toThrow();
  });

  it("a genuinely empty account caches 'no space' only briefly (30s, not 5 min)", async () => {
    let creates = 0;
    const c = clients("https://t3.test", (call) => {
      if (call.url.pathname === "/api/recall/spaces") {
        return jsonResponse({ spaces: [] }); // list AND agent-create attempts
      }
      if (call.url.pathname === "/api/fusion/recall/spaces") {
        creates++;
        return jsonResponse({ oops: true }); // malformed create → "cannot create"
      }
      return jsonResponse({});
    });
    expect(await resolveKBSpace(c)).toBeNull();
    expect(await resolveKBSpace(c)).toBeNull(); // inside the 30s window
    // The no-space cache held — exactly ONE list call (the body-less POST);
    // the bootstrap's agent-surface create also POSTs the same path.
    expect(
      calls.filter((x) => x.url.pathname === "/api/recall/spaces" && x.body === undefined),
    ).toHaveLength(1);
    expect(creates).toBe(1);
  });

  it("an envelope-wrapped space list still finds the space (the invisible-spaces regression)", async () => {
    const c = clients("https://t8.test", () =>
      jsonResponse({ success: true, data: { spaces: [{ id: "sp_agent", name: "Onyx Agent" }] } }),
    );
    expect((await resolveKBSpace(c))?.id).toBe("sp_agent");
  });

  it("kbSave's no-space error tells the MODEL to create_space (self-serve)", async () => {
    const c = clients("https://t9.test", (call) => {
      if (call.url.pathname === "/api/recall/spaces") return jsonResponse({ spaces: [] });
      return jsonResponse({ oops: true }); // every create route unusable
    });
    await expect(kbSave(c, { title: "Note", content: "body" })).rejects.toThrow(/create_space/);
  });

  it("the effective space is cached ACROSS client instances (fresh client per tool call)", async () => {
    let lists = 0;
    const handler = (call: MockCall) => {
      if (call.url.pathname === "/api/recall/spaces") {
        lists++;
        return jsonResponse({ spaces: [{ id: "sp_agent", name: "Onyx Agent" }] });
      }
      return jsonResponse({ results: [] });
    };
    const c1 = clients("https://t4.test", handler);
    const c2 = clients("https://t4.test", handler); // a NEW instance, same user
    expect((await resolveKBSpace(c1))?.id).toBe("sp_agent");
    expect((await resolveKBSpace(c2))?.id).toBe("sp_agent");
    expect(lists).toBe(1); // one resolution served both instances
  });
});

describe("space-scoped operations", () => {
  it("save/list with an explicit space never resolves (or creates) the default", async () => {
    const bodies: unknown[] = [];
    const c = clients("https://t5.test", (call) => {
      if (call.url.pathname === "/api/recall/documents") {
        bodies.push(call.body);
        if (call.method === "GET") {
          return jsonResponse({ documents: [{ id: "d1", filename: "a.md", chunks: 2 }] });
        }
        return jsonResponse({ id: "d_new", filename: "Deploy notes.md", chunks: 1 });
      }
      return jsonResponse({});
    });
    await kbSave(c, { title: "Deploy notes", content: "Use pnpm.", spaceId: "sp_research" });
    expect(bodies[0]).toMatchObject({ spaceId: "sp_research", text: "Use pnpm." });
    const items = await kbList(c, { spaceId: "sp_research" });
    expect(items).toHaveLength(1);
    // No default-space resolution round-trip happened.
    expect(calls.some((x) => x.url.pathname === "/api/recall/spaces")).toBe(false);
  });

  it("create_space creates the space, notifies, and invalidates the cache", async () => {
    const c = clients("https://t6.test", (call) => {
      if (call.url.pathname === "/api/recall/spaces") {
        return jsonResponse({ spaces: [{ id: "sp_agent", name: "Onyx Agent" }] });
      }
      if (call.url.pathname === "/api/fusion/recall/spaces") {
        return jsonResponse({ id: "sp_new", name: "Research", searchMode: "hybrid" });
      }
      return jsonResponse({});
    });
    expect((await resolveKBSpace(c))?.id).toBe("sp_agent");
    const space = await kbCreateSpace(c, { name: "Research", description: "Long-term work" });
    expect(space.id).toBe("sp_new");
    // The cached resolution was dropped — the next call re-lists (the
    // create itself also POSTs /api/recall/spaces with a body, so count
    // only the body-less LIST calls).
    await resolveKBSpace(c);
    expect(
      calls.filter((x) => x.url.pathname === "/api/recall/spaces" && x.body === undefined),
    ).toHaveLength(2);
  });
});

describe("change events (the UI's live refresh signal)", () => {
  it("every mutation fires KB_CHANGED_EVENT", async () => {
    const fired: number[] = [];
    const listener = () => fired.push(Date.now());
    window.addEventListener(KB_CHANGED_EVENT, listener);
    try {
      const c = clients("https://t7.test", (call) => {
        if (call.url.pathname === "/api/recall/spaces") {
          return jsonResponse({ spaces: [{ id: "sp_agent", name: "Onyx Agent" }] });
        }
        return jsonResponse({ id: "d_new", filename: "Note.md", chunks: 1 });
      });
      await kbSave(c, { title: "Note", content: "body" });
      await kbDelete(c, "d_new");
      expect(fired.length).toBeGreaterThanOrEqual(2);
    } finally {
      window.removeEventListener(KB_CHANGED_EVENT, listener);
    }
  });
});
