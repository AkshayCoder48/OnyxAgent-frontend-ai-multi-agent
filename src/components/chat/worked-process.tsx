"use client";

import React, { useCallback, useMemo, useState } from "react";
import { Check, ChevronRight, CircleAlert } from "lucide-react";
import type { ChatMessage, ToolCall } from "@/types";
import { cn } from "@/lib/utils";
import { CollapsePanel } from "@/components/assistant-ui/elements/surfaces";
import { statusCaptionFor } from "@/hooks/use-status-caption";
import { formatWorkDuration } from "./activity-bar";
import type { FlowItem } from "./activity-bar";

/**
 * WorkedProcess — the ONE message-level process summary bar (user directive
 * 2026-12-19: "'worked' should be a single bar only per message").
 *
 *   ◉ Working · 2 actions                          ← live: caption narrates
 *   ✓ Worked 5m 5s, 14 actions                ⌄    ← settled: ONE row
 *   (expanded → the full chronological process trace: every thinking row
 *    and every tool step — icon · verb · chip — across the WHOLE message)
 *
 * The tool groups themselves stay inline at their exact chronological
 * positions with "Ran …"-limited labels (never "Working"/"Worked" per
 * group); THIS bar is the only place the aggregate vocabulary lives.
 * Because the inline flow always carries the live process (thinking bars +
 * shimmering group labels), the trace starts COLLAPSED and only the user's
 * click opens it — no auto-open/auto-fold churn.
 *
 * Vocabulary (PRD1 Part C / task-activity): "Worked Xm Xs, N actions",
 * "+ N failed/cancelled" honesty suffixes, "Stopped after …" / "Failed
 * after …" for interrupted turns.
 */
export interface WorkedProcessProps {
  message: ChatMessage;
  /** The message's process items (thinking + tool) — drives counts + duration. */
  items: readonly FlowItem[];
  /** True while the whole assistant turn is still streaming. */
  turnLive: boolean;
  /** Stable key (message-scoped). */
  runKey: string;
  /** The flat process trace — thinking rows + TimelineStepRow rows. */
  children: React.ReactNode;
}

/** Normalize a stamp (seconds or epoch-ms) to epoch-ms. */
function normMs(t: number | undefined): number | undefined {
  if (typeof t !== "number" || !Number.isFinite(t) || t <= 0) return undefined;
  return t < 1e11 ? Math.round(t * 1000) : Math.round(t);
}

/** The message's honest span: first process event start → last settle. */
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

/** Deduplicated real executions in this message (placeholder intentions and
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

/** The message's settled summary — the whole turn's executions + duration. */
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
    ? `Worked ${durationLabel}, ${n} action${n === 1 ? "" : "s"}`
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
  runKey,
  children,
}: WorkedProcessProps) {
  const calls = useMemo(() => realCalls(items), [items]);

  // Message-level liveness: while the turn streams, the bar narrates. The
  // inline flow (thinking bars + shimmering "Ran …" groups) carries the
  // live process itself, so this bar never auto-opens.
  const live = turnLive;

  // The user's click is the ONLY thing that changes the fold (sticky).
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => {
    setOpen((v) => !v);
  }, []);

  const failedGen =
    !live && (message.generation?.failed || message.generation?.stopped || false);

  const summary = live
    ? statusCaptionFor(message) ?? `Working · ${calls.length} action${calls.length === 1 ? "" : "s"}`
    : runSummary(message, items);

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
        aria-expanded={open}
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
            open && "rotate-90",
          )}
          aria-hidden
        />
      </div>
      <CollapsePanel
        open={open}
        unmountWhenClosed
        instant
        renderContent={() => <div className="space-y-0.5 pt-0.5">{children}</div>}
      />
    </div>
  );
});
