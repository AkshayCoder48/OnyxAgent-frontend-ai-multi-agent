"use client";

/**
 * The user-operation lease's observable state (consumed by the workspace
 * lock derivation — see workspace-lock.ts). Kept separate from the async
 * lease API in workspace-lease.ts so the lock derivation stays
 * synchronous and testable.
 */

export interface WorkspaceLeaseState {
  /** True while a manual filesystem operation holds the lease. */
  held: boolean;
  /** The operation label ("push-workspace", "checkpoint-restore", …). */
  op: string | null;
  /** When the lease was taken (ms epoch). */
  acquiredAt: number | null;
}

const listeners = new Set<() => void>();
let state: WorkspaceLeaseState = { held: false, op: null, acquiredAt: null };

/** Current lease state (sync snapshot). */
export function getWorkspaceLeaseState(): WorkspaceLeaseState {
  return state;
}

/** Subscribe to lease changes; returns an unsubscribe function. */
export function subscribeWorkspaceLease(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** (Internal) set the lease state and notify subscribers. */
export function __setWorkspaceLeaseState(next: WorkspaceLeaseState): void {
  state = next;
  for (const l of listeners) l();
}
