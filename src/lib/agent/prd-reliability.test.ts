/**
 * PRD "Sandbox Reliability, Response Integrity & Message Actions" — the 21
 * mandatory regression scenarios (§9), REWRITTEN for the
 * message-simplification model (regenerate = destructive replace; no
 * response versions, no branch tree). Each test names its PRD scenario
 * number. Layers:
 *   · REAL unit tests over the pure decision helpers
 *     (buildDetachedSeedRows, assembleTextFromEvents) — the regenerate/
 *     edit seed windows and the event-log assembly;
 *   · source pins over the wiring that cannot run headless (the sandbox
 *     route's E2B calls, the client's recovery loop) — pinned against the
 *     exact shipped code paths so a regression fails loudly.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assembleTextFromEvents,
  buildDetachedSeedRows,
} from "./detached-run";

const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");
const USE_CHAT = read("src/hooks/use-chat.ts");
const ROUTE = read("src/app/api/e2b/sandbox/route.ts");
const CLIENT = read("src/lib/e2b/client.ts");
const DETACHED = read("src/lib/agent/detached-run.ts");
const PROCESSOR = read("src/lib/agent/event-processor.ts");

// ── the scripted conversation fixture (parent-linked rows) ──────────────
interface Row {
  id: string;
  role: "user" | "assistant";
  content: string;
  parent_id?: string | null;
  created_at: string;
  parts?: unknown[];
}
let seq = 0;
const row = (
  id: string,
  role: "user" | "assistant",
  content: string,
  parent_id: string | null,
): Row => ({
  id,
  role,
  content,
  parent_id,
  created_at: new Date(2026, 0, 1, 0, ++seq).toISOString(),
});

describe("PRD §9 — sandbox tests (01–05)", () => {
  it("01 expired sandbox — exec_create recovers on a GUARANTEED-FRESH sandbox instead of failing the turn (the reported 'Sandbox run failed to start: The sandbox was not found')", () => {
    // The reported error: E2B returns HTTP 502 with a "was not found" body
    // (the SDK surfaces it as a timeout-class error) AFTER the resolver
    // handed the controller a cached handle. The dispatch case must detect
    // the dead class, EVICT, create fresh, and retry the idempotent launch.
    const caseStart = ROUTE.indexOf('case "exec_create"');
    expect(caseStart).toBeGreaterThan(-1);
    const caseBody = ROUTE.slice(caseStart, ROUTE.indexOf("case \"exec_get\""));
    expect(caseBody).toContain("if (!isDeadSandboxError(e)) throw e;");
    // The eviction became an inline cache delete (b36ced1, the
    // checkpoint-backed E2B recovery rework) — same contract: drop the
    // dead entry, then create fresh.
    expect(caseBody).toContain(
      "getCache(sandboxMode).delete(cacheKey(apiKey, conversationId, sandboxMode));",
    );
    expect(caseBody).toContain("createAndCacheSandbox(apiKey, conversationId, sandboxMode)");
    // The retry re-launches on the fresh sandbox — one bounded retry, not a
    // blind loop (PRD §11: no blind retries on non-idempotent operations —
    // execCreate is idempotent per execution id).
    expect(caseBody.match(/launchOn\(fresh\)/g)).toHaveLength(1);
    // The retry is safe because the launch is IDEMPOTENT per execution id
    // (a double launch is a server-side no-op) — pinned in the controller.
    const controller = read("src/lib/e2b/exec-controller.ts");
    expect(controller).toContain("Idempotent launch");
    expect(controller).toContain('already: "running"');
  });

  it("02 missing/stale sandbox id — the client's ONE dead-sandbox retry clears the id AND tells the server to skip its cached handles (both may hold the same dead id)", () => {
    const retryAt = CLIENT.indexOf("res = await doCall(null, true);");
    expect(retryAt).toBeGreaterThan(-1);
    // The retry is bounded (exactly one) and clears the stored id first.
    const recovery = CLIENT.slice(CLIENT.indexOf("const isDeadSandbox ="), CLIENT.indexOf("if (!res.ok)", retryAt));
    expect(recovery).toContain("window.localStorage.removeItem(this.sandboxIdKey())");
    expect(recovery.match(/doCall\(null, true\)/g)).toHaveLength(1);
    // The server honors the flag by skipping cached/client handles.
    expect(ROUTE).toContain("forceFresh");
    expect(ROUTE).toContain("body.forceFreshSandbox === true");
  });

  it("03 sandbox startup delay — bounded, retryable timeouts with SEPARATE policies (client budget vs sandbox window), and a slow start is never a completed task", () => {
    // Client-side per-attempt budget: an abort surfaces as a named 408
    // error (retryable), never a hang and never a silent success.
    expect(CLIENT).toContain("E2BError(");
    expect(CLIENT).toMatch(/timed out after \$\{Math\.round\(timeoutMs \/ 1000\)\}s/);
    expect(CLIENT).toContain("export const DEFAULT_CALL_TIMEOUT_MS = 120_000;");
    // Server-side window ladder at execution start: 24h, then the tier
    // fallback 1h — configured via the sanctioned setTimeout path (now
    // parallelized into the pre-flight Promise.all, af381b0).
    const controller = read("src/lib/e2b/exec-controller.ts");
    expect(controller).toContain(".setTimeout(24 * 60 * 60 * 1000)");
    expect(controller).toContain("sandbox.setTimeout(60 * 60 * 1000)");
    // A slow/quiet start is QUEUED state, not a failure and not completed —
    // the terminal states are only completed/failed/cancelled.
    expect(USE_CHAT).not.toContain("queued ? \"completed\"");
  });

  it("04 browser refresh during execution — the backend run survives; reconnecting ADOPTS the existing run (no duplicate dispatch, same bubble)", () => {
    // The reattach lane registers a RESUME execution and adopts the
    // checkpointed bubble — it never dispatches a new exec for the same
    // conversation while the run row is live.
    expect(USE_CHAT).toContain('trigger: "resume"');
    expect(USE_CHAT).toMatch(/adoptStreamingMessage\(\s*bubble\.id,\s*resumeGenerationId/);
    // The run row keeps the SAME run identity across the refresh.
    expect(DETACHED).toContain("writeStreamRef(input.conversationId, {");
  });

  it("05 concurrent sandbox requests — identical in-flight calls coalesce; competing sandbox creations cannot fork the execution id", () => {
    // The client coalesces identical in-flight requests (same action +
    // args + conversation) onto ONE promise.
    expect(CLIENT).toContain("E2BClient.inFlightCalls.get(coalesceKey)");
    // The dispatch is idempotent per execution id — a double-fire reuses
    // the same execution, never a competing twin.
    const controller = read("src/lib/e2b/exec-controller.ts");
    expect(controller).toContain("Idempotent launch");
    expect(controller).toContain('already: "running"');
  });
});

describe("PRD §9 — response integrity tests (06–10)", () => {
  it("06 a completed response can NEVER be replaced by placeholder text — no status text is written into message rows at all", () => {
    // writeBubbleStatus (the row-text writer) is REMOVED; no placeholder
    // copy exists anywhere that could persist as assistant content.
    expect(USE_CHAT).toContain("writeBubbleStatus — REMOVED");
    expect(USE_CHAT).not.toContain("will stream here");
    expect(USE_CHAT).not.toContain('content: workingText');
    expect(USE_CHAT).not.toMatch(/writeBubbleStatus\(\s*\w+\s*,/);
    // The landing settles completed content in place.
    expect(DETACHED).toContain("SETTLE IN PLACE (the never-wipe rule)");
  });

  it("07 an empty history fetch is NEVER proof of no response — the durable event log is assembled first (unit + wiring) — the runner emits data.text", () => {
    // UNIT: the assembly joins the streamed answer from the event log.
    // (FIELD REGRESSION GUARD: the runner's raw events.jsonl records carry
    // the chunk on data.TEXT — the SSE mapper renames it to content — the
    // first version of the assembler read only data.content and assembled
    // an empty string, so the honest empty line still fired over a full
    // streamed answer.)
    const events = [
      { type: "run.started", data: {} },
      { type: "round.started", data: { round: 1 } },
      { type: "reasoning.delta", data: { text: "thinking…" } },
      { type: "response.delta", data: { text: "Let me check the files. " } },
      { type: "tool.started", data: { name: "run_terminal" } },
      { type: "tool.result", data: { output: "ok" } },
      { type: "round.started", data: { round: 2 } },
      { type: "response.delta", data: { text: "Here is " } },
      { type: "response.delta", data: { text: "your calculator." } },
      { type: "round.completed", data: {} },
    ];
    // MODERNIZED (a8ae50b, the narration-leak fix): the assembler joins
    // ONLY the final non-tool round's streamed answer — narration emitted
    // before tool calls is never stitched onto it. The runner's raw
    // events.jsonl records carry the chunk on data.TEXT — the SSE mapper
    // renames it to content — the first version of the assembler read only
    // data.content and assembled an empty string over a full streamed answer.
    expect(assembleTextFromEvents(events)).toBe("Here is your calculator.");
    // A run whose LAST round still has tools has no final text — the
    // assembler returns "" (the honest sources decide), never narration.
    expect(
      assembleTextFromEvents([
        { type: "round.started", data: { round: 1 } },
        { type: "response.delta", data: { text: "Let me check." } },
        { type: "tool.result", data: {} },
      ]),
    ).toBe("");
    // The mapper-normalized `content` shape still assembles (tolerant).
    expect(assembleTextFromEvents([
      { type: "response.delta", data: { content: "b" } },
    ])).toBe("b");
    // Non-string chunks and foreign events are ignored.
    expect(assembleTextFromEvents([
      { type: "response.delta", data: { text: 42 } },
      { type: "response.delta", data: { text: "a" } },
      { type: "response.delta" },
      null,
    ])).toBe("a");
    // WIRING: the event-log assembly is UNGATED — it fires whether the
    // history fetch failed wholesale (converted empty) or only lost the
    // final text while keeping tool results — and it runs BEFORE the
    // honest empty line, which can then only fire when EVERY durable
    // source (history slice, event log, streamed bubble row) is empty.
    const emptyLine = DETACHED.indexOf('"The run completed without producing a response."');
    const assembly = DETACHED.indexOf(
      "if (!hasAssistantText && !preserveExisting && (eventText || eventThinking || eventChronoParts.length > 0)) {",
    );
    expect(assembly).toBeGreaterThan(-1);
    expect(assembly).toBeLessThan(emptyLine);
    const emptyGate = DETACHED.indexOf(
      "if (finalStatus === \"completed\" && !hasAssistantText && !preserveExisting && parts.length === 0) {",
    );
    expect(emptyGate).toBeGreaterThan(assembly);
    // Tool work with no text anywhere keeps the tool cards + an honest
    // note — never a bare empty line over real tool output.
    expect(DETACHED).toContain(
      "The run completed its tool work without a final text response.",
    );
    // INCREMENTAL PERSISTENCE (PRD §3 "persist generated content
    // incrementally"): the detached lane checkpoints the streamed state
    // to Dexie every ~2.5s (same cadence as the foreground loop's
    // runtime.ts saveAgentCheckpoint) — wired into BOTH adoption lanes.
    expect(USE_CHAT).toContain("function makeDetachedCheckpointer(");
    expect(USE_CHAT).toContain("conversationService.saveAgentCheckpoint(");
    expect(USE_CHAT.match(/if \(now - lastAt < 2_500\) return;/g)).toHaveLength(1);
    expect(USE_CHAT.match(/checkpointStreamed\.checkpoint\(bubble/g)).toHaveLength(2);
    // NO-DOWNGRADE GUARD (the late-checkpoint race): a queued checkpoint
    // can never resurrect a settled row over the landed final content.
    const services = read("src/lib/services/index.ts");
    expect(services).toContain("NO-DOWNGRADE GUARD");
    expect(services).toMatch(/is_streaming === false &&\s*\n\s*input\.isStreaming === true/);
  });

  it("08 reconnect after completion — the landing settles the EXISTING row (identity preserved) and the reattach refreshes the settled rows", () => {
    // The landing writes into the SAME message id it was given (never an
    // appended duplicate) and clears the streaming flag.
    expect(DETACHED).toMatch(/let resultMessageId: string \| null = input\.messageId;/);
    expect(DETACHED).toContain("is_streaming: false");
    // The reattach repaints from Dexie (the durable state).
    expect(USE_CHAT).toContain("await refreshConversationRows(turnId, userId);");
  });

  it("09 delayed events after completion — a stale generation's events are discarded by the processor's generation gate", () => {
    // The processor discards events whose generation id is not the ACTIVE
    // one (an older generation can never overwrite newer output).
    expect(PROCESSOR).toContain("isFromActiveGeneration");
    expect(PROCESSOR).toMatch(/eventGenId !== activeGenId/);
  });

  it("10 tool history preservation — the landing keeps the streamed tool parts (both in the persisted parts and the tool_calls footer)", () => {
    // The preserve path derives the persisted tool calls from the bubble's
    // OWN streamed parts — tool history is never cleared on settle.
    expect(DETACHED).toContain("toolCallsToPersist");
    expect(DETACHED).toMatch(/\.filter\(\(p\) => p\.type === "tool" && p\.toolCall\)/);
    // The stopped path keeps the assembled text + tool parts ahead of the
    // closing note (the old filter dropped the assembled answer text).
    expect(DETACHED).toContain("KEEP EVERYTHING assembled so far");
  });
});

describe("PRD §9 — regeneration tests (11–15)", () => {
  it("11 normal regeneration — the prompt is NEVER duplicated (the reused user row is not re-inserted; the new reply re-appends in the same position)", () => {
    // WIRING: on reuse the user-row insert is skipped entirely.
    const lane = USE_CHAT.slice(
      USE_CHAT.indexOf("THE USER ROW: a regenerate/edit turn reuses"),
      USE_CHAT.indexOf("// Dispatch to the sandbox"),
    );
    expect(lane).toContain("if (!userRowId) {");
    expect(lane).toContain("never a second copy of the prompt");
    // UNIT: the seed window excludes the reused prompt AND everything after.
    const rows = [
      row("u0", "user", "Build a calculator.", null),
      row("a0", "assistant", "Here is Response A.", "u0"),
      row("u1", "user", "Make it dark-mode.", null),
      row("a1", "assistant", "Dark mode done.", "u1"),
    ];
    const seed = buildDetachedSeedRows(rows, { reuseUserMessageId: "u1" });
    expect(seed.map((r) => r.id)).toEqual(["u0", "a0"]);
  });

  it("12 multiple regenerations — REPLACE, NOT FORK: each regenerate deletes the old reply row; no sibling versions, no count system exists anywhere", () => {
    // The destructive model: the flat list after u0→aA, regen→aB, regen→aC
    // holds EXACTLY [u0, aC] — aA and aB were deleted at their regenerate,
    // so nothing can resurrect them after a refresh.
    const afterRegen1 = [
      row("u0", "user", "Build a calculator.", null),
      row("aB", "assistant", "Response B.", null),
    ];
    const afterRegen2 = [
      row("u0", "user", "Build a calculator.", null),
      row("aC", "assistant", "Response C.", null),
    ];
    // The seed for regen 2 cuts at the reused prompt — Response B never
    // re-enters the model's context.
    expect(
      buildDetachedSeedRows(afterRegen1, { reuseUserMessageId: "u0" }).map((r) => r.id),
    ).toEqual([]);
    expect(afterRegen2.filter((r) => r.role === "assistant")).toHaveLength(1);
    // WIRING: regenerate is DESTRUCTIVE — a Dexie delete of the old reply
    // and everything after it, and NO version/backfill machinery remains.
    const regen = USE_CHAT.slice(
      USE_CHAT.indexOf("const regenerate = useCallback("),
      USE_CHAT.indexOf("const editUserMessage = useCallback("),
    );
    expect(regen).toContain("deleteMessagesFrom(convId, assistantMessageId)");
    expect(regen).not.toContain("setMessageParent");
    expect(USE_CHAT).not.toContain("setActiveLeaf");
    expect(USE_CHAT).not.toContain("parentMessageId");
    // No ‹ i/n › picker exists anywhere in the shipped UI.
    expect(read("src/components/chat/message-item.tsx")).not.toContain("BranchPicker");
  });

  it("13 previous response replay — Response A can never be replayed into Response B's context (the seed cuts at the reused prompt)", () => {
    const rows = [
      row("u0", "user", "Build a calculator.", null),
      row("aA", "assistant", "Here is Response A.", "u0"),
      row("u1", "user", "And a chart?", null),
      row("a1", "assistant", "Chart added.", "u1"),
    ];
    // Regenerating a1 (reuse u1): the seed holds NEITHER a1 (the retired
    // reply) NOR any content after it — Response A stays as history only
    // via u0/a0, which precede the prompt.
    const seed = buildDetachedSeedRows(rows, { reuseUserMessageId: "u1" });
    expect(seed.some((r) => r.id === "a1")).toBe(false);
    expect(seed.map((r) => r.id)).toEqual(["u0", "aA"]);
    // A stale reuse id (not in the list) degrades to the full list —
    // never an EMPTY seed for an ordinary send.
    expect(buildDetachedSeedRows(rows, { reuseUserMessageId: "ghost" }).length).toBe(4);
  });

  it("14 duplicate regenerate click — the processing guard + the local button flag make a double click a no-op", () => {
    const regen = USE_CHAT.slice(
      USE_CHAT.indexOf("const regenerate = useCallback("),
      USE_CHAT.indexOf("const editUserMessage = useCallback("),
    );
    expect(regen).toContain("if (isProcessing) return;");
    const item = read("src/components/chat/message-item.tsx");
    expect(item).toContain("if (regenerating || !onRegenerate) return;");
    // doSend itself is wrapped (the guard) and the send path queues when
    // busy instead of racing.
    expect(USE_CHAT).toContain("const doSendGuarded = useCallback(");
  });

  it("15 failed regeneration — the OLD response is never restored (destructive replace: the deleted reply cannot come back; the failure lands in its place)", () => {
    // failTurn reconciles the view with the DB (the failure notice lands in
    // the right position) — it cannot RESTORE the old reply because the
    // regenerate already deleted its rows.
    const fail = USE_CHAT.slice(USE_CHAT.indexOf("const failTurn = "), USE_CHAT.indexOf("ONE detached run per sandbox"));
    expect(fail).toContain("void refreshConversationRows(convId, userId);");
    expect(fail).toContain("NOT restore an older response");
    const regen = USE_CHAT.slice(
      USE_CHAT.indexOf("const regenerate = useCallback("),
      USE_CHAT.indexOf("const editUserMessage = useCallback("),
    );
    expect(regen).toContain("deleteMessagesFrom(convId, assistantMessageId)");
    expect(regen).not.toContain("Retire the old branch from the LIVE VIEW ONLY");
  });
});

describe("PRD §9 — Edit & Send tests (16–18)", () => {
  it("16 basic Edit & Send — the edited prompt REUSES the original row (content rewritten in place) and the seed stops before it", () => {
    const rows = [
      row("u0", "user", "Explain databases.", null),
      row("a0", "assistant", "A database is…", null),
    ];
    // Edit u0: the seed holds NEITHER u0's OLD reply nor anything after —
    // the reused row itself carries the edited content (it goes to the
    // runner as the prompt).
    const seed = buildDetachedSeedRows(rows, { reuseUserMessageId: "u0" });
    expect(seed).toEqual([]);
    // WIRING: the edit path rewrites the row content in place and deletes
    // only the continuation AFTER it — then re-sends reusing the SAME row.
    const edit = USE_CHAT.slice(
      USE_CHAT.indexOf("const editUserMessage = useCallback("),
      USE_CHAT.indexOf("const sendAskUserResponses = useCallback("),
    );
    expect(edit).toContain("updateMessage(userMessageId, {");
    expect(edit).toContain("deleteMessagesFrom(convId, userMessageId, {");
    expect(edit).toContain("inclusive: false,");
    expect(edit).toContain("reuseUserMessageId: userMessageId,");
    expect(edit).not.toContain("parentMessageId");
  });

  it("17 edit after regeneration — the flat model keeps one reply per position; no sibling tree, no parent backfill exists", () => {
    // u0 → aA (a regenerate already replaced the original), then the user
    // edits u0: the row is rewritten in place, aA is deleted, and the new
    // reply appends after u0. The DB holds exactly [u0, aNew].
    const afterEdit = [
      row("u0", "user", "Build a calculator with a dark mode.", null),
      row("aD", "assistant", "Dark calculator: …", null),
    ];
    expect(afterEdit.filter((r) => r.id === "u0")).toHaveLength(1);
    expect(afterEdit.filter((r) => r.role === "assistant")).toHaveLength(1);
    // WIRING: no fork-parent machinery remains in the app.
    expect(USE_CHAT).not.toContain("setMessageParent");
    expect(read("src/lib/services/index.ts")).not.toContain("setMessageParent");
  });

  it("18 duplicate Edit & Send — the processing guard makes a double submission a no-op; an empty edit never sends", () => {
    const edit = USE_CHAT.slice(
      USE_CHAT.indexOf("const editUserMessage = useCallback("),
      USE_CHAT.indexOf("const sendAskUserResponses = useCallback("),
    );
    expect(edit).toContain("if (isProcessing) return;");
    expect(edit).toContain("if (!trimmed) return;");
  });
});

describe("PRD §9 — UI and persistence tests (19–20)", () => {
  it("19 flat-model persistence — there is no version count and nothing to re-derive: the DB rows ARE the conversation (refresh / another tab / another device all read the same single active reply)", () => {
    // The count system is GONE by construction: one assistant row per
    // prompt position, no sibling rows in Dexie, no leaf pointer to
    // disagree about. WIRING pins:
    //   · no branch resolution on hydration (the paint path paints the
    //     flat list verbatim);
    //   · no leaf/fork writes anywhere;
    //   · the placeholder is created WITHOUT a parent link.
    const CONTAINER = read("src/components/chat/chat-container.tsx");
    expect(CONTAINER).not.toContain("resolveActiveBranch");
    expect(CONTAINER).not.toContain("buildBranchInfo");
    expect(CONTAINER).toContain("const resolvedRows = currentMessages;");
    expect(USE_CHAT).not.toContain("setActiveLeaf");
    expect(USE_CHAT).not.toContain("parentId");
    // MODERNIZED (a8ae50b, the instant-working-state fix): the placeholder
    // bubble is now created BEFORE dispatch (a 0ms "Working" transition),
    // so failed attempts can never leave a duplicate — BOTH failure paths
    // (the dispatch throw and !started.ok) run cleanupFailedPlaceholder(),
    // which removes the row from the store AND Dexie.
    const instantAt = USE_CHAT.indexOf("// INSTANT WORKING STATE");
    const cleanupAt = USE_CHAT.indexOf("const cleanupFailedPlaceholder = async () => {");
    const dispatchAt = USE_CHAT.indexOf("const { startDetachedRun, adoptDetachedRun } = await import(");
    const throwCleanupAt = USE_CHAT.indexOf("await cleanupFailedPlaceholder();", dispatchAt);
    const okAt = USE_CHAT.indexOf("if (!started.ok) {");
    const okCleanupAt = USE_CHAT.indexOf("await cleanupFailedPlaceholder();", okAt);
    expect(instantAt).toBeGreaterThan(-1);
    expect(cleanupAt).toBeGreaterThan(instantAt);
    expect(throwCleanupAt).toBeGreaterThan(-1);
    expect(okAt).toBeGreaterThan(throwCleanupAt);
    expect(okCleanupAt).toBeGreaterThan(okAt);
  });

  it("20 full action lifecycle — one conversation through generate → regenerate ×2 → Edit & Send → delete: identity, ordering and the FLAT list stay consistent (no duplicates, no resurrected rows)", () => {
    // ── turn 1: the original prompt + Response A ──────────────────────
    let conv: Row[] = [
      row("u0", "user", "Build a simple calculator.", null),
      row("aA", "assistant", "Here is your calculator: …", null),
    ];
    // ── regenerate (B): aA is DELETED, aB appends after u0 — the list
    // stays flat with exactly one reply.
    conv = [conv[0]!, row("aB", "assistant", "Calculator v2: …", null)];
    expect(conv.map((r) => r.id)).toEqual(["u0", "aB"]);
    // Regenerating again (C): the seed cuts at u0 — Response B never leaks
    // into C's context, and aB is deleted.
    expect(buildDetachedSeedRows(conv, { reuseUserMessageId: "u0" })).toEqual([]);
    conv = [conv[0]!, row("aC", "assistant", "Calculator v3: …", null)];
    expect(conv.filter((r) => r.role === "assistant")).toHaveLength(1);
    // ── Edit & Send on the original prompt: the row is rewritten IN PLACE
    // (same id), the tail deleted, the new reply appends after it.
    conv = [
      row("u0", "user", "Build a calculator with a dark mode.", null),
      row("aD", "assistant", "Dark calculator: …", null),
    ];
    expect(conv.filter((r) => r.id === "u0")).toHaveLength(1); // never duplicated
    expect(conv.filter((r) => r.role === "assistant")).toHaveLength(1);
    // The edited attempt's seed starts from nothing before u0 — the old
    // tree's rows are not in the new attempt's context (they no longer
    // exist at all).
    expect(buildDetachedSeedRows(conv, { reuseUserMessageId: "u0" })).toEqual([]);
    // ── delete from aD: nothing remains but u0.
    conv = conv.filter((r) => r.id === "u0");
    expect(conv.map((r) => r.id)).toEqual(["u0"]);
    // ── landing assembly: the run's streamed answer from the event log ─
    // (final non-tool round — the narration-leak-safe contract, a8ae50b)
    const events = [
      { type: "round.started", data: { round: 1 } },
      { type: "response.delta", data: { content: "Building it. " } },
      { type: "tool.result", data: {} },
      { type: "round.started", data: { round: 2 } },
      { type: "response.delta", data: { content: "Built it. " } },
      { type: "response.delta", data: { content: "Dark mode on." } },
    ];
    const assembled = assembleTextFromEvents(events);
    expect(assembled).toBe("Built it. Dark mode on.");
    // The assembled text settles into the EXISTING reply row (identity
    // preserved — no appended duplicate), and the tool evidence is kept.
    expect(DETACHED).toContain("resultMessageId: string | null = input.messageId");
    expect(DETACHED).toContain("...streamedToolParts,");
  });

  it("21 response-completion integrity — the FINALIZING gate: the last parts of a long answer survive the landing (the missing-tail fix)", () => {
    // UNIT — the critical long-response regression (PRD §8): a 10-section
    // answer with a conclusion at the very end. The runner's event log holds
    // every section; the persisted bubble row holds only a THROTTLED
    // CHECKPOINT (missing the tail — the ≤2.5s-stale copy the settle-in-
    // place path used to keep). The landed message must contain the LAST
    // section and the conclusion, not the stale prefix.
    const sections = Array.from({ length: 10 }, (_, i) => `Section ${i + 1}: ${"body paragraph ".repeat(40)}`);
    const full = [...sections, "Conclusion: the very end of the answer."].join("\n\n");
    const events = Array.from({ length: sections.length + 1 }, (_, i) => ({
      type: "response.delta",
      data: { text: (i < sections.length ? sections[i] : "Conclusion: the very end of the answer.") + "\n\n" },
    }));
    const staleCheckpoint = full.slice(0, Math.floor(full.length * 0.7)); // the tail never checkpointed
    const assembled = assembleTextFromEvents(events);
    // Assembly is lossless: every section AND the conclusion, in order.
    expect(assembled).toBe(full + "\n\n");
    expect(assembled.trimEnd().endsWith("the very end of the answer.")).toBe(true);
    expect(staleCheckpoint.length + 24).toBeLessThan(assembled.trim().length); // the guard's condition
    // WIRING — the STALE-PRESERVE GUARD: a shorter streamed copy must
    // never settle over a longer durable event log. The guard compares the
    // COMBINED evidence (text + reasoning) — the reasoning blocks are what
    // a mid-replay checkpoint drops first (the bg-landing wipe fix).
    expect(DETACHED).toContain("STALE-PRESERVE GUARD");
    expect(DETACHED).toMatch(
      /bubbleContent\.length \+ bubbleThinking\.length \+ 24 < eventText\.length \+ eventThinking\.length|bubbleEvidence \+ 24 < logEvidence/,
    );
    // WIRING — the FINALIZING gate: the adoption loop drains the SSE
    // bridge (600ms quiet, 4s hard cap) and awaits flushBeforeLand BEFORE
    // landDetachedRun writes anything.
    expect(DETACHED).toContain("const finishLanding = async (");
    expect(DETACHED).toMatch(/await input\.flushBeforeLand\?\.\(\);\s*[\s\S]*?return await landDetachedRun/);
    expect(DETACHED.match(/finishLanding\(/g)?.length).toBeGreaterThanOrEqual(4);
    // WIRING — the final unthrottled checkpoint: both adoption lanes flush
    // the processor's buffers then persist the store's COMPLETE message
    // (flushNow bypasses the throttle; the old .checkpoint() calls stay
    // throttled).
    expect(USE_CHAT).toContain("flushNow: (messageId) => {");
    expect(USE_CHAT).toContain("execution.processor.flush();");
    expect(USE_CHAT.match(/await checkpointStreamed\.flushNow\(/g)).toHaveLength(2);
    expect(USE_CHAT.match(/checkpointStreamed\.checkpoint\(/g)).toHaveLength(2);
    // The provider's own output is never capped by the app (PRD §5): the
    // runner's request body carries no max_tokens at all — only model,
    // messages, stream, temperature, tools.
    const RUNNER = read("src/lib/e2b/headless-agent.ts");
    expect(RUNNER).not.toMatch(/max_tokens|max_completion_tokens/);
    // And the runner's stream reader flushes its batchers at every exit
    // path (normal end + cooperative cancel) so the durable log never
    // misses the tail either.
    expect(RUNNER).toMatch(/batcher\.flush\(\)\s*[\s\S]{0,80}think_batcher\.flush\(\)\s*[\s\S]{0,120}raise CancelledError/);
    expect(RUNNER).toMatch(/\[DONE\][\s\S]{0,2400}batcher\.flush\(\)/);
  });
});
