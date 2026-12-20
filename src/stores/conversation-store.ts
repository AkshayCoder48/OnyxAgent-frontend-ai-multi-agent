"use client";

import { create } from "zustand";
import type { ConversationMessage } from "@/types";

interface ConversationState {
  // UI state only. The conversations LIST is owned by React Query
  // (qk.conversations.list). This store holds the current selection, the
  // loaded messages for that selection, and the fetch/select status.
  currentConversationId: string | null;
  currentMessages: ConversationMessage[];
  /** SINGLE SOURCE OF TRUTH (PRD §17): the id whose messages are currently
   *  held in `currentMessages`, or null when none have been loaded yet.
  *  `currentConversationId` drives selection; `hydratedConversationId`
  *  verifies the message array actually belongs to that selection — every
  *  consumer must check the pair before painting, so a stale fetch for
  *  conversation A can never overwrite the view of conversation B. */
  hydratedConversationId: string | null;
  isLoading: boolean;
  error: string | null;

  setCurrentConversationId: (id: string | null) => void;
  /** Atomically switch conversation: set the id, clear any stale messages
   *  from the previous conversation, and (optionally) flag loading. Use this
   *  from `selectConversation` so the message array can never leak across
   *  conversations between the id change and the fetch resolving. */
  selectConversation: (id: string | null, opts?: { loading?: boolean }) => void;
  /** CHAT BRANCHES: store the active-branch leaf for the SELECTED
   *  conversation (guarded like setMessagesFor). */
  /** Attach a JUST-CREATED conversation (runtime `conversation_created`):
   *  switches the id WITHOUT clearing anything and marks it hydrated — the
   *  live streaming messages in the chat store are authoritative, so the
   *  DB-reload effect must not fire for this id (PRD §23–24: never wipe a
   *  live generation with an empty DB fetch). */
  attachConversation: (id: string) => void;
  /** Atomically store fetched messages together with the id they belong to.
   *  Stale results (id no longer selected) are rejected. */
  setMessagesFor: (id: string, messages: ConversationMessage[]) => void;
  setCurrentMessages: (messages: ConversationMessage[]) => void;
  addMessage: (message: ConversationMessage) => void;
  setLoading: (loading: boolean) => void;
  setError: (error: string | null) => void;
  reset: () => void;

  // ── WINDOWED HYDRATION (large-conversation perf) ─────────────────────────
  /** True when the DB holds messages OLDER than the hydrated window — set
   *  by the loader (tail fetch) when the fetched count equals the window
   *  cap or an explicit oldest-row probe says older rows exist. Drives
   *  the "Load earlier messages" button. Cleared on every select/attach. */
  hasOlderMessages: boolean;
  /** In-flight guard for the backfill button (disables it while loading). */
  isLoadingEarlier: boolean;
  /** Prepend older messages (guarded like setMessagesFor) — the backfill
   *  action from getMessagesBefore lands here. */
  prependMessagesFor: (id: string, messages: ConversationMessage[], hasOlder: boolean) => void;
  /** Mark the window as exhausted (no older rows) — hides the button. */
  setHasOlderMessages: (hasOlder: boolean) => void;
  setLoadingEarlier: (loading: boolean) => void;
  /** Temporary Chat session flag: true while the active chat is a Temporary
   *  Chat (before or after first message creation). Cleared on normal new chat
   *  or when selecting a non-temporary conversation. */
  isTemporaryMode: boolean;
  setTemporaryMode: (temporary: boolean) => void;
}

/**
 * On initial load, hydrate `currentConversationId` from the URL `?id=` param
 * so the sidebar immediately highlights the active chat — even before
 * `fetchConversations()` resolves. Without this, the store starts with
 * `null` and the sidebar shows "no chat selected" during the brief loading
 * window after a page refresh (PRD §24).
 */
function getInitialConversationId(): string | null {
  if (typeof window === "undefined") return null; // SSR safety
  try {
    const params = new URLSearchParams(window.location.search);
    const id = params.get("id");
    return id || null;
  } catch {
    return null;
  }
}

const initialState = {
  currentConversationId: getInitialConversationId(),
  currentMessages: [] as ConversationMessage[],
  hydratedConversationId: null as string | null,
  isLoading: false,
  error: null as string | null,
  hasOlderMessages: false,
  isLoadingEarlier: false,
  isTemporaryMode: false,
};

export const useConversationStore = create<ConversationState>((set) => ({
  ...initialState,

  // Atomically clear `currentMessages` whenever the conversation id changes.
  // Without this, the chat-container useEffect that loads DB messages into
  // the chat store could fire between the id change and the next
  // `setCurrentMessages` call — and find the PREVIOUS conversation's messages
  // still in `currentMessages`, painting them into the new conversation.
  // No-op when the id is unchanged so subscribers don't get a spurious re-render.
  setCurrentConversationId: (id) =>
    set((state) => {
      if (state.currentConversationId === id) return state;
      return { currentConversationId: id, currentMessages: [], hydratedConversationId: null };
    }),

  // Atomic select: id + clear messages + (optional) loading flag in one
  // state update. The hook layer (`use-conversations.ts`) calls this and
  // then does the async fetch; the messages array stays `[]` until the
  // fetch resolves, so no stale data can bleed through.
  selectConversation: (id, opts) =>
    set((state) => {
      if (state.currentConversationId === id && opts?.loading === undefined) {
        return state;
      }
      return {
        currentConversationId: id,
        currentMessages: [],
        hydratedConversationId: null,
        // Only flip loading when explicitly requested; the caller controls
        // the loading lifecycle (sets true before fetch, false after).
        isLoading: opts?.loading ?? state.isLoading,
        error: null,
        // Windowed-hydration bookkeeping resets with the window itself.
        hasOlderMessages: false,
        isLoadingEarlier: false,
      };
    }),

  attachConversation: (id) =>
    set((state) => {
      if (state.currentConversationId === id && state.hydratedConversationId === id) {
        return state;
      }
      return {
        currentConversationId: id,
        // Do NOT keep stale messages from another conversation, but the
        // live chat store is NOT touched here — the runtime keeps streaming
        // into it for this same conversation.
        currentMessages: [],
        hydratedConversationId: id,
        error: null,
        // A freshly-created conversation never has older rows.
        hasOlderMessages: false,
        isLoadingEarlier: false,
      };
    }),

  setMessagesFor: (id, messages) =>
    set((state) => {
      // Stale fetch — the user switched away before this resolved. Drop it
      // so A's late result can never paint over B's view (PRD §19).
      if (state.currentConversationId !== id) return state;
      return {
        currentMessages: messages,
        hydratedConversationId: id,
      };
    }),

  setCurrentMessages: (messages) => set({ currentMessages: messages }),

  addMessage: (message) =>
    set((state) => ({
      currentMessages: [...(state.currentMessages || []), message],
    })),

  // ── WINDOWED HYDRATION (large-conversation perf) ─────────────────────────
  prependMessagesFor: (id, messages, hasOlder) =>
    set((state) => {
      // Stale backfill — the user switched away before this resolved.
      if (state.currentConversationId !== id || state.hydratedConversationId !== id) {
        return state;
      }
      // Dedup by id: the boundary row can arrive in both the old window's
      // head and the backfill's tail under a same-created_at race.
      const existing = new Set(state.currentMessages.map((m) => m.id));
      const fresh = messages.filter((m) => !existing.has(m.id));
      return {
        currentMessages: [...fresh, ...state.currentMessages],
        hasOlderMessages: hasOlder,
        isLoadingEarlier: false,
      };
    }),

  setHasOlderMessages: (hasOlder) => set({ hasOlderMessages: hasOlder }),

  setLoadingEarlier: (loading) => set({ isLoadingEarlier: loading }),

  setTemporaryMode: (temporary) => set({ isTemporaryMode: temporary }),

  setLoading: (loading) => set({ isLoading: loading }),

  setError: (error) => set({ error }),

  reset: () => set(initialState),
}));
