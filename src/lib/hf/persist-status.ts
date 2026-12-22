"use client";

/**
 * Last-persistence outcome store (2026-12-22 fix: "AI not pushing workspace
 * after creating files").
 *
 * WHY THIS EXISTS: the workspace snapshot lifecycle had TWO silent failure
 * lanes — (1) auto-persist quietly returns null when no Hugging Face token
 * is configured, and (2) a failed auto-persist push only console.warns.
 * In both cases the user's files were never checkpointed, the user had NO
 * indication, and the model kept believing "the workspace persists
 * automatically" — so it honestly reported work as safe right up to the
 * sandbox reset that lost everything.
 *
 * This module is the single, PERSISTED record of the last save attempt of
 * each lane (auto / ai_tool / manual / restore), readable by:
 *   • the model        — injected into the system prompt each turn
 *                       (runtime.ts workspaceStatusText), so a failed
 *                       auto-save tells the AI to retry push_workspace and
 *                       to tell the user plainly when it cannot;
 *   • the Files panel  — a status line (saved-at / failed + reason);
 *   • the toasts       — auto-persist.ts fires a visible, THROTTLED toast
 *                       on failure (see shouldToastFailure).
 */

export type PersistLane = "auto" | "ai_tool" | "manual" | "restore";

export interface PersistStatus {
  /** Wall-clock ms of the attempt (Date.now()). */
  at: number;
  lane: PersistLane;
  /** true for success / already_up_to_date — "the workspace is safe". */
  ok: boolean;
  /** Raw structured status: success | already_up_to_date | not_configured |
   *  empty_blocked | partial | error | skipped:* (gated, not dirty…). */
  status: string;
  /** Human-readable detail (error message / actionable hint). */
  detail?: string;
  filesChanged?: number;
  snapshotId?: string;
}

const STORAGE_KEY = "onyx:hf:last-persist-status";
/** Lane-keyed in-memory + localStorage records (one per lane). */
interface PersistStatusBoard {
  auto?: PersistStatus;
  ai_tool?: PersistStatus;
  manual?: PersistStatus;
  restore?: PersistStatus;
}

function lsBoard(): Storage | null {
  try {
    if (typeof window !== "undefined") return window.localStorage;
    const g = (globalThis as unknown as { localStorage?: Storage }).localStorage;
    return g ?? null;
  } catch {
    return null;
  }
}

function readBoard(): PersistStatusBoard {
  try {
    const raw = lsBoard()?.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as PersistStatusBoard;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeBoard(board: PersistStatusBoard): void {
  try {
    lsBoard()?.setItem(STORAGE_KEY, JSON.stringify(board));
  } catch {
    /* unavailable — in-memory listeners still fire */
  }
}

/** In-memory copy so subscribers + readers never parse localStorage twice
 *  per turn. Mirrors the persisted board. */
let board: PersistStatusBoard = readBoard();

type Listener = (s: PersistStatus | null) => void;
const listeners = new Set<Listener>();

/** Record a save attempt's outcome for its lane and notify subscribers. */
export function setPersistStatus(s: PersistStatus): void {
  board[s.lane] = s;
  writeBoard(board);
  for (const fn of listeners) {
    try {
      fn(s);
    } catch {
      /* a broken subscriber must never break the recorder */
    }
  }
}

/** Last recorded outcome for a lane (null when that lane never ran). */
export function getPersistStatus(lane: PersistLane): PersistStatus | null {
  return board[lane] ?? null;
}

/** True when the workspace is NOT known-safe: the auto lane failed (or was
 *  gated off while files existed) more recently than it succeeded. A lane
 *  that never ran is "unknown" — not a failure (nothing to report yet). */
export function autoSaveFailed(): boolean {
  const s = board.auto;
  return !!s && !s.ok;
}

/** Subscribe to outcome changes. Returns an unsubscribe function. */
export function subscribePersistStatus(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** Toast throttle: the SAME failure (status+detail) toasts at most once
 *  every 10 minutes — a long background run of failed saves must not
 *  spam the user every few seconds. */
const TOAST_REPEAT_MS = 10 * 60 * 1000;
let lastFailureToast: { key: string; at: number } | null = null;

export function shouldToastFailure(s: PersistStatus): boolean {
  if (s.ok) {
    lastFailureToast = null; // a success clears the throttle
    return false;
  }
  const key = `${s.lane}:${s.status}:${s.detail ?? ""}`;
  if (lastFailureToast && lastFailureToast.key === key && Date.now() - lastFailureToast.at < TOAST_REPEAT_MS) {
    return false;
  }
  lastFailureToast = { key, at: Date.now() };
  return true;
}

/** Test escape hatch — clear the board, listeners and the throttle. */
export function resetPersistStatusForTests(): void {
  board = {};
  writeBoard(board);
  listeners.clear();
  lastFailureToast = null;
}
