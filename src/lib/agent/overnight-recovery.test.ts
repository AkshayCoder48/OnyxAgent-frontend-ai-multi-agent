/**
 * OVERNIGHT-RECOVERY REGRESSION SUITE (PRD: Critical Background Execution
 * Recovery & State Synchronization Fix, 2026-12-09).
 *
 * The reported sequence on returning to a finished overnight run:
 *   OLD INTERRUPTED PROGRESS → COMPLETED → COMPLETED AGAIN → OLD RESTORED.
 *
 * Root causes fixed (and locked here):
 *   1. THE REVERT — a refresh whose DB read started before the landing
 *      resolved after it, repainting the pre-landing partial
 *      (isStreaming: true); the live-timeline protection then FROZE that
 *      stale copy over the settled row on every later refresh.
 *   2. THE DOUBLE COMPLETION — a settled row + a surviving fresh ref
 *      re-adopted an ALREADY-LANDED run; the second landing appended a
 *      duplicate completed message.
 *
 * The invariants under test:
 *   · A settled (landed) row is terminal and canonical — no in-memory
 *     snapshot ever overrides it.
 *   · A stale refresh response never paints — only the newest-initiated
 *     refresh applies.
 *   · A landed run is never re-adopted — completion is idempotent.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { mergeRefreshedRows, RefreshSequence } from "@/lib/agent/chat-row-refresh";
import type { ChatMessage } from "@/types/chat";

const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");
const USE_CHAT = read("src/hooks/use-chat.ts");
const DETACHED = read("src/lib/agent/detached-run.ts");

// ── Unit: the refresh merge (the revert killer) ────────────────────────────

const msg = (over: Partial<ChatMessage> & { id: string }): ChatMessage =>
  ({ role: "assistant", content: "", parts: [], ...over }) as ChatMessage;

describe("mergeRefreshedRows — a settled row is terminal and canonical", () => {
  it("THE OVERNIGHT REVERT: a stale isStreaming store copy loses to the settled DB row", () => {
    // The store still holds the pre-landing partial (isStreaming, has
    // parts); the DB row has LANDED (settled + full content). The old
    // unconditional protection kept the partial — the reported "reverted
    // to the same progress I cut to". The settled row must win.
    const landed = msg({ id: "b1", content: "The full final answer." });
    const stalePartial = msg({
      id: "b1",
      content: "The partial head…",
      isStreaming: true,
      parts: [{ id: "p1", type: "text", content: "The partial head…" }],
    });
    const painted = mergeRefreshedRows({
      mapped: [landed],
      dbStillStreaming: new Set<string>(), // settled — not in the set
      liveRows: [stalePartial],
    });
    expect(painted).toHaveLength(1);
    expect(painted[0].content).toBe("The full final answer.");
    expect(painted[0].isStreaming).toBeFalsy();
  });

  it("the original protection still holds: a row streaming in the DB keeps the store's live copy", () => {
    const dbCheckpoint = msg({ id: "b1", content: "throttled checkpoint" });
    const liveStream = msg({
      id: "b1",
      content: "throttled checkpoint + the newer streamed tail",
      isStreaming: true,
      parts: [{ id: "p1", type: "text", content: "…" }],
    });
    const painted = mergeRefreshedRows({
      mapped: [dbCheckpoint],
      dbStillStreaming: new Set(["b1"]),
      liveRows: [liveStream],
    });
    expect(painted[0].content).toBe("throttled checkpoint + the newer streamed tail");
  });

  it("a live store row with no DB row yet stays visible (mid-run refresh never drops the bubble)", () => {
    const dbUser = msg({ id: "u1", role: "user", content: "hi" });
    const liveOnly = msg({
      id: "b1",
      content: "streaming…",
      isStreaming: true,
      parts: [{ id: "p1", type: "text", content: "streaming…" }],
    });
    const painted = mergeRefreshedRows({
      mapped: [dbUser],
      dbStillStreaming: new Set(),
      liveRows: [liveOnly],
    });
    expect(painted.map((m) => m.id)).toEqual(["u1", "b1"]);
  });

  it("settled rows and streaming rows coexist correctly in one pass", () => {
    const settledOld = msg({ id: "a1", content: "old landed answer" });
    const streamingNow = msg({ id: "b1", content: "db checkpoint of the live run" });
    const liveB1 = msg({
      id: "b1",
      content: "fuller live state",
      isStreaming: true,
      parts: [{ id: "p1", type: "text", content: "…" }],
    });
    const painted = mergeRefreshedRows({
      mapped: [settledOld, streamingNow],
      dbStillStreaming: new Set(["b1"]),
      liveRows: [liveB1],
    });
    expect(painted[0].content).toBe("old landed answer");
    expect(painted[1].content).toBe("fuller live state");
  });
});

// ── Unit: the refresh sequence (the stale-response killer) ──────────────────

describe("RefreshSequence — only the newest-initiated refresh paints", () => {
  it("a ticket is current until a newer refresh begins", () => {
    const seq = new RefreshSequence();
    const t1 = seq.begin("chat-1");
    expect(seq.isCurrent("chat-1", t1)).toBe(true);
    const t2 = seq.begin("chat-1");
    expect(seq.isCurrent("chat-1", t1)).toBe(false); // stale — dropped
    expect(seq.isCurrent("chat-1", t2)).toBe(true);
  });

  it("THE RACE: the pre-landing refresh resolving LAST is rejected", () => {
    // The onProgress refresh starts before the landing reads the DB; the
    // post-landing refresh starts later. Whichever RESPONSE arrives last,
    // only the newer ticket may paint — the revert is structurally
    // impossible.
    const seq = new RefreshSequence();
    const preLanding = seq.begin("chat-1"); // t=0 — reads pre-settle rows
    const postLanding = seq.begin("chat-1"); // t=1 — reads landed rows
    expect(seq.isCurrent("chat-1", preLanding)).toBe(false);
    expect(seq.isCurrent("chat-1", postLanding)).toBe(true);
  });

  it("conversations are independent", () => {
    const seq = new RefreshSequence();
    const a1 = seq.begin("chat-a");
    seq.begin("chat-b");
    expect(seq.isCurrent("chat-a", a1)).toBe(true);
  });
});

// ── The composed overnight sequence (the PRD's critical reproduction) ───────

describe("the overnight sequence, composed", () => {
  it("stale pre-landing snapshot arriving last can never revert the landed paint", () => {
    const seq = new RefreshSequence();
    // t=0: the onProgress refresh starts (its DB read sees the partial).
    const staleTicket = seq.begin("chat-1");
    // t=1: the run lands; the final refresh starts (its read sees the
    // settled row).
    const finalTicket = seq.begin("chat-1");
    // The stale response resolves LAST and wants to paint the partial:
    expect(seq.isCurrent("chat-1", staleTicket)).toBe(false); // dropped
    // The final paint applies the landed row — and even if the stale
    // isStreaming copy were somehow in the store, the merge keeps the
    // settled DB row:
    const landed = msg({ id: "b1", content: "The full final answer." });
    const stalePartial = msg({
      id: "b1",
      content: "The partial head…",
      isStreaming: true,
      parts: [{ id: "p1", type: "text", content: "…" }],
    });
    const painted = mergeRefreshedRows({
      mapped: [landed],
      dbStillStreaming: new Set(),
      liveRows: [stalePartial],
    });
    expect(painted[0].content).toBe("The full final answer.");
    expect(painted[0].isStreaming).toBeFalsy();
    expect(seq.isCurrent("chat-1", finalTicket)).toBe(true);
  });
});

// ── Wiring: the guards exist where they must ─────────────────────────────────

describe("wiring — the guards are in the live code paths", () => {
  it("refreshConversationRows is sequence-guarded (stale responses cannot paint)", () => {
    expect(USE_CHAT).toContain("const rowRefreshSeq = new RefreshSequence();");
    expect(USE_CHAT).toContain("if (!rowRefreshSeq.isCurrent(conversationId, ticket))");
    expect(USE_CHAT).toContain("mergeRefreshedRows({");
  });

  it("the protection is conditional on the DB row still streaming", () => {
    // The settled row must be canonical — the exact freeze the overnight
    // revert exploited.
    expect(USE_CHAT).toContain("dbStillStreaming");
    expect(USE_CHAT).toMatch(
      /is_streaming === true[\s\S]{0,200}map\(\(row\) => row\.id\)/,
    );
  });

  it("adoptDetachedRun never re-adopts an already-landed run (idempotent completion)", () => {
    expect(DETACHED).toContain("const refPointsAtLandedRun = !!row && (!ref?.runId || ref.runId === row.id);");
    // The early return keeps the recorded terminal status instead of
    // re-landing (a second landing would duplicate the completed message).
    expect(DETACHED).toMatch(
      /refPointsAtLandedRun[\s\S]{0,300}return \{ status: landedStatus, cancelled: false \};/,
    );
  });

  it("the reattach effect skips adoption for landed runs and drops the stale pointer", () => {
    expect(USE_CHAT).toContain(
      "const refPointsAtLandedRun = !!row && (!ref?.runId || ref.runId === row.id);",
    );
    expect(USE_CHAT).toMatch(
      /if \(fresh && !refPointsAtLandedRun\) \{\s*\n\s*fallbackRef = ref;/,
    );
  });
});
