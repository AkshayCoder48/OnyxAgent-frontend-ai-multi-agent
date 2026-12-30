"use client";

import React, { useMemo, useRef, useState } from "react";
import { Brain, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  CollapsePanel,
  ShimmerLabel,
} from "@/components/assistant-ui/elements/surfaces";
import { HorizontalReasoningStream } from "@/components/assistant-ui/elements/horizontal-reasoning-stream";

/**
 * ThinkingBar — the thin collapsible thinking/reasoning bar (MASTER PRD
 * Part 4 + user directive 2026-12-19).
 *
 *   Thinking…                      ← live: the label itself shimmers
 *   Thought for 12s             ⌄  ← settled: past-tense state + duration
 *   Thought for a second        ⌄  ← settled: sub-second runs
 *   Reasoned for 4s             ⌄
 *
 * The collapsed bar NEVER previews raw thinking text (user directive
 * 2026-12-19: "thinking showing a bit thinking text and time it thinked"
 * was noise) — it carries exactly two states:
 *
 *   LIVE      "Thinking…" / "Reasoning…"  — native shimmer, no timer.
 *   SETTLED   "Thought for 12s" / "Reasoned for 12s" — the state CHANGES
 *             to past tense with the honest duration from the round
 *             stamps ("Thought for 12s", never "Thinking · 12s").
 *
 * The full reasoning content stays one click away: the expanded body is
 * the app's established HorizontalReasoningStream renderer. Deltas update
 * THIS bar in place (keyed by part id upstream); multiple thinking runs
 * stay independent bars.
 */

export interface ThinkingBarProps {
  /** Stable identity — the flow item's part id. */
  partId: string;
  /** The thinking/reasoning text (may still be streaming). */
  text: string;
  /** Variant label vocabulary. */
  variant: "thinking" | "reasoning";
  /** True while this run is still generating. */
  isStreaming: boolean;
  /** Round start / reasoning-end stamps (seconds or ms — normalized). */
  startedAt?: number;
  endedAt?: number;
}

/** Normalize thinking text into display sentences (whitespace only — never
 *  a blanket trim that would damage legitimate formatting). */
function splitSentences(text: string): string[] {
  const normalized = (text ?? "")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[^\S\n]{2,}/g, " ")
    .trim();
  if (!normalized) return [];
  return normalized
    .split(/(?<=[.!?;])\s+/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s.length > 0);
}

/** "12s" / "1m 04s" / "2m" — the same duration vocabulary the Worked
 *  summary uses (compact, tabular, no bullet separators). */
function formatThinkDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${String(seconds).padStart(2, "0")}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return rem > 0 ? `${hours}h ${String(rem).padStart(2, "0")}m` : `${hours}h`;
}

export const ThinkingBar = React.memo(function ThinkingBar({
  partId,
  text,
  variant,
  isStreaming,
  startedAt,
  endedAt,
}: ThinkingBarProps) {
  // AUTO-ENLARGE → AUTO-COLLAPSE (user directive 2026-12-29: "same for
  // thinking — the thinking is auto enlarged and auto collapse on end"):
  // a bar that mounts (or flips) into the LIVE state opens so the reasoning
  // streams visibly; the live→settled transition folds it back into the
  // thin "Thought for Ns" row. Manual toggles DURING the live run are
  // honored — the settle only folds bars the auto-expand opened
  // (manualDuringRun). Render-time "adjust state when a prop changes"
  // pattern (React docs) — no effect, no cascading renders.
  const [open, setOpen] = useState(isStreaming);
  const [prevStreaming, setPrevStreaming] = useState(isStreaming);
  const [manualDuringRun, setManualDuringRun] = useState(false);
  if (isStreaming !== prevStreaming) {
    setPrevStreaming(isStreaming);
    if (isStreaming) {
      setManualDuringRun(false);
      setOpen(true);
    } else if (!manualDuringRun) {
      setOpen(false);
    }
  }
  const toggle = () => {
    if (isStreaming) setManualDuringRun(true);
    setOpen(!open);
  };

  const sentences = useMemo(() => splitSentences(text), [text]);
  const joined = useMemo(() => sentences.join(" "), [sentences]);
  // An EMPTY run renders nothing (never an empty bar — never fabricated
  // thinking, even briefly at the live edge before the first delta).
  if (sentences.length === 0) return null;

  const liveLabel = variant === "thinking" ? "Thinking" : "Reasoning";
  const pastLabel = variant === "thinking" ? "Thought" : "Reasoned";

  // Stamps arrive in seconds (runner wall-clock) or milliseconds —
  // normalize both (same heuristic the task-activity durations use).
  const normTs = (t: number | undefined) =>
    t === undefined || !Number.isFinite(t) ? undefined : t < 1e11 ? t : t / 1000;
  const startedS = normTs(startedAt);
  const endedS = normTs(endedAt);
  const durationMs =
    startedS !== undefined && endedS !== undefined && endedS > startedS
      ? (endedS - startedS) * 1000
      : null;

  // SETTLED LABEL — the state change the user asked for: past tense +
  // honest duration ("Thought for 12s"), never a raw "· 12s" tail. A run
  // shorter than one second reads "Thought for a second" (user directive
  // 2026-12-20: the bare "Thought" it used to show for sub-second runs
  // looked broken) — only a MISSING duration keeps the bare past tense.
  const settledLabel =
    durationMs === null
      ? pastLabel
      : durationMs < 1000
        ? `${pastLabel} for a second`
        : `${pastLabel} for ${formatThinkDuration(durationMs)}`;

  return (
    <div className="w-full" data-thinking-bar={partId} data-thinking-variant={variant}>
      {/* THE thin bar — same visual language as the ToolTimeline trigger. */}
      <button
        type="button"
        aria-expanded={open}
        aria-label={`Toggle ${liveLabel.toLowerCase()}`}
        onClick={toggle}
        className="group/think mb-press flex min-h-7 w-full cursor-pointer select-none items-center gap-2 rounded-lg px-1 py-1 text-start text-sm font-medium text-foreground/75 transition-colors glass-chip-hover outline-none"
      >
        {/* Leading glyph — same geometry as the ToolTimeline's step icons
            (size-3.5), so the rows read as ONE system. */}
        <Brain
          className={cn("size-3.5 shrink-0 opacity-70", isStreaming && "animate-pulse")}
          aria-hidden
        />
        {isStreaming ? (
          // LIVE: the label itself shimmers (identical motion language to
          // the ToolTimeline's active label). leading-5 matches the settled
          // label's text-sm line box — the baseline no longer jumps when
          // the live→settled swap happens (2026-12-30 fix pass).
          <ShimmerLabel active className="relative inline-block leading-5">
            {liveLabel}…
          </ShimmerLabel>
        ) : (
          <span className="min-w-0 truncate leading-5 tabular-nums" title={settledLabel}>
            {settledLabel}
          </span>
        )}
        {/* CHEVRON ALIGNMENT (2026-12-30 fix pass): same size, color and
            rotation transition as the WorkedProcess / ToolStackGroup
            chevrons — class-driven rotate (no inline style) so the timing
            curve is identical everywhere. */}
        <ChevronRight
          className={cn(
            "text-muted-foreground/80 ml-auto size-3.5 shrink-0 transition-transform duration-200 ease-out",
            open && "rotate-90",
          )}
          aria-hidden
        />
      </button>
      {/* The expanded content — the run's actual reasoning sentences, via
          the existing horizontal reasoning stream. */}
      <CollapsePanel
        open={open}
        unmountWhenClosed
        instant
        renderContent={() => (
          <div className="ps-4 pt-1.5">
            <HorizontalReasoningStream
              text={joined}
              active={isStreaming}
              identityKey={partId}
              ariaLabel={liveLabel}
            />
          </div>
        )}
      />
    </div>
  );
});
