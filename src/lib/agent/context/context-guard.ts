/**
 * Context guard — the single gate that enforces the "no automatic
 * compaction" invariant (2026-12-30 user directive: the automatic
 * context-compaction system was FULLY REMOVED from the app).
 *
 * This module is a GUARD, not a compaction implementation. It contains:
 *   - no token estimation, no thresholds, no trimming, no summarization,
 *     no digest generation, no history rewriting of any kind;
 *   - exactly two questions any future context-shaping code must ask:
 *       1. `isAutomaticCompactionAllowed()` — would automatic compaction
 *          be permitted at all? (Only when the user EXPLICITLY turned the
 *          "Prevent Automatic Compaction" guard off. Default: off limits.)
 *       2. `ensureNoAutomaticCompaction()` — an assert-style checkpoint
 *          called from the runtime's request-build path: when prevention
 *          is active (the default) it guarantees no compaction can fire.
 *
 * The runtime calls `ensureNoAutomaticCompaction()` where the old Onyx
 * Context Manager used to run, so reintroducing automatic compaction
 * anywhere in that path requires deliberately removing this guard — an
 * explicit, reviewable act, never an accident.
 */

import { useAgentGuardSettings } from "@/stores/agent-guard-settings";

/**
 * Would automatic compaction be permitted right now?
 * `true` ONLY when the user explicitly disabled the
 * "Prevent Automatic Compaction" setting. Default: false (blocked).
 * Callers must treat `false` as "leave the context verbatim".
 */
export function isAutomaticCompactionAllowed(): boolean {
  try {
    return !useAgentGuardSettings.getState().preventAutomaticCompaction;
  } catch {
    // Store unavailable (SSR/test import) — fail CLOSED: compaction stays
    // blocked. The guard must never degrade into allowing compaction.
    return false;
  }
}

/**
 * Runtime checkpoint — call at the site where context used to be compacted.
 * Asserts the invariant: with prevention active (default) no compaction can
 * ever fire, so this is a no-op that documents + enforces the guarantee. If
 * the user ever turned the guard off AND some future code re-introduced a
 * compactor, this is where it must refuse to run without asking again.
 */
export function ensureNoAutomaticCompaction(): void {
  // Deliberately empty: there is no compaction system to invoke. The
  // function exists so the request-build path carries an explicit, greppable
  // marker of the invariant (and so future edits have one obvious place to
  // defend). See runtime.ts "CONTEXT WINDOW — NO AUTOMATIC COMPACTION".
  void isAutomaticCompactionAllowed;
}
