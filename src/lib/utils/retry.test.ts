/**
 * Retry + error-classification tests (user directive: "retry 5 times,
 * detect the type of errors"): kind detection from statuses/bodies/throws,
 * the 5-retry budget, per-kind backoff ladders, Retry-After honoring, the
 * bounded wait budget, and the never-retry rules (user abort, structural
 * 4xx, a stream that already delivered content).
 */

import { describe, expect, it, vi } from "vitest";
import {
  RETRY_KIND_LABEL,
  classifyHttpStatus,
  classifyThrown,
  isRetryableKind,
  parseRetryAfterMs,
  withRetry,
  type RetryAttempt,
} from "./retry";

const noSleep = async () => undefined;

describe("classifyHttpStatus — error type detection", () => {
  it("detects transient kinds (retryable)", () => {
    expect(classifyHttpStatus(500)).toBe("server");
    expect(classifyHttpStatus(502)).toBe("server");
    expect(classifyHttpStatus(503)).toBe("server");
    expect(classifyHttpStatus(504)).toBe("server");
    expect(classifyHttpStatus(408)).toBe("timeout");
    expect(classifyHttpStatus(429)).toBe("rate_limit");
    expect(classifyHttpStatus(529)).toBe("rate_limit");
  });

  it("detects rate limits HIDING in 400/500 bodies (the gateway's real intent)", () => {
    expect(classifyHttpStatus(400, "rate limit exceeded for this key")).toBe("rate_limit");
    expect(classifyHttpStatus(500, "Quota exceeded — resource_exhausted")).toBe("rate_limit");
  });

  it("detects structural kinds (fail immediately — never retried)", () => {
    expect(classifyHttpStatus(401)).toBe("auth");
    expect(classifyHttpStatus(403)).toBe("forbidden");
    expect(classifyHttpStatus(404)).toBe("not_found");
    expect(classifyHttpStatus(400, "unsupported parameter")).toBe("bad_request");
    expect(classifyHttpStatus(422, "invalid body")).toBe("validation");
  });

  it("409 splits by body: a real version conflict vs generic server state", () => {
    expect(classifyHttpStatus(409, "expectedUpdatedAt mismatch — stale copy")).toBe("conflict");
    expect(classifyHttpStatus(409, "busy")).toBe("server");
  });
});

describe("classifyThrown — thrown objects", () => {
  it("a user abort is ABORTED, never network — a user stop is never retried", () => {
    expect(classifyThrown(new DOMException("The operation was aborted.", "AbortError"))).toBe("aborted");
    expect(isRetryableKind("aborted")).toBe(false);
  });

  it("network failures: fetch TypeErrors, socket resets, DNS", () => {
    expect(classifyThrown(new TypeError("Failed to fetch"))).toBe("network");
    expect(classifyThrown(new Error("read ECONNRESET"))).toBe("network");
    expect(classifyThrown(new Error("getaddrinfo ENOTFOUND example.test"))).toBe("network");
  });

  it("timeouts", () => {
    expect(classifyThrown(new Error("The operation timed out"))).toBe("timeout");
    expect(classifyThrown(new Error("Request timeout: 10000ms exceeded"))).toBe("timeout");
  });

  it("rate-limit + server text", () => {
    expect(classifyThrown(new Error("HTTP 429: Too Many Requests"))).toBe("rate_limit");
    expect(classifyThrown(new Error("502 Bad Gateway from upstream"))).toBe("server");
  });
});

describe("parseRetryAfterMs", () => {
  it("seconds form, HTTP-date form, garbage → null", () => {
    expect(parseRetryAfterMs("3")).toBe(3000);
    expect(parseRetryAfterMs("0")).toBe(0);
    expect(parseRetryAfterMs(null)).toBeNull();
    expect(parseRetryAfterMs("soon")).toBeNull();
    const future = new Date(Date.now() + 5000).toUTCString();
    const parsed = parseRetryAfterMs(future);
    expect(parsed).not.toBeNull();
    expect(parsed!).toBeGreaterThan(4000);
    expect(parsed!).toBeLessThanOrEqual(5000);
  });
});

describe("withRetry — the 5-retry policy", () => {
  it("retries a transient failure up to FIVE times, then succeeds (6 attempts total)", async () => {
    let calls = 0;
    const result = await withRetry(
      async () => {
        calls += 1;
        if (calls < 6) throw new TypeError("Failed to fetch");
        return "ok";
      },
      { sleep: noSleep },
    );
    expect(result).toBe("ok");
    expect(calls).toBe(6);
  });

  it("fails after the 5th retry (6 attempts, 5 retries — never more)", async () => {
    let calls = 0;
    const err = new Error("read ECONNRESET");
    await expect(
      withRetry(
        async () => {
          calls += 1;
          throw err;
        },
        { sleep: noSleep },
      ),
    ).rejects.toBe(err);
    expect(calls).toBe(6);
  });

  it("structural failures (auth/bad_request/not_found) fail on the FIRST attempt", async () => {
    for (const status of [401, 400, 404]) {
      let calls = 0;
      const kind = classifyHttpStatus(status);
      await expect(
        withRetry(
          async () => {
            calls += 1;
            throw Object.assign(new Error(`HTTP ${status}`), { status });
          },
          {
            sleep: noSleep,
            classify: (e) => classifyHttpStatus((e as { status: number }).status),
          },
        ),
      ).rejects.toThrow(`HTTP ${status}`);
      expect(calls).toBe(1);
      expect(isRetryableKind(kind)).toBe(false);
    }
  });

  it("a USER ABORT rethrows immediately — never retried, even mid-ladder", async () => {
    let calls = 0;
    const abort = new DOMException("aborted", "AbortError");
    await expect(
      withRetry(
        async () => {
          calls += 1;
          throw abort;
        },
        { sleep: noSleep },
      ),
    ).rejects.toBe(abort);
    expect(calls).toBe(1);
  });

  it("honors the provider's Retry-After instead of the backoff ladder", async () => {
    const waits: number[] = [];
    let calls = 0;
    await withRetry(
      async () => {
        calls += 1;
        if (calls === 1) throw Object.assign(new Error("rate limited"), { retryAfterMs: 2500 });
        return 1;
      },
      {
        sleep: async (ms) => {
          waits.push(ms);
        },
        retryAfterMsFrom: (e) => (e as { retryAfterMs?: number }).retryAfterMs ?? null,
      },
    );
    expect(waits[0]).toBe(2500); // the provider's own window, not our guess
  });

  it("waits grow exponentially and are capped (server ladder, no jitter floor breach)", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls += 1;
          throw new Error("502 Bad Gateway");
        },
        {
          retries: 5,
          baseDelayMs: 100,
          maxDelayMs: 400,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
      ),
    ).rejects.toThrow("502");
    expect(sleeps.length).toBe(5);
    // Jittered [ceil/2, ceil] windows: 100→[50,100], 200→[100,200],
    // 400→[200,400] capped — every wait within its window.
    for (const [i, ms] of sleeps.entries()) {
      const ceil = Math.min(400, 100 * Math.pow(2, i));
      expect(ms).toBeGreaterThanOrEqual(ceil / 2);
      expect(ms).toBeLessThanOrEqual(ceil);
    }
  });

  it("the TOTAL wait budget is bounded — give up early once spent", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls += 1;
          throw new Error("read ECONNRESET");
        },
        {
          baseDelayMs: 50,
          // ANY jitter path: wait1 ∈ [25,50] ≤ 60 always happens; wait2 ≥ 50
          // makes spent ≥ 75 > 60 → always breaks. Exactly one wait,
          // deterministic under jitter.
          maxTotalDelayMs: 60,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
      ),
    ).rejects.toThrow("ECONNRESET");
    expect(sleeps.length).toBe(1);
    expect(calls).toBe(2);
  });

  it("reports every retry through onRetry with the detected kind", async () => {
    const seen: RetryAttempt[] = [];
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls += 1;
          throw calls === 1 ? new TypeError("Failed to fetch") : new Error("HTTP 503");
        },
        {
          retries: 2,
          sleep: noSleep,
          onRetry: (a) => seen.push(a),
        },
      ),
    ).rejects.toThrow();
    expect(seen.map((s) => s.kind)).toEqual(["network", "server"]);
    expect(seen[0].attempt).toBe(1);
    expect(seen[1].attempt).toBe(2);
  });

  it("success on the first attempt never sleeps", async () => {
    const sleep = vi.fn(noSleep);
    const out = await withRetry(async () => 42, { sleep });
    expect(out).toBe(42);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("the kind labels are human words for logs/UI", () => {
    expect(RETRY_KIND_LABEL.rate_limit).toBe("rate limit");
    expect(RETRY_KIND_LABEL.auth).toBe("authentication error");
  });
});
