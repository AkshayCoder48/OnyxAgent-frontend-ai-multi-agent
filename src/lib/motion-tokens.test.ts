// @vitest-environment jsdom
/**
 * The centralized animation system (PRD 2026-12-22) — parity tests.
 *
 * ONE motion system, TWO surfaces that must never drift:
 *   · the TS registry (src/lib/motion-tokens.ts) — JS-driven motion
 *     (framer-motion presets, inline durations);
 *   · the CSS tokens (src/app/motion.css --dur-* custom properties) — every
 *     CSS-driven transition/animation.
 *
 * These tests pin: the 8 scenario durations from the PRD standard table,
 * JS ⇄ CSS equality, the ready-made scenario utility classes, and the
 * prefers-reduced-motion stand-down covering ALL of them.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MOTION_DURATIONS,
  MOTION_EASINGS,
  motionTransition,
  motionCssVar,
  type MotionScenario,
} from "@/lib/motion-tokens";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");
const MOTION_CSS = read("src/app/motion.css");

const SCENARIOS: MotionScenario[] = [
  "button",
  "dropdown",
  "modal",
  "tab",
  "sidebar",
  "prompt",
  "content",
  "layout",
];

describe("motion-tokens — the PRD 2026-12-22 standard table", () => {
  it("all 8 scenarios exist with canonical values inside their comfort windows", () => {
    const windows: Record<MotionScenario, readonly [number, number]> = {
      button: [100, 160],
      dropdown: [150, 200],
      modal: [180, 240],
      tab: [160, 220],
      sidebar: [220, 300],
      prompt: [180, 250],
      content: [120, 180],
      layout: [150, 220],
    };
    for (const s of SCENARIOS) {
      const spec = MOTION_DURATIONS[s];
      expect(spec.ms).toBeGreaterThanOrEqual(windows[s]![0]);
      expect(spec.ms).toBeLessThanOrEqual(windows[s]![1]);
      expect(spec.window).toEqual(windows[s]);
    }
  });

  it("motionTransition() returns seconds + the scenario's easing (framer-motion units)", () => {
    const t = motionTransition("sidebar");
    expect(t.duration).toBeCloseTo(MOTION_DURATIONS.sidebar.ms / 1000);
    expect(t.ease).toEqual(MOTION_EASINGS.spring); // sidebar settles with the spring curve
    expect(motionTransition("button").ease).toEqual(MOTION_EASINGS.standard);
    expect(motionTransition("dropdown").ease).toEqual(MOTION_EASINGS.enter);
  });

  it("motionCssVar() names the CSS token each scenario maps to", () => {
    expect(motionCssVar("modal")).toBe("var(--dur-modal)");
    expect(motionCssVar("button")).toBe("var(--dur-button-feedback)");
  });
});

describe("JS registry ⇄ CSS tokens parity (the two engines never drift)", () => {
  it("every scenario's cssVar exists in motion.css with the SAME ms value", () => {
    for (const s of SCENARIOS) {
      const spec = MOTION_DURATIONS[s];
      const re = new RegExp(`${spec.cssVar.replace(/[-]/g, "\\-")}:\\s*(\\d+)ms`);
      const m = MOTION_CSS.match(re);
      expect(m, `${s}: ${spec.cssVar} missing from motion.css`).not.toBeNull();
      expect(Number(m![1]), `${s}: CSS ${m![1]}ms != TS ${spec.ms}ms`).toBe(spec.ms);
    }
  });

  it("the easing tokens are declared once for CSS and JS with identical curves", () => {
    expect(MOTION_CSS).toContain("--ease-standard: cubic-bezier(0.2, 0.8, 0.2, 1)");
    expect(MOTION_CSS).toContain("--ease-enter: cubic-bezier(0.16, 1, 0.3, 1)");
    expect(MOTION_CSS).toContain("--ease-exit: cubic-bezier(0.4, 0, 1, 1)");
    expect(MOTION_CSS).toContain("--ease-spring: cubic-bezier(0.22, 1, 0.36, 1)");
    expect([...MOTION_EASINGS.standard]).toEqual([0.2, 0.8, 0.2, 1]);
    expect([...MOTION_EASINGS.spring]).toEqual([0.22, 1, 0.36, 1]);
  });

  it("the 8 scenario utility classes exist in motion.css", () => {
    for (const cls of [
      ".anim-button",
      ".anim-dropdown",
      ".anim-modal",
      ".anim-tab",
      ".anim-sidebar",
      ".anim-prompt",
      ".anim-content",
      ".anim-layout",
    ]) {
      expect(MOTION_CSS.includes(`${cls} {`), `${cls} missing`).toBe(true);
    }
  });

  it("prefers-reduced-motion stands down EVERY scenario utility", () => {
    const kill = MOTION_CSS.slice(MOTION_CSS.indexOf("@media (prefers-reduced-motion: reduce)"));
    for (const cls of [
      ".anim-button",
      ".anim-dropdown",
      ".anim-modal",
      ".anim-tab",
      ".anim-sidebar",
      ".anim-prompt",
      ".anim-content",
      ".anim-layout",
    ]) {
      expect(kill.includes(cls), `${cls} not covered by the reduced-motion kill`).toBe(true);
    }
  });

  it("the composited-property rule holds: scenario transitions animate transform/opacity (or layout-only morphs)", () => {
    // The GPU-friendly contract — no color/blur/filter in the scenario
    // utilities' TRANSITION lists (one-shot entrance filters are separate).
    const block = MOTION_CSS.slice(
      MOTION_CSS.indexOf("---- 1b"),
      MOTION_CSS.indexOf("---- 2 ·"),
    );
    for (const cls of [".anim-sidebar", ".anim-tab", ".anim-layout", ".anim-button"]) {
      const m = block.match(new RegExp(cls.replace(".", "\\.") + " \\{([\\s\\S]*?)\\}", ""));
      expect(m, cls).not.toBeNull();
      expect(m![1]).not.toMatch(/filter/);
    }
  });
});

describe("the React motion layer consumes the registry", () => {
  it("MotionContainer resolves --mb-dur from the scenario registry", () => {
    const src = read("src/components/motion/index.tsx");
    expect(src).toContain("scenario ? MOTION_DURATIONS[scenario].ms : undefined");
    expect(src).toContain('import {\n  MOTION_DURATIONS,\n  type MotionScenario,\n} from "@/lib/motion-tokens"');
  });
});

describe("key surfaces consume the tokens (not ad-hoc durations)", () => {
  it("dropdown + dialog + sheet + header + button + sidebar ride scenario tokens", () => {
    expect(read("src/components/ui/dropdown-menu.tsx")).toContain("duration-[var(--dur-dropdown)]");
    expect(read("src/components/ui/dialog.tsx")).toContain("duration-[var(--dur-modal)]");
    expect(read("src/components/chat/chat-workspace.tsx")).toContain("duration-[var(--dur-sidebar)]");
    expect(read("src/components/ui/button.tsx")).toContain(
      // Press-glass spring press (2026-12-22): the press dips and the
      // release springs home with the shared overshoot curve — a FIXED
      // curve, not an ad-hoc duration (press-glass.css documents it as the
      // "glass snaps home" easing, shared with the raw-button layer).
      "transform_.3s_cubic-bezier(0.34,1.56,0.64,1)",
    );
    expect(read("src/components/ui/button.tsx")).toContain("active:scale-[0.955]");
    // SHEET v2 (2026-12-23): the drawer rides a single inline-style
    // transition — sheet.tsx wires the .sheet-pane/.sheet-glass classes,
    // press-glass.css owns the curve + --dur-sidebar token. The tokens must
    // exist on BOTH surfaces so JS timing (SHEET_EXIT_MS fallback) and CSS
    // never drift apart.
    const sheet = read("src/components/ui/sheet.tsx");
    expect(sheet).toContain('"sheet-pane sheet-glass"');
    expect(sheet).toContain("data-sheet-pane");
    const pressGlass = read("src/app/press-glass.css");
    expect(pressGlass).toContain("var(--dur-sidebar, 260ms)");
    expect(pressGlass).toContain("var(--dur-modal, 210ms)");
    // REGRESSION (half-size / right-side / double-appear drawer bug,
    // 2026-12-23): the side anchor is INLINE (left/right style props), so
    // no unlayered stylesheet or utility conflict can ever strip the
    // drawer's fixed edge; and the exit is the SAME transition reversed
    // (no class-set swap → no re-appear-and-fade flash on close).
    expect(sheet).toContain('left: side === "left" ? 0 : undefined');
    expect(sheet).toContain('right: side === "right" ? 0 : undefined');
    // .sheet-glass must NEVER declare position or background:
    // press-glass.css is unlayered, so those beat Tailwind's layered
    // .fixed / bg-* utilities (the drawer rendered in-flow at half size
    // on the wrong side until the close-time switch).
    expect(pressGlass).not.toMatch(/\.sheet-glass\s*\{[^}]*\bposition\b/s);
    expect(pressGlass).not.toMatch(/\.sheet-glass\s*\{[^}]*\bbackground\b/s);
    expect(read("src/components/ui/sheet.tsx")).toContain("bg-background/85");
    expect(read("src/app/globals.css")).toContain("transition: width var(--dur-sidebar, 260ms)");
    // Reduced motion: the pane + scrim transitions stand down too.
    const kill = pressGlass.slice(pressGlass.indexOf("@media (prefers-reduced-motion: reduce)"));
    expect(kill).toContain(".sheet-pane");
    expect(kill).toContain(".sheet-scrim");
  });
});
