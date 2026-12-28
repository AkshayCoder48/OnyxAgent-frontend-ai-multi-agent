"use client";

import { create } from "zustand";
import { persist } from "zustand/middleware";

export type ToolDisplayMode = "simple" | "technical" | "activity" | "modern";

interface ToolDisplayState {
  mode: ToolDisplayMode;
  setMode: (mode: ToolDisplayMode) => void;
}

/**
 * Tool activity display preference — how tool calls render across the chat,
 * the tool timeline, and the timeline dialog:
 *
 *  - "simple"    : plain-language sentences. No tool names, no code, no raw
 *                  arguments or output — for people who don't read code.
 *  - "technical" : full tool cards — tool names, arguments, diffs, raw
 *                  output, and the per-card "view details" toggle.
 *  - "activity"  : the grouped agent-activity timeline (the uploaded
 *                  reference design): individual "Worked Xs · N tool calls
 *                  · N thoughts" Worked components, one per maximal run of
 *                  consecutive thinking/tool events — normal assistant
 *                  text interrupts a component (renders as an ordinary
 *                  bubble) and the next tool execution opens a NEW
 *                  component. Never a final parent wrapper.
 *  - "modern"    : the Modern tool UI (the supplied ZIP implementation,
 *                  2026-12-28) — the same individual Worked sections
 *                  (per-tool solid-fill SVG icons, running shimmer,
 *                  grid-accordion detail drawers), and after the turn
 *                  genuinely completes ONE final parent Worked component
 *                  collapses the complete execution history (sections +
 *                  intervening messages; a single-section turn keeps its
 *                  one component as is).
 *
 * Persisted per browser (localStorage), defaulting to the friendly view so
 * non-coders never meet raw tool calls unless they ask for them.
 */
export const useToolDisplayStore = create<ToolDisplayState>()(
  persist(
    (set) => ({
      mode: "simple",
      setMode: (mode) => set({ mode }),
    }),
    { name: "tool-display-storage" },
  ),
);
