"use client";

import React, { useMemo, useState } from "react";
import type { LucideIcon, LucideProps } from "lucide-react";
import type { ToolCall } from "@/types";
import {
  ToolTimeline,
  type TimelineStep,
} from "@/components/assistant-ui/elements/tool-timeline";
import { CollapsePanel } from "@/components/assistant-ui/elements/surfaces";
import { useVirtualList } from "./list-virtualizer";
import { ToolIcon } from "./tool-icons";
import { ToolCallCard } from "./tool-call-card";
import { stackSummaryLabel } from "@/lib/tool-stack-summaries";
import { timelineStepFor } from "@/lib/agent-tool-steps";
import { isLiveToolStatus } from "@/lib/chat/tool-run-utils";

/**
 * ToolRunTimeline — ONE official assistant-ui ToolTimeline per run of
 * CONSECUTIVE tool calls (MASTER PRD Parts 2–3).
 *
 *   A LONE call (user directive 2026-12-19, round 3: "remove the group
 *   bar for single tool calls and make the tool call itself collapsible
 *   so we can see the arguments") renders as ITSELF — the ToolCallCard
 *   row, whose own disclosure expands to the tool's arguments, output,
 *   duration and honest failure state. No "Ran …" group bar, and never
 *   a second duplicate card — exactly ONE presentation per lone call
 *   (the double-card fix).
 *
 *   [ Ran 2 commands ⌄ ]                       ← several aggregate to counts
 *   (expanded) → the official step trace (icon · verb · chip, stable ids),
 *                then every individual execution in CHRONOLOGICAL order as
 *                the SAME ToolCallCard rows the chat always used — full
 *                inspection (inputs, outputs, errors, duration, previews)
 *                is preserved per execution (MASTER PRD Part 8, PRD1 §5).
 *
 * Rules implemented here:
 *   - The OFFICIAL registry component renders the disclosure — never a
 *     look-alike reimplementation.
 *   - stats={[]} (MASTER PRD §4): the file-change statistics row is
 *     disabled; it renders nothing at all (the component's own guard).
 *   - Stable identities: every step's id IS its tool_call_id (§5).
 *   - PREMIUM ICONS resolve by the EFFECTIVE TOOL NAME + args (never the
 *     verb) — every step shows its real category SVG, animated only while
 *     that execution actually runs.
 *   - streaming: native shimmer on the label + the latest step — no
 *     "Working/Worked" vocabulary on tool groups (user directive
 *     2026-12-19); the message-level "Worked …" bar owns that summary.
 *   - The user's fold preference persists while the group grows (new
 *     events update counts in place, never reopen the fold — PRD1 §10);
 *     an interactive approval card pins the group open.
 */

// ── premium icon adapters ───────────────────────────────────────────────────

/**
 * Adapter: a LucideIcon-compatible component rendering the premium custom
 * SVG (PRD1 Part D / PRD2 Part B) for one step. The official ToolTimeline
 * renders <Icon className="size-3.5">, so the adapter accepts Lucide props
 * and forwards the className. The icon animates ONLY while its execution
 * actually runs (§8). Component identity is stabilized by the surrounding
 * `steps` useMemo (same records → same array → same adapters), so no
 * module-level cache is needed (a cache keyed only by name would leak one
 * call's `args` into every other call of the same tool).
 *
 * EXPORTED for the message-level process trace (the "Worked Xm Xs, N
 * actions" disclosure) — the trace rows reuse the exact same premium icons.
 */
export function premiumStepIcon(
  name: string,
  args: Record<string, unknown> | null | undefined,
  running: boolean,
): LucideIcon {
  const Icon = (props: LucideProps) => (
    <ToolIcon
      name={name}
      args={args}
      running={running}
      size={14}
      className={props.className}
      aria-label={props["aria-label"]}
    />
  );
  Icon.displayName = `ToolStepIcon(${name}${running ? ",running" : ""})`;
  return Icon as unknown as LucideIcon;
}

// ── the virtualized detail layer ────────────────────────────────────────────

/** The chronological detail rows — every individual execution as the
 *  existing ToolCallCard (full inspection). Viewport-virtualized so a
 *  50-execution group stays smooth (PRD1 §25 / MASTER PRD Part 12). */
function GroupExecutionList({
  records,
  turnId,
}: {
  records: readonly { toolCallId: string; toolCall: ToolCall }[];
  turnId: string | null;
}) {
  const listRef = React.useRef<HTMLDivElement>(null);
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
          data-tool-run-execution={r.toolCallId}
        >
          <ToolCallCard toolCall={r.toolCall} turnId={turnId} />
        </div>,
      );
    }
  }

  return (
    <div ref={listRef} className="space-y-0 pt-1">
      {topPad > 0 && <div aria-hidden="true" style={{ height: topPad }} />}
      {rows}
      {bottomPad > 0 && <div aria-hidden="true" style={{ height: bottomPad }} />}
    </div>
  );
}

// ── the component ───────────────────────────────────────────────────────────

export interface ToolRunTimelineProps {
  /** The run's tool calls, in execution order. A run of ONE real call
   *  renders as the self-collapsible ToolCallCard (no group bar); a run
   *  of ≥ 2 renders as the official ToolTimeline disclosure. */
  calls: readonly ToolCall[];
  /** True while the whole assistant turn is still streaming. */
  turnLive: boolean;
  /** True when this group is the message's LAST tool group — it stays
   *  active (shimmer) until the turn settles. */
  isLastGroup: boolean;
  /** Stable React key for the group (first part id). */
  groupKey: string;
  turnId?: string | null;
}

export const ToolRunTimeline = React.memo(function ToolRunTimeline({
  calls,
  turnLive,
  isLastGroup,
  groupKey,
  turnId = null,
}: ToolRunTimelineProps) {
  // §10 fold semantics: only the user's click (or the approval pin) changes
  // the fold — new events update counts/labels in place and never reopen.
  const [open, setOpen] = useState(false);

  // Deduplicate by tool_call_id and drop pre-emit placeholders (PRD1 §7:
  // model-generated intentions that were never dispatched never count).
  const records = useMemo(() => {
    const seen = new Set<string>();
    const out: { toolCallId: string; toolCall: ToolCall }[] = [];
    for (const c of calls) {
      if (!c || !c.name || c.name.startsWith("pending-")) continue;
      if (!c.id || seen.has(c.id)) continue;
      seen.add(c.id);
      out.push({ toolCallId: c.id, toolCall: c });
    }
    return out;
  }, [calls]);

  // The official steps: stable id (tool_call_id) + verb/chip from the
  // centralized registry + the premium per-category icon resolved by the
  // EFFECTIVE TOOL NAME (never the verb — the verb is not a tool name and
  // would collapse every step onto the generic fallback).
  const steps: TimelineStep[] = useMemo(
    () =>
      records.map((r) => {
        const step = timelineStepFor(r.toolCall);
        return {
          ...step,
          icon: premiumStepIcon(
            r.toolCall.name,
            (r.toolCall.args ?? undefined) as Record<string, unknown> | undefined,
            isLiveToolStatus(r.toolCall.status),
          ),
        };
      }),
    [records],
  );

  const groupLive = useMemo(
    () => records.some((r) => isLiveToolStatus(r.toolCall.status)),
    [records],
  );
  // Native shimmer while the group is executing, or while the turn is live
  // and this is the last group (it may still grow).
  const streaming = groupLive || (turnLive && isLastGroup);

  // ONE vocabulary for every run (user directive 2026-12-19): groups are
  // LIMITED to "Ran …" labels — a single command shows its preview, a
  // single tool names itself, several aggregate to counts. The live state
  // rides the native shimmer, never a "Working/Worked" caption here (the
  // message-level "Worked …" bar owns that summary).
  // Real names, never "Ran N tools" (user report 2026-12-19): the group
  // bar uses the per-tool aggregation ("Fetched 2 Pages · Created 3 Files"),
  // exactly like the technical-mode ToolStackGroup summary.
  const failedCount = records.filter((r) => r.toolCall.status === "error").length;
  const restingLabel =
    stackSummaryLabel(records.map((r) => r.toolCall)) +
    (failedCount > 0 ? ` · ${failedCount} failed` : "");
  const activeLabel = restingLabel;

  // Approval pin: an interactive approval card must never hide behind a
  // collapsed timeline.
  const approvalGated = records.some(
    (r) => r.toolCall.status === "awaiting_approval",
  );
  const panelOpen = approvalGated || open;

  // Hooks stay above this line — a group with no real executions renders
  // nothing (placeholder-only runs never counted).
  if (records.length === 0) return null;

  // ── THE LONE CALL (user directive 2026-12-19, round 3) ────────────────
  // No "Ran …" group bar and never a second copy: the call renders ONCE,
  // as the ToolCallCard row that is itself collapsible — its own
  // disclosure carries the tool's arguments, output, duration and honest
  // failure state (the double-card fix: one call, one presentation).
  if (records.length === 1) {
    const single = records[0]!;
    return (
      <div
        className="w-full"
        data-tool-run-timeline={groupKey}
        data-tool-run-count={records.length}
        data-tool-run-single="true"
      >
        <ToolCallCard toolCall={single.toolCall} turnId={turnId} />
      </div>
    );
  }

  return (
    <div
      className="w-full"
      data-tool-run-timeline={groupKey}
      data-tool-run-count={records.length}
    >
      {/* THE official assistant-ui ToolTimeline (the real registry component,
          stats disabled — no file-statistics UI ever renders). */}
      <ToolTimeline
        steps={steps}
        visibleSteps={0}
        streaming={streaming}
        open={panelOpen}
        onOpenChange={setOpen}
        restingLabel={restingLabel}
        activeLabel={activeLabel}
        stats={[]}
        className="max-w-none"
      />
      {/* The chronological detail layer — every execution, individually
          inspectable, behind the same fold. */}
      <CollapsePanel
        open={panelOpen}
        unmountWhenClosed
        instant
        renderContent={() => <GroupExecutionList records={records} turnId={turnId} />}
      />
    </div>
  );
});
