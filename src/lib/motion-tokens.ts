"use client";

/**
 * THE CENTRAL MOTION REGISTRY (PRD 2026-12-22 "Complete Animation System") —
 * the single source of truth for every scenario's timing + easing, shared
 * by BOTH engines:
 *
 *   · CSS: motion.css maps these same names to custom properties
 *     (--dur-sidebar etc.) consumed by utilities + component classes.
 *   · JS: framer-motion / react-spring call sites resolve presets via
 *     motionTransition() so JS-driven animations can never drift from the
 *     CSS ones.
 *
 * The duration scale encodes the PRD's standard table (each scenario keeps
 * a comfort window plus the canonical value we actually use). Rules:
 *   - compositor-only properties (transform/opacity) wherever possible;
 *   - one easing per intent (defined once, referenced everywhere);
 *   - springs SETTLE without hard overshoot;
 *   - every consumer honors prefers-reduced-motion (CSS kill block +
 *     MotionConfig reducedMotion="user" + the JS helper below).
 */

export type MotionScenario =
  | "button" // tactile button/menu-item feedback
  | "dropdown" // menus, popovers, tooltips
  | "modal" // dialogs, sheets, drawers
  | "tab" // tab/segment switches
  | "sidebar" // sidebar collapse/expand, panel width
  | "prompt" // prompt dock growth/attach rows
  | "content" // message/tool-result appear
  | "layout"; // small layout shifts (rows, chips)

export interface MotionDurationSpec {
  /** The canonical value (ms) — what surfaces actually use. */
  ms: number;
  /** The comfort window (ms) from the PRD standard table. */
  window: readonly [number, number];
  /** The matching CSS custom property in motion.css. */
  cssVar: `--dur-${string}`;
}

/** Scenario durations — the PRD 2026-12-22 standard table. */
export const MOTION_DURATIONS: Readonly<Record<MotionScenario, MotionDurationSpec>> = {
  button: { ms: 130, window: [100, 160], cssVar: "--dur-button-feedback" },
  dropdown: { ms: 175, window: [150, 200], cssVar: "--dur-dropdown" },
  modal: { ms: 210, window: [180, 240], cssVar: "--dur-modal" },
  tab: { ms: 190, window: [160, 220], cssVar: "--dur-tab" },
  sidebar: { ms: 260, window: [220, 300], cssVar: "--dur-sidebar" },
  prompt: { ms: 215, window: [180, 250], cssVar: "--dur-prompt" },
  content: { ms: 150, window: [120, 180], cssVar: "--dur-content" },
  layout: { ms: 185, window: [150, 220], cssVar: "--dur-layout" },
};

/** Easing library — one curve per intent (mirrors motion.css --ease-*). */
export const MOTION_EASINGS = {
  /** Micro-interactions, hovers, color fades. */
  standard: [0.2, 0.8, 0.2, 1],
  /** Entrances, reveals — fast start, long settle. */
  enter: [0.16, 1, 0.3, 1],
  /** Dismissals — no drama, just leave. */
  exit: [0.4, 0, 1, 1],
  /** Spring-SETTLED (no hard overshoot): panels, drawers, sidebar. */
  spring: [0.22, 1, 0.36, 1],
} as const;

/** Which easing each scenario uses (kept beside the durations so a change
 *  is a one-line edit). */
export const SCENARIO_EASING: Readonly<Record<MotionScenario, keyof typeof MOTION_EASINGS>> = {
  button: "standard",
  dropdown: "enter",
  modal: "spring",
  tab: "standard",
  sidebar: "spring",
  prompt: "standard",
  content: "enter",
  layout: "standard",
};

/**
 * framer-motion / react-spring transition preset for a scenario:
 *   const transition = motionTransition("sidebar"); // {duration: .26, ease: [.22,1,.36,1]}
 * Seconds (not ms) — framer-motion's unit. Pass through `useReducedMotion()`
 * yourself when a scenario has a no-motion fallback.
 */
export function motionTransition(scenario: MotionScenario): {
  duration: number;
  ease: readonly [number, number, number, number];
} {
  return {
    duration: MOTION_DURATIONS[scenario].ms / 1000,
    ease: MOTION_EASINGS[SCENARIO_EASING[scenario]],
  };
}

/** The CSS var reference for a scenario's duration, for Tailwind arbitrary
 *  values:  className={cn("duration-[var(--dur-sidebar)]")}. */
export function motionCssVar(scenario: MotionScenario): string {
  return `var(${MOTION_DURATIONS[scenario].cssVar})`;
}

/** Reduced-motion check usable outside React trees (matchMedia guarded). */
export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches === true;
}
