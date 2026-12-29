"use client";

/**
 * Workspace auto-push coordinator — AUTOMATIC cloud persistence (PRD §9).
 *
 * "The AI is still not automatically pushing workspace changes to [the
 * cloud] reliably… Do not require users to manually press Push Workspace
 * after every task."
 *
 * Root cause: the push tools were never registered (workspace_sync.ts was
 * orphaned) and nothing ever triggered a push automatically — persistence
 * depended on the model remembering to call a tool it could not see.
 *
 * This coordinator closes the loop OUTSIDE the model's memory:
 *
 *   file-mutating tool succeeds → bumpWorkspaceVersion() fires →
 *   onWorkspaceFilesBumped listener → quiet-window debounce (15 s, so a
 *   20-file write burst = ONE push, never a push mid-write) →
 *   pushWorkspace engine (the same one the push_workspace tool uses:
 *   skills sync, SHA-256 dedupe, empty-push guard, integrity verification,
 *   10-min budget) → status store update (pending/running/completed/failed).
 *
 * Reliability (PRD §9.3):
 *   - Retries once after a failure (30 s later), then backs off to the next
 *     mutation — no tight failure loops.
 *   - A push that completes while MORE files were written (version moved
 *     again) immediately schedules a follow-up — stale snapshots never
 *     masquerade as current.
 *   - Failures are surfaced honestly through the store (status "failed" +
 *     error) — never marked successful.
 *   - Duplicate push prevention: one flight at a time; version-gated
 *     (an unchanged workspace never re-pushes).
 *
 * The credentials stay where they were: resolved at execution time from
 * the encrypted settings store, never part of any model-visible payload.
 */

import { create } from "zustand";
import { onWorkspaceFilesBumped, getWorkspaceFsVersion } from "@/lib/tools/workspace-snapshot";

// ---------------------------------------------------------------------------
// User-visible state (PRD §9.5) — real backend state, never simulated.
// ---------------------------------------------------------------------------

export type AutoPushStatus = "idle" | "pending" | "running" | "completed" | "failed";

interface WorkspacePersistenceState {
  status: AutoPushStatus;
  /** Epoch ms of the last COMPLETED push (verified snapshot commit). */
  lastPushedAt: number | null;
  lastError: string | null;
  /** Human summary of the last push result (files synced, bytes…). */
  lastSummary: string | null;
  set: (patch: Partial<Omit<WorkspacePersistenceState, "set">>) => void;
}

export const useWorkspacePersistence = create<WorkspacePersistenceState>((set) => ({
  status: "idle",
  lastPushedAt: null,
  lastError: null,
  lastSummary: null,
  set: (patch) => set(patch),
}));

// ---------------------------------------------------------------------------
// Coordinator.
// ---------------------------------------------------------------------------

/** Quiet window after the last mutation before a push starts — coalesces
 *  write bursts AND guarantees the snapshot never races an in-flight write. */
const QUIET_WINDOW_MS = 15_000;
/** One automatic retry after a failed push. */
const RETRY_DELAY_MS = 30_000;

let timer: number | null = null;
let running = false;
let lastPushedVersion: number | null = null;
let retryUsed = false;
let installed = false;

/** Status transition helper. */
function setStatus(status: AutoPushStatus, extra?: Partial<WorkspacePersistenceState>): void {
  useWorkspacePersistence.getState().set({ status, ...extra });
}

/**
 * Schedule an automatic push after the quiet window. Safe to call from every
 * mutation (version-gated + debounce + single-flight). No-ops when the
 * workspace has not changed since the last verified push.
 */
export function scheduleWorkspaceAutoPush(reason?: string): void {
  const version = getWorkspaceFsVersion();
  if (version === lastPushedVersion) return; // nothing new to persist
  if (running) return; // a push is mid-flight; its completion re-checks the version
  setStatus("pending");
  if (timer !== null) window.clearTimeout(timer);
  timer = window.setTimeout(() => {
    timer = null;
    void runAutoPush(reason);
  }, QUIET_WINDOW_MS);
}

async function runAutoPush(reason?: string): Promise<void> {
  const store = useWorkspacePersistence.getState();
  if (running) return;
  const version = getWorkspaceFsVersion();
  if (version === lastPushedVersion) {
    setStatus("idle");
    return;
  }
  running = true;
  let succeeded = false;
  setStatus("running");
  try {
    // Execute through the SAME registered tool the model would call — the
    // full pipeline (skills sync, dedupe, empty-guard, verification) runs
    // identically whether the trigger was automatic or manual.
    const { getTool } = await import("@/lib/tools/registry");
    const { useAuthStore } = await import("@/stores");
    const push = getTool("push_workspace");
    if (!push) {
      // Tool not registered (never in the current app: tools/index.ts
      // imports workspace_sync) — surface honestly instead of faking.
      setStatus("failed", { lastError: "push_workspace tool is not registered" });
      running = false;
      return;
    }
    const userId = useAuthStore.getState().user?.id ?? "";
    const result = (await push.handler(
      { reason: reason ?? "auto: workspace changed" },
      { userId, onToolOutput: undefined, signal: undefined } as never,
    )) as {
      ok?: boolean;
      status?: string;
      syncedFiles?: number;
      updatedFiles?: number;
      unchangedFiles?: number;
      errors?: Array<{ message?: string }>;
    };
    if (result?.ok) {
      succeeded = true;
      lastPushedVersion = version;
      retryUsed = false;
      const summary =
        `${result.updatedFiles ?? 0} updated, ${result.unchangedFiles ?? 0} unchanged` +
        (result.syncedFiles !== undefined ? ` (${result.syncedFiles} files)` : "");
      setStatus("completed", { lastPushedAt: Date.now(), lastError: null, lastSummary: summary });
    } else {
      const err =
        result?.errors?.[0]?.message ?? (result?.status ? `status: ${result.status}` : "push failed");
      // not_configured is a PERMANENT state (no key) — don't retry-loop it.
      if (result?.status === "not_configured") {
        setStatus("idle");
      } else {
        setStatus("failed", { lastError: err });
        if (!retryUsed) {
          retryUsed = true;
          window.setTimeout(() => scheduleWorkspaceAutoPush("auto-retry"), RETRY_DELAY_MS);
        }
      }
    }
  } catch (e) {
    setStatus("failed", { lastError: e instanceof Error ? e.message : String(e) });
    if (!retryUsed) {
      retryUsed = true;
      window.setTimeout(() => scheduleWorkspaceAutoPush("auto-retry"), RETRY_DELAY_MS);
    }
  } finally {
    running = false;
    // Files changed DURING a SUCCESSFUL push (or the retry window) →
    // schedule the follow-up so the cloud never rests on a stale snapshot.
    // After a FAILED push the failure state stays visible (the retry path
    // above owns the next attempt) — a pending chip would hide the error.
    if (succeeded && getWorkspaceFsVersion() !== lastPushedVersion) {
      scheduleWorkspaceAutoPush("workspace changed during push");
    }
  }
}

/**
 * Install the mutation listener (idempotent). Called at app boot — the
 * auto-push then runs for the whole session without any model cooperation.
 */
export function installWorkspaceAutoPush(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  onWorkspaceFilesBumped(() => scheduleWorkspaceAutoPush("workspace changed"));
}

/** Manual trigger (the "Push Workspace" affordance wherever a UI surfaces
 *  it) — flushes immediately instead of waiting for the quiet window. */
export async function pushWorkspaceNow(): Promise<void> {
  if (timer !== null) {
    window.clearTimeout(timer);
    timer = null;
  }
  await runAutoPush("manual");
}
