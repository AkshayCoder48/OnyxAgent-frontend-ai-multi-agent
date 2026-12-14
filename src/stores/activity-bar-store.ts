"use client";

import { create } from "zustand";

interface ActivityBarState {
  /** Single-open accordion: at most one work-process ActivityBar is enlarged at a time. */
  openMessageId: string | null;
  toggle: (messageId: string) => void;
  open: (messageId: string) => void;
  close: (messageId: string) => void;
  closeAll: () => void;
}

export const useActivityBarStore = create<ActivityBarState>((set) => ({
  openMessageId: null,
  toggle: (messageId) =>
    set((s) => ({ openMessageId: s.openMessageId === messageId ? null : messageId })),
  open: (messageId) => set({ openMessageId: messageId }),
  close: (messageId) =>
    set((s) => (s.openMessageId === messageId ? { openMessageId: null } : s)),
  closeAll: () => set({ openMessageId: null }),
}));
