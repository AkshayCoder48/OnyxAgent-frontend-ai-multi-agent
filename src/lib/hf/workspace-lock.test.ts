/**
 * Workspace lock derivation (MASTER PRD Part 10 — the stale-lock fix).
 *
 * The reported bug: "Workspace is locked while the AI is working…" shown
 * forever AFTER the AI stopped, because locked-state was one generic
 * is-working boolean with no liveness bound. These tests pin the lease
 * semantics: active lanes lock, stale lanes never do, and every lock
 * carries its ownership metadata.
 *
 * Frontend-only architecture: the lanes are the hub execution (the
 * browser-owned agent turn), an automatic persistence pass, and a manual
 * user operation. There are no background runner lanes.
 */
import { describe, it, expect } from "vitest";
import {
  deriveWorkspaceLock,
  isWorkspaceLocked,
  FOREGROUND_EXECUTION_LEASE_MS,
} from "./workspace-lock";
import type { ExecutionSummary } from "@/lib/agent/execution-hub";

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

describe("deriveWorkspaceLock — ownership + lease records (§15.1)", () => {
  it("an active hub execution locks the workspace with full ownership", () => {
    const lock = deriveWorkspaceLock({
      hubExecutions: [exec("e1", NOW - 30_000)],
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

  it("a manual user operation owns the lock outright", () => {
    const lock = deriveWorkspaceLock({
      hubExecutions: [exec("e1", NOW - 1000)],
      userLease: { held: true, op: "checkpoint-restore", acquiredAt: NOW - 500 },
      now: NOW,
    })!;
    expect(lock.owner).toBe("user-operation");
    expect(lock.reason).toContain("checkpoint-restore");
  });

  it("an auto-persist pass locks briefly", () => {
    const lock = deriveWorkspaceLock({
      hubExecutions: [],
      autoPersisting: true,
      now: NOW,
    })!;
    expect(lock.owner).toBe("auto-persist");
    expect(lock.status).toBe("active");
  });

  it("no lanes → no lock at all (the normal filesystem interface)", () => {
    expect(
      deriveWorkspaceLock({ hubExecutions: [], now: NOW }),
    ).toBeNull();
    // Settled statuses never lock (paused sandboxes are not locks either).
    expect(
      deriveWorkspaceLock({
        hubExecutions: [exec("e1", NOW - 1000, "completed")],
        now: NOW,
      }),
    ).toBeNull();
  });
});

describe("deriveWorkspaceLock — STALE lanes never keep the lock (§15.2/§15.3)", () => {
  it("a leaked hub record (older than the lease) is stale — the workspace unlocks", () => {
    const lock = deriveWorkspaceLock({
      hubExecutions: [exec("leaked", NOW - FOREGROUND_EXECUTION_LEASE_MS - 5_000)],
      now: NOW,
    })!;
    expect(lock.status).toBe("stale");
    expect(lock.reason).toContain("recovering");
    expect(isWorkspaceLocked({
      hubExecutions: [exec("leaked", NOW - FOREGROUND_EXECUTION_LEASE_MS - 5_000)],
      now: NOW,
    })).toBe(false);
  });

  it("a long-running active execution inside the lease is still active", () => {
    const lock = deriveWorkspaceLock({
      hubExecutions: [exec("e1", NOW - (FOREGROUND_EXECUTION_LEASE_MS - 60_000))],
      now: NOW,
    })!;
    expect(lock.status).toBe("active");
  });

  it("all-stale lanes surface a STALE record (recovery context) — the workspace unlocks", () => {
    const lock = deriveWorkspaceLock({
      hubExecutions: [exec("leaked", NOW - FOREGROUND_EXECUTION_LEASE_MS - 5_000)],
      now: NOW,
    })!;
    expect(lock.status).toBe("stale");
    expect(isWorkspaceLocked({
      hubExecutions: [exec("leaked", NOW - FOREGROUND_EXECUTION_LEASE_MS - 5_000)],
      now: NOW,
    })).toBe(false);
  });
});

describe("isWorkspaceLocked", () => {
  it("locks only on an active lane; stale-or-nothing unlocks", () => {
    expect(
      isWorkspaceLocked({ hubExecutions: [exec("e1", NOW - 1000)], now: NOW }),
    ).toBe(true);
    expect(
      isWorkspaceLocked({ hubExecutions: [], now: NOW }),
    ).toBe(false);
  });
});
