"use client";

/**
 * MODERN TOOL FLOW — the Modern tool UI's message-level adapter.
 *
 * Walks ONE assistant message's chronological FlowItems and renders:
 *
 *   Worked 12s · 4 tool calls · 1 thought            ⌄   (AgentActivityTrace)
 *   ┌ trace rows └
 *
 *   Normal assistant text appears here.                      (ordinary bubble)
 *
 *   Worked 8s · 3 tool calls                              ⌄   (NEW section)
 *   ┌ trace rows └
 *
 *   …the final answer text.
 *
 * Grouping rules (PRD "Modern Tool UI" §6/§8 + "Correct Worked Grouping…"
 * §3.2, implemented on the SHARED event-processing layer —
 * ./trace-grouping.buildWorkedSections over ./worked-sections): consecutive
 * tool/thinking items share ONE Worked section; normal assistant text ends
 * the section and renders as a separate ordinary message bubble; any later
 * tool execution opens a NEW section at its true chronological position.
 * Never merged across turns, chronology preserved, no empty sections.
 *
 * THE FINAL PARENT WORKED COMPONENT (PRD §3.3–§3.7): once the execution has
 * GENUINELY finished (the real agent lifecycle — not a timeout, not UI
 * inactivity, not an individual tool result), and the execution produced
 * TWO OR MORE individual Worked sections, ONE additional parent Worked
 * component collapses the complete execution history: every individual
 * section AND every intervening normal assistant message, at their original
 * chronological order. The parent is a presentation-level wrapper built
 * from the same authoritative segments — the individual sections keep their
 * identities, expansion states and tool-specific rendering inside it, and
 * the normal messages stay normal messages. A single-section execution
 * NEVER gets a parent (the one Worked component is already sufficient), and
 * while the turn is live the sections render individually (the parent
 * appears only after completion).
 *
 * LIVE STREAMING: steps derive from the message parts store — the SSE
 * pipeline updates them in place, so every section updates as real
 * events arrive (no polling, no fake progress). A live section renders
 * OPEN with the running shimmer; settling auto-collapses it to the
 * summary row unless the user toggled it manually. Stable React keys
 * keep sections/rows mounted across updates (no remount jank, preserved
 * expanded/collapsed step drawers).
 */

import React, { useEffect, useMemo, useState } from "react";
import type { ChatMessage } from "@/types";
import type { FlowItem } from "../activity-bar";
import {
  buildWorkedSections,
  formatTraceMs,
  type TraceStep,
  type WorkedSegment,
} from "./trace-grouping";
import { AgentActivityTrace } from "./agent-trace";
import { ChevronIcon, SummaryCheckListIcon } from "./trace-icons";
import { IconCell } from "../icon-cell";

export interface ModernToolFlowProps {
  message: ChatMessage;
  /** ALL of the message's chronological flow items (process + answers). */
  items: readonly FlowItem[];
  /** True while the whole assistant turn is still streaming. */
  turnLive: boolean;
  /** Renders a text segment as the caller's ordinary assistant bubble
   *  (keeps TextBubble's streaming cursor, sanitization, sources, GenUI). */
  renderText: (it: Extract<FlowItem, { kind: "text" }>) => React.ReactNode;
}

/** A ticking wall-clock seconds counter for a live section (display
 *  only — real elapsed time from the section's own start stamp, never
 *  a simulated duration). Inactive sections report undefined (the
 *  consumer only reads the value while running).
 *
 *  BACKGROUND-TAB HYGIENE (PRD §7): a hidden tab gets its timers
 *  throttled to ~1/minute, so a 1s ticker there burns wake-up budget
 *  without ever painting. The interval PAUSES while the tab is hidden
 *  and restarts on the visibility return — the value recomputes from
 *  Date.now(), so the seconds are correct the instant the tab is back
 *  (never a stale frozen count). */
function useRunningSeconds(
  active: boolean,
  startedAt: number | undefined,
): number | undefined {
  const [seconds, setSeconds] = useState<number | undefined>(undefined);
  const [tabVisible, setTabVisible] = useState(true);
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVis = () => setTabVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVis);
    onVis();
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);
  useEffect(() => {
    if (!active || !tabVisible) return;
    const anchor = startedAt ?? Date.now();
    const tick = () =>
      setSeconds(Math.max(0, Math.round((Date.now() - anchor) / 1000)));
    tick();
    const t = window.setInterval(tick, 1000);
    return () => window.clearInterval(t);
  }, [active, startedAt, tabVisible]);
  return active ? seconds : undefined;
}

/** ONE Worked section — the trace plus its live/settle expansion state. */
const WorkedSection = React.memo(function WorkedSection({
  steps,
  workedMs,
  thoughtMs,
  isRunning,
  startedAt,
  turnLive,
  fallbackWorkedMs,
}: {
  steps: TraceStep[];
  workedMs: number | null;
  thoughtMs: number | null;
  /** EFFECTIVE section liveness — the flow computes it from the shared
   *  grouping (a live step OR the live tail of a still-streaming turn,
   *  see ModernToolFlow) so the section stays "Working" for its ENTIRE
   *  actual execution lifecycle: an individual tool result NEVER settles
   *  the section, and the blue orb + "Working" summary swap to the
   *  checklist + "Worked" ONLY at genuine completion. */
  isRunning: boolean;
  startedAt: number | undefined;
  turnLive: boolean;
  fallbackWorkedMs: number | null;
}) {
  // LIVE-OPEN / SETTLE-COLLAPSE, derived (no effect): null = follow the
  // live state (open while running, collapsed when settled); the user's
  // manual toggle always wins and survives the live/settle transitions.
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const open = manualOpen ?? isRunning;

  const runningSeconds = useRunningSeconds(isRunning, startedAt);

  const workedSeconds = Math.max(
    0,
    Math.round((workedMs ?? fallbackWorkedMs ?? 0) / 1000),
  );

  const trailingSummaryText =
    !isRunning && thoughtMs !== null && thoughtMs > 0
      ? `Thought for ${formatTraceMs(thoughtMs)}`
      : "";

  return (
    <AgentActivityTrace
      steps={steps}
      workedSeconds={workedSeconds}
      trailingSummaryText={trailingSummaryText}
      expanded={open}
      onExpandedChange={(next) => setManualOpen(next)}
      isRunning={isRunning && turnLive}
      runningSeconds={runningSeconds}
    />
  );
});

// ── The final parent Worked component (PRD §3.3–§3.7) ──────────────────────

/** Real, non-fabricated metrics for the completed execution. */
interface ParentMetrics {
  /** Total execution duration (ms) — the turn's generation duration,
   *  else the real stamp span across every section. */
  totalMs: number | null;
  totalTools: number;
  totalThoughts: number;
  sections: number;
  distinctTools: number;
  /** Normal assistant messages INSIDE the parent (the intervening ones). */
  messages: number;
  succeeded: number;
  failed: number;
}

function parentMetricsFor(
  parentSegments: readonly WorkedSegment[],
  message: ChatMessage,
): ParentMetrics {
  let totalTools = 0;
  let totalThoughts = 0;
  let succeeded = 0;
  let failed = 0;
  let sections = 0;
  let messages = 0;
  const toolNames = new Set<string>();
  let firstStart: number | undefined;
  let lastEnd: number | undefined;
  for (const seg of parentSegments) {
    if (seg.kind === "text") {
      messages++;
      continue;
    }
    sections++;
    if (seg.startedAt !== undefined) {
      if (firstStart === undefined || seg.startedAt < firstStart) firstStart = seg.startedAt;
    }
    if (seg.endedAt !== undefined) {
      if (lastEnd === undefined || seg.endedAt > lastEnd) lastEnd = seg.endedAt;
    }
    for (const step of seg.steps) {
      if (step.type === "thought") {
        totalThoughts++;
      } else {
        totalTools++;
        if (step.toolName) toolNames.add(step.toolName);
        if (step.status === "failed") failed++;
        else if (step.status === "completed") succeeded++;
      }
    }
  }
  const spanMs =
    firstStart !== undefined && lastEnd !== undefined && lastEnd > firstStart
      ? lastEnd - firstStart
      : null;
  const genMs = message.generation?.durationMs;
  const totalMs =
    typeof genMs === "number" && Number.isFinite(genMs) && genMs >= 0
      ? genMs
      : spanMs;
  return {
    totalMs,
    totalTools,
    totalThoughts,
    sections,
    distinctTools: toolNames.size,
    messages,
    succeeded,
    failed,
  };
}

/**
 * The final parent — a presentation-level wrapper in the SAME Modern visual
 * language (summary-row header + grid-accordion disclosure). It references
 * the ORIGINAL chronological segments: the individual Worked sections render
 * inside it (identities, expansion behaviour and tool-specific visuals all
 * intact) with the intervening normal assistant messages between them, in
 * their exact original positions. Collapsed, the complete execution history
 * is one summary row; expanded, every child is there — nothing is
 * reconstructed, duplicated or reclassified. The aggregation is a pure
 * derivation from the segments, so re-processing a completed execution is
 * idempotent (never a duplicate parent or child).
 */
function ParentWorkedSection({
  metrics,
  children,
}: {
  metrics: ParentMetrics;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);

  const toolLabel =
    metrics.totalTools === 1 ? "1 tool call" : `${metrics.totalTools} tool calls`;
  const thoughtLabel =
    metrics.totalThoughts === 1 ? "1 thought" : `${metrics.totalThoughts} thoughts`;
  const sectionLabel =
    metrics.sections === 1 ? "1 section" : `${metrics.sections} sections`;

  const summaryParts: string[] = [];
  if (metrics.totalMs !== null && metrics.totalMs > 0) {
    summaryParts.push(`Worked ${formatTraceMs(metrics.totalMs)}`);
  }
  summaryParts.push(toolLabel, thoughtLabel, sectionLabel);

  // The expanded metrics strip — REAL execution metadata only, and only
  // what is reliably known (never fabricated, never padded).
  const metaParts: string[] = [];
  if (metrics.distinctTools > 0) {
    metaParts.push(
      `${metrics.distinctTools} tool${metrics.distinctTools === 1 ? "" : "s"} used`,
    );
  }
  if (metrics.messages > 0) {
    metaParts.push(`${metrics.messages} message${metrics.messages === 1 ? "" : "s"}`);
  }
  if (metrics.succeeded > 0) {
    metaParts.push(`${metrics.succeeded} succeeded`);
  }
  if (metrics.failed > 0) {
    metaParts.push(`${metrics.failed} failed`);
  }

  return (
    <div className="w-full select-none">
      {/* The parent summary header — the SAME structure as the section
          summary rows (icon column + summary text + chevron). */}
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-label={summaryParts.join(" · ")}
        className="group flex w-full items-stretch text-left rounded-md px-1 -mx-1 transition-colors hover:bg-[var(--trace-row-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 cursor-pointer"
      >
        <div className="w-5 shrink-0 flex flex-col items-center mr-2.5">
          <div
            className="h-[26px] flex items-center justify-center transition-colors"
            style={{ color: "var(--trace-muted)" }}
          >
            <IconCell name="summary-checklist">
              <SummaryCheckListIcon className="w-[17px] h-[17px]" />
            </IconCell>
          </div>
          {open && <div className="w-[1.25px] h-[5px] bg-[var(--trace-rail)] mt-[1px]" />}
        </div>
        <div className="flex flex-1 min-w-0 items-center justify-between h-[26px] gap-2">
          <span
            className="truncate text-[14.5px] leading-[20px] font-normal tracking-[-0.005em]"
            style={{ color: "var(--trace-summary)" }}
          >
            {summaryParts.join(" · ")}
          </span>
          <span
            className="shrink-0 flex items-center justify-center transition-colors group-hover:text-[var(--trace-body)]"
            style={{ color: "var(--trace-muted)" }}
          >
            <ChevronIcon expanded={open} className="w-[14px] h-[14px]" />
          </span>
        </div>
      </button>

      {/* The complete execution history — every individual Worked section
          and every intervening normal assistant message, at their original
          chronological positions. */}
      <div className="trace-accordion" data-open={open}>
        <div className="trace-accordion-inner">
          {metaParts.length > 0 ? (
            <div
              className="px-1 pb-2.5 pt-1 text-[11px] font-medium tracking-wider uppercase"
              style={{ color: "var(--trace-label)" }}
            >
              {metaParts.join(" · ")}
            </div>
          ) : null}
          {children}
        </div>
      </div>
    </div>
  );
}

// ── The flow ────────────────────────────────────────────────────────────────

export const ModernToolFlow = React.memo(function ModernToolFlow({
  message,
  items,
  turnLive,
  renderText,
}: ModernToolFlowProps) {
  // The Worked-section segmentation — memoized on the items array (the
  // store allocates a new array only when this message actually
  // changed), so settled messages derive once and live re-derivations
  // ride the SSE flush cadence.
  const segments = useMemo(() => buildWorkedSections(items), [items]);
  const workedCount = useMemo(
    () => segments.filter((s) => s.kind === "worked").length,
    [segments],
  );

  // THE LIVE TAIL (Work Lifecycle PRD §3): a worked section stays
  // "Working" for its ENTIRE actual execution lifecycle — an individual
  // tool-call result NEVER settles the section, and the between-tools
  // gap (thinking after a tool returned, before the next event arrives)
  // is still genuine ongoing execution. The segment the turn can still
  // grow (the LAST segment, while the whole turn streams) therefore
  // keeps its Working state — the blue orb stays, the summary says
  // "Working Ns" — until the real agent lifecycle ends the turn. A
  // section that normal assistant text already INTERRUPTED is closed by
  // that interruption (it can never grow again), so only the tail gets
  // the extension. This also keeps multiple independent work processes
  // honest: finished sections settle on their own stamps; the tail
  // follows the turn.
  const lastWorkedIndex = useMemo(() => {
    let idx = -1;
    segments.forEach((s, i) => {
      if (s.kind === "worked") idx = i;
    });
    return idx;
  }, [segments]);
  const isLiveTail = (index: number): boolean =>
    turnLive && index === segments.length - 1 && index === lastWorkedIndex;

  // Whole-message fallback span when a section itself has no stamps.
  const messageSpanMs = message.generation?.durationMs ?? null;

  if (segments.length === 0) return null;

  const renderSegment = (seg: WorkedSegment, index: number) =>
    seg.kind === "text" ? (
      <React.Fragment key={seg.partId}>{renderText(seg)}</React.Fragment>
    ) : (
      <WorkedSection
        key={seg.id}
        steps={seg.steps}
        workedMs={seg.workedMs}
        thoughtMs={seg.thoughtMs}
        isRunning={seg.isRunning || isLiveTail(index)}
        startedAt={seg.startedAt}
        turnLive={turnLive}
        fallbackWorkedMs={messageSpanMs}
      />
    );

  // §3.3–§3.5: after GENUINE completion (turnLive false — the real agent
  // lifecycle: streaming done, no live tools, hydration finished), an
  // execution with TWO OR MORE individual Worked sections gets ONE final
  // parent that collapses the complete history. A single-section execution
  // keeps its existing Worked component as is — no redundant wrapper.
  if (!turnLive && workedCount >= 2) {
    let firstWorked = -1;
    let lastWorked = -1;
    segments.forEach((seg, i) => {
      if (seg.kind === "worked") {
        if (firstWorked === -1) firstWorked = i;
        lastWorked = i;
      }
    });
    // Leading normal messages (before the first section) and the trailing
    // answer (after the last section) stay OUTSIDE the parent — the parent
    // contains the sections and the INTERVENING messages (PRD §3.3/#10).
    const parentSegments = segments.slice(firstWorked, lastWorked + 1);
    const leading = segments.slice(0, firstWorked);
    const trailing = segments.slice(lastWorked + 1);
    const metrics = parentMetricsFor(parentSegments, message);
    return (
      <>
        {leading.map((seg, i) => renderSegment(seg, i))}
        <ParentWorkedSection metrics={metrics}>
          {parentSegments.map((seg, i) => renderSegment(seg, firstWorked + i))}
        </ParentWorkedSection>
        {trailing.map((seg, i) => renderSegment(seg, lastWorked + 1 + i))}
      </>
    );
  }

  // Live turn OR a single/zero-section execution: the individual Worked
  // sections and the normal messages render directly (no parent).
  return <>{segments.map((seg, i) => renderSegment(seg, i))}</>;
});
