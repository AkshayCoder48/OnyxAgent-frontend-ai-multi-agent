"use client";

/**
 * THE ICON CELL — the ONE consistent icon container + optical-centering
 * system shared by the Modern tool UI (./modern/agent-trace) and the
 * Activity tool UI (./agent-activity-timeline). SVG alignment PRD §2:
 *
 *   · ONE cell size (20×20px) for EVERY activity type — summary rows,
 *     thinking rows, tool rows, question cards — in both tool UIs;
 *   · every icon renders at ONE size (17px) inside the cell, so the
 *     rail's X (the timeline column's centre) is always the cell's
 *     centre = the icon cell's centre;
 *   · the icon ARTWORK is optically centred inside the cell: the trace
 *     icons are hand-drawn on an 18×18 viewBox and the Tabler icons on a
 *     24×24 viewBox, and each drawing's INK sits off the box's centre by
 *     a measured amount (viewBox whitespace is not uniform). INK_OPTICAL
 *     carries, per icon, the measured translate — in viewBox units — that
 *     moves the artwork so its visible ink centre lands exactly on the
 *     cell's centre. The artwork itself is UNTOUCHED (same paths, strokes
 *     and fills — no redesign, no redraw), only its position inside the
 *     fixed cell is corrected;
 *   · the cell never shrinks or stretches (fixed px box, shrink-0), and
 *     the translated 17px glyph may overshoot the cell's edge by a
 *     fraction of a pixel — the cells live in an overflow-visible rail
 *     column, so nothing clips;
 *   · multiline text cannot move the icons: the rail column is a fixed
 *     20px flex column and only the CONTENT column grows.
 *
 * The offsets were MEASURED by rasterizing every icon and scanning the
 * true ink bounding box (scripts/measure-ink-bbox.js against the
 * /iconmeasure dev harness — every entry: viewBox, ink bbox, dx, dy).
 * A missing entry renders the glyph box-centred (the previous behaviour).
 */

import React from "react";
import { cn } from "@/lib/utils";

/**
 * Per-icon optical corrections: `[dx, dy]` in VIEWBOX units — the
 * translate that centres the artwork's VISUAL MASS (its dominant shape)
 * on the viewBox centre. Measured from the rasterized artwork; accent
 * strokes at the extremes never drag the correction (see the
 * ANCHOR-MASS PRINCIPLE note below). Only icons whose mass is measurably
 * off-centre carry a non-zero entry.
 */
export const INK_OPTICAL: Record<string, readonly [number, number]> = {
  // ── the Modern trace icons (18×18 viewBox) ──────────────────────────
  // ANCHOR-MASS PRINCIPLE (the 2026-12-29 realignment): the correction
  // centres the glyph's VISUAL MASS — its dominant shape — on the cell's
  // centre. Thin accent strokes at the artwork's extremes (the checklist's
  // corner check, the subagent's antenna dot) must NOT drag the correction:
  // chasing the full ink bbox over-shifted those glyphs by ~1px and the
  // icons visibly sat ABOVE their labels (user report + VLM-verified).
  //   · summary-checklist — the three lines are the anchor (their block is
  //     exactly centred); the check is a corner accent → no translate.
  //   · tool-subagent — the rounded body is the anchor (centred at 9.3/18);
  //     the antenna dot is an accent → no translate.
  "summary-checklist": [0, 0],
  "thinking-sparkle": [-0.08, -0.1],
  "tool-read_file": [-0.25, 0],
  "tool-edit_file": [-0.25, 0],
  "tool-create_file": [-0.25, 0],
  "tool-delete_file": [-0.25, 0],
  "tool-upload": [-0.25, 0],
  "tool-ocr": [-0.25, 0],
  "tool-subagent": [0, 0],
  "tool-skill": [-0.75, -0.21],
  "tool-mcp": [0, -0.4],
  "tool-chat": [0, 0.21],
  "tool-env": [0.04, -0.46],
  "tool-chart": [0, -0.19],
  "tool-memory": [0, -0.13],
  "tool-ask_user": [0, -0.15],
  "tool-todo": [-0.19, 0],
  "tool-generic": [0.25, -0.25],
  // ── the Activity UI's lucide icons (24×24 viewBox — the "tabler-*" keys
  //    are historical names; the icons are lucide-react components) ──────
  //    lucide "terminal" (prompt `>_`): ink spans y 4..20, symmetric about
  //    the box centre → no translate. lucide "check"/"list" likewise
  //    centred → no translate.
  "tabler-check": [0, 0],
  "tabler-list": [0, 0],
  "tabler-pencil": [-0.5, 0.5],
  "tabler-sparkles": [0.5, 0],
  "tabler-terminal": [0, 0],
};

export interface IconCellProps {
  /** The optical-correction key (INK_OPTICAL) — the icon's identity. */
  name: string;
  /** The icon node (an <svg>). Its own className keeps its size. */
  children: React.ReactNode;
  /** The icon's viewBox edge (18 for the trace icons, 24 for Tabler).
   *  Auto-detected when the child is a RAW <svg> carrying its own
   *  viewBox (the trace icons); component icons (the Tabler shim) render
   *  their svg internally, so callers pass vb={24} for them. */
  vb?: number;
  /** The icon's rendered edge in px (should be 17 everywhere). */
  size?: number;
  /** The cell's edge in px — 20 everywhere. */
  cell?: number;
  className?: string;
  /** Extra classes for the translated glyph wrapper. */
  innerClassName?: string;
}

/** Read the viewBox edge off a raw <svg> child element, if present. */
function viewBoxOf(children: React.ReactNode): number | undefined {
  const child = Array.isArray(children) ? children[0] : children;
  if (
    React.isValidElement(child) &&
    // A raw <svg> element (the trace icons) — not a component wrapper.
    typeof child.type === "string" &&
    child.type === "svg"
  ) {
    const vb = (child.props as { viewBox?: string }).viewBox;
    const m = vb?.match(/^\s*0\s+0\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s*$/);
    if (m) return Number(m[1]);
  }
  return undefined;
}

/**
 * ONE icon cell: a fixed `cell×cell` box that centres the (translated)
 * glyph. The rail column centers the CELL, so the icon's ink centre IS
 * the rail axis — vertically the row's geometry aligns the cell's centre
 * with the text line's centre (see the row layouts).
 */
export const IconCell = React.memo(function IconCell({
  name,
  children,
  vb: vbProp,
  size = 17,
  cell = 20,
  className,
  innerClassName,
}: IconCellProps) {
  const [dx, dy] = INK_OPTICAL[name] ?? [0, 0];
  // viewBox units → rendered px (auto-detect from a raw svg child; the
  // explicit prop wins — component icons must pass it).
  const vb = vbProp ?? viewBoxOf(children) ?? 18;
  const k = size / vb;
  const tx = dx * k;
  const ty = dy * k;
  return (
    <span
      aria-hidden
      className={cn(
        "flex shrink-0 items-center justify-center",
        className,
      )}
      style={{ width: cell, height: cell }}
    >
      <span
        className={cn("inline-flex shrink-0", innerClassName)}
        style={{
          width: size,
          height: size,
          ...(tx || ty
            ? { transform: `translate(${tx.toFixed(2)}px, ${ty.toFixed(2)}px)` }
            : null),
        }}
      >
        {children}
      </span>
    </span>
  );
});
