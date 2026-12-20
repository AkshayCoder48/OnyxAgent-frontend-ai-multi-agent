"use client";

import { useEffect, useRef, useState, type RefObject } from "react";

export interface KeyboardMetricsInput {
  innerHeight: number;
  viewportHeight: number;
  viewportOffsetTop?: number;
  /** Orientation-scoped baseline full viewport height for detecting Android
   *  `adjustResize` / `interactive-widget=resizes-content` where `innerHeight`
   *  shrinks alongside `visualViewport.height`. */
  baselineHeight?: number;
}

export interface KeyboardMetrics {
  /** Positive pixel height occluded at the bottom by an overlay software keyboard. */
  keyboardOffset: number;
  /** True when the visual viewport shrank meaningfully (> 100px) relative to layout
   *  height OR relative to the full orientation baseline height (Android adjustResize). */
  viewportShrunk: boolean;
  /** Detected keyboard layout mode for diagnostics. */
  mode?: "overlay" | "resize" | "none";
}

const KEYBOARD_THRESHOLD_PX = 100;
/** Grace window after tapping/focusing the prompt so transient Android
 *  `visualViewport` / `adjustResize` / floating-window geometry bounces can
 *  NEVER dismiss focus or collapse the composer mid-open. */
export const FOCUS_OPEN_GRACE_MS = 650;
const MOBILE_MEDIA_QUERY = "(max-width: 639px)";

/** Pure helper: derive software-keyboard bottom offset from window/visualViewport geometry. */
export function computeKeyboardMetrics({
  innerHeight,
  viewportHeight,
  viewportOffsetTop = 0,
  baselineHeight,
}: KeyboardMetricsInput): KeyboardMetrics {
  if (
    !Number.isFinite(innerHeight) ||
    !Number.isFinite(viewportHeight) ||
    innerHeight <= 0 ||
    viewportHeight <= 0
  ) {
    return { keyboardOffset: 0, viewportShrunk: false };
  }
  const rawInset = Math.round(innerHeight - (viewportHeight + viewportOffsetTop));
  if (rawInset > KEYBOARD_THRESHOLD_PX) {
    return { keyboardOffset: rawInset, viewportShrunk: true };
  }
  // Android `adjustResize` / `resizes-content`: `window.innerHeight` shrinks to
  // match `visualViewport.height`, so `rawInset` becomes ~0 even though the
  // keyboard IS open! Comparing against `baselineHeight` keeps `viewportShrunk`
  // true while leaving `keyboardOffset` at 0 (layout already pushed up).
  if (
    typeof baselineHeight === "number" &&
    Number.isFinite(baselineHeight) &&
    baselineHeight > 0
  ) {
    const baselineDrop = Math.round(baselineHeight - (viewportHeight + viewportOffsetTop));
    if (baselineDrop > KEYBOARD_THRESHOLD_PX) {
      return { keyboardOffset: 0, viewportShrunk: true };
    }
  }
  return { keyboardOffset: 0, viewportShrunk: false };
}

/** Pure state transition helper (unit-testable): decides whether a
 *  `visualViewport` transition represents a genuine software-keyboard dismissal
 *  versus an Android `adjustResize` frame-2 catchup or floating-window jitter.
 *
 *  CRITICAL INVARIANT: this helper NEVER asks the caller to call `active.blur()`.
 *  Programmatic `blur()` inside a `visualViewport` resize handler was the root
 *  cause of the mobile prompt box immediately closing right after tap. */
export function shouldClearFocusOnViewportRestore(input: {
  wasShrunk: boolean;
  nowShrunk: boolean;
  msSinceFocusIn: number;
  activeElementInsideComposer: boolean;
}): boolean {
  if (!input.wasShrunk || input.nowShrunk) return false;
  // Never collapse during the focus-opening grace window (Android adjustResize
  // / floating-window layout settle).
  if (input.msSinceFocusIn < FOCUS_OPEN_GRACE_MS) return false;
  // If the user's cursor is STILL actively inside the textarea/composer and
  // the browser itself did NOT fire blur/focusout, do NOT fight native focus.
  if (input.activeElementInsideComposer) return false;
  return true;
}

export interface MobileKeyboardState {
  /** True on mobile viewports (< 640px / Tailwind sm breakpoint). */
  isMobile: boolean;
  /** True while the mobile prompt box is focused or software keyboard is open. */
  isKeyboardActive: boolean;
  /** Bottom pixel offset for lifting floating prompt docks above overlay keyboards. */
  keyboardOffset: number;
}

/**
 * Tracks mobile viewport + prompt focus + VisualViewport keyboard height so the
 * mobile composer animates smoothly above the keyboard and expands Upload/Send
 * controls without snapping or auto-closing when opening or dismissing the keyboard.
 */
export function useMobileKeyboard(
  containerRef: RefObject<HTMLElement | null>,
): MobileKeyboardState {
  const [isMobile, setIsMobile] = useState<boolean>(() => {
    if (typeof window === "undefined" || !window.matchMedia) return false;
    return window.matchMedia(MOBILE_MEDIA_QUERY).matches;
  });
  const [focused, setFocused] = useState(false);
  const [keyboardOffset, setKeyboardOffset] = useState(0);

  // Refs avoid rebinding DOM listeners on every focus transition (previous bug:
  // `[containerRef, focused]` tore down listeners + cancelled blur timers mid-tap).
  const focusedRef = useRef(false);
  const focusOpenedAtRef = useRef(0);
  const baselineHeightRef = useRef(0);
  const lastOrientationKeyRef = useRef("");

  const setFocusedSafe = (next: boolean) => {
    focusedRef.current = next;
    setFocused((prev) => (prev === next ? prev : next));
  };

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia(MOBILE_MEDIA_QUERY);
    const sync = () => setIsMobile(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    let blurTimer: number | null = null;
    const clearBlurTimer = () => {
      if (blurTimer !== null) {
        window.clearTimeout(blurTimer);
        blurTimer = null;
      }
    };

    const isTextInputFocused = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      return (
        target.tagName === "TEXTAREA" ||
        (target.tagName === "INPUT" && (target as HTMLInputElement).type !== "file") ||
        target.isContentEditable
      );
    };

    const onPointerDown = () => {
      // Mark interaction start so any immediate viewport jitter on tap stays
      // inside the focus-opening grace window.
      clearBlurTimer();
      focusOpenedAtRef.current = Date.now();
    };

    const onFocusIn = (e: FocusEvent) => {
      clearBlurTimer();
      if (isTextInputFocused(e.target) || focusedRef.current) {
        focusOpenedAtRef.current = Date.now();
        setFocusedSafe(true);
      }
    };

    const onFocusOut = (e: FocusEvent) => {
      const nextTarget = e.relatedTarget;
      if (nextTarget instanceof Node && el.contains(nextTarget)) {
        return;
      }
      clearBlurTimer();
      // Grace period keeps Upload/Send button taps inside the composer from
      // collapsing the controls mid-press before click/submit fires.
      blurTimer = window.setTimeout(() => {
        blurTimer = null;
        const active = document.activeElement;
        if (active instanceof Node && el.contains(active)) return;
        setFocusedSafe(false);
      }, 180);
    };

    el.addEventListener("pointerdown", onPointerDown, { passive: true });
    el.addEventListener("focusin", onFocusIn);
    el.addEventListener("focusout", onFocusOut);
    return () => {
      clearBlurTimer();
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("focusin", onFocusIn);
      el.removeEventListener("focusout", onFocusOut);
    };
  }, [containerRef]);

  useEffect(() => {
    if (typeof window === "undefined" || !isMobile) {
      setKeyboardOffset(0);
      return;
    }
    const vv = window.visualViewport;
    if (!vv) return;

    let raf = 0;
    let wasShrunk = false;

    const resetBaselineIfOrientationChanged = () => {
      const orientationKey = window.innerWidth > window.innerHeight ? "landscape" : "portrait";
      if (orientationKey !== lastOrientationKeyRef.current) {
        lastOrientationKeyRef.current = orientationKey;
        baselineHeightRef.current = Math.max(window.innerHeight, vv.height);
      } else {
        const candidate = Math.max(window.innerHeight, vv.height);
        if (candidate > baselineHeightRef.current) {
          baselineHeightRef.current = candidate;
        }
      }
    };

    resetBaselineIfOrientationChanged();

    const update = () => {
      raf = 0;
      resetBaselineIfOrientationChanged();
      const metrics = computeKeyboardMetrics({
        innerHeight: window.innerHeight,
        viewportHeight: vv.height,
        viewportOffsetTop: vv.offsetTop,
        baselineHeight: baselineHeightRef.current,
      });
      setKeyboardOffset((prev) =>
        prev === metrics.keyboardOffset ? prev : metrics.keyboardOffset,
      );

      const el = containerRef.current;
      const active = document.activeElement;
      const activeInside = Boolean(active instanceof HTMLElement && el?.contains(active));

      // NEVER call active.blur() from visualViewport resize/scroll!
      // Only clear expanded keyboard state if focus has genuinely left the
      // composer outside the focus-opening grace window.
      if (
        shouldClearFocusOnViewportRestore({
          wasShrunk,
          nowShrunk: metrics.viewportShrunk,
          msSinceFocusIn: Date.now() - focusOpenedAtRef.current,
          activeElementInsideComposer: activeInside,
        })
      ) {
        setFocusedSafe(false);
      }
      wasShrunk = metrics.viewportShrunk;
    };

    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(update);
    };

    schedule();
    vv.addEventListener("resize", schedule);
    vv.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      vv.removeEventListener("resize", schedule);
      vv.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [containerRef, isMobile]);

  return {
    isMobile,
    isKeyboardActive: isMobile && (focused || keyboardOffset > 0),
    keyboardOffset: isMobile ? keyboardOffset : 0,
  };
}
