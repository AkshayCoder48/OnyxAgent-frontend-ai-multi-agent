"use client";

import { create } from "zustand";
import { useEffect, useMemo, useRef } from "react";

/**
 * ACTIVITY EXPANSION — the ONE shared remote state machine for every
 * activity disclosure in the chat (Critical PRD 2026-12-30 §5–§6).
 *
 * BEFORE this store each activity surface kept its OWN local-only
 * `useState(open)` fold — ThinkingBar, ToolRunTimeline group bars and the
 * ToolCallCard disclosures each had an isolated, unsynchronized fold that
 * no stream event could drive. That is why "automatic ThinkingBar
 * expansion is not consistently working" and "automatic expansion
 * behaviour is implemented inconsistently across tool UIs": auto rules
 * could not exist per-component without each of them re-implementing the
 * same race-prone logic.
 *
 * THE MACHINE (one zustand store — the SAME remote architecture the
 * ActivityBar's single-open accordion uses, never a per-component local
 * state):
 *
 *   mode: "auto"          — no user intent recorded; AUTO rules decide.
 *   mode: "manual-open"   — the user opened it; auto rules keep it open.
 *   mode: "manual-closed" — the user collapsed it; AUTO RULES MUST NOT
 *                           reopen it (§5C: manual collapse ALWAYS takes
 *                           precedence over automatic expansion).
 *
 * AUTO EVENTS (idempotent, de-duplicated):
 *   notifyActive(itemId)            — execution started → expand (§5B).
 *   notifyGrowth(itemId, signature) — genuinely NEW content arrived
 *                                     (signature differs from the last
 *                                     seen) → forced expansion ONCE
 *                                     (§5D: non-repeating growth); a
 *                                     REPEATED event (same signature,
 *                                     re-render, duplicate stream event)
 *                                     never re-triggers (§5D: "Do not
 *                                     repeatedly trigger expansion for
 *                                     duplicate events").
 *
 * Because the state lives in the store, expansion survives component
 * re-renders, virtualization unmounts and mode switches, and every UI
 * (ThinkingBar, tool groups, both Activity/Modern tool UIs, Worked
 * panels) reads the SAME entry for the SAME item id — no conflicting
 * per-tool systems (§6: "Do not create separate, conflicting expansion
 * systems for individual tool types").
 */

interface ExpansionEntry {
  mode: "auto" | "manual-open" | "manual-closed";
  /** Whether the AUTO state currently says open (activity live / grown). */
  autoOpen: boolean;
  /** Last-seen growth signature — only a CHANGED signature is new growth. */
  lastGrowthSig?: string | number;
  /** Monotonic stamp for prune-ordering (oldest auto entries first). */
  at: number;
}

interface ActivityExpansionState {
  entries: Record<string, ExpansionEntry>;
  /** Manual toggle — ALWAYS wins over every auto rule (§5C). */
  toggle: (itemId: string) => void;
  /** Manual set (explicit open/closed) — same precedence as toggle. */
  setManual: (itemId: string, open: boolean) => void;
  /** AUTO: execution/activity started → open unless manually closed.
   *  Returns the resulting open state. */
  notifyActive: (itemId: string) => boolean;
  /** AUTO: new content arrived. `signature` identifies the growth — a
   *  signature EQUAL to the last seen one is a repeat (no trigger, no
   *  reopen); a CHANGED one is genuinely new growth → forced expansion
   *  once (unless manually closed). Returns true when it was new growth
   *  AND the item is now open. */
  notifyGrowth: (itemId: string, signature: string | number) => boolean;
  /** AUTO: activity settled — the auto state stops holding it open (a
   *  manual-open stays open; nothing else changes). */
  notifySettled: (itemId: string) => void;
  /** Development/testing hook — reset the machine. */
  resetExpansion: () => void;
}

/** Prune cap — the machine never grows unbounded (auto-mode entries for
 *  long-gone items are dropped oldest-first; manual intent is preserved
 *  preferentially because it is what the user explicitly asked for). */
const MAX_ENTRIES = 600;

function prune(entries: Record<string, ExpansionEntry>): Record<string, ExpansionEntry> {
  const keys = Object.keys(entries);
  if (keys.length <= MAX_ENTRIES) return entries;
  // Oldest auto-mode entries go first; manual intent outlives them.
  const autoKeys = keys
    .filter((k) => entries[k]!.mode === "auto")
    .sort((a, b) => entries[a]!.at - entries[b]!.at);
  const drop = keys.length - MAX_ENTRIES;
  const next = { ...entries };
  for (let i = 0; i < Math.min(drop, autoKeys.length); i++) delete next[autoKeys[i]!];
  return next;
}

export const useActivityExpansionStore = create<ActivityExpansionState>((set, get) => ({
  entries: {},
  toggle: (itemId) =>
    set((s) => {
      const cur = s.entries[itemId];
      const isOpen = cur ? cur.mode === "manual-open" || (cur.mode === "auto" && cur.autoOpen) : false;
      const next: ExpansionEntry = cur
        ? { ...cur, mode: isOpen ? "manual-closed" : "manual-open", at: Date.now() }
        : { mode: isOpen ? "manual-closed" : "manual-open", autoOpen: isOpen, at: Date.now() };
      return { entries: prune({ ...s.entries, [itemId]: next }) };
    }),
  setManual: (itemId, open) =>
    set((s) => {
      const cur = s.entries[itemId];
      const next: ExpansionEntry = {
        mode: open ? "manual-open" : "manual-closed",
        autoOpen: cur?.autoOpen ?? open,
        lastGrowthSig: cur?.lastGrowthSig,
        at: Date.now(),
      };
      return { entries: prune({ ...s.entries, [itemId]: next }) };
    }),
  notifyActive: (itemId) => {
    set((s) => {
      const cur = s.entries[itemId];
      if (cur?.mode === "manual-closed") return s; // §5C precedence
      const next: ExpansionEntry = {
        mode: cur?.mode ?? "auto",
        autoOpen: true,
        lastGrowthSig: cur?.lastGrowthSig,
        at: Date.now(),
      };
      return { entries: prune({ ...s.entries, [itemId]: next }) };
    });
    const e = get().entries[itemId];
    return !!e && (e.mode === "manual-open" || (e.mode === "auto" && e.autoOpen));
  },
  notifyGrowth: (itemId, signature) => {
    let wasNew = false;
    set((s) => {
      const cur = s.entries[itemId];
      // REPEAT (same signature / re-render / duplicate event) → no-op.
      if (cur && cur.lastGrowthSig === signature) return s;
      wasNew = true;
      // §5C: manual-closed keeps the fold — the growth is still RECORDED
      // (lastGrowthSig advances) so the NEXT genuinely new event is
      // detectable, but the fold itself is never reopened.
      const next: ExpansionEntry = {
        mode: cur?.mode ?? "auto",
        autoOpen: cur?.mode === "manual-closed" ? cur.autoOpen : true,
        lastGrowthSig: signature,
        at: Date.now(),
      };
      return { entries: prune({ ...s.entries, [itemId]: next }) };
    });
    if (!wasNew) return false;
    const e = get().entries[itemId];
    return !!e && e.mode !== "manual-closed" && e.autoOpen;
  },
  notifySettled: (itemId) =>
    set((s) => {
      const cur = s.entries[itemId];
      if (!cur || !cur.autoOpen) return s;
      // Only the AUTO hold releases; manual-open stays exactly as is.
      return { entries: { ...s.entries, [itemId]: { ...cur, autoOpen: false } } };
    }),
  resetExpansion: () => set({ entries: {} }),
}));

// ── the hook — every activity disclosure uses THIS one machine ────────────

export interface UseActivityExpansionOptions {
  /**
   * True while the item's execution/activity is live (a tool running, a
   * thinking stream open). Drives §5B (expand when execution starts).
   * The notify fires on RISING edges only — a settled item is never
   * re-expanded by this signal.
   */
  active: boolean;
  /**
   * A signature of the item's CONTENT (text length, args length, call
   * count…). Every CHANGED signature is genuinely new growth → §5D
   * forced expansion once; equal signatures (re-renders, duplicate
   * events) never re-trigger.
   */
  growthKey?: string | number;
}

/**
 * useActivityExpansion — the ONE expansion contract for ThinkingBars,
 * tool groups, tool cards, Worked panels and every future activity
 * surface (§6: consistent shared state-management while preserving
 * component-specific rendering).
 *
 * Returns:
 *   open     — the effective fold state.
 *   toggle   — the manual toggle (§5C precedence, wired to onClick).
 *   setOpen  — the manual set (explicit open/closed).
 */
export function useActivityExpansion(itemId: string, opts: UseActivityExpansionOptions) {
  const { active, growthKey } = opts;
  const entry = useActivityExpansionStore((s) => s.entries[itemId]);

  // AUTO §5B — execution started → expand (rising edge only, so a
  // re-render with active still true never fights a manual collapse).
  // FALLING edge (settled) → the AUTO hold releases and the item folds
  // back (§8: only stay "Working/Working-visible" while execution is
  // ongoing). A manual-open state is never touched.
  const prevActiveRef = useRef(false);
  useEffect(() => {
    if (active && !prevActiveRef.current) {
      useActivityExpansionStore.getState().notifyActive(itemId);
    } else if (!active && prevActiveRef.current) {
      useActivityExpansionStore.getState().notifySettled(itemId);
    }
    prevActiveRef.current = active;
  }, [active, itemId]);

  // AUTO §5D — genuinely new (non-repeating) content growth → forced
  // expansion once. Duplicate/repeated growth never re-triggers.
  // GROWTH ONLY APPLIES WHILE THE ITEM IS LIVE: a settled item's FIRST
  // signature registration (history hydration, remount) is a registration,
  // NOT growth — it must never open anything (settled items render the
  // collapsed summary by default).
  useEffect(() => {
    if (growthKey === undefined || !active) return;
    useActivityExpansionStore.getState().notifyGrowth(itemId, growthKey);
  }, [itemId, growthKey, active]);

  // Effective fold (§5C): manual intent beats the auto state.
  const open = useMemo(() => {
    if (!entry) return false;
    if (entry.mode === "manual-open") return true;
    if (entry.mode === "manual-closed") return false;
    return entry.autoOpen;
  }, [entry]);

  return {
    open,
    toggle: () => useActivityExpansionStore.getState().toggle(itemId),
    setOpen: (v: boolean) => useActivityExpansionStore.getState().setManual(itemId, v),
    /** True once the user has explicitly interacted with this item. */
    isManual: entry ? entry.mode !== "auto" : false,
  };
}
