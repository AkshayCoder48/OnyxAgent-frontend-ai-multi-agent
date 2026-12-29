"use client";

/**
 * WORKED SECTIONS — the SHARED event-processing layer for the Activity and
 * Modern tool UIs (PRD "Activity & Modern Tool UI — Correct Worked Grouping,
 * Normal Text Interruption, and Final Execution Wrapper", 2026-12-28 §4).
 *
 * Both tool UIs must consume the SAME correctly classified underlying
 * event stream — never two independent grouping systems. This module owns
 * that single classification + grouping walk:
 *
 *   · Classification is STRUCTURAL, never textual: buildFlowItems (see
 *     ./activity-bar) maps the message parts — the real SSE-fed execution
 *     events with their tool-call identifiers and metadata — into
 *     chronological FlowItems (thinking / tool / text). Nothing here ever
 *     inspects an item's TEXT to decide what it is; a "tool" is a part
 *     carrying a toolCall (with a real id), a "text" is an assistant text
 *     part, a "thinking" is a reasoning part. Ordinary assistant text can
 *     therefore never be misread as a tool call, and thinking is never
 *     fabricated from ordinary text.
 *
 *   · Worked grouping (event-order based — never time-interval based):
 *       1. A maximal run of CONSECUTIVE thinking/tool items forms ONE
 *          "worked" segment (an individual Worked component).
 *       2. A normal assistant text item ENDS the current segment and
 *          becomes its own "text" segment — the message renders
 *          independently at its exact chronological position.
 *       3. Any subsequent tool execution opens a NEW worked segment.
 *       4. No empty worked segments are ever emitted; chronology is
 *          preserved; replayed tool calls are deduplicated by id (an
 *          idempotent walk — re-processing the same event history yields
 *          the same segments, never duplicates).
 *
 * The UI-specific layers build on top: the Activity flow renders one
 * AgentActivityTimeline per worked segment (individual Worked components,
 * never a parent), and the Modern flow renders one AgentActivityTrace per
 * segment plus — after genuine completion, when there are two or more
 * worked segments — a final parent Worked component that collapses the
 * complete execution history.
 */

import type { FlowItem } from "./activity-bar";
import type { ToolCall } from "@/types";

/** A worked segment's own items plus its REAL execution stamps. */
export interface WorkedSegmentData {
  kind: "worked";
  /** Stable segment key (`worked-<first item's part id>`). */
  id: string;
  /** The segment's thinking + tool items, in chronological order. */
  items: FlowItem[];
  /**
   * The segment has at least one live step — a running/pending/approval-
   * gated tool, or an open thinking run. Drives the per-section live
   * rendering (open + pulse) in BOTH tool UIs.
   */
  isRunning: boolean;
  /** Earliest start stamp across the segment's steps (epoch ms). */
  startedAt: number | undefined;
  /** Latest end stamp across the segment's steps (epoch ms). */
  endedAt: number | undefined;
}

/** A normal assistant text item — its own chronological segment. */
export interface TextSegmentData {
  kind: "text";
  partId: string;
  text: string;
}

export type MessageSegment = WorkedSegmentData | TextSegmentData;

/** Normalize a stamp (seconds or epoch-ms) to epoch-ms. */
export function normStampMs(t: number | undefined): number | undefined {
  if (typeof t !== "number" || !Number.isFinite(t) || t <= 0) return undefined;
  return t < 1e11 ? Math.round(t * 1000) : Math.round(t);
}

/** True while the tool call is still in flight (live states only). */
export function toolCallIsLive(tc: ToolCall): boolean {
  return (
    tc.status === "running" ||
    tc.status === "pending" ||
    tc.status === "awaiting_approval"
  );
}

/**
 * Split the chronological flow into worked/text segments.
 *
 * Pure and idempotent: the same items always produce the same segments
 * (tool calls deduplicated by id), so streaming reconnects, refreshes and
 * background-execution replays rebuild the identical grouping — never a
 * duplicate group and never a group that absorbs a normal message.
 */
export function buildMessageSegments(
  items: readonly FlowItem[],
): MessageSegment[] {
  const segments: MessageSegment[] = [];
  const seenToolIds = new Set<string>();

  let current: {
    id: string;
    items: FlowItem[];
    isRunning: boolean;
    startedAt: number | undefined;
    endedAt: number | undefined;
  } | null = null;

  const closeCurrent = () => {
    if (!current || current.items.length === 0) {
      current = null;
      return;
    }
    segments.push({
      kind: "worked",
      id: current.id,
      items: current.items,
      isRunning: current.isRunning,
      startedAt: current.startedAt,
      endedAt: current.endedAt,
    });
    current = null;
  };

  for (const it of items) {
    if (it.kind === "text") {
      // Normal assistant text ENDS the current worked segment and becomes
      // its own independent chronological entry.
      closeCurrent();
      segments.push({ kind: "text", partId: it.partId, text: it.text });
      continue;
    }
    if (it.kind === "thinking") {
      if (!current) {
        current = {
          id: `worked-${it.partId}`,
          items: [],
          isRunning: false,
          startedAt: undefined,
          endedAt: undefined,
        };
      }
      current.items.push(it);
      if (it.open) current.isRunning = true;
      const s = normStampMs(it.startedAt);
      const e = normStampMs(it.endedAt);
      if (s !== undefined) {
        if (current.startedAt === undefined || s < current.startedAt) current.startedAt = s;
      }
      if (e !== undefined) {
        if (current.endedAt === undefined || e > current.endedAt) current.endedAt = e;
      }
      continue;
    }
    // AUTOMATIC CONTEXT COMPACTION (PRD 128K compaction §4): the compaction
    // activity joins the CURRENT worked segment (creating one if needed) —
    // it renders as its dedicated card at its chronological position inside
    // the worked disclosure; a RUNNING compaction keeps the section live.
    if (it.kind === "compaction") {
      if (!current) {
        current = {
          id: `worked-${it.partId}`,
          items: [],
          isRunning: false,
          startedAt: undefined,
          endedAt: undefined,
        };
      }
      current.items.push(it);
      if (it.compaction?.status === "running") current.isRunning = true;
      const s = normStampMs(it.roundStartedAt);
      const e = normStampMs(it.compaction?.resumedAt);
      if (s !== undefined && (current.startedAt === undefined || s < current.startedAt)) {
        current.startedAt = s;
      }
      if (e !== undefined && (current.endedAt === undefined || e > current.endedAt)) {
        current.endedAt = e;
      }
      continue;
    }
    // Tool item — only REAL invocations count (structured identification:
    // a toolCall with a name and an id). Working-state placeholders
    // (`pending-` names) and id-less ghosts are skipped, and a replayed
    // duplicate (same tool-call id) never renders a second step.
    const tc = it.toolCall;
    if (!tc || !tc.name || tc.name.startsWith("pending-")) continue;
    if (tc.id) {
      if (seenToolIds.has(tc.id)) continue;
      seenToolIds.add(tc.id);
    }
    if (!current) {
      current = {
        id: `worked-${it.partId}`,
        items: [],
        isRunning: false,
        startedAt: undefined,
        endedAt: undefined,
      };
    }
    current.items.push(it);
    if (toolCallIsLive(tc)) current.isRunning = true;
    const s = normStampMs(tc.startedAt);
    const e = normStampMs(tc.endedAt);
    if (s !== undefined) {
      if (current.startedAt === undefined || s < current.startedAt) current.startedAt = s;
    }
    if (e !== undefined) {
      if (current.endedAt === undefined || e > current.endedAt) current.endedAt = e;
    }
  }
  closeCurrent();
  return segments;
}

/** The wall-clock span of ONE worked segment, from its own real stamps. */
export function segmentSpanMs(seg: WorkedSegmentData): number | null {
  return seg.startedAt !== undefined &&
    seg.endedAt !== undefined &&
    seg.endedAt > seg.startedAt
    ? seg.endedAt - seg.startedAt
    : null;
}
