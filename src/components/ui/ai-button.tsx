"use client";

/*
 * From Uiverse.io by Spacious74 - https://uiverse.io/Spacious74/lazy-dragonfly-64
 * MIT License, Copyright (c) Spacious74 (VishalS)
 *
 * "Ai Button" — adapted into OnyxAgent's React architecture (PRD 2026-12-23
 * §6, redone 2026-12-24 per the universal glass PRD). Original gradient,
 * SVG sparkle icon, conic-gradient hover glow, and active press interaction
 * preserved; classes scoped via CSS Module; adds keyboard accessibility,
 * disabled and loading states; adapts its colours to light/dark app
 * backgrounds automatically. Used as the main prompt send button and the
 * project-creation primary action.
 *
 * SIZING: the material is EM-scaled (see ai-button.module.css) — the design
 * renders identically at every size. Do NOT override font-size from
 * consumers; pick `size` instead so the inset shadows stay proportional.
 */

import * as React from "react";
import { Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import styles from "./ai-button.module.css";

export interface AiButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  /** Button label (renders beside the sparkle glyph). */
  children?: React.ReactNode;
  /** Busy state: keeps size, shows a spinner in place of the glyph and a
   *  soft pulsing halo; clicks are suppressed. */
  loading?: boolean;
  /** Context-appropriate glyph override — defaults to the original
   *  Uiverse sparkle (the design's own glyph and the shared identity of
   *  the send / create actions). */
  icon?: React.ReactNode;
  /** Full reference size (48px, 1rem) — the default. */
  size?: "md" | "compact" | "xs";
  /** @deprecated use `size="compact"` — kept for the prior API. */
  compact?: boolean;
}

/** The original Uiverse sparkle glyph (24×24, currentColor). */
function AiSparkGlyph() {
  return (
    <svg
      viewBox="0 0 24 24"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      focusable="false"
    >
      <g fill="none">
        <path d="m12.594 23.258l-.012.002l-.071.035l-.02.004l-.014-.004l-.071-.036q-.016-.004-.024.006l-.004.01l-.017.428l.005.02l.01.013l.104.074l.015.004l.012-.004l.104-.074l.012-.016l.004-.017l-.017-.427q-.004-.016-.016-.018m.264-.113l-.014.002l-.184.093l-.01.01l-.003.011l.018.43l.005.012l.008.008l.201.092q.019.005.029-.008l.004-.014l-.034-.614q-.005-.019-.02-.022m-.715.002a.02.02 0 0 0-.027.006l-.006.014l-.034.614q.001.018.017.024l.015-.002l.201-.093l.01-.008l.003-.011l.018-.43l-.003-.012l-.01-.01z" />
        <path
          d="M9.107 5.448c.598-1.75 3.016-1.803 3.725-.159l.06.16l.807 2.36a4 4 0 0 0 2.276 2.411l.217.081l2.36.806c1.75.598 1.803 3.016.16 3.725l-.16.06l-2.36.807a4 4 0 0 0-2.412 2.276l-.081.216l-.806 2.361c-.598 1.75-3.016 1.803-3.724.16l-.062-.16l-.806-2.36a4 4 0 0 0-2.276-2.412l-.216-.081l-2.36-.806c-1.751-.598-1.804-3.016-.16-3.724l.16-.062l2.36-.806A4 4 0 0 0 8.22 8.025l.081-.216zM11 6.094l-.806 2.36a6 6 0 0 1-3.49 3.649l-.25.091l-2.36.806l2.36.806a6 6 0 0 1 3.649 3.49l.091.25l.806 2.36l.806-2.36a6 6 0 0 1 3.49-3.649l.25-.09l2.36-.807l-2.36-.806a6 6 0 0 1-3.649-3.49l-.09-.25zM19 2a1 1 0 0 1 .898.56l.048.117l.35 1.026l1.027.35a1 1 0 0 1 .118 1.845l-.118.048l-1.026.35l-.35 1.027a1 1 0 0 1-1.845.117l-.048-.117l-.35-1.026l-1.027-.35a1 1 0 0 1-.118-1.845l.118-.048l1.026-.35l.35-1.027A1 1 0 0 1 19 2"
          fill="currentColor"
        />
      </g>
    </svg>
  );
}

export const AiButton = React.forwardRef<HTMLButtonElement, AiButtonProps>(
  function AiButton(
    {
      children,
      loading = false,
      icon,
      compact = false,
      size,
      disabled,
      className,
      type = "button",
      ...rest
    },
    ref,
  ) {
    const isDisabled = disabled || loading;
    const scale: "md" | "compact" | "xs" = size ?? (compact ? "compact" : "md");
    return (
      <button
        ref={ref}
        type={type}
        disabled={isDisabled}
        aria-busy={loading || undefined}
        className={cn(
          styles.outer,
          scale === "compact" && styles.compact,
          scale === "xs" && styles.xs,
          loading && styles.loading,
          className,
        )}
        {...rest}
      >
        {loading ? (
          <Loader2 className="shrink-0 animate-spin" style={{ width: "1.5em", height: "1.5em" }} aria-hidden="true" />
        ) : (
          (icon ?? <AiSparkGlyph />)
        )}
        {children ? (
          <span className={cn("select-none font-semibold")}>{children}</span>
        ) : null}
      </button>
    );
  },
);
