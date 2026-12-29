"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import { MorphGlyph } from "./morph-glyph";

/**
 * ThinkingIndicator — the assistant-ui "Thinking indicator" element
 * (elements-thinking-indicator recipe): a leading liveness glyph, a status
 * label that FADES IN once when it changes, and an optional preformatted
 * elapsed badge.
 *
 * Status text is static — no phrase cycling, no per-word shimmer/scramble.
 * Liveness is carried by the leading MORPHING-SHAPE glyph (`showDot`; user
 * directive 2026-12-20: the plain glowing circle before the status text
 * was replaced by the MorphGlyph — circle → square → triangle, a calm
 * thinking/working/loading animation). `showOrb` is kept for prop
 * backwards-compatibility.
 */
export function ThinkingIndicator({
  label,
  elapsed,
  showDot = true,
  showOrb = false,
  className,
  ...props
}: {
  /** Status text — a change fades the new label in once. */
  label: string;
  /** Preformatted elapsed time shown after the label. Omit to hide the badge. */
  elapsed?: string;
  /** Hide the leading morphing glyph when another glyph leads the line. */
  showDot?: boolean;
  /** Deprecated compatibility prop — the morphing glyph always leads when showDot is true. */
  showOrb?: boolean;
  className?: string;
} & Omit<React.ComponentPropsWithoutRef<"div">, "children">) {
  void showOrb;
  return (
    <div
      data-slot="thinking-indicator"
      className={cn("flex min-h-7 min-w-0 items-center gap-2.5", className)}
      {...props}
    >
      {/* Leading liveness glyph — the shape-morphing MorphGlyph (aria-hidden:
          status TEXT is the accessible signal). */}
      {showDot && <MorphGlyph size={13} />}
      {/* STATIC status text — keyed on its own content so a NEW status
          fades in once, then sits still. LIVE captions can be longer (the
          model's own reasoning sentence): wrap to two lines instead of
          truncating — leading-snug keeps descenders visible. */}
      <span
        key={label}
        className="text-muted-foreground animate-in fade-in duration-300 line-clamp-2 min-w-0 break-words text-sm leading-snug motion-reduce:animate-none"
      >
        {label}
      </span>
      {elapsed !== undefined && (
        <span className="text-foreground/70 bg-muted inline-flex shrink-0 items-center rounded-md border border-border px-1.5 py-0.5 font-mono text-[0.625rem] tabular-nums leading-none">
          {elapsed}
        </span>
      )}
    </div>
  );
}
