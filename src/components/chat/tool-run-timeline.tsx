"use client";

import React, { useMemo } from "react";
import type { LucideIcon, LucideProps } from "lucide-react";
import type { ToolCall } from "@/types";
import {
  ToolTimeline,
  type TimelineStep,
} from "@/components/assistant-ui/elements/tool-timeline";
import { ToolIcon } from "./tool-icons";
import { ToolCallCard } from "./tool-call-card";
import { stackSummaryLabel } from "@/lib/tool-stack-summaries";
import { timelineStepFor } from "@/lib/agent-tool-steps";
import { isLiveToolStatus } from "@/lib/chat/tool-run-utils";
import { useActivityExpansion } from "@/stores/activity-expansion-store";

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

// ── the component ───────────────────────────────────────────────────────────

/**
 * Shared expansion wiring for ONE tool group (§5B/§5C/§5D) — a thin
 * adapter over the shared machine:
 *   active    — any call in the group is executing (rising edge opens the
 *               group; settling folds it back),
 *   growthKey — the ordered tool-call identity string; a genuinely NEW
 *               call changes it → one forced expansion. Status or result
 *               updates on EXISTING calls never re-trigger.
 */
function useToolGroupExpansion(
  groupKey: string,
  calls: readonly ToolCall[],
): [boolean, (open: boolean) => void] {
  const growthKey = useMemo(
    () => calls.map((c) => c.id ?? c.name).join("|"),
    [calls],
  );
  const active = useMemo(
    () => calls.some((c) => isLiveToolStatus(c.status)),
    [calls],
  );
  const { open, setOpen } = useActivityExpansion(groupKey, { active, growthKey });
  return [open, setOpen];
}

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
  // THE ONE SHARED EXPANSION MACHINE (Critical PRD 2026-12-30 §5B/§5C/§5D)
  // — replaces this group's previous LOCAL useState fold, so every tool UI
  // (ThinkingBar, groups, both card modes, Worked panels) reads the SAME
  // remote state: a call starting execution opens the group; each
  // genuinely NEW call (identity signature) forces ONE expansion —
  // repeated re-renders/status updates never re-trigger; a manual
  // collapse is ALWAYS sticky (stream events never reopen it); settling
  // folds the auto-open back.

  // Deduplicate by tool_call_id and drop pre-emit placeholders (PRD1 §7:
  // model-generated intentions that were never dispatched never count).
  const records = useMemo(() => {
    const seen = new Set<string>();
    const out: { toolCallId: string; toolCall: ToolCall }[] = [];
    let anonIdx = 0;
    for (const c of calls) {
      if (!c || !c.name || c.name.startsWith("pending-")) continue;
      // id-less calls stay VISIBLE (a per-index fallback key) — dropping
      // them here hid steps the technical mode rendered, and the ids some
      // gateways issue are NOT unique anyway (2026-12-21 bug-hunt).
      const key = c.id ?? `anon-${anonIdx++}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ toolCallId: key, toolCall: c });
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
          // The step row expands into the call's FULL presentation —
          // args, output and every specialized renderer (the "we can't
          // expand them inside grouped ones" fix, 2026-12-19).
          detail: (
            <ToolCallCard toolCall={r.toolCall} turnId={turnId} embedded />
          ),
        };
      }),
    [records],
  );

  const groupLive = useMemo(
    () => records.some((r) => isLiveToolStatus(r.toolCall.status)),
    [records],
  );
  // Transition-driven auto-open/auto-fold (render-time adjustment — same
  const [open, setOpen] = useToolGroupExpansion(groupKey, calls);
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
  // LIVE GERUND LABEL (2026-12-19 directive: a group still executing says
  // "Running 2 Commands…", never the settled past "Ran 2 Commands").
  const activeLabel = streaming
    ? stackSummaryLabel(records.map((r) => r.toolCall), { live: true }) +
      (failedCount > 0 ? ` · ${failedCount} failed` : "")
    : restingLabel;

  // The group glyph = the most-used tool's own SVG (2026-12-19): a run of
  // fetches shows the globe, a file batch the file glyph — the bar reads
  // as what the run was actually about.
  const groupIcon = useMemo(() => {
    const counts = new Map<string, { n: number; call: ToolCall }>();
    for (const r of records) {
      const cur = counts.get(r.toolCall.name);
      if (cur) cur.n += 1;
      else counts.set(r.toolCall.name, { n: 1, call: r.toolCall });
    }
    let best: { n: number; call: ToolCall } | null = null;
    for (const v of counts.values()) if (!best || v.n > best.n) best = v;
    return best
      ? premiumStepIcon(
          best.call.name,
          (best.call.args ?? undefined) as Record<string, unknown> | undefined,
          false,
        )
      : undefined;
  }, [records]);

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

  // APPROVAL PIN (interactive gate): a run paused at the approval gate
  // must show its interactive ApprovalCard — cards render for THIS case
  // only (the settled detail layer is the step trace, 2026-12-19).
  if (approvalGated) {
    return (
      <div
        className="w-full"
        data-tool-run-timeline={groupKey}
        data-tool-run-count={records.length}
      >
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
          icon={groupIcon}
        />
        {records.map((r) => (
          <div key={r.toolCallId} data-tool-run-execution={r.toolCallId}>
            <ToolCallCard toolCall={r.toolCall} turnId={turnId} />
          </div>
        ))}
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
        visibleSteps={steps.length}
        streaming={streaming}
        open={panelOpen}
        onOpenChange={setOpen}
        restingLabel={restingLabel}
        activeLabel={activeLabel}
        stats={[]}
        className="max-w-none"
        icon={groupIcon}
      />
    </div>
  );
});
