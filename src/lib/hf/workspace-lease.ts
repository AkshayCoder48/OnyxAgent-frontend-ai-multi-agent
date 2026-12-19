"use client";

/**
 * Workspace lease — user-vs-AI filesystem locking (PRD §7).
 *
 * While the AI is executing (foreground run OR detached run OR an automatic
 * persistence pass), USER-initiated workspace mutations from the Filesystem
 * Sidebar and the Checkpoints manager must be refused: a restore or delete
 * racing an active agent would corrupt the task.
 *
 * Enforcement model: the sandbox is owned exclusively by THIS browser app
 * (every filesystem mutation — the AI's tools and the sidebar — goes through
 * this same app instance and its /api/sandbox route; nothing else holds the
 * user's E2B key). The lease is therefore taken at the single point that
 * owns all user mutations. The AI's own tools do NOT take the lease — the
 * AI is, by definition, the workspace owner during execution; the lease
 * exists to stop the USER from racing it.
 *
 * STALE-LOCK FIX (MASTER PRD Part 10): "the AI is working" is decided by the
 * lease-aware lock derivation in workspace-lock.ts — a leaked hub record or
 * a detached run that finished while the browser was closed (no fresh
 * adoption heartbeat) is STALE and must NOT keep the workspace locked.
 * Only a genuinely ACTIVE lock blocks user mutations.
 */

import {
  deriveWorkspaceLock,
  isWorkspaceLocked,
  type WorkspaceLockRecord,
} from "./workspace-lock";
import { __setWorkspaceLeaseState } from "./workspace-lease-state";

export interface LeaseAcquireResult {
  ok: boolean;
  /** Human-readable reason shown as the disabled-state tooltip. */
  reason?: string;
}

export const WORKSPACE_LOCKED_MESSAGE =
  "Workspace is locked while the AI is working. Filesystem and checkpoint operations will become available when execution stops.";

export class WorkspaceLeaseError extends Error {
  reason: string;
  constructor(reason: string) {
    super(reason);
    this.name = "WorkspaceLeaseError";
    this.reason = reason;
  }
}

/** The lanes that may hold a workspace lock (all async-loaded modules). */
async function collectLockInputs() {
  const [{ useHubStore }, { useDetachedRunStore }, { isAutoPersisting }, { getWorkspaceLeaseState }] =
    await Promise.all([
      import("@/lib/agent/execution-hub"),
      import("@/stores/detached-run-store"),
      import("./auto-persist"),
      import("./workspace-lease-state"),
    ]);
  return {
    hubExecutions: Object.values(useHubStore.getState().byExecution ?? {}),
    detachedRuns: Object.values(useDetachedRunStore.getState().runs ?? {}),
    userLease: getWorkspaceLeaseState(),
    autoPersisting: isAutoPersisting(),
  };
}

/**
 * True while a GENUINELY ACTIVE execution lane holds the workspace (§15.2):
 * a foreground agent turn, a freshly-heartbeated detached (background)
 * run, or an automatic persistence pass in flight. Stale records never
 * count — this is the fix for the permanent "Workspace is locked" state.
 */
export async function isAiWorking(): Promise<boolean> {
  const inputs = await collectLockInputs();
  return isWorkspaceLocked(inputs);
}

/** The full lock record (ownership + lease + status), or null. */
export async function getWorkspaceLock(): Promise<WorkspaceLockRecord | null> {
  const inputs = await collectLockInputs();
  return deriveWorkspaceLock(inputs);
}

let holder: string | null = null;
let holderAcquiredAt: number | null = null;

function syncLeaseState(): void {
  __setWorkspaceLeaseState({
    held: holder !== null,
    op: holder,
    acquiredAt: holderAcquiredAt,
  });
}

/** Try to take the exclusive user-mutation lease. Rejects while a
 *  GENUINELY ACTIVE AI lane is working (stale locks never block) or
 *  another user operation runs. */
export async function acquireWorkspaceLease(op: string): Promise<LeaseAcquireResult> {
  if (holder) {
    return { ok: false, reason: `Another filesystem operation is running (${holder}). Wait for it to finish.` };
  }
  if (await isAiWorking()) {
    return { ok: false, reason: WORKSPACE_LOCKED_MESSAGE };
  }
  holder = op;
  holderAcquiredAt = Date.now();
  syncLeaseState();
  return { ok: true };
}

export function releaseWorkspaceLease(): void {
  holder = null;
  holderAcquiredAt = null;
  syncLeaseState();
}

/** Run a user-initiated mutation under the lease; re-throws lease
 *  rejections as WorkspaceLeaseError for the UI to render. */
export async function withWorkspaceLease<T>(op: string, fn: () => Promise<T>): Promise<T> {
  const acq = await acquireWorkspaceLease(op);
  if (!acq.ok) throw new WorkspaceLeaseError(acq.reason ?? "workspace busy");
  try {
    return await fn();
  } finally {
    releaseWorkspaceLease();
  }
}

/** Synchronous "is the workspace busy right now" for disabled tooltips. */
export function isLeaseHeld(): boolean {
  return holder !== null;
}
