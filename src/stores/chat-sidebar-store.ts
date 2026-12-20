"use client";

import { create } from "zustand";
import { persist } from "zustand/middleware";

interface ChatSidebarState {
  /** Mobile sheet (below md) open state for the conversation sidebar. */
  isOpen: boolean;
  open: () => void;
  close: () => void;
  toggle: () => void;
  /**
   * Desktop icon-rail collapse state for the conversation sidebar (md+).
   * Lifted out of the component so the workspace layout (ChatPage) can
   * auto-collapse the rail when a right-hand panel needs the space —
   * one source of truth for both the collapse chevron and the layout logic.
   */
  collapsed: boolean;
  collapse: () => void;
  expand: () => void;
  toggleCollapsed: () => void;
  /**
   * Desktop FULLY-hidden state (md+) — the whole sidebar pane (rail
   * included) unmounts its width, giving the chat the full row. The user
   * brings it back with the header button or Ctrl/Cmd+B. Distinct from
   * `collapsed` (icon rail) on purpose: "hide the sidebar" and "collapse
   * to icons" are different asks — the rail was previously the only
   * option, which read as the hide-sidebar button being ignored.
   */
  hidden: boolean;
  hide: () => void;
  show: () => void;
  toggleHidden: () => void;
}

export const useChatSidebarStore = create<ChatSidebarState>()(
  persist(
    (set) => ({
      isOpen: false,
      open: () => set({ isOpen: true }),
      close: () => set({ isOpen: false }),
      toggle: () => set((state) => ({ isOpen: !state.isOpen })),
      collapsed: false,
      collapse: () => set({ collapsed: true }),
      expand: () => set({ collapsed: false }),
      toggleCollapsed: () => set((state) => ({ collapsed: !state.collapsed })),
      hidden: false,
      hide: () => set({ hidden: true }),
      show: () => set({ hidden: false }),
      toggleHidden: () => set((state) => ({ hidden: !state.hidden })),
    }),
    {
      name: "chat-sidebar-storage",
      // Only the desktop geometry prefs persist — `isOpen` is the mobile
      // sheet's ephemeral state.
      partialize: (state) => ({ collapsed: state.collapsed, hidden: state.hidden }),
    },
  ),
);
