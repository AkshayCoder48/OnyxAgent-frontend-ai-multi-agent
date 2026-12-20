/**
 * STREAMED-EVIDENCE MERGE — the regression suite for the "response gets
 * replaced ~0.5s after it lands" bug (PRD: Fix Response Disappearing Bug).
 *
 * The landing's never-wipe rule must hold against every failure shape of
 * its evidence sources: a throttled/stale Dexie row, a silently-skipped
 * final checkpoint (flushBeforeLand is best-effort), a transient
 * chat_history.json read failure, and a run so fast the FIRST checkpoint
 * tick never fired. The in-memory streamed state (what the user actually
 * watched) is an independent evidence source, and the merge keeps the
 * richest of each field — so the empty-response line can only fire when
 * NOTHING was produced anywhere.
 */

import { describe, expect, it } from "vitest";
import { mergeStreamedEvidence } from "@/lib/agent/detached-run";
import type { MessagePart } from "@/types";

const text = (content: string): MessagePart =>
  ({ id: `p_${content.length}`, type: "text", content }) as MessagePart;
const think = (content: string): MessagePart =>
  ({ id: `t_${content.length}`, type: "thinking", content }) as MessagePart;

function ev(content: string, thinking: string, parts: MessagePart[]) {
  return { content, thinking, parts };
}

describe("mergeStreamedEvidence — the 0.5s-wipe regression suite", () => {
  it("an EMPTY row is rescued by the live streamed state (the reported wipe)", () => {
    // The run finished before the first throttled checkpoint (or the
    // final flush silently skipped): the row is empty, the live store
    // holds the full answer the user watched stream.
    const merged = mergeStreamedEvidence(
      ev("", "", []),
      ev("The full answer the user just watched stream in.", "", [text("The full answer…")]),
    );
    expect(merged?.content).toBe("The full answer the user just watched stream in.");
    expect(merged?.parts).toHaveLength(1);
  });

  it("a full row with NO live state keeps the row (post-refresh landing)", () => {
    const merged = mergeStreamedEvidence(
      ev("Checkpointed answer.", "reasoning", [text("Checkpointed answer.")]),
      null,
    );
    expect(merged?.content).toBe("Checkpointed answer.");
    expect(merged?.thinking).toBe("reasoning");
  });

  it("the LIVE store outranks a stale, truncated row (flushBeforeLand skipped)", () => {
    const merged = mergeStreamedEvidence(
      ev("Truncated head of the ans", "partial thinking", [text("Truncated head…")]),
      ev("Truncated head of the answer plus the full final tail.", "partial thinking", [
        text("Truncated head…"),
        think("reasoning"),
      ]),
    );
    expect(merged?.content).toBe("Truncated head of the answer plus the full final tail.");
    expect(merged?.parts).toHaveLength(2);
  });

  it("a RICHER row outranks a thinner live state (the store replayed less)", () => {
    const merged = mergeStreamedEvidence(
      ev("Full checkpointed answer.", "full thinking", [text("Full…"), think("…")]),
      ev("Shorter.", "", [text("Shorter.")]),
    );
    expect(merged?.content).toBe("Full checkpointed answer.");
    expect(merged?.thinking).toBe("full thinking");
    expect(merged?.parts).toHaveLength(2);
  });

  it("both empty → null (the honest empty-response line stays reachable)", () => {
    expect(mergeStreamedEvidence(ev("", "", []), ev("", "", []))).toBeNull();
    expect(mergeStreamedEvidence(null, null)).toBeNull();
    expect(mergeStreamedEvidence(null, ev("", "", []))).toBeNull();
  });

  it("content, thinking and parts merge INDEPENDENTLY (richest per field)", () => {
    // Row holds the parts (tool cards from the stream), live holds the
    // longer assembled text + thinking — the merge keeps both.
    const merged = mergeStreamedEvidence(
      ev("short", "", [text("a"), think("b")]),
      ev("the much longer assembled final text", "the streamed reasoning", [text("a")]),
    );
    expect(merged?.content).toBe("the much longer assembled final text");
    expect(merged?.thinking).toBe("the streamed reasoning");
    expect(merged?.parts).toHaveLength(2);
  });

  it("a live state with ONLY tool parts still counts as evidence (never wiped)", () => {
    // Tool cards streamed but the text deltas hadn't arrived when the
    // landing fired — the tool work must survive (no empty-response line).
    const merged = mergeStreamedEvidence(ev("", "", []), ev("", "", [think("b")]));
    expect(merged).not.toBeNull();
    expect(merged?.parts).toHaveLength(1);
  });
});
