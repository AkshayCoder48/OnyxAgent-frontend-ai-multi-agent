"use client";

import React, { useCallback, useMemo, useRef } from "react";
import { useActivityBarStore } from "@/stores/activity-bar-store";
import { useVirtualList } from "./list-virtualizer";
import { Check, ChevronRight, CircleAlert } from "lucide-react";
import type { ChatMessage, ToolCall } from "@/types";
import { cn } from "@/lib/utils";
import { CollapsePanel } from "@/components/assistant-ui/elements";

/**
 * Unified Activity Bar — PRD "Unified Activity Bar & Premium Magic UI
 * Integration" PART A. ONE collapsible activity container per assistant
 * response holding EVERYTHING that happened during execution: thinking
 * runs, approved reasoning summaries, tool calls and their results,
 * progress and completion status. No per-tool activity panels.
 *
 *   Collapsed:  ◉ Worked 2m 34s · Used 4 tools            ⌄
 *   Expanded:   ◉ Worked 2m 34s · Used 4 tools            ⌃
 *              ─────────────────────────────────────────
 *               (the chronological execution timeline:
 *                thinking rows + tool cards, live-updating)
 *
 * The summary row toggles the fold AT ANY TIME — including while the turn
 * is still streaming (manual collapse mid-write works; user directive
 * 2026-11-23). Auto behavior only rides the transitions: a live round
 * opens the timeline, settling folds it back into the summary; the one
 * exception is the approval gate, which pins the panel open (an
 * interactive approval card never hides behind the summary row).
 *
 * The timeline content itself (thinking rows, ToolCallCards, browser
 * groups) is rendered by the caller and passed as `children` — the same
 * rich rows the inline flow already used, now folded into ONE bar whose
 * header carries the dynamic summary. Because it derives entirely from
 * the message's parts (SSE-fed, checkpointed to Dexie), live updates,
 * refresh persistence and background-execution recovery come for free.
 */

// ── the chronological flow walk (shared with message-item) ─────────────────

/** One chronological step of the generation process, built by walking the
 *  message parts (the execution timeline). Runs of consecutive thinking /
 *  reasoning parts merge into ONE item while the run is open; tool,
 *  compaction and text parts stay in place. */
export type FlowItem =
  | {
      kind: "thinking";
      partId: string;
      text: string;
      variant: "thinking" | "reasoning";
      /** The reasoning stream is still open (no reasoningEndedAt stamp). */
      open: boolean;
      /** Round start stamp — drives the "Thought for Ns" duration. */
      startedAt?: number;
      /** reasoningEndedAt stamp of the run's last part. */
      endedAt?: number;
    }
  | { kind: "tool"; partId: string; toolCall: ToolCall }
  | {
      kind: "compaction";
      partId: string;
      compaction: import("@/types/chat").CompactionPartData;
      /** Round start stamp — timing for the worked-section summary. */
      roundStartedAt?: number;
    }
  | { kind: "text"; partId: string; text: string };

/** Walk the message parts into chronological FlowItems. A closed reasoning
 *  run is never merged into — the next round's thinking starts a fresh
 *  row (each "Thought for Ns" belongs to its own round). */
export function buildFlowItems(
  parts: readonly import("@/types/chat").MessagePart[],
): FlowItem[] {
  const items: FlowItem[] = [];
  const closeTrailingThinking = () => {
    const prev = items[items.length - 1];
    if (prev && prev.kind === "thinking" && prev.open) {
      prev.open = false;
      if (prev.endedAt === undefined) prev.endedAt = prev.startedAt;
    }
  };
  for (const p of parts) {
    if ((p.type === "thinking" || p.type === "reasoning") && p.content) {
      const last = items[items.length - 1];
      if (
        last &&
        last.kind === "thinking" &&
        last.variant === p.type &&
        last.open
      ) {
        last.text += "\n" + p.content;
        last.open = p.reasoningEndedAt === undefined;
        if (p.reasoningEndedAt !== undefined) last.endedAt = p.reasoningEndedAt;
        if (p.roundStartedAt !== undefined && last.startedAt === undefined) {
          last.startedAt = p.roundStartedAt;
        }
        continue;
      }
      closeTrailingThinking();
      items.push({
        kind: "thinking",
        partId: p.id,
        text: p.content,
        variant: p.type,
        open: p.reasoningEndedAt === undefined,
        startedAt: p.roundStartedAt,
        endedAt: p.reasoningEndedAt,
      });
    } else if (p.type === "tool" && p.toolCall) {
      closeTrailingThinking();
      items.push({ kind: "tool", partId: p.id, toolCall: p.toolCall });
    } else if (p.type === "compaction" && p.compaction) {
      items.push({
        kind: "compaction",
        partId: p.id,
        compaction: p.compaction,
        roundStartedAt: p.roundStartedAt,
      });
    } else if (p.type === "text" && p.content) {
      closeTrailingThinking();
      items.push({ kind: "text", partId: p.id, text: p.content });
    }
  }
  return items;
}

// ── duration + summary formatting ──────────────────────────────────────────

/** "2m 34s" / "8s" / "1h 05m" — the PRD's summary wording. */
export function formatWorkDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return seconds > 0 ? `${totalMinutes}m ${seconds}s` : `${totalMinutes}m`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours}h ${String(minutes).padStart(2, "0")}m` : `${hours}h`;
}

/** True while any call is still in flight — running, pending, or paused at
 *  the approval gate (an interactive approval card must never be folded
 *  behind the summary row). */
function isLive(message: ChatMessage, toolCalls: readonly ToolCall[]): boolean {
  if (message.isStreaming || message.isHydrating) return true;
  return toolCalls.some(
    (tc) =>
      tc.status === "pending" ||
      tc.status === "running" ||
      tc.status === "awaiting_approval",
  );
}

interface ActivityBarProps {
  message: ChatMessage;
  /** The message's tool calls in order (unit counting mirrors the rows the
   *  user sees — browser continuations fold into their run). */
  toolCalls: readonly ToolCall[];
  /** Count of tool UNITS (browser runs folded to one) — supplied by the
   *  caller which already runs mapBrowserRunStarts. */
  toolUnitCount: number;
  /** Optional eager children (backwards-compatible). Prefer `renderItemAt`
   *  so collapsed bars avoid constructing heavy subtrees and expanded 100+
   *  tool bars seamlessly virtualize against the chat scroll container. */
  children?: React.ReactNode;
  /** Total chronological items available to `renderItemAt`. */
  itemCount?: number;
  /** Stable key for item at `index` (drives height cache across scroll). */
  getItemKey?: (index: number) => string;
  /** Lazy per-index renderer — called ONLY while the bar is expanded and
   *  ONLY for rows intersecting the visible viewport (± overscan). Zero
   *  artificial "Show more" limits: 100% of items live on one continuous
   *  scroll track even if every ActivityBar and ToolCallCard is expanded. */
  renderItemAt?: (index: number) => React.ReactNode;
}

/** Inner seamless virtualized list — mounted ONLY while ActivityBar is open. */
function VirtualizedActivityItems({
  itemCount,
  getItemKey,
  renderItemAt,
}: {
  itemCount: number;
  getItemKey: (index: number) => string;
  renderItemAt: (index: number) => React.ReactNode;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const { start, end, topPad, bottomPad, getRowRef } = useVirtualList({
    count: itemCount,
    getKey: getItemKey,
    containerRef: listRef,
    estimatedItemHeight: 42,
    overscan: 3,
    minVirtualizeCount: 8,
    ownScrollContainer: false,
  });

  const rows: React.ReactNode[] = [];
  if (end >= start && itemCount > 0) {
    for (let i = start; i <= end; i++) {
      const key = getItemKey(i);
      rows.push(
        <div
          key={key}
          ref={getRowRef(i)}
          style={{ contain: "layout style" }}
        >
          {renderItemAt(i)}
        </div>,
      );
    }
  }

  return (
    <div ref={listRef} className="space-y-0 pt-0.5">
      {topPad > 0 && <div aria-hidden="true" style={{ height: topPad }} />}
      {rows}
      {bottomPad > 0 && <div aria-hidden="true" style={{ height: bottomPad }} />}
    </div>
  );
}

export const ActivityBar = React.memo(function ActivityBar({
  message,
  toolCalls,
  toolUnitCount,
  children,
  itemCount,
  getItemKey,
  renderItemAt,
}: ActivityBarProps) {
  const live = isLive(message, toolCalls);

  // ── the dynamic summary line ────────────────────────────────────────
  const summary = useMemo(() => {
    // (Live turns render no header — see the live branch above.)
    const gen = message.generation;
    let durationMs =
      typeof gen?.durationMs === "number" && Number.isFinite(gen.durationMs) && gen.durationMs >= 0
        ? gen.durationMs
        : undefined;
    if (durationMs === undefined) {
      const normTs = (t: number | undefined): number | undefined => {
        if (typeof t !== "number" || !Number.isFinite(t) || t <= 0) return undefined;
        return t < 1e11 ? Math.round(t * 1000) : Math.round(t);
      };
      let first: number | undefined;
      let last: number | undefined;
      const see = (raw: number | undefined, isStart: boolean) => {
        const t = normTs(raw);
        if (t === undefined) return;
        if (isStart && (first === undefined || t < first)) first = t;
        if (!isStart && (last === undefined || t > last)) last = t;
      };
      for (const p of message.parts ?? []) {
        see(p.roundStartedAt, true);
        see(p.reasoningEndedAt, false);
        if (p.type === "tool" && p.toolCall) {
          see(p.toolCall.startedAt, true);
          see(p.toolCall.endedAt, false);
        }
      }
      durationMs =
        first !== undefined && last !== undefined && last > first
          ? last - first
          : undefined;
    }
    const durationLabel = durationMs !== undefined ? formatWorkDuration(durationMs) : null;
    const toolLabel = toolUnitCount > 0 ? ` · Used ${toolUnitCount} tool${toolUnitCount === 1 ? "" : "s"}` : "";
    if (gen?.stopped) {
      return `${durationLabel ? `Stopped after ${durationLabel}` : "Stopped"}${toolLabel}`;
    }
    if (gen?.failed) {
      return `${durationLabel ? `Failed after ${durationLabel}` : "Failed"}${toolLabel}`;
    }
    return `${durationLabel ? `Worked ${durationLabel}` : "Finished"}${toolLabel}`;
  }, [message, toolUnitCount]);

  // SINGLE-OPEN ACCORDION: enlarging one work process automatically collapses
  // any previously enlarged work process in the chat so at most one heavy list
  // is open at a time. Selector returns a boolean so toggling ONLY re-renders
  // the closing bar and the opening bar (zero re-renders on all other messages).
  const open = useActivityBarStore((s) => s.openMessageId === message.id);
  const toggleOpen = useCallback(() => {
    useActivityBarStore.getState().toggle(message.id);
  }, [message.id]);

  const approvalGated = toolCalls.some(
    (tc) => tc.status === "awaiting_approval",
  );
  const panelOpen = approvalGated || open;
  const failed = !live && (message.generation?.failed || message.generation?.stopped || false);

  // ── LIVE: NO HEADER AT ALL (user directive 2026-12-30: "remove that
  // orb and working bar") — the body streams expanded; the settled
  // "Worked Xm Xs · Used N tools" summary row appears when the turn
  // settles. Same contract as WorkedProcess. (Hooks all run above — the
  // early return only varies the JSX, never the hook count.)
  if (live) {
    return (
      <div className="activity-bar w-full">
        {renderItemAt && getItemKey && typeof itemCount === "number" ? (
          <VirtualizedActivityItems
            itemCount={itemCount}
            getItemKey={getItemKey}
            renderItemAt={renderItemAt}
          />
        ) : (
          <div className="space-y-0 pt-0.5">{children}</div>
        )}
      </div>
    );
  }

  return (
    <div className="activity-bar w-full">
      <div
        role="button"
        tabIndex={0}
        aria-expanded={panelOpen}
        aria-label={`Activity — ${summary}`}
        onClick={toggleOpen}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            toggleOpen();
          }
        }}
        className="mb-press flex min-h-7 w-full cursor-pointer select-none items-center gap-2 rounded-lg px-1 py-1 text-left transition-colors glass-chip-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
      >
        {failed ? (
          <CircleAlert className="text-destructive h-3.5 w-3.5 shrink-0" aria-hidden />
        ) : (
          <Check
            className="h-3.5 w-3.5 shrink-0 text-emerald-500 dark:text-emerald-400"
            aria-hidden
          />
        )}
        <span
          className={cn(
            "min-w-0 truncate text-sm font-medium",
            failed ? "text-destructive/90" : "text-muted-foreground",
          )}
        >
          {summary}
        </span>
        <ChevronRight
          className={cn(
            "text-muted-foreground/80 ml-auto h-3.5 w-3.5 shrink-0 transition-transform duration-200 ease-out",
            panelOpen && "rotate-90",
          )}
          aria-hidden
        />
      </div>

      {/* Lazy-mounted disclosure + seamless viewport virtualization:
          - Collapsed: 0 hidden tool cards in the DOM.
          - Expanded: 100% of items on one continuous scroll track, mounting
            only the rows intersecting the visible viewport (± overscan). */}
      <CollapsePanel
        open={panelOpen}
        unmountWhenClosed
        instant
        renderContent={() =>
          renderItemAt && getItemKey && typeof itemCount === "number" ? (
            <VirtualizedActivityItems
              itemCount={itemCount}
              getItemKey={getItemKey}
              renderItemAt={renderItemAt}
            />
          ) : (
            <div className="mb-stagger space-y-0.5 pb-1">{children}</div>
          )
        }
      />
    </div>
  );
});
