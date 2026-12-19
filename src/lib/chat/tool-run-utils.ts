/**
 * TOOL RUN UTILITIES — the consecutive-tool-group walk (MASTER PRD Part 3).
 *
 * Pure functions over the message's normalized parts store. The parts array
 * IS the authoritative chronological timeline (built by AgentEventProcessor
 * → chat-store with boundary flushes), so grouping is a pure presentation
 * derivation: a group begins at a tool call, continues while subsequent
 * generated events are ALSO tool calls, and ends immediately when normal
 * assistant text, thinking or reasoning appears (§6 Examples A–D).
 *
 * An execution-result UPDATE (tool_result attaching to an existing part)
 * never creates a new item — the parts store re-identifies in place — so it
 * can never be misread as a new call (§6 Example D).
 */

import type { ToolCall } from "@/types";
import type { FlowItem } from "@/components/chat/activity-bar";

/** Live execution statuses (queued, running or awaiting approval). */
export function isLiveToolStatus(status: ToolCall["status"]): boolean {
  return (
    status === "pending" ||
    status === "running" ||
    status === "awaiting_approval"
  );
}

/** One segment of the chronological flow: either a single non-tool item, or a
 *  run of CONSECUTIVE tool items (length ≥ 1) that renders as one
 *  ToolTimeline group (size ≥ 2 in Simple UI; single calls keep their
 *  individual presentation — §6 Example E). */
export type FlowSegment =
  | { kind: "tool-group"; groupKey: string; items: Extract<FlowItem, { kind: "tool" }>[] }
  | { kind: "item"; item: Exclude<FlowItem, { kind: "tool" }> };

/**
 * Walk the chronological flow items and fold every run of consecutive tool
 * items into ONE group. Non-tool items (text / thinking / reasoning) stay
 * in place and close the current group — they render exactly where they
 * were generated (MASTER PRD Part 5).
 */
export function buildFlowSegments(items: readonly FlowItem[]): FlowSegment[] {
  const segments: FlowSegment[] = [];
  let currentGroup: Extract<FlowItem, { kind: "tool" }>[] = [];

  const flushGroup = () => {
    if (currentGroup.length === 0) return;
    segments.push({
      kind: "tool-group",
      groupKey: currentGroup[0]!.partId,
      items: currentGroup,
    });
    currentGroup = [];
  };

  for (const item of items) {
    if (item.kind === "tool") {
      currentGroup.push(item);
      continue;
    }
    flushGroup();
    segments.push({ kind: "item", item });
  }
  flushGroup();
  return segments;
}
