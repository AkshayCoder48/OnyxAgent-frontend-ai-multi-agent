"use client";

/**
 * LOCAL WORKSPACE STATE classification (user directive 2026-12-19, lifted
 * into its own module 2026-12-22 so boot-time consumers — auto-retrieve —
 * and tests can use it WITHOUT importing the whole tools module).
 *
 * When a sandbox resets, its files are the DEFAULT bootstrap set, not the
 * user's work. Callers (retrieve_workspace's list action, the boot-time
 * auto-retrieve) classify the sandbox as "empty" / "default" / "has_work"
 * so the model (or the app) can RESTORE from a snapshot instead of
 * rebuilding from scratch.
 */

import { isExcludedPath } from "@/lib/onyxbase/ignore";

/** Sandbox bootstrap/system files — present on a FRESH default sandbox,
 *  never evidence of the user's actual work. */
export const SYSTEM_FILE_RE =
  /^(?:\.onyx\/|headless_runner\.py|agent_status\.json|chat_history\.json|background\.log|todos\.json|cron_output\.log|\.gitkeep$|\.env$)/;

export type LocalWorkspaceState = "empty" | "default" | "has_work";

/** Classify the local sandbox: "empty" = no syncable files at all,
 *  "default" = only bootstrap/system files (a fresh or RESET sandbox),
 *  "has_work" = real user content present. */
export function classifyWorkspaceState(paths: string[]): LocalWorkspaceState {
  const syncable = paths
    .map((p) => p.replace(/^\/+/, ""))
    .filter((p) => p && !isExcludedPath(p));
  if (syncable.length === 0) return "empty";
  if (syncable.length <= 20 && syncable.every((p) => SYSTEM_FILE_RE.test(p))) {
    return "default";
  }
  return "has_work";
}
