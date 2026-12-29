"use client";

import * as React from "react";
import type { ChatMessage } from "@/types";
import { MessageItem } from "./message-item";
import { RESEARCH_TOOL_NAMES } from "./research-panel";
import { useExecutionFor } from "@/lib/agent/execution-hub";
import { SelectionToolbar } from "@/components/assistant-ui/elements";
import { useQuoteStore } from "@/stores";
import {
  registerMessageWindowController,
} from "./message-window-registry";
import { useMessageVirtualizer } from "./message-virtualizer";

interface MessageListProps {
  messages: ChatMessage[];
  /** Stable conversation identity — keys the virtualizer's open-at-bottom
   *  landing so upward backfill never re-triggers it. */
  conversationKey?: string;
  /** Wired to the INLINE todo plan panel's "Cut" button. */
  onTodoDismiss?: () => void;
  /** Message-action row (assistant-ui "Message actions"): re-run the turn
   *  that produced an assistant message. */
  onRegenerate?: (assistantMessageId: string) => void;
  /** User-message actions: edit a sent prompt + re-run the turn from it. */
  onEditUserMessage?: (userMessageId: string, newContent: string) => void;
  /** Delete a message and everything after it (persists immediately). */
  onDeleteFromMessage?: (messageId: string) => void;
  /** WINDOWED HYDRATION: invoked by the "Load earlier messages" button —
   *  backfills another window's worth of rows above the current head. */
  onLoadEarlier?: () => void;
  /** True when the DB holds rows older than the hydrated window (drives
   *  the button's visibility; false hides it entirely). */
  hasOlderMessages?: boolean;
  /** Backfill in-flight flag (disables the button while loading). */
  isLoadingEarlier?: boolean;
}

/**
 * PERF: Pre-compute group positions in a SINGLE O(n) pass using a Map.
 * Previously `getGroupPosition(message)` called `messages.filter()` for
 * EVERY message on EVERY render — an O(n²) operation that became the
 * dominant cost on long conversations (100+ messages = 10,000 filter
 * calls per render, which happened every 30ms during streaming).
 *
 * Now we walk the messages array once, grouping by `groupId` and recording
 * each message's position (first / middle / last / single) in a Map. The
 * render pass then does an O(1) lookup per message.
 *
 * Also memoized with `useMemo` on `[messages]` so it only recomputes when
 * the messages array reference changes (which the store guarantees happens
 * only when content actually changes, not on unrelated re-renders).
 */
function useGroupPositions(messages: ChatMessage[]): Map<string, "first" | "middle" | "last" | "single" | undefined> {
  return React.useMemo(() => {
    const positions = new Map<string, "first" | "middle" | "last" | "single" | undefined>();

    // First pass: collect indices for each groupId.
    const groupIndices = new Map<string, number[]>();
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]!;
      if (!msg.groupId) continue;
      const arr = groupIndices.get(msg.groupId);
      if (arr) {
        arr.push(i);
      } else {
        groupIndices.set(msg.groupId, [i]);
      }
    }

    // Second pass: assign positions.
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]!;
      if (!msg.groupId) {
        continue; // undefined position
      }
      const indices = groupIndices.get(msg.groupId)!;
      if (indices.length <= 1) {
        positions.set(msg.id, "single");
      } else if (i === indices[0]) {
        positions.set(msg.id, "first");
      } else if (i === indices[indices.length - 1]) {
        positions.set(msg.id, "last");
      } else {
        positions.set(msg.id, "middle");
      }
    }

    return positions;
  }, [messages]);
}

/** Terra date separator: "TODAY · 2:14 PM" flanked by hairlines. */
function DateSeparator({ date }: { date: Date }) {
  const now = new Date();
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const dayDiff = Math.floor(
    (startOfDay(now).getTime() - startOfDay(date).getTime()) / 86_400_000,
  );
  const dayLabel =
    dayDiff <= 0
      ? "Today"
      : dayDiff === 1
        ? "Yesterday"
        : date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  const timeLabel = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

  return (
    <div className="flex items-center gap-3 py-3 first:pt-0" role="separator" aria-label={`${dayLabel}, ${timeLabel}`}>
      <span className="border-border flex-1 border-t" />
      <span className="text-muted-foreground/70 font-mono text-[10px] font-medium tracking-[0.16em] uppercase">
        {dayLabel} · {timeLabel}
      </span>
      <span className="border-border flex-1 border-t" />
    </div>
  );
}

/** True when two messages fall on different calendar days (or first in list). */
function isNewDay(prev: ChatMessage | undefined, current: ChatMessage): boolean {
  if (!prev) return true;
  const a = new Date(prev.timestamp);
  const b = new Date(current.timestamp);
  return (
    a.getFullYear() !== b.getFullYear() ||
    a.getMonth() !== b.getMonth() ||
    a.getDate() !== b.getDate()
  );
}

/** True when a message carries a research/todo tool part. */
function hasResearchPart(message: ChatMessage): boolean {
  return (message.parts ?? []).some(
    (p) => p.type === "tool" && p.toolCall && RESEARCH_TOOL_NAMES.has(p.toolCall.name),
  );
}

// ── MESSAGE VIRTUALIZATION (the large-conversation architectural fix,
// 2026-12-09) ────────────────────────────────────────────────────────────
// The controlled experiment (scripts/perf) proved the UI-wide lag is a
// direct function of MOUNTED MESSAGE COUNT: every row stayed permanently
// mounted (~300 DOM nodes each), so at N=1000 the sidebar took 709ms to
// open, idle FPS fell to 14, and single main-thread freezes hit 1.4s; at
// N=2500+ the progressive-mount never even finished. The list now renders
// ONLY the measured viewport window (useMessageVirtualizer) between two
// pixel spacers that keep the scrollbar exact — DOM, memory and per-store-
// update cost become O(viewport) and stop growing with conversation
// length. Everything below is preserved: streaming auto-follow (the
// scroll controller reads scrollHeight, kept truthful by the spacers),
// entrance animations for live messages, date separators, message
// grouping, the inline todo panel, msg-<id> anchors, and search-jump (the
// window is steered through the message-window-registry). In jsdom/SSR —
// where no scroll parent or viewport can be measured — the virtualizer
// falls back to rendering ALL rows (the pre-virtualization behavior), so
// tests and non-DOM environments are unaffected.

export const MessageList = React.memo(function MessageList({ messages, conversationKey, onTodoDismiss, onRegenerate, onEditUserMessage, onDeleteFromMessage, onLoadEarlier, hasOlderMessages, isLoadingEarlier }: MessageListProps) {
  const groupPositions = useGroupPositions(messages);
  const setQuote = useQuoteStore((s) => s.setQuote);
  // ── WORK-LIFECYCLE AUTHORITY (Working→Worked PRD §3) ─────────────────────
  // The tool timelines' live state must answer to the AUTHORITATIVE
  // execution state, not just the message's local flags. A message can
  // look settled (isStreaming/isHydrating false, every visible tool call
  // completed) while the conversation's execution is STILL RUNNING
  // (background landing, hydration recovery, checkpoint repaints) — the
  // local flags alone flipped the parent Worked bar mid-run. While the
  // execution is running, the NEWEST assistant message (the streaming
  // target) stays live.
  const execConversationId =
    messages.length > 0
      ? messages[messages.length - 1]?.conversationId ?? null
      : null;
  const execution = useExecutionFor(execConversationId);
  const executionRunning = execution?.status === "running";
  const lastAssistantMessageId = React.useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]!.role === "assistant") return messages[i]!.id;
    }
    return null;
  }, [messages]);
  // VIRTUALIZED WINDOW: only the measured viewport slice of the thread
  // mounts, between exact pixel spacers (see message-virtualizer.ts).
  const listRef = React.useRef<HTMLDivElement>(null);
  const { start, end, topPad, bottomPad, scrollToMessage, getRowRef } =
    useMessageVirtualizer(listRef, messages, { conversationKey });
  React.useEffect(() => {
    registerMessageWindowController({ scrollToMessage });
    return () => registerMessageWindowController(null);
  }, [scrollToMessage]);

  // ENTRANCE-ANIMATION GATE (perf PRD): hydrated history must not replay
  // entrance animations — a 100-message thread used to mount with 100
  // concurrent animate-message-in transitions PLUS the per-message blur
  // bubble entrances on every conversation switch / reload (a visible
  // first-paint stall on low-end devices). Signal: `isTemporaryId` — only
  // messages created during a LIVE turn carry it; DB-hydrated rows arrive
  // with `false` (see conversation-to-chat.ts). This survives the switch
  // sequence (store paints the new conversation's history AFTER this list
  // mounts — an index/mount-time baseline would wrongly animate that
  // batch, an id-identity gate cannot either; the temp-id flag is exact).
  const shouldAnimate = (m: ChatMessage) => m.isTemporaryId === true;

  // Todo plan ownership — the LAST assistant message that ran the todo
  // tool owns the inline plan panel. The plan is a live, conversation-level
  // entity (keyed by conversation in the research store), so rendering it
  // at the position where that message's todo tool ran puts the checklist
  // exactly where it was generated — instead of a panel stuck at the bottom
  // of the thread. Older messages with research parts render nothing extra.
  const todoOwnerId = React.useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]!;
      if (msg.role === "assistant" && hasResearchPart(msg)) return msg.id;
    }
    return null;
  }, [messages]);

  const visibleMessages = React.useMemo(
    () => messages.slice(start, end + 1),
    [messages, start, end],
  );

  return (
    <div className="space-y-0" ref={listRef}>
      {/* QUOTE SELECTION TOOLBAR (assistant-ui "Quote" element): one
          instance for the whole transcript — it portals to body and appears
          above any text selected inside an assistant message
          ([data-quoteable]). Quoting carries the text into the composer. */}
      <SelectionToolbar onQuote={setQuote} />
      {hasOlderMessages && onLoadEarlier && (
        // WINDOWED HYDRATION: the thread opens as the newest ~300-row
        // window only; this backfills older history on demand instead of
        // materializing the whole conversation on open. Renders ABOVE the
        // topPad spacer so it is reachable when the window is scrolled to
        // the very top of the hydrated slice.
        <div className="flex justify-center py-3">
          <button
            type="button"
            onClick={onLoadEarlier}
            disabled={isLoadingEarlier}
            className="rounded-full border border-foreground/10 bg-foreground/[0.03] px-4 py-1.5 text-xs font-medium text-foreground/60 transition-colors hover:bg-foreground/[0.06] hover:text-foreground/80 disabled:opacity-50"
          >
            {isLoadingEarlier ? "Loading earlier messages…" : "Load earlier messages"}
          </button>
        </div>
      )}
      {topPad > 0 && (
        // Exact-height spacer for the unmounted rows ABOVE the window —
        // keeps the scrollbar position + scrollHeight truthful so the
        // auto-follow controller and the Jump pill keep working.
        <div style={{ height: topPad }} aria-hidden="true" />
      )}
      {visibleMessages.map((message, index) => {
        const absIndex = start + index;
        const groupPos = groupPositions.get(message.id);
        const prev = visibleMessages[index - 1] ?? messages[absIndex - 1];
        const animate = shouldAnimate(message);

        return (
          // STABLE RENDER KEY: the message's temp id survives the end-of-turn
          // `message_saved` id swap (see ChatMessage.renderKey), so finalizing
          // a turn never remounts the message subtree — GenUI cards keep
          // their DOM identity and iframes don't reload at completion.
          //
          // `msg-<id>` DOM anchor (Task 2-b): the global search dialog + the
          // project drawer's message hits scroll to + briefly highlight the
          // exact message via this id (revealMessageAnchor — which now routes
          // through the message-window-registry so the virtualized window
          // force-mounts the target row first).
          <div
            key={message.renderKey ?? message.id}
            id={`msg-${message.id}`}
            ref={getRowRef(absIndex)}
          >
            {isNewDay(prev, message) && (
              <DateSeparator date={new Date(message.timestamp)} />
            )}
            <div className={animate ? "animate-message-in" : undefined}>
              <MessageItem
                message={message}
                groupPosition={groupPos}
                showTodoPanel={!!todoOwnerId && message.id === todoOwnerId}
                animateEntrance={animate}
                executionLive={
                  executionRunning &&
                  message.role === "assistant" &&
                  message.id === lastAssistantMessageId
                }
                onTodoDismiss={onTodoDismiss}
                onRegenerate={onRegenerate}
                onEditUserMessage={onEditUserMessage}
                onDeleteFromMessage={onDeleteFromMessage}
              />
            </div>
          </div>
        );
      })}
      {bottomPad > 0 && (
        // Exact-height spacer for the unmounted rows BELOW the window.
        <div style={{ height: bottomPad }} aria-hidden="true" />
      )}
    </div>
  );
});
