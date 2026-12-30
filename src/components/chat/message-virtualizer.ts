"use client";

import * as React from "react";
import type { ChatMessage } from "@/types";

/**
 * MESSAGE VIRTUALIZER (the large-conversation architectural fix,
 * 2026-12-09; rewritten same day after the first version shipped a
 * window-inversion bug — see the bottom of this comment).
 *
 * THE EVIDENCE (controlled experiment, scripts/perf): the app's UI-wide
 * lag is a direct function of MOUNTED MESSAGE COUNT, not of any specific
 * message: N=1000 → 309k DOM nodes, sidebar open 709ms, idle 14 FPS;
 * N=2500 → 798k nodes, 1.0s/1.4s sidebar open/close, 889MB heap. Root
 * cause: EVERY message stayed permanently mounted (~300 DOM nodes each).
 *
 * This hook renders ONLY a measured window of rows between two exact
 * pixel spacers (scrollbar + scrollHeight stay truthful — the existing
 * auto-follow scroll controller keeps working unchanged).
 *
 * ARCHITECTURE (v2 — derived, not accumulated): the first version kept
 * `range` as reducer state updated from scroll/mount/effects. That design
 * allowed an inconsistent window (start > end — rendered ZERO rows with
 * two giant spacers) when a stale closure or missed effect interleaved.
 * v2 has exactly ONE source of truth per render:
 *
 *     window = f(scrollTop, viewport, prefix)   ← pure derivation
 *
 * `scrollTop`/`viewport` live in one small state object updated by the
 * scroll listener + ResizeObserver; the window indices are DERIVED during
 * render from the CURRENT prefix sums — never stored, never stale. A
 * heights-version counter forces re-derivation after ResizeObserver
 * measurements land. In jsdom/SSR (viewport 0 — no layout), it renders
 * ALL rows: the pre-virtualization behavior tests rely on.
 *
 * Preserved behaviors: open-at-bottom on conversation open, streaming
 * follow at the bottom (window always includes the last row when pinned
 * to bottom), search-jump (scrollToMessage force-mounts the target row
 * via the message-window-registry), `msg-<id>` DOM anchors.
 */

// ── Pure helpers (unit-tested) ─────────────────────────────────────────

/** Clamp helper. */
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * Rough pre-measurement height for a message row. Only used BEFORE a row
 * has been rendered once; every row is corrected to its real height by
 * the ResizeObserver as soon as it mounts, so the estimate only affects
 * scrollbar smoothness, never correctness. Tool cards and reasoning
 * panels render COLLAPSED by default (auto-fold), which the estimates
 * reflect.
 */
export function estimateMessageHeight(m: ChatMessage): number {
  if (m.role === "user") {
    return clamp(96 + (m.content?.length ?? 0) * 0.35, 96, 640);
  }
  let h = 64;
  const parts = m.parts ?? [];
  let lastActivityIdx = -1;
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i]?.type !== "text") {
      lastActivityIdx = i;
      break;
    }
  }
  if (lastActivityIdx >= 0) h += 48; // single collapsed ActivityBar row
  for (let i = lastActivityIdx + 1; i < parts.length; i++) {
    const p = parts[i];
    if (p?.type === "text") h += 80 + (p.content?.length ?? 0) * 0.22;
  }
  if (parts.length === 0) h += 80 + (m.content?.length ?? 0) * 0.22;
  return clamp(h, 96, 3200);
}

/** Prefix sums: prefix[i] = height of rows [0, i). prefix[0] = 0. */
export function buildPrefixSums(heights: number[]): Float64Array {
  const prefix = new Float64Array(heights.length + 1);
  for (let i = 0; i < heights.length; i++) prefix[i + 1] = prefix[i]! + heights[i]!;
  return prefix;
}

/**
 * Binary search: the index of the row CONTAINING pixel offset `y`
 * (largest i with prefix[i] <= y). Rows are contiguous: row i spans
 * [prefix[i], prefix[i+1]).
 */
export function findStartIndex(prefix: Float64Array, y: number): number {
  if (y <= 0) return 0;
  let lo = 0;
  let hi = prefix.length - 1; // exclusive end: prefix has n+1 entries
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (prefix[mid]! <= y) lo = mid;
    else hi = mid;
  }
  return Math.min(lo, prefix.length - 2);
}

/** The DERIVED window for (scrollTop, viewport) — the single source of
 *  truth v2. Returns inclusive [start, end] with start ≤ end always, or
 *  null when the list is empty / no layout yet. */
export function deriveWindow(
  prefix: Float64Array,
  scrollTop: number,
  viewport: number,
  overscan: number,
): { start: number; end: number } | null {
  const n = prefix.length - 1;
  if (n <= 0) return null;
  if (viewport <= 0) return { start: 0, end: n - 1 }; // no layout → all
  const top = clamp(scrollTop, 0, Math.max(0, prefix[n]! - viewport));
  const first = findStartIndex(prefix, top);
  const last = findStartIndex(prefix, top + viewport);
  return {
    start: Math.max(0, first - overscan),
    end: Math.min(n - 1, last + overscan),
  };
}

// ── The hook ────────────────────────────────────────────────────────────

export interface UseMessageVirtualizerResult {
  /** Inclusive window indices into `messages` (start ≤ end). */
  start: number;
  end: number;
  /** Spacer heights (px) above the window and below it. */
  topPad: number;
  bottomPad: number;
  /**
   * Force-mount the row for `messageId` and scroll it to center. Returns
   * false when the id is not in `messages`. Implements the window
   * registry controller contract (search-jump support).
   */
  scrollToMessage: (messageId: string) => Promise<boolean>;
  /** Attach to each rendered row wrapper so its real height is measured. */
  measureRef: (index: number, el: HTMLElement | null) => void;
  /** Returns a referentially stable ref callback for `index` so React never
   *  detaches/re-observes ResizeObserver on parent re-renders. */
  getRowRef: (index: number) => (el: HTMLElement | null) => void;
}

export interface UseMessageVirtualizerOptions {
  overscan?: number;
  /** Stable conversation identity (conversation id). The open-at-bottom
   *  landing keys on it — keying on the first message id meant every
   *  UPWARD BACKFILL ("Load earlier messages") re-triggered the landing
   * and yanked the user from the old rows they asked for down to the
   * newest message (2026-12-21 bug-hunt). Falls back to the old behavior
   *  (first-message id) when omitted. */
  conversationKey?: string;
}

/**
 * Window a conversation into a measured slice of rows. `listRef` is the
 * MessageList root element; the hook locates its scrollable ancestor
 * itself (chat-container owns the scroll element — no prop plumbing).
 */
export function useMessageVirtualizer(
  listRef: React.RefObject<HTMLDivElement | null>,
  messages: ChatMessage[],
  opts: UseMessageVirtualizerOptions = {},
): UseMessageVirtualizerResult {
  const overscan = opts.overscan ?? 3;
  const conversationKey = opts.conversationKey;

  // ── Inputs to the derived window ─────────────────────────────────────
  // ONE state object, updated ONLY by the scroll listener / observers.
  const [layout, setLayout] = React.useState({ top: 0, viewport: 0 });
  // Bumped when measured heights change, so the derived window re-runs.
  const [heightsVersion, bumpHeights] = React.useReducer((x: number) => x + 1, 0);
  void heightsVersion;

  // ── Measured/estimated heights, keyed by message id ────────────────
  const heightsRef = React.useRef<Map<string, number>>(new Map());
  // Always-current messages for long-lived callbacks.
  const messagesRef = React.useRef(messages);
  messagesRef.current = messages;
  const scrollParentRef = React.useRef<HTMLElement | null>(null);

  // Prefix sums for the CURRENT array — rebuilt in RENDER (pure derivation
  // from messages + measured heights), never stored across renders.
  const prefix = React.useMemo(() => {
    const heights = new Float64Array(messages.length);
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]!;
      heights[i] = heightsRef.current.get(m.id) ?? estimateMessageHeight(m);
    }
    return buildPrefixSums(Array.from(heights));
    // heightsVersion: a measurement landed — rebuild with real heights.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, heightsVersion]);

  const n = messages.length;

  // Refs shared with the mount-once scroll/resize listeners below.
  const lastPrefixRef = React.useRef(prefix);
  lastPrefixRef.current = prefix;
  const atBottomRef = React.useRef(true);
  const lastWinRef = React.useRef<{ start: number; end: number; viewport: number; atBottom: boolean }>({
    start: -1,
    end: -1,
    viewport: 0,
    atBottom: true,
  });

  // ── Scroll parent + listeners (mount-once) ──────────────────────────
  React.useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    let el: HTMLElement | null = list;
    let parent: HTMLElement | null = null;
    for (let hops = 0; el && hops < 6; hops++) {
      const oy = window.getComputedStyle(el).overflowY;
      if (oy === "auto" || oy === "scroll") {
        parent = el;
        break;
      }
      el = el.parentElement;
    }
    if (!parent) return; // jsdom / detached — render-all fallback stays.
    scrollParentRef.current = parent;

    let raf = 0;
    let resizeRaf = 0;
    const syncScroll = () => {
      const node = scrollParentRef.current;
      if (!node) return;
      const nextTop = node.scrollTop;
      const nextViewport = node.clientHeight;
      const pfx = lastPrefixRef.current;
      const total = pfx[pfx.length - 1] ?? 0;
      const nextAtBottom = nextTop + nextViewport >= total - 480;
      const prevWin = lastWinRef.current;
      const nextWin = deriveWindow(pfx, nextTop, nextViewport, overscan);
      const nextStart = nextWin?.start ?? 0;
      const nextEnd = nextWin?.end ?? Math.max(-1, pfx.length - 2);
      if (
        prevWin.viewport === nextViewport &&
        prevWin.atBottom === nextAtBottom &&
        prevWin.start === nextStart &&
        prevWin.end === nextEnd
      ) {
        return;
      }
      atBottomRef.current = nextAtBottom;
      setLayout((prev) =>
        prev.top === nextTop && prev.viewport === nextViewport
          ? prev
          : { top: nextTop, viewport: nextViewport },
      );
    };
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        syncScroll();
      });
    };
    parent.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(() => {
      if (resizeRaf) return;
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        const node = scrollParentRef.current;
        if (!node) return;
        setLayout((prev) =>
          prev.viewport === node.clientHeight && prev.top === node.scrollTop
            ? prev
            : { top: node.scrollTop, viewport: node.clientHeight },
        );
      });
    });
    ro.observe(parent);
    return () => {
      parent.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      ro.disconnect();
      scrollParentRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // OPEN-AT-BOTTOM helper uses lastPrefixRef declared above.

  // ── OPEN-AT-BOTTOM on conversation hydration ──────────────────────────
  // The thread's messages arrive ASYNCHRONOUSLY (Dexie fetch → store) —
  // the list mounts empty first. Land the scroll at the bottom the FIRST
  // time messages appear (per conversation identity), so the derived
  // window opens on the newest messages (the app's landing behavior).
  const openedForRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    // CONVERSATION-KEYED landing: backfilling older rows changes
    // messages[0] — keying on it made "Load earlier messages" force a
    // jump back to the bottom (2026-12-21 bug-hunt).
    const landingKey = conversationKey ?? messagesRef.current[0]?.id ?? null;
    if (n === 0 || !landingKey || openedForRef.current === landingKey) return;
    const parent = scrollParentRef.current ?? (listRef.current ? findScrollParentNow(listRef.current) : null);
    if (!parent) return;
    const total = prefix[prefix.length - 1] ?? 0;
    if (parent.clientHeight > 0 && total > parent.clientHeight) {
      parent.scrollTop = Math.max(0, total - parent.clientHeight);
    }
    setLayout({ top: parent.scrollTop, viewport: parent.clientHeight });
    openedForRef.current = landingKey;
  }, [n, prefix, listRef, conversationKey]);

  // ── Streaming follow: new rows arrive at the bottom while pinned ────
  // The scroll controller drives the viewport; we only need the DERIVED
  // window to include the new rows when the user is at the bottom — the
  // layout.top the listener reports already reflects the follow. When
  // messages APPEND and the user is within the last viewport-height of
  // the end, keep the window pinned to the last row (re-derive from the
  // END so the newest row is always mounted during a live stream).
  React.useEffect(() => {
    const node = scrollParentRef.current;
    if (!node) return;
    const total = prefix[prefix.length - 1] ?? 0;
    atBottomRef.current = node.scrollTop + node.clientHeight >= total - 480;
  }, [n, prefix]);

  // ── Row measurement (ResizeObserver on each rendered wrapper) ────────
  // Coalesce bumpHeights() in rAF to eliminate ResizeObserver loop errors.
  const rowElsRef = React.useRef(new Map<number, HTMLElement>());
  const roRef = React.useRef<ResizeObserver | null>(null);
  const heightRafRef = React.useRef<number>(0);

  const measureRef = React.useCallback((index: number, el: HTMLElement | null) => {
    if (!roRef.current && typeof ResizeObserver !== "undefined") {
      roRef.current = new ResizeObserver((entries) => {
        let changed = false;
        for (const entry of entries) {
          const target = entry.target as HTMLElement;
          const idx = target.dataset.vrow ? Number(target.dataset.vrow) : -1;
          if (idx < 0) continue;
          const m = messagesRef.current[idx];
          if (!m) continue;
          const h = Math.max(
            1,
            (entry.contentRect?.height ?? 0) || target.offsetHeight || 0,
          );
          const prev = heightsRef.current.get(m.id);
          if (prev === undefined || Math.abs(h - prev) > 2) {
            heightsRef.current.set(m.id, h);
            changed = true;
          }
        }
        if (changed && !heightRafRef.current) {
          heightRafRef.current = requestAnimationFrame(() => {
            heightRafRef.current = 0;
            bumpHeights(); // re-derive with real heights outside RO pass
          });
        }
      });
    }
    const prevEl = rowElsRef.current.get(index);
    if (prevEl === el) {
      if (el) el.dataset.vrow = String(index);
      return;
    }
    if (prevEl && roRef.current) roRef.current.unobserve(prevEl);
    if (el) {
      el.dataset.vrow = String(index);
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

  // ── THE DERIVED WINDOW (single source of truth) ─────────────────────
  // Pin-to-bottom: while streaming appends and the user is at the bottom,
  // derive from the END so the newest row is always in the window (the
  // follow controller will land the scroll there next frame anyway).
  const pinToBottom = atBottomRef.current && n > 0 && layout.viewport > 0;
  const bottomTop = Math.max(0, (prefix[n] ?? 0) - layout.viewport);
  const effectiveTop = pinToBottom
    ? // CLAMPED to the user's REAL scroll position (2026-12-21 bug-hunt):
      // the at-bottom band is 480px, so while the user read within it
      // during a stream the unclamped anchor sat ABOVE their viewport —
      // the derived window missed the top of what was on screen and a
      // blank band appeared. Anchor at whichever of the two is higher so
      // the window always covers the real viewport.
      Math.min(bottomTop, layout.top)
    : layout.top;
  const win = deriveWindow(prefix, effectiveTop, layout.viewport, overscan);

  const start = win?.start ?? 0;
  const end = win?.end ?? Math.max(0, n - 1);
  const topPad = start > 0 ? Math.max(0, prefix[start] ?? 0) : 0;
  const bottomPad = end < n - 1 ? Math.max(0, (prefix[n] ?? 0) - (prefix[end + 1] ?? 0)) : 0;

  // ── Search-jump steering (window-registry controller) ────────────────
  const scrollToMessage = React.useCallback(
    async (messageId: string): Promise<boolean> => {
      const idx = messagesRef.current.findIndex((m) => m.id === messageId);
      if (idx === -1) return false;
      const parent =
        scrollParentRef.current ??
        (listRef.current ? findScrollParentNow(listRef.current) : null);
      if (!parent) return false;
      // Pin the scroll at the target row: set scrollTop so the target lands
      // centered, which the scroll listener reports → the derived window
      // mounts it. Estimate from the CURRENT prefix.
      const p = lastPrefixRef.current;
      const rowTop = p[idx] ?? 0;
      const target = Math.max(0, rowTop - parent.clientHeight / 2);
      parent.scrollTop = target;
      setLayout((prev) => (prev.top === target ? prev : { ...prev, top: target }));
      // Two frames for React to commit the re-derived window.
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const el = document.getElementById(`msg-${messageId}`);
      if (!el) return false;
      el.scrollIntoView({ behavior: "auto", block: "center" });
      return true;
    },
    [listRef],
  );

  lastWinRef.current = {
    start,
    end,
    viewport: layout.viewport,
    atBottom: atBottomRef.current,
  };

  return { start, end, topPad, bottomPad, scrollToMessage, measureRef, getRowRef };
}

function findScrollParentNow(from: HTMLElement | null): HTMLElement | null {
  let el: HTMLElement | null = from;
  for (let hops = 0; el && hops < 6; hops++) {
    const oy = window.getComputedStyle(el).overflowY;
    if (oy === "auto" || oy === "scroll") return el;
    el = el.parentElement;
  }
  return null;
}
