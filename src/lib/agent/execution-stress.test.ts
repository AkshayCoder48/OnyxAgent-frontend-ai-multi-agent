import { describe, it, expect, beforeEach } from "vitest";
import { createSseBlockDecoder } from "./detached-run";
import {
  AtomicCheckpointManager,
  ToolIdempotencyLedger,
  loadExecutionRecordForConversation,
  persistExecutionRecord,
  type CheckpointStoreAdapter,
} from "./execution-lifecycle";
import { TurnPerf } from "./turn-perf";
import {
  redactSecrets,
  useExecutionProofStore,
} from "./execution-proof";
import {
  MemoryBackupStorageAdapter,
  createVerifiedSnapshot,
  loadAndVerifySnapshotForRestore,
} from "@/lib/e2b/workspace-backup";

describe("Stress, Streaming, Latency & Diagnostics Hardening (PRD §§14-16, 23, 28, 34)", () => {
  beforeEach(() => {
    useExecutionProofStore.getState().reset(null);
  });

  it("decodes UTF-8 multi-byte characters split across chunks, CRLF, and multi-event packets without corruption", () => {
    const blocks: Array<{ eventName: string; id: number | null; data: string }> = [];
    const decoder = createSseBlockDecoder((b) => blocks.push(b));

    const payload =
      "event: agent\r\nid: 1\r\ndata: {\"i\":1,\"text\":\"Hello 🚀 世界\"}\r\n\r\n" +
      ": heartbeat comment\r\n\r\n" +
      "event: agent\nid: 2\ndata: {\"i\":2,\"text\":\"Second event ✅\"}\n\n" +
      "event: done\nid: 3\ndata: {\"ok\":true}";
    const rawBytes = new TextEncoder().encode(payload);

    // Split into tiny 5-byte chunks so multi-byte emoji & CJK bytes get cut mid-sequence!
    for (let offset = 0; offset < rawBytes.length; offset += 5) {
      decoder.push(rawBytes.slice(offset, offset + 5));
    }
    decoder.flush();

    expect(blocks).toHaveLength(3);
    expect(blocks[0].eventName).toBe("agent");
    expect(blocks[0].id).toBe(1);
    expect(JSON.parse(blocks[0].data).text).toBe("Hello 🚀 世界");
    expect(blocks[1].id).toBe(2);
    expect(JSON.parse(blocks[1].data).text).toBe("Second event ✅");
    expect(blocks[2].eventName).toBe("done");
    expect(blocks[2].id).toBe(3);
  });

  it("handles 45 sequential/resumed tool calls with zero duplicate execution and dual-slot checkpoint integrity", () => {
    const map = new Map<string, string>();
    const store: CheckpointStoreAdapter = {
      read: (k) => map.get(k) ?? null,
      write: (k, v) => {
        map.set(k, v);
      },
    };
    const checkpoints = new AtomicCheckpointManager(store);
    const ledger = new ToolIdempotencyLedger();
    let realExecutions = 0;

    // First run completes 45 tool calls with periodic checkpoints
    for (let i = 1; i <= 45; i++) {
      const callId = `tc_${i}`;
      const decision = ledger.check("exec_stress", callId, "write_file", { idx: i });
      expect(decision.execute).toBe(true);
      ledger.markDispatched("exec_stress", callId, "write_file", { idx: i });
      realExecutions += 1;
      ledger.markCompleted(decision.key, `ok_${i}`);

      if (i % 10 === 0 || i === 45) {
        const saved = checkpoints.save({
          version: 1,
          executionId: "exec_stress",
          conversationId: "conv_stress",
          checkpointSeq: Math.ceil(i / 10),
          savedAt: 1_700_000_000_000 + i * 1000,
          lifecycleState: "RUNNING",
          round: i,
          lastEventSeq: i * 3,
          objective: "Large 45-tool migration",
          partialOutput: `Completed ${i} tools`,
          completedToolIds: ledger.completedIds(),
          pendingToolIds: [],
          modifiedFiles: [`file_${i}.ts`],
          todoSummary: [],
          sandboxId: "sbx_stress",
          workspaceBackupRef: null,
        });
        expect(saved.ok).toBe(true);
      }
    }
    expect(realExecutions).toBe(45);

    // Simulated recovery replays all 45 tool calls -> ZERO real re-executions!
    const restoredLedger = new ToolIdempotencyLedger(ledger.list());
    for (let i = 1; i <= 45; i++) {
      const check = restoredLedger.check("exec_stress", `tc_${i}`, "write_file", { idx: i });
      expect(check.execute).toBe(false);
      if (!check.execute) {
        expect(check.reason).toBe("already_completed");
        expect(check.cachedResult).toBe(`ok_${i}`);
      }
    }
    expect(realExecutions).toBe(45);

    const latestCp = checkpoints.loadLatestValid("exec_stress");
    expect(latestCp.source).toBe("current");
    expect(latestCp.checkpoint?.completedToolIds).toHaveLength(45);
  });

  it("isolates simultaneous multi-conversation execution records with zero cross-contamination", () => {
    const storeMap = new Map<string, string>();
    const storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
      getItem: (k) => storeMap.get(k) ?? null,
      setItem: (k, v) => {
        storeMap.set(k, v);
      },
      removeItem: (k) => {
        storeMap.delete(k);
      },
    };

    const convIds = ["conv_A", "conv_B", "conv_C", "conv_D"];
    for (let idx = 0; idx < convIds.length; idx++) {
      const cid = convIds[idx];
      persistExecutionRecord(
        {
          executionId: `exec_${cid}`,
          conversationId: cid,
          assistantMessageId: `msg_${cid}`,
          lifecycleState: idx % 2 === 0 ? "RUNNING" : "COMPLETED",
          stage: idx % 2 === 0 ? "tool" : "done",
          provider: "openai",
          model: `model_${idx}`,
          sandboxId: `sbx_${cid}`,
          attemptCount: 1,
          maxRetries: 5,
          checkpointSeq: idx + 1,
          lastEventSeq: (idx + 1) * 10,
          completedToolsCount: idx,
          pendingToolsCount: idx % 2 === 0 ? 1 : 0,
          heartbeatAt: 1_700_000_000_000,
          lastProgressAt: 1_700_000_000_000,
          startedAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          completedAt: idx % 2 === 0 ? null : 1_700_000_005_000,
          recoveryAttempts: 0,
          failureStage: null,
          failureReason: null,
          backupStatus: "verified",
          lastVerifiedBackupId: `snap_${cid}`,
        },
        storage,
      );
    }

    for (let idx = 0; idx < convIds.length; idx++) {
      const rec = loadExecutionRecordForConversation(convIds[idx], storage);
      expect(rec?.executionId).toBe(`exec_${convIds[idx]}`);
      expect(rec?.sandboxId).toBe(`sbx_${convIds[idx]}`);
      expect(rec?.lastVerifiedBackupId).toBe(`snap_${convIds[idx]}`);
    }
  });

  it("computes full PRD §23 latency breakdown accurately via TurnPerf.snapshot()", () => {
    const perf = new TurnPerf(1_000);
    perf.markContextReady(1_120); // apiProcessingMs = 120
    perf.roundStart(1_150);
    perf.markProviderConnected(1_300); // providerConnectMs = 150
    perf.onEvent("tool_args_delta", 1_450); // ttftMs = 300, firstToolDeltaAt = 1450
    perf.onEvent("tool_call", 1_700); // toolGenerationMs = 250, firstToolAt = 1700
    perf.onEvent("tool_result", 2_500); // toolExecutionMs = 800, lastToolAt = 2500
    perf.roundEnd(2_550);
    perf.roundStart(2_600);
    perf.onEvent("text_delta", 2_850); // round 2 ttft = 250
    perf.onEvent("complete", 3_200); // followUpMs = 700, totalMs = 2200

    const snap = perf.snapshot(3_200);
    expect(snap.apiProcessingMs).toBe(120);
    expect(snap.providerConnectMs).toBe(150);
    expect(snap.ttftMs).toBe(300);
    expect(snap.perRoundTtftMs).toEqual([300, 250]);
    expect(snap.toolGenerationMs).toBe(250);
    expect(snap.toolExecutionMs).toBe(800);
    expect(snap.followUpMs).toBe(700);
    expect(snap.totalMs).toBe(2_200);
    expect(snap.toolsStarted).toBe(1);
    expect(snap.toolsEnded).toBe(1);
  });

  it("redacts API keys & bearer tokens from execution diagnostics and tracks checkpoints/retries", () => {
    expect(redactSecrets("Authorization: Bearer sk-live-secret1234567890")).not.toContain("secret1234567890");
    expect(redactSecrets("E2B error with key e2b_abcdefghijklmnop1234")).not.toContain("abcdefghijklmnop1234");
    expect(redactSecrets("HF token hf_1234567890abcdef12345 failed")).not.toContain("1234567890abcdef");

    const store = useExecutionProofStore.getState();
    store.recordEvent({
      i: 1,
      type: "provider.request_started",
      ts: 1000,
      run_id: "run_diag",
      data: { model: "claude-sonnet-4", stream: true, tools: true },
    });
    store.recordEvent({
      i: 2,
      type: "checkpoint.saved",
      ts: 1100,
      run_id: "run_diag",
      data: { seq: 3, round: 2, completed_tools: 4 },
    });
    store.recordEvent({
      i: 3,
      type: "run.failed",
      ts: 1200,
      run_id: "run_diag",
      data: { error_code: "provider_auth", error: "Rejected Bearer sk-secret-99999999999999" },
    });

    const diag = useExecutionProofStore.getState().diagnostics;
    expect(diag.model).toBe("claude-sonnet-4");
    expect(diag.checkpointSeq).toBe(3);
    expect(diag.completedToolsCount).toBe(4);
    expect(diag.lifecycleState).toBe("FAILED");
    expect(diag.failureReason).toContain("[REDACTED]");
    expect(diag.failureReason).not.toContain("99999999999999");
  });

  it("simulates end-to-end sandbox loss -> verified backup restoration recovery flow", async () => {
    const adapter = new MemoryBackupStorageAdapter();
    const workspaceBytes = new TextEncoder().encode("tar-gz-workspace-snapshot-binary");

    // 1. Pre-loss verified backup succeeds
    const backup = await createVerifiedSnapshot({
      adapter,
      workspaceKey: "conv_loss_recovery",
      sandboxId: "sbx_old_lost",
      archiveBytes: workspaceBytes,
      files: [
        { path: "src/app.ts", size: 512, mtimeMs: 1_700_000_000_000 },
        { path: ".onyx/exec/exec_1/checkpoint.json", size: 256, mtimeMs: 1_700_000_000_000 },
      ],
      trigger: "pre_pause",
      snapshotId: "snap_recovery_1",
    });
    expect(backup.ok).toBe(true);

    // 2. Replacement sandbox verifies and restores backup cleanly
    const restore = await loadAndVerifySnapshotForRestore({
      adapter,
      workspaceKey: "conv_loss_recovery",
    });
    expect(restore.ok).toBe(true);
    expect(restore.verified).toBe(true);
    expect(restore.snapshotId).toBe("snap_recovery_1");
    expect(restore.filesToRestore).toContain("src/app.ts");
    expect(restore.filesToRestore).toContain(".onyx/exec/exec_1/checkpoint.json");
  });
});
