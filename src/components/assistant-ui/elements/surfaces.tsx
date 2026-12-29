"use client";

import type { ComponentProps } from "react";
import { useRef, useState } from "react";
import * as React from "react";
import { cn } from "@/lib/utils";
import { useIsomorphicLayoutEffect } from "../utils/useIsomorphicLayoutEffect";

export const paper = "bg-background border border-border/60 dark:bg-popover";

export const floating = "bg-background border border-border/60 dark:bg-popover";

export const field =
  "bg-foreground/[0.04] forced-colors:border dark:bg-foreground/[0.06]";

export const fieldInteractive =
  "bg-foreground/[0.04] transition-colors hover:bg-foreground/[0.07] forced-colors:border dark:bg-foreground/[0.06] dark:hover:bg-foreground/[0.09]";

export const pressable =
  "transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.96] motion-reduce:transition-none";

export const ghostButton =
  "flex items-center justify-center rounded-full text-muted-foreground outline-hidden transition-[background-color,color,scale] duration-150 hover:bg-foreground/[0.06] hover:text-foreground/90 active:scale-[0.96] focus-visible:ring-1 focus-visible:ring-foreground/20 motion-reduce:transition-none dark:hover:bg-foreground/[0.09]";

export const inkButton =
  "bg-foreground text-background transition-[opacity,scale] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:opacity-90 active:scale-[0.96] motion-reduce:transition-none forced-colors:border";

export const iconSwap =
  "[grid-area:1/1] transition-[opacity,scale,filter] duration-200 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none";

export const iconSwapIn = "scale-100 opacity-100 blur-none";

export const iconSwapOut = "scale-[0.25] opacity-0 blur-[4px]";

export const labelSwap =
  "col-start-1 row-start-1 flex w-max items-center gap-1.5 leading-none transition-[opacity,filter] duration-300 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none";

export const labelSwapIn = "opacity-100 blur-none";

export const labelSwapOut =
  "pointer-events-none select-none opacity-0 blur-[2px]";

export const collapsePanel =
  "overflow-hidden ease-[cubic-bezier(0.32,0.72,0,1)] data-open:animate-collapsible-down data-closed:animate-collapsible-up data-closed:fill-mode-forwards motion-reduce:data-open:animate-none motion-reduce:data-closed:animate-none";

export const live = "text-blue-500 dark:text-blue-400";

export const mono = "font-mono text-[11px] tracking-tight";

export function ShimmerLabel({
  active = true,
  className,
  ...props
}: ComponentProps<"span"> & { active?: boolean }) {
  return (
    <span
      className={cn(active && "shimmer motion-reduce:animate-none", className)}
      {...props}
    />
  );
}

/**
 * Scroll region for content that keeps its own whitespace. `whitespace-pre` in
 * a bounded box clips a long line with no way to reach it, so the rows scroll
 * instead.
 *
 * `codeSurface` wraps all the rows as one block, and the rows are its children.
 * It cannot go on each row: `min-width: 100%` resolves against the scroll
 * container's visible width rather than its scroll width, so a per-row width
 * leaves every row except the longest ending its background at the fold.
 */
export const codeScroll = "overflow-x-auto";

export const codeSurface = "w-max min-w-full";

export function SwapLabel({
  active,
  children,
  className,
}: {
  active: 0 | 1;
  children: [React.ReactNode, React.ReactNode];
  className?: string;
}) {
  const layers = [useRef<HTMLSpanElement>(null), useRef<HTMLSpanElement>(null)];
  const [width, setWidth] = useState<number | null>(null);

  useIsomorphicLayoutEffect(() => {
    const target = layers[active]?.current;
    if (!target) return undefined;
    const measure = () =>
      setWidth(Math.ceil(target.getBoundingClientRect().width));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(target);
    return () => observer.disconnect();
  }, [active]);

  return (
    <span
      style={width === null ? undefined : { width }}
      className={cn(
        "grid overflow-x-clip transition-[width] duration-300 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
        className,
      )}
    >
      {children.map((layer, index) => (
        <span
          key={index}
          ref={layers[index]}
          aria-hidden={active !== index}
          className={cn(
            labelSwap,
            active === index ? labelSwapIn : labelSwapOut,
          )}
        >
          {layer}
        </span>
      ))}
    </span>
  );
}

/* ---------------------------------------------------------------------------
 * Legacy Terra element tokens (pre-official-ToolTimeline surface).
 * Kept because the app's agent "elements" (tool cards, citations, agent
 * panels, timeline sidebar) still consume them; the official exports above
 * coexist in this single surface module so both the registry component and
 * the local elements resolve from the same file.
 * ------------------------------------------------------------------------- */

export const paperCardClass =
  "rounded-xl border border-border bg-secondary/60 text-foreground";

export const fieldBlockClass =
  "rounded-lg border border-border bg-background/70 px-3 py-2 font-mono text-[0.6875rem] leading-relaxed text-foreground/85 whitespace-pre-wrap break-words";

export const chipClass =
  "inline-flex max-w-48 items-center truncate rounded-md border border-border bg-muted px-1.5 py-0.5 font-mono text-[0.625rem] text-foreground/75";

export const ghostButtonClass =
  "inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground";

/** Icon-swap tokens (assistant-ui "Message actions" element): the wrapper
 *  clips + centers the swapping glyph pair; iconSwapIn is the entrance the
 *  incoming glyph plays (keyframes in globals.css, motion section). */
export const iconSwapClass =
  "relative inline-flex h-3.5 w-3.5 items-center justify-center";
export const iconSwapInClass = "icon-swap-in inline-flex";

export const monoLabelClass =
  "font-mono text-[0.625rem] font-medium tracking-wider text-muted-foreground uppercase";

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
        "font-mono text-[0.625rem] tabular-nums",
        kind === "added" ? "text-[#52701e] dark:text-[#b8d98a]" : "text-destructive",
        className,
      )}
    >
      {kind === "added" ? "+" : "−"}
      {value}
    </span>
  );
}
