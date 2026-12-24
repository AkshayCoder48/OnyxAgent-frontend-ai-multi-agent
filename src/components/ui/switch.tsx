"use client";

import * as React from "react";
import * as SwitchPrimitives from "@radix-ui/react-switch";
import { cn } from "@/lib/utils";

/**
 * Physical iOS-style toggle (Task 8).
 *
 * A recessed pill track with inset-shadow depth (inner shade + top
 * hairline highlight) and a raised light thumb carrying a soft drop shadow
 * + top sheen — the "physical" feel without any surface decoration ON the
 * thumb itself.
 *
 * UI-STABILIZATION PRD §10 (2026-12-24): the previous port carried two
 * Uiverse decorations that read as RENDERING ARTIFACTS at 24px scale —
 * twin "indicator LEDs" at the right end of the track (the stray dots
 * users reported near the track edge; they also painted a dull RED on
 * every OFF state, which read as a warning) and two inset "machined grip"
 * slots inside the thumb (the cramped marks inside the white knob). Both
 * are GONE: the ON/OFF state is communicated exactly once, by the
 * theme-aware active track color, per "eliminate duplicate indicators".
 * The thumb travel was also re-centered (26px, symmetric margins — the
 * old 19px left the knob visibly off-center in the ON state because it
 * dodged the LEDs).
 *
 * Rescaled from the original 120×48 Uiverse design (JaydipPrajapati1910)
 * to a 48×24 track — the same 24px height as the previous shadcn switch
 * so consumer row layouts don't shift. All colors come from the
 * `--switch-*` CSS variables in globals.css (light + dark values); the
 * ACTIVE track composes `var(--color-primary)` so the live brand color
 * flows through.
 *
 * Built on the Radix Switch primitive: keyboard Space toggle,
 * focus-visible ring (same pattern as the repo's other inputs),
 * controlled `checked`/`onCheckedChange`, `defaultChecked`, `disabled`,
 * form props (`name`/`value`/`required`) and `id` for Label pairing all
 * keep working unchanged. prefers-reduced-motion stands every transition
 * down.
 */
const Switch = React.forwardRef<
  React.ComponentRef<typeof SwitchPrimitives.Root>,
  React.ComponentPropsWithoutRef<typeof SwitchPrimitives.Root>
>(({ className, ...props }, ref) => (
  <SwitchPrimitives.Root
    className={cn(
      // Track: 48×24 pill. The invisible ::before extends the pointer /
      // touch hit area to ≥44×44px WITHOUT changing the component's
      // layout box, so the ~10 settings consumers keep their exact rows.
      "peer relative inline-flex h-6 w-12 shrink-0 cursor-pointer items-center rounded-full border border-[var(--switch-border)] bg-[var(--switch-track)] shadow-[var(--switch-shadow-inset)] transition-[background-color,border-color,box-shadow] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none data-[state=checked]:bg-[var(--switch-track-active)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 before:absolute before:-inset-x-[6px] before:-inset-y-[10px] before:content-['']",
      className,
    )}
    {...props}
    ref={ref}
  >
    {/* Clean raised thumb: drop shadow + top sheen + hairline rim all
        come from the single --switch-shadow-thumb token; the surface
        itself stays empty. Slides 26px when checked — symmetric 2px/4px
        margins in both states. Flow-positioned and vertically centered
        by the track's items-center — only the X translate animates. */}
    <SwitchPrimitives.Thumb
      className="pointer-events-none ml-[2px] block h-4 w-4 shrink-0 rounded-full bg-[var(--switch-thumb)] shadow-[var(--switch-shadow-thumb)] transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none data-[state=checked]:translate-x-[26px] data-[state=unchecked]:translate-x-0"
    />
  </SwitchPrimitives.Root>
));
Switch.displayName = SwitchPrimitives.Root.displayName;

export { Switch };
