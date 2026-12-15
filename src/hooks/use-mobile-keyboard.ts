"use client";

import { useEffect, useState, type RefObject } from "react";

export interface KeyboardMetricsInput {
  innerHeight: number;
  viewportHeight: number;
  viewportOffsetTop?: number;
}

export interface KeyboardMetrics {
  /** Positive pixel height occluded at the bottom by an overlay software keyboard. */
  keyboardOffset: number;
  /** True when the visual viewport shrank meaningfully (> 100px) relative to layout height. */
  viewportShrunk: boolean;
}

const KEYBOARD_THRESHOLD_PX = 100;
const MOBILE_MEDIA_QUERY = "(max-width: 639px)";

/** Pure helper: derive software-keyboard bottom offset from window/visualViewport geometry. */
export function computeKeyboardMetrics({
  innerHeight,
  viewportHeight,
  viewportOffsetTop = 0,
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
  return { keyboardOffset: 0, viewportShrunk: false };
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
 * controls without snapping when opening or dismissing the keyboard.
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

    const onFocusIn = (e: FocusEvent) => {
      clearBlurTimer();
      if (isTextInputFocused(e.target) || focused) {
        setFocused(true);
      }
    };

    const onFocusOut = (e: FocusEvent) => {
      const nextTarget = e.relatedTarget;
      if (nextTarget instanceof Node && el.contains(nextTarget)) {
        return;
      }
      clearBlurTimer();
      // Grace period keeps Upload/Send button taps inside the composer from
      // collapsing the controls mid-press before click fires.
      blurTimer = window.setTimeout(() => {
        blurTimer = null;
        const active = document.activeElement;
        if (active instanceof Node && el.contains(active)) return;
        setFocused(false);
      }, 140);
    };

    el.addEventListener("focusin", onFocusIn);
    el.addEventListener("focusout", onFocusOut);
    return () => {
      clearBlurTimer();
      el.removeEventListener("focusin", onFocusIn);
      el.removeEventListener("focusout", onFocusOut);
    };
  }, [containerRef, focused]);

  useEffect(() => {
    if (typeof window === "undefined" || !isMobile) {
      setKeyboardOffset(0);
      return;
    }
    const vv = window.visualViewport;
    if (!vv) return;

    let raf = 0;
    let wasShrunk = false;

    const update = () => {
      raf = 0;
      const metrics = computeKeyboardMetrics({
        innerHeight: window.innerHeight,
        viewportHeight: vv.height,
        viewportOffsetTop: vv.offsetTop,
      });
      setKeyboardOffset((prev) =>
        prev === metrics.keyboardOffset ? prev : metrics.keyboardOffset,
      );
      if (wasShrunk && !metrics.viewportShrunk) {
        // Software keyboard closed (e.g. Android back button) — restore controls cleanly.
        const el = containerRef.current;
        const active = document.activeElement;
        if (active instanceof HTMLElement && el?.contains(active)) {
          active.blur();
        }
        setFocused(false);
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
    return () => {
      if (raf) cancelAnimationFrame(raf);
      vv.removeEventListener("resize", schedule);
      vv.removeEventListener("scroll", schedule);
    };
  }, [containerRef, isMobile]);

  return {
    isMobile,
    isKeyboardActive: isMobile && (focused || keyboardOffset > 0),
    keyboardOffset: isMobile ? keyboardOffset : 0,
  };
}
