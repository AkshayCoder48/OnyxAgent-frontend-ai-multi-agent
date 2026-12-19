/**
 * Workspace lock derivation (MASTER PRD Part 10 — the stale-lock fix).
 *
 * The reported bug: "Workspace is locked while the AI is working…" shown
 * forever AFTER the AI stopped, because locked-state was one generic
 * is-working boolean with no liveness bound. These tests pin the lease
 * semantics: active lanes lock, stale lanes never do, and every lock
 * carries its ownership metadata.
 */
import { describe, it, expect } from "vitest";
import {
  deriveWorkspaceLock,
  isWorkspaceLocked,
  FOREGROUND_EXECUTION_LEASE_MS,
  DETACHED_HEARTBEAT_LEASE_MS,
} from "./workspace-lock";
import type { ExecutionSummary } from "@/lib/agent/execution-hub";
import type { DetachedRunView } from "@/stores/detached-run-store";

const NOW = 1_710_000_000_000;

const exec = (id: string, startedAt: number, status = "running"): ExecutionSummary =>
  ({
    id,
    conversationId: `conv-${id}`,
    mode: "foreground",
    status,
    lifecycleState: "RUNNING",
    trigger: "user",
    startedAt,
  }) as unknown as ExecutionSummary;

const run = (over: Partial<DetachedRunView> = {}): DetachedRunView =>
  ({
    runId: "run-1",
    sandboxId: "sbx-1",
    status: "running",
    startedAt: NOW - 60_000,
    updatedAt: NOW - 2_000, // fresh heartbeat by default
    ...over,
  }) as DetachedRunView;

describe("deriveWorkspaceLock — ownership + lease records (§15.1)", () => {
  it("an active foreground execution locks the workspace with full ownership", () => {
    const lock = deriveWorkspaceLock({
      hubExecutions: [exec("e1", NOW - 30_000)],
      detachedRuns: [],
      now: NOW,
    })!;
    expect(lock).toBeTruthy();
    expect(lock.status).toBe("active");
    expect(lock.owner).toBe("agent-turn");
    expect(lock.executionId).toBe("e1");
    expect(lock.conversationId).toBe("conv-e1");
    expect(lock.reason).toContain("working");
    expect(lock.expiresAt).toBe(NOW - 30_000 + FOREGROUND_EXECUTION_LEASE_MS);
  });

  it("an active, freshly-heartbeated background run locks the workspace", () => {
    const lock = deriveWorkspaceLock({
      hubExecutions: [],
      detachedRuns: [run()],
      now: NOW,
    })!;
    expect(lock.status).toBe("active");
    expect(lock.owner).toBe("detached-run");
    expect(lock.taskId).toBe("run-1");
    expect(lock.workspaceId).toBe("sbx-1");
  });

  it("a manual user operation owns the lock outright", () => {
    const lock = deriveWorkspaceLock({
      hubExecutions: [exec("e1", NOW - 1000)],
      detachedRuns: [run()],
      userLease: { held: true, op: "checkpoint-restore", acquiredAt: NOW - 500 },
      now: NOW,
    })!;
    expect(lock.owner).toBe("user-operation");
    expect(lock.reason).toContain("checkpoint-restore");
  });

  it("an auto-persist pass locks briefly", () => {
    const lock = deriveWorkspaceLock({
      hubExecutions: [],
      detachedRuns: [],
      autoPersisting: true,
      now: NOW,
    })!;
    expect(lock.owner).toBe("auto-persist");
    expect(lock.status).toBe("active");
  });

  it("no lanes → no lock at all (the normal filesystem interface)", () => {
    expect(
      deriveWorkspaceLock({ hubExecutions: [], detachedRuns: [], now: NOW }),
    ).toBeNull();
    // Settled statuses never lock (paused sandboxes are not locks either).
    expect(
      deriveWorkspaceLock({
        hubExecutions: [exec("e1", NOW - 1000, "completed")],
        detachedRuns: [run({ status: "paused" })],
        now: NOW,
      }),
    ).toBeNull();
  });
});

describe("deriveWorkspaceLock — STALE lanes never keep the lock (§15.2/§15.3)", () => {
  it("a leaked foreground record (older than the lease) is stale — the workspace unlocks", () => {
    const lock = deriveWorkspaceLock({
      hubExecutions: [exec("leaked", NOW - FOREGROUND_EXECUTION_LEASE_MS - 5_000)],
      detachedRuns: [],
      now: NOW,
    })!;
    expect(lock.status).toBe("stale");
    expect(isWorkspaceLocked({
      hubExecutions: [exec("leaked", NOW - FOREGROUND_EXECUTION_LEASE_MS - 5_000)],
      detachedRuns: [],
      now: NOW,
    })).toBe(false);
  });

  it("a detached run whose heartbeat lapsed (finished while the browser was closed) is stale", () => {
    const staleRun = run({ updatedAt: NOW - DETACHED_HEARTBEAT_LEASE_MS - 60_000 });
    const lock = deriveWorkspaceLock({
      hubExecutions: [],
      detachedRuns: [staleRun],
      now: NOW,
    })!;
    expect(lock.status).toBe("stale");
    expect(lock.reason).toContain("recovering");
  });

  it("a genuinely active, adopted background run NEVER goes stale (fresh heartbeat)", () => {
    const lock = deriveWorkspaceLock({
      hubExecutions: [],
      detachedRuns: [run({ updatedAt: NOW - 2_000, startedAt: NOW - 3 * 3600_000 })],
      now: NOW,
    })!;
    // Running for 3 hours, but the adopt loop heartbeats every ~2s — the
    // lock legitimately holds the whole time.
    expect(lock.status).toBe("active");
    expect(lock.expiresAt).toBe(NOW - 2_000 + DETACHED_HEARTBEAT_LEASE_MS);
  });

  it("a long background run right at the heartbeat boundary is still active", () => {
    const lock = deriveWorkspaceLock({
      hubExecutions: [],
      detachedRuns: [run({ updatedAt: NOW - (DETACHED_HEARTBEAT_LEASE_MS - 1_000) })],
      now: NOW,
    })!;
    expect(lock.status).toBe("active");
  });

  it("a stale detached run NEVER masks a genuinely active foreground execution", () => {
    const inputs = {
      hubExecutions: [exec("e1", NOW - 5_000)],
      detachedRuns: [run({ updatedAt: NOW - DETACHED_HEARTBEAT_LEASE_MS - 60_000 })],
      now: NOW,
    } as const;
    // The ACTIVE foreground lane locks the workspace even though the
    // sibling detached row is stale.
    const lock = deriveWorkspaceLock(inputs)!;
    expect(lock.owner).toBe("agent-turn");
    expect(lock.status).toBe("active");
    expect(isWorkspaceLocked(inputs)).toBe(true);
  });

  it("a stale foreground record with a fresh background run locks via the background lane", () => {
    const inputs = {
      hubExecutions: [exec("leaked", NOW - FOREGROUND_EXECUTION_LEASE_MS - 5_000)],
      detachedRuns: [run()],
      now: NOW,
    } as const;
    const lock = deriveWorkspaceLock(inputs)!;
    expect(lock.owner).toBe("detached-run");
    expect(lock.status).toBe("active");
    expect(isWorkspaceLocked(inputs)).toBe(true);
  });

  it("all-stale lanes surface a STALE record (recovery context) — the workspace unlocks", () => {
    const lock = deriveWorkspaceLock({
      hubExecutions: [exec("leaked", NOW - FOREGROUND_EXECUTION_LEASE_MS - 5_000)],
      detachedRuns: [run({ updatedAt: NOW - DETACHED_HEARTBEAT_LEASE_MS - 60_000 })],
      now: NOW,
    })!;
    expect(lock.status).toBe("stale");
    expect(isWorkspaceLocked({
      hubExecutions: [exec("leaked", NOW - FOREGROUND_EXECUTION_LEASE_MS - 5_000)],
      detachedRuns: [run({ updatedAt: NOW - DETACHED_HEARTBEAT_LEASE_MS - 60_000 })],
      now: NOW,
    })).toBe(false);
  });
});

describe("isWorkspaceLocked", () => {
  it("locks only on an active lane; stale-or-nothing unlocks", () => {
    expect(
      isWorkspaceLocked({ hubExecutions: [exec("e1", NOW - 1000)], detachedRuns: [], now: NOW }),
    ).toBe(true);
    expect(
      isWorkspaceLocked({ hubExecutions: [], detachedRuns: [run()], now: NOW }),
    ).toBe(true);
    expect(
      isWorkspaceLocked({ hubExecutions: [], detachedRuns: [], now: NOW }),
    ).toBe(false);
  });
});
