"use client";

import React, { useCallback, useMemo, useRef, useState } from "react";
import { Check, ChevronRight, CircleAlert } from "lucide-react";
import type { ChatMessage, ToolCall } from "@/types";
import { cn } from "@/lib/utils";
import { CollapsePanel } from "@/components/assistant-ui/elements/surfaces";
import { statusCaptionFor } from "@/hooks/use-status-caption";
import { formatWorkDuration } from "./activity-bar";
import type { FlowItem } from "./activity-bar";

/**
 * WorkedProcess — ONE collapsible container per run of PROCESS items
 * (thinking bars + tool timelines), user directive 2026-12-19: "full
 * process not collapsible into worked" — the whole process now folds
 * into a single honest summary row and expands back on click.
 *
 *   ◉ Working…                                   ← live: caption narrates
 *   ✓ Worked 5m 5s · 14 actions            ⌄     ← settled: folds to ONE row
 *   (expanded → the chronological process: thinking bars + tool timelines)
 *
 * Vocabulary (PRD1 Part C / task-activity): "Worked 5m 5s · 14 actions",
 * "+ N failed/cancelled" honesty suffixes, "Stopped after …" / "Failed
 * after …" for interrupted turns. Per-run counts and duration — when a
 * turn interleaves narration text between tool runs, each run keeps its
 * own summary (the text stays at its exact position between them).
 *
 * Fold semantics:
 *   - LIVE runs open (the user watches the process happen).
 *   - The live→settled transition folds the run into its summary ONCE.
 *   - The user's click is always sticky — a manual open stays open while
 *     the group grows (PRD1 §10); new events update labels in place.
 *   - An interactive approval card never hides behind the fold (pins open).
 *
 * The trigger is a plain row (role=button + keyboard activation, the
 * same proven anatomy ToolCallCard uses) — the disclosure ALWAYS opens.
 */
export interface WorkedProcessProps {
  message: ChatMessage;
  /** This run's flow items (thinking/tool) — drives counts + duration. */
  items: readonly FlowItem[];
  /** True while the whole assistant turn is still streaming. */
  turnLive: boolean;
  /** True when this run is the message's LAST process run. */
  isLastRun: boolean;
  /** Stable key (first item's part id). */
  runKey: string;
  /** The settled default: SIMPLE mode folds into the summary row; the
   *  TECHNICAL presentation keeps the detailed process open (PRD1 Part H
   *  — the fold stays available either way). */
  defaultOpen?: boolean;
  /** The process rows — thinking bars + tool timelines. */
  children: React.ReactNode;
}

/** Normalize a stamp (seconds or epoch-ms) to epoch-ms. */
function normMs(t: number | undefined): number | undefined {
  if (typeof t !== "number" || !Number.isFinite(t) || t <= 0) return undefined;
  return t < 1e11 ? Math.round(t * 1000) : Math.round(t);
}

/** True while a tool status is in flight. */
function toolLive(tc: ToolCall): boolean {
  return (
    tc.status === "pending" ||
    tc.status === "running" ||
    tc.status === "awaiting_approval"
  );
}

/** The run's honest span: first event start → last settle, from its own
 *  items' stamps (thinking round stamps + tool execution stamps). */
function runDurationMs(items: readonly FlowItem[]): number | null {
  let first: number | undefined;
  let last: number | undefined;
  const see = (raw: number | undefined, isStart: boolean) => {
    const t = normMs(raw);
    if (t === undefined) return;
    if (isStart && (first === undefined || t < first)) first = t;
    if (!isStart && (last === undefined || t > last)) last = t;
  };
  for (const it of items) {
    if (it.kind === "thinking") {
      see(it.startedAt, true);
      see(it.endedAt, false);
    } else if (it.kind === "tool") {
      see(it.toolCall.startedAt, true);
      see(it.toolCall.endedAt, false);
    }
  }
  if (first === undefined || last === undefined || last <= first) return null;
  return last - first;
}

/** Deduplicated real executions in this run (placeholder intentions and
 *  replayed duplicates never count — same rules as task-activity). */
function realCalls(items: readonly FlowItem[]): ToolCall[] {
  const seen = new Set<string>();
  const out: ToolCall[] = [];
  for (const it of items) {
    if (it.kind !== "tool") continue;
    const tc = it.toolCall;
    if (!tc || !tc.name || tc.name.startsWith("pending-")) continue;
    if (!tc.id || seen.has(tc.id)) continue;
    seen.add(tc.id);
    out.push(tc);
  }
  return out;
}

/** The run's settled summary — the same vocabulary the whole-task summary
 *  uses, scoped to THIS run's executions. */
function runSummary(
  message: ChatMessage,
  items: readonly FlowItem[],
): string {
  const calls = realCalls(items);
  const n = calls.length;
  const gen = message.generation;
  const durationMs = runDurationMs(items);
  const durationLabel =
    durationMs !== null ? formatWorkDuration(durationMs) : null;

  // Interrupted turns — the honest prefix vocabulary.
  if (gen?.stopped) {
    return `${durationLabel ? `Stopped after ${durationLabel}` : "Stopped"} · ${n} action${n === 1 ? "" : "s"}`;
  }
  if (gen?.failed) {
    return `${durationLabel ? `Failed after ${durationLabel}` : "Failed"} · ${n} action${n === 1 ? "" : "s"}`;
  }
  let label = durationLabel
    ? `Worked ${durationLabel} · ${n} action${n === 1 ? "" : "s"}`
    : `${n} action${n === 1 ? "" : "s"}`;
  const failed = calls.filter((c) => c.status === "error").length;
  const cancelled = calls.filter((c) => c.status === "cancelled").length;
  if (failed > 0) label += ` · ${failed} failed`;
  if (cancelled > 0) label += ` · ${cancelled} cancelled`;
  return label;
}

export const WorkedProcess = React.memo(function WorkedProcess({
  message,
  items,
  turnLive,
  isLastRun,
  runKey,
  defaultOpen = false,
  children,
}: WorkedProcessProps) {
  const calls = useMemo(() => realCalls(items), [items]);

  // LIVE: any in-flight tool in this run, or a run that ENDS with an open
  // thinking bar at the live edge (the tail of the turn while it streams).
  const lastItem = items[items.length - 1];
  const live =
    turnLive &&
    isLastRun &&
    (calls.some(toolLive) ||
      (lastItem?.kind === "thinking" && lastItem.open) ||
      lastItem === undefined);

  // Approval pin — an interactive approval card must never hide behind
  // the summary row.
  const approvalGated = calls.some((c) => c.status === "awaiting_approval");

  // AUTO-OPEN while live, AUTO-FOLD exactly once on settle; the user's
  // click is sticky in between (manualToggled blocks the auto transition).
  const [open, setOpen] = useState(live || approvalGated || defaultOpen);
  const manualToggled = useRef(false);
  const wasLive = useRef(live);
  React.useEffect(() => {
    if (wasLive.current && !live && !manualToggled.current) {
      setOpen(defaultOpen); // the ONE auto-fold on settle (technical stays open)
    }
    wasLive.current = live;
    if (live && !manualToggled.current) setOpen(true); // stay open while live
  }, [live, defaultOpen]);

  const toggle = useCallback(() => {
    manualToggled.current = true;
    setOpen((v) => !v);
  }, []);

  const failedGen =
    !live && (message.generation?.failed || message.generation?.stopped || false);

  const summary = live
    ? statusCaptionFor(message) ?? `Working · ${calls.length} action${calls.length === 1 ? "" : "s"}`
    : runSummary(message, items);

  const panelOpen = approvalGated || open;

  return (
    <div
      className="worked-process w-full"
      data-worked-process={runKey}
      data-worked-actions={calls.length}
      data-worked-live={live ? "true" : "false"}
    >
      <div
        role="button"
        tabIndex={0}
        aria-expanded={panelOpen}
        aria-label={`Work process — ${summary}`}
        onClick={toggle}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            toggle();
          }
        }}
        className="flex min-h-7 w-full cursor-pointer select-none items-center gap-2 rounded-lg px-1 py-1 text-left transition-colors hover:bg-accent/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
      >
        {live ? (
          <span
            className="bg-primary h-2 w-2 shrink-0 animate-pulse rounded-full"
            aria-hidden
          />
        ) : failedGen ? (
          <CircleAlert className="h-3.5 w-3.5 shrink-0 text-destructive" aria-hidden />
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
      <CollapsePanel
        open={panelOpen}
        unmountWhenClosed
        instant
        renderContent={() => <div className="space-y-0.5 pt-0.5">{children}</div>}
      />
    </div>
  );
});
