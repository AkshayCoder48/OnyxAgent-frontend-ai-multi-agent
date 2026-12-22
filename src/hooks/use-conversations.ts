"use client";

import { useCallback, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { conversationService } from "@/lib/services";
import { db } from "@/lib/db";
import { executionHub } from "@/lib/agent/execution-hub";
import { touchProjectActivity } from "@/lib/projects/service";
import { useProjectsStore } from "@/lib/projects/store";
import {
  getLastProjectConversation,
  setLastProjectConversation,
} from "@/components/projects/project-identity";
import { useAuthStore } from "@/stores";
import { qk } from "@/lib/query-keys";
import { getErrorMessage, setUrlParam } from "@/lib/utils";
import { useConversationStore, useChatStore } from "@/stores";
import { startNewChatSession, startTemporaryChatSession } from "@/lib/chat/new-chat";
import { notifyConversationsChanged } from "@/lib/chat-events";
import type { Conversation } from "@/types";

/** NEWEST-N HYDRATION WINDOW (large-conversation perf): how many messages
 *  a conversation open hydrates from Dexie. Older rows are backfilled on
 *  demand by the "Load earlier messages" button — see message-list. Sized
 *  generously above the runtime's own 80-message context window so the
 *  visible tail is always fully hydrated. */
export const CONVERSATION_WINDOW_SIZE = 300;

const PAGE_SIZE = 30;

/** Projects data layer — page size for project/general scoped fetches
 *  (fetchConversations opts). Larger than the sidebar's shared list because
 *  scoped calls come straight from the service, not the paged cache. */
const PROJECT_SCOPED_LIMIT = 200;

/** Scope options for `fetchConversations` (Projects data layer):
 *  - `projectId: "<id>"` — only that project's conversations,
 *  - `projectId: null` — only GENERAL chats (project_id falsy),
 *  - omitted / `undefined` — all conversations (the pre-projects behavior). */
export interface FetchConversationsOpts {
  projectId?: string | null;
  /** Result cap for scoped fetches (default 200). */
  limit?: number;
}

/** Options for `createConversation`: `projectId` assigns the new
 *  conversation to a project (persisted as `project_id`; also bumps the
 *  project's `last_activity_at`). */
export interface CreateConversationOpts {
  projectId?: string;
}

/**
 * Read the current user id from the auth store. Throws a friendly error if no
 * user is signed in — every call to `conversationService` needs the id so
 * Dexie can scope the query.
 */
function useUserId(): () => string {
  return useCallback(() => {
    const userId = useAuthStore.getState().user?.id;
    if (!userId) {
      throw new Error("You must be signed in to access conversations.");
    }
    return userId;
  }, []);
}

export function useConversations() {
  const queryClient = useQueryClient();
  const getUserId = useUserId();
  // Subscribe to auth store so the query re-enables when the user loads.
  const userId = useAuthStore((s) => s.user?.id);
  // ── RENDER-ISOLATED SUBSCRIPTIONS ────────────────────────────────────────
  // Every store subscription below is SELECTOR-based: this hook is consumed
  // by layout-level surfaces (ChatWorkspace, ConversationSidebar, chat
  // containers) that must NOT re-render on store fields they never read.
  // The previous no-selector destructure subscribed consumers to the ENTIRE
  // conversation store AND the ENTIRE chat store — every field change
  // (streaming state flips, message repaints, unrelated conversations)
  // re-rendered the whole workspace tree including every docked panel and
  // the full conversation list. Actions come from selectors too: store
  // action references are stable, so these subscriptions never re-render.
  const currentConversationId = useConversationStore((s) => s.currentConversationId);
  const selectLoading = useConversationStore((s) => s.isLoading);
  const error = useConversationStore((s) => s.error);
  const setCurrentConversationId = useConversationStore((s) => s.setCurrentConversationId);
  const setMessagesFor = useConversationStore((s) => s.setMessagesFor);
  const setLoading = useConversationStore((s) => s.setLoading);
  const setError = useConversationStore((s) => s.setError);
  const clearMessages = useChatStore((s) => s.clearMessages);
  const hasMoreRef = useRef(true);
  // Tracks the in-flight message fetch so a rapid conversation switch can abort
  // the previous request — otherwise a slower earlier fetch could resolve last
  // and overwrite the messages of the conversation the user actually selected.
  const messagesAbortRef = useRef<AbortController | null>(null);
  // Monotonic request id — incremented on every `selectConversation` /
  // `fetchConversations`-driven message fetch. After each await, we compare
  // the captured id against the latest; if they differ, a newer select
  // superseded us and we must NOT touch the store. This is defense-in-depth
  // on top of the AbortController guard (the controller only flips aborted
  // for the PREVIOUS request, but IndexedDB queries can't actually be
  // cancelled — both guards together cover every interleaving).
  const selectRequestIdRef = useRef(0);

  // React Query owns the list: cached across navigations, deduped, no refetch
  // storms. Both active and archived are fetched in one call so the sidebar
  // tabs can partition them client-side. Mutations patch the cache directly.
  // The key is USER-SCOPED (see qk.conversations.list) so the async
  // local-user → real-user swap on app boot refetches instead of showing
  // a stale empty list until a route change.
  const listKey = qk.conversations.list(userId ?? undefined);
  const hiddenListKey = qk.conversations.hiddenList(userId ?? undefined);
  const { data: conversations = [], isLoading: listLoading } = useQuery({
    queryKey: listKey,
    queryFn: async () => {
      const userId = getUserId();
      const items = await conversationService.list(userId, {
        limit: PAGE_SIZE,
        includeArchived: true,
        includeHidden: false,
      });
      hasMoreRef.current = items.length >= PAGE_SIZE;
      return items;
    },
    enabled: !!userId,
  });

  const { data: hiddenConversations = [], isLoading: hiddenListLoading } = useQuery({
    queryKey: hiddenListKey,
    queryFn: async () => {
      const userId = getUserId();
      return conversationService.listHidden(userId);
    },
    enabled: !!userId,
  });

  // Memoized writeCache bound to the CURRENT user's key — mutations always
  // patch the list the UI is actually reading.
  const writeCache = useCallback(
    (updater: (prev: Conversation[]) => Conversation[]) =>
      queryClient.setQueryData<Conversation[]>(listKey, (prev = []) =>
        updater(prev),
      ),
    [queryClient, listKey],
  );

  const writeHiddenCache = useCallback(
    (updater: (prev: Conversation[]) => Conversation[]) =>
      queryClient.setQueryData<Conversation[]>(hiddenListKey, (prev = []) =>
        updater(prev),
      ),
    [queryClient, hiddenListKey],
  );

  // `isLoading` historically reflected both the list fetch and the
  // select-messages fetch; preserve that union.
  const isLoading = listLoading || selectLoading;

  // Shared guarded loader used by BOTH the URL auto-hydration and the
  // sidebar `selectConversation`. Behaviors:
  //  - Re-clicking the CURRENTLY LOADED conversation is a no-op (PRD §21 —
  //    never destructively clear the visible messages).
  //  - Switching conversations atomically clears the stale message array,
  //    fetches, and stores the result tagged with the id it belongs to.
  //  - `verifyInList` (URL auto-hydration) additionally checks the fetched
  //    list and drops the selection when the conversation no longer exists
  //    (PRD §18.3 — verify activeChatId exists).
  const loadConversationMessages = useCallback(
    async (id: string, opts?: { verifyInList?: boolean; skipUrlParam?: boolean }) => {
      // Already the selected AND loaded conversation — no destructive reload.
      const state0 = useConversationStore.getState();
      if (state0.currentConversationId === id && state0.hydratedConversationId === id) {
        return;
      }

      // Abort any previous in-flight message fetch so an earlier, slower request
      // can't resolve after this one and show the wrong messages.
      messagesAbortRef.current?.abort();
      const controller = new AbortController();
      messagesAbortRef.current = controller;
      const myRequestId = ++selectRequestIdRef.current;

      // Peek the target conversation's visibility metadata so we never write
      // `?id=` for a temporary chat or auto-restore an orphaned temp chat.
      const targetRow = await db.conversations.get(id).catch(() => undefined);
      if (controller.signal.aborted || selectRequestIdRef.current !== myRequestId) {
        return;
      }
      const targetIsTemporary = Boolean(targetRow?.is_temporary);
      if (opts?.verifyInList && targetIsTemporary) {
        const hasLiveExec = executionHub.getFor(id)?.status === "running";
        if (!hasLiveExec) {
          useConversationStore.getState().setTemporaryMode(false);
          useConversationStore.getState().selectConversation(null, { loading: false });
          setUrlParam("id", null);
          return;
        }
      }

      // Atomically switch id + clear messages + flag loading. The clear is
      // the critical fix: `currentMessages` can never hold the PREVIOUS
      // conversation's messages while the id points at the new one.
      useConversationStore.getState().setTemporaryMode(targetIsTemporary);
      useConversationStore.getState().selectConversation(id, { loading: true });
      // Also synchronously clear the chat-store (streaming buffer) when this
      // is a real SWITCH so the previous conversation's streamed content
      // doesn't bleed in. (On URL auto-hydration after refresh the chat
      // store may hold the sessionStorage-restored messages for THIS SAME
      // conversation — keep those; the DB fetch replaces them below.)
      if (state0.currentConversationId !== id) {
        clearMessages();
      }
      // PATH-ROUTE CHATS (hidden chats at /hiddens/<chatId> — the hidden-chat
      // navigation fix, MASTER PRD Part 9): the conversation id lives in the
      // PATH, not the ?id= query param — never write the query param there.
      if (!opts?.skipUrlParam) {
        setUrlParam("id", targetIsTemporary ? null : id);
      }
      setError(null);
      try {
        // WINDOWED HYDRATION (large-conversation perf): fetch only the
        // newest WINDOW messages via the [conversation_id+created_at]
        // compound index. A 5,000-message conversation used to pay a
        // full-table sort + 3 × N-id joins + N conversions here on EVERY
        // open — the "large chats are janky" root cause. The runtime
        // itself only ever consumes the last ~80 messages, so this window
        // loses nothing the model sees. Older history: the "Load earlier
        // messages" button in the message list backfills upward.
        const msgs = await conversationService.getMessagesTail(
          id,
          CONVERSATION_WINDOW_SIZE,
          useAuthStore.getState().user?.id,
        );
        // Guard against a superseded request resolving after a newer select.
        if (controller.signal.aborted || selectRequestIdRef.current !== myRequestId) {
          return;
        }
        if (opts?.verifyInList) {
          const exists = await conversationService.exists(id);
          if (controller.signal.aborted || selectRequestIdRef.current !== myRequestId) {
            return;
          }
          // HIDDEN-CHAT LEAK FIX (user report 2026-12-22: "hidden chats are
          // still in /chats route"): `exists` alone happily verified a HIDDEN
          // conversation — /chat?id=<hidden-id> hydrated it like a normal
          // chat. The ?id= path is exclusive to the /chat route, so a hidden
          // id must select nothing here. The /hiddens/<chatId> route never
          // passes verifyInList, so hidden chats still open at their own URL.
          const targetIsHidden = Boolean(targetRow?.is_hidden);
          if (!exists || targetIsHidden) {
            // Not accessible (deleted, no permission) or hidden — clear the
            // stale id.
            useConversationStore.getState().setTemporaryMode(false);
            useConversationStore.getState().selectConversation(null, { loading: false });
            setUrlParam("id", null);
            return;
          }
        }
        setMessagesFor(id, msgs);
        // WINDOWED HYDRATION: when the fetch returned a FULL window there are
        // (almost surely) older rows beyond it — arm the "Load earlier
        // messages" backfill. A short-count fetch is the whole conversation.
        const st = useConversationStore.getState();
        if (st.currentConversationId === id) {
          st.setHasOlderMessages(msgs.length >= CONVERSATION_WINDOW_SIZE);
        }
      } catch (err) {
        // Ignore aborted/superseded requests — they're expected on rapid switch.
        if (
          controller.signal.aborted ||
          selectRequestIdRef.current !== myRequestId ||
          (err instanceof DOMException && err.name === "AbortError")
        ) {
          return;
        }
        const message = getErrorMessage(err, "Failed to fetch messages");
        setError(message);
      } finally {
        // Only the most recent request owns the loading flag.
        if (messagesAbortRef.current === controller) {
          if (selectRequestIdRef.current === myRequestId) {
            setLoading(false);
          }
          messagesAbortRef.current = null;
        }
      }
    },
    [clearMessages, setMessagesFor, setLoading, setError, queryClient],
  );

  // ── "LOAD EARLIER" BACKFILL (windowed hydration, large-conversation
  // perf): extends the hydrated window upward by another window's worth of
  // rows. Fires from the button the message list renders when
  // hasOlderMessages is armed. Cheap by construction: the compound-index
  // range scan reads ONLY the limit rows strictly older than the current
  // window's oldest boundary — never the full array.
  const loadEarlierMessages = useCallback(async () => {
    const st = useConversationStore.getState();
    const id = st.currentConversationId;
    const boundary = st.currentMessages[0]?.created_at;
    if (!id || !boundary || st.isLoadingEarlier) return;
    st.setLoadingEarlier(true);
    try {
      const older = await conversationService.getMessagesBefore(
        id,
        boundary,
        CONVERSATION_WINDOW_SIZE,
        useAuthStore.getState().user?.id,
      );
      const st2 = useConversationStore.getState();
      // Switched away mid-fetch — drop the backfill on the floor.
      if (st2.currentConversationId !== id) return;
      st2.prependMessagesFor(id, older, older.length >= CONVERSATION_WINDOW_SIZE);
    } catch {
      useConversationStore.getState().setLoadingEarlier(false);
    }
  }, []);

  // Tracks whether the URL-driven auto-hydration has already run for this
  // page load (PRD §18). On mount, `currentConversationId` is pre-hydrated
  // from the URL `?id=` — so the naive check "id already selected → skip
  // loading" left the app on the EMPTY home screen with zero messages after
  // every refresh. Auto-hydration runs at most once per page load, only when
  // the messages for the URL id haven't been loaded, and never while a turn
  // is streaming (the live chat store is authoritative then).
  const autoHydratedRef = useRef(false);

  const fetchConversations = useCallback(
    async (opts?: FetchConversationsOpts): Promise<Conversation[]> => {
    // The list query auto-fetches and dedupes; force a fresh pull here to keep
    // the previous explicit-refresh semantics (e.g. after a new conversation
    // is created during an agent turn). Start it FIRST so the verifyInList
    // check below can see fresh list data. Invalidating the `all` prefix
    // covers the user-scoped list key regardless of which user id is live.
    const listPromise = queryClient.invalidateQueries({ queryKey: qk.conversations.all() });

    const urlId = new URLSearchParams(window.location.search).get("id");
    const convState = useConversationStore.getState();
    const needsHydration =
      !!urlId &&
      (convState.currentConversationId !== urlId || convState.hydratedConversationId !== urlId);

    if (urlId && needsHydration && !autoHydratedRef.current && !useChatStore.getState().isStreaming) {
      autoHydratedRef.current = true;
      await listPromise;
      // Legacy OnyxCode (Code Mode) conversations are no longer openable —
      // strip the id so it can't re-hydrate, and leave the selection fresh.
      const list = queryClient.getQueryData<Conversation[]>(listKey) ?? [];
      const target = list.find((c) => c.id === urlId);
      if (target?.mode === "code") {
        window.history.replaceState({}, "", window.location.pathname);
      } else {
        // `loadConversationMessages` performs the full guarded select+fetch.
        // It is safe even when the id is already "selected" — the point is
        // that its MESSAGES were never loaded for this page load.
        await loadConversationMessages(urlId, { verifyInList: true });
      }
    } else {
      await listPromise;
    }

    // Projects data layer: an EXPLICIT scope (project id, or null for
    // general-only) is served straight from the service — the shared
    // React-Query list is paged at PAGE_SIZE, so filtering it client-side
    // would under-return for busy projects. Without a scope, return the
    // shared cached list (existing callers ignore the value anyway).
    if (opts && opts.projectId !== undefined) {
      return conversationService.list(getUserId(), {
        limit: opts.limit ?? PROJECT_SCOPED_LIMIT,
        includeArchived: true,
        projectId: opts.projectId,
      });
    }
    return queryClient.getQueryData<Conversation[]>(listKey) ?? [];
    },
    [queryClient, loadConversationMessages, getUserId, listKey],
  );

  const loadingMoreRef = useRef(false);

  const fetchMoreConversations = useCallback(async () => {
    if (!hasMoreRef.current || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    const current = queryClient.getQueryData<Conversation[]>(listKey) ?? [];
    try {
      const userId = getUserId();
      const more = await conversationService.list(userId, {
        limit: PAGE_SIZE,
        skip: current.length,
        includeArchived: true,
      });
      if (more.length > 0) {
        // Dedupe in case a refetch raced with the append.
        writeCache((prev) => {
          const seen = new Set(prev.map((c) => c.id));
          return [...prev, ...more.filter((c) => !seen.has(c.id))];
        });
      }
      hasMoreRef.current = more.length >= PAGE_SIZE;
    } catch {
    } finally {
      loadingMoreRef.current = false;
    }
  }, [queryClient, writeCache, getUserId, listKey]);

  const createConversation = useCallback(
    async (title?: string, opts?: CreateConversationOpts): Promise<Conversation | null> => {
      setLoading(true);
      setError(null);
      // OPTIMISTIC CREATE (2026-11-14 directive — the UI fakes instant, the
      // network works in the background): a temp row appears in the list the
      // moment the user asks for a chat; when the service resolves it is
      // swapped for the real row; on failure the temp vanishes again.
      const tempId = `temp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const now = new Date().toISOString();
      const optimistic: Conversation = {
        id: tempId,
        title: title ?? "New chat",
        created_at: now,
        updated_at: now,
        is_archived: false,
        is_demo: false,
        mode: "agent",
        ...(opts?.projectId ? { project_id: opts.projectId } : {}),
      };
      writeCache((prev) => [optimistic, ...prev]);
      try {
        const userId = getUserId();
        const newConversation = await conversationService.create(userId, title, undefined, {
          projectId: opts?.projectId,
        });
        // Projects data layer: a conversation created inside a project
        // bumps the project's activity clock (best-effort — a concurrently
        // deleted project must never fail the chat creation).
        if (opts?.projectId) {
          try {
            await touchProjectActivity(opts.projectId);
          } catch {
            // opportunistic — ignore
          }
        }
        writeCache((prev) => [
          newConversation,
          ...prev.filter((c) => c.id !== tempId),
        ]);
        return newConversation;
      } catch (err) {
        const message = getErrorMessage(err, "Failed to create conversation");
        setError(message);
        writeCache((prev) => prev.filter((c) => c.id !== tempId));
        toast.error(message);
        return null;
      } finally {
        setLoading(false);
      }
    },
    [writeCache, setLoading, setError, getUserId],
  );

  const archiveConversation = useCallback(
    async (id: string) => {
      try {
        await conversationService.update(id, { is_archived: true });
        writeCache((prev) => prev.map((c) => (c.id === id ? { ...c, is_archived: true } : c)));
        toast.success("Conversation archived");
      } catch (err) {
        const message = getErrorMessage(err, "Failed to archive conversation");
        setError(message);
        toast.error(message);
      }
    },
    [writeCache, setError],
  );

  const unarchiveConversation = useCallback(
    async (id: string) => {
      try {
        await conversationService.update(id, { is_archived: false });
        writeCache((prev) => prev.map((c) => (c.id === id ? { ...c, is_archived: false } : c)));
        toast.success("Conversation restored");
      } catch (err) {
        const message = getErrorMessage(err, "Failed to restore conversation");
        setError(message);
        toast.error(message);
      }
    },
    [writeCache, setError],
  );

  const hideConversation = useCallback(
    async (id: string) => {
      // Hiding NEVER interrupts an active execution and ALWAYS preserves the
      // original conversation ID, messages, attachments, and execution history.
      let target: Conversation | undefined;
      writeCache((prev) => {
        target = prev.find((c) => c.id === id);
        return prev.filter((c) => c.id !== id);
      });
      try {
        await conversationService.hide(id, true);
        const now = new Date().toISOString();
        const hiddenRow = target ?? (await db.conversations.get(id).catch(() => undefined));
        if (hiddenRow) {
          const updated: Conversation = {
            ...hiddenRow,
            is_hidden: true,
            hidden_at: now,
          };
          writeHiddenCache((prev) => [
            updated,
            ...prev.filter((c) => c.id !== id),
          ]);
        }
        notifyConversationsChanged();
        toast.success("Chat hidden from regular history");
      } catch (err) {
        const message = getErrorMessage(err, "Failed to hide conversation");
        setError(message);
        if (target) writeCache((prev) => [target!, ...prev.filter((c) => c.id !== id)]);
        toast.error(message);
      }
    },
    [writeCache, writeHiddenCache, setError],
  );

  const unhideConversation = useCallback(
    async (id: string) => {
      // Unhiding returns the conversation to normal history with its original
      // conversation ID intact, never interrupting active executions.
      let target: Conversation | undefined;
      writeHiddenCache((prev) => {
        target = prev.find((c) => c.id === id);
        return prev.filter((c) => c.id !== id);
      });
      try {
        await conversationService.hide(id, false);
        const row = target ?? (await db.conversations.get(id).catch(() => undefined));
        if (row) {
          const restored: Conversation = {
            ...row,
            is_hidden: false,
            hidden_at: null,
          };
          writeCache((prev) =>
            [restored, ...prev.filter((c) => c.id !== id)].sort((a, b) =>
              (b.updated_at ?? "").localeCompare(a.updated_at ?? ""),
            ),
          );
        }
        notifyConversationsChanged();
        toast.success("Chat returned to regular history");
      } catch (err) {
        const message = getErrorMessage(err, "Failed to unhide conversation");
        setError(message);
        if (target) writeHiddenCache((prev) => [target!, ...prev.filter((c) => c.id !== id)]);
        toast.error(message);
      }
    },
    [writeCache, writeHiddenCache, setError],
  );

  const deleteConversation = useCallback(
    async (id: string) => {
      // OPTIMISTIC DELETE (2026-11-14 directive — instant UI, background
      // work): the row disappears immediately; the service call runs behind
      // it. On failure the row is restored with an apology toast.
      let snapshot: Conversation[] | undefined;
      let hiddenSnapshot: Conversation[] | undefined;
      writeCache((prev) => {
        snapshot = prev;
        return prev.filter((c) => c.id !== id);
      });
      writeHiddenCache((prev) => {
        hiddenSnapshot = prev;
        return prev.filter((c) => c.id !== id);
      });
      // Mirror the old store behavior: clear the active selection if it was
      // the conversation we just removed.
      if (useConversationStore.getState().currentConversationId === id) {
        useConversationStore.getState().setTemporaryMode(false);
        setCurrentConversationId(null);
        // (2026-12-21 bug-hunt) Also clear the dead ?id= — it used to
        // survive for the rest of the session: sharing it handed out a dead
        // link and a refresh momentarily re-hydrated the deleted id.
        setUrlParam("id", null);
      }
      try {
        await conversationService.delete(id);
        notifyConversationsChanged();
        toast.success("Conversation deleted");
      } catch (err) {
        const message = getErrorMessage(err, "Failed to delete conversation");
        setError(message);
        // (2026-12-21 hacker-audit) Re-add ONLY the deleted row instead of
        // swapping in the whole pre-delete snapshot — the snapshot could be
        // STALE by now (a rename/hide/create that landed during the delete
        // await would be silently reverted by the full-list restore).
        const deleted = snapshot?.find((c) => c.id === id);
        if (deleted) writeCache((prev) => (prev.some((c) => c.id === id) ? prev : [...prev, deleted]));
        const deletedHidden = hiddenSnapshot?.find((c) => c.id === id);
        if (deletedHidden) writeHiddenCache((prev) => (prev.some((c) => c.id === id) ? prev : [...prev, deletedHidden]));
        toast.error(message);
      }
    },
    [writeCache, writeHiddenCache, setCurrentConversationId, setError],
  );

  const renameConversation = useCallback(
    async (id: string, title: string) => {
      try {
        await conversationService.update(id, { title });
        writeCache((prev) => prev.map((c) => (c.id === id ? { ...c, title } : c)));
        writeHiddenCache((prev) => prev.map((c) => (c.id === id ? { ...c, title } : c)));
        toast.success("Conversation renamed");
      } catch (err) {
        const message = getErrorMessage(err, "Failed to rename conversation");
        setError(message);
        toast.error(message);
      }
    },
    [writeCache, writeHiddenCache, setError],
  );

  const moveConversationToProject = useCallback(
    async (id: string, projectId: string | null) => {
      const nextProjectId = projectId?.trim() || null;
      try {
        const res = await conversationService.moveToProject(id, nextProjectId);
        if (!res) {
          toast.error("This conversation cannot be moved to a project.");
          return null;
        }
        const { previousProjectId, conversation: updated } = res;
        writeCache((prev) =>
          prev.map((c) => (c.id === id ? { ...c, ...updated } : c)),
        );
        writeHiddenCache((prev) =>
          prev.map((c) => (c.id === id ? { ...c, ...updated } : c)),
        );
        if (previousProjectId && previousProjectId !== nextProjectId) {
          if (getLastProjectConversation(previousProjectId) === id) {
            setLastProjectConversation(previousProjectId, null);
          }
        }
        if (nextProjectId) {
          setLastProjectConversation(nextProjectId, id);
          try {
            await touchProjectActivity(nextProjectId);
          } catch {
            // opportunistic — ignore
          }
        }
        // Keep active project context in sync when moving the currently open chat.
        if (useConversationStore.getState().currentConversationId === id) {
          const projectStore = useProjectsStore.getState();
          if (nextProjectId) {
            if (projectStore.activeProjectId !== nextProjectId) {
              projectStore.openProject(nextProjectId);
            }
          } else if (projectStore.activeProjectId !== null) {
            projectStore.closeProject();
          }
        }
        notifyConversationsChanged();
        toast.success(nextProjectId ? "Chat moved to project" : "Chat moved to general history");
        return updated;
      } catch (err) {
        const message = getErrorMessage(err, "Failed to move conversation");
        setError(message);
        toast.error(message);
        return null;
      }
    },
    [writeCache, writeHiddenCache, setError],
  );


  const startNewChat = useCallback(async () => {
    startNewChatSession();
  }, []);

  const startTemporaryChat = useCallback(async () => {
    startTemporaryChatSession();
  }, []);

  const discardTemporaryConversation = useCallback(async (id?: string | null) => {
    const targetId = id ?? useConversationStore.getState().currentConversationId;
    if (targetId) {
      await conversationService.discardTemporary(targetId).catch(() => {});
    }
    startNewChatSession();
  }, []);

  // SAVE TEMPORARY → ALL CHATS (PRD 2026-12-22): flips the SAME Dexie row
  // into a normal saved conversation — the full history (messages, tool
  // calls, attachments, timestamps) was already persisted under this id,
  // so nothing is copied and no duplicate can exist. On success the temp
  // mode flag drops and the conversation lands in the regular list cache
  // (openable from All Chats, survives refresh). On failure the error
  // propagates and the temporary chat stays EXACTLY as it was.
  const saveTemporaryConversation = useCallback(
    async (id?: string | null): Promise<Conversation | null> => {
      const targetId = id ?? useConversationStore.getState().currentConversationId;
      if (!targetId) return null;
      const saved = await conversationService.saveTemporaryToAllChats(targetId);
      if (!saved) throw new Error("The temporary chat could not be found — nothing was saved.");
      // Leave temporary mode BEFORE touching caches so the UI reads as a
      // normal chat the moment the toast lands.
      useConversationStore.getState().setTemporaryMode(false);
      const list = queryClient.getQueryData<Conversation[]>(listKey) ?? [];
      if (!list.some((c) => c.id === saved.id)) {
        writeCache((prev) =>
          [saved, ...prev.filter((c) => c.id !== saved.id)].sort((a, b) =>
            (b.updated_at ?? "").localeCompare(a.updated_at ?? ""),
          ),
        );
      }
      notifyConversationsChanged();
      return saved;
    },
    [listKey, queryClient, writeCache],
  );

  return {
    conversations,
    hiddenConversations,
    hiddenListLoading,
    currentConversationId,
    // NOTE: `currentMessages` is deliberately NOT returned — no consumer
    // reads it from this hook, and subscribing to it here would re-render
    // every layout-level consumer on every message repaint. Consumers that
    // need messages subscribe via their own narrow selector.
    isLoading,
    error,
    fetchConversations,
    fetchMoreConversations,
    hasMore: hasMoreRef.current,
    createConversation,
    selectConversation: loadConversationMessages,
    // "Load earlier messages" backfill (windowed hydration — see above).
    loadEarlierMessages,
    archiveConversation,
    unarchiveConversation,
    hideConversation,
    unhideConversation,
    deleteConversation,
    renameConversation,
    moveConversationToProject,
    startNewChat,
    startTemporaryChat,
    discardTemporaryConversation,
    saveTemporaryConversation,
  };
}
