// @vitest-environment jsdom
/**
 * MESSAGE VIRTUALIZER TESTS (the large-conversation architectural fix,
 * 2026-12-09). The controlled experiment (scripts/perf) proved UI-wide lag
 * is a direct function of MOUNTED MESSAGE COUNT (N=2500: 798k DOM nodes,
 * 889 MB heap, sidebar open 1.0s, 4.6s main-thread freezes). These tests
 * pin the virtualizer's math and wiring so the fix cannot regress:
 *
 *   1. Prefix sums + binary search find the row containing any pixel.
 *   2. Height estimates are sane for every message shape.
 *   3. The virtualizer's no-layout fallback renders ALL rows (jsdom has
 *      no layout — the pre-virtualization behavior tests relied on).
 *   4. The MessageList no longer carries the progressive-mount machinery
 *      (skeletons / idle admission) — the virtual window replaced it.
 *   5. revealMessageAnchor routes through the window registry FIRST
 *      (search-jump steers the virtualized window) and keeps the DOM
 *      poll as the fallback.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildPrefixSums,
  deriveWindow,
  estimateMessageHeight,
  findStartIndex,
} from "@/components/chat/message-virtualizer";
import type { ChatMessage } from "@/types";

const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");

const msg = (id: string, over: Partial<ChatMessage> = {}): ChatMessage =>
  ({
    id,
    role: "assistant",
    content: "x".repeat(200),
    timestamp: new Date(),
    parts: [],
    ...over,
  }) as unknown as ChatMessage;

describe("virtualizer math", () => {
  it("prefix sums are cumulative and indexed [n+1]", () => {
    const p = buildPrefixSums([100, 200, 50]);
    expect(p.length).toBe(4);
    expect([...p]).toEqual([0, 100, 300, 350]);
  });

  it("findStartIndex locates the row containing a pixel offset (binary search)", () => {
    const p = buildPrefixSums([100, 200, 50]);
    expect(findStartIndex(p, 0)).toBe(0);
    expect(findStartIndex(p, 99)).toBe(0);
    expect(findStartIndex(p, 100)).toBe(1); // exact boundary = next row
    expect(findStartIndex(p, 299)).toBe(1);
    expect(findStartIndex(p, 300)).toBe(2);
    expect(findStartIndex(p, 349)).toBe(2);
    expect(findStartIndex(p, 100000)).toBe(2); // beyond the end clamps
  });

  it("findStartIndex is O(log n) correct on a large synthetic list", () => {
    const heights = Array.from({ length: 5000 }, (_, i) => 40 + (i % 7) * 11);
    const p = buildPrefixSums(heights);
    for (let y = 0; y < p[5000]!; y += 97) {
      const i = findStartIndex(p, y);
      expect(p[i]!).toBeLessThanOrEqual(y);
      expect(p[i + 1]!).toBeGreaterThan(y);
    }
  });

  it("height estimates are positive and clamped for every message shape", () => {
    const shapes: ChatMessage[] = [
      msg("a", { role: "user", content: "" }),
      msg("b", { role: "user", content: "y".repeat(10000) }),
      msg("c", { parts: [{ id: "p1", type: "text", content: "z".repeat(5000) }] }),
      msg("d", {
        parts: [
          { id: "p1", type: "thinking", content: "t".repeat(3000) },
          { id: "p2", type: "tool", toolCall: { id: "tc", name: "run_terminal", args: {}, status: "completed" } },
          { id: "p3", type: "text", content: "final" },
        ],
      }),
      msg("e", { content: "" }),
    ];
    for (const m of shapes) {
      const h = estimateMessageHeight(m);
      expect(h).toBeGreaterThanOrEqual(96);
      expect(h).toBeLessThanOrEqual(3200);
    }
  });
});

describe("virtualizer wiring", () => {
  it("the MessageList uses the virtualizer — no progressive-mount machinery left", () => {
    const LIST = read("src/components/chat/message-list.tsx");
    expect(LIST).toContain("useMessageVirtualizer");
    expect(LIST).toContain("topPad");
    expect(LIST).toContain("bottomPad");
    // The old machinery (skeleton rows / idle admission / content-
    // visibility crutch) is GONE — replaced by the measured window.
    expect(LIST).not.toContain("useProgressiveMount");
    expect(LIST).not.toContain("MOUNT_WINDOW_INITIAL");
    expect(LIST).not.toContain("scheduleIdle");
    expect(LIST).not.toContain("mb-row-cv");
    expect(LIST).not.toContain("skeleton-");
  });

  it("the list registers its window controller for search-jump steering", () => {
    const LIST = read("src/components/chat/message-list.tsx");
    expect(LIST).toContain("registerMessageWindowController");
  });

  it("revealMessageAnchor steers the virtualized window FIRST, DOM-poll fallback second", () => {
    const DIALOG = read("src/components/search/global-search-dialog.tsx");
    expect(DIALOG).toContain("scrollToMessageInActiveWindow");
    expect(DIALOG).toContain("msg-${messageId}");
  });

  it("the virtualizer keeps an explicit no-layout render-all fallback (jsdom/SSR contract)", () => {
    const VIRT = read("src/components/chat/message-virtualizer.ts");
    // v2: the window is DERIVED per render from (scrollTop, viewport,
    // prefix) — one source of truth, no accumulated range state that can
    // go inconsistent (v1 shipped an inverted window: zero rows + two
    // giant spacers). viewport 0 (no layout) derives to the full list.
    expect(VIRT).toContain("deriveWindow");
    expect(VIRT).toContain("viewport <= 0"); // no-layout → all rows
    // Height measurements persist per message ID across array identity swaps.
    expect(VIRT).toContain("heightsRef");
  });

  it("deriveWindow returns the full list when there is no layout (viewport 0)", () => {
    const p = buildPrefixSums([100, 200, 50]);
    expect(deriveWindow(p, 0, 0, 8)).toEqual({ start: 0, end: 2 });
  });

  it("deriveWindow always yields start ≤ end — never an inverted window", () => {
    const p = buildPrefixSums(Array.from({ length: 500 }, () => 137));
    for (let top = -100; top < 500 * 137 + 100; top += 531) {
      const w = deriveWindow(p, top, 400, 8)!;
      expect(w.start).toBeLessThanOrEqual(w.end);
      expect(w.start).toBeGreaterThanOrEqual(0);
      expect(w.end).toBeLessThan(500);
    }
  });
});
