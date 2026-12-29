"use client";

/**
 * ACTIVITY TOOL FLOW — the Activity tool UI's message-level adapter.
 *
 * Walks ONE assistant message's chronological FlowItems through the SHARED
 * event-processing layer (./worked-sections) and renders:
 *
 *   Worked 9s · 4 tool calls · 1 thought              ⌄   (timeline #1)
 *   ┌ the connector-line trace (thinking rows, tool rows) └
 *
 *   Here is the intermediate explanation.       ← ordinary text bubble
 *
 *   Worked 15s · 3 tool calls · 1 thought              ⌄   (timeline #2)
 *   ┌ trace └
 *
 *   …the final answer text.
 *
 * Grouping rules (PRD "Activity & Modern Tool UI", 2026-12-28 §2.3):
 *   · consecutive thinking/tool events form ONE individual Worked component;
 *   · a normal assistant message IMMEDIATELY closes the current component,
 *     renders independently at its exact chronological position, and is
 *     NEVER absorbed into a Worked component (never rendered as a tool
 *     call — classification is structural, from the event types);
 *   · the next tool execution opens a COMPLETELY NEW component — later
 *     calls are never appended to an already-interrupted component.
 *
 * §2.4 — Activity NEVER generates a final parent Worked component: the
 * individual Worked components and the normal assistant messages stay
 * independently visible in their original chronological positions,
 * regardless of how many components, calls, thoughts or messages the
 * execution produced or how it finished. (The parent wrapper is Modern's
 * exclusive behaviour — see ./modern/modern-tool-flow.)
 *
 * LIVE STREAMING: each section follows its OWN live state (derived from
 * its real steps — a running tool or an open thinking run renders the
 * section open with the pulse; settled sections collapse to their summary
 * rows unless the user toggled them). Real events only — no fake progress.
 */

import React, { useMemo } from "react";
import type { ChatMessage } from "@/types";
import type { FlowItem } from "./activity-bar";
import { buildMessageSegments } from "./worked-sections";
import { AgentActivityTimeline } from "./agent-activity-timeline";

export interface ActivityToolFlowProps {
  message: ChatMessage;
  /** ALL of the message's chronological flow items (process + answers). */
  items: readonly FlowItem[];
  /** True while the whole assistant turn is still streaming. */
  turnLive: boolean;
  /** Renders a text segment as the caller's ordinary assistant bubble
   *  (keeps TextBubble's streaming cursor, sanitization, sources, GenUI). */
  renderText: (it: Extract<FlowItem, { kind: "text" }>) => React.ReactNode;
  /** Stable key (message-scoped). */
  runKey: string;
}

export const ActivityToolFlow = React.memo(function ActivityToolFlow({
  message,
  items,
  turnLive,
  renderText,
  runKey,
}: ActivityToolFlowProps) {
  // The Worked-section segmentation — memoized on the items array (the
  // store allocates a new array only when this message actually changed).
  const segments = useMemo(() => buildMessageSegments(items), [items]);

  // A SINGLE-section message keeps the message-level duration fallback
  // (the whole turn IS the section); a MULTI-section message stamps each
  // section with its own real span only.
  const workedCount = useMemo(
    () => segments.filter((s) => s.kind === "worked").length,
    [segments],
  );

  // THE LIVE TAIL (Work Lifecycle PRD §3 — the same rule the Modern flow
  // applies): a worked section is LIVE for its ENTIRE actual execution
  // lifecycle — an individual tool result NEVER settles the section, and
  // the between-tools gap (thinking after a tool returned, before the
  // next event arrives) is still genuine ongoing execution. While the
  // whole turn streams, the LAST segment can still grow (more tools or
  // thinking may join it, or a normal message may close it), so it keeps
  // the timeline's live state (open + pulse, NO premature "Worked"
  // stat) until the real agent lifecycle ends the turn. A section that
  // normal assistant text already INTERRUPTED is closed by that
  // interruption — only the tail gets the extension.
  const lastWorkedIndex = useMemo(() => {
    let idx = -1;
    segments.forEach((s, i) => {
      if (s.kind === "worked") idx = i;
    });
    return idx;
  }, [segments]);
  const isLiveTail = (index: number): boolean =>
    turnLive && index === segments.length - 1 && index === lastWorkedIndex;

  if (segments.length === 0) return null;

  return (
    <>
      {segments.map((seg, i) =>
        seg.kind === "text" ? (
          // A normal assistant message — an ordinary bubble at its exact
          // chronological position (never inside a Worked component).
          <React.Fragment key={seg.partId}>{renderText(seg)}</React.Fragment>
        ) : (
          <AgentActivityTimeline
            key={seg.id}
            message={message}
            items={seg.items}
            turnLive={turnLive && (seg.isRunning || isLiveTail(i))}
            runKey={`${runKey}-${seg.id}`}
            fallbackDurationMs={workedCount > 1 ? null : undefined}
          />
        ),
      )}
    </>
  );
});
