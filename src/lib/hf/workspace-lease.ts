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
 */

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

/** True while ANY execution lane is live: a foreground agent turn
 *  (running status), a detached (background) run, or an automatic
 *  persistence pass in flight. */
export async function isAiWorking(): Promise<boolean> {
  const [{ useHubStore }, { useDetachedRunStore }, { isAutoPersisting }] = await Promise.all([
    import("@/lib/agent/execution-hub"),
    import("@/stores/detached-run-store"),
    import("./auto-persist"),
  ]);
  const hubRunning = Object.values(useHubStore.getState().byExecution ?? {}).some(
    (e) => e.status === "running",
  );
  const detachedRunning = Object.values(useDetachedRunStore.getState().runs ?? {}).some(
    (r) => r.status === "starting" || r.status === "running",
  );
  return hubRunning || detachedRunning || isAutoPersisting();
}

let holder: string | null = null;

/** Try to take the exclusive user-mutation lease. Rejects while the AI is
 *  working or another user operation (push/retrieve/restore/delete) runs. */
export async function acquireWorkspaceLease(op: string): Promise<LeaseAcquireResult> {
  if (holder) {
    return { ok: false, reason: `Another filesystem operation is running (${holder}). Wait for it to finish.` };
  }
  if (await isAiWorking()) {
    return { ok: false, reason: WORKSPACE_LOCKED_MESSAGE };
  }
  holder = op;
  return { ok: true };
}

export function releaseWorkspaceLease(): void {
  holder = null;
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
