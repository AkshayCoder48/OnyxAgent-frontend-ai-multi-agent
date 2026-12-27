// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cacheWorkerContext,
  getCachedWorkerContext,
  workerContextFromHeaders,
} from "./worker-context-cache";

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

describe("workerContextFromHeaders (self-sufficient 55s stream windows)", () => {
  // The long-job streaming fix: every stream (re)open attaches the vault's
  // worker record as request headers, so a window that lands on a COLD
  // serverless instance still reaches the user's Worker. Before this, a
  // cold window skipped the live pipe and (pre jobUnknown-fix) answered
  // the rollover with a bogus terminal done{FAILED} that permanently
  // killed the client's live pump — long jobs then streamed nothing while
  // they kept running server-side.
  it("builds the context from a valid header pair", () => {
    expect(
      workerContextFromHeaders("https://w.example.workers.dev", "s3cret"),
    ).toEqual({ workerUrl: "https://w.example.workers.dev", workerAuthSecret: "s3cret" });
  });

  it("trims whitespace around the header values", () => {
    expect(workerContextFromHeaders("  https://w.example.workers.dev  ", " s3cret ")).toEqual(
      ctx,
    );
  });

  it("returns null when either header is missing", () => {
    expect(workerContextFromHeaders(null, "s3cret")).toBeNull();
    expect(workerContextFromHeaders("https://w.example.workers.dev", null)).toBeNull();
    expect(workerContextFromHeaders(null, null)).toBeNull();
  });

  it("returns null when either header is blank (older clients / non-CF lanes)", () => {
    expect(workerContextFromHeaders("", "s3cret")).toBeNull();
    expect(workerContextFromHeaders("https://w.example.workers.dev", "   ")).toBeNull();
  });
});
