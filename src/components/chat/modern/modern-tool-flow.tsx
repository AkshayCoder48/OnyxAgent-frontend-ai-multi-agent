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
 * Grouping rules (PRD "Modern Tool UI" §6/§8, implemented in
 * ./trace-grouping.buildWorkedSections): consecutive tool/thinking
 * items share ONE Worked section; normal assistant text ends the
 * section and renders as a separate ordinary message bubble; any later
 * tool execution opens a NEW section at its true chronological
 * position. Never merged across turns, chronology preserved, no empty
 * sections.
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
} from "./trace-grouping";
import { AgentActivityTrace } from "./agent-trace";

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
 *  consumer only reads the value while running). */
function useRunningSeconds(
  active: boolean,
  startedAt: number | undefined,
): number | undefined {
  const [seconds, setSeconds] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (!active) return;
    const anchor = startedAt ?? Date.now();
    const t = window.setInterval(() => {
      setSeconds(Math.max(0, Math.round((Date.now() - anchor) / 1000)));
    }, 1000);
    return () => window.clearInterval(t);
  }, [active, startedAt]);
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

  // Whole-message fallback span when a section itself has no stamps.
  const messageSpanMs = message.generation?.durationMs ?? null;

  if (segments.length === 0) return null;

  return (
    <>
      {segments.map((seg) =>
        seg.kind === "text" ? (
          <React.Fragment key={seg.partId}>{renderText(seg)}</React.Fragment>
        ) : (
          <WorkedSection
            key={seg.id}
            steps={seg.steps}
            workedMs={seg.workedMs}
            thoughtMs={seg.thoughtMs}
            isRunning={seg.isRunning}
            startedAt={seg.startedAt}
            turnLive={turnLive}
            fallbackWorkedMs={messageSpanMs}
          />
        ),
      )}
    </>
  );
});
