/**
 * PRD "Sandbox Reliability, Response Integrity & Message Actions" — the 20
 * mandatory regression scenarios (§9). Each test names its PRD scenario
 * number. Layers:
 *   · REAL unit tests over the pure decision helpers
 *     (buildDetachedSeedRows, assembleTextFromEvents, branches/*) — the
 *     regenerate/edit windows, the count semantics, the event-log assembly;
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
import { buildBranchInfo, resolveActiveBranch, siblingGroup } from "@/lib/chat/branches";

const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");
const USE_CHAT = read("src/hooks/use-chat.ts");
const ROUTE = read("src/app/api/sandbox/route.ts");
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
    expect(caseBody).toContain("evictCacheEntry(");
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
    // fallback 1h — configured via the sanctioned setTimeout path.
    const controller = read("src/lib/e2b/exec-controller.ts");
    expect(controller).toContain("await sandbox.setTimeout(24 * 60 * 60 * 1000)");
    expect(controller).toContain("await sandbox.setTimeout(60 * 60 * 1000)");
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
      { type: "response.delta", data: { text: "Here is " } },
      { type: "tool.started", data: { name: "run_terminal" } },
      { type: "tool.result", data: { output: "ok" } },
      { type: "response.delta", data: { text: "your calculator." } },
      { type: "round.completed", data: {} },
    ];
    expect(assembleTextFromEvents(events)).toBe("Here is your calculator.");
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
    const assembly = DETACHED.indexOf("if (!hasAssistantText && !preserveExisting && eventText) {");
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
  it("11 normal regeneration — the prompt is NEVER duplicated (the reused user row is not re-inserted) and the reply is its true sibling (unit + wiring)", () => {
    // WIRING: on reuse the user-row insert is skipped entirely.
    const lane = USE_CHAT.slice(
      USE_CHAT.indexOf("THE USER ROW (PRD §4 regenerate"),
      USE_CHAT.indexOf("// Dispatch to the sandbox"),
    );
    expect(lane).toContain("if (!userRowId) {");
    expect(lane).toContain("REGENERATE (reuseUserMessageId): the prompt's row already");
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

  it("12 multiple regenerations — each attempt is a separate version; only the selected version is on the active path; the count derives from the rows", () => {
    // Three sibling replies under the same user row (A, B=regenerate 1,
    // C=regenerate 2). The pill counts ALL siblings (index/count) and the
    // count is the same regardless of which version is active.
    const conv = [
      row("u0", "user", "Build a calculator.", null),
      row("aA", "assistant", "Response A.", "u0"),
      row("aB", "assistant", "Response B.", "u0"),
      row("aC", "assistant", "Response C.", "u0"),
    ];
    for (const leaf of ["aA", "aB", "aC"]) {
      const path = resolveActiveBranch(conv, leaf);
      expect(path.map((r) => r.id)).toEqual(["u0", leaf]);
      const info = buildBranchInfo(conv, path);
      expect(info.get(leaf)).toMatchObject({ index: { aA: 1, aB: 2, aC: 3 }[leaf]!, count: 3 });
      // The sibling versions stay reachable — never merged into one row.
      expect(siblingGroup(conv, conv.find((r) => r.id === leaf)!).map((r) => r.id))
        .toEqual(["aA", "aB", "aC"]);
    }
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
    // A stale reuse id (not on the active path) degrades to the full path —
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

  it("15 failed regeneration — the last successful response is restored to the view (the rows were never deleted from Dexie)", () => {
    // failTurn repaints the Dexie rows — the retired branch comes back
    // alongside the honest failure notice.
    const fail = USE_CHAT.slice(USE_CHAT.indexOf("const failTurn = "), USE_CHAT.indexOf("ONE detached run per sandbox"));
    expect(fail).toContain("void refreshConversationRows(convId, userId);");
    // And the retirement only ever touched the live store — no Dexie delete.
    const regen = USE_CHAT.slice(
      USE_CHAT.indexOf("const regenerate = useCallback("),
      USE_CHAT.indexOf("const editUserMessage = useCallback("),
    );
    expect(regen).toContain("Retire the old branch from the LIVE VIEW ONLY");
    expect(regen).not.toContain("deleteMessage");
  });
});

describe("PRD §9 — Edit & Send tests (16–18)", () => {
  it("16 basic Edit & Send — the edited prompt forks at the original's parent: the new row carries parent_id and the seed stops at the fork point", () => {
    const rows = [
      row("u0", "user", "Explain databases.", null),
      row("a0", "assistant", "A database is…", "u0"),
    ];
    // The edited prompt forks at the user row's parent (null → root).
    const seed = buildDetachedSeedRows(rows, { parentMessageId: null });
    expect(seed).toEqual([]);
    // Mid-conversation fork: everything up to AND INCLUDING the fork
    // parent (the message before the edited prompt) is the context.
    const seed2 = buildDetachedSeedRows(rows, { parentMessageId: "u0" });
    expect(seed2.map((r) => r.id)).toEqual(["u0"]);
    // WIRING: the detached lane persists the forked user row WITH parent_id.
    const lane = USE_CHAT.slice(
      USE_CHAT.indexOf("THE USER ROW (PRD §4 regenerate"),
      USE_CHAT.indexOf("// Dispatch to the sandbox"),
    );
    expect(lane).toContain("...(opts.parentMessageId !== undefined");
    expect(lane).toContain("{ parentId: opts.parentMessageId }");
  });

  it("17 edit after regeneration — the edited prompt becomes the active input; the old reply versions stay grouped under their original prompt", () => {
    // u0 → aA / aB (a regenerate), then the user edits u0: the fork
    // parent is null (root) and the OLD tree stays intact + grouped.
    const conv = [
      row("u0", "user", "Build a calculator.", null),
      row("aA", "assistant", "Response A.", "u0"),
      row("aB", "assistant", "Response B.", "u0"),
    ];
    const seed = buildDetachedSeedRows(conv, { parentMessageId: null });
    expect(seed).toEqual([]); // the edited attempt starts from the fork point
    // The old tree is untouched: siblings still group under u0.
    expect(siblingGroup(conv, conv[1]!).map((r) => r.id)).toEqual(["aA", "aB"]);
    // And the regenerated original gets its parent BACKFILLED so the pill
    // counts it with the new sibling.
    const regen = USE_CHAT.slice(
      USE_CHAT.indexOf("const regenerate = useCallback("),
      USE_CHAT.indexOf("const editUserMessage = useCallback("),
    );
    expect(regen).toContain("setMessageParent(targetMsg.id, userMsg.id)");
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
  it("19 regeneration-count persistence — the count is derived from PERSISTED parent links: a re-derived view (refresh / another device) shows the same count", () => {
    // The count is NOT frontend state — it is sibling rows sharing a
    // parent in Dexie. Re-deriving from the same rows gives identical
    // counts (the refresh / second-device case).
    const conv = [
      row("u0", "user", "Build a calculator.", null),
      row("aA", "assistant", "Response A.", "u0"),
      row("aB", "assistant", "Response B.", "u0"),
    ];
    const derive = (leaf: string) => {
      const path = resolveActiveBranch(conv, leaf);
      return buildBranchInfo(conv, path).get(leaf)?.count ?? 0;
    };
    expect(derive("aB")).toBe(2); // regenerated once → two versions
    // A re-derived view (a "refresh": a fresh derivation pass) is stable.
    expect(derive("aB")).toBe(derive("aB"));
    // WIRING: the reply placeholder is created WITH the parent link, the
    // retired reply's parent is backfilled at regenerate time, and the
    // ACTIVE-LEAF POINTER follows the new reply (the selected version
    // survives a refresh — never falls back to the retired branch).
    expect(USE_CHAT).toContain("...(userRowId ? { parentId: userRowId } : {}),");
    expect(USE_CHAT).toContain("conversationService.setActiveLeaf(convId, placeholder.id)");
    // Failed attempts never count: a failed regenerate leaves the OLD
    // tree unchanged (no extra sibling row was written — the placeholder
    // is only created after started.ok).
    const ok = USE_CHAT.indexOf("if (!started.ok) {");
    const placeholderAt = USE_CHAT.indexOf("const placeholder = await conversationService.addMessage");
    expect(ok).toBeGreaterThan(-1);
    expect(placeholderAt).toBeGreaterThan(ok);
  });

  it("20 full action lifecycle — one conversation through generate → regenerate ×2 → version switch → Edit & Send → landing assembly: identity, ordering and counts stay consistent", () => {
    // ── turn 1: the original prompt + Response A ──────────────────────
    let conv: Row[] = [
      row("u0", "user", "Build a simple calculator.", null),
      row("aA", "assistant", "Here is your calculator: …", "u0"),
    ];
    // ── regenerate twice: B then C, both children of u0 ──────────────
    conv.push(row("aB", "assistant", "Calculator v2: …", "u0"));
    conv.push(row("aC", "assistant", "Calculator v3: …", "u0"));
    // Regenerating C: the seed is everything BEFORE u0 (nothing) — A and
    // B never leak into C's context.
    expect(buildDetachedSeedRows(resolveActiveBranch(conv, "aC"), { reuseUserMessageId: "u0" }))
      .toEqual([]);
    // The active path shows ONLY the selected version.
    expect(resolveActiveBranch(conv, "aC").map((r) => r.id)).toEqual(["u0", "aC"]);
    expect(buildBranchInfo(conv, resolveActiveBranch(conv, "aC")).get("aC"))
      .toMatchObject({ index: 3, count: 3 });
    // Switching back to version A changes the view, never the count.
    expect(resolveActiveBranch(conv, "aA").map((r) => r.id)).toEqual(["u0", "aA"]);
    expect(buildBranchInfo(conv, resolveActiveBranch(conv, "aA")).get("aA"))
      .toMatchObject({ index: 1, count: 3 });
    // ── Edit & Send on the original prompt: a forked sibling tree ─────
    conv = [
      ...conv,
      row("u0e", "user", "Build a calculator with a dark mode.", null), // root fork
      row("aD", "assistant", "Dark calculator: …", "u0e"),
    ];
    // The fork's seed starts from its fork point (root) — the old tree's
    // rows are not in the edited attempt's context.
    expect(buildDetachedSeedRows(resolveActiveBranch(conv, "aD"), { parentMessageId: null }))
      .toEqual([]);
    // The VIEW keeps the pre-fork tree above the fork (resolveActiveBranch's
    // legacy prefix — old versions stay readable), but the edited prompt
    // row appears EXACTLY ONCE (never duplicated by the re-send).
    const pathD = resolveActiveBranch(conv, "aD");
    expect(pathD.filter((r) => r.id === "u0e")).toHaveLength(1);
    expect(pathD.filter((r) => r.id === "aD")).toHaveLength(1);
    // The ORIGINAL versions stay reachable + sibling-grouped (the pill on
    // them still counts 3); the fork branch itself has no siblings yet.
    expect(siblingGroup(conv, conv[1]!).map((r) => r.id)).toEqual(["aA", "aB", "aC"]);
    expect(buildBranchInfo(conv, pathD).get("aD")).toBeUndefined();
    expect(buildBranchInfo(conv, pathD).get("u0e")).toBeUndefined();
    // ── landing assembly: the run's streamed answer from the event log ─
    const events = [
      { type: "response.delta", data: { content: "Built it. " } },
      { type: "tool.result", data: {} },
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
    // never settle over a longer durable event log.
    expect(DETACHED).toContain("STALE-PRESERVE GUARD");
    expect(DETACHED).toMatch(/bubbleContent\.length \+ 24 < eventText\.trim\(\)\.length/);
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
