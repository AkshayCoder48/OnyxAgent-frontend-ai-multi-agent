"use client";

import { create } from "zustand";
import { persist } from "zustand/middleware";

/**
 * Chat header visibility (PRD 2026-12-22 "hide the chat header"):
 * a persisted appearance preference — hide the chat workspace's glass top
 * bar for a maximized conversation view. The chat viewport is a flex
 * column (header shrink-0 + chat area flex-1 min-h-0), so hiding the
 * header just grows the chat area — no fixed heights to recompute and no
 * layout break. Re-enable from Settings → Appearance.
 */
interface ChatHeaderState {
  /** When true the chat top bar (title, hamburger, ⋮ menu) is hidden. */
  hidden: boolean;
  setHidden: (hidden: boolean) => void;
  toggle: () => void;
}

export const useChatHeaderStore = create<ChatHeaderState>()(
  persist(
    (set) => ({
      hidden: false,
      setHidden: (hidden) => set({ hidden }),
      toggle: () => set((s) => ({ hidden: !s.hidden })),
    }),
    { name: "chat-header-storage" },
  ),
);
