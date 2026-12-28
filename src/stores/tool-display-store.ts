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
 *                  reference design): ONE collapsed "Worked Xs · N tool
 *                  calls · N thoughts" summary row per turn, expanding into
 *                  the connector-line trace of thinking rows, tool rows
 *                  (colored icon · label · monospace arg · duration ·
 *                  exit pill) and ask_user question cards.
 *  - "modern"    : the Modern tool UI (the supplied ZIP implementation,
 *                  2026-12-28) — the "Worked Ns · N tool calls · N
 *                  thoughts" summary trace with the per-tool solid-fill
 *                  SVG icon set, running shimmer, grid-accordion detail
 *                  drawers, and intelligent Worked-section separation:
 *                  consecutive tool calls group into one section, normal
 *                  assistant text ends the section, and later tools open a
 *                  NEW section at their true chronological position.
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
