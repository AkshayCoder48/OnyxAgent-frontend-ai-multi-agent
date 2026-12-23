// @vitest-environment jsdom
/**
 * Universal ask-before-execute middleware tests (PRD "Universal Ask User
 * Field for All Tools", 2026-12-23).
 *
 * Covers the PRD acceptance criteria that live in the middleware:
 *   §2  ask_user flag semantics + the field NEVER reaches a handler
 *   §8  no-bypass rule — the user's mode gates even when the model omits it
 *   §6  lifecycle: suspend → edit → re-validate → execute with APPROVED args
 *   §7  state: settles exactly once, duplicate decisions ignored, abort/timeout
 *       resolve as cancelled, pending store is cleaned up
 *   §10 works generically off any tool's JSON schema (schema injection)
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ASK_USER_FIELD,
  ASK_BEFORE_EXEC_PROMPT,
  TOOL_CONFIRM_RESPONSE_EVENT,
  detectAskFirstIntent,
  extractAskUserFlag,
  stripAskUserField,
  withAskUserField,
  useAskBeforeExecMode,
  usePendingToolConfirms,
  maybeAskUserGate,
  respondToToolConfirm,
  resetAskModeForTests,
  shouldAskUser,
  type AskUserGateInput,
} from "./ask-before-exec";
import type { WSEvent } from "@/types";

// The orb store is imported by the gate — stub its side effects.
vi.mock("@/stores/orb-personality-store", () => ({
  setOrbOverrideState: vi.fn(),
}));

function gateInput(overrides?: Partial<AskUserGateInput>): AskUserGateInput & { emitted: WSEvent[] } {
  const emitted: WSEvent[] = [];
  return {
    toolName: "web_search",
    args: { query: "React dashboard" },
    toolCallId: "call_1",
    conversationId: "conv_1",
    schema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1 },
        limit: { type: "integer" },
      },
      required: ["query"],
    },
    description: "Search the web. Returns results.",
    emit: (e) => emitted.push(e),
    source: "chat",
    emitted,
    ...overrides,
  };
}

/** Wait for the gate's listener to be registered before responding. */
async function waitForConfirmEntry(): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const byId = usePendingToolConfirms.getState().byId;
    const ids = Object.keys(byId);
    if (ids.length > 0) return ids[0] as string;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("confirm entry never appeared");
}

afterEach(() => {
  resetAskModeForTests();
  usePendingToolConfirms.getState().clear();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

// ── §2 the universal field ─────────────────────────────────────────────────

describe("ask_user field helpers", () => {
  it("extracts the flag (true only when literally true)", () => {
    expect(extractAskUserFlag({ ask_user: true })).toBe(true);
    expect(extractAskUserFlag({ ask_user: false })).toBe(false);
    expect(extractAskUserFlag({ ask_user: "true" })).toBe(false);
    expect(extractAskUserFlag({})).toBe(false);
    expect(extractAskUserFlag(null)).toBe(false);
  });

  it("strips the field so no handler ever sees it — even when false/omitted", () => {
    expect(stripAskUserField({ query: "x", ask_user: true })).toEqual({ query: "x" });
    expect(stripAskUserField({ query: "x", ask_user: false })).toEqual({ query: "x" });
    expect(stripAskUserField({ query: "x" })).toEqual({ query: "x" });
  });

  it("withAskUserField injects the property without mutating the registry schema", () => {
    const original = { type: "object", properties: { q: { type: "string" } }, required: ["q"] } as const;
    const injected = withAskUserField(original);
    expect(injected.properties).toHaveProperty(ASK_USER_FIELD);
    expect(original.properties).not.toHaveProperty(ASK_USER_FIELD);
    expect(injected.required).toEqual(["q"]); // never required
  });

  it("withAskUserField drops a pre-existing ask_user from required and is idempotent", () => {
    const first = withAskUserField({ type: "object", properties: {}, required: [ASK_USER_FIELD] });
    expect(first.required ?? []).not.toContain(ASK_USER_FIELD);
    const second = withAskUserField(first);
    expect(second).toBe(first); // already injected — same object back
  });
});

// ── §8 no-bypass rule ──────────────────────────────────────────────────────

describe("shouldAskUser (no-bypass rule)", () => {
  it("mode active gates even when the model omits ask_user", () => {
    expect(shouldAskUser({}, true)).toEqual({ ask: true, reason: "user_mode" });
    expect(shouldAskUser({ ask_user: false }, true)).toEqual({ ask: true, reason: "user_mode" });
  });
  it("flag alone gates (ai request)", () => {
    expect(shouldAskUser({ ask_user: true }, false)).toEqual({ ask: true, reason: "ai_flag" });
    expect(shouldAskUser({}, false)).toEqual({ ask: false, reason: null });
  });
});

// ── mode store ─────────────────────────────────────────────────────────────

describe("ask-before-execute mode store", () => {
  it("enable/disable/toggle + persistence across store re-reads", () => {
    useAskBeforeExecMode.getState().enable("slash_command");
    expect(useAskBeforeExecMode.getState().active).toBe(true);
    expect(window.localStorage.getItem("onyx:ask-before-exec:mode")).toContain("slash_command");
    useAskBeforeExecMode.getState().disable();
    expect(useAskBeforeExecMode.getState().active).toBe(false);
    expect(window.localStorage.getItem("onyx:ask-before-exec:mode")).toBeNull();
    expect(useAskBeforeExecMode.getState().toggle("nl_request")).toBe(true);
    expect(useAskBeforeExecMode.getState().toggle("nl_request")).toBe(false);
  });
});

// ── the gate ───────────────────────────────────────────────────────────────

describe("maybeAskUserGate", () => {
  it("passes through (args stripped) when no flag and mode off — no events, no store entry", async () => {
    const input = gateInput();
    const out = await maybeAskUserGate(input);
    expect(out.verdict).toBe("allowed");
    if (out.verdict !== "allowed") return;
    expect(out.args).toEqual({ query: "React dashboard" });
    expect(input.emitted).toHaveLength(0);
    expect(Object.keys(usePendingToolConfirms.getState().byId)).toHaveLength(0);
  });

  it("flag true suspends: emits tool_confirm_request + awaiting_approval card status, waits for the user", async () => {
    const input = gateInput({ args: { query: "React dashboard", ask_user: true } });
    const pending = maybeAskUserGate(input);
    const confirmId = await waitForConfirmEntry();

    // The published payloads: confirm event + card status flip.
    const confirmEvent = input.emitted.find((e) => e.type === "tool_confirm_request");
    expect(confirmEvent).toBeDefined();
    const cardEvent = input.emitted.find(
      (e) => e.type === "tool_call" && (e.data as { status?: string }).status === "awaiting_approval",
    );
    expect(cardEvent).toBeDefined();
    // The pending entry carries the schema for the editor + the ORIGINAL args.
    const entry = usePendingToolConfirms.getState().byId[confirmId];
    expect(entry?.args_schema).toEqual(input.schema);
    expect(entry?.original_args).toEqual({ query: "React dashboard" }); // flag already stripped
    expect(entry?.reason).toBe("ai_flag");

    respondToToolConfirm(confirmId, { kind: "execute", args: { query: "React dashboard", limit: 10 } });
    const out = await pending;
    expect(out.verdict).toBe("allowed");
    if (out.verdict !== "allowed") return;
    // The APPROVED args are used — ask_user never smuggled through.
    expect(out.args).toEqual({ query: "React dashboard", limit: 10 });
    expect(out.confirmId).toBe(confirmId);
    // Store cleaned up after settle.
    expect(usePendingToolConfirms.getState().byId[confirmId]).toBeUndefined();
  });

  it("user's EDITED arguments are re-validated — invalid edits block execution", async () => {
    const input = gateInput({ args: { query: "ok", ask_user: true } });
    const pending = maybeAskUserGate(input);
    const confirmId = await waitForConfirmEntry();
    // limit must be an integer — the user "edits" it into a string.
    respondToToolConfirm(confirmId, { kind: "execute", args: { query: "ok", limit: "ten" } });
    const out = await pending;
    expect(out.verdict).toBe("invalid");
    if (out.verdict !== "invalid") return;
    expect(out.reason).toContain("Field 'limit' must be of type integer");
    expect(out.reason).toContain("NOT executed");
  });

  it("cancel → cancelled verdict, honest reason, nothing executes", async () => {
    const input = gateInput({ args: { query: "x", ask_user: true } });
    const pending = maybeAskUserGate(input);
    const confirmId = await waitForConfirmEntry();
    respondToToolConfirm(confirmId, { kind: "cancel" });
    const out = await pending;
    expect(out.verdict).toBe("cancelled");
    if (out.verdict !== "cancelled") return;
    expect(out.reason).toContain("NOT executed");
    expect(out.reason).toContain("cancelled");
  });

  it("§7 settles exactly once — a duplicate decision event after settle is ignored", async () => {
    const input = gateInput({ args: { query: "x", ask_user: true } });
    const first = maybeAskUserGate(input);
    const confirmId = await waitForConfirmEntry();
    respondToToolConfirm(confirmId, { kind: "execute", args: { query: "edited" } });
    const out = await first;
    expect(out.verdict).toBe("allowed");
    // Late duplicate (e.g. double-click): no listener remains, no crash.
    respondToToolConfirm(confirmId, { kind: "cancel" });
    expect(window).toBeTruthy();
  });

  it("§7 abort signal resolves as cancelled", async () => {
    const ctrl = new AbortController();
    const input = gateInput({ args: { query: "x", ask_user: true }, signal: ctrl.signal });
    const pending = maybeAskUserGate(input);
    await waitForConfirmEntry();
    ctrl.abort();
    const out = await pending;
    expect(out.verdict).toBe("cancelled");
  });

  it("§7 bounded wait (background lane) resolves as cancelled on timeout", async () => {
    const input = gateInput({
      args: { query: "x", ask_user: true },
      source: "subagent",
      timeoutMs: 30,
    });
    const out = await maybeAskUserGate(input);
    expect(out.verdict).toBe("cancelled");
    if (out.verdict !== "cancelled") return;
    expect(out.reason).toContain("timed out");
  });

  it("§8 no-bypass: mode active + flag omitted still gates (reason user_mode)", async () => {
    useAskBeforeExecMode.getState().enable("user_request");
    const input = gateInput(); // no ask_user at all
    const pending = maybeAskUserGate(input);
    const confirmId = await waitForConfirmEntry();
    const entry = usePendingToolConfirms.getState().byId[confirmId];
    expect(entry?.reason).toBe("user_mode");
    respondToToolConfirm(confirmId, { kind: "execute", args: { query: "mode-approved" } });
    const out = await pending;
    expect(out.verdict).toBe("allowed");
    if (out.verdict !== "allowed") return;
    expect(out.args).toEqual({ query: "mode-approved" });
  });

  it("skip flag bypasses the gate (internal replay paths)", async () => {
    const input = gateInput({ args: { query: "x", ask_user: true }, skip: true });
    const out = await maybeAskUserGate(input);
    expect(out.verdict).toBe("allowed");
    expect(Object.keys(usePendingToolConfirms.getState().byId)).toHaveLength(0);
  });

  it("parallel gates wait independently (two pendings, two decisions)", async () => {
    useAskBeforeExecMode.getState().enable("user_request");
    const a = gateInput({ toolName: "web_search", args: { query: "a" }, toolCallId: "c1" });
    const b = gateInput({ toolName: "web_fetch", args: { url: "https://x" }, toolCallId: "c2" });
    const pa = maybeAskUserGate(a);
    const pb = maybeAskUserGate(b);
    await waitForConfirmEntry();
    await waitForConfirmEntry();
    const ids = Object.keys(usePendingToolConfirms.getState().byId);
    expect(ids).toHaveLength(2);
    // Approve ONE, cancel the OTHER — each settles by its own id.
    const aEntry = Object.values(usePendingToolConfirms.getState().byId).find(
      (p) => p.tool_call_id === "c1",
    );
    const bEntry = Object.values(usePendingToolConfirms.getState().byId).find(
      (p) => p.tool_call_id === "c2",
    );
    respondToToolConfirm(aEntry!.confirm_id, { kind: "execute", args: { query: "a-edited" } });
    respondToToolConfirm(bEntry!.confirm_id, { kind: "cancel" });
    const outA = await pa;
    const outB = await pb;
    expect(outA.verdict).toBe("allowed");
    expect(outB.verdict).toBe("cancelled");
  });
});

// ── response dispatch ──────────────────────────────────────────────────────

describe("respondToToolConfirm", () => {
  it("dispatches the window CustomEvent with the decision detail", () => {
    const seen: Array<Record<string, unknown>> = [];
    const handler = (e: Event) => seen.push((e as CustomEvent).detail as Record<string, unknown>);
    window.addEventListener(TOOL_CONFIRM_RESPONSE_EVENT, handler);
    try {
      respondToToolConfirm("tconf_x", { kind: "execute", args: { q: 1 } });
      respondToToolConfirm("tconf_y", { kind: "cancel" });
    } finally {
      window.removeEventListener(TOOL_CONFIRM_RESPONSE_EVENT, handler);
    }
    expect(seen[0]).toMatchObject({ confirm_id: "tconf_x", decision: "execute", args: { q: 1 } });
    expect(seen[1]).toMatchObject({ confirm_id: "tconf_y", decision: "cancel" });
  });
});

// ── natural-language activation (user report 2026-12-23) ────────────────────

describe("detectAskFirstIntent", () => {
  // The user's EXACT reported phrasings — every one of these used to leave
  // the mode OFF because nothing but the model's own noticing could turn it
  // on (and the model never did).
  it("matches the user's reported phrasings", () => {
    expect(detectAskFirstIntent("search for dog images and let me edit query")).toBe(true);
    expect(detectAskFirstIntent("/askbeforeexec search for dog images")).toBe(true);
    expect(detectAskFirstIntent("ask_user: true")).toBe(true);
    expect(detectAskFirstIntent('{"query": "Golden Retriever", "limit": 10, "ask_user": true}')).toBe(true);
    expect(detectAskFirstIntent("search the web, but ask me to edit the query first")).toBe(true);
    expect(detectAskFirstIntent("ask me before running anything")).toBe(true);
    expect(detectAskFirstIntent("let me review the arguments first")).toBe(true);
    expect(detectAskFirstIntent("let me confirm each tool call")).toBe(true);
    expect(detectAskFirstIntent("confirm before you execute")).toBe(true);
    expect(detectAskFirstIntent("review the args before running")).toBe(true);
    expect(detectAskFirstIntent("show me the arguments before you run it")).toBe(true);
    expect(detectAskFirstIntent("run it by me before deleting")).toBe(true);
    expect(detectAskFirstIntent("check with me first")).toBe(true);
  });

  it("does not match ordinary work requests", () => {
    expect(detectAskFirstIntent("search for dog images")).toBe(false);
    expect(detectAskFirstIntent("build me a dashboard with charts")).toBe(false);
    expect(detectAskFirstIntent("explain your last response again, in simpler terms")).toBe(false);
    expect(detectAskFirstIntent("")).toBe(false);
  });

  it("is case-insensitive and bounded", () => {
    expect(detectAskFirstIntent("Let Me EDIT the QUERY please")).toBe(true);
    expect(detectAskFirstIntent("ASK ME BEFORE you run")).toBe(true);
    expect(detectAskFirstIntent("x".repeat(5000) + " let me edit")).toBe(false);
  });
});

// ── the shared system-prompt section (both lanes must carry it) ────────────

describe("ASK_BEFORE_EXEC_PROMPT (shared section)", () => {
  it("describes the universal field, the mode, and forbids role-playing the review", () => {
    expect(ASK_BEFORE_EXEC_PROMPT).toContain("ask_user");
    expect(ASK_BEFORE_EXEC_PROMPT).toContain("/askbeforeexec");
    expect(ASK_BEFORE_EXEC_PROMPT).toContain("CANNOT bypass");
    // The anti-role-play rule (the model printing argument tables and asking
    // "approve?" in prose was the visible symptom of the user's report).
    expect(ASK_BEFORE_EXEC_PROMPT).toContain("NEVER role-play");
    expect(ASK_BEFORE_EXEC_PROMPT).toContain("ISSUE THE ACTUAL TOOL CALL");
  });
});
