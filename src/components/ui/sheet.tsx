"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import { X } from "lucide-react";

/**
 * Sheet — full-height side drawer (mobile navigation pattern).
 *
 * ── PRESS-GLASS MOTION v2 (2026-12-23) ──────────────────────────────────
 * The drawer animation is now a SINGLE CSS transition driven by one inline
 * style object that flips between two fully-specified states (open / closed).
 * This design is structurally immune to the bug family reported against the
 * previous two-animation implementation:
 *
 *   • HALF-SIZE DRAWER   — the side anchor (`left: 0` / `right: 0`) is set
 *     via INLINE STYLE on every render, so no unlayered stylesheet or
 *     tailwind-merge conflict can ever strip it (a lost `fixed` anchor made
 *     the drawer render in-flow, shrunken, on the wrong side of the screen).
 *   • WRONG SIDE         — same inline anchor; the exit transform direction
 *     is derived from the same `side` prop as the anchor.
 *   • CLOSE-FLASH GHOST  — closing only changes style VALUES on the SAME
 *     element. There is no class-set swap (open-branch classes → exit-branch
 *     classes), so the drawer can never be re-painted mid-exit with its
 *     entrance classes — the "closes, then reappears at full state and fades
 *     back in for half a second" flash is impossible by construction.
 *
 * State machine:  unmounted → mounting → shown → hiding → hidden|unmounted
 *   mounting: tree is painted with CLOSED styles for one committed frame
 *             (double rAF), so the open transition always plays from the
 *             closed state — no first-frame flash of open content.
 *   shown:     open styles; the pane transition rides --dur-sidebar.
 *   hiding:    closed styles; settle on `transitionend` (guarded by a
 *             timeout fallback for jsdom / interrupted transitions), then
 *             unmount — or, for keepMountedOnceOpen sheets, park the tree
 *             in the `hidden` state (display:none via the hidden attribute,
 *             subtree alive: state, scroll positions and iframes survive).
 *
 * Re-opening mid-exit flips straight back to the open styles — the same
 * transition reverses continuously instead of restarting.
 *
 * Reduced motion: press-glass.css pins the pane/scrim transition durations
 * to 1ms, so the drawer appears and disappears instantly (the settle timer
 * still fires via the timeout fallback).
 */

/** Exit settle window — --dur-sidebar (260ms) + settle tail. The
 * `transitionend` guard usually settles earlier; this is the fallback. */
const SHEET_EXIT_MS = 340;

/** True while the pane should render its OPEN visuals. False during the
 * pre-open frame(s), the exit transition, and the parked-hidden state. */
const PaneOpenContext = React.createContext(false);

// ── REFERENCE-COUNTED BODY SCROLL LOCK ────────────────────────────────────
// Multiple sheets can be visible at once on mobile (conversation drawer +
// a docked panel). Each visible sheet acquires one reference; the page body
// unlocks only when the LAST one releases.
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

type SheetStage =
  | "unmounted" // closed, tree not rendered
  | "mounting" // painted with closed styles, waiting for the open frame
  | "shown" // open visuals (or transitioning toward them)
  | "hiding" // exit transition running
  | "hidden"; // keepMountedOnceOpen parked state (hidden attribute)

interface SheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: React.ReactNode;
  /** ZERO-LAG SIDEBARS: once the sheet has been opened, keep the whole
   *  subtree mounted when closed (parked via the `hidden` attribute after
   *  the exit animation) instead of unmounting it. Re-opens are instant —
   *  no remount-per-tap of heavy content (the conversation list, docked
   *  panels). React state, scroll positions and iframes survive toggles;
   *  `hidden` removes the subtree from layout, paint and the a11y tree.
   *  Use for state-heavy or heavy-to-remount content whose live work is
   *  quiet while hidden. */
  keepMountedOnceOpen?: boolean;
}

export function Sheet({
  open,
  onOpenChange,
  children,
  keepMountedOnceOpen = false,
}: SheetProps) {
  const [stage, setStage] = React.useState<SheetStage>(open ? "mounting" : "unmounted");
  // Latch: once the sheet has opened at least once, a keepMountedOnceOpen
  // sheet never unmounts again.
  const [everOpened, setEverOpened] = React.useState(false);
  const wrapperRef = React.useRef<HTMLDivElement | null>(null);

  // ── stage transitions ──────────────────────────────────────────────────
  React.useEffect(() => {
    if (open) {
      setEverOpened(true);
      if (stage === "unmounted" || stage === "hidden") {
        setStage("mounting");
      } else if (stage === "hiding") {
        // Re-open mid-exit: reverse the same transition (no restart flash).
        setStage("shown");
      }
    } else if (stage === "shown") {
      setStage("hiding");
    }
  }, [open, stage]);

  // mounting → shown: two committed frames so the CLOSED styles paint
  // before the open styles flip in (the transition then runs from the
  // correct starting state — never a flash of the open position).
  React.useEffect(() => {
    if (stage !== "mounting") return;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => setStage("shown"));
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [stage]);

  // hiding → settled: transitionend on the pane/scrim (guarded, single
  // fire), with the timeout as the fallback (jsdom fires no transition
  // events; a tab switch can drop them too). Only events originating from
  // THIS sheet's pane/scrim settle the exit — child hover transitions that
  // happen to bubble are filtered out by the data attribute check.
  React.useEffect(() => {
    if (stage !== "hiding") return;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      setStage(keepMountedOnceOpen && everOpened ? "hidden" : "unmounted");
    };
    const timeout = window.setTimeout(finish, SHEET_EXIT_MS);
    const onTransitionEnd = (event: TransitionEvent) => {
      const target = event.target as Element | null;
      if (!target || !wrapperRef.current?.contains(target)) return;
      if (!target.hasAttribute("data-sheet-pane") && !target.hasAttribute("data-sheet-scrim")) {
        return;
      }
      if (event.propertyName === "transform" || event.propertyName === "opacity") {
        finish();
      }
    };
    document.addEventListener("transitionend", onTransitionEnd);
    return () => {
      settled = true;
      window.clearTimeout(timeout);
      document.removeEventListener("transitionend", onTransitionEnd);
    };
  }, [stage, keepMountedOnceOpen, everOpened]);

  // Body scroll lock while the sheet is VISIBLE (enter + exit) — NOT while
  // a keepMounted sheet is parked hidden. Reference-counted so two
  // simultaneously-open mobile drawers cannot clobber each other's lock.
  const visible = stage === "mounting" || stage === "shown" || stage === "hiding";
  React.useEffect(() => {
    if (!visible) return;
    acquireBodyScrollLock();
    return () => {
      releaseBodyScrollLock();
    };
  }, [visible]);

  if (stage === "unmounted") return null;

  const paneOpen = stage === "shown";

  return (
    <PaneOpenContext.Provider value={paneOpen}>
      <div ref={wrapperRef} className="fixed inset-0 z-50" hidden={stage === "hidden" || undefined}>
        {/* Scrim — opacity transition on the same element, no class swap.
            Clicking it closes; it stops intercepting pointers the moment
            the exit starts. */}
        <div
          data-sheet-scrim=""
          className="sheet-scrim absolute inset-0"
          style={{
            backgroundColor: "var(--glass-scrim)",
            opacity: paneOpen ? 1 : 0,
            pointerEvents: paneOpen ? "auto" : "none",
          }}
          onClick={() => onOpenChange(false)}
          aria-hidden="true"
        />
        {children}
      </div>
    </PaneOpenContext.Provider>
  );
}

interface SheetContentProps {
  children?: React.ReactNode;
  className?: string;
  side?: "left" | "right";
  style?: React.CSSProperties;
  /** Allow arbitrary data-* / aria-* / unknown props to be forwarded. */
  [key: string]: unknown;
}

export function SheetContent({
  children,
  className,
  side = "left",
  style,
  ...rest
}: SheetContentProps) {
  const open = React.useContext(PaneOpenContext);
  // Motion state — fully specified on BOTH branches so the transition has
  // an unambiguous start AND end. Inline styles win the cascade over every
  // stylesheet, which is exactly why the anchor lives here: the drawer can
  // never lose its fixed edge.
  const motionStyle: React.CSSProperties = {
    left: side === "left" ? 0 : undefined,
    right: side === "right" ? 0 : undefined,
    transform: open
      ? "translateX(0px) scale(1)"
      : `translateX(${side === "left" ? "-102%" : "102%"}) scale(0.982)`,
    opacity: open ? 1 : 0,
    filter: open ? "blur(0px)" : "blur(7px)",
    pointerEvents: open ? "auto" : "none",
  };
  return (
    <div
      data-sheet-pane=""
      data-state={open ? "open" : "closed"}
      data-side={side}
      {...rest}
      style={{ ...(style as React.CSSProperties | undefined), ...motionStyle }}
      className={cn(
        "bg-background/85 fixed inset-y-0 z-50 flex w-72 flex-col shadow-lg [contain:layout_paint_style]",
        // sheet-pane owns the open/close transition (press-glass.css);
        // sheet-glass adds the translucent blurred surface + lit rim.
        "sheet-pane sheet-glass",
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
  return <div className={cn("min-h-0 flex-1 overflow-hidden", className)}>{children}</div>;
}

export function SheetHeader({
  children,
  className,
}: {
  children?: React.ReactNode;
  className?: string;
}) {
  return <div className={cn("flex items-center justify-between border-b p-4", className)}>{children}</div>;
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
