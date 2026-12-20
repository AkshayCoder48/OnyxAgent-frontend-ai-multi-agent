// @vitest-environment node
/**
 * MESSAGE SIMPLIFICATION PRD — the mandatory 13-scenario regression table
 * (§10), run BEHAVIORALLY against fake-indexeddb with the REAL service
 * modules (only the IndexedDB engine is faked — same pattern as
 * services/message-ownership.test.ts). The model under test: ONE flat
 * created_at-ordered row list per conversation — regenerate REPLACES, edit
 * REWRITES + drops the tail, delete removes from-here-onward, and the
 * database IS the active conversation (nothing retired can rehydrate).
 *
 * The two background-execution scenarios (11 + 13) that live inside the
 * sandbox landing are pinned at the source level (the repo's established
 * idiom for code that cannot run headless).
 */
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { AppDatabase, db } from "@/lib/db";
import { conversationService } from "@/lib/services";

const USER = "user_1";
const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");
const USE_CHAT = read("src/hooks/use-chat.ts");
const DETACHED = read("src/lib/agent/detached-run.ts");

async function seed(conv: string, rows: Array<{ role: "user" | "assistant"; content: string }>) {
  const ids: string[] = [];
  for (const r of rows) {
    const m = await conversationService.addMessage(conv, USER, r);
    ids.push(m.id);
  }
  // Stagger created_at: a fast batch can share a millisecond, and the flat
  // model's order IS created_at (stagger keeps the test's intent exact).
  const base = Date.now();
  for (const [i, id] of ids.entries()) {
    await db.messages.update(id, { created_at: new Date(base + i * 10).toISOString() });
  }
  return ids;
}

const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id);
const contents = (rows: Array<{ content: string }>) => rows.map((r) => r.content);

describe("message simplification — regenerate / edit / delete / hydration (PRD §10)", () => {
  beforeEach(async () => {
    await db.conversations.clear();
    await db.messages.clear();
    await db.tool_calls.clear();
    await db.message_ratings.clear();
    await db.chart_specs.clear();
  });

  it("1 REGENERATE replaces the original response — the old row is DELETED and the new reply takes the same position", async () => {
    const conv = (await conversationService.create(USER, "Chat")).id;
    const [u0, aA] = await seed(conv, [
      { role: "user", content: "Build a calculator." },
      { role: "assistant", content: "Response A." },
    ]);
    // What regenerate does at the persistence level (destructive replace):
    // delete the old reply + everything after, then append the new reply —
    // the reused user row is NOT re-inserted.
    await conversationService.deleteMessagesFrom(conv, aA);
    await conversationService.addMessage(conv, USER, {
      role: "assistant",
      content: "Response B.",
    });
    const rows = await conversationService.getMessages(conv, USER);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.id).toBe(u0); // same user row, same position
    expect(rows[1]!.content).toBe("Response B.");
    // The old response row is GONE — not stored as an alternative.
    expect(contents(rows)).not.toContain("Response A.");
  });

  it("2 regenerate TWICE — only the latest response is visible (never stacked, never siblings)", async () => {
    const conv = (await conversationService.create(USER, "Chat")).id;
    const [, aA] = await seed(conv, [
      { role: "user", content: "Build a calculator." },
      { role: "assistant", content: "Response A." },
    ]);
    await conversationService.deleteMessagesFrom(conv, aA);
    await conversationService.addMessage(conv, USER, { role: "assistant", content: "Response B." });
    // Second regenerate: finds the CURRENT reply (the flat list's tail) and
    // replaces it exactly the same way.
    const afterB = await conversationService.getMessages(conv, USER);
    const bId = afterB[afterB.length - 1]!.id;
    await conversationService.deleteMessagesFrom(conv, bId);
    await conversationService.addMessage(conv, USER, { role: "assistant", content: "Response C." });
    const rows = await conversationService.getMessages(conv, USER);
    expect(contents(rows)).toEqual(["Build a calculator.", "Response C."]);
    expect(rows.filter((r) => r.role === "assistant")).toHaveLength(1);
  });

  it("3/4/5 REFRESH / navigate away and back / another tab — the latest response remains (a fresh read of the same DB is the whole truth)", async () => {
    const conv = (await conversationService.create(USER, "Chat")).id;
    const [, aA] = await seed(conv, [
      { role: "user", content: "Build a calculator." },
      { role: "assistant", content: "Response A." },
    ]);
    await conversationService.deleteMessagesFrom(conv, aA);
    await conversationService.addMessage(conv, USER, { role: "assistant", content: "Response B." });
    // Three independent reads (refresh / re-navigation / a second tab): a
    // flat list has ONE source of truth — the old response A can never
    // reappear above response B because its row no longer exists.
    const r1 = contents(await conversationService.getMessages(conv, USER));
    const r2 = contents(await conversationService.getMessages(conv, USER));
    const r3 = contents(await conversationService.getMessages(conv, USER));
    expect(r1).toEqual(["Build a calculator.", "Response B."]);
    expect(r2).toEqual(r1);
    expect(r3).toEqual(r1);
  });

  it("6 EDIT updates the ORIGINAL user message row in place (same id, same position, new content)", async () => {
    const conv = (await conversationService.create(USER, "Chat")).id;
    const [u0] = await seed(conv, [
      { role: "user", content: "Explain databases." },
      { role: "assistant", content: "A database is…" },
    ]);
    await conversationService.updateMessage(u0, { content: "Explain DATABASES in depth." });
    const rows = await conversationService.getMessages(conv, USER);
    expect(rows[0]!.id).toBe(u0); // the SAME row — no sibling fork
    expect(rows[0]!.content).toBe("Explain DATABASES in depth.");
    expect(rows.filter((r) => r.role === "user")).toHaveLength(1);
  });

  it("7 EDIT AND RESEND — the outdated continuation is fully replaced", async () => {
    const conv = (await conversationService.create(USER, "Chat")).id;
    const [u0] = await seed(conv, [
      { role: "user", content: "Explain databases." },
      { role: "assistant", content: "A database is…" },
      { role: "user", content: "And a chart?" },
      { role: "assistant", content: "Chart added." },
    ]);
    // The edit flow: rewrite the prompt row, delete everything AFTER it
    // (exclusive), then generate the new reply.
    await conversationService.updateMessage(u0, { content: "Explain DATABASES in depth." });
    const removed = await conversationService.deleteMessagesFrom(conv, u0, { inclusive: false });
    expect(removed).toHaveLength(3); // the old reply + the whole tail
    await conversationService.addMessage(conv, USER, { role: "assistant", content: "In depth: …" });
    const rows = await conversationService.getMessages(conv, USER);
    expect(contents(rows)).toEqual(["Explain DATABASES in depth.", "In depth: …"]);
  });

  it("8 DELETE a USER message — it and every following message (and their owned artifacts) are removed", async () => {
    const conv = (await conversationService.create(USER, "Chat")).id;
    const [u0, aA, u1, a1] = await seed(conv, [
      { role: "user", content: "First prompt." },
      { role: "assistant", content: "First answer." },
      { role: "user", content: "Second prompt." },
      { role: "assistant", content: "Second answer." },
    ]);
    // Tool-call + rating + chart rows owned by the doomed chain.
    await db.tool_calls.bulkAdd([
      { id: "tc1", message_id: aA, tool_call_id: "t1", tool_name: "x", args: "{}", result: "{}", status: "completed", started_at: new Date().toISOString(), completed_at: new Date().toISOString(), duration_ms: 0 },
      { id: "tc2", message_id: a1, tool_call_id: "t2", tool_name: "x", args: "{}", result: "{}", status: "completed", started_at: new Date().toISOString(), completed_at: new Date().toISOString(), duration_ms: 0 },
    ] as never);
    await db.message_ratings.add({ id: "r1", message_id: aA, user_id: USER, user_rating: 1, created_at: new Date().toISOString() } as never);
    await db.chart_specs.add({ id: "cs1", message_id: a1, user_id: USER, spec: "{}", created_at: new Date().toISOString() } as never);

    const removed = await conversationService.deleteMessagesFrom(conv, u1); // a USER message
    expect(ids(removed.map((r) => ({ id: r })))).toEqual([u1, a1]);
    const rows = await conversationService.getMessages(conv, USER);
    expect(contents(rows)).toEqual(["First prompt.", "First answer."]);
    // The owned artifacts cascaded; the SURVIVOR's artifacts stayed.
    expect(await db.tool_calls.where("message_id").equals(a1).count()).toBe(0);
    expect(await db.chart_specs.where("message_id").equals(a1).count()).toBe(0);
    expect(await db.tool_calls.where("message_id").equals(aA).count()).toBe(1);
    expect(await db.message_ratings.where("message_id").equals(aA).count()).toBe(1);
    void u0;
  });

  it("9 DELETE an ASSISTANT message — the selected message and everything after it are removed", async () => {
    const conv = (await conversationService.create(USER, "Chat")).id;
    const [u0, aA, u1, a1] = await seed(conv, [
      { role: "user", content: "First prompt." },
      { role: "assistant", content: "First answer." },
      { role: "user", content: "Second prompt." },
      { role: "assistant", content: "Second answer." },
    ]);
    await conversationService.deleteMessagesFrom(conv, aA); // an ASSISTANT message
    const rows = await conversationService.getMessages(conv, USER);
    expect(contents(rows)).toEqual(["First prompt."]);
    void u1; void a1;
  });

  it("10 REFRESH AFTER DELETE — deleted messages stay deleted (no resurrection path exists)", async () => {
    const conv = (await conversationService.create(USER, "Chat")).id;
    const [, aA] = await seed(conv, [
      { role: "user", content: "Prompt." },
      { role: "assistant", content: "Answer." },
    ]);
    await conversationService.deleteMessagesFrom(conv, aA);
    // Repeated reads (refresh / re-navigation / second tab): all identical,
    // all empty of the deleted row.
    for (let i = 0; i < 3; i++) {
      expect(contents(await conversationService.getMessages(conv, USER))).toEqual(["Prompt."]);
    }
  });

  it("11 REGENERATE DURING BACKGROUND EXECUTION — a superseded generation lands NOTHING (the deleted-message guards)", async () => {
    // SOURCE PINS (the landing runs inside the sandbox client — the repo's
    // headless idiom): a run stopped by delete-from-here carries
    // cancel_reason "messages_deleted" and the landing returns BEFORE any
    // write; a claimed bubble that no longer exists lands nothing either.
    expect(DETACHED).toContain('cancel_reason === "messages_deleted"');
    expect(DETACHED).toMatch(/cancel_reason === "messages_deleted"[\s\S]{0,400}return \{ status: "stopped", cancelled: false \};/);
    expect(DETACHED).toContain("const bubbleStillExists = await getDB().messages.get(input.messageId);");
    expect(DETACHED).toMatch(/bubbleStillExists[\s\S]{0,200}return \{ status: "stopped", cancelled: false \};/);
    // The delete flow passes the reason when it stops the run.
    expect(USE_CHAT).toContain('m.stopDetachedRun(userId, convId!, { reason: "messages_deleted" })');
  });

  it("12 TWO SIMULTANEOUS REGENERATIONS — the processing guard makes the second a no-op; the flat model leaves nothing to double-land", async () => {
    // SOURCE PIN: regenerate is blocked while an execution is live — two
    // racing regens cannot both dispatch.
    const regen = USE_CHAT.slice(
      USE_CHAT.indexOf("const regenerate = useCallback("),
      USE_CHAT.indexOf("const editUserMessage = useCallback("),
    );
    expect(regen).toContain("if (isProcessing) return;");
    expect(USE_CHAT).toContain("const doSendGuarded = useCallback(");
    // And the model: one row per position means the LAST completed write
    // for a position is the row that exists — no version race is possible.
    const conv = (await conversationService.create(USER, "Chat")).id;
    const [u0, aA] = await seed(conv, [
      { role: "user", content: "Prompt." },
      { role: "assistant", content: "Answer." },
    ]);
    await conversationService.deleteMessagesFrom(conv, aA);
    await conversationService.addMessage(conv, USER, { role: "assistant", content: "Winner." });
    expect(contents(await conversationService.getMessages(conv, USER))).toEqual(["Prompt.", "Winner."]);
    void u0;
  });

  it("13 DELETE DURING GENERATION — the deleted bubble never reappears (the landing's bubble-existence guard)", async () => {
    // DB FACT: once the bubble row is deleted there is nothing to update —
    // and the landing checks existence BEFORE writing, so a late completion
    // cannot append a resurrected copy either.
    const conv = (await conversationService.create(USER, "Chat")).id;
    const [, aA] = await seed(conv, [
      { role: "user", content: "Prompt." },
      { role: "assistant", content: "" }, // the streaming placeholder
    ]);
    await conversationService.deleteMessagesFrom(conv, aA);
    const gone = await db.messages.get(aA);
    expect(gone).toBeUndefined(); // the guard's condition holds for real
    expect(DETACHED).toContain("bubbleStillExists");
  });
});

describe("the v12 migration — legacy branch data lands on the flat model (the root fix for 'old response reappears after refresh')", () => {
  // A FRESH database name per test: a Dexie upgrade runs exactly ONCE per
  // database, so every scenario needs its own v11→v12 passage.
  let dbSeq = 0;
  const nameFor = () => `message-simplification-migration-test-${++dbSeq}`;

  async function openLegacyV11(): Promise<Dexie> {
    const legacy = new Dexie(nameFor());
    legacy.version(11).stores({
      conversations: "&id, user_id, is_archived, is_demo, created_at, updated_at, last_message_at, project_id",
      messages: "&id, conversation_id, role, created_at",
      tool_calls: "&id, message_id, tool_call_id, status, started_at",
      message_ratings: "&id, message_id, user_id, [message_id+user_id], created_at",
      chart_specs: "&id, user_id, conversation_id, message_id, tool_call_id",
      message_search_index: "&message_id, conversation_id, project_id, [conversation_id+created_at], updated_at",
    });
    await legacy.open();
    return legacy;
  }

  async function seedBranchedConversation(legacy: Dexie, convId: string) {
    const t0 = Date.UTC(2026, 0, 1, 0, 0, 0);
    const msg = (id: string, role: string, content: string, parent: string | null, at: number) => ({
      id,
      conversation_id: convId,
      role,
      content,
      parent_id: parent,
      created_at: new Date(t0 + at).toISOString(),
      tool_calls: [],
      files: [],
      thinking: null,
      reasoning: null,
      parts: null,
      generation: null,
      is_streaming: false,
    });
    // u0 → aA (retired) / aB (retired) / aC (ACTIVE leaf) — the reported
    // bug's exact shape: refresh painted the stale sibling above the new
    // response.
    await legacy.table("messages").bulkAdd([
      msg("u0", "user", "Build a calculator.", null, 0),
      msg("aA", "assistant", "Response A.", "u0", 1),
      msg("aB", "assistant", "Response B.", "u0", 2),
      msg("aC", "assistant", "Response C.", "u0", 3),
      msg("u1", "user", "Make it dark-mode.", "aC", 4),
      msg("a1", "assistant", "Dark mode done.", "u1", 5),
      // A RETIRED edit fork of u0 (parentless root sibling under a legacy
      // prefix): everything older than the chain's root stays (legacy
      // prefix rule) — but wait, this fork is NEWER than a1; it must be
      // pruned because it is NOT on the active path.
      msg("u0_edit", "user", "Build a dark-mode calculator.", null, 6),
      msg("aFork", "assistant", "Forked answer.", "u0_edit", 7),
    ]);
    await legacy.table("conversations").add({
      id: convId,
      user_id: USER,
      title: "Branched chat",
      created_at: new Date(t0).toISOString(),
      updated_at: new Date(t0).toISOString(),
      is_archived: false,
      is_demo: false,
      active_leaf_id: "a1",
    });
    // Owned artifacts for a RETIRED sibling + the ACTIVE tail.
    await legacy.table("tool_calls").bulkAdd([
      { id: "tc_retired", message_id: "aB", tool_call_id: "t1", tool_name: "x", args: "{}", result: "{}", status: "completed", started_at: new Date(t0).toISOString(), completed_at: new Date(t0).toISOString(), duration_ms: 0 },
      { id: "tc_active", message_id: "a1", tool_call_id: "t2", tool_name: "x", args: "{}", result: "{}", status: "completed", started_at: new Date(t0).toISOString(), completed_at: new Date(t0).toISOString(), duration_ms: 0 },
    ]);
    await legacy.table("message_ratings").add({
      id: "r_retired", message_id: "aA", user_id: USER, user_rating: 1, created_at: new Date(t0).toISOString(),
    });
  }

  it("prunes every NON-ACTIVE sibling row (the retired replies + edit forks) and clears the pointers", async () => {
    const legacy = await openLegacyV11();
    const convId = "conv_branches";
    await seedBranchedConversation(legacy, convId);
    legacy.close();

    // Opening the app's schema at v12 runs the upgrade.
    const app = new AppDatabase(legacy.name);
    await app.open();
    const rows = await app.messages.where("conversation_id").equals(convId).sortBy("created_at");
    // The ACTIVE branch only: u0 → aC → u1 → a1. The retired siblings (aA,
    // aB), the edit fork (u0_edit + aFork) are GONE — this is the structural
    // fix: after migration there is no second row to resurrect.
    expect(rows.map((r) => r.id)).toEqual(["u0", "aC", "u1", "a1"]);
    // Fork links cleared on survivors; the leaf pointer cleared.
    for (const r of rows) {
      expect((r as { parent_id?: string | null }).parent_id ?? null).toBeNull();
    }
    const conv = await app.conversations.get(convId);
    expect((conv as { active_leaf_id?: string | null } | undefined)?.active_leaf_id ?? null).toBeNull();
    // Owned artifacts of pruned rows cascaded; the ACTIVE tail's survived.
    expect(await app.tool_calls.where("message_id").equals("aB").count()).toBe(0);
    expect(await app.message_ratings.where("message_id").equals("aA").count()).toBe(0);
    expect(await app.tool_calls.where("message_id").equals("a1").count()).toBe(1);
    app.close();
  });

  it("leaves never-branched (flat) conversations byte-identical", async () => {
    const legacy = await openLegacyV11();
    const convId = "conv_flat";
    const t0 = Date.UTC(2026, 0, 2);
    await legacy.table("messages").bulkAdd([
      { id: "f0", conversation_id: convId, role: "user", content: "Hi.", parent_id: null, created_at: new Date(t0).toISOString(), tool_calls: [], files: [], thinking: null, reasoning: null, parts: null, generation: null, is_streaming: false },
      { id: "f1", conversation_id: convId, role: "assistant", content: "Hello!", parent_id: null, created_at: new Date(t0 + 1).toISOString(), tool_calls: [], files: [], thinking: null, reasoning: null, parts: null, generation: null, is_streaming: false },
    ]);
    await legacy.table("conversations").add({
      id: convId, user_id: USER, title: "Flat chat", created_at: new Date(t0).toISOString(), updated_at: new Date(t0).toISOString(), is_archived: false, is_demo: false,
    });
    legacy.close();

    const app = new AppDatabase(legacy.name);
    await app.open();
    const rows = await app.messages.where("conversation_id").equals(convId).sortBy("created_at");
    expect(rows.map((r) => r.id)).toEqual(["f0", "f1"]);
    expect(rows.map((r) => (r as { content: string }).content)).toEqual(["Hi.", "Hello!"]);
    app.close();
  });

  it("a stale/absent leaf falls back to the NEWEST branch (what the user last saw)", async () => {
    const legacy = await openLegacyV11();
    const convId = "conv_stale_leaf";
    const t0 = Date.UTC(2026, 0, 3);
    const msg = (id: string, role: string, content: string, parent: string | null, at: number) => ({
      id, conversation_id: convId, role, content, parent_id: parent,
      created_at: new Date(t0 + at).toISOString(), tool_calls: [], files: [], thinking: null, reasoning: null, parts: null, generation: null, is_streaming: false,
    });
    await legacy.table("messages").bulkAdd([
      msg("sl_u0", "user", "Q.", null, 0),
      msg("sl_aOld", "assistant", "Old.", "sl_u0", 1),
      msg("sl_aNew", "assistant", "New.", "sl_u0", 2),
    ]);
    // NO leaf pointer at all — the fallback keeps the newest branch.
    await legacy.table("conversations").add({
      id: convId, user_id: USER, title: "Stale leaf", created_at: new Date(t0).toISOString(), updated_at: new Date(t0).toISOString(), is_archived: false, is_demo: false,
    });
    legacy.close();

    const app = new AppDatabase(legacy.name);
    await app.open();
    const rows = await app.messages.where("conversation_id").equals(convId).sortBy("created_at");
    expect(rows.map((r) => r.id)).toEqual(["sl_u0", "sl_aNew"]);
    app.close();
  });
});

describe("the 2026-12-20 regenerate+refresh hardening (zombie runs, stranded bubbles, resurrection)", () => {
  beforeEach(async () => {
    await db.conversations.clear();
    await db.messages.clear();
    await db.tool_calls.clear();
    await db.message_ratings.clear();
    await db.chart_specs.clear();
  });

  it("14 sweeps STRANDED empty assistant bubbles — settled rows with no content, parts or tool calls are deleted; live and non-empty rows survive", async () => {
    const conv = (await conversationService.create(USER, "Chat")).id;
    const [u0, aEmpty, aLive, aRich, aTools] = await seed(conv, [
      { role: "user", content: "Prompt." },
      { role: "assistant", content: "" }, // stranded: settled + nothing
      { role: "assistant", content: "" }, // LIVE placeholder — keep
      { role: "assistant", content: "Real answer." }, // content — keep
      { role: "assistant", content: "" }, // tool-only row — keep
    ]);
    // The live placeholder keeps its is_streaming flag…
    await db.messages.update(aLive, { is_streaming: true } as never);
    // …the tool-only row owns a tool call…
    await db.tool_calls.add({
      id: "tc_14", message_id: aTools, tool_call_id: "t14", tool_name: "x",
      args: "{}", result: "{}", status: "completed",
      started_at: new Date().toISOString(), completed_at: new Date().toISOString(), duration_ms: 0,
    } as never);

    const swept = await conversationService.deleteEmptyAssistantRows(conv);
    expect(swept).toEqual([aEmpty]);
    const after = ids(await conversationService.getMessages(conv, USER));
    expect(after).toEqual([u0, aLive, aRich, aTools]);
  });

  it("15 REGENERATE with a MISSING anchor falls back to the positional delete — the old response cannot survive above the new one", async () => {
    // The exact reported bug: the live-view assistant id no longer matches
    // any persisted row → the id-anchored delete silently no-ops → the old
    // response reappears above the regenerated one after refresh. The
    // fallback deletes the tail AFTER the reused user row instead.
    const conv = (await conversationService.create(USER, "Chat")).id;
    const [u0, aOld] = await seed(conv, [
      { role: "user", content: "Prompt." },
      { role: "assistant", content: "Old answer." },
      { role: "user", content: "Follow-up." },
      { role: "assistant", content: "Follow-up answer." },
    ]);
    // The anchor id ("ghost-id") matches nothing — the first delete returns
    // [] and the positional fallback must remove everything after u0.
    const first = await conversationService.deleteMessagesFrom(conv, "ghost-id-that-matches-nothing");
    expect(first).toEqual([]);
    const fallback = await conversationService.deleteMessagesFrom(conv, u0, { inclusive: false });
    expect(fallback).toHaveLength(3);
    expect(fallback).toContain(aOld);
    // Only the reused prompt row remains — the regenerate turn then
    // re-appends exactly one fresh reply under it.
    const rows = await conversationService.getMessages(conv, USER);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(u0);
  });

  it("16 SOURCE PINS — the zombie-run stop, the no-resurrect checkpointer and the append-idempotent landing", async () => {
    const regen = USE_CHAT.slice(
      USE_CHAT.indexOf("const regenerate = useCallback("),
      USE_CHAT.indexOf("const editUserMessage = useCallback("),
    );
    // Regenerate stops a live sandbox run for the conversation before
    // dispatching the replacement turn (the zombie double-run).
    expect(regen).toContain("getDetachedRunForConversation");
    expect(regen).toMatch(/status === "running" \|\| row.status === "starting"[\s\S]{0,200}stopDetachedRun/);
    // The positional fallback is wired after an anchor-miss.
    expect(regen).toMatch(/removed\.length === 0[\s\S]{0,300}inclusive: false/);
    // The stranded-bubble sweep runs on regenerate AND on the reattach settle.
    expect(regen).toContain("deleteEmptyAssistantRows");
    expect(USE_CHAT).toMatch(/settleInterruptedMessages\(turnId\)[\s\S]{0,400}deleteEmptyAssistantRows\(turnId\)/);
    // The detached checkpointer treats a DELETED row exactly like a
    // settled one — it can never resurrect the regenerated-away response.
    expect(USE_CHAT).toMatch(/NEVER RESURRECT A DELETED ROW/);
    expect(USE_CHAT).toMatch(/if \(!currentRow \|\| \(currentRow as \{ is_streaming\?: boolean \}\)\.is_streaming !== true\) \{\s*\n\s*return;\s*\n\s*\}/);
    // The landing's append branch is idempotent per run (exec id stamp).
    expect(DETACHED).toContain("APPEND IDEMPOTENCY");
    expect(DETACHED).toMatch(/exec_summary\?\.execId ===\s*\n?\s*dedupeKey/);
  });
});
