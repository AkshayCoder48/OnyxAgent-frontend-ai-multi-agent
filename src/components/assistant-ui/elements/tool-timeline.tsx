"use client";

import { useState } from "react";
import { type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  CollapsibleRoot as Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./collapsible-root";
import { collapsePanel, ShimmerLabel, SwapLabel } from "./surfaces";
import { take } from "../utils/range";
import { gerundOf } from "@/lib/agent-tool-steps";

export interface TimelineStep {
  id?: string;
  verb: string;
  chip: string;
  icon: LucideIcon;
  /** Optional expandable detail (user bug 2026-12-19: "we can't expand
   *  them inside grouped ones") — the tool's special expanded UI. */
  detail?: React.ReactNode;
}

export interface TimelineStat {
  file: string;
  added?: number;
  removed?: number;
}

/** One chronological step row — icon · verb · chip, the shared anatomy of
 *  the ToolTimeline's own steps AND the message-level process trace
 * ("Worked Xm Xs, N actions" expands to these rows). `active` drives the
 * native shimmer (only the live edge animates). */
export function TimelineStepRow({
  step,
  active = false,
}: {
  step: TimelineStep;
  active?: boolean;
}) {
  const Icon = step.icon;
  // EXPANDABLE DETAIL: a step with a `detail` node is its own nested
  // disclosure — the row is the trigger, the tool's special UI renders
  // beneath it, mounted on first open (heavy payloads never mount for a
  // folded group). The row keeps the shared anatomy (icon · verb · chip).
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const onOpenChange = (v: boolean) => {
    setOpen(v);
    if (v) setMounted(true);
  };
  // ROW ALIGNMENT (2026-12-30 fix pass): BOTH row flavors carry the same
  // min-h-7 + px-1 rhythm, so the leading icon sits at the IDENTICAL x/y
  // position whether or not the row expands — the non-detail rows used to
  // start their icon 4px left of the detail rows' icons.
  const rowClasses =
    "fade-in slide-in-from-bottom-1 animate-in fill-mode-both text-foreground/75 flex min-h-7 w-full items-center gap-2 px-1 text-sm font-medium duration-300 motion-reduce:animate-none";
  const rowInner = (
    <>
      <Icon className="text-muted-foreground size-3.5 shrink-0" />
      {/* BASELINE (2026-12-30 fix pass): leading-none squeezed the shimmer
          label's line box to 16px while settled labels sit on text-sm's
          20px line — the text jumped when the live→settled swap happened.
          Both states now share the text-sm line box. */}
      <ShimmerLabel active={active} className="relative inline-block leading-5">
        {/* LIVE rows speak the present participle ("Fetching …"), settled
            rows keep the past ("Fetched") — 2026-12-19 directive. */}
        {active ? `${gerundOf(step.verb)}…` : step.verb}
      </ShimmerLabel>
      <span className="glass-chip text-foreground/70 rounded-md px-1.5 py-0.5 font-mono text-[11px]">
        {step.chip}
      </span>
    </>
  );
  if (!step.detail) {
    return <div data-tool-run-step className={rowClasses}>{rowInner}</div>;
  }
  return (
    <Collapsible open={open} onOpenChange={onOpenChange} className="w-full">
      <CollapsibleTrigger
        data-tool-run-step
        aria-expanded={open}
        className={`${rowClasses} cursor-pointer rounded-lg py-1 transition-colors glass-chip-hover`}
      >
        {rowInner}
      </CollapsibleTrigger>
      {mounted && (
        <CollapsibleContent className={cn(collapsePanel, "outline-none ps-4")}>
          {step.detail}
        </CollapsibleContent>
      )}
    </Collapsible>
  );
}

export interface ToolTimelineProps {
  steps: readonly TimelineStep[];
  visibleSteps: number;
  streaming: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  restingLabel: string;
  activeLabel: string;
  stats: TimelineStat[];
  className?: string;
  /** Optional leading glyph — callers pass the most-used tool's icon so
   *  the bar reads as what the run was about (2026-12-19 directive). */
  icon?: LucideIcon;
}

export function ToolTimeline({
  steps,
  visibleSteps,
  streaming,
  open,
  onOpenChange,
  restingLabel,
  activeLabel,
  stats,
  className,
  icon: Icon,
}: ToolTimelineProps) {
  // How many steps actually render — the track only exists when ≥2 are shown.
  const shownSteps = Math.min(Math.max(visibleSteps, 0), steps.length);
  return (
    <Collapsible
      data-slot="tool-timeline"
      open={open}
      onOpenChange={onOpenChange}
      className={cn("w-full max-w-sm", className)}
    >
      {/* The bar mirrors the single ToolCallCard row EXACTLY (2026-12-19
          directive): same text-sm font-medium, same gap-2 rhythm, same
          min-h/rounded/hover chrome — and NO chevron arrow; the leading
          glyph is the run's most-used tool SVG. */}
      <CollapsibleTrigger className="mb-press flex min-h-7 w-full cursor-pointer select-none items-center gap-2 rounded-lg px-1 py-1 text-left text-sm font-medium text-foreground/75 glass-chip-hover transition-colors outline-none">
        {Icon ? (
          <Icon className="size-3.5 shrink-0 text-muted-foreground" />
        ) : null}
        <SwapLabel
          active={streaming ? 0 : 1}
          className="min-w-0 truncate text-start tabular-nums"
        >
          <ShimmerLabel
            active={streaming}
            className="relative inline-block leading-5"
          >
            {activeLabel}
          </ShimmerLabel>
          {restingLabel}
        </SwapLabel>
      </CollapsibleTrigger>
      <CollapsibleContent className={cn(collapsePanel, "outline-none")}>
        {/* THE VERTICAL TIMELINE TRACK (2026-12-30 fix pass): one continuous
            hairline rail behind the step icons, drawn as a SINGLE absolute
            element so it can never break between rows (the old flex-gap
            layout left the steps visually disconnected). The rail aligns
            to the icon centers: ps-4 (16px) + px-1 (4px) + half icon (7px)
            = 27px; it spans from the first icon's center (row min-h-7 →
            14px) to the last icon's center (bottom-3.5), and hides for
            0–1 steps where there is nothing to connect. */}
        <div className="relative flex flex-col gap-2 border-s border-border/50 ps-4 pt-1">
          {shownSteps > 1 && (
            <span
              aria-hidden
              data-timeline-track
              className="from-foreground/[0.02] via-foreground/15 to-foreground/[0.02] pointer-events-none absolute top-3.5 bottom-3.5 left-[26.5px] w-px bg-gradient-to-b"
            />
          )}
          {take(steps, visibleSteps).map((step, index, shown) => (
            <TimelineStepRow
              key={step.id ? `id:${step.id}` : index}
              step={step}
              active={streaming && index === shown.length - 1}
            />
          ))}
          {stats.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-1">
              {stats.map((stat) => (
                <span
                  key={stat.file}
                  className="glass-chip text-foreground/70 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[11px]"
                >
                  <span>{stat.file}</span>
                  {stat.added !== undefined && (
                    <span className="text-emerald-600 dark:text-emerald-400">
                      +{stat.added}
                    </span>
                  )}
                  {stat.removed !== undefined && (
                    <span className="text-red-600 dark:text-red-400">
                      −{stat.removed}
                    </span>
                  )}
                </span>
              ))}
            </div>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
