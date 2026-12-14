"use client";

import * as React from "react";
import { cn } from "@/lib/utils";

/**
 * Shared visual tokens for the agent "elements" (tool cards) — the
 * assistant-ui–style disclosure cards used across chat and agent panels.
 *
 * Everything is built from the app's semantic color tokens (Terra warm
 * terracotta editorial palette), so retheming `globals.css` restyles
 * every element at once:
 *
 *  - `paperCardClass`  — soft card surface (paper cream in light mode)
 *  - `monoLabelClass`  — small tracked-caps mono labels / counters
 *  - `fieldBlockClass` — inset mono field blocks (request/result/raw)
 *  - `chipClass`       — small argument chips (query, filename, …)
 *  - `ghostButtonClass`— quiet icon/text buttons inside cards
 */

export const paperCardClass =
  "rounded-xl border border-border bg-secondary/60 text-foreground";

export const fieldBlockClass =
  "rounded-lg border border-border bg-background/70 px-3 py-2 font-mono text-[11px] leading-relaxed text-foreground/85 whitespace-pre-wrap break-words";

export const chipClass =
  "inline-flex max-w-48 items-center truncate rounded-md border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-foreground/75";

export const ghostButtonClass =
  "inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground";

/** Icon-swap tokens (assistant-ui "Message actions" element): the wrapper
 *  clips + centers the swapping glyph pair; iconSwapIn is the entrance the
 *  incoming glyph plays (keyframes in globals.css, motion section). */
export const iconSwapClass =
  "relative inline-flex h-3.5 w-3.5 items-center justify-center";
export const iconSwapInClass = "icon-swap-in inline-flex";

export const monoLabelClass =
  "font-mono text-[10px] font-medium tracking-wider text-muted-foreground uppercase";

/** Shimmering label used while work is in flight (terracotta-tinted). */
export function ShimmerLabel({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "relative inline-block bg-clip-text text-transparent",
        "bg-[linear-gradient(110deg,var(--color-muted-foreground)_35%,var(--color-brand)_50%,var(--color-muted-foreground)_65%)]",
        "bg-[length:200%_100%] animate-[element-shimmer_1.4s_linear_infinite]",
        className,
      )}
    >
      {children}
    </span>
  );
}

/** Animated disclosure panel — animates between 0 and measured height WITH a
 * soft opacity fade (the `.mb-collapse` utility from the Terra motion system:
 * grid-template-rows 0fr→1fr + opacity + visibility).
 *
 * PERF: when `unmountWhenClosed` is true, collapsed panels mount ZERO inner
 * DOM nodes (and never invoke `renderContent`) until opened, then unmount
 * shortly after the 220ms collapse transition finishes. */
export function CollapsePanel({
  open,
  children,
  renderContent,
  unmountWhenClosed = false,
  instant = false,
  className,
}: {
  open: boolean;
  children?: React.ReactNode;
  renderContent?: () => React.ReactNode;
  unmountWhenClosed?: boolean;
  /** Skip grid-template-rows height animation to prevent multi-frame layout
   *  reflows & ResizeObserver storms when expanding heavy virtualized lists. */
  instant?: boolean;
  className?: string;
}) {
  const [mounted, setMounted] = React.useState(open);
  React.useEffect(() => {
    if (instant || !unmountWhenClosed) return;
    if (open) {
      setMounted(true);
      return;
    }
    const t = window.setTimeout(() => setMounted(false), 260);
    return () => window.clearTimeout(t);
  }, [open, unmountWhenClosed, instant]);

  if (instant) {
    if (!open) return null;
    return (
      <div className={cn("min-w-0", className)} data-open="true" style={{ contain: "layout style" }}>
        {renderContent ? renderContent() : children}
      </div>
    );
  }

  const shouldRender = !unmountWhenClosed || open || mounted;

  return (
    <div className={cn("mb-collapse", className)} data-open={open} aria-hidden={!open}>
      <div className="min-h-0 overflow-hidden">
        {shouldRender ? (renderContent ? renderContent() : children) : null}
      </div>
    </div>
  );
}

/** Terracotta "count chip" for +additions / −deletions style stats. */
export function DeltaChip({
  value,
  kind,
  className,
}: {
  value: number;
  kind: "added" | "removed";
  className?: string;
}) {
  return (
    <span
      className={cn(
        "font-mono text-[10px] tabular-nums",
        kind === "added" ? "text-[#52701e] dark:text-[#b8d98a]" : "text-destructive",
        className,
      )}
    >
      {kind === "added" ? "+" : "−"}
      {value}
    </span>
  );
}
