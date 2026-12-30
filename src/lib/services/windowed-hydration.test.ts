/**
 * WINDOWED HYDRATION (large-conversation perf) — the newest-N tail fetch,
 * the older-rows backfill, and the oldest-row probe, all against the REAL
 * service + real Dexie query planner on fake-indexeddb.
 *
 * The load path used to materialize the ENTIRE conversation on every open
 * (full sort + 3 × N-id joins + N conversions + full store paint) — the
 * reported "large chats are janky" root cause. These tests pin the
 * windowed contract the UI depends on:
 *   · getMessagesTail returns the NEWEST `limit` rows, oldest-first order;
 *   · getMessagesBefore returns exactly the rows STRICTLY older than the
 *     boundary, without ever touching the newer ones;
 *   · getOldestMessageCreatedAt says whether older history exists.
 */
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { conversationService } from "@/lib/services";

const USER = "user_1";

describe("windowed hydration (getMessagesTail / getMessagesBefore)", () => {
  beforeEach(async () => {
    await db.conversations.clear();
    await db.messages.clear();
    await db.tool_calls.clear();
    await db.message_ratings.clear();
    await db.chat_files.clear();
  });

  it("getMessagesTail returns the newest N rows in oldest-first order", async () => {
    const conv = await conversationService.create(USER, "Tail chat");
    // 10 messages, one per distinct timestamp.
    for (let i = 0; i < 10; i++) {
      await db.messages.add({
        id: `tail_msg_${i}`,
        conversation_id: conv.id,
        role: "user",
        content: `msg ${i}`,
        created_at: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
      } as never);
    }
    const tail = await conversationService.getMessagesTail(conv.id, 3, USER);
    expect(tail.map((m) => m.id)).toEqual(["tail_msg_7", "tail_msg_8", "tail_msg_9"]);
    // Still oldest-first (the paint order), not newest-first.
    expect(tail[0]!.created_at <= tail[2]!.created_at).toBe(true);
  });

  it("getMessagesTail with a limit ≥ length returns the whole conversation", async () => {
    const conv = await conversationService.create(USER, "Small chat");
    for (let i = 0; i < 3; i++) {
      await db.messages.add({
        id: `small_msg_${i}`,
        conversation_id: conv.id,
        role: "user",
        content: `s ${i}`,
        created_at: new Date(Date.UTC(2026, 0, 2) + i * 60_000).toISOString(),
      } as never);
    }
    const all = await conversationService.getMessagesTail(conv.id, 300, USER);
    expect(all).toHaveLength(3);
    // Parity with the legacy full fetch: same rows, same order.
    const legacy = await conversationService.getMessages(conv.id, USER);
    expect(all.map((m) => m.id)).toEqual(legacy.map((m) => m.id));
  });

  it("getMessagesBefore backfills exactly the window strictly older than the boundary", async () => {
    const conv = await conversationService.create(USER, "Backfill chat");
    for (let i = 0; i < 10; i++) {
      await db.messages.add({
        id: `bf_msg_${i}`,
        conversation_id: conv.id,
        role: "user",
        content: `b ${i}`,
        created_at: new Date(Date.UTC(2026, 0, 3) + i * 60_000).toISOString(),
      } as never);
    }
    // Hydrated window = newest 4 (bf_msg_6..9). Boundary = bf_msg_6.created_at.
    const window = await conversationService.getMessagesTail(conv.id, 4, USER);
    const boundary = window[0]!.created_at;
    const older = await conversationService.getMessagesBefore(conv.id, boundary, 2, USER);
    // STRICTLY older than the boundary, newest-first within that range →
    // the two rows just below the boundary: bf_msg_4, bf_msg_5.
    expect(older.map((m) => m.id)).toEqual(["bf_msg_4", "bf_msg_5"]);
    // The boundary row itself must NOT be duplicated into the backfill.
    expect(older.some((m) => m.id === "bf_msg_6")).toBe(false);
  });

  it("getOldestMessageCreatedAt detects older history without fetching it", async () => {
    const conv = await conversationService.create(USER, "Probe chat");
    for (let i = 0; i < 4; i++) {
      await db.messages.add({
        id: `probe_msg_${i}`,
        conversation_id: conv.id,
        role: "user",
        content: `p ${i}`,
        created_at: new Date(Date.UTC(2026, 0, 4) + i * 60_000).toISOString(),
      } as never);
    }
    const oldest = await conversationService.getOldestMessageCreatedAt(conv.id);
    expect(oldest).toBe(new Date(Date.UTC(2026, 0, 4)).toISOString());
    // An empty conversation has no oldest row.
    const empty = await conversationService.create(USER, "Empty chat");
    expect(await conversationService.getOldestMessageCreatedAt(empty.id)).toBeNull();
  });

  it("hydration parity: the tail rows carry the same joined shape as the full fetch", async () => {
    const conv = await conversationService.create(USER, "Join chat");
    const ts = new Date(Date.UTC(2026, 0, 5)).toISOString();
    await db.messages.add({
      id: "join_msg_0",
      conversation_id: conv.id,
      role: "assistant",
      content: "full row",
      created_at: ts,
    } as never);
    // Attach one tool-call row to the message — the join must hydrate it.
    await db.tool_calls.add({
      id: "tc_1",
      message_id: "join_msg_0",
      tool_call_id: "call_1",
      tool_name: "run_terminal",
      args: { command: "ls" },
      result: { output: "ok" },
      status: "completed",
      started_at: ts,
    } as never);

    const [tail] = await conversationService.getMessagesTail(conv.id, 1, USER);
    const [full] = await conversationService.getMessages(conv.id, USER);
    // Same joined tool_calls shape on both fetch paths.
    expect(tail!.id).toBe(full!.id);
    expect(tail!.tool_calls).toHaveLength(1);
    expect(tail!.tool_calls[0]!.tool_name).toBe("run_terminal");
    expect(tail!.tool_calls[0]!.status).toBe(full!.tool_calls[0]!.status);
  });

  it("isolation: another conversation's rows never bleed into a tail window", async () => {
    const a = await conversationService.create(USER, "Chat A");
    const b = await conversationService.create(USER, "Chat B");
    await db.messages.add({
      id: "iso_a",
      conversation_id: a.id,
      role: "user",
      content: "for A",
      created_at: new Date(Date.UTC(2026, 0, 6)).toISOString(),
    } as never);
    await db.messages.add({
      id: "iso_b",
      conversation_id: b.id,
      role: "user",
      content: "for B",
      created_at: new Date(Date.UTC(2026, 0, 7)).toISOString(),
    } as never);
    const tailB = await conversationService.getMessagesTail(b.id, 300, USER);
    expect(tailB.map((m) => m.id)).toEqual(["iso_b"]);
    const beforeB = await conversationService.getMessagesBefore(
      b.id,
      tailB[0]!.created_at,
      300,
      USER,
    );
    expect(beforeB).toHaveLength(0); // A's older row must NOT appear.
  });
});
