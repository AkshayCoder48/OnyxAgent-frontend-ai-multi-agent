"use client";

import React, { useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  CollapsePanel,
  ShimmerLabel,
} from "@/components/assistant-ui/elements/surfaces";
import { HorizontalReasoningStream } from "@/components/assistant-ui/elements/horizontal-reasoning-stream";

/**
 * ThinkingBar — the thin collapsible thinking/reasoning bar (MASTER PRD
 * Part 4).
 *
 *   Thinking · Planning implementation          ⌄   ← settled, summarised
 *   Thinking · Working                             ← live, native shimmer
 *
 * Thinking content renders SEPARATELY from ToolTimeline, at its exact
 * chronological position, in the same visual language as the ToolTimeline
 * trigger row (13.5px muted text, rotating chevron, no card, no borders, no
 * background panel). It reuses the existing HorizontalReasoningStream body
 * (the app's established reasoning renderer) instead of duplicating a
 * markdown system.
 *
 * - Collapsed by default; click the header to expand/collapse smoothly.
 * - Live bars shimmer; completed bars are completely static (§8: no active
 *   animation after settle).
 * - Updates (deltas) update THIS event — the parent keys the bar by part id,
 *   so a growing run never spawns a second bar (§8: "Thinking updates must
 *   update their existing event").
 * - Multiple thinking events stay independent — one bar per run, each keyed
 *   by its own part id.
 * - Only real content from the reasoning/event system is rendered; nothing
 *   is fabricated.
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
  /** Round start / reasoning-end stamps (seconds — "Thought for Ns"). */
  startedAt?: number;
  endedAt?: number;
}

/** Normalize thinking text into display sentences (same normalization the
 *  existing ThinkingReasoning element applies — whitespace only, never a
 *  blanket trim that would damage legitimate formatting). */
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

/** A short collapsed summary from the run's first meaningful sentence —
 *  "Thinking · Planning implementation" style. Never fabricated: derived
 *  from the actual content. */
function summarizeFirstSentence(sentences: readonly string[], max = 48): string {
  const first = sentences.find((s) => s.length > 3) ?? sentences[0];
  if (!first) return "";
  const clean = first.replace(/^[^\p{L}\p{N}]+/u, "").trim();
  if (!clean) return "";
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

export const ThinkingBar = React.memo(function ThinkingBar({
  partId,
  text,
  variant,
  isStreaming,
  startedAt,
  endedAt,
}: ThinkingBarProps) {
  const [open, setOpen] = useState(false);
  const [userToggled, setUserToggled] = useState(false);

  const sentences = useMemo(() => splitSentences(text), [text]);
  const joined = useMemo(() => sentences.join(" "), [sentences]);
  if (sentences.length === 0) return null;

  const label = variant === "thinking" ? "Thinking" : "Reasoning";
  // Stamps arrive in seconds (runner wall-clock) or milliseconds —
  // normalize both (same heuristic the task-activity durations use).
  const normTs = (t: number | undefined) =>
    t === undefined || !Number.isFinite(t) ? undefined : t < 1e11 ? t : t / 1000;
  const startedS = normTs(startedAt);
  const endedS = normTs(endedAt);
  const durationS =
    startedS !== undefined && endedS !== undefined && endedS > startedS
      ? Math.max(1, Math.round(endedS - startedS))
      : null;

  // While streaming the bar stays folded unless the user opened it; once
  // settled it stays wherever the user left it — new deltas update the
  // existing bar in place, never re-collapsing under the reader.
  const expanded = userToggled ? open : false;

  const summary = summarizeFirstSentence(sentences);
  const collapsedTitle = durationS !== null ? `${label} · ${summary} · ${durationS}s` : summary ? `${label} · ${summary}` : label;

  return (
    <div className="w-full" data-thinking-bar={partId} data-thinking-variant={variant}>
      {/* THE thin bar — same visual language as the ToolTimeline trigger. */}
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={`Toggle ${label.toLowerCase()}`}
        onClick={() => {
          setUserToggled(true);
          setOpen(!expanded);
        }}
        className="group/think flex w-full cursor-pointer select-none items-center gap-1.5 rounded-md py-1 text-start text-[13.5px] text-muted-foreground transition-colors outline-none hover:text-foreground/90"
      >
        <ChevronRight
          className={cn(
            "size-3.5 shrink-0 opacity-60 transition-transform duration-200 ease-[cubic-bezier(0.32,0.72,0,1)]",
            expanded && "rotate-90",
          )}
          aria-hidden
        />
        {isStreaming ? (
          // LIVE (MASTER PRD §8): "Thinking · Working" — the native shimmer
          // (tw-shimmer), identical motion language to the ToolTimeline's
          // active label. Stops the moment the run settles.
          <span className="flex min-w-0 items-center gap-1.5 leading-none">
            <span className="tabular-nums">{label}</span>
            <ShimmerLabel active className="relative inline-block leading-none">
              Working
            </ShimmerLabel>
          </span>
        ) : (
          <span className="min-w-0 truncate tabular-nums" title={collapsedTitle}>
            {summary ? (
              <>
                {label} · <span className="text-foreground/70">{summary}</span>
              </>
            ) : (
              label
            )}
            {durationS !== null && (
              <span className="text-muted-foreground/70"> · {durationS}s</span>
            )}
          </span>
        )}
      </button>
      {/* The expanded content — the run's actual reasoning sentences, via
          the existing horizontal reasoning stream. */}
      <CollapsePanel
        open={expanded}
        unmountWhenClosed
        instant
        renderContent={() => (
          <div className="ps-4 pt-1.5">
            <HorizontalReasoningStream
              text={joined}
              active={isStreaming}
              identityKey={partId}
              ariaLabel={label}
            />
          </div>
        )}
      />
    </div>
  );
});
