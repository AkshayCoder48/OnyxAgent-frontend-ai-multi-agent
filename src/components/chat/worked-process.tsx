"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronRight, CircleAlert } from "lucide-react";
import type { ChatMessage, ToolCall } from "@/types";
import { cn } from "@/lib/utils";
import { CollapsePanel } from "@/components/assistant-ui/elements/surfaces";
import { formatWorkDuration, type FlowItem } from "./activity-bar";

/**
 * WorkedProcess — the ONE message-level process disclosure.
 *
 *   ◉ Working · 2 actions                          ← live: caption narrates
 *   ✓ Worked 5m 5s, 14 actions                ⌄    ← settled: ONE summary row
 *
 * COLLAPSED (the settled default) the whole message reads as exactly the
 * summary bar + the trailing ANSWER text below it (user directive
 * 2026-12-19, round 3: "the full worked tab should collapse ALL the
 * normal text, thinking text and tool calls — only the summary and the
 * final answer stay visible"). The disclosure carries the ENTIRE
 * chronological process — narration text bubbles, thinking bars, tool
 * groups — at each item's exact generated position, so expanding it
 * replays the full work trace.
 *
 * Fold semantics:
 *   - LIVE turns auto-OPEN the disclosure (the process stays visible
 *     while the agent works — the live narration contract); SETTLING
 *     auto-collapses it back to the summary row.
 *   - The user's click is always honored between those transitions (a
 *     manual collapse mid-stream is never re-opened by the stream, and
 *     a manual open on a settled message stays open).
 *   - An interactive approval gate PINS the disclosure open — the
 *     approval card must never hide behind the fold.
 *
 * Vocabulary (PRD1 Part C / task-activity): "Worked Xm Xs, N actions",
 * "+ N failed/cancelled" honesty suffixes, "Stopped after …" / "Failed
 * after …" for interrupted turns.
 */
export interface WorkedProcessProps {
  message: ChatMessage;
  /** The message's PROCESS items (thinking + tool + narration text) —
   *  drives the counts, the duration and the approval pin. The trailing
   *  answer text is NOT part of this set (it renders outside the bar). */
  items: readonly FlowItem[];
  /** True while the whole assistant turn is still streaming. */
  turnLive: boolean;
  /** Stable key (message-scoped). */
  runKey: string;
  /** The full chronological process — text bubbles, thinking bars and
   *  tool groups, rendered inside the disclosure. */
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
  // UI-STABILIZATION PRD §12.3: ONE duration source for every surface on a
  // message — generation.durationMs when the turn stamped it (the SAME
  // value the message footer chip shows), else the first→last span over
  // the thinking/tool stamps. The old header used ONLY the span while the
  // footer preferred durationMs, so the pair read "Worked 2m 32s" vs
  // "2m 35s" on the same turn.
  const durationMs = gen?.durationMs ?? runDurationMs(items);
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

  // ── LIVE AUTO-OPEN / SETTLE AUTO-COLLAPSE ───────────────────────────
  // While the turn is live the process stays VISIBLE (the agent's work
  // narrates itself in real time — the live contract); the moment the
  // turn settles, everything folds back into the ONE summary row. The
  // user's click is sticky in between transitions: a manual collapse
  // mid-stream is never re-opened by the stream, and a manual open on a
  // settled message is never re-closed.
  const [open, setOpen] = useState(turnLive);
  const wasLiveRef = useRef(turnLive);
  useEffect(() => {
    if (turnLive === wasLiveRef.current) return;
    wasLiveRef.current = turnLive;
    setOpen(turnLive);
  }, [turnLive]);
  const toggle = useCallback(() => {
    setOpen((v) => !v);
  }, []);

  // An interactive approval card must never hide behind the fold.
  const approvalGated = useMemo(
    () =>
      items.some(
        (it) => it.kind === "tool" && it.toolCall?.status === "awaiting_approval",
      ),
    [items],
  );
  const live = turnLive;
  const panelOpen = live || approvalGated || open;

  const failedGen =
    !live && (message.generation?.failed || message.generation?.stopped || false);

  const summary = runSummary(message, items);

  // ── LIVE: NO HEADER AT ALL (user directive 2026-12-30, screenshot
  // IMG_20261230_103620: "remove that orb and working bar") — the process
  // body streams EXPANDED with NO orb, NO "Working…" pill. The live
  // activity rows (shimmering tool labels, the ThinkingBar's own
  // "Thinking" label) narrate the work; the "Worked Xm Xs" summary row
  // appears once the turn SETTLES. Same rhythm as the settled body.
  if (live) {
    return (
      <div
        className="worked-process w-full"
        data-worked-process={runKey}
        data-worked-actions={calls.length}
        data-worked-live="true"
      >
        <div className="space-y-2 pt-0.5">{children}</div>
      </div>
    );
  }

  // ── SETTLED: the "Worked Xm Xs, N actions" summary disclosure ──────
  return (
    <div
      className="worked-process w-full"
      data-worked-process={runKey}
      data-worked-actions={calls.length}
      data-worked-live="false"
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
        className="flex min-h-9 w-full cursor-pointer select-none items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
      >
        {failedGen ? (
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
        {/* Disclosure affordance (user directive 2026-12-24: the row itself
            is a FLAT summary line — no card rectangle behind it; only the
            chevron keeps its small chip so the row still reads as
            expandable). */}
        <span
          className={cn(
            "bg-background/70 ml-auto flex size-5 shrink-0 items-center justify-center rounded-full border border-border",
          )}
        >
          <ChevronRight
            className={cn(
              "text-muted-foreground/80 h-3 w-3 transition-transform duration-200 ease-out",
              panelOpen && "rotate-90",
            )}
            aria-hidden
          />
        </span>
      </div>
      <CollapsePanel
        open={panelOpen}
        unmountWhenClosed
        instant
        renderContent={() => (
          // SPACING RHYTHM (2026-12-30 fix pass): space-y-2 + pt-2 matches
          // the ToolTimeline disclosure's gap-2/pt-2 exactly — the whole
          // stack (summary bar, thinking bars, tool groups) shares ONE
          // vertical rhythm in both UI variants.
          <div className="space-y-2 pt-2">{children}</div>
        )}
      />
    </div>
  );
});
