// @vitest-environment jsdom
/**
 * STREAMING-CHECKPOINT INDEXING TESTS (long-conversation lag root cause #2,
 * 2026-12-09). The bug: saveAgentCheckpoint fired the FULL-CONVERSATION
 * re-index (indexConversationMessages) on EVERY 2.5s streaming checkpoint.
 * At 5,000 messages that materialized ~300 MB of Dexie rows + ran
 * stripMarkdown × 5,000 on the MAIN THREAD — every 2.5s while a turn
 * streamed, permanently saturating it (the "extreme lag" report).
 *
 * The fix: the checkpoint path schedules a SINGLE-MESSAGE O(1) upsert
 * (scheduleMessageIndexing); the full-conversation re-index remains ONLY
 * on the turn-end hook (scheduleSearchIndexing via the event processor).
 * These tests pin that wiring so it cannot regress.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");

describe("streaming-checkpoint indexing is O(1)", () => {
  it("the indexer exports a per-message scheduling entry point", () => {
    const IDX = read("src/lib/search/indexer.ts");
    expect(IDX).toContain("export function scheduleMessageIndexing");
    // O(1) upsert of exactly one row — reads ONE message, ONE index row.
    expect(IDX).toMatch(/scheduleMessageIndexing[\s\S]{0,900}db\.messages\.get\(messageId\)/);
    expect(IDX).toMatch(/scheduleMessageIndexing[\s\S]{0,1600}indexMessage\(row\)/);
  });

  it("the checkpoint path (saveAgentCheckpoint) schedules the SINGLE-MESSAGE index, never the conversation re-index", () => {
    const SVC = read("src/lib/services/index.ts");
    const start = SVC.indexOf("async saveAgentCheckpoint");
    const body = SVC.slice(start, start + 4000);
    expect(body).toContain("scheduleMessageIndexing(messageId)");
    expect(body).not.toContain("scheduleSearchIndexing(conversationId)");
    // The comment must explain WHY (the O(conversation) trap).
    expect(body).toMatch(/O\(1\) SINGLE-MESSAGE upsert/);
  });

  it("the full-conversation re-index still exists for turn-end (addMessage keeps it)", () => {
    const SVC = read("src/lib/services/index.ts");
    const start = SVC.indexOf("async addMessage");
    const body = SVC.slice(start, start + 5000);
    // Final saves (turn landed) DO re-index the conversation — deletions,
    // edits and title changes are reconciled there.
    expect(body).toContain("scheduleSearchIndexing(conversationId)");
    expect(body).not.toContain("scheduleMessageIndexing");
  });

  it("indexConversationMessages stays O(conversation) but is only reachable from turn-end/backfill paths", () => {
    const IDX = read("src/lib/search/indexer.ts");
    // The heavy pass itself is unchanged (still exported for turn-end).
    expect(IDX).toContain("export async function indexConversationMessages");
    // Its scheduler documents the constraint: heavy pass is for turn-end,
    // checkpoints must use the O(1) single-message path. (Comment text is
    // line-wrapped — assert on whitespace-normalized substrings.)
    const flat = IDX.replace(/\s+/g, " ");
    expect(flat).toContain("use scheduleMessageIndexing (O(1) single-message upsert) instead");
    expect(flat).toContain("~300 MB of row materialization");
  });
});
