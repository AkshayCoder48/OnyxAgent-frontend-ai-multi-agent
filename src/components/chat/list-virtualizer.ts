"use client";

import * as React from "react";

/**
 * Seamless viewport virtualizer for arbitrarily large lists (expanded
 * ActivityBars with 100+ tool cards, TimelineSidebar with 1,100+ steps).
 *
 * ZERO artificial pagination / "Show more" limits: 100% of items live on one
 * continuous scroll track. Even when the user expands EVERY ActivityBar and
 * EVERY ToolCallCard across a massive conversation, only the items intersecting
 * the visible viewport (± overscan) are mounted in the DOM. Off-screen
 * expanded bars collapse their inner DOM to a single height-preserving spacer
 * so scroll position never jumps.
 *
 * Supports two scroll topologies:
 *   1. ownScrollContainer = true  → the containerRef itself scrolls (TimelineSidebar).
 *   2. ownScrollContainer = false → list sits inside an ancestor overflow-y scroller
 *      (ActivityBar inside ChatContainer). Viewport offset is measured via
 *      scrollerRect.top - listRect.top so outer virtualization spacers and
 *      sibling expansions above are accounted for automatically.
 */

export interface VirtualWindow {
  /** Inclusive first index to render (0 when empty or off-screen). */
  start: number;
  /** Inclusive last index to render (-1 when empty or completely off-screen). */
  end: number;
  /** Spacer height in px above the rendered slice (or full height when off-screen). */
  topPad: number;
  /** Spacer height in px below the rendered slice. */
  bottomPad: number;
  /** Total estimated/measured height of all items in px. */
  totalHeight: number;
  /** True when viewport slicing is actively reducing the mounted set. */
  virtualized: boolean;
}

/** Prefix-sum heights: offsets[i] = top of item i; offsets[count] = totalHeight. */
export function buildItemOffsets(
  count: number,
  getKey: (index: number) => string,
  heights: ReadonlyMap<string, number>,
  estimatedHeight: number,
): Float64Array {
  const offsets = new Float64Array(count + 1);
  const fallback = Math.max(1, estimatedHeight);
  for (let i = 0; i < count; i++) {
    const h = heights.get(getKey(i));
    offsets[i + 1] = offsets[i]! + (h !== undefined && h > 0 ? h : fallback);
  }
  return offsets;
}

/** Lowest index i in [0, n] with offsets[i] >= target. */
export function lowerBoundOffset(offsets: Float64Array, target: number): number {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Pure window calculation (100% deterministic & unit-testable).
 *
 * - Returns render-all when viewportHeight <= 0 (SSR / jsdom without layout)
 *   or when count < minVirtualizeCount.
 * - When the list is completely outside [viewportTop - overscanPx, viewportBottom + overscanPx],
 *   returns end = -1 and topPad = totalHeight so off-screen expanded sections mount
 *   ZERO child DOM nodes while holding exact scroll geometry.
 */
export function computeVirtualWindow(
  offsets: Float64Array,
  viewportTop: number,
  viewportHeight: number,
  overscan: number,
  estimatedHeight: number,
  minVirtualizeCount = 24,
): VirtualWindow {
  const count = offsets.length - 1;
  if (count <= 0) {
    return { start: 0, end: -1, topPad: 0, bottomPad: 0, totalHeight: 0, virtualized: false };
  }
  const totalHeight = offsets[count] ?? 0;

  if (viewportHeight <= 0 || count < minVirtualizeCount) {
    return {
      start: 0,
      end: count - 1,
      topPad: 0,
      bottomPad: 0,
      totalHeight,
      virtualized: false,
    };
  }

  const overscanPx = Math.max(120, overscan * Math.max(16, estimatedHeight));
  const visTop = viewportTop;
  const visBottom = viewportTop + viewportHeight;

  // Completely outside viewport (+ buffer): unmount all children, preserve height.
  if (visBottom + overscanPx < 0 || visTop - overscanPx > totalHeight) {
    return {
      start: 0,
      end: -1,
      topPad: totalHeight,
      bottomPad: 0,
      totalHeight,
      virtualized: true,
    };
  }

  const clampedTop = Math.max(0, visTop);
  const clampedBottom = Math.min(totalHeight, Math.max(clampedTop, visBottom));

  const firstIdx = Math.max(0, lowerBoundOffset(offsets, clampedTop) - 1);
  const lastIdx = Math.min(count - 1, Math.max(firstIdx, lowerBoundOffset(offsets, clampedBottom)));

  const start = Math.max(0, firstIdx - overscan);
  const end = Math.min(count - 1, lastIdx + overscan);

  const topPad = start > 0 ? Math.max(0, offsets[start] ?? 0) : 0;
  const bottomPad = end < count - 1 ? Math.max(0, totalHeight - (offsets[end + 1] ?? totalHeight)) : 0;

  return {
    start,
    end,
    topPad,
    bottomPad,
    totalHeight,
    virtualized: true,
  };
}

function findScrollAncestor(from: HTMLElement | null): HTMLElement | null {
  let el: HTMLElement | null = from ? from.parentElement : null;
  for (let hops = 0; el && hops < 12; hops++) {
    const oy = window.getComputedStyle(el).overflowY;
    if (oy === "auto" || oy === "scroll") return el;
    el = el.parentElement;
  }
  return null;
}

export interface UseVirtualListOptions {
  count: number;
  getKey: (index: number) => string;
  containerRef: React.RefObject<HTMLElement | null>;
  estimatedItemHeight?: number;
  overscan?: number;
  minVirtualizeCount?: number;
  /** True when containerRef itself is the overflow-y scroll container. */
  ownScrollContainer?: boolean;
  enabled?: boolean;
}

export interface UseVirtualListResult extends VirtualWindow {
  /** Attach to each mounted row wrapper to keep height cache accurate. */
  measureRef: (index: number, el: HTMLElement | null) => void;
  /** Returns a referentially stable ref callback for `index` so React never
   *  detaches/re-observes ResizeObserver on parent re-renders. */
  getRowRef: (index: number) => (el: HTMLElement | null) => void;
}

export function useVirtualList({
  count,
  getKey,
  containerRef,
  estimatedItemHeight = 44,
  overscan = 8,
  minVirtualizeCount = 24,
  ownScrollContainer = false,
  enabled = true,
}: UseVirtualListOptions): UseVirtualListResult {
  const heightsRef = React.useRef<Map<string, number>>(new Map());
  const [heightsVersion, bumpHeights] = React.useReducer((v: number) => v + 1, 0);

  const getKeyRef = React.useRef(getKey);
  getKeyRef.current = getKey;

  const [viewport, setViewport] = React.useState<{ top: number; height: number }>({
    top: 0,
    height: 0,
  });

  const offsets = React.useMemo(() => {
    void heightsVersion;
    return buildItemOffsets(count, getKeyRef.current, heightsRef.current, estimatedItemHeight);
  }, [count, estimatedItemHeight, heightsVersion]);

  const offsetsRef = React.useRef(offsets);
  offsetsRef.current = offsets;
  const paramsRef = React.useRef({ overscan, estimatedItemHeight, minVirtualizeCount, enabled });
  paramsRef.current = { overscan, estimatedItemHeight, minVirtualizeCount, enabled };

  // Gate scroll updates on actual [start, end] changes so scrolling inside the
  // same mounted slice triggers ZERO React re-renders (>95% fewer scroll renders).
  const lastWinRef = React.useRef<{ start: number; end: number; virtualized: boolean; height: number }>({
    start: -1,
    end: -1,
    virtualized: false,
    height: 0,
  });

  // Subscribe to scroll + resize of the driving scroll container.
  React.useEffect(() => {
    if (!enabled) return;
    const node = containerRef.current;
    if (!node || typeof window === "undefined") return;

    const scroller = ownScrollContainer ? node : findScrollAncestor(node);
    if (!scroller) return;

    let raf = 0;
    const readViewport = () => {
      const currentNode = containerRef.current;
      if (!currentNode) return;
      const nextHeight = scroller.clientHeight;
      if (nextHeight <= 0) return;
      let nextTop: number;
      if (ownScrollContainer) {
        nextTop = scroller.scrollTop;
      } else {
        const scrollerRect = scroller.getBoundingClientRect();
        const listRect = currentNode.getBoundingClientRect();
        nextTop = scrollerRect.top - listRect.top;
      }
      const qTop = Math.round(nextTop / 16) * 16;
      const p = paramsRef.current;
      const nextWin = computeVirtualWindow(
        offsetsRef.current,
        qTop,
        p.enabled ? nextHeight : 0,
        p.overscan,
        p.estimatedItemHeight,
        p.minVirtualizeCount,
      );
      const prevWin = lastWinRef.current;
      if (
        prevWin.start === nextWin.start &&
        prevWin.end === nextWin.end &&
        prevWin.virtualized === nextWin.virtualized &&
        prevWin.height === nextHeight
      ) {
        return;
      }
      setViewport((prev) =>
        prev.top === qTop && prev.height === nextHeight ? prev : { top: qTop, height: nextHeight },
      );
    };

    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        readViewport();
      });
    };

    readViewport();
    scroller.addEventListener("scroll", schedule, { passive: true });

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(schedule);
      ro.observe(scroller);
    }

    return () => {
      scroller.removeEventListener("scroll", schedule);
      if (raf) cancelAnimationFrame(raf);
      ro?.disconnect();
    };
  }, [containerRef, ownScrollContainer, enabled, count]);

  // Row height measurement via a single shared ResizeObserver.
  // Coalesce bumpHeights() in rAF so layout shifts never trigger synchronous
  // React updates inside ResizeObserver (fixes ResizeObserver loop errors).
  const rowElsRef = React.useRef<Map<number, HTMLElement>>(new Map());
  const roRef = React.useRef<ResizeObserver | null>(null);
  const heightRafRef = React.useRef<number>(0);

  const measureRef = React.useCallback((index: number, el: HTMLElement | null) => {
    if (!roRef.current && typeof ResizeObserver !== "undefined") {
      roRef.current = new ResizeObserver((entries) => {
        let changed = false;
        for (const entry of entries) {
          const target = entry.target as HTMLElement;
          const idxAttr = target.dataset.vlistIdx;
          if (idxAttr === undefined) continue;
          const idx = Number(idxAttr);
          if (!Number.isFinite(idx) || idx < 0) continue;
          const key = getKeyRef.current(idx);
          if (!key) continue;
          const h = Math.max(
            1,
            (entry.contentRect?.height ?? 0) || target.offsetHeight || 0,
          );
          const prev = heightsRef.current.get(key);
          if (prev === undefined || Math.abs(h - prev) > 2) {
            heightsRef.current.set(key, h);
            changed = true;
          }
        }
        if (changed && !heightRafRef.current) {
          heightRafRef.current = requestAnimationFrame(() => {
            heightRafRef.current = 0;
            bumpHeights();
          });
        }
      });
    }

    const prevEl = rowElsRef.current.get(index);
    if (prevEl === el) {
      if (el) el.dataset.vlistIdx = String(index);
      return;
    }
    if (prevEl && roRef.current) {
      roRef.current.unobserve(prevEl);
    }
    if (el) {
      el.dataset.vlistIdx = String(index);
      rowElsRef.current.set(index, el);
      roRef.current?.observe(el);
    } else {
      rowElsRef.current.delete(index);
    }
  }, []);

  const rowRefCallbacksRef = React.useRef<Map<number, (el: HTMLElement | null) => void>>(new Map());
  const getRowRef = React.useCallback(
    (index: number) => {
      let cb = rowRefCallbacksRef.current.get(index);
      if (!cb) {
        cb = (el: HTMLElement | null) => measureRef(index, el);
        rowRefCallbacksRef.current.set(index, cb);
      }
      return cb;
    },
    [measureRef],
  );

  React.useEffect(
    () => () => {
      if (heightRafRef.current) {
        cancelAnimationFrame(heightRafRef.current);
        heightRafRef.current = 0;
      }
      roRef.current?.disconnect();
      roRef.current = null;
    },
    [],
  );

  const win = computeVirtualWindow(
    offsets,
    viewport.top,
    enabled ? viewport.height : 0,
    overscan,
    estimatedItemHeight,
    minVirtualizeCount,
  );
  lastWinRef.current = {
    start: win.start,
    end: win.end,
    virtualized: win.virtualized,
    height: viewport.height,
  };

  return { ...win, measureRef, getRowRef };
}
