"use client";

import * as React from "react";
import { cn } from "@/lib/utils";

/**
 * MorphGlyph — the status pill's leading liveness glyph (user directive
 * 2026-12-20: "remove the circle glowing in before status pill text and
 * add a nice svg doing a nice animation that transforms its shapes — it
 * should look like a thinking / working / loading animation").
 *
 * ONE inline `<svg>` whose single `<path>` continuously MORPHS between
 * three shapes — circle → rounded square → triangle → back — via a SMIL
 * `<animate attributeName="d">` interpolation (every keyframe path shares
 * the exact same command structure `M C C C C Z`, so the browser can
 * interpolate them 60fps-smooth with zero JS). It reads as a calm,
 * organic "thinking/loading" motion — a big visual upgrade over the old
 * `animate-pulse` glowing dot.
 *
 * Rules it follows:
 *  • `currentColor` — it inherits the caller's text color (the pill rows
 *    set `text-primary` / brand colors), like every other row glyph.
 *  • `prefers-reduced-motion` — the `<animate>` only mounts on the client
 *    AND only when motion is allowed (mount-gated: no SSR/hydration
 *    mismatch, no JS timers).
 *  • decorative — always `aria-hidden`; the status TEXT is the accessible
 *    signal, the glyph only carries liveness.
 */

/** Circle — 4 cubic segments around the 24×24 stage. */
const D_CIRCLE =
  "M12 3 C16.97 3 21 7.03 21 12 C21 16.97 16.97 21 12 21 C7.03 21 3 16.97 3 12 C3 7.03 7.03 3 12 3 Z";
/** Rounded square — same anchors, control points pulled to the corners. */
const D_SQUARE =
  "M12 3 C21 3 21 12 21 12 C21 21 12 21 12 21 C3 21 3 12 3 12 C3 3 12 3 12 3 Z";
/** Triangle — anchors slide onto a triangle's edges, corners pull sharp. */
const D_TRIANGLE =
  "M12 3 C13.6 6 15.3 9 16.9 12 C21 13 16.8 19.5 12 19.5 C7.2 19.5 3 13 7.1 12 C8.7 9 10.4 6 12 3 Z";

/** One full morph cycle (ms) — slow and calm, never frantic. */
const MORPH_DUR = "2.8s";

/** INK ALIGNMENT (2026-12-30 dual-UI fix pass): the morph shapes were
 *  drawn on a 24×24 stage with 3 units of internal whitespace on every
 *  side — at the same rendered size the glyph read visibly SMALLER than
 *  the Lucide glyphs around it (Brain/Check ink spans 2→22 of 24). The
 *  viewBox is now CROPPED to the ink (3 3 18 18) so the drawn shape fills
 *  the box: at size 12 the ink is 12px — optically equal to Lucide icons
 *  in 14px boxes (11.67px ink). Every "working" glyph across both tool
 *  UI variants now aligns with the thinking/settled glyphs. */
const INK_VIEWBOX = "3 3 18 18";

export function MorphGlyph({
  size = 12,
  className,
  ...props
}: {
  /** Rendered edge in px — with the cropped viewBox this is also the INK
   *  size (12 ≈ Lucide ink in a 14px box). */
  size?: number;
} & Omit<React.ComponentPropsWithoutRef<"svg">, "children">) {
  // Mount gate + reduced-motion gate — the <animate> element only exists
  // in the client DOM when motion is allowed (static circle otherwise).
  const [mounted, setMounted] = React.useState(false);
  const reducedMotion = React.useMemo(
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    [],
  );
  React.useEffect(() => setMounted(true), []);

  return (
    <svg
      data-slot="morph-glyph"
      aria-hidden="true"
      viewBox={INK_VIEWBOX}
      width={size}
      height={size}
      className={cn("text-primary shrink-0 self-center overflow-visible", className)}
      {...props}
    >
      <path fill="currentColor" d={D_CIRCLE}>
        {mounted && !reducedMotion ? (
          <animate
            attributeName="d"
            dur={MORPH_DUR}
            repeatCount="indefinite"
            calcMode="spline"
            keyTimes="0;0.33;0.66;1"
            keySplines="0.45 0 0.25 1;0.45 0 0.25 1;0.45 0 0.25 1"
            values={`${D_CIRCLE};${D_SQUARE};${D_TRIANGLE};${D_CIRCLE}`}
          />
        ) : null}
      </path>
    </svg>
  );
}
