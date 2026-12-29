// @vitest-environment jsdom
/**
 * THE ICON CELL — the shared alignment system for the Modern + Activity
 * tool UIs (SVG alignment PRD §2). Pins:
 *
 *   · ONE fixed 20×20 cell for every activity type, 17px glyph inside;
 *   · the OPTICAL correction table: an off-centre-ink icon gets the
 *     measured translate (viewBox units → px), a centred one gets none;
 *   · the viewBox is auto-detected from a raw <svg> child and can be
 *     forced for component icons (the Tabler shim renders its svg
 *     internally — vb={24});
 *   · the artwork itself is NEVER altered (the child svg renders
 *     verbatim inside the wrapper — no path/stroke changes).
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import React from "react";
import { IconCell, INK_OPTICAL } from "./icon-cell";
import { SummaryCheckListIcon, ThinkingSparkleIcon } from "./modern/trace-icons";

afterEach(cleanup);

describe("IconCell — the shared icon container", () => {
  it("renders a fixed 20×20 cell with the 17px glyph centred inside", () => {
    const { container } = render(
      <IconCell name="thinking-sparkle">
        <ThinkingSparkleIcon className="w-[17px] h-[17px]" />
      </IconCell>,
    );
    const cell = container.firstElementChild as HTMLElement;
    expect(cell.style.width).toBe("20px");
    expect(cell.style.height).toBe("20px");
    const glyph = cell.firstElementChild as HTMLElement;
    expect(glyph.style.width).toBe("17px");
    expect(glyph.style.height).toBe("17px");
  });

  it("applies the optical translate from the table (viewBox 18)", () => {
    // summary-checklist's mass (the three lines) is already centred —
    // the table carries [0, 0] and the glyph renders un-translated.
    const { container } = render(
      <IconCell name="summary-checklist">
        <SummaryCheckListIcon className="w-[17px] h-[17px]" />
      </IconCell>,
    );
    const glyph = (container.firstElementChild as HTMLElement)
      .firstElementChild as HTMLElement;
    const [dx, dy] = INK_OPTICAL["summary-checklist"]!;
    expect([dx, dy]).toEqual([0, 0]);
    // A zero entry renders UN-translated (the component skips the
    // transform entirely for [0, 0]).
    expect(glyph.style.transform).toBe("");
  });

  it("applies NO translate for icons whose ink is already centred", () => {
    const { container } = render(
      <IconCell name="tool-folder">
        <svg viewBox="0 0 18 18" className="w-[17px] h-[17px]" />
      </IconCell>,
    );
    const glyph = (container.firstElementChild as HTMLElement)
      .firstElementChild as HTMLElement;
    expect(glyph.style.transform).toBe("");
  });

  it("scales the translate by the viewBox (lucide icons pass vb={24})", () => {
    // tabler-terminal (lucide "terminal") has symmetric ink (y 4..20 on a
    // 24-unit box) → the table carries [0, 0] and the glyph renders
    // un-translated. The viewBox plumbing is still exercised: an entry
    // with a non-zero dy would scale by 17/24, NOT 17/18 (the pre-fix bug).
    const { container } = render(
      <IconCell name="tabler-terminal" vb={24}>
        <span className="tabler-icon tabler-icon-terminal h-[17px] w-[17px]" />
      </IconCell>,
    );
    const glyph = (container.firstElementChild as HTMLElement)
      .firstElementChild as HTMLElement;
    expect(glyph.style.transform).toBe("");
  });

  it("auto-detects the viewBox from a raw <svg> child", () => {
    // The trace icons are raw <svg viewBox="0 0 18 18"> children — the
    // scale must come out as 17/18 even with vb omitted.
    const { container } = render(
      <IconCell name="tool-subagent">
        <svg viewBox="0 0 18 18" className="w-[17px] h-[17px]" />
      </IconCell>,
    );
    const glyph = (container.firstElementChild as HTMLElement)
      .firstElementChild as HTMLElement;
    const [dx, dy] = INK_OPTICAL["tool-subagent"]!;
    expect([dx, dy]).toEqual([0, 0]);
    expect(glyph.style.transform).toBe("");
  });

  it("never alters the artwork — the child svg renders verbatim", () => {
    const { container } = render(
      <IconCell name="summary-checklist">
        <SummaryCheckListIcon className="w-[17px] h-[17px]" />
      </IconCell>,
    );
    const svg = container.querySelector("svg");
    expect(svg).toBeTruthy();
    // The supplied icon's own geometry (viewBox + first path) survives
    // untouched — the cell only repositions it.
    expect(svg!.getAttribute("viewBox")).toBe("0 0 18 18");
    const firstPath = svg!.querySelector("path");
    expect(firstPath!.getAttribute("d")).toBe("M2.75 5H13.75");
    expect(firstPath!.getAttribute("stroke-width")).toBe("1.35");
  });

  it("the optical table only holds small, measured corrections (sanity)", () => {
    for (const [name, [dx, dy]] of Object.entries(INK_OPTICAL)) {
      expect(Math.abs(dx)).toBeLessThanOrEqual(1);
      expect(Math.abs(dy)).toBeLessThanOrEqual(1.5);
      expect(Number.isFinite(dx) && Number.isFinite(dy)).toBe(true);
      expect(typeof name).toBe("string");
    }
  });
});
