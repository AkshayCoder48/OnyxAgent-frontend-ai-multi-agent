/**
 * Retry-policy wiring tests (user directive: "make the app retry 5 times
 * if errors and detect the type of errors"): source pins proving the
 * central classifier + the 5-retry budget actually reach the call
 * surfaces — the foreground provider loop (runtime.ts) and the sandbox
 * runner (headless-agent.ts). (The Recall client surface was removed with
 * the Knowledge Base in 3ec950f.) The behavioral unit tests
 * live in utils/retry.test.ts (the utility); these pins guard the
 * WIRING, the repo's established source-pin style.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isRetryableKind } from "./retry";

const read = (rel: string) => readFileSync(rel, "utf8");
const RUNTIME = read("src/lib/agent/runtime.ts");
const RUNNER = read("src/lib/e2b/headless-agent.ts");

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

describe("retry wiring — the sandbox runner (headless-agent.ts)", () => {
  it("retries up to FIVE times (6 total attempts)", () => {
    expect(RUNNER).toContain("LLM_RETRIES = 6");
  });

  it("detects the error type before deciding to retry (_classify_llm_error)", () => {
    expect(RUNNER).toContain("def _classify_llm_error(exc):");
    // Retryable kinds.
    expect(RUNNER).toMatch(/if status == 429:\s*\n\s*return "rate_limit"/);
    expect(RUNNER).toMatch(/if code in \("provider_timeout", "network_error"\):/);
    expect(RUNNER).toContain('return "empty_response"');
    // Structural kinds return None — never retried.
    expect(RUNNER).toMatch(/if code == "stream_interrupted":\s*\n\s*return None/);
    expect(RUNNER).toMatch(/if code == "config_error":\s*\n\s*return None/);
    expect(RUNNER).toMatch(/if status in \(408, 409\) or status >= 500:/);
  });

  it("carries the provider's Retry-After into the retry ladder", () => {
    expect(RUNNER).toContain('err.retry_after = max(0.0, float(ra))');
    expect(RUNNER).toMatch(/if kind == "rate_limit":\s*\n\s*ra = getattr\(exc, "retry_after", None\)/);
    expect(RUNNER).toMatch(/min\(float\(ra\), 60\.0\)/);
  });

  it("reports the detected kind on every retry (provider.request_retry)", () => {
    expect(RUNNER).toMatch(/"error_kind": kind,/);
  });

  it("NEVER re-sends a stream that already delivered content (the duplicate guard)", () => {
    // DeltaBatcher.flush marks emission; llm_chat resets the slate per
    // attempt; a failure after emission is typed stream_interrupted.
    expect(RUNNER).toContain("_mark_content_emitted()");
    expect(RUNNER).toContain("CONTENT_EMITTED[0] = False");
    expect(RUNNER).toContain("if _llm_attempt_emitted():");
    expect(RUNNER).toContain('None, "stream_interrupted")');
  });

  it("keeps the structural ladders (model fallback / stream-off / tool wire)", () => {
    expect(RUNNER).toContain("rung 0 — missing/rotated model");
    expect(RUNNER).toContain("rung A — explicit stream rejection");
    expect(RUNNER).toMatch(/tool_choice.*dropped/);
  });

  it("empty responses are retryable but never duplicated (nothing was emitted)", () => {
    expect(RUNNER).toContain(
      '"empty streaming response from the model gateway", None, "empty_response"',
    );
  });
});
