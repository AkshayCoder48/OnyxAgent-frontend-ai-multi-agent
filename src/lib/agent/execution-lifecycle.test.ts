import { describe, it, expect } from "vitest";
import {
  AtomicCheckpointManager,
  EXECUTION_LIFECYCLE_STATES,
  ToolIdempotencyLedger,
  buildRecoveryContext,
  canTransitionLifecycle,
  classifyExecutionError,
  computeBoundedRetry,
  evaluateExecutionHealth,
  isTerminalLifecycleState,
  loadExecutionRecordForConversation,
  normalizeLifecycleState,
  persistExecutionRecord,
  planRecoveryAction,
  reconcileStopVsCompletion,
  type CheckpointStoreAdapter,
  type ExecutionCheckpointPayload,
  type PersistentExecutionRecord,
} from "./execution-lifecycle";

function createMemoryStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function createMemoryCheckpointStore(): CheckpointStoreAdapter & { raw: Map<string, string> } {
  const raw = new Map<string, string>();
  return {
    raw,
    read: (k) => raw.get(k) ?? null,
    write: (k, v) => {
      raw.set(k, v);
    },
  };
}

function makeRecord(overrides: Partial<PersistentExecutionRecord> = {}): PersistentExecutionRecord {
  const now = 1_700_000_000_000;
  return {
    executionId: "exec_1",
    conversationId: "conv_1",
    assistantMessageId: "msg_1",
    lifecycleState: "RUNNING",
    stage: "thinking",
    provider: "openai",
    model: "gpt-4o",
    sandboxId: "sbx_1",
    attemptCount: 1,
    maxRetries: 5,
    checkpointSeq: 2,
    lastEventSeq: 12,
    completedToolsCount: 3,
    pendingToolsCount: 1,
    heartbeatAt: now - 5_000,
    lastProgressAt: now - 10_000,
    startedAt: now - 60_000,
    updatedAt: now - 5_000,
    completedAt: null,
    recoveryAttempts: 0,
    failureStage: null,
    failureReason: null,
    backupStatus: "idle",
    lastVerifiedBackupId: null,
    ...overrides,
  };
}

function makeCheckpointPayload(
  overrides: Partial<ExecutionCheckpointPayload> = {},
): ExecutionCheckpointPayload {
  return {
    version: 1,
    executionId: "exec_cp",
    conversationId: "conv_cp",
    checkpointSeq: 1,
    savedAt: 1_700_000_000_000,
    lifecycleState: "RUNNING",
    round: 1,
    lastEventSeq: 10,
    objective: "Build the billing service",
    partialOutput: "Step 1 done",
    completedToolIds: ["tc_1"],
    pendingToolIds: [],
    modifiedFiles: ["src/billing.ts"],
    todoSummary: [{ id: "t1", title: "Create billing module", status: "completed" }],
    sandboxId: "sbx_cp",
    workspaceBackupRef: null,
    ...overrides,
  };
}

describe("Unified Execution Lifecycle (PRD §§3-4, 6-7, 11-13, 24-27)", () => {
  it("defines all 13 PRD lifecycle states and enforces terminal immutability", () => {
    expect(EXECUTION_LIFECYCLE_STATES).toHaveLength(13);
    expect(isTerminalLifecycleState("COMPLETED")).toBe(true);
    expect(isTerminalLifecycleState("FAILED")).toBe(true);
    expect(isTerminalLifecycleState("CANCELLED")).toBe(true);
    expect(isTerminalLifecycleState("RUNNING")).toBe(false);
    expect(isTerminalLifecycleState("PAUSED")).toBe(false);

    // Legal non-terminal transitions
    expect(canTransitionLifecycle("QUEUED", "INITIALIZING")).toBe(true);
    expect(canTransitionLifecycle("INITIALIZING", "RUNNING")).toBe(true);
    expect(canTransitionLifecycle("RUNNING", "CHECKPOINTING")).toBe(true);
    expect(canTransitionLifecycle("RUNNING", "WAITING_FOR_TOOL")).toBe(true);
    expect(canTransitionLifecycle("RUNNING", "PAUSED")).toBe(true);
    expect(canTransitionLifecycle("PAUSED", "RECOVERING")).toBe(true);
    expect(canTransitionLifecycle("RECOVERING", "RUNNING")).toBe(true);
    expect(canTransitionLifecycle("RUNNING", "COMPLETED")).toBe(true);

    // Terminal states cannot transition to anything else (idempotent self only)
    expect(canTransitionLifecycle("COMPLETED", "RUNNING")).toBe(false);
    expect(canTransitionLifecycle("COMPLETED", "FAILED")).toBe(false);
    expect(canTransitionLifecycle("COMPLETED", "CANCELLED")).toBe(false);
    expect(canTransitionLifecycle("CANCELLED", "RUNNING")).toBe(false);
    expect(canTransitionLifecycle("FAILED", "COMPLETED")).toBe(false);
    expect(canTransitionLifecycle("COMPLETED", "COMPLETED")).toBe(true);
  });

  it("normalizes legacy runner states into canonical 13-state values", () => {
    expect(normalizeLifecycleState("queued")).toBe("QUEUED");
    expect(normalizeLifecycleState("starting")).toBe("INITIALIZING");
    expect(normalizeLifecycleState("thinking")).toBe("RUNNING");
    expect(normalizeLifecycleState("executing_tools")).toBe("WAITING_FOR_TOOL");
    expect(normalizeLifecycleState("waiting_provider")).toBe("WAITING_FOR_PROVIDER");
    expect(normalizeLifecycleState("awaiting_approval")).toBe("WAITING_FOR_USER");
    expect(normalizeLifecycleState("paused")).toBe("PAUSED");
    expect(normalizeLifecycleState("reconnecting")).toBe("RECONNECTING");
    expect(normalizeLifecycleState("recovering")).toBe("RECOVERING");
    expect(normalizeLifecycleState("completed")).toBe("COMPLETED");
    expect(normalizeLifecycleState("stopped")).toBe("CANCELLED");
    expect(normalizeLifecycleState("error")).toBe("FAILED");
  });

  it("persists execution records for instant restoration without clobbering terminal states", () => {
    const storage = createMemoryStorage();
    const running = makeRecord({ lifecycleState: "RUNNING", checkpointSeq: 1 });
    persistExecutionRecord(running, storage);
    expect(loadExecutionRecordForConversation("conv_1", storage)?.lifecycleState).toBe("RUNNING");

    const done = makeRecord({
      lifecycleState: "COMPLETED",
      completedAt: 1_700_000_010_000,
      checkpointSeq: 4,
    });
    persistExecutionRecord(done, storage);
    expect(loadExecutionRecordForConversation("conv_1", storage)?.lifecycleState).toBe("COMPLETED");

    // Stale running update for same execution must not resurrect a completed execution
    persistExecutionRecord(makeRecord({ lifecycleState: "RUNNING", checkpointSeq: 2 }), storage);
    expect(loadExecutionRecordForConversation("conv_1", storage)?.lifecycleState).toBe("COMPLETED");
  });

  it("writes atomic dual-slot checkpoints and falls back to previous valid slot on corruption", () => {
    const store = createMemoryCheckpointStore();
    const mgr = new AtomicCheckpointManager(store);

    const r1 = mgr.save(makeCheckpointPayload({ checkpointSeq: 1, completedToolIds: ["tc_1"] }));
    expect(r1.ok).toBe(true);

    const r2 = mgr.save(
      makeCheckpointPayload({
        checkpointSeq: 2,
        lifecycleState: "WAITING_FOR_TOOL",
        round: 2,
        lastEventSeq: 25,
        completedToolIds: ["tc_1", "tc_2"],
        partialOutput: "Step 2 done",
      }),
    );
    expect(r2.ok).toBe(true);

    // Normal load returns latest checkpoint
    const loaded = mgr.loadLatestValid("exec_cp");
    expect(loaded.source).toBe("current");
    expect(loaded.checkpoint?.checkpointSeq).toBe(2);

    // Inject corruption into primary checkpoint slot (truncated JSON)
    store.raw.set("onyx:ckpt:v1:exec_cp:current", '{"payload":{"checkpointSeq":2}');
    const recovered = mgr.loadLatestValid("exec_cp");
    expect(recovered.source).toBe("previous_fallback");
    expect(recovered.corruptedCurrent).toBe(true);
    expect(recovered.checkpoint?.checkpointSeq).toBe(1);
    expect(recovered.checkpoint?.completedToolIds).toEqual(["tc_1"]);

    // Inject checksum tampering into current slot (valid JSON, modified payload)
    const tampered = JSON.parse(store.raw.get("onyx:ckpt:v1:exec_cp:prev")!);
    tampered.payload.partialOutput = "TAMPERED";
    store.raw.set("onyx:ckpt:v1:exec_cp:current", JSON.stringify(tampered));
    const verifiedFallback = mgr.loadLatestValid("exec_cp");
    expect(verifiedFallback.source).toBe("previous_fallback");
    expect(verifiedFallback.checkpoint?.partialOutput).toBe("Step 1 done");
  });

  it("enforces tool idempotency so recovered runs never re-execute completed tools", () => {
    const ledger = new ToolIdempotencyLedger();

    // First dispatch allowed
    const check1 = ledger.check("exec_1", "tc_write_1", "write_file", { path: "a.txt" });
    expect(check1.execute).toBe(true);
    ledger.markDispatched("exec_1", "tc_write_1", "write_file", { path: "a.txt" });

    // While in-flight, duplicate dispatch is blocked
    const checkInFlight = ledger.check("exec_1", "tc_write_1", "write_file", { path: "a.txt" });
    expect(checkInFlight.execute).toBe(false);
    if (!checkInFlight.execute) expect(checkInFlight.reason).toBe("in_flight");

    // Once completed, replay returns cached result without re-running
    ledger.markCompleted(check1.key, "written_ok");
    const checkReplay = ledger.check("exec_1", "tc_write_1", "write_file", { path: "a.txt" });
    expect(checkReplay.execute).toBe(false);
    if (!checkReplay.execute) {
      expect(checkReplay.reason).toBe("already_completed");
      expect(checkReplay.cachedResult).toBe("written_ok");
    }

    // Failed tool call IS allowed to retry
    const cFail = ledger.check("exec_1", "tc_net_2", "web_fetch", { url: "https://x" });
    expect(cFail.execute).toBe(true);
    ledger.markDispatched("exec_1", "tc_net_2", "web_fetch", { url: "https://x" });
    ledger.markFailed(cFail.key, "timeout");
    expect(ledger.check("exec_1", "tc_net_2", "web_fetch", { url: "https://x" }).execute).toBe(true);

    // Restoring ledger from persisted entries preserves completed status
    const restored = new ToolIdempotencyLedger(ledger.list());
    expect(restored.completedIds()).toContain("tc_write_1");
    expect(restored.check("exec_1", "tc_write_1", "write_file", { path: "a.txt" }).execute).toBe(false);
  });

  it("classifies retryable vs non-retryable errors and computes bounded backoff with Retry-After", () => {
    const e429 = classifyExecutionError({ status: 429, message: "Too Many Requests" });
    expect(e429.retryable).toBe(true);
    expect(classifyExecutionError({ status: 503, message: "Service Unavailable" }).retryable).toBe(true);
    expect(classifyExecutionError({ message: "ECONNRESET" }).retryable).toBe(true);
    const e401 = classifyExecutionError({ status: 401, message: "Unauthorized" });
    expect(e401.retryable).toBe(false);
    expect(classifyExecutionError({ status: 400, message: "Invalid schema" }).retryable).toBe(false);

    // Honors Retry-After header when present
    const rateLimited = computeBoundedRetry({
      attempt: 1,
      error: e429,
      retryAfterHeader: "5",
      policy: { maxAttempts: 5 },
      random: () => 0.5,
    });
    expect(rateLimited.shouldRetry).toBe(true);
    expect(rateLimited.delayMs).toBeGreaterThanOrEqual(5_000);

    // Non-retryable fails immediately on attempt 1
    const authFail = computeBoundedRetry({
      attempt: 1,
      error: e401,
      policy: { maxAttempts: 5 },
    });
    expect(authFail.shouldRetry).toBe(false);

    // Exhausted retry budget stops retrying
    const exhausted = computeBoundedRetry({
      attempt: 5,
      error: classifyExecutionError({ status: 503, message: "Down" }),
      policy: { maxAttempts: 5 },
    });
    expect(exhausted.shouldRetry).toBe(false);
  });

  it("evaluates multi-signal execution health without false-killing paused or single-missed-beat tasks", () => {
    const now = 1_700_000_100_000;

    // Paused sandbox is NOT stale/dead
    const pausedHealth = evaluateExecutionHealth({
      lifecycleState: "PAUSED",
      now,
      lastHeartbeatAt: now - 300_000,
      lastEventAt: now - 300_000,
      runnerAlive: false,
      sandboxReachable: false,
      sandboxPaused: true,
      consecutiveMissedHeartbeats: 5,
    });
    expect(pausedHealth.verdict).toBe("paused");

    // Single missed heartbeat (25s old) is healthy, not stale
    const singleMiss = evaluateExecutionHealth({
      lifecycleState: "RUNNING",
      now,
      lastHeartbeatAt: now - 25_000,
      lastEventAt: now - 25_000,
      runnerAlive: true,
      sandboxReachable: true,
      sandboxPaused: false,
      consecutiveMissedHeartbeats: 1,
    });
    expect(singleMiss.verdict).toBe("healthy");

    // Long tool execution extends stale window
    const longTool = evaluateExecutionHealth({
      lifecycleState: "WAITING_FOR_TOOL",
      now,
      lastHeartbeatAt: now - 90_000,
      lastEventAt: now - 90_000,
      runnerAlive: true,
      sandboxReachable: true,
      sandboxPaused: false,
      consecutiveMissedHeartbeats: 1,
      inLongToolExecution: true,
    });
    expect(longTool.verdict).toBe("healthy");

    // Stale heartbeat + dead runner + 3 missed checks = stale_needs_recovery
    const deadWorker = evaluateExecutionHealth({
      lifecycleState: "RUNNING",
      now,
      lastHeartbeatAt: now - 90_000,
      lastEventAt: now - 90_000,
      runnerAlive: false,
      sandboxReachable: true,
      sandboxPaused: false,
      consecutiveMissedHeartbeats: 3,
    });
    expect(deadWorker.verdict).toBe("stale_needs_recovery");
  });

  it("plans autonomous recovery actions cleanly and reconciles Stop vs Completion race", () => {
    const healthyVerdict = { verdict: "healthy" as const, reasons: ["ok"] };
    const staleVerdict = { verdict: "stale_needs_recovery" as const, reasons: ["dead"] };

    // Completed run never regenerates
    expect(
      planRecoveryAction({
        lifecycleState: "COMPLETED",
        stopRequested: false,
        health: staleVerdict,
        sandboxExists: false,
        sandboxPaused: false,
        hasVerifiedWorkspaceBackup: true,
        recoveryAttempts: 0,
      }).action,
    ).toBe("none_terminal");

    // Healthy running execution reconnects stream
    expect(
      planRecoveryAction({
        lifecycleState: "RUNNING",
        stopRequested: false,
        health: healthyVerdict,
        sandboxExists: true,
        sandboxPaused: false,
        hasVerifiedWorkspaceBackup: false,
        recoveryAttempts: 0,
      }).action,
    ).toBe("resume_stream");

    // Paused sandbox -> resume_paused_sandbox
    expect(
      planRecoveryAction({
        lifecycleState: "PAUSED",
        stopRequested: false,
        health: { verdict: "paused", reasons: ["paused"] },
        sandboxExists: true,
        sandboxPaused: true,
        hasVerifiedWorkspaceBackup: true,
        recoveryAttempts: 0,
      }).action,
    ).toBe("resume_paused_sandbox");

    // Permanent sandbox loss with verified backup -> restore_workspace_and_relaunch
    expect(
      planRecoveryAction({
        lifecycleState: "RUNNING",
        stopRequested: false,
        health: staleVerdict,
        sandboxExists: false,
        sandboxPaused: false,
        hasVerifiedWorkspaceBackup: true,
        recoveryAttempts: 0,
      }).action,
    ).toBe("restore_workspace_and_relaunch");

    // Bounded recovery exhaustion -> fail_exhausted
    expect(
      planRecoveryAction({
        lifecycleState: "RUNNING",
        stopRequested: false,
        health: staleVerdict,
        sandboxExists: false,
        sandboxPaused: false,
        hasVerifiedWorkspaceBackup: true,
        recoveryAttempts: 3,
        maxRecoveryAttempts: 3,
      }).action,
    ).toBe("fail_exhausted");

    // Recovery context includes objective, completed tools, and instructions
    const ctx = buildRecoveryContext({
      checkpoint: makeCheckpointPayload(),
      completedTools: [
        {
          idempotencyKey: "k1",
          toolCallId: "tc_1",
          toolName: "write_file",
          argsDigest: "abcd",
          status: "completed",
          startedAt: 1000,
          completedAt: 2000,
          result: "wrote src/billing.ts",
          attempts: 1,
          replayedCount: 0,
        },
      ],
      workspaceRestoredFromBackup: "snap_123",
    });
    expect(ctx).toContain("Build the billing service");
    expect(ctx).toContain("write_file");
    expect(ctx).toContain("snap_123");
    expect(ctx).toContain("Do not restart or repeat completed work");

    // Stop vs Completion race: completed first wins; stop before completion cancels
    expect(
      reconcileStopVsCompletion({
        currentState: "COMPLETED",
        stopRequestedAt: 2000,
        completedAt: 1500,
        hasFinalOutput: true,
      }).finalState,
    ).toBe("COMPLETED");
    expect(
      reconcileStopVsCompletion({
        currentState: "RUNNING",
        stopRequestedAt: 1500,
        completedAt: null,
        hasFinalOutput: false,
      }).finalState,
    ).toBe("CANCELLED");
  });
});
