"use client";

import * as React from "react";

/**
 * Resizable sidebars — shared width state + a unified resize handle.
 *
 * TWO interactions, ONE code path: the handle uses Pointer Events with
 * pointer capture, so a mouse drag, a touch drag and a pen drag all resize
 * the sidebar identically (`touch-action: none` on the sash stops the page
 * from scrolling instead of resizing). The previous three hand-rolled
 * implementations (conversation sidebar, docked panels, file preview) were
 * mouse-only — touch devices and tablets got an inert edge.
 *
 * Persistence: `useResizableSidebar` keeps the width in React state and
 * trailing-debounces the localStorage write (once per drag, not per move),
 * so dimensions survive reloads, new tabs and navigation.
 */

export function useResizableSidebar(
  storageKey: string,
  defaultWidth: number,
  minWidth = 200,
  maxWidth = 500,
): [number, (w: number) => void] {
  const [width, setWidth] = React.useState(defaultWidth);

  // Load from localStorage on mount.
  React.useEffect(() => {
    try {
      const stored = localStorage.getItem(storageKey);
      if (stored) {
        const w = parseInt(stored, 10);
        if (!isNaN(w) && w >= minWidth && w <= maxWidth) {
          setWidth(w);
        }
      }
    } catch {}
  }, [storageKey, minWidth, maxWidth]);

  // ── DRAG-END PERSIST ────────────────────────────────────────────────────
  // setAndSave is called from pointermove handlers (up to ~60×/s). Updating
  // the in-memory state per move is fine (the sidebar tracks the pointer
  // live), but writing localStorage on every call is 60Hz disk I/O. Instead
  // the write is trailing-debounced: it fires once, PERSIST_DELAY_MS after
  // the LAST move — i.e. effectively at drag end — with a flush if the
  // consumer unmounts mid-drag (e.g. route change while dragging).
  const persistTimerRef = React.useRef<number | null>(null);
  const flushPersistRef = React.useRef<(() => void) | null>(null);

  React.useEffect(
    () => () => {
      if (persistTimerRef.current !== null) {
        window.clearTimeout(persistTimerRef.current);
        persistTimerRef.current = null;
        flushPersistRef.current?.(); // unmount mid-drag → persist now
        flushPersistRef.current = null;
      }
    },
    [],
  );

  const setAndSave = React.useCallback(
    (w: number) => {
      const clamped = Math.max(minWidth, Math.min(maxWidth, w));
      setWidth(clamped); // live width per move (cheap, in-memory)
      // Single deferred persist — replaces a localStorage write per move.
      if (persistTimerRef.current !== null) {
        window.clearTimeout(persistTimerRef.current);
      }
      const persist = () => {
        persistTimerRef.current = null;
        flushPersistRef.current = null;
        try {
          localStorage.setItem(storageKey, String(clamped));
        } catch {}
      };
      flushPersistRef.current = persist;
      persistTimerRef.current = window.setTimeout(persist, PERSIST_DELAY_MS);
    },
    [minWidth, maxWidth, storageKey],
  );

  return [width, setAndSave];
}

/** How long after the last pointer move the width is persisted (ms) — short
 *  enough to feel like "on release", long enough to swallow a whole drag. */
const PERSIST_DELAY_MS = 250;

interface SidebarResizeHandleProps {
  /** Which edge of the SIDEBAR the handle sits on. A left sidebar is
   *  widened by dragging RIGHT ("right" handle); a right sidebar is widened
   *  by dragging LEFT ("left" handle). */
  side: "left" | "right";
  /** Current sidebar width (px) — the drag starts from here. */
  width: number;
  minWidth: number;
  maxWidth: number;
  /** Live width per pointer move (parent state → inline style). */
  onWidthChange: (width: number) => void;
  /** Drag lifecycle notification — parents set data-resizing/data-dragging
   *  to suppress the CSS width transition while dragging. */
  onDragStateChange?: (dragging: boolean) => void;
  /** Double-click resets to this width. */
  resetWidth?: number;
  ariaLabel?: string;
  /** Visual thickness of the hit strip. */
  className?: string;
}

export function SidebarResizeHandle({
  side,
  width,
  minWidth,
  maxWidth,
  onWidthChange,
  onDragStateChange,
  resetWidth,
  ariaLabel = "Resize sidebar",
  className,
}: SidebarResizeHandleProps) {
  const [isDragging, setIsDragging] = React.useState(false);
  const dragRef = React.useRef<{ startX: number; startWidth: number } | null>(null);

  const setIsDraggingBoth = React.useCallback(
    (next: boolean) => {
      setIsDragging(next);
      onDragStateChange?.(next);
    },
    [onDragStateChange],
  );

  const onPointerDown = React.useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      // Mouse, touch and pen all arrive here. Capture the pointer so moves
      // keep flowing to this element even when the pointer leaves it (and
      // so a touch drag doesn't scroll/long-press the page).
      if (e.button !== 0 && e.pointerType === "mouse") return; // primary only
      e.preventDefault();
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        /* capture is best-effort; listeners below still work */
      }
      dragRef.current = { startX: e.clientX, startWidth: width };
      setIsDraggingBoth(true);
    },
    [width, setIsDraggingBoth],
  );

  const onPointerMove = React.useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag) return;
      const delta =
        side === "right" ? e.clientX - drag.startX : drag.startX - e.clientX;
      // Clamp BEFORE reporting — the parent state never leaves the bounds,
      // so the sidebar can never cover the workspace even mid-drag.
      const next = Math.max(minWidth, Math.min(maxWidth, drag.startWidth + delta));
      onWidthChange(next);
    },
    [side, onWidthChange, minWidth, maxWidth],
  );

  const endDrag = React.useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!dragRef.current) return;
      dragRef.current = null;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        /* already released */
      }
      setIsDraggingBoth(false);
    },
    [setIsDraggingBoth],
  );

  // Safety net: if the pointer is cancelled (touch interruption, device
  // switch, element removed) never leave the drag state stuck on.
  const onLostPointerCapture = React.useCallback(() => {
    if (dragRef.current) {
      dragRef.current = null;
      setIsDraggingBoth(false);
    }
  }, [setIsDraggingBoth]);

  const onDoubleClick = React.useCallback(() => {
    if (resetWidth !== undefined) onWidthChange(resetWidth);
  }, [resetWidth, onWidthChange]);

  return (
    <div
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={onLostPointerCapture}
      onDoubleClick={onDoubleClick}
      className={`group absolute inset-y-0 z-40 cursor-col-resize touch-none select-none transition-colors ${
        side === "right" ? "right-0" : "left-0"
      } ${isDragging ? "bg-primary/40" : "bg-transparent hover:bg-primary/30"} ${className ?? ""}`}
      style={{ width: isDragging ? 3 : 5 }}
      role="separator"
      aria-orientation="vertical"
      aria-label={ariaLabel}
      title={resetWidth !== undefined ? "Drag to resize — double-click to reset" : "Drag to resize"}
    >
      {/* Invisible wider hit area for easier grabbing (mouse AND finger). */}
      <div className="absolute inset-y-0 -inset-x-2" />
    </div>
  );
}

/** @deprecated Use `SidebarResizeHandle` (pointer events: mouse + touch). */
export function ResizeHandle(props: {
  storageKey: string;
  defaultWidth: number;
  minWidth?: number;
  maxWidth?: number;
  onResize?: (width: number) => void;
  side?: "left" | "right";
}) {
  return (
    <SidebarResizeHandle
      side={props.side ?? "left"}
      width={props.defaultWidth}
      minWidth={props.minWidth ?? 200}
      maxWidth={props.maxWidth ?? 500}
      onWidthChange={props.onResize ?? (() => {})}
      resetWidth={props.defaultWidth}
    />
  );
}
