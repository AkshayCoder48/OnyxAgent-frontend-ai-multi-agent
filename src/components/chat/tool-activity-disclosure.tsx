"use client";

import React, { useCallback, useMemo, useRef } from "react";
import { Check, ChevronRight, CircleAlert, Loader2 } from "lucide-react";
import type { ChatMessage } from "@/types";
import { cn } from "@/lib/utils";
import { CollapsePanel } from "@/components/assistant-ui/elements";
import { useVirtualList } from "./list-virtualizer";
import { useActivityBarStore } from "@/stores/activity-bar-store";
import {
  deriveTaskActivity,
  taskActivityBreakdown,
  taskActivitySummary,
  type TaskActivity,
  type ToolActivityRecord,
} from "@/lib/chat/task-activity";
import { ToolCallCard } from "./tool-call-card";

/**
 * ToolActivityDisclosure — THE ONE minimal collapsible activity control of
 * the Simple Tool UI (PRD Parts A, B, C, E).
 *
 *   Collapsed:   ◉ Working · 8 actions                        ⌄
 *                ✓ Worked 5m 5s · 14 actions · 2 failed      ⌄
 *   Expanded:    every individual execution, in CHRONOLOGICAL
 *                order, as the SAME ToolCallCard rows the chat
 *                always used — never grouped by tool type, never
 *                reordered, never merged (§4).
 *
 * DESIGN CONTRACT (the FINAL DESIGN REQUIREMENT section — read it twice):
 *   - This is a MINIMAL INLINE ELEMENT in the existing conversation's
 *     typography, spacing and color system. NOT a large rounded rectangle,
 *     NOT a bordered activity card, NOT a background-colored container,
 *     NOT a nested container, NOT a standalone panel — a single quiet
 *     row (icon · summary · chevron) on the message's own surface, in
 *     exactly the visual language of the existing tool rows.
 *   - Exactly ONE control per assistant task (§3): it represents the
 *     task's COMPLETE tool execution history, wherever the tools ran
 *     within the turn. New executions update the SAME control's counts
 *     and list (§11) — a second control never appears.
 *   - Interleaved assistant PROGRESS TEXT is NOT here — it renders in
 *     the normal conversation flow around this control (Part B). Only
 *     tool executions live inside.
 *
 * INTERACTION (§10):
 *   - One disclosure for the whole task: expand shows every execution,
 *     collapse hides them all.
 *   - The user's fold preference PERSISTS during streaming — new events
 *     update counts in place and never reopen the fold.
 *   - The approval gate pins the panel open (an interactive approval
 *     card must never hide behind the summary row).
 *   - Individual executions keep their own inspection (each ToolCallCard
 *     row remains individually expandable).
 */

interface ToolActivityDisclosureProps {
  /** The owning assistant message — the task's identity + event store. */
  message: ChatMessage;
  /** Pre-derived activity (optional — derived from the message when
   *  omitted) so a parent that already ran deriveTaskActivity can share. */
  activity?: TaskActivity;
}

/** Inner seamless virtualized execution list — mounted only while open. */
function ActivityExecutionList({
  records,
  turnId,
}: {
  records: readonly ToolActivityRecord[];
  turnId: string | null;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const { start, end, topPad, bottomPad, getRowRef } = useVirtualList({
    count: records.length,
    getKey: (i) => records[i]?.toolCallId ?? `exec-${i}`,
    containerRef: listRef,
    estimatedItemHeight: 32,
    overscan: 3,
    minVirtualizeCount: 8,
    ownScrollContainer: false,
  });

  const rows: React.ReactNode[] = [];
  if (end >= start && records.length > 0) {
    for (let i = start; i <= end; i++) {
      const r = records[i];
      if (!r) continue;
      rows.push(
        <div
          key={r.toolCallId}
          ref={getRowRef(i)}
          style={{ contain: "layout style" }}
          data-activity-execution={r.toolCallId}
        >
          <ToolCallCard toolCall={r.toolCall} turnId={turnId} />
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

export const ToolActivityDisclosure = React.memo(function ToolActivityDisclosure({
  message,
  activity: activityProp,
}: ToolActivityDisclosureProps) {
  // §11 LIVE UPDATES: the activity derives from the message's parts — the
  // same normalized event store the technical adapter reads. A new
  // execution re-renders THIS control's counts + list; no second control
  // can ever appear (one control per task id).
  const activity = useMemo(
    () => activityProp ?? deriveTaskActivity(message),
    [activityProp, message],
  );

  // §10 COLLAPSE/EXPAND: single-open accordion across the chat (the same
  // store the technical ActivityBar uses), so at most one heavy list is
  // mounted at a time. The user's preference persists — new events never
  // change `open`; only the user's click (or the approval pin) does.
  // (Declared BEFORE any early return — hooks order is invariant.)
  const open = useActivityBarStore((s) => s.openMessageId === message.id);
  const toggleOpen = useCallback(() => {
    useActivityBarStore.getState().toggle(message.id);
  }, [message.id]);

  const records = activity.records;
  const hasExecutions = records.length > 0;

  // Collapsed summary + detailed breakdown (PRD §3/§9 vocabulary), memoized
  // on the derived activity.
  const summary = useMemo(
    () => taskActivitySummary(activity, message),
    [activity, message],
  );
  const breakdown = useMemo(
    () => taskActivityBreakdown(activity),
    [activity],
  );

  // A task with no executions renders no control (e.g. a pure-text turn).
  if (!hasExecutions) return null;

  // Approval gate pin: an interactive approval card must stay visible.
  const approvalGated = activity.awaitingApproval;
  const panelOpen = approvalGated || open;

  const live = activity.live;
  const failedGen =
    !live && (message.generation?.failed || message.generation?.stopped || false);

  const turnId = message.conversationId ?? null;

  return (
    <div
      className="tool-activity-disclosure w-full"
      data-activity-control={message.id}
      data-activity-count={records.length}
    >
      {/* THE one minimal row — no border, no background container, no
          nesting: icon · summary · chevron, in the existing tool-row
          visual language (same metrics as every other disclosure row). */}
      <div
        role="button"
        tabIndex={0}
        aria-expanded={panelOpen}
        aria-label={`Tool activity — ${breakdown}`}
        onClick={toggleOpen}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            toggleOpen();
          }
        }}
        className="mb-press flex min-h-7 w-full cursor-pointer select-none items-center gap-2 rounded-lg px-1 py-1 text-left transition-colors hover:bg-accent/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
      >
        {live ? (
          <Loader2
            className="text-muted-foreground h-3.5 w-3.5 shrink-0 animate-spin"
            aria-hidden
          />
        ) : failedGen ? (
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
            failedGen ? "text-destructive/90" : "text-muted-foreground",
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

      {/* The expanded chronological history — every individual execution,
          in execution order, each row individually inspectable. Lazy-mount
          + viewport virtualization keep 30 (or 300) executions smooth. */}
      <CollapsePanel
        open={panelOpen}
        unmountWhenClosed
        instant
        renderContent={() => <ActivityExecutionList records={records} turnId={turnId} />}
      />
    </div>
  );
});
