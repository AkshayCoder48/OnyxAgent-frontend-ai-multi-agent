// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cacheWorkerContext, getCachedWorkerContext } from "./worker-context-cache";

const ctx = { workerUrl: "https://w.example.workers.dev", workerAuthSecret: "s3cret" };

describe("worker-context-cache (the SSE bridge BYOK gap fix)", () => {
  afterEach(() => {
    // Expire everything between tests.
    vi.restoreAllMocks();
    cacheWorkerContext("other-user", ctx); // no-op isolation helper below
  });

  it("returns undefined before any POST warms the cache", () => {
    expect(getCachedWorkerContext("never-seen")).toBeUndefined();
  });

  it("stores and returns the user's own worker context", () => {
    cacheWorkerContext("u1", ctx);
    expect(getCachedWorkerContext("u1")).toEqual(ctx);
  });

  it("never leaks one user's worker into another user's bridge", () => {
    cacheWorkerContext("u1", ctx);
    expect(getCachedWorkerContext("u2")).toBeUndefined();
  });

  it("rejects malformed records (missing secret/url)", () => {
    cacheWorkerContext("u3", { workerUrl: "", workerAuthSecret: "" });
    expect(getCachedWorkerContext("u3")).toBeUndefined();
    cacheWorkerContext("u3", null);
    expect(getCachedWorkerContext("u3")).toBeUndefined();
  });

  it("updates the context when the user re-provisions a new worker", () => {
    cacheWorkerContext("u4", ctx);
    const renewed = { workerUrl: "https://new.example.workers.dev", workerAuthSecret: "n3w" };
    cacheWorkerContext("u4", renewed);
    expect(getCachedWorkerContext("u4")).toEqual(renewed);
  });

  it("expires stale entries after the TTL so a rotated secret cannot linger", () => {
    const now = Date.now();
    const spy = vi.spyOn(Date, "now");
    spy.mockReturnValue(now);
    cacheWorkerContext("u5", ctx);
    spy.mockReturnValue(now + 10 * 60_000 + 1);
    expect(getCachedWorkerContext("u5")).toBeUndefined();
    spy.mockRestore();
  });
});
