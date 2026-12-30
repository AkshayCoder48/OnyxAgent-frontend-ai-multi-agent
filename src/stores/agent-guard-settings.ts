"use client";

import { create } from "zustand";
import { persist } from "zustand/middleware";

/**
 * Agent runtime guard settings — persistent, per-browser flags that protect
 * invariants the user has explicitly demanded. These are GUARDS, never
 * features: flipping one off does not enable new behavior; it only removes
 * a protection (with the consequences clearly described in the UI).
 */
export interface AgentGuardSettingsState {
  /**
   * "Prevent Automatic Compaction" — ON by default.
   *
   * The automatic context-compaction system was fully removed from the app
   * (2026-12-30 user directive): no token thresholds, no tiered trimming,
   * no digest injection, no compression UI. This setting is the persistent
   * expression of that decision — a defense-in-depth GUARD, not a
   * compaction implementation:
   *
   *   - ON  (default): any future/stray code path that would trigger
   *     automatic compaction is refused before it can touch the
   *     conversation. Context is always sent verbatim (the only shaping is
   *     the plain message-count window cap).
   *   - OFF: the guard stops refusing — historical conversations and any
   *     legacy third-party code that expects a compactor simply get "not
   *     compacted" behavior. Nothing new is enabled.
   *
   * Manual, on-demand features (e.g. "Summarize This Chat") are NOT
   * compaction: they never modify the original conversation and are
   * unaffected by this flag.
   */
  preventAutomaticCompaction: boolean;
  setPreventAutomaticCompaction: (enabled: boolean) => void;
}

export const useAgentGuardSettings = create<AgentGuardSettingsState>()(
  persist(
    (set) => ({
      preventAutomaticCompaction: true,
      setPreventAutomaticCompaction: (enabled) =>
        set({ preventAutomaticCompaction: enabled }),
    }),
    { name: "agent-guard-settings" },
  ),
);
