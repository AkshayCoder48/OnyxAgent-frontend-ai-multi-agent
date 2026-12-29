import { describe, expect, it } from "vitest";
import { HEADLESS_RUNNER_PY, HEADLESS_RUNNER_VERSION } from "./headless-agent";

/**
 * FULL TOOL-RESULT EVENTS (user round 15: "image search and video search
 * output and cutting a bit causing rendering to failed and show raw").
 *
 * The runner used to emit `tool.result` events with the payload sliced to
 * 4000 chars (`str(result)[:4000]`). Image/video search envelopes are 4–30
 * KB, so they arrived CUT mid-string: the UI's JSON.parse threw, the
 * generative cards never rendered, and the raw truncated JSON dumped into
 * the chat. v18 ships the FULL result in the event (the model-facing
 * truncate() cap stays).
 */
describe("headless runner tool.result event payload (v18+)", () => {
  it("bumps the runner version so live sandboxes redeploy the fixed script", () => {
    // v20: native image/video search + native HF workspace snapshots
    // (push_workspace / git_commit / retrieve_workspace / git_pull run
    // inside the sandbox with no open app session — the 40s bridge
    // fastfail fix).
    // v24: universal ask_user field + runner-side confirm gate (PRD-A).
    expect(HEADLESS_RUNNER_VERSION).toBeGreaterThanOrEqual(20);
    // v25: DeltaBatcher first-token flush (PRD §7 real-time streaming).
    expect(HEADLESS_RUNNER_PY).toContain("RUNNER_VERSION = 25");
  });

  it("never slices the tool.result event payload to 4000 chars", () => {
    // The three historical cut sites (live dispatch, ledger replay,
    // interrupted-run reconciliation) must all ship the complete result.
    expect(HEADLESS_RUNNER_PY).not.toContain('str(result)[:4000]');
    expect(HEADLESS_RUNNER_PY).not.toContain("cached_result[:4000]");
    expect(HEADLESS_RUNNER_PY).not.toContain("reconcile_payload[:4000]");
  });

  it("emits the FULL result field on every tool.result event path", () => {
    // Live dispatch / ledger replay / interrupted-run reconciliation — each
    // event path ships its complete payload (the model-facing truncate()
    // cap on `result` itself stays; only the event cut is gone).
    expect(HEADLESS_RUNNER_PY).toContain('"result": result,');
    expect(HEADLESS_RUNNER_PY).toContain('"result": cached_result,');
    expect(HEADLESS_RUNNER_PY).toContain('"result": reconcile_payload,');
  });
});
