"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import { useCursorStore } from "@/stores/cursor-store";
import { sanitizeSvgMarkup } from "@/lib/sanitize-svg";

/**
 * StreamCursor — the streaming tail's cursor (user directive 2026-12-20:
 * "remove the circle with eye cursor and add a nicer one okay or totally
 * remove cursor, add settings to choose remove cursor or use custom svg
 * cursor").
 *
 * It replaces the retired CompanionCursor (the blinking circle FACE that
 * rode the streamed text). THREE modes, chosen in Settings → Appearance →
 * Streaming cursor:
 *
 *   off     — no cursor at all; the tail is bare text
 *   caret   — the default "nicer one": a slim brand-colored beam with a
 *             soft terminal-style blink (animate-cursor-blink), reduced
 *             motion keeps it steady
 *   custom  — the user's own SVG pasted in Settings, rendered through the
 *             STRICT sanitizer (src/lib/sanitize-svg.ts) so arbitrary
 *             markup can never execute; a failed/unparseable SVG falls
 *             back to the caret — the tail is never broken
 *
 * Purely decorative (aria-hidden) — it never enters the reading order.
 * Rendered by MarkdownContent in the streaming-cursor wrapper slot (the
 * same inline slot the old face used), riding right after the latest
 * streamed letter.
 */
export function StreamCursor({
  className,
  ...props
}: Omit<React.ComponentPropsWithoutRef<"span">, "children">) {
  const mode = useCursorStore((s) => s.mode);
  const customSvg = useCursorStore((s) => s.customSvg);

  // SANITIZE AT RENDER — the store keeps the raw pasted string; the DOM
  // only ever sees the rebuilt allowlisted tree. Invalid/unsafe markup
  // returns null → the caret takes over so the tail always has a cursor.
  // (Hooks run unconditionally; the mode only gates the result.)
  const clean = React.useMemo(
    () => (mode === "custom" ? sanitizeSvgMarkup(customSvg) : null),
    [mode, customSvg],
  );

  if (mode === "off") return null;

  if (mode === "custom" && clean) {
    return (
      <span
        data-slot="stream-cursor"
        data-cursor-mode="custom"
        aria-hidden="true"
        className={cn(
          "ml-[0.14em] inline-flex h-[1.05em] shrink-0 select-none align-[-0.16em] leading-none [&>svg]:h-[1.05em] [&>svg]:w-auto",
          className,
        )}
        // Sanitized markup — see sanitizeSvgMarkup (strict element +
        // attribute allowlist; script/foreignObject/handlers never pass).
        dangerouslySetInnerHTML={{ __html: clean }}
        {...props}
      />
    );
    // fall through: custom selected but the SVG is unusable → caret.
  }

  return (
    <span
      data-slot="stream-cursor"
      data-cursor-mode="caret"
      aria-hidden="true"
      className={cn(
        "bg-primary ml-[0.12em] inline-block h-[1.05em] w-[2.5px] shrink-0 select-none rounded-full align-[-0.16em] leading-none",
        "animate-cursor-blink motion-reduce:animate-none",
        className,
      )}
      {...props}
    />
  );
}
