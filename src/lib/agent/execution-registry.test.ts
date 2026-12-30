// PRD Part J §24 — Execution Reliability Tests.
//
// Covers the centralized execution registry (PRD §12): completed
// tool-call ids can never execute again, running ids can never dispatch
// again, legitimate separate calls stay independent, results survive
// delivery failures, replayed events never duplicate history, snapshots
// survive task resumption — and the no-progress loop detector (§13).
import { describe, it, expect } from "vitest";
import {
  ExecutionRegistry,
  executionRegistry,
  detectNoProgressLoop,
  hashArgs,
  LOOP_THRESHOLDS,
  type ExecutionRecord,
} from "./execution-registry";

function rec(partial: Partial<ExecutionRecord>): ExecutionRecord {
  return {
    executionId: partial.executionId ?? "exec-x",
    toolCallId: partial.toolCallId ?? "tc-x",
    taskId: partial.taskId ?? "task-1",
    sessionId: null,
    parentTaskId: null,
    toolName: partial.toolName ?? "run_python",
    argsHash: partial.argsHash ?? hashArgs({ code: "1+1" }),
    state: partial.state ?? "completed",
    result: partial.result,
    retryCount: partial.retryCount ?? 0,
    createdAt: partial.createdAt ?? 1_000,
    startedAt: partial.startedAt ?? 1_000,
    completedAt: partial.completedAt ?? 2_000,
    ...partial,
  } as ExecutionRecord;
}

describe("ExecutionRegistry — PRD §12 duplicate-execution safeguards", () => {
  it("claims a fresh execution and allows it", () => {
    const r = new ExecutionRegistry();
    const claim = r.claimExecution({
      toolCallId: "tc-1",
      taskId: "t1",
      toolName: "run_python",
      args: { code: "print(1)" },
    });
    expect(claim.ok).toBe(true);
    if (claim.ok) {
      expect(claim.record.state).toBe("running");
      expect(claim.record.argsHash).toBe(hashArgs({ code: "print(1)" }));
    }
  });

  it("§12.1 — a COMPLETED tool_call_id never executes again; the recorded result replays", () => {
    const r = new ExecutionRegistry();
    r.claimExecution({ toolCallId: "tc-1", taskId: "t1", toolName: "web_search", args: { query: "x" } });
    r.settleExecution("tc-1", "completed", { results: [1, 2, 3] });

    const second = r.claimExecution({ toolCallId: "tc-1", taskId: "t1", toolName: "web_search" });
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.reason).toBe("already_completed");
      // §12.4 — the successful result is preserved for replay.
      expect(second.record.result).toEqual({ results: [1, 2, 3] });
    }
  });

  it("§12.2 — a RUNNING tool_call_id never dispatches again", () => {
    const r = new ExecutionRegistry();
    r.claimExecution({ toolCallId: "tc-run", taskId: "t1", toolName: "run_terminal" });
    const second = r.claimExecution({ toolCallId: "tc-run", taskId: "t1", toolName: "run_terminal" });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toBe("already_running");
  });

  it("§12.3 — a cancelled/timed-out id is re-claimable when its task resumes (revive, not duplicate)", () => {
    const r = new ExecutionRegistry();
    r.claimExecution({ toolCallId: "tc-c", taskId: "t1", toolName: "run_python" });
    r.settleExecution("tc-c", "cancelled");
    const revived = r.claimExecution({ toolCallId: "tc-c", taskId: "t1", toolName: "run_python" });
    expect(revived.ok).toBe(true);
    // Still exactly ONE record for the id (never a duplicate entry).
    expect(r.taskHistory("t1").length).toBe(1);
  });

  it("different tool-call ids stay independent even with identical names and args (§12 last paragraph)", () => {
    const r = new ExecutionRegistry();
    for (const id of ["tc-a", "tc-b", "tc-c"]) {
      const claim = r.claimExecution({ toolCallId: id, taskId: "t1", toolName: "read_file", args: { path: "same.md" } });
      expect(claim.ok).toBe(true);
    }
    const history = r.taskHistory("t1");
    expect(history.length).toBe(3);
    expect(history.every((h) => h.toolName === "read_file")).toBe(true);
  });

  it("§12.7 — the same id only ever creates ONE record (SSE reconnect cannot duplicate history)", () => {
    const r = new ExecutionRegistry();
    r.claimExecution({ toolCallId: "tc-d", taskId: "t1", toolName: "web_fetch" });
    r.claimExecution({ toolCallId: "tc-d", taskId: "t1", toolName: "web_fetch" });
    r.claimExecution({ toolCallId: "tc-d", taskId: "t1", toolName: "web_fetch" });
    expect(r.taskHistory("t1").length).toBe(1);
  });

  it("§12.6 — seenEvent dedupes replayed events", () => {
    const r = new ExecutionRegistry();
    expect(r.seenEvent("evt-1")).toBe(true); // first sight
    expect(r.seenEvent("evt-1")).toBe(false); // replay — ignored
    expect(r.seenEvent("evt-1")).toBe(false);
    expect(r.seenEvent("evt-2")).toBe(true);
  });

  it("§12.8 — snapshot + restore preserve history across resumption; restore is idempotent", () => {
    const r = new ExecutionRegistry();
    r.claimExecution({ toolCallId: "tc-1", taskId: "t1", toolName: "run_python" });
    r.settleExecution("tc-1", "completed", { stdout: "ok" });
    const snap = r.snapshotTask("t1");

    const r2 = new ExecutionRegistry();
    r2.restoreTask("t1", snap);
    r2.restoreTask("t1", snap); // idempotent — no duplicates
    const history = r2.taskHistory("t1");
    expect(history.length).toBe(1);
    expect(history[0]!.result).toEqual({ stdout: "ok" });
  });

  it("cancelInFlight settles every still-running record honestly as cancelled", () => {
    const r = new ExecutionRegistry();
    r.claimExecution({ toolCallId: "tc-run1", taskId: "t1", toolName: "run_python" });
    r.claimExecution({ toolCallId: "tc-run2", taskId: "t1", toolName: "web_search" });
    r.claimExecution({ toolCallId: "tc-done", taskId: "t1", toolName: "read_file" });
    r.settleExecution("tc-done", "completed", "contents");

    const cancelled = r.cancelInFlight("t1");
    expect(cancelled.map((c) => c.toolCallId).sort()).toEqual(["tc-run1", "tc-run2"]);
    expect(r.getRecord("tc-run1")!.state).toBe("cancelled");
    expect(r.getRecord("tc-done")!.state).toBe("completed"); // untouched
  });

  it("hashArgs is stable across key order and ignores nothing else", () => {
    expect(hashArgs({ a: 1, b: 2 })).toBe(hashArgs({ b: 2, a: 1 }));
    expect(hashArgs({ a: 1 })).not.toBe(hashArgs({ a: 2 }));
    expect(hashArgs(undefined)).toBe("∅");
  });

  it("the module-level singleton is exported and usable", () => {
    expect(executionRegistry).toBeInstanceOf(ExecutionRegistry);
    const claim = executionRegistry.claimExecution({
      toolCallId: `singleton-${Math.random()}`,
      taskId: "singleton-task",
      toolName: "run_python",
    });
    expect(claim.ok).toBe(true);
  });
});

describe("detectNoProgressLoop — PRD §13 thresholds", () => {
  it("does not trip on healthy progress", () => {
    const history = [
      rec({ toolCallId: "a", state: "completed", result: { stdout: "1" } }),
      rec({ toolCallId: "b", state: "completed", result: { stdout: "2" } }),
      rec({ toolCallId: "c", state: "completed", result: { stdout: "3" } }),
    ];
    const verdict = detectNoProgressLoop(history);
    expect(verdict.tripped).toBe(false);
    expect(verdict.historyNote).toBeNull();
  });

  it("trips on 3 consecutive identical calls (same tool + args) that made no progress", () => {
    const history = [
      rec({ toolCallId: "a", state: "failed", toolName: "web_fetch", argsHash: "h1" }),
      rec({ toolCallId: "b", state: "failed", toolName: "web_fetch", argsHash: "h1" }),
      rec({ toolCallId: "c", state: "failed", toolName: "web_fetch", argsHash: "h1" }),
    ];
    const verdict = detectNoProgressLoop(history);
    expect(verdict.tripped).toBe(true);
    expect(verdict.reason).toBe("identical_calls");
    expect(verdict.run.length).toBe(3);
    // §13.5 — relevant history rides along for the agent.
    expect(verdict.historyNote).toContain("web_fetch");
    expect(verdict.historyNote).toContain("failed");
  });

  it("does NOT trip identical calls when every one of them made real progress (legitimate repetition)", () => {
    const history = [
      rec({ toolCallId: "a", state: "completed", toolName: "run_python", argsHash: "h1", result: { stdout: "pass" } }),
      rec({ toolCallId: "b", state: "completed", toolName: "run_python", argsHash: "h1", result: { stdout: "pass" } }),
      rec({ toolCallId: "c", state: "completed", toolName: "run_python", argsHash: "h1", result: { stdout: "pass" } }),
    ];
    const verdict = detectNoProgressLoop(history);
    expect(verdict.tripped).toBe(false);
  });

  it("trips on 4 consecutive executions without meaningful progress", () => {
    // Different tools + args (so the identical-calls check does NOT fire) —
    // four DIFFERENT no-progress executions in a row.
    const history = [
      rec({ toolCallId: "a", state: "completed", toolName: "run_python", argsHash: "h1", result: {} }),
      rec({ toolCallId: "b", state: "failed", toolName: "web_fetch", argsHash: "h2", result: { error: { code: "X" } } }),
      rec({ toolCallId: "c", state: "completed", toolName: "read_file", argsHash: "h3", result: undefined }),
      rec({ toolCallId: "d", state: "failed", toolName: "web_search", argsHash: "h4", result: { error: { code: "Y" } } }),
    ];
    const verdict = detectNoProgressLoop(history);
    expect(verdict.tripped).toBe(true);
    expect(verdict.reason).toBe("no_progress");
  });

  it("trips on 3 identical failed retries", () => {
    const history = [
      rec({ toolCallId: "a", state: "failed", toolName: "run_python", argsHash: "same" }),
      rec({ toolCallId: "b", state: "failed", toolName: "run_python", argsHash: "same" }),
      rec({ toolCallId: "c", state: "failed", toolName: "run_python", argsHash: "same" }),
    ];
    const verdict = detectNoProgressLoop(history);
    expect(verdict.tripped).toBe(true);
    expect(verdict.reason).toBe("identical_calls"); // both apply; identical-calls fires first
    expect(verdict.run.length).toBeGreaterThanOrEqual(3);
  });

  it("uses the configured thresholds and returns an empty verdict for empty history", () => {
    expect(detectNoProgressLoop([]).tripped).toBe(false);
    expect(LOOP_THRESHOLDS.consecutiveIdenticalCalls).toBe(3);
    expect(LOOP_THRESHOLDS.consecutiveNoProgress).toBe(4);
    expect(LOOP_THRESHOLDS.consecutiveIdenticalFailures).toBe(3);
  });
});

// ── PRD 3 (2026-12-30): RETRY CONTINUITY ───────────────────────────────────
describe("retry continuity (PRD 3): only the failed operation is retried, with a visible retrying state", () => {
  it("a fresh claim matching a FAILED call's signature marks the failed record 'retrying' and returns it as retryOf", () => {
    const reg = new ExecutionRegistry();
    const args = { path: "a.txt" };
    // First attempt fails.
    const first = reg.claimExecution({ toolCallId: "call-1", taskId: "t1", toolName: "edit_file", args });
    expect(first.ok).toBe(true);
    reg.settleExecution("call-1", "failed", { error: { code: "X" } });

    // The retry arrives under a NEW id with the SAME signature.
    const retry = reg.claimExecution({ toolCallId: "call-2", taskId: "t1", toolName: "edit_file", args });
    expect(retry.ok).toBe(true);
    if (retry.ok) {
      expect(retry.retryOf?.toolCallId).toBe("call-1");
      expect(retry.retryOf?.state).toBe("retrying");
    }
    // The failed record visibly flips to retrying.
    expect(reg.getRecord("call-1")?.state).toBe("retrying");
  });

  it("different signatures never mark retrying (independent calls stay independent)", () => {
    const reg = new ExecutionRegistry();
    const a = reg.claimExecution({ toolCallId: "c1", taskId: "t1", toolName: "edit_file", args: { path: "a" } });
    expect(a.ok).toBe(true);
    reg.settleExecution("c1", "failed", { error: {} });
    // A DIFFERENT operation (other args) is not a retry of the failed one.
    const other = reg.claimExecution({ toolCallId: "c2", taskId: "t1", toolName: "edit_file", args: { path: "b" } });
    expect(other.ok).toBe(true);
    if (other.ok) expect(other.retryOf).toBeNull();
    expect(reg.getRecord("c1")?.state).toBe("failed");
  });

  it("when the retried attempt settles, the old retrying record follows its outcome (never stuck on retrying)", () => {
    const reg = new ExecutionRegistry();
    const args = { path: "a.txt" };
    reg.claimExecution({ toolCallId: "r1", taskId: "t1", toolName: "edit_file", args });
    reg.settleExecution("r1", "failed", { error: {} });
    reg.claimExecution({ toolCallId: "r2", taskId: "t1", toolName: "edit_file", args });
    expect(reg.getRecord("r1")?.state).toBe("retrying");
    // The retry SUCCEEDS → the old failed-then-retried card settles completed.
    reg.settleExecution("r2", "completed", { ok: true });
    expect(reg.getRecord("r1")?.state).toBe("completed");
    expect(reg.getRecord("r2")?.state).toBe("completed");
  });

  it("the singleton exports markRetrying for explicit callers", () => {
    expect(typeof executionRegistry.markRetrying).toBe("function");
  });
});
