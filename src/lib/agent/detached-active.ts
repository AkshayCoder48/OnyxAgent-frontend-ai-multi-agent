"use client";

/**
 * ACTIVE DETACHED-RUN FLAGS (localStorage) — the synchronous, unload-safe
 * marker of which sandboxes currently host a live headless-agent run.
 *
 * WHY localStorage (not Dexie): the keepalive loop in lifecycle-client
 * `lifecycle-client.ts` runs during document unload where async IndexedDB
 * reads are unreliable. It scans these flags synchronously and SKIPS pausing
 * any sandbox with an active run — pausing would freeze the detached agent
 * mid-loop, defeating the entire "close the app, come back to finished
 * work" architecture. The server-side `pause` action carries a second,
 * independent guard (pgrep for the runner process).
 *
 * Written by `detached-run.ts` (start → set, settle → clear).
 */

const FLAG_PREFIX = "onyx-detached-active:";
/** Same pattern for the SCHEDULER daemon (Task 41): a sandbox hosting armed
 *  scheduled tasks must keep firing while the app is closed — the pagehide
 *  extends only these too (PRD: scheduled executions never depend on
 *  the frontend). */
const SCHED_FLAG_PREFIX = "onyx-sched-active:";

/** Mark a sandbox as hosting a live detached run. */
export function markDetachedActive(sandboxId: string): void {
  if (typeof window === "undefined" || !sandboxId) return;
  try {
    window.localStorage.setItem(FLAG_PREFIX + sandboxId, String(Date.now()));
  } catch {
    // private mode / quota — the server-side pause guard still protects
  }
}

/** Clear the active-run flag (run settled / stopped / failed). */
export function clearDetachedActive(sandboxId: string): void {
  if (typeof window === "undefined" || !sandboxId) return;
  try {
    window.localStorage.removeItem(FLAG_PREFIX + sandboxId);
  } catch {
    // ignore
  }
}

/** All sandbox ids that currently host a live detached run (sync scan). */
export function detachedActiveIds(): Set<string> {
  const ids = new Set<string>();
  if (typeof window === "undefined") return ids;
  try {
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith(FLAG_PREFIX)) {
        ids.add(k.slice(FLAG_PREFIX.length));
      }
    }
  } catch {
    // private mode — empty set (server-side guard still applies)
  }
  return ids;
}

/** Whether ONE sandbox has a live detached run. */
export function isDetachedActive(sandboxId: string): boolean {
  if (typeof window === "undefined" || !sandboxId) return false;
  try {
    return window.localStorage.getItem(FLAG_PREFIX + sandboxId) !== null;
  } catch {
    return false;
  }
}

// ── SCHEDULER-ACTIVE FLAGS ─────────────────────────────────────────────────
// Why localStorage (not Dexie): same reason as the detached-run flags —
// the pagehide pause handler scans synchronously during unload where async
// IndexedDB reads are unreliable. Set whenever the app arms/refreshes a
// scheduler daemon that actually has tasks; cleared when none remain, so
// an idle sandbox still gets the normal pause-on-close (state preserved).

/** Mark a sandbox as hosting an ARMED scheduler daemon (tasks exist). */
export function markSchedActive(sandboxId: string): void {
  if (typeof window === "undefined" || !sandboxId) return;
  try {
    window.localStorage.setItem(SCHED_FLAG_PREFIX + sandboxId, String(Date.now()));
  } catch {
    // private mode / quota — the server-side pause guard still protects
  }
}

/** Clear the scheduler-active flag (no tasks remain — normal pause resumes). */
export function clearSchedActive(sandboxId: string): void {
  if (typeof window === "undefined" || !sandboxId) return;
  try {
    window.localStorage.removeItem(SCHED_FLAG_PREFIX + sandboxId);
  } catch {
    // ignore
  }
}

/** Every sandbox id hosting an armed scheduler daemon (sync scan). */
export function schedActiveIds(): Set<string> {
  const ids = new Set<string>();
  if (typeof window === "undefined") return ids;
  try {
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith(SCHED_FLAG_PREFIX)) {
        ids.add(k.slice(SCHED_FLAG_PREFIX.length));
      }
    }
  } catch {
    // private mode — empty set (server-side guard still applies)
  }
  return ids;
}

/**
 * EVERY sandbox that stays protected across app-close: a live detached run OR
 * an armed scheduler daemon. This is THE frontend's complete no-touch set —
 * closing the app may only pause sandboxes whose work is genuinely idle.
 */
export function frontendProtectedSandboxIds(): Set<string> {
  return new Set<string>([...detachedActiveIds(), ...schedActiveIds()]);
}
