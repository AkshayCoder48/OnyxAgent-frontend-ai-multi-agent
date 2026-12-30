/**
 * TASK ACTIVITY — the normalized execution model + summary labels every
 * tool-activity presentation reads (PRD Parts A, C, E, I).
 *
 * WHY THIS EXISTS: the chat has TWO presentation adapters over ONE
 * normalized event store — the Simple Tool UI's single minimal disclosure
 * and the Technical Tool UI's detailed ActivityBar. Both must derive from
 * THE SAME normalized activity history (PRD §18: "Both modes must use the
 * same underlying execution history"), so the derivation lives here as
 * pure functions over the message's parts (the persisted event store).
 *
 * WHAT IT NORMALIZES:
 *   - one record per UNIQUE tool_call_id (replayed events / duplicate parts
 *     can never inflate counts — §23),
 *   - chronological order preserved exactly (§4: no tool-type grouping,
 *     no reordering, no merging),
 *   - real statuses only (§9: queued / running / completed / failed /
 *     cancelled / timed out),
 *   - honest durations from the execution stamps (first activity start →
 *     last settle; never wall-clock gaps from replay),
 *   - the PRD's summary vocabulary:
 *       live:     "Working · 8 actions"
 *       settled:  "Worked 5m 5s · 14 actions"
 *       failed:   "Worked 5m 5s · 14 actions · 2 failed"
 *       stopped:  "Stopped after 2m 10s · 6 actions"
 *
 * Pure data + pure functions — no React — safe in any client component,
 * store, or test.
 */

import type { ChatMessage, MessagePart, ToolCall } from "@/types";
import { formatWorkDuration } from "@/components/chat/activity-bar";

// ── the normalized lifecycle vocabulary (PRD §19) ───────────────────────────

/** The shared lifecycle event types the activity system normalizes to. */
export type ActivityEventType =
  | "tool.queued"
  | "tool.started"
  | "tool.completed"
  | "tool.failed"
  | "tool.cancelled"
  | "tool.timed_out"
  | "assistant.progress"
  | "task.completed"
  | "task.interrupted";

/** Map a tool call's storage status onto the normalized lifecycle. */
export function lifecycleEventForToolCall(tc: ToolCall): ActivityEventType {
  switch (tc.status) {
    case "pending":
      return "tool.queued";
    case "running":
    case "awaiting_approval":
      return "tool.started";
    case "completed":
      return "tool.completed";
    case "error":
      return "tool.failed";
    case "retrying":
      // PRD 3 (retry continuity): a failed operation being re-attempted —
      // still in-flight from the lifecycle's point of view.
      return "tool.started";
    case "cancelled":
      return "tool.cancelled";
    case "timed_out":
      return "tool.timed_out";
  }
}

// ── the normalized activity model ─────────────────────────────────────────

/** One normalized tool execution — exactly one per unique tool_call_id. */
export interface ToolActivityRecord {
  /** The tool-call id (the idempotency key). */
  toolCallId: string;
  /** The part id carrying this call (stable React key). */
  partId: string;
  /** The live tool call (name/args/status/result/durations stay intact —
   *  PRD §5: the compact presentation never reduces the history). */
  toolCall: ToolCall;
  /** Position in the task's execution order (0-based). */
  index: number;
}

export interface TaskActivity {
  /** Every unique execution in CHRONOLOGICAL order — never grouped,
   *  reordered or merged (PRD §4). */
  records: readonly ToolActivityRecord[];
  total: number;
  completed: number;
  failed: number;
  running: number;
  queued: number;
  cancelled: number;
  timedOut: number;
  awaitingApproval: boolean;
  /** True while any execution is live OR the turn itself streams. */
  live: boolean;
  /** Honest task duration (ms) from the execution stamps / generation. */
  durationMs: number | null;
}

function isLiveStatus(status: ToolCall["status"]): boolean {
  return (
    status === "pending" ||
    status === "running" ||
    status === "awaiting_approval"
  );
}

/**
 * Derive the normalized activity model from a message's parts.
 * DEDUPLICATION (§23): a tool_call_id is recorded ONCE — the parts array
 * is the persisted event store, and replays/duplicates collapse here.
 */
export function deriveTaskActivity(message: ChatMessage): TaskActivity {
  const parts = message.parts ?? [];
  const seen = new Set<string>();
  const records: ToolActivityRecord[] = [];

  for (const part of parts as readonly MessagePart[]) {
    if (part.type !== "tool" || !part.toolCall) continue;
    const id = part.toolCall.id;
    // PRD §7 — count only REAL executions: a pre-emit placeholder
    // (`pending-<n>` id, never adopted by a real tool_call event) is a
    // MODEL-GENERATED INTENTION that was never dispatched — it never
    // joins the counts. The moment the real call lands, the part's id is
    // adopted and the execution counts.
    if (!id || id.startsWith("pending-")) continue;
    if (seen.has(id)) continue; // replayed/duplicate → never inflates counts
    seen.add(id);
    records.push({
      toolCallId: id,
      partId: part.id,
      toolCall: part.toolCall,
      index: records.length,
    });
  }

  // Legacy (pre-parts) messages: fall back to the toolCalls field.
  if (records.length === 0 && !isUserMessage(message) && (message.toolCalls ?? []).length > 0) {
    for (const tc of message.toolCalls ?? []) {
      if (seen.has(tc.id)) continue;
      seen.add(tc.id);
      records.push({
        toolCallId: tc.id,
        partId: `legacy-tool-${tc.id}`,
        toolCall: tc,
        index: records.length,
      });
    }
  }

  let completed = 0;
  let failed = 0;
  let running = 0;
  let queued = 0;
  let cancelled = 0;
  let timedOut = 0;
  let awaitingApproval = false;
  for (const r of records) {
    switch (r.toolCall.status) {
      case "completed":
        completed += 1;
        break;
      case "error":
        failed += 1;
        break;
      case "running":
      case "awaiting_approval":
        running += 1;
        if (r.toolCall.status === "awaiting_approval") awaitingApproval = true;
        break;
      case "pending":
        queued += 1;
        break;
      case "cancelled":
        cancelled += 1;
        break;
      case "timed_out":
        timedOut += 1;
        break;
    }
  }

  const turnLive =
    Boolean(message.isStreaming) ||
    Boolean(message.isHydrating) ||
    (message.toolCalls ?? []).some((tc) => isLiveStatus(tc.status)) ||
    records.some((r) => isLiveStatus(r.toolCall.status));

  return {
    records,
    total: records.length,
    completed,
    failed,
    running,
    queued,
    cancelled,
    timedOut,
    awaitingApproval,
    live: turnLive,
    durationMs: taskDurationMs(message, records),
  };
}

function isUserMessage(message: ChatMessage): boolean {
  return message.role === "user";
}

/**
 * Honest duration (§23): prefer the generation stamp; else derive from the
 * first→last execution/round stamps over the SAME stamp vocabulary the
 * footer chip uses, so every surface agrees.
 */
function taskDurationMs(
  message: ChatMessage,
  _records: readonly ToolActivityRecord[],
): number | null {
  const gen = message.generation;
  if (
    typeof gen?.durationMs === "number" &&
    Number.isFinite(gen.durationMs) &&
    gen.durationMs >= 0
  ) {
    return gen.durationMs;
  }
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
    if (p.type === "thinking" || p.type === "reasoning") {
      see(p.roundStartedAt, true);
      see(p.reasoningEndedAt, false);
    }
    if (p.type === "tool" && p.toolCall) {
      see(p.toolCall.startedAt, true);
      see(p.toolCall.endedAt, false);
    }
  }
  if (first === undefined || last === undefined || last <= first) return null;
  return last - first;
}

// ── the summary vocabulary (PRD §3, §7, §9, §23) ────────────────────────────

function actionWord(n: number): string {
  return n === 1 ? "action" : "actions";
}

/**
 * The collapsed summary line for the single activity control.
 *
 *   live:      "Working · 8 actions"
 *   settled:   "Worked 5m 5s · 14 actions"
 *   failed:    "Worked 5m 5s · 14 actions · 2 failed"
 *   stopped:   "Stopped after 2m 10s · 6 actions"
 *   failed-gen:"Failed after 2m 10s · 6 actions"
 */
export function taskActivitySummary(activity: TaskActivity, message: ChatMessage): string {
  const n = activity.total;
  const gen = message.generation;

  if (activity.live) {
    // While running, counts come from actual executions so far (§3).
    const liveCount = activity.running + activity.queued;
    const done = activity.completed + activity.failed + activity.cancelled + activity.timedOut;
    if (liveCount > 0) return `Working · ${n} ${actionWord(n)}`;
    if (done > 0) return `Working · ${n} ${actionWord(n)}`;
    return "Working";
  }

  const durationLabel =
    activity.durationMs !== null ? formatWorkDuration(activity.durationMs) : null;

  if (gen?.stopped) {
    return `${durationLabel ? `Stopped after ${durationLabel}` : "Stopped"} · ${n} ${actionWord(n)}`;
  }
  if (gen?.failed) {
    return `${durationLabel ? `Failed after ${durationLabel}` : "Failed"} · ${n} ${actionWord(n)}`;
  }

  let label = durationLabel
    ? `Worked ${durationLabel} · ${n} ${actionWord(n)}`
    : n > 0
      ? `${n} ${actionWord(n)}`
      : "Finished";
  // §7: never mislabel a partially-failed task as fully successful.
  if (activity.failed > 0) {
    label += ` · ${activity.failed} failed`;
  }
  // §9: cancelled executions stay visible in the summary too.
  if (activity.cancelled > 0) {
    label += ` · ${activity.cancelled} cancelled`;
  }
  return label;
}

/**
 * The detailed one-line status breakdown (PRD §9 example):
 * "14 actions · 11 completed · 2 failed · 1 running"
 * Used inside the expanded disclosure header / a11y labels.
 */
export function taskActivityBreakdown(activity: TaskActivity): string {
  const parts: string[] = [`${activity.total} ${actionWord(activity.total)}`];
  if (activity.completed > 0) parts.push(`${activity.completed} completed`);
  if (activity.failed > 0) parts.push(`${activity.failed} failed`);
  if (activity.running > 0) parts.push(`${activity.running} running`);
  if (activity.queued > 0) parts.push(`${activity.queued} queued`);
  if (activity.cancelled > 0) parts.push(`${activity.cancelled} cancelled`);
  if (activity.timedOut > 0) parts.push(`${activity.timedOut} timed out`);
  return parts.join(" · ");
}
