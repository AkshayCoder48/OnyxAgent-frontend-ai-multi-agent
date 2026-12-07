/**
 * Retry-policy wiring tests (user directive: "make the app retry 5 times
 * if errors and detect the type of errors"): source pins proving the
 * central classifier + the 5-retry budget actually reach the three call
 * surfaces — the foreground provider loop (runtime.ts), the sandbox runner
 * (headless-agent.ts) and the Recall client. The behavioral unit tests
 * live in utils/retry.test.ts (the utility) and
 * onyxbase/recall-client.test.ts (the client); these pins guard the
 * WIRING, the repo's established source-pin style.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isRetryableKind } from "./retry";

const read = (rel: string) => readFileSync(rel, "utf8");
const RUNTIME = read("src/lib/agent/runtime.ts");
const RUNNER = read("src/lib/e2b/headless-agent.ts");
const RECALL = read("src/lib/onyxbase/recall-client.ts");

describe("retry wiring — the foreground provider loop (runtime.ts)", () => {
  it("imports the central classifier and enforces the 5-retry budget", () => {
    expect(RUNTIME).toContain('from "@/lib/utils/retry"');
    expect(RUNTIME).toContain("const PROVIDER_MAX_RETRIES = 5;");
    expect(RUNTIME).toMatch(/let providerRetries = 0;/);
    expect(RUNTIME).toMatch(/providerRetries < PROVIDER_MAX_RETRIES/);
  });

  it("classifies every failed response and retries only transient kinds", () => {
    // The decision rides classifyHttpStatus + isRetryableKind, not a
    // hand-rolled status list.
    expect(RUNTIME).toContain("classifyHttpStatus(response.status, errorBodyText, response.headers)");
    expect(RUNTIME).toMatch(/isRetryableKind\(retryKind\)/);
    // Rate limits detect even when hidden in 400/500 bodies.
    expect(isRetryableKind("rate_limit")).toBe(true);
    expect(isRetryableKind("auth")).toBe(false);
    expect(isRetryableKind("bad_request")).toBe(false);
  });

  it("honors the provider's Retry-After in the retry delay", () => {
    expect(RUNTIME).toMatch(
      /parseRetryAfterSeconds\(response\.headers\.get\("retry-after"\)\)/,
    );
  });

  it("retries network-level fetch throws but NEVER a user stop", () => {
    // The fetch catch classifies the throw; "aborted" (the caller's signal
    // — the user pressed Stop) rethrows untouched.
    expect(RUNTIME).toContain("const kind = classifyThrown(e);");
    expect(RUNTIME).toContain('kind !== "aborted" && isRetryableKind(kind)');
    expect(RUNTIME).toMatch(/throw e; \/\/ the user's stop, a structural failure/);
  });

  it("keeps the 400 self-healing ladder (fix the request, don't blind-retry it)", () => {
    expect(RUNTIME).toContain("PARAMETER SELF-HEALING");
    expect(RUNTIME).toContain("parseUnsupportedParam(errText)");
    expect(RUNTIME).toContain("strippedParams.add(badParam)");
  });

  it("rate limits use a more respectful ladder than server blips", () => {
    expect(RUNTIME).toContain('retryKind === "rate_limit" ? 1500 : 700');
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

describe("retry wiring — the Recall client (recall-client.ts)", () => {
  it("runs every documented operation under the classified 5-retry policy", () => {
    expect(RECALL).toContain("withRetry(");
    expect(RECALL).toContain("retries: 5,");
  });

  it("transient statuses carry Retry-After; structural 4xx fails immediately", () => {
    expect(RECALL).toContain(
      'err.status != null && (err.status >= 500 || err.status === 429)',
    );
    expect(RECALL).toContain("parseRetryAfterMs(resp.headers.get(\"Retry-After\"))");
    expect(RECALL).toContain("retryAfterMsFrom:");
    expect(RECALL).toMatch(/throw err; \/\/ 4xx — classified structural, never retried/);
  });

  it("this client has no external signal — its AbortErrors are timeouts, not user stops", () => {
    expect(RECALL).toMatch(/always OUR timeout/);
  });
});
