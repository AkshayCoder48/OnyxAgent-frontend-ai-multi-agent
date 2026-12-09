"use client";

import * as React from "react";
import type { ChatMessage } from "@/types";

/**
 * MESSAGE VIRTUALIZER (the large-conversation architectural fix,
 * 2026-12-09) — the controlled experiment (scripts/perf) proved the app's
 * UI-wide lag is a direct function of MOUNTED MESSAGE COUNT:
 *
 *   N=10    →     4.6k DOM nodes, sidebar open    43ms
 *   N=100   →      30k DOM nodes, sidebar open    89ms
 *   N=500   →     159k DOM nodes, sidebar open   206ms, idle 36 FPS
 *   N=1000  →     309k DOM nodes, sidebar open   709ms, idle 14 FPS,
 *                 single long tasks up to 1.4s, heap 406 MB
 *   N=2500+ → the progressive mount never even completes; the idle-time
 *             chunk admission starves itself and the main thread stays
 *             saturated — every animation, modal and button crawls.
 *
 * The root cause was architectural: EVERY message stayed permanently
 * mounted (~300 DOM nodes each), so layout, React reconciliation, style
 * recalculation and memory all grew with conversation length — and every
 * store update (each streamed token!) re-ran the whole O(n) list.
 *
 * This module renders ONLY a measured window of rows (plus pixel spacers
 * that keep the scrollbar truthful). DOM, memory and per-update cost
 * become O(viewport), independent of conversation length. Behavior that
 * must NOT regress (all preserved — see message-list.tsx):
 *   · streaming auto-follow at the bottom (the scroll controller reads
 *     scrollHeight, which the spacers keep exact);
 *   · entrance animations for live messages;
 *   · msg-<id> anchors + search-jump (window is steered via the
 *     message-window-registry);
 *   · date separators, message grouping, the inline todo panel;
 *   · jsdom/SSR: when no layout can be measured (clientHeight 0 / no
 *     scroll parent), the hook falls back to rendering ALL rows — the
 *     pre-virtualization behavior — so tests and non-DOM environments
 *     are unaffected.
 */

// ── Pure helpers (unit-tested) ─────────────────────────────────────────

/** Clamp helper. */
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * Rough pre-measurement height for a message row. Only used BEFORE a row
 * has been rendered once (and to size never-visited spacer regions); every
 * row is corrected to its real height by the ResizeObserver as soon as it
 * mounts, so the estimate only affects scrollbar smoothness, never
 * correctness. Tool cards and reasoning panels render COLLAPSED by
 * default (auto-fold), which the estimates reflect.
 */
export function estimateMessageHeight(m: ChatMessage): number {
  if (m.role === "user") {
    return clamp(96 + (m.content?.length ?? 0) * 0.35, 96, 640);
  }
  let h = 64;
  const parts = m.parts ?? [];
  for (const p of parts) {
    if (p?.type === "text") h += 80 + (p.content?.length ?? 0) * 0.22;
    else if (p?.type === "tool") h += 64;
    else h += 52; // thinking / reasoning (collapsed summary row)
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

// ── The hook ────────────────────────────────────────────────────────────

export interface UseMessageVirtualizerResult {
  /** Inclusive window indices into `messages`. */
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
  /** Flips true once a real scroll parent + viewport exist; render-all
   *  before that (jsdom/SSR fallback contract). */
  setReady: React.Dispatch<React.SetStateAction<boolean>>;
}

const VIEWPORT_FALLBACK_PX = 900;

/**
 * Window a conversation into a measured slice of rows. `listRef` is the
 * MessageList root element; the hook locates its scrollable ancestor
 * itself (chat-container owns the scroll element — no prop plumbing).
 */
export function useMessageVirtualizer(
  listRef: React.RefObject<HTMLDivElement | null>,
  messages: ChatMessage[],
  opts: { overscan?: number } = {},
): UseMessageVirtualizerResult {
  const overscan = opts.overscan ?? 8;

  // Measured (or estimated) per-message heights, keyed by message id so a
  // store update that swaps array identities keeps every measurement.
  const heightsRef = React.useRef<Map<string, number>>(new Map());
  // The working prefix sums for the CURRENT messages array.
  const prefixRef = React.useRef<Float64Array>(new Float64Array(0));
  const scrollParentRef = React.useRef<HTMLElement | null>(null);
  // Always-current messages for long-lived callbacks (the ResizeObserver
  // outlives many array identities — it must never close over a stale
  // array when resolving an index to a message id).
  const messagesRef = React.useRef(messages);
  messagesRef.current = messages;
  const [range, setRange] = React.useReducer(
    (state: { start: number; end: number }, next: { start: number; end: number }) =>
      state.start === next.start && state.end === next.end ? state : next,
    { start: 0, end: 0 },
  );
  const viewportRef = React.useRef(0);

  // (Re)build the prefix sums whenever the messages array changes.
  // Heights persist per message id; estimates fill the unmeasured.
  React.useMemo(() => {
    const heights = new Float64Array(messages.length);
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]!;
      const measured = heightsRef.current.get(m.id);
      heights[i] = measured ?? estimateMessageHeight(m);
    }
    prefixRef.current = buildPrefixSums(Array.from(heights));
  }, [messages]);

  const n = messages.length;

  const computeRange = React.useCallback(
    (scrollTop: number, viewport: number) => {
      const prefix = prefixRef.current;
      if (n === 0 || viewport <= 0) {
        setRange({ start: 0, end: Math.max(0, n - 1) });
        return;
      }
      const first = findStartIndex(prefix, scrollTop);
      const last = findStartIndex(prefix, scrollTop + viewport);
      setRange({
        start: Math.max(0, first - overscan),
        end: Math.min(n - 1, last + overscan),
      });
    },
    [n, overscan],
  );

  const findScrollParent = (from: HTMLElement | null): HTMLElement | null => {
    let el: HTMLElement | null = from;
    for (let hops = 0; el && hops < 6; hops++) {
      const style = window.getComputedStyle(el);
      const oy = style.overflowY;
      if (oy === "auto" || oy === "scroll") return el;
      el = el.parentElement;
    }
    return null;
  };

  // Mount: locate the scroll parent, measure the viewport, and open at the
  // BOTTOM (the app's open-a-conversation behavior — newest messages).
  React.useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const parent = findScrollParent(list);
    scrollParentRef.current = parent;
    if (!parent) return; // jsdom / detached — render-all fallback stays
    const viewport = parent.clientHeight;
    viewportRef.current = viewport;
    if (viewport > 0) setReady(true);
    if (viewport > 0) {
      computeRange(0, viewport);
      // Open-at-bottom: the newest window mounts first; land the scroll
      // exactly on it (no smooth — this is the conversation landing).
      const p = prefixRef.current;
      const total = p[p.length - 1] ?? 0;
      if (total > viewport) {
        computeRange(total - viewport, viewport);
        parent.scrollTop = Math.max(0, total - viewport);
      }
    }

    const onScroll = () => {
      const el = scrollParentRef.current;
      if (el) computeRange(el.scrollTop, el.clientHeight || viewportRef.current);
    };
    let raf = 0;
    const onScrollRaf = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(onScroll);
    };
    parent.addEventListener("scroll", onScrollRaf, { passive: true });
    const ro = new ResizeObserver(() => {
      const el = scrollParentRef.current;
      if (el && el.clientHeight !== viewportRef.current) {
        viewportRef.current = el.clientHeight;
        computeRange(el.scrollTop, el.clientHeight);
      }
    });
    ro.observe(parent);
    return () => {
      parent.removeEventListener("scroll", onScrollRaf);
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep the window pinned to the newest rows while content streams in at
  // the bottom (the follow controller scrolls to the growing bottom; the
  // window must always include the streaming row when near the bottom).
  const lastCountRef = React.useRef(n);
  React.useEffect(() => {
    const parent = scrollParentRef.current;
    if (!parent || n === 0) {
      lastCountRef.current = n;
      return;
    }
    if (n > lastCountRef.current && parent.scrollTop + parent.clientHeight >= prefixRef.current[prefixRef.current.length - 1]! - 40) {
      // At (or within 40px of) the bottom with new rows → extend the
      // window to include them immediately (the scroll follow lands on
      // the next frame anyway).
      computeRange(parent.scrollTop, parent.clientHeight || viewportRef.current);
    }
    lastCountRef.current = n;
  }, [n, computeRange]);

  // Row measurement: ResizeObserver per rendered row wrapper.
  const rowElsRef = React.useRef(new Map<number, HTMLElement>());
  const roRef = React.useRef<ResizeObserver | null>(null);

  const measureRef = React.useCallback(
    (index: number, el: HTMLElement | null) => {
      if (!roRef.current && typeof ResizeObserver !== "undefined") {
        roRef.current = new ResizeObserver((entries) => {
          const parent = scrollParentRef.current;
          if (!parent) return;
          const msgs = messagesRef.current;
          let changed = false;
          for (const entry of entries) {
            const idx = (entry.target as HTMLElement).dataset.vrow
              ? Number((entry.target as HTMLElement).dataset.vrow)
              : -1;
            if (idx < 0 || idx >= msgs.length) continue;
            const m = msgs[idx];
            if (!m) continue;
            const h = Math.max(
              1,
              (entry.contentRect?.height ?? 0) ||
                (entry.target as HTMLElement).offsetHeight ||
                0,
            );
            const prev = heightsRef.current.get(m.id) ?? estimateMessageHeight(m);
            if (Math.abs(h - prev) > 1) {
              heightsRef.current.set(m.id, h);
              changed = true;
            }
          }
          if (changed) {
            const msgs2 = messagesRef.current;
            const heights = new Float64Array(msgs2.length);
            for (let i = 0; i < msgs2.length; i++) {
              const mm = msgs2[i]!;
              heights[i] = heightsRef.current.get(mm.id) ?? estimateMessageHeight(mm);
            }
            prefixRef.current = buildPrefixSums(Array.from(heights));
            computeRange(parent.scrollTop, parent.clientHeight || viewportRef.current);
          }
        });
      }
      const prevEl = rowElsRef.current.get(index);
      if (prevEl && prevEl !== el && roRef.current) roRef.current.unobserve(prevEl);
      if (el) {
        el.dataset.vrow = String(index);
        rowElsRef.current.set(index, el);
        roRef.current?.observe(el);
      } else {
        rowElsRef.current.delete(index);
      }
    },
    [computeRange],
  );

  React.useEffect(
    () => () => {
      roRef.current?.disconnect();
      roRef.current = null;
    },
    [],
  );

  const scrollToMessage = React.useCallback(
    async (messageId: string): Promise<boolean> => {
      const idx = messages.findIndex((m) => m.id === messageId);
      if (idx === -1) return false;
      const parent = scrollParentRef.current ?? (listRef.current ? findScrollParent(listRef.current) : null);
      if (!parent) return false;
      // Force the window to cover the target.
      setRange({ start: Math.max(0, idx - overscan), end: Math.min(messages.length - 1, idx + overscan) });
      // Wait for React to commit the forced window.
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const el = document.getElementById(`msg-${messageId}`);
      if (!el) return false;
      el.scrollIntoView({ behavior: "auto", block: "center" });
      // After the scroll settles, re-run the range against the real
      // offset so the window recenters correctly.
      computeRange(parent.scrollTop, parent.clientHeight || viewportRef.current);
      return true;
    },
    [messages, overscan, computeRange, listRef],
  );

  // No-layout fallback: until a real scroll parent + viewport have been
  // measured (jsdom, SSR, hidden pane), render EVERYTHING — the exact
  // pre-virtualization behavior, so tests and non-DOM environments are
  // unaffected. `ready` flips true only via the mount effect (which forces
  // a re-render), so this is a one-time branch, never a per-frame one.
  const [ready, setReady] = React.useState(false);
  const noLayout = !ready || viewportRef.current <= 0;
  const start = noLayout ? 0 : range.start;
  const end = noLayout ? Math.max(0, n - 1) : range.end;
  const prefix = prefixRef.current;
  const topPad = start > 0 ? Math.max(0, prefix[start] ?? 0) : 0;
  const bottomPad = end < n - 1 ? Math.max(0, (prefix[n] ?? 0) - (prefix[end + 1] ?? 0)) : 0;

  return { start, end, topPad, bottomPad, scrollToMessage, measureRef, setReady };
}
