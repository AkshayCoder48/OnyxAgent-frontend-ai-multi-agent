/**
 * Retry-policy wiring tests (user directive: "make the app retry 5 times
 * if errors and detect the type of errors"): source pins proving the
 * central classifier + the 5-retry budget actually reach the call
 * surfaces — the foreground provider loop (runtime.ts). (The Recall client
 * surface was removed with
 * the Knowledge Base in 3ec950f.) The behavioral unit tests
 * live in utils/retry.test.ts (the utility); these pins guard the
 * WIRING, the repo's established source-pin style.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isRetryableKind } from "./retry";

const read = (rel: string) => readFileSync(rel, "utf8");
const RUNTIME = read("src/lib/agent/runtime.ts");

describe("retry wiring — the foreground provider loop (runtime.ts)", () => {
  // MODERNIZED: the old classifyHttpStatus/PROVIDER_MAX_RETRIES=5 loop was
  // replaced by the bounded transient ladder (PRD §7.3 / user report
  // 2026-10-21) — connect-class failures fast-fail at 5 attempts, everything
  // else caps at 8, and rate limits WAIT (bounded exponential) instead of
  // blind-retrying at the response level.
  it("runs a bounded transient ladder with a fast-fail path for connect-level failures", () => {
    expect(RUNTIME).toContain("const TRANSIENT_RETRY_MAX = 8;");
    expect(RUNTIME).toMatch(/let transientRetriesThisTurn = 0;/);
    expect(RUNTIME).toContain(
      "transientCeiling = isConnectLevelFailure ? 5 : TRANSIENT_RETRY_MAX",
    );
    expect(RUNTIME).toMatch(/transientRetriesThisTurn < transientCeiling/);
  });

  it("classifies every failure and retries only the transient kinds", () => {
    // Gateway 502/503/504 blips: up to 2 quick retries (the request never
    // reached the model). Rate limits: no response-level auto-retry — the
    // turn-level ladder waits instead. Transport-class failures retry
    // with a round rewind.
    expect(RUNTIME).toMatch(
      /response\.status === 502 \|\| response\.status === 503 \|\| response\.status === 504/,
    );
    expect(RUNTIME).toContain("gatewayRetries < 2");
    expect(RUNTIME).toContain("No rate-limit auto-retry (removed per user request)");
    expect(RUNTIME).toMatch(/const isRateLimit =/);
    expect(RUNTIME).toContain("rateLimitRetriesThisTurn < RATE_LIMIT_MAX_ATTEMPTS");
    expect(RUNTIME).toMatch(/const isTransientTransport =/);
    // The shared classifier still pins its own kinds (pinned in retry.test.ts).
    expect(isRetryableKind("rate_limit")).toBe(true);
    expect(isRetryableKind("auth")).toBe(false);
    expect(isRetryableKind("bad_request")).toBe(false);
  });

  it("rate limits wait on a bounded exponential ladder (5s→120s) instead of a fixed delay", () => {
    // The provider Retry-After is no longer trusted; the turn-level ladder
    // waits 5s→120s (capped exponential) and resumes the SAME round.
    expect(RUNTIME).toContain("RATE_LIMIT_MAX_ATTEMPTS = 8");
    expect(RUNTIME).toContain(
      "Math.min(5000 * 2 ** (rateLimitRetriesThisTurn - 1), 120_000)",
    );
  });

  it("retries transient transport throws but NEVER a user stop", () => {
    // USER STOP ≠ ERROR: an aborted signal settles quietly with stopReason
    // "aborted" — only non-abort transport failures enter the retry ladder,
    // and every retry rewinds the round first (round_retry) so re-streamed
    // content never duplicates.
    expect(RUNTIME).toMatch(/if \(signal\?\.aborted\) \{/);
    expect(RUNTIME).toContain('stopReason: "aborted"');
    expect(RUNTIME).toContain('type: "round_retry"');
  });

  it("keeps the 400 self-healing ladder (fix the request, don't blind-retry it)", () => {
    expect(RUNTIME).toContain("PARAMETER SELF-HEALING");
    expect(RUNTIME).toContain("parseUnsupportedParam(errText)");
    expect(RUNTIME).toContain("strippedParams.add(badParam)");
  });

  it("gateway hiccups use a quick 2-retry ladder — the request never reached the model", () => {
    expect(RUNTIME).toContain("gatewayRetries === 1 ? 700 : 1600");
  });
});
