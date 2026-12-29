"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useAppLocale } from "@/hooks/use-app-locale";
import { toast } from "sonner";
import { useChat } from "@/hooks";
import { BorderBeam } from "@/components/ui/border-beam";
import { ChatEmptyState } from "./chat-empty-state";
import { ChatInput } from "./chat-input";
import { MessageList } from "./message-list";
import { PendingMessages } from "./pending-messages";
import { ComposerTodoPanel } from "./composer-todo-panel";
import { PollinationsConfirmDialog } from "./pollinations-confirm";
import { QuestionPrompt, ToolConfirmStack } from "@/components/ui";
import type { ChatMessage, AskUserQuestion, AskUserAnswer } from "@/types";
import { useConversationStore, useChatStore, useAuthStore } from "@/stores";
import { reconcilePersisted, setPersistedConversationId } from "@/stores/chat-store";
import { useConversations } from "@/hooks";
import { useSlashCommands } from "@/hooks";
import { conversationMessageToChatMessage } from "@/lib/conversation-to-chat";
import { genuiPerfLog } from "@/lib/genui/perf";
import { executionHub } from "@/lib/agent/execution-hub";
import { ArrowDown, Eye, EyeOff, Hourglass, Loader2, MessageSquareDashed, Save, ShieldCheck, X } from "lucide-react";
import { useMobileKeyboard } from "@/hooks/use-mobile-keyboard";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  getChatPrivacyMode,
  isPrivateKeyboardChat,
  shouldProtectTemporaryDiscard,
  type ChatPrivacyMode,
} from "@/lib/chat/privacy";
// PROJECTS (Task 1-b) — minimal, surgical additions: the project empty state
// swaps in for the generic one while a project workspace is open, and a
// conversation the RUNTIME creates mid-turn is claimed for the active
// project (see handleConversationCreated).
import { useActiveProject, useProjectsStore } from "@/lib/projects/store";
import { ContextMeter } from "./context-meter";
import { projectContextUsage, FIXED_TOKENS_BASELINE } from "@/lib/chat/context-usage";
import { claimConversationForProject } from "@/components/projects/project-conversations";
import { ProjectEmptyState } from "@/components/projects/project-empty-state";

// ---------------------------------------------------------------------------
// LAST-ACTIVE CONVERSATION — a tiny localStorage companion to the in-memory
// selection so a FRESH page load on /chat (no ?id=, e.g. after a Settings
// visit and a reload) re-opens the thread the user was last in instead of
// an empty welcome screen. A deliberate "New Chat" persists null and is
// honored across reloads.
// ---------------------------------------------------------------------------
const LAST_ACTIVE_CONV_KEY = "onyx:last-conversation-id";

function setLastActiveConversation(id: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (id === null) {
      window.localStorage.removeItem(LAST_ACTIVE_CONV_KEY);
    } else {
      window.localStorage.setItem(LAST_ACTIVE_CONV_KEY, id);
    }
  } catch {
    // Storage unavailable (private mode / quota) — non-fatal, session-only.
  }
}

function getLastActiveConversation(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(LAST_ACTIVE_CONV_KEY);
  } catch {
    return null;
  }
}

const SCROLL_NEAR_BOTTOM_THRESHOLD_PX = 150;
/** Pinned at the TRUE bottom (not "near" it) — the only position that
 *  re-arms auto-follow after the user's scrolling settles. */
const PINNED_BOTTOM_PX = 4;
/** How long after the last USER scroll event the pinned-bottom re-arm check
 *  runs — the gesture must settle first, or the check fires mid-momentum. */
const REARM_SETTLE_MS = 350;
/** Programmatic scroll writes and their scroll events land within this
 *  window — those events must never re-arm follow (the OLD bug: our own
 *  ~33fps follow writes re-armed follow, so ANY scroll-up within 150px of
 *  the bottom was instantly yanked back down — "stuck to the bottom while
 *  streaming"). */
const PROGRAMMATIC_SCROLL_QUIET_MS = 120;

/**
 * SINGLE SCROLL OWNER (PRD §8–§11 — scroll jank fix, rev 2: the
 * "sticking to the bottom while streaming" fix, 2026-11-01).
 *
 * Rev 1 fixed the up/down oscillation (intent-based disengage, rAF-coalesced
 * container-scoped writes) but kept ONE position-based re-arm: any scroll
 * event landing within 150px of the bottom re-engaged auto-follow. During
 * streaming that re-armed on (a) OUR OWN follow writes — they land at
 * dist≈0 — and (b) every scroll-up that hadn't yet crossed 150px, so the
 * next flush snapped the user straight back down. Net effect: the user
 * could not scroll away from the stream — the reported "unwantedly sticking
 * us to bottom while streaming".
 *
 * Rev 2 rules:
 *   - DISENGAGE (auto-follow off): explicit user intent only — wheel-up,
 *     touch-drag-up, ArrowUp/PageUp/Home. Content growth can never
 *     masquerade as intent.
 *   - RE-ENGAGE (auto-follow on), in priority order:
 *       1. Explicit down-intent: wheel-down while near the bottom, or
 *          ArrowDown/PageDown/End keys.
 *       2. The "Jump to latest" pill (rendered while disengaged).
 *       3. A fresh USER message landing in the thread — always follow your
 *          own turn.
 *       4. The user manually settling PINNED at the true bottom (≤4px),
 *          checked 350ms after their LAST scroll event so mid-gesture
 *          positions never count. "Near" bottom (150px) does NOT re-arm.
 *   - Programmatic writes (ours) are timestamped; scroll events within
 *     120ms of one are ignored entirely — they can neither re-arm follow
 *     nor reset the settle debounce.
 *   - Writes stay container-scoped `scrollTop`/`scrollTo`, rAF-coalesced
 *     to at most one write per animation frame.
 */
function useChatScrollController(
  scrollContainerRef: React.RefObject<HTMLDivElement | null>,
  messages: unknown[],
) {
  /** True once the user takes the viewport; false again on explicit re-engage. */
  const userTookScrollRef = useRef(false);
  /** Stable handle to the frame-scheduled follow (set once on mount). */
  const scheduleFollowRef = useRef<(() => void) | null>(null);
  /** Timestamp of the last PROGRAMMATIC scroll write (ours). */
  const lastProgrammaticWriteRef = useRef(0);
  /** Debounce timer for the settled pinned-bottom re-arm check. */
  const rearmTimerRef = useRef<number | null>(null);
  /** Mirror of userTookScrollRef for rendering the Jump pill. */
  const [followDisengaged, setFollowDisengaged] = useState(false);
  /** True when content arrived while disengaged (the pill's unread dot). */
  const [hasNewBelow, setHasNewBelow] = useState(false);

  const clearRearmTimer = useCallback(() => {
    if (rearmTimerRef.current !== null) {
      clearTimeout(rearmTimerRef.current);
      rearmTimerRef.current = null;
    }
  }, []);

  const disengage = useCallback(() => {
    clearRearmTimer();
    if (!userTookScrollRef.current) {
      userTookScrollRef.current = true;
      setFollowDisengaged(true);
    }
  }, [clearRearmTimer]);

  const engage = useCallback(() => {
    clearRearmTimer();
    if (userTookScrollRef.current) {
      userTookScrollRef.current = false;
      setFollowDisengaged(false);
    }
    setHasNewBelow(false);
  }, [clearRearmTimer]);

  // Attach intent listeners + define the ONE scroll primitive.
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const distFromBottom = () =>
      container.scrollHeight - container.scrollTop - container.clientHeight;

    /** Mark a scroll write as OURS so the scroll event it fires is ignored. */
    const writeScrollTop = (top: number) => {
      lastProgrammaticWriteRef.current = performance.now();
      container.scrollTop = top;
    };

    // ── CONTROLLED SCROLL INTERPOLATION (PRD §4 — smooth streaming
    // auto-scroll, rev 3): follow-bottom runs as a CONTINUOUS rAF loop
    // that eases scrollTop toward the live target (scrollHeight) — never
    // a per-token instant snap, never CSS scroll-behavior:smooth (repeated
    // smooth-scroll commands stutter). Rules inside the loop:
    //   · one write per animation frame (batched by definition);
    //   · huge distances (history mount / big GenUI card) snap directly —
    //     no long catch-up flight;
    //   · normal streaming distances approach with a damped ratio + a
    //     floor speed, so the viewport glides behind the growing content
    //     without lag, jerk or start-stop;
    //   · the loop self-terminates at the bottom (dist ≤ 0.5px) — the next
    //     content flush restarts it, so idle turns cost zero frames;
    //   · a user taking the viewport (disengage) or reduced-motion stops
    //     the glide immediately.
    const followAnimRef = { current: null as number | null };
    const stopFollowAnim = () => {
      if (followAnimRef.current !== null) {
        cancelAnimationFrame(followAnimRef.current);
        followAnimRef.current = null;
      }
    };
    const startFollowAnim = () => {
      if (followAnimRef.current !== null) return; // already gliding
      const reduced =
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      const step = () => {
        followAnimRef.current = null;
        if (userTookScrollRef.current) {
          // Disengaged and content still arriving → unread marker on the pill.
          setHasNewBelow(true);
          return;
        }
        const dist = distFromBottom();
        if (dist <= 0.5) return; // settled at the bottom — loop ends
        if (reduced || dist > container.clientHeight) {
          // Reduced motion or a mount-sized jump: land immediately.
          genuiPerfLog("Scroll", "follow-bottom-snap");
          writeScrollTop(container.scrollHeight);
          return;
        }
        // Damped approach: ~16% of the remaining distance per frame with a
        // 24px floor — fluid at any token rate, no repeated start-stop.
        const move = Math.max(dist * 0.16, Math.min(dist, 24));
        writeScrollTop(container.scrollTop + move);
        followAnimRef.current = requestAnimationFrame(step);
      };
      followAnimRef.current = requestAnimationFrame(step);
    };

    // The ONE follow path: frame-scheduled, container-scoped, interpolated.
    const scheduleFollowBottom = () => {
      if (userTookScrollRef.current) {
        setHasNewBelow(true);
        return;
      }
      startFollowAnim();
    };
    scheduleFollowRef.current = scheduleFollowBottom;

    // ── USER INTENT: only explicit user input toggles auto-follow ──
    // Keyboard toggles only when the keys aren't being typed into an editor
    // (ArrowUp/Down in the composer must never move the thread).
    const isEditableTarget = (t: EventTarget | null) =>
      t instanceof HTMLElement &&
      (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);

    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) {
        disengage();
      } else if (distFromBottom() <= SCROLL_NEAR_BOTTOM_THRESHOLD_PX) {
        engage(); // wheeling down near the bottom = heading to the latest
      }
    };
    let lastTouchY: number | null = null;
    const onTouchStart = (e: TouchEvent) => {
      lastTouchY = e.touches[0]?.clientY ?? null;
    };
    const onTouchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY;
      if (lastTouchY !== null && y !== undefined && y > lastTouchY + 3) {
        // Finger moving down = dragging content up = user scrolling up.
        disengage();
      }
      lastTouchY = y ?? lastTouchY;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return;
      if (e.key === "ArrowUp" || e.key === "PageUp" || e.key === "Home") {
        disengage();
      } else if (e.key === "ArrowDown" || e.key === "PageDown" || e.key === "End") {
        engage();
      }
    };

    // ── POSITION re-arm (rev 2): only PINNED at the true bottom, only after
    // the user's scrolling has SETTLED, and never for our own writes. A
    // scroll event inside the programmatic quiet window is ignored outright
    // (the old code re-armed on every follow write — the sticking bug).
    const onScroll = () => {
      if (performance.now() - lastProgrammaticWriteRef.current < PROGRAMMATIC_SCROLL_QUIET_MS) {
        return; // our own write — not user intent, not a settle
      }
      if (rearmTimerRef.current !== null) clearTimeout(rearmTimerRef.current);
      rearmTimerRef.current = window.setTimeout(() => {
        rearmTimerRef.current = null;
        if (userTookScrollRef.current && distFromBottom() <= PINNED_BOTTOM_PX) {
          engage();
        }
      }, REARM_SETTLE_MS);
    };

    container.addEventListener("scroll", onScroll, { passive: true });
    container.addEventListener("wheel", onWheel, { passive: true });
    container.addEventListener("touchstart", onTouchStart, { passive: true });
    container.addEventListener("touchmove", onTouchMove, { passive: true });
    window.addEventListener("keydown", onKeyDown);

    return () => {
      stopFollowAnim();
      clearRearmTimer();
      scheduleFollowRef.current = null;
      container.removeEventListener("scroll", onScroll);
      container.removeEventListener("wheel", onWheel);
      container.removeEventListener("touchstart", onTouchStart);
      container.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("keydown", onKeyDown);
    };
    // The container element is stable for ChatContainer's lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disengage, engage]);

  // Follow the bottom when messages update — through the frame scheduler,
  // so a burst of flushes still produces at most one scroll write per frame.
  // A fresh USER message re-engages first: always follow your own turn.
  const lastUserIdRef = useRef<string | null>(null);
  useEffect(() => {
    const last = messages[messages.length - 1] as { id?: string; role?: string } | undefined;
    if (last && last.role === "user" && typeof last.id === "string" && last.id !== lastUserIdRef.current) {
      lastUserIdRef.current = last.id;
      engage();
    }
    scheduleFollowRef.current?.();
  }, [messages, engage]);

  /** Explicit re-engage + smooth scroll to the very bottom (the pill). */
  const jumpToBottom = useCallback(() => {
    engage();
    const container = scrollContainerRef.current;
    if (!container) return;
    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    lastProgrammaticWriteRef.current = performance.now();
    container.scrollTo({
      top: container.scrollHeight,
      behavior: reduced ? "auto" : "smooth",
    });
  }, [engage, scrollContainerRef]);

  return {
    /** Render the "Jump to latest" pill while auto-follow is off. */
    showJump: followDisengaged && messages.length > 0,
    /** Unread marker — content arrived while the view was parked. */
    hasNewBelow,
    jumpToBottom,
  };
}

/**
 * ThinkingStatus was REMOVED (user directive 2026-11-23: "remove the dot
 * thinking … when ai haven't generated anything"): the between-send-and-
 * first-token window now renders nothing — the turn's own ActivityBar /
 * status line appears with the first generated part.
 */

export const ChatContainer = memo(function ChatContainer(
  { onOpenSettings }: { onOpenSettings?: () => void } = {},
) {
  // SELECTOR-BASED SUBSCRIPTIONS (render isolation — the previous
  // no-selector destructure re-rendered this whole 900-line container on
  // ANY chat/conversation store field change). currentMessages is
  // legitimately subscribed (the DB-paint effect) — it only changes
  // identity when a conversation load lands, not per streaming tick.
  const currentConversationId = useConversationStore(
    (s) => s.currentConversationId,
  );
  const currentMessages = useConversationStore((s) => s.currentMessages);
  const hydratedConversationId = useConversationStore(
    (s) => s.hydratedConversationId,
  );
  const isConversationLoading = useConversationStore((s) => s.isLoading);
  const isTemporaryMode = useConversationStore((s) => s.isTemporaryMode);
  const replaceAllMessages = useChatStore((s) => s.replaceAllMessages);
  const restorePersisted = useChatStore((s) => s.restorePersisted);
  const {
    hiddenConversations,
    fetchConversations,
    selectConversation,
    loadEarlierMessages,
    unhideConversation,
    discardTemporaryConversation,
    saveTemporaryConversation,
  } = useConversations();
  const [tempCloseGuardOpen, setTempCloseGuardOpen] = useState(false);
  // Windowed-hydration backfill flags (drive the "Load earlier messages"
  // button in the thread; subscribed here in ChatContainer and passed to
  // ChatUI as props so ChatUI itself stays store-narrow).
  const hasOlderMessages = useConversationStore((s) => s.hasOlderMessages);
  const isLoadingEarlier = useConversationStore((s) => s.isLoadingEarlier);
  const router = useRouter();
  const locale = useAppLocale();
  const prevConversationIdRef = useRef<string | null | undefined>(undefined);

  const isHiddenChat = useMemo(
    () =>
      Boolean(
        !isTemporaryMode &&
          currentConversationId &&
          hiddenConversations.some((c) => c.id === currentConversationId),
      ),
    [isTemporaryMode, currentConversationId, hiddenConversations],
  );
  const privacyMode: ChatPrivacyMode = getChatPrivacyMode({
    conversation: isHiddenChat ? { is_hidden: true, is_temporary: false } : null,
    isTemporaryMode,
  });
  const privateKeyboard = isPrivateKeyboardChat({
    isHidden: isHiddenChat,
    isTemporary: isTemporaryMode,
  });

  // Orphaned Temporary Chat cleanup on mount: any stale temporary conversation
  // with NO active execution in ExecutionHub / detached runner is purged so
  // temporary chats never linger or restore as permanent saved chats.
  const authUserId = useAuthStore((s) => s.user?.id);
  useEffect(() => {
    if (!authUserId) return;
    let cancelled = false;
    void (async () => {
      try {
        const { conversationService } = await import("@/lib/services");
        if (cancelled) return;
        const activeIds = new Set<string>();
        for (const exec of executionHub.listRunning()) {
          if (exec.conversationId) activeIds.add(exec.conversationId);
        }
        const currId = useConversationStore.getState().currentConversationId;
        if (currId && useConversationStore.getState().isTemporaryMode) {
          activeIds.add(currId);
        }
        await conversationService.cleanupOrphanedTemporary(authUserId, activeIds);
      } catch {
        // Best-effort cleanup.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [authUserId]);

  const handleConversationCreated = useCallback(
    (conversationId?: string) => {
      // NEW-CHAT TRANSITION GUARD: remember the id the RUNTIME just created
      // (conversation_created). The clear-effect below only treats a null → ID
      // transition as "a new chat being saved" when the ID matches THIS
      // marker — navigating back to an EXISTING chat from the "new chat"
      // (null) state must NOT be misclassified, or the load-effect skips the
      // DB paint and the chat renders empty until the user switches away and
      // back (the "tap new chat → open same chat → blank" bug).
      const tempActive = useConversationStore.getState().isTemporaryMode;
      if (conversationId) {
        runtimeCreatedConvIdRef.current = conversationId;
        // PROJECTS: a turn started from inside a project workspace claims the
        // conversation for the active project — NEVER for Temporary Chats.
        const activeProjectId = useProjectsStore.getState().activeProjectId;
        if (activeProjectId && !tempActive) {
          void claimConversationForProject(conversationId, activeProjectId);
        }
      }
      if (!tempActive) {
        fetchConversations();
      }
    },
    [fetchConversations],
  );
  // The conversation id the runtime JUST created this turn (null once
  // consumed). See handleConversationCreated above.
  const runtimeCreatedConvIdRef = useRef<string | null>(null);

  const {
    messages,
    isConnected,
    isProcessing,
    sendMessage,
    regenerate,
    editUserMessage,
    deleteFromMessage,
    stopGeneration,
    clearMessages,
    queuedMessages,
    cancelQueued,
    clearQueued,
    setModel,
    setProviderId,
    setTemperature,
    setThinkingEffort,
    pendingQuestions,
    sendAskUserResponses,
    sendTodoAction,
    rateLimitStatus,
  } = useChat({
    conversationId: currentConversationId,
    onConversationCreated: handleConversationCreated,
  });

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  // SINGLE SCROLL OWNER (PRD §8–§11, rev 2): the one controller for the chat
  // scroll container — user-intent based auto-follow, container-scoped writes,
  // rAF-coalesced to at most one scroll per animation frame, re-armed ONLY by
  // explicit down-intent / the Jump pill / a fresh user message / settling
  // PINNED at the true bottom (never by our own writes — the sticking bug).
  const { showJump, hasNewBelow, jumpToBottom } = useChatScrollController(
    scrollContainerRef,
    messages,
  );

  // Tracks which conversation's messages are CURRENTLY loaded into the chat
  // store. The load-effect (below) uses this to decide whether to (re)load.
  const loadedConvIdRef = useRef<string | null | undefined>(undefined);

  // Tracks whether the LAST conversation ID change was a null → ID transition
  // (i.e. a new chat being saved). Set by the clear-effect, read by the
  // load-effect. This is needed because the clear-effect updates
  // prevConversationIdRef BEFORE the load-effect runs, so the load-effect
  // can't check "was the previous ID null?" by reading prevConversationIdRef.
  const wasNewChatTransitionRef = useRef(false);

  // The exact messages ARRAY last painted into the chat store by the
  // load-effect. A NEW array reference for the same conversation (a fresh
  // DB fetch landing after the mount-refresh below, or server-appended
  // messages) repaints; an unchanged reference is a no-op.
  const paintedMessagesRef = useRef<unknown[] | null>(null);

  // Clear messages when conversation changes, but NOT when going from null to a new ID
  // (that happens when a new chat is saved - we want to keep the messages)
  useEffect(() => {
    const prevId = prevConversationIdRef.current;
    const currId = currentConversationId;
    // Skip initial mount
    if (prevId === undefined) {
      prevConversationIdRef.current = currId;
      // Reconcile persisted messages with the active conversation ID.
      // CRITICAL: call this even when currId is null — otherwise stale
      // messages from the PREVIOUS chat (still in sessionStorage) leak
      // into the new chat / no-chat state after a page refresh.
      reconcilePersisted(currId);
      // POST-HYDRATION RESTORE: the chat store starts empty so the first
      // client render matches the server HTML (sessionStorage is
      // client-only). Now that hydration has completed, restore the
      // persisted messages — reconcilePersisted above already wiped them
      // when they belong to a different conversation, and the orphan guard
      // inside drops key-less/foreign snapshots.
      restorePersisted(currId);
      // Remember the selection as the last-active conversation so a fresh
      // page load on /chat (no ?id=) can restore it (see the restore effect
      // below). On the INITIAL mount only a REAL selection is recorded —
      // writing null here would wipe the marker before the restore effect
      // below reads it (a fresh load starts unselected). A deliberate
      // "New Chat" writes null via the id-change path below.
      if (currId && !useConversationStore.getState().isTemporaryMode) {
        setLastActiveConversation(currId);
      }
      return;
    }

    // No-op when the id didn't actually change (e.g. a sibling store update
    // caused a re-render but currentConversationId is the same).
    if (prevId === currId) {
      wasNewChatTransitionRef.current = false;
      return;
    }

    // Track whether this is a null → ID transition (new chat being saved).
    // The load-effect reads this to decide whether to skip loading.
    // CRITICAL: ONLY a runtime-created id counts as "a new chat being saved"
    // (see handleConversationCreated). A user navigating BACK to an existing
    // chat from the new-chat (null) state is a normal selection — the DB
    // load-effect must run and paint its messages.
    const isRuntimeCreatedTransition =
      prevId === null &&
      currId !== null &&
      runtimeCreatedConvIdRef.current === currId;
    wasNewChatTransitionRef.current = isRuntimeCreatedTransition;
    if (isRuntimeCreatedTransition) {
      // Consume the marker — the transition is being handled.
      runtimeCreatedConvIdRef.current = null;
    }

    // Clear messages when:
    // 1. Going from a conversation to null (new chat)
    // 2. Switching between two different conversations
    // Do NOT clear when going from null to a conversation (new chat being saved)
    const shouldClear =
      currId === null || // Going to new chat
      (prevId !== null && prevId !== currId); // Switching between conversations

    if (shouldClear) {
      // NAVIGATION NEVER ABORTS (spec §7/§29/§30): switching conversations
      // DETACHES the UI from any running execution — it does NOT stop it.
      // The ExecutionHub (module-level) keeps streaming the old conversation's
      // agent, keeps checkpointing it to Dexie, and the sidebar's "Running"
      // list keeps showing it. When the user comes back, the load-effect
      // below sees the live execution and re-subscribes to its store.
      clearMessages();
      // Drop any pending queue when switching threads — those messages were
      // typed in the previous conversation's context, sending them into a
      // different conversation would surprise the user.
      clearQueued();
      // NOTE: the model + provider selection is deliberately NOT reset here.
      // The selection is session-level state owned by the chat store (single
      // source of truth) and survives conversation switches.
    }

    // Reset the loaded-conversation tracker so the load-effect re-loads
    // messages for the new conversation. Without this, switching A → B → A
    // would skip loading A's messages because `loadedConvIdRef` still held
    // "A" from the first visit — the load-effect would think A was already
    // loaded and short-circuit, leaving the chat store empty.
    loadedConvIdRef.current = null;
    paintedMessagesRef.current = null;

    // Track the last-active conversation for fresh-load restore — NEVER
    // persist a Temporary Chat id as the last active saved conversation.
    if (!useConversationStore.getState().isTemporaryMode) {
      setLastActiveConversation(currId);
      setPersistedConversationId(currId);
    }

    prevConversationIdRef.current = currId;
  }, [currentConversationId, clearMessages, clearQueued, restorePersisted]);

  // Load DB messages into the chat store when a conversation's messages arrive.
  //
  // HYDRATION GUARD (PRD §17–22): `currentMessages` are only painted when
  // `hydratedConversationId === currentConversationId` — i.e. the message
  // array was FETCHED FOR the conversation that is actually selected. A
  // stale fetch for conversation A arriving after the user switched to B
  // can never paint (setMessagesFor already drops it, this is defense in
  // depth). Messages not yet hydrated → show the persisted/live store
  // messages (or the loading skeleton) — NOT an empty home screen.
  //
  // NEW CHAT TRANSITION: when a new chat is created (null → new ID), the
  // user's message is ALREADY in the chat store (added by use-chat.ts
  // before the runtime creates the conversation) and the runtime is
  // streaming into it. We must NOT clear it — mark as loaded and wait.
  useEffect(() => {
    // No conversation selected — nothing to load. Reset the loaded-id tracker
    // so a subsequent selection of a previously-loaded conversation reloads.
    if (!currentConversationId) {
      loadedConvIdRef.current = null;
      return;
    }

    // New chat transition (null → ID): the live chat store is authoritative.
    // Consume the flag set by the clear-effect and skip the DB paint.
    if (wasNewChatTransitionRef.current) {
      wasNewChatTransitionRef.current = false;
      loadedConvIdRef.current = currentConversationId;
      return;
    }

    // LIVE EXECUTION GATE: when the ExecutionHub has a running execution for
    // this conversation, its store IS the live view (seeded with this
    // conversation's history + streaming now) — painting the DB copy would
    // REPLACE live content with a stale snapshot. Mark as loaded and let the
    // execution store drive the UI (useChat's merged message source).
    if (executionHub.getFor(currentConversationId)?.status === "running") {
      loadedConvIdRef.current = currentConversationId;
      return;
    }

    // Messages must belong to the conversation that is currently selected.
    // Until they do, keep whatever the chat store already shows (restored
    // sessionStorage messages or a previous paint) — never blank out.
    if (hydratedConversationId !== currentConversationId) return;

    // Already painted THIS EXACT array for this conversation — a re-run with
    // unchanged deps (or an unrelated store update) must not clear + re-add
    // the same messages. A NEW array reference for the same id (a fresh DB
    // fetch from the mount-refresh below, or server-appended messages)
    // repaints with the newer copy. CHAT BRANCHES: a leaf change alone (a
    // ‹ i/n › switch — same array, different branch) must ALSO repaint.
    if (
      loadedConvIdRef.current === currentConversationId &&
      paintedMessagesRef.current === currentMessages
    ) {
      return;
    }

    // REMOUNT PROTECTION (the "chat gone empty after visiting Settings"
    // bug): on a FRESH mount of this component (route round-trip, e.g.
    // chat → settings → chat) the conversation store's `currentMessages`
    // can be STALE or outright EMPTY for the selected conversation —
    // runtime-created conversations hydrate via `attachConversation`, which
    // marks them hydrated with `currentMessages: []` because the live chat
    // store was authoritative. Painting that array here would clearMessages()
    // — wiping the SURVIVING live thread (zustand stores survive route
    // changes) and leaving the chat empty until the user switched chats.
    // When the chat store already holds this conversation's messages, they
    // are at least as fresh as any snapshot: keep them and let the
    // mount-refresh effect land the authoritative DB copy.
    if (loadedConvIdRef.current === undefined) {
      const surviving = useChatStore.getState().messages;
      const survivorsBelongToSelection =
        surviving.length > 0 &&
        surviving.every(
          (m) => m.conversationId == null || m.conversationId === currentConversationId,
        );
      if (survivorsBelongToSelection) {
        loadedConvIdRef.current = currentConversationId;
        paintedMessagesRef.current = currentMessages; // consume the stale array
        return;
      }
    }

    // Mark as painted BEFORE mutating so a synchronous re-render doesn't
    // double-apply.
    loadedConvIdRef.current = currentConversationId;
    paintedMessagesRef.current = currentMessages;

    // The DB IS the active conversation (message-simplification PRD): the
    // flat row list paints verbatim — one row per position, nothing
    // retired hiding behind a branch pointer.
    const resolvedRows = currentMessages;

    // BATCHED PAINT (perf PRD §6): the old path issued clearMessages() + N
    // sequential addChatMessage() store writes — each one a full
    // subscription/render pass over the whole thread (O(N²) render work;
    // a 200-message switch painted ~20k component renders and visibly
    // froze low-end devices). One replaceAllMessages write lands the
    // entire array in a single pass.
    const painted: import("@/types").ChatMessage[] = [];
    resolvedRows.forEach((msg) => {
      // Use the shared helper that preserves thinking, reasoning, parts,
      // and tool calls — the manual rebuild below discarded thinking and
      // reasoning, causing them to vanish after page reload.
      const chatMsg = conversationMessageToChatMessage({
        id: msg.id,
        conversation_id: msg.conversation_id,
        role: msg.role,
        content: msg.content,
        created_at: msg.created_at,
        tool_calls: msg.tool_calls,
        user_rating: msg.user_rating,
        rating_count: msg.rating_count,
        files: msg.files,
        thinking: (msg as { thinking?: string | null }).thinking,
        reasoning: (msg as { reasoning?: string | null }).reasoning,
        parts: (msg as { parts?: unknown[] | null }).parts as
          | import("@/types").MessagePart[]
          | null
          | undefined,
        generation: (msg as { generation?: ChatMessage["generation"] }).generation,
        is_streaming: (msg as { is_streaming?: boolean }).is_streaming,
        exec_summary: (msg as { exec_summary?: ChatMessage["execSummary"] }).exec_summary,
      });
      painted.push(chatMsg);
    });
    replaceAllMessages(painted);
  }, [currentMessages, hydratedConversationId, replaceAllMessages, currentConversationId]);

  // ── MOUNT REFRESH ─────────────────────────────────────────────────────
  // Once per mount: when the selected conversation is ALREADY marked
  // hydrated in the conversation store (a remount after a route round-trip,
  // e.g. chat → settings → chat), no loader will ever re-fetch it — yet its
  // `currentMessages` may be stale or empty (runtime-created conversations
  // attach with []). Fetch the authoritative DB copy in the background and
  // land it via setMessagesFor; the NEW array reference makes the load-effect
  // above repaint (paintedMessagesRef mismatch) with the full, fresh thread.
  // The surviving chat-store messages stay on screen until the fetch lands —
  // no destructive clear, no empty flash.
  useEffect(() => {
    const id = useConversationStore.getState().currentConversationId;
    if (!id) return;
    // Only refresh conversations the store considers already-hydrated: one
    // that isn't hydrated yet is being fetched right now by the URL
    // auto-hydration / sidebar selection (double fetch would be redundant).
    if (useConversationStore.getState().hydratedConversationId !== id) return;
    // A live turn is authoritative — never repaint over it.
    if (useChatStore.getState().isStreaming) return;
    if (executionHub.getFor(id)?.status === "running") return;
    let cancelled = false;
    void (async () => {
      try {
        const { conversationService } = await import("@/lib/services");
        const { CONVERSATION_WINDOW_SIZE } = await import("@/hooks/use-conversations");
        const userId = useAuthStore.getState().user?.id;
        // Windowed refresh (large-conversation perf): same tail window the
        // sidebar select hydrates — never the full array. This mount
        // refresh fires on every ChatContainer mount, so the old full
        // fetch re-materialized the whole conversation per round-trip.
        const msgs = await conversationService.getMessagesTail(
          id,
          CONVERSATION_WINDOW_SIZE,
          userId,
        );
        if (cancelled) return;
        const st = useConversationStore.getState();
        // setMessagesFor drops the result unless this conversation is still
        // the selected one (stale-fetch guard inside).
        if (st.currentConversationId === id) {
          st.setMessagesFor(id, msgs);
        }
      } catch {
        // Non-fatal — the surviving chat-store messages stay on screen.
      }
    })();
    return () => {
      cancelled = true;
    };
    // Mount-only by design: one refresh per ChatContainer mount.
  }, []);

  // ── LAST-ACTIVE RESTORE ───────────────────────────────────────────────
  // Landing on /chat with NO conversation selected (a fresh page load with
  // no ?id= — e.g. after visiting Settings and coming back) re-selects the
  // LAST ACTIVE conversation instead of showing an empty welcome screen over
  // an existing thread. Guards: nothing selected yet this session, no ?id in
  // the URL (auto-hydration owns that path), chat store empty (a deliberate
  // new-chat/draft state is respected), and a non-null last-active id (a
  // deliberate "New Chat" persists null and is honored).
  useEffect(() => {
    const st = useConversationStore.getState();
    if (st.currentConversationId !== null) return;
    if (st.isTemporaryMode) return;
    if (new URLSearchParams(window.location.search).get("id")) return;
    if (useChatStore.getState().messages.length > 0) return;
    const lastId = getLastActiveConversation();
    if (!lastId) return;
    // Guarded loader: atomically selects + fetches; drops the selection when
    // the conversation no longer exists (verifyInList).
    void selectConversation(lastId, { verifyInList: true });
  }, [selectConversation]);
  // Auto-scroll is owned ENTIRELY by useChatScrollController above (see its
  // doc comment). The old per-flush `messagesEndRef.scrollIntoView()` was
  // removed: it scrolled every scrollable ancestor (not just the chat
  // container), ran ~33×/sec synchronously, and its position-only "user
  // scrolled" detection misfired whenever a large GenUI card landed in one
  // flush — the up/down scroll fight.

  const { commands: slashCommands } = useSlashCommands();

  // REGENERATE: delegated to use-chat's `regenerate` — it drops the old
  // assistant response + its user prompt from the store AND Dexie, then
  // re-runs the turn with the currently selected model/provider (the old
  // version re-sent the prompt via sendMessage, duplicating the pair).
  const handleRegenerate = useCallback(
    (assistantMessageId: string) => {
      regenerate(assistantMessageId);
    },
    [regenerate],
  );

  // EDIT USER MESSAGE: drops the edited prompt + everything after it, then
  // re-runs the turn with the edited text (same attachments). Guarded
  // against live executions inside the hook itself.
  const handleEditUserMessage = useCallback(
    (userMessageId: string, newContent: string) => {
      editUserMessage(userMessageId, newContent);
    },
    [editUserMessage],
  );

  // DELETE FROM HERE: remove a message and everything after it — the
  // live view AND Dexie — and stop a live execution first so a late
  // completion can never recreate the deleted chain. Delegates to
  // use-chat's deleteFromMessage.
  const handleDeleteFromMessage = useCallback(
    (messageId: string) => {
      deleteFromMessage(messageId);
    },
    [deleteFromMessage],
  );

  // Slash command handlers — passed down to ChatInput so the / palette can
  // run them locally without going through the agent.
  //
  // PERF: memoized + reading `messages` through a ref. This object was
  // rebuilt on every ChatContainer render (i.e. every store flush while
  // streaming) — an unstable `slashContext` prop defeats ChatInput's
  // React.memo, forcing a full composer re-render per token.
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const slashContext = useMemo(() => ({
    // `/clear` deletes messages from BOTH memory and Dexie so they don't
    // reappear on navigation. This is different from the internal
    // `clearMessages` which only clears memory (used when switching chats).
    clearChat: async () => {
      const convId = currentConversationId;
      // (2026-12-21 hacker-audit) STOP any live turn FIRST — while the
      // execution store drives the view, the old code deleted only the DB
      // rows and the global store: the on-screen messages stayed (the
      // execution store was never touched), and when the run finished its
      // checkpointer/landing saw "row gone → hands off" and SILENTLY
      // dropped the final answer.
      if (convId) {
        if (executionHub.getFor(convId)?.status === "running") {
          stopGeneration();
        }
      }
      if (convId) {
        try {
          const { conversationService } = await import("@/lib/services");
          await conversationService.deleteMessagesByConversation(convId);
        } catch {
          // Non-fatal — messages will still be cleared from memory.
        }
      }
      clearMessages();
    },
    regenerateLast: () => {
      const msgs = messagesRef.current;
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (m && m.role === "assistant") {
          handleRegenerate(m.id);
          return;
        }
      }
    },
    openSettings: () => {
      if (onOpenSettings) {
        onOpenSettings();
      } else {
        // FALLBACK FIX (Task 53, "/settings slash command not working"):
        // the old fallback clicked a composer settings-trigger button
        // that no longer exists anywhere (the composer redesign removed
        // it) — so on /chat (where ChatContainer mounts WITHOUT the
        // onOpenSettings prop that AppShell passes) /settings was a
        // silent no-op. Navigate to the route-based settings instead:
        // works on every mount site, survives refresh, deep-links, and is
        // where the browser/license surfaces live. ConversationSidebar's
        // gear uses the same destination.
        router.push(`/${locale}/settings/config`);
      }
    },
    // `/image <prompt>` — DIRECT image generation (user request 2026-10-21:
    // "add /image that directly triggers image gen, not call the text api").
    // The prompt rides back through sendMessage as a marked /image line so
    // use-chat's intercept owns the handling (one code path for palette
    // runs, pasted shorthand, and queued messages).
    generateImage: (prompt: string) => {
      void sendMessage(`/image ${prompt}`);
    },
    // `/askbeforeexec <task>` — the command enables the review mode AND the
    // task text goes out as the user's message so the agent starts working
    // with every tool call gated (user report 2026-12-23).
    sendMessage: (message: string) => {
      void sendMessage(message);
    },
    // (The /unhide command was REMOVED by the 2026-12-23 PRD §3 —
    // unhiding lives in the /hiddens page's Unhide button and the in-chat
    // privacy strip, not in a typed command. /askbeforeexec's mode wiring
    // lives in the command itself + the ask-before-exec middleware.)
  }), [currentConversationId, clearMessages, handleRegenerate, onOpenSettings, sendMessage, router, stopGeneration]);

  const hasRunningTemporaryExecution = Boolean(
    isTemporaryMode &&
      (isProcessing ||
        (currentConversationId && executionHub.getFor(currentConversationId)?.status === "running")),
  );

  const handleRequestCloseTemporary = useCallback(() => {
    if (shouldProtectTemporaryDiscard(hasRunningTemporaryExecution)) {
      setTempCloseGuardOpen(true);
      return;
    }
    void discardTemporaryConversation(currentConversationId);
  }, [hasRunningTemporaryExecution, discardTemporaryConversation, currentConversationId]);

  const handleForceStopAndDiscardTemporary = useCallback(() => {
    setTempCloseGuardOpen(false);
    stopGeneration();
    void discardTemporaryConversation(currentConversationId);
  }, [stopGeneration, discardTemporaryConversation, currentConversationId]);

  // SAVE TEMP → ALL CHATS (PRD 2026-12-22): convert the CURRENT temporary
  // chat into a normal saved conversation. Everything (messages, tool
  // calls + results, attachments, timestamps) is already persisted under
  // the same id — the service flips the flag, derives a real title, and
  // this handler drops temp mode + lands a success toast. On failure the
  // temporary chat is untouched and an honest error is shown.
  const [savingTemporary, setSavingTemporary] = useState(false);
  const handleSaveTemporaryToAllChats = useCallback(async () => {
    const convId = currentConversationId;
    if (!convId || savingTemporary) return;
    setSavingTemporary(true);
    try {
      const saved = await saveTemporaryConversation(convId);
      toast.success("Saved to All Chats", {
        description: saved?.title ? `“${saved.title}” is now in your chat history.` : "This chat is now in your chat history.",
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not save the chat", {
        description: "The temporary chat is unchanged.",
      });
    } finally {
      setSavingTemporary(false);
    }
  }, [currentConversationId, savingTemporary, saveTemporaryConversation]);

  const handleUnhideCurrent = useCallback(() => {
    if (!currentConversationId) return;
    void (async () => {
      try {
        await unhideConversation(currentConversationId);
        // (2026-12-21 hacker-audit) The privacy strip's Unhide button left
        // the user parked on the /hiddens/<chatId> URL for a now-VISIBLE
        // chat — the strip kept presenting it as hidden until manual
        // navigation, so this returns to /chat. (The /unhide slash command
        // was removed 2026-12-23 — this button is the unhide surface.)
        router.push(`/${locale}/chat`);
      } catch {
        // The conversations hook surfaces its own error toast.
      }
    })();
  }, [currentConversationId, unhideConversation, router, locale]);

  return (
    <>
      <ChatUI
        messages={messages}
        isConnected={isConnected}
        isProcessing={isProcessing}
        isLoadingConversation={
          currentConversationId !== null && isConversationLoading && messages.length === 0
        }
        sendMessage={sendMessage}
        onModelChange={setModel}
        onProviderChange={setProviderId}
        onTemperatureChange={setTemperature}
        onThinkingEffortChange={setThinkingEffort}
        slashContext={slashContext}
        slashCommands={slashCommands}
        queuedMessages={queuedMessages}
        onCancelQueued={cancelQueued}
        messagesEndRef={messagesEndRef}
        scrollContainerRef={scrollContainerRef}
        showJumpToLatest={showJump}
        hasNewBelow={hasNewBelow}
        onJumpToLatest={jumpToBottom}
        pendingQuestions={pendingQuestions}
        onAnswerQuestions={sendAskUserResponses}
        onTodoAction={sendTodoAction}
        onStop={stopGeneration}
        onRegenerate={handleRegenerate}
        onEditUserMessage={handleEditUserMessage}
        onDeleteFromMessage={handleDeleteFromMessage}
        rateLimitStatus={rateLimitStatus}
        conversationId={currentConversationId}
        onLoadEarlier={loadEarlierMessages}
        hasOlderMessages={hasOlderMessages}
        isLoadingEarlier={isLoadingEarlier}
        privacyMode={privacyMode}
        privateKeyboard={privateKeyboard}
        onCloseTemporaryChat={handleRequestCloseTemporary}
        onSaveTemporaryChat={isTemporaryMode ? handleSaveTemporaryToAllChats : undefined}
        savingTemporary={savingTemporary}
        onUnhideChat={isHiddenChat ? handleUnhideCurrent : undefined}
      />
      <AlertDialog open={tempCloseGuardOpen} onOpenChange={setTempCloseGuardOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Execution is still running</AlertDialogTitle>
            <AlertDialogDescription>
              This temporary chat still has an active AI execution in progress. Closing it now
              without stopping would leave the task running, or you can explicitly stop and discard
              this temporary conversation.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep running</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={handleForceStopAndDiscardTemporary}
            >
              Stop &amp; discard
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
});

interface ChatUIProps {
  messages: import("@/types").ChatMessage[];
  isConnected: boolean;
  isProcessing: boolean;
  /** True while a saved conversation is being loaded — show a skeleton, not empty state. */
  isLoadingConversation?: boolean;
  /** Active conversation id (null = new chat). Used to remount ChatInput on conversation switch. */
  conversationId?: string | null;
  sendMessage: (
    content: string,
    fileIds?: string[],
    files?: import("@/types").ChatMessageFile[],
  ) => void;
  onModelChange?: (model: string | null) => void;
  onProviderChange?: (providerId: string | null) => void;
  onTemperatureChange?: (temperature: number | null) => void;
  onThinkingEffortChange?: (effort: "low" | "medium" | "high" | null) => void;
  slashContext?: import("./slash-commands").SlashCommandContext;
  slashCommands?: import("./slash-commands").SlashCommand[];
  queuedMessages?: import("@/hooks/use-chat").QueuedMessage[];
  onCancelQueued?: (id: string) => void;
  messagesEndRef: React.RefObject<HTMLDivElement | null>;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  /** Scroll owner (rev 2): render the Jump pill while auto-follow is off. */
  showJumpToLatest?: boolean;
  /** True when content arrived while the view was parked (unread dot). */
  hasNewBelow?: boolean;
  /** Explicit re-engage — the pill's click handler. */
  onJumpToLatest?: () => void;
  pendingQuestions?: AskUserQuestion[] | null;
  onAnswerQuestions?: (answers: AskUserAnswer[]) => void;
  onTodoAction?: (action: "dismiss" | "reset" | "snapshot") => void;
  onStop?: () => void;
  /** Message-action row (assistant-ui "Message actions"): re-run the turn
   *  that produced an assistant message. */
  onRegenerate?: (assistantMessageId: string) => void;
  /** User-message actions: edit a sent prompt + re-run the turn from it. */
  onEditUserMessage?: (userMessageId: string, newContent: string) => void;
  /** Delete a message and everything after it (persists immediately). */
  onDeleteFromMessage?: (messageId: string) => void;
  /** Rate-limit backoff note (PRD §7) — shown instead of a dead-looking turn. */
  rateLimitStatus?: string | null;
  /** WINDOWED HYDRATION: "Load earlier messages" backfill handler + its
   *  visibility/loading flags (passed through to MessageList). */
  onLoadEarlier?: () => void;
  hasOlderMessages?: boolean;
  isLoadingEarlier?: boolean;
  privacyMode?: ChatPrivacyMode;
  privateKeyboard?: boolean;
  onCloseTemporaryChat?: () => void;
  onSaveTemporaryChat?: () => void;
  savingTemporary?: boolean;
  onUnhideChat?: () => void;
}

export function AutoFadingPrivacyNotice({
  privacyMode,
  onCloseTemporaryChat,
  onSaveTemporaryChat,
  savingTemporary = false,
  onUnhideChat,
  fadeDelayMs = 3200,
}: {
  privacyMode: Exclude<ChatPrivacyMode, "normal">;
  onCloseTemporaryChat?: () => void;
  onSaveTemporaryChat?: () => void;
  savingTemporary?: boolean;
  onUnhideChat?: () => void;
  fadeDelayMs?: number;
}) {
  const [faded, setFaded] = useState(false);
  const timerRef = useRef<number | null>(null);

  const clearFade = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const armFade = useCallback(
    (delay: number) => {
      clearFade();
      timerRef.current = window.setTimeout(() => setFaded(true), delay);
    },
    [clearFade],
  );

  useEffect(() => {
    armFade(fadeDelayMs);
    return clearFade;
  }, [privacyMode, fadeDelayMs, armFade, clearFade]);

  const isTemp = privacyMode === "temporary";

  // RECALL (user report: once faded there was NO way back — the Unhide/
  // Exit buttons were unreachable and the user had to hunt for the header
  // menu). Hovering or focusing the notice region re-reveals it; while it
  // is visible, hovering PAUSES the auto-fade so it never collapses under
  // the cursor mid-click.
  const reveal = useCallback(() => {
    clearFade();
    setFaded(false);
  }, [clearFade]);

  return (
    <div
      data-testid="privacy-auto-notice"
      data-faded={faded ? "true" : "false"}
      onMouseEnter={reveal}
      onMouseLeave={() => armFade(faded ? 800 : 1600)}
      onFocus={reveal}
      onBlur={() => armFade(1600)}
    >
      <div
        role="status"
        aria-live="polite"
        aria-hidden={faded}
        className={cn(
          "flex items-center justify-between gap-3 border-b border-border/35 px-3 text-xs text-muted-foreground transition-all duration-500 ease-out",
          faded
            ? "max-h-0 overflow-hidden border-b-0 py-0 opacity-0"
            : "max-h-12 py-1.5 opacity-100",
        )}
      >
      <div className="flex min-w-0 items-center gap-2">
        {isTemp ? (
          <MessageSquareDashed className="text-primary/80 h-3.5 w-3.5 shrink-0" aria-hidden />
        ) : (
          <EyeOff className="text-primary/80 h-3.5 w-3.5 shrink-0" aria-hidden />
        )}
        <p className="truncate">
          <span className="font-medium text-foreground/90">
            {isTemp ? "Temporary Chat" : "Hidden Chat"}
          </span>
          <span className="text-muted-foreground/85">
            {isTemp
              ? " · Not saved to history · Private keyboard on"
              : " · Kept out of regular history · Private keyboard on"}
          </span>
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {/* SAVE TO ALL CHATS (PRD 2026-12-22): converts THIS temporary chat
            into a normal saved conversation in place — full history intact,
            no duplicates, temp state removed on success. */}
        {isTemp && onSaveTemporaryChat && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onSaveTemporaryChat}
            disabled={savingTemporary}
            className="h-6 px-2 text-[11px] font-medium"
            title="Save this chat to All Chats"
          >
            {savingTemporary ? (
              <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden />
            ) : (
              <Save className="mr-1 h-3 w-3" aria-hidden />
            )}
            {savingTemporary ? "Saving…" : "Save"}
          </Button>
        )}
        {isTemp && onCloseTemporaryChat && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onCloseTemporaryChat}
            className="h-6 px-2 text-[11px] font-medium"
          >
            Exit
          </Button>
        )}
        {!isTemp && onUnhideChat && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onUnhideChat}
            className="h-6 px-2 text-[11px] font-medium"
          >
            <Eye className="mr-1 h-3 w-3" aria-hidden />
            Unhide
          </Button>
        )}
        <button
          type="button"
          onClick={() => setFaded(true)}
          aria-label="Dismiss privacy notice"
          className="hover:bg-foreground/8 inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground"
        >
          <X className="h-3 w-3" aria-hidden />
        </button>
      </div>
      </div>
      {/* Faded recall affordance — a slim, ghosted strip that keeps the
          region hoverable/tappable so the notice can be brought back. */}
      {faded && (
        <div className="flex h-4 items-center justify-center" aria-hidden>
          <span className="text-muted-foreground/0 hover:text-muted-foreground/60 inline-flex items-center gap-1 text-[10px] transition-colors">
            <EyeOff className="h-2.5 w-2.5" aria-hidden />
            {isTemp ? "Temporary chat — hover to show" : "Hidden chat — hover to show"}
          </span>
        </div>
      )}
    </div>
  );
}

function ChatUI({
  messages,
  onLoadEarlier,
  hasOlderMessages,
  isLoadingEarlier,
  isConnected,
  isProcessing,
  isLoadingConversation,
  conversationId,
  sendMessage,
  onModelChange,
  onProviderChange,
  onTemperatureChange,
  onThinkingEffortChange,
  slashContext,
  slashCommands,
  queuedMessages,
  onCancelQueued,
  messagesEndRef,
  scrollContainerRef,
  showJumpToLatest,
  hasNewBelow,
  onJumpToLatest,
  pendingQuestions,
  onAnswerQuestions,
  onTodoAction,
  onStop,
  onRegenerate,
  onEditUserMessage,
  onDeleteFromMessage,
  rateLimitStatus,
  privacyMode = "normal",
  privateKeyboard = false,
  onCloseTemporaryChat,
  onUnhideChat,
}: ChatUIProps) {
  // PROJECTS: while a project workspace is open, the zero-message screen is
  // the PROJECT's own empty state (orb + name + goal + suggestions that
  // populate THIS composer) instead of the generic welcome.
  const activeProject = useActiveProject();

  // CONTEXT METER (user-directed context management): the projection runs
  // once per ChatUI render — the meter bar renders it and the same `full`
  // flag blocks the composer's send. Uses the SELECTED model's window and
  // the measured system+tools weight from the last managed snapshot.
  const selectedModelForContext = useChatStore((s) => s.selectedModel);
  const lastManagedContext = useChatStore((s) => s.lastManagedContext);
  const contextFixedTokens =
    lastManagedContext && lastManagedContext.model === selectedModelForContext
      ? lastManagedContext.usage.systemTokens + lastManagedContext.usage.toolsTokens
      : FIXED_TOKENS_BASELINE;
  const contextUsage = useMemo(
    () =>
      projectContextUsage({
        messages,
        model: selectedModelForContext ?? "",
        fixedTokensOverride: contextFixedTokens,
      }),
    [messages, selectedModelForContext, contextFixedTokens],
  );

  // PERF (streaming-perf PRD): these two were inline closures recreated on
  // every ChatUI render — i.e. on EVERY store flush while streaming. They
  // flowed into MessageList → MessageItem and ChatControls, defeating the
  // memoization that keeps settled messages and the composer from
  // re-rendering per token. Hoisted + stable.
  const handleTodoDismiss = useCallback(() => onTodoAction?.("dismiss"), [onTodoAction]);
  const handleProviderSelect = useCallback(
    (p: { id: string } | null) => onProviderChange?.(p ? p.id : null),
    [onProviderChange],
  );

  // COMPOSER UNDERLAY (Task 24 glass fix): the composer stack OVERLAYS the
  // scroll area — the chat scrolls beneath the glass and shows through the
  // real backdrop blur (the old layout sat the composer BELOW the scroll
  // container, so it only ever "blurred" the static page gradient — the
  // "prebuilt background" bug). This observer keeps --chat-underlay-h equal
  // to the live composer-stack height so scrolled content never hides
  // beneath the dock, and the jump pill floats just above it.
  const composerUnderlayRef = useRef<HTMLDivElement>(null);
  const { keyboardOffset } = useMobileKeyboard(composerUnderlayRef);
  useEffect(() => {
    const el = composerUnderlayRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let raf = 0;
    let lastHeight = -1;
    const sync = () => {
      const h = el.offsetHeight;
      if (h === lastHeight) return;
      lastHeight = h;
      el.parentElement?.style.setProperty("--chat-underlay-h", `${h}px`);
    };
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        sync();
      });
    };
    sync();
    const ro = new ResizeObserver(schedule);
    ro.observe(el);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, []);
  return (
    <div className="flex h-full w-full">
      {/* Centered ~760px message thread column (Terra editorial spec). The
          streaming cursor rides the response tail (StreamCursor in
          markdown-content) — no floating pet. */}
      <div className="mx-auto flex h-full w-full max-w-[760px] min-w-0 flex-1 flex-col">
        {/* Auto-fading inline notice for Temporary / Hidden Chats (lightweight
            whisper strip, no persistent bulky rounded box). */}
        {(privacyMode === "temporary" || privacyMode === "hidden") && (
          <AutoFadingPrivacyNotice
            key={`${privacyMode}:${conversationId ?? "new"}`}
            privacyMode={privacyMode}
            onCloseTemporaryChat={onCloseTemporaryChat}
            onUnhideChat={onUnhideChat}
          />
        )}
        {/* Relative wrapper hosts BOTH the scroll area (absolute, full
            height — the chat runs UNDER the composer) and the composer
            underlay (absolute bottom). --chat-underlay-h pads the scroll
            content clear of the dock (updated by the ResizeObserver). */}
        <div className="chat-underlay relative min-h-0 flex-1">
        <div
          ref={scrollContainerRef}
          /* GLASS SHADOW FIX (user report 2026-11-15): `overflow-y-auto`
             alone makes the other axis compute to `auto` — child box-
             shadows (glass cards, code blocks) were clipped at the pane's
             left/right edges (top/bottom kept painting). `overflow-x: clip`
             keeps horizontal overflow clipped WITHOUT a scrollbar, and
             `overflow-clip-margin` lets the ink flow ~100px past the edge
             so the glass shadows render on all four sides. Browsers
             without clip-margin degrade to the old clip — no regression. */
          className="scrollbar-thin absolute inset-0 overflow-y-auto overflow-x-clip px-2 py-4 [overflow-clip-margin:100px] sm:px-4 sm:py-6"
          style={{ paddingBottom: "calc(var(--chat-underlay-h, 168px) + 20px)" }}
        >
          {isLoadingConversation ? (
            <ConversationSkeleton />
          ) : messages.length === 0 ? (
            <div className="flex h-full items-center">
              {activeProject ? (
                <ProjectEmptyState project={activeProject} />
              ) : (
                <ChatEmptyState onPick={(prompt) => sendMessage(prompt)} />
              )}
            </div>
          ) : (
            // Chat switching (PRD §20): the conversation store clears +
            // reloads messages — keying the wrapper on the conversation id
            // replays a light 150ms opacity cross-fade (.mb-thread-in) so
            // the new thread settles in instead of hard-cutting. Opacity
            // only: the thread can be a large subtree, so no blur/transform
            // here (mobile perf rule).
            <div key={conversationId ?? "new-chat"} className="mb-thread-in">
              <MessageList
                messages={messages}
                conversationKey={conversationId ?? undefined}
                onTodoDismiss={onTodoAction ? handleTodoDismiss : undefined}
                onRegenerate={onRegenerate}
                onEditUserMessage={onEditUserMessage}
                onDeleteFromMessage={onDeleteFromMessage}
                onLoadEarlier={onLoadEarlier}
                hasOlderMessages={hasOlderMessages}
                isLoadingEarlier={isLoadingEarlier}
              />
            </div>
          )}
          {/* NOTHING between send and first generation (user directive:
              "remove the dot thinking … when ai haven't generated
              anything") — no pulsing dot, no "Thinking" label. The first
              real content (thinking text, tool call or answer text) is
              what brings up the ActivityBar / status line; until then the
              composer's stop button is the only "it's working" signal. */}
          {/* Rate-limit backoff (PRD §7): the runtime is retrying with
              exponential backoff — show a clear state instead of a
              dead-looking turn. Agent state is preserved; nothing is
              duplicated while this shows. */}
          {rateLimitStatus && (
            <div
              className="animate-slide-up-fade flex items-center gap-2 rounded-lg bg-foreground/[0.04] px-3 py-2 text-xs text-foreground/70"
              role="status"
              aria-live="polite"
            >
              <Hourglass className="text-primary h-3.5 w-3.5 shrink-0 animate-pulse" aria-hidden />
              <span className="min-w-0">{rateLimitStatus}</span>
            </div>
          )}
          {/* Todo tool: the live plan panel is rendered INLINE IN THE
              MESSAGE THREAD now — inside the assistant message that
              generated it, at the exact position where the todo tool ran
              (see MessageList / MessageItem). Nothing is pinned above the
              composer anymore. */}
          {/* Loading state: show empty state until the AI generates its first
              letter. When the user sends the first message, we keep the empty
              state visible (with the user's message below it) until the
              assistant starts streaming. This prevents the jarring instant
              switch to a blank MessageList. */}
          <div ref={messagesEndRef} />
        </div>
        {/* JUMP TO LATEST — smoothly animates in/out with fade, scale, and slide,
            plus unread pulse + live activity accent when new content streams below. */}
        {onJumpToLatest && messages.length > 0 && (
          <button
            type="button"
            onClick={onJumpToLatest}
            aria-label="Jump to the latest messages"
            aria-hidden={!showJumpToLatest}
            tabIndex={showJumpToLatest ? 0 : -1}
            style={{
              bottom: `calc(var(--chat-underlay-h, 168px) + ${keyboardOffset + 12}px)`,
            }}
            className={cn(
              "glass-float border-border/80 bg-background/85 text-foreground/90 hover:bg-accent/95 hover:border-primary/40 hover:text-foreground absolute left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full border px-3.5 py-1.5 text-xs font-medium shadow-[0_8px_24px_-6px_rgba(0,0,0,0.22)] backdrop-blur-md transition-all duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]",
              (hasNewBelow || isProcessing) && "border-primary/35 ring-primary/20 ring-1",
              showJumpToLatest
                ? "pointer-events-auto translate-y-0 scale-100 opacity-100"
                : "pointer-events-none translate-y-3 scale-95 opacity-0",
            )}
          >
            <span
              className={cn(
                "flex h-4 w-4 shrink-0 items-center justify-center rounded-full",
                hasNewBelow ? "bg-primary/15 text-primary" : "bg-foreground/8 text-foreground/80",
              )}
            >
              <ArrowDown
                className={cn("h-3 w-3", hasNewBelow && showJumpToLatest && "animate-bounce")}
                aria-hidden
              />
            </span>
            <span className="whitespace-nowrap">
              {hasNewBelow ? "New activity · Jump to latest" : "Jump to latest"}
            </span>
            {hasNewBelow && (
              <span className="relative flex h-2 w-2 shrink-0" aria-hidden>
                <span className="bg-primary absolute inline-flex h-full w-full animate-ping rounded-full opacity-75" />
                <span className="bg-primary relative inline-flex h-2 w-2 rounded-full" />
              </span>
            )}
          </button>
        )}
        {/* COMPOSER UNDERLAY — the overlay stack: confirmations, queued
            messages and the prompt dock itself float above the scroll
            area. Lifts smoothly above mobile software keyboards. */}
        <div
          ref={composerUnderlayRef}
          style={
            keyboardOffset > 0
              ? { transform: `translate3d(0, -${keyboardOffset}px, 0)` }
              : undefined
          }
          className="absolute inset-x-0 bottom-0 z-10 px-2 pb-2 transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] sm:px-4 sm:pb-4"
        >
          {/* Soft bottom gradient prevents scrolled chat lines from bleeding
              below the floating composer dock behind the disclaimer copy.
              SOLID-BEFORE-DISCLAIMER (UI-stabilization PRD §4.2): the
              gradient is fully opaque `var(--background)` through the ENTIRE
              disclaimer strip (bottom 44px — enough for mt-2 + one line +
              pb-4 on every breakpoint) and only starts fading ABOVE the
              dock's bottom edge, where the fade is painted BEHIND the
              z-[2] dock anyway. The old h-10 via-background/90 strip put
              the mid-fade zone exactly behind the disclaimer text, so
              scrolled chat lines shimmered through at 10–50% opacity.
              (Inline style — Tailwind's arbitrary-value parser refuses
              `var(--x)_0px` stops inside bg-[linear-gradient(...)].) */}
          <div
            className="pointer-events-none absolute inset-x-0 bottom-0 z-[1] h-[76px]"
            style={{
              backgroundImage:
                "linear-gradient(to top, var(--color-background, #0b0200) 0px, var(--color-background, #0b0200) 44px, transparent 76px)",
            }}
            aria-hidden
          />
          {/* Pollinations media_generation two-step confirmation — the tool
              BLOCKS until this dialog dispatches a response (same mount slot
              as QuestionPrompt; self-subscribes to the Pollinations store). */}
          <div className="mb-object-in">
            <PollinationsConfirmDialog />
          </div>
          {pendingQuestions && pendingQuestions.length > 0 && onAnswerQuestions && (
            <div className="pb-2">
              <QuestionPrompt
                questions={pendingQuestions}
                disabled={!isConnected}
                onComplete={onAnswerQuestions}
              />
            </div>
          )}
          {/* UNIVERSAL ASK-BEFORE-EXECUTE GATE (PRD "Universal Ask User Field
              for All Tools"): every pending tool confirm renders its own
              glass argument-editor card here (parallel gated calls stack
              independently). The card self-subscribes to the
              pending-tool-confirms store — same mount slot pattern as
              QuestionPrompt / PollinationsConfirmDialog. */}
          <div className="pb-2">
            <ToolConfirmStack />
          </div>
          {/* Queued messages live next to the composer. */}
          {queuedMessages && queuedMessages.length > 0 && onCancelQueued && (
            <PendingMessages messages={queuedMessages} onCancel={onCancelQueued} />
          )}
          {/* PLAN PANEL — the connected composer stack (uploaded design):
              the live agent plan docks directly above the prompt box,
              tucking 14px under it so the two read as ONE unit. Frosted
              adaptive glass (material tokens) — auto-expands while the
              plan runs, folds when it settles. */}
          <ComposerTodoPanel />
          {/* SCHEDULED TASK PANEL (Task 41): when THIS conversation is a
              scheduled task's dedicated chat, its control strip docks here
              too — next run, schedule config, last run + errors, history,
              Run Now / Pause / Resume / Stop / Edit, and the live
              "Onyx is working…" state strip. Non-task chats render
              nothing (the panel self-hides). */}
          {/* COMPOSER DOCK — ONE unified container (PRD §5.2): the dock owns
              the border + the acc focus glow; no nested borders, no bottom
              strip, no separator. The composer's own bottom control bar
              carries attachments, voice, the model selector and send/stop
              (the old Live · Context% · ⏎ row is gone — §5.1). z-2: the
              dock overlaps the plan panel's tucked bottom edge.
              BORDER BEAM (Magic UI PRD §5): the main prompt composer is THE
              flagship active container — a subtle cyan beam laps its border
              (decorative only: masked to the border ring; reduced-motion and
              off-screen render nothing). */}
          <div className="composer-dock mb-morph relative z-[2] rounded-2xl input-focus-glow">
            <BorderBeam />
            <div className="px-2.5 py-2.5 sm:px-4 sm:py-3.5">
              {/* CONTEXT METER — the context-usage bar (of the SELECTED
                  model's window) with the manual Compress button. Lives at
                  the top of the dock: visible before the composer, out of
                  the textarea's way, full-width. */}
              <ContextMeter
                usage={contextUsage}
                fixedTokens={contextFixedTokens}
                conversationId={conversationId ?? null}
                sendMessage={(content) => sendMessage(content)}
                disabled={isProcessing}
              />
              <ChatInput
                key={conversationId ?? "new-chat"}
                onSend={sendMessage}
                placeholder={
                  messages.length === 0
                    ? "Message OnyxAgent… or type / for commands"
                    : "Reply to OnyxAgent… or type / for commands"
                }
                disabled={
                  !isConnected ||
                  !!(pendingQuestions && pendingQuestions.length)
                }
                isProcessing={isProcessing}
                onStop={onStop}
                slashContext={slashContext}
                commands={slashCommands}
                isConnected={isConnected}
                onModelChange={onModelChange}
                onProviderSelect={handleProviderSelect}
                onTemperatureChange={onTemperatureChange}
                onThinkingEffortChange={onThinkingEffortChange}
                privateKeyboard={privateKeyboard}
                contextBlocked={contextUsage.full}
              />
            </div>
          </div>
          {/* Centered disclaimer below the composer card (Terra spec). */}
          <p className="text-muted-foreground/80 relative z-[2] mt-2 flex items-center justify-center gap-1.5 text-center text-[11px]">
            {privateKeyboard && (
              <ShieldCheck className="text-primary/80 h-3 w-3 shrink-0" aria-hidden />
            )}
            <span>
              {privacyMode === "temporary"
                ? "Temporary Chat · Not stored in chat history · Personalized keyboard learning disabled."
                : privacyMode === "hidden"
                  ? "Hidden Chat · Kept out of regular history · Personalized keyboard learning disabled."
                  : "OnyxAgent can make mistakes. Double-check important information."}
            </span>
          </p>
        </div>{" "}
        {/* /composer underlay */}
        </div>{" "}
        {/* /scroll owner (chat-underlay wrapper) */}
      </div>
    </div>
  );
}

function ConversationSkeleton() {
  // Two faux turns — a frameless assistant turn (left) and a soft-terracotta
  // user card (right) — matching the Terra editorial message layout, so the
  // exchange doesn't pop when messages arrive.
  return (
    <div className="space-y-6 py-4 sm:py-6">
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <div className="bg-primary/30 h-4 w-4 animate-pulse rounded" />
          <div className="bg-foreground/10 h-3.5 w-24 animate-pulse rounded-md" />
        </div>
        <div className="bg-foreground/10 h-4 w-1/3 animate-pulse rounded-md" />
        <div className="bg-foreground/8 h-4 w-4/5 animate-pulse rounded-md" />
        <div className="bg-foreground/8 h-4 w-2/3 animate-pulse rounded-md" />
      </div>
      <div className="flex flex-col items-end gap-2">
        <div className="bg-accent border-border/60 h-10 w-1/3 animate-pulse rounded-2xl rounded-tr-sm border" />
        <div className="bg-accent border-border/60 h-10 w-1/5 animate-pulse rounded-2xl rounded-tr-sm border" />
      </div>
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <div className="bg-primary/30 h-4 w-4 animate-pulse rounded" />
          <div className="bg-foreground/10 h-3.5 w-24 animate-pulse rounded-md" />
        </div>
        <div className="bg-foreground/8 h-4 w-3/4 animate-pulse rounded-md" />
        <div className="bg-foreground/8 h-4 w-1/2 animate-pulse rounded-md" />
      </div>
    </div>
  );
}
