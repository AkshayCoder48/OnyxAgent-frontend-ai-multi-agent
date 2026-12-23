"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import { X } from "lucide-react";

/**
 * Sheet — full-height side drawer (mobile navigation pattern).
 *
 * MOTION (panel-animation fix): entrance slides in from its side with a
 * fade (tw-animate `animate-in slide-in-from-*` — the library is imported
 * in globals.css; before that import these classes were silent no-ops and
 * every overlay appeared instantly). Closing now plays the REVERSED
 * animation instead of a hard unmount: the open→false transition keeps the
 * sheet mounted for the exit duration with `animate-out slide-out-to-*`,
 * then unmounts. The global prefers-reduced-motion rule pins all durations
 * to 0.01ms, so reduced-motion users get an instant (but still clean)
 * close — the delayed unmount just settles the DOM afterwards.
 */

/** Exit duration — matches the drawer's --dur-sidebar token + the scrim's
 * --dur-modal token (whichever is longer) so the settle-detection timer
 * never cuts an exit animation short. */
const SHEET_EXIT_MS = 320;

/** True while the sheet is playing its closing animation. */
const SheetClosingContext = React.createContext(false);

// ── REFERENCE-COUNTED BODY SCROLL LOCK (audit fix 2026-12-20) ─────────────
// Multiple sheets can be visible at once on mobile (conversation drawer +
// a docked panel). Each visible sheet acquires one reference; the page
// body unlocks only when the LAST one releases. The old unconditional
// overflow write/release let closing one drawer unlock under another.
let bodyLockCount = 0;
function acquireBodyScrollLock(): void {
  bodyLockCount += 1;
  if (bodyLockCount === 1) document.body.style.overflow = "hidden";
}
function releaseBodyScrollLock(): void {
  if (bodyLockCount === 0) return;
  bodyLockCount -= 1;
  if (bodyLockCount === 0) document.body.style.overflow = "";
}

interface SheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: React.ReactNode;
  /** ZERO-LAG SIDEBARS: once the sheet has been opened, keep the whole
   *  subtree mounted when closed (hidden via display:none after the exit
   *  animation) instead of unmounting it. Re-opens are then instant — no
   *  remount-per-tap of heavy content (the conversation list, docked
   *  panels). React state, scroll positions and iframes survive toggles;
   *  display:none removes the subtree from layout, paint and the a11y tree,
   *  so the hidden copy costs nothing visually. Use for state-heavy or
   *  heavy-to-remount content whose live work is quiet while hidden. */
  keepMountedOnceOpen?: boolean;
}

interface SheetContentProps {
  children?: React.ReactNode;
  className?: string;
  side?: "left" | "right";
  style?: React.CSSProperties;
  /** Allow arbitrary data-* / aria-* / unknown props to be forwarded. */
  [key: string]: unknown;
}

export function Sheet({
  open,
  onOpenChange,
  children,
  keepMountedOnceOpen = false,
}: SheetProps) {
  // `rendered` keeps the tree mounted through the exit animation; `closing`
  // flips the entrance classes to their exit counterparts; `settled` marks
  // the fully-closed state of a keepMountedOnceOpen sheet (hidden via the
  // `hidden` attribute, tree stays alive).
  //
  // HIDDEN-FLASH BUG (2026-11-14, "closing chat sidebar has no animation"):
  // `settledClosed` used to be DERIVED as `keepMounted && !open && !closing`
  // — but `closing` only flips in the effect AFTER the open→false render,
  // so that first render already computed settledClosed = true and painted
  // ONE FRAME with the wrapper at display:none. The exit animation then
  // either restarted from a hidden element or read as an instant vanish.
  // `settled` is now a STATE set only by the exit timeout — the wrapper
  // stays visible through the whole exit, and `hidden = settled && !open`
  // can never fire mid-animation.
  const [rendered, setRendered] = React.useState(open);
  const [closing, setClosing] = React.useState(false);
  const [settled, setSettled] = React.useState(!open);
  // Latch: once the sheet has opened at least once, a keepMountedOnceOpen
  // sheet never unmounts again (state, not a ref — ref writes during render
  // are forbidden by react-hooks/refs and this must be readable in the
  // close-timeout effect's closure without a stale-capture risk).
  const [everOpened, setEverOpened] = React.useState(false);
  React.useEffect(() => {
    if (open) setEverOpened(true);
  }, [open]);

  React.useEffect(() => {
    if (open) {
      setRendered(true);
      setClosing(false);
      setSettled(false);
      return;
    }
    // Nothing was shown — nothing to animate out.
    if (!rendered) return;
    // Already fully closed — nothing to do.
    if (settled) return;
    // Play the reversed animation, then settle: unmount, or (for the
    // keepalive) hide the wrapper and keep the tree mounted.
    setClosing(true);
    const t = window.setTimeout(() => {
      setClosing(false);
      if (keepMountedOnceOpen && everOpened) {
        setSettled(true);
      } else {
        setRendered(false);
      }
    }, SHEET_EXIT_MS);
    return () => window.clearTimeout(t);
  }, [open, rendered, settled, keepMountedOnceOpen, everOpened]);

  // Body scroll lock while the sheet VISIBLE (enter + exit) — NOT while a
  // keepMounted sheet is settled-closed (hidden && !closing).
  // AUDIT FIX: reference-counted — two simultaneously-open mobile drawers
  // (conversation sidebar + a docked panel) used to clobber each other's
  // lock: closing the top one reset overflow:"" while the second drawer
  // was still open, letting the page behind scroll under the scrim.
  const visible = rendered && (open || closing || !settled);
  React.useEffect(() => {
    if (!visible) return;
    acquireBodyScrollLock();
    return () => {
      releaseBodyScrollLock();
    };
  }, [visible]);

  if (!rendered) return null;

  // Settled-closed keepMounted state: exit animation finished, wrapper
  // hidden from layout/paint/a11y but the React tree stays alive.
  const settledClosed = settled && !open && !closing;

  return (
    <SheetClosingContext.Provider value={closing}>
      <div className="fixed inset-0 z-50" hidden={settledClosed || undefined}>
        <div
          className={cn(
            "fixed inset-0",
            closing ? "animate-out fade-out duration-[var(--dur-modal)] will-change-[opacity]" : "animate-in fade-in duration-[var(--dur-modal)] will-change-[opacity]",
          )}
          style={{ backgroundColor: "var(--glass-scrim)" }}
          onClick={() => onOpenChange(false)}
          aria-hidden="true"
        />
        {children}
      </div>
    </SheetClosingContext.Provider>
  );
}

export function SheetContent({ children, className, side = "left" }: SheetContentProps) {
  const closing = React.useContext(SheetClosingContext);
  return (
    <div
      className={cn(
        "bg-background/85 fixed inset-y-0 z-50 flex w-72 flex-col shadow-lg transform-gpu will-change-transform [contain:layout_paint_style]",
        // PRESS-GLASS drawers: the open ride is the app's drawer easing
        // (0.32, 0.72, 0, 1) with a scale+deblur settle onto a translucent
        // blurred glass surface (press-glass.css); the exit keeps the
        // plain tw-animate slide (fast, no settle needed on the way out).
        // The side anchor (left-0 / right-0) MUST stay on BOTH branches —
        // the open branch once dropped it and the drawer lost its fixed
        // anchor (the half-size / wrong-side / close-flash bug, 2026-12-23).
        closing
          ? `animate-out duration-[var(--dur-sidebar)] ${side === "left" ? "slide-out-to-left left-0" : "slide-out-to-right right-0"}`
          : `sheet-glass sheet-glass-in-${side === "left" ? "left" : "right"} ${side === "left" ? "left-0" : "right-0"}`,
        className,
      )}
    >
      {children}
    </div>
  );
}

/** SheetBody — flex-1 + min-h-0 wrapper so the body scrolls inside the sheet
 *  while the header (and optional footer) stay pinned. Use this when the
 *  sheet content is taller than the viewport. */
export function SheetBody({
  children,
  className,
}: {
  children?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("min-h-0 flex-1 overflow-hidden", className)}>
      {children}
    </div>
  );
}

export function SheetHeader({
  children,
  className,
}: {
  children?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex items-center justify-between border-b p-4", className)}>
      {children}
    </div>
  );
}

export function SheetTitle({
  children,
  className,
}: {
  children?: React.ReactNode;
  className?: string;
}) {
  return <h2 className={cn("text-lg font-semibold", className)}>{children}</h2>;
}

export function SheetClose({ onClick, className }: { onClick?: () => void; className?: string }) {
  return (
    <button
      onClick={onClick}
      className={cn(
        "ring-offset-background rounded-sm opacity-70 transition-opacity",
        "focus:ring-ring hover:opacity-100 focus:ring-2 focus:ring-offset-2 focus:outline-none",
        "flex h-10 w-10 items-center justify-center",
        className,
      )}
    >
      <X className="h-5 w-5" />
      <span className="sr-only">Close</span>
    </button>
  );
}

/** Description text rendered inside a Sheet header (typically sr-only for a11y). */
export function SheetDescription({
  children,
  className,
}: {
  children?: React.ReactNode;
  className?: string;
}) {
  return <p className={cn("text-sm text-muted-foreground", className)}>{children}</p>;
}
