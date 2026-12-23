"use client";

/**
 * UNIVERSAL ASK-BEFORE-EXECUTE MIDDLEWARE
 * (PRD "Universal Ask User Field for All Tools", 2026-12-23).
 *
 * ONE gate function — `maybeAskUserGate` — sits at EVERY tool dispatch site
 * (the foreground runtime loop, both subagent dispatch sites, and the
 * browser-tool bridge), BEFORE the permission gate and BEFORE any handler
 * runs. It implements the universal `ask_user` argument:
 *
 *   - `ask_user: true` on a tool call (the MODEL asking for review) OR the
 *     user's ask-before-execute MODE being active (/askbeforeexec, natural
 *     language, or an explicit user request) suspends execution and renders
 *     the interactive argument-editor card.
 *   - The user can EDIT every generated argument, add optional ones, remove
 *     optional ones, Reset to the AI's original values, Execute, or Cancel.
 *   - The APPROVED (possibly edited) arguments are re-validated against the
 *     tool's own JSON schema, then executed with the permission gate seeing
 *     exactly the approved values.
 *   - `ask_user` itself is NEVER forwarded to a tool handler (stripped from
 *     the args the handler receives — even when it is false/omitted, so no
 *     tool ever sees the field by accident).
 *
 * The wait mechanism mirrors ask-user-wait.ts / approval-gate.ts exactly:
 * the gate publishes a `tool_confirm_request` WSEvent + a live store entry,
 * sets the orb `awaiting_approval` override, and waits for a window
 * CustomEvent `agent:tool-confirm-response` with detail
 * `{ confirm_id, decision }` — raced against the turn's abort signal (and a
 * bounded timeout on the subagent/bridge lanes, where nobody may be
 * watching). Duplicate decisions are impossible: the wait settles exactly
 * once and removed listeners ignore further events for the same id.
 *
 * NO-BYPASS RULE (PRD §8): when the user's ask-before-execute MODE is
 * active, EVERY tool call gates — the model cannot skip review by simply
 * omitting `ask_user`. The mode can only be switched off by the user
 * (/askbeforeexec off, or the request ends the mode).
 */

import { create } from "zustand";
import type { WSEvent } from "@/types";
import { setOrbOverrideState } from "@/stores/orb-personality-store";
import { logWarn } from "@/lib/client-logger";
import { validateToolArgs } from "@/lib/tools/arg-validator";

// ---------------------------------------------------------------------------
// Field + helpers
// ---------------------------------------------------------------------------

/** The universal argument name. Reserved: never reaches a tool handler. */
export const ASK_USER_FIELD = "ask_user";

/**
 * The ASK-BEFORE-EXECUTE section of the system prompt — SHARED by the
 * foreground runtime (runtime.ts toolKnowledgeBase) and the detached sandbox
 * lane (use-chat buildTurnOptions → run config) so the model gets the SAME
 * contract no matter where the loop runs. Single source of truth.
 */
export const ASK_BEFORE_EXEC_PROMPT = `## ASK-BEFORE-EXECUTE (universal ask_user field — give the user the controls)
EVERY tool accepts one extra boolean argument: \`ask_user\`. When you set \`ask_user: true\`, the tool call PAUSES and the user gets an interactive card showing every argument you generated — they can edit values, add or remove optional arguments, then Execute or Cancel. The tool then runs with the APPROVED arguments (you receive the actual result and can continue). The user's edit is authoritative: if they changed a value, work with what they approved, not what you originally proposed.
- Use it when the user wants a say in the parameters: "ask me before executing tools", "let me edit the arguments before running", "show me the parameters first", "let me customise the search query before execution", "confirm every tool call with me", "do this with ask user true", "ask before running this particular command", "search the web, but ask me to edit the query first". Translate ANY such phrasing into the matching \`ask_user\` behaviour — a single call ("ask me to edit the query first" → that one call) or every call ("confirm every tool call" → set it on all of them for the rest of the task) — do not make the user repeat themselves.
- The user can also turn on a global ask-before-execute mode (\`/askbeforeexec\`): while it is active EVERY tool call is reviewed no matter what you do — you CANNOT bypass it by omitting \`ask_user\`, so do not try; just proceed normally and let the reviews happen.
- NEVER role-play the review in text. Do not print a table of the arguments and ask "approve?" in prose — that is NOT the feature. Instead ISSUE THE ACTUAL TOOL CALL (with \`ask_user: true\` when the user wants a say) and the platform pauses it and shows the review card automatically. A turn that ends with "here are the arguments, shall I proceed?" instead of a real tool call is a failed turn.
- While the global mode is active, keep calling tools normally — every call is paused and reviewed automatically. Never stop calling tools in order to "ask first" in text.
- If the user cancels a review, the tool did NOT run — the result you receive says so explicitly. Do not silently retry the same call; ask what they would like changed.
- Cheap, read-only, idempotent calls generally do not need review; calls with arguments the user would care about (queries they asked to shape, file paths, commands, send/publish/delete actions) do. When in doubt and the user is clearly in a "let me approve things" mood, ask.`;

/**
 * Natural-language ask-first intent (PRD-A "natural language activation").
 * Deterministic, client-side — never depends on the model noticing. When the
 * outgoing user message matches, the ask-before-execute MODE switches on for
 * the turn (source "nl_request") so every tool call in the turn is reviewed
 * (no-bypass rule), even if the model never sets ask_user itself.
 */
const ASK_FIRST_INTENT_PATTERNS: RegExp[] = [
  /\/askbeforeexec\b/i,
  /\bask[_\s-]?user\b/i,
  /\bask\s+me\s+before\b/i,
  /\bask\s+before\b/i,
  /\bask\s+first\b/i,
  /\bask\s+me\s+to\s+(?:edit|review|confirm|approve)/i,
  /\blet\s+me\s+(?:edit|review|confirm|approve|check)\b/i,
  /\blet\s+me\s+see\s+the\s+(?:arguments?|args|parameters?|query|command)/i,
  /\b(?:review|edit|show\s+me)\s+(?:the\s+)?(?:arguments?|args|parameters?|query)\b/i,
  /\b(?:confirm|approve)(?:\s+(?:each|every|all))?\s+(?:tool|before)\b/i,
  /\b(?:confirm|approve)\s+before\b/i,
  /\bcheck\s+with\s+me\b/i,
  /\brun\s+it\s+by\s+me\b/i,
  /\bbefore\s+you\s+(?:run|execute|search)\b/i,
  /\bbefore\s+executing\b/i,
];

/** True when the user's message asks for argument review/confirmation. */
export function detectAskFirstIntent(text: string): boolean {
  if (!text) return false;
  const t = String(text).slice(0, 2000);
  return ASK_FIRST_INTENT_PATTERNS.some((p) => p.test(t));
}

/** Window CustomEvent the confirm card dispatches with the user's decision. */
export const TOOL_CONFIRM_RESPONSE_EVENT = "agent:tool-confirm-response";

export type ToolConfirmResponse =
  | { kind: "execute"; args: Record<string, unknown> }
  | { kind: "cancel" };

/** Read the ask_user flag off a tool call's args (true only when literally true). */
export function extractAskUserFlag(args: Record<string, unknown> | null | undefined): boolean {
  return args?.[ASK_USER_FIELD] === true;
}

/** Shallow-copy args WITHOUT the ask_user field — the ONLY args shape any
 * tool handler ever receives. (PRD §2: the field must never be forwarded.) */
export function stripAskUserField(args: Record<string, unknown>): Record<string, unknown> {
  if (!(ASK_USER_FIELD in args)) return args;
  const next: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (k !== ASK_USER_FIELD) next[k] = v;
  }
  return next;
}

/** First sentence of a tool description (card subtitle). */
export function firstSentenceOf(text: string, cap = 160): string {
  const s = (text || "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  const m = /^[^.!?]*[.!?]/.exec(s);
  if (m && m[0].length <= cap) return m[0];
  return s.length <= cap ? s : `${s.slice(0, cap - 1)}…`;
}

// ---------------------------------------------------------------------------
// Model-visible schema injection
// ---------------------------------------------------------------------------

/** The ask_user property advertised on EVERY tool's parameters (PRD §2:
 *  universal — existing AND future tools get it automatically). */
const ASK_USER_PROPERTY: Record<string, unknown> = {
  type: "boolean",
  description:
    "Set true to pause and show the user an interactive review of these arguments BEFORE the tool runs — " +
    "the user can edit any value, add or remove optional arguments, then Execute or Cancel. " +
    "Use it whenever the user asked to review, confirm, customise or approve tool calls first " +
    '(e.g. "ask me before running this", "let me edit the query first", "do this with ask user true"). ' +
    "Omit it (or false) to run without interruption.",
};

/**
 * Add the universal `ask_user` property to a tool's JSON schema WITHOUT
 * mutating the registry's shared object (shallow-clones the schema and its
 * properties map). `ask_user` is never required. Used by the wire-tool
 * builders so every tool definition the model sees carries the field.
 */
export function withAskUserField(
  parameters: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const base: Record<string, unknown> =
    parameters && typeof parameters === "object" && !Array.isArray(parameters)
      ? parameters
      : { type: "object" };
  const props =
    base.properties && typeof base.properties === "object" && !Array.isArray(base.properties)
      ? { ...(base.properties as Record<string, unknown>) }
      : {};
  if (ASK_USER_FIELD in props) return base; // already injected (or the tool owns the name)
  props[ASK_USER_FIELD] = ASK_USER_PROPERTY;
  const required = Array.isArray(base.required) ? (base.required as unknown[]).filter((r) => r !== ASK_USER_FIELD) : undefined;
  return {
    ...base,
    properties: props,
    ...(required ? { required } : {}),
  };
}

// ---------------------------------------------------------------------------
// Ask-before-execute MODE (user-controlled, survives refreshes)
// ---------------------------------------------------------------------------

/** Why the mode is on — only "user" sources can enable it (no-bypass rule). */
export type AskModeSource = "slash_command" | "user_request" | "nl_request";

interface AskModeState {
  active: boolean;
  source: AskModeSource | null;
  activatedAt: number | null;
  enable: (source: AskModeSource) => void;
  disable: () => void;
  toggle: (source: AskModeSource) => boolean;
}

const ASK_MODE_STORAGE_KEY = "onyx:ask-before-exec:mode";

function readPersistedMode(): { active: boolean; source: AskModeSource | null; activatedAt: number | null } {
  if (typeof window === "undefined") return { active: false, source: null, activatedAt: null };
  try {
    const raw = window.localStorage.getItem(ASK_MODE_STORAGE_KEY);
    if (!raw) return { active: false, source: null, activatedAt: null };
    const parsed = JSON.parse(raw) as { active?: unknown; source?: unknown; activatedAt?: unknown };
    return {
      active: parsed.active === true,
      source:
        parsed.source === "slash_command" || parsed.source === "user_request" || parsed.source === "nl_request"
          ? parsed.source
          : null,
      activatedAt: typeof parsed.activatedAt === "number" ? parsed.activatedAt : null,
    };
  } catch {
    return { active: false, source: null, activatedAt: null };
  }
}

function persistMode(active: boolean, source: AskModeSource | null, activatedAt: number | null): void {
  if (typeof window === "undefined") return;
  try {
    if (active) {
      window.localStorage.setItem(ASK_MODE_STORAGE_KEY, JSON.stringify({ active, source, activatedAt }));
    } else {
      window.localStorage.removeItem(ASK_MODE_STORAGE_KEY);
    }
  } catch {
    /* storage unavailable (private mode) — the in-memory mode still works */
  }
}

/** The user's ask-before-execute mode. Persisted so a chat refresh keeps the
 * mode on; only the user flips it (enable paths are user actions). */
export const useAskBeforeExecMode = create<AskModeState>()((set, get) => {
  const initial = readPersistedMode();
  return {
    active: initial.active,
    source: initial.source,
    activatedAt: initial.activatedAt,
    enable: (source) => {
      persistMode(true, source, Date.now());
      set({ active: true, source, activatedAt: Date.now() });
    },
    disable: () => {
      persistMode(false, null, null);
      set({ active: false, source: null, activatedAt: null });
    },
    toggle: (source) => {
      const next = !get().active;
      if (next) get().enable(source);
      else get().disable();
      return next;
    },
  };
});

/** Test-only reset. */
export function resetAskModeForTests(): void {
  persistMode(false, null, null);
  useAskBeforeExecMode.setState({ active: false, source: null, activatedAt: null });
}

// ---------------------------------------------------------------------------
// Pending tool confirms — the live link between gates and the editor cards
// ---------------------------------------------------------------------------

/** What a waiting confirm card needs (carried by the WSEvent too). */
export interface PendingToolConfirm {
  confirm_id: string;
  /** The tool_call card this confirm belongs to (correlation). */
  tool_call_id: string | null;
  tool_name: string;
  /** First sentence of the tool's description — the card's subtitle. */
  description: string;
  /** The AI's original generated arguments (Reset restores these). */
  original_args: Record<string, unknown>;
  /** The tool's JSON schema — the editor derives inputs from it. */
  args_schema: Record<string, unknown> | null;
  conversation_id: string;
  source: "chat" | "subagent" | "bridge";
  /** "ai_flag" = the model set ask_user:true; "user_mode" = the user's
   *  ask-before-execute mode forced the review (no-bypass rule). */
  reason: "ai_flag" | "user_mode";
  opened_at: number;
}

interface PendingToolConfirmsState {
  byId: Record<string, PendingToolConfirm>;
  upsert: (payload: PendingToolConfirm) => void;
  remove: (confirmId: string) => void;
  clear: () => void;
}

/** Live pending confirms — populated by the gate AND (idempotently) by the
 *  event-processor's tool_confirm_request case. Not persisted: a reload
 *  kills the waiting gate (the turn dies with it) — same honesty as the
 *  approval gate. */
export const usePendingToolConfirms = create<PendingToolConfirmsState>()((set) => ({
  byId: {},
  upsert: (payload) =>
    set((s) => ({ byId: { ...s.byId, [payload.confirm_id]: payload } })),
  remove: (confirmId) =>
    set((s) => {
      const next = { ...s.byId };
      delete next[confirmId];
      return { byId: next };
    }),
  clear: () => set({ byId: {} }),
}));

/** The pending confirm for one tool call, if any (card lookup). */
export function selectConfirmForToolCall(
  state: PendingToolConfirmsState,
  toolCallId: string | null | undefined,
): PendingToolConfirm | null {
  if (!toolCallId) return null;
  for (const p of Object.values(state.byId)) {
    if (p.tool_call_id === toolCallId) return p;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Response dispatch (the ONLY sanctioned way a card answers a gate)
// ---------------------------------------------------------------------------

/** Dispatch the user's decision to a waiting gate. Idempotent by design:
 * a second event for an already-settled confirm finds no listener. */
export function respondToToolConfirm(
  confirmId: string,
  response: ToolConfirmResponse,
): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(TOOL_CONFIRM_RESPONSE_EVENT, {
      detail: {
        confirm_id: confirmId,
        decision: response.kind === "execute" ? "execute" : "cancel",
        ...(response.kind === "execute" ? { args: response.args } : {}),
      },
    }),
  );
}

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

export interface AskUserGateInput {
  toolName: string;
  args: Record<string, unknown>;
  toolCallId?: string | null;
  conversationId: string | null;
  /** The tool's JSON schema (from the registry definition). */
  schema?: Record<string, unknown> | null;
  /** The tool's description (card subtitle). */
  description?: string;
  emit: (event: WSEvent) => void;
  signal?: AbortSignal;
  source?: "chat" | "subagent" | "bridge";
  /** Bounded wait (subagent/bridge lanes): resolve as cancelled when nobody
   *  answers. Undefined (main chat lane) waits — a human is watching. */
  timeoutMs?: number;
  /** Skip the gate entirely (internal replay paths never re-ask). */
  skip?: boolean;
}

export type AskUserGateOutcome =
  | { verdict: "allowed"; args: Record<string, unknown>; confirmId?: string }
  | { verdict: "cancelled"; reason: string }
  | { verdict: "invalid"; reason: string };

/** True when this call must be reviewed: the model asked (ask_user:true) OR
 *  the user's ask-before-execute mode is active (no-bypass rule). */
export function shouldAskUser(
  args: Record<string, unknown>,
  modeActive: boolean,
): { ask: boolean; reason: "ai_flag" | "user_mode" | null } {
  const flag = extractAskUserFlag(args);
  if (modeActive) return { ask: true, reason: "user_mode" };
  if (flag) return { ask: true, reason: "ai_flag" };
  return { ask: false, reason: null };
}

/**
 * Gate ONE tool call. Call BEFORE the permission gate and the handler. On
 * `allowed`, execute with `outcome.args` (the APPROVED, ask_user-stripped
 * arguments). On `cancelled`/`invalid`, feed `reason` through the normal
 * tool-result protocol and NEVER execute the handler.
 */
export async function maybeAskUserGate(input: AskUserGateInput): Promise<AskUserGateOutcome> {
  // The handler NEVER sees the field — strip even on the pass-through path.
  const cleanArgs = stripAskUserField(input.args);

  if (input.skip) return { verdict: "allowed", args: cleanArgs };

  const modeActive = useAskBeforeExecMode.getState().active;
  const { ask, reason } = shouldAskUser(input.args, modeActive);
  if (!ask) return { verdict: "allowed", args: cleanArgs };

  // No window (SSR / non-browser execution) → no honest way to ask. Execute
  // normally (same fail-open posture as the permission resolution in
  // approval-gate; a hard block would brick every headless run).
  if (typeof window === "undefined") {
    logWarn("agent", `ask_user gate: no window available for ${input.toolName} — executing without review`, {
      context: { tool: input.toolName },
    });
    return { verdict: "allowed", args: cleanArgs };
  }

  const confirmId = `tconf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const payload: PendingToolConfirm = {
    confirm_id: confirmId,
    tool_call_id: input.toolCallId ?? null,
    tool_name: input.toolName,
    description: firstSentenceOf(input.description ?? ""),
    original_args: cleanArgs,
    args_schema: input.schema ?? null,
    conversation_id: input.conversationId ?? "",
    source: input.source ?? "chat",
    reason: reason ?? "ai_flag",
    opened_at: Date.now(),
  };

  // Publish: live store (cards) + WSEvent (protocol/replay) + card status +
  // orb override. Idempotent with the event-processor's case (same key).
  usePendingToolConfirms.getState().upsert(payload);
  try {
    input.emit({
      type: "tool_confirm_request",
      data: {
        confirm_id: payload.confirm_id,
        tool_call_id: payload.tool_call_id,
        tool_name: payload.tool_name,
        description: payload.description,
        original_args: payload.original_args,
        args_schema: payload.args_schema,
        reason: payload.reason,
        source: payload.source,
      },
      timestamp: new Date().toISOString(),
    });
    if (input.toolCallId) {
      // Flip the tool card to the awaiting-review state (the processor's
      // tool_call update path threads `status` through — additive).
      input.emit({
        type: "tool_call",
        data: {
          tool_name: input.toolName,
          args: input.args,
          tool_call_id: input.toolCallId,
          status: "awaiting_approval",
        },
        timestamp: new Date().toISOString(),
      });
    }
  } catch {
    // The wait below still works — the card store already has the entry.
  }
  setOrbOverrideState("awaiting_approval");

  try {
    // WAIT: CustomEvent decision vs abort signal vs (optionally) timeout.
    const decision = await waitForToolConfirm(confirmId, input.signal, input.timeoutMs);

    if (decision === null || decision.kind === "cancel") {
      const why =
        decision === null
          ? input.timeoutMs !== undefined
            ? "The review request timed out with no answer (background lane)."
            : "The turn was stopped before you reviewed the arguments."
          : "You cancelled the review.";
      return {
        verdict: "cancelled",
        reason:
          `User review of ${input.toolName} ended without approval — the tool was NOT executed. ` +
          `${why} Re-issue the tool call (with ask_user:true) if you still want it run, ` +
          "and adjust the arguments per the user's feedback first.",
      };
    }

    // Execute with the APPROVED args (already ask_user-free from the card —
    // but strip again defensively: the card must never smuggle it through).
    const approvedArgs = stripAskUserField(decision.args ?? {});
    // Re-validate (PRD §6 step 8): the edited args must satisfy the tool's
    // own schema before anything executes.
    if (input.schema) {
      const check = validateToolArgs(approvedArgs, input.schema);
      if (check && !check.valid) {
        return {
          verdict: "invalid",
          reason:
            `The user-approved arguments failed validation and the tool was NOT executed: ` +
            `${check.issue?.message ?? "schema violation"}. Re-issue the tool call with corrected arguments ` +
            "(the user saw the same error on the review card).",
        };
      }
    }
    return { verdict: "allowed", args: approvedArgs, confirmId };
  } finally {
    setOrbOverrideState(null);
    usePendingToolConfirms.getState().remove(confirmId);
  }
}

/** The wait — one listener per confirm, settles exactly once. */
function waitForToolConfirm(
  confirmId: string,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<ToolConfirmResponse | null> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abortListener: (() => void) | null = null;
    const cleanup = () => {
      window.removeEventListener(TOOL_CONFIRM_RESPONSE_EVENT, handler);
      if (timer !== undefined) clearTimeout(timer);
      if (abortListener) signal?.removeEventListener("abort", abortListener);
    };
    const finish = (value: ToolConfirmResponse | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const handler = (event: Event) => {
      const ce = event as CustomEvent<{
        confirm_id?: string;
        decision?: string;
        args?: Record<string, unknown>;
      }>;
      if (ce.detail?.confirm_id !== confirmId) return; // another gate's decision
      const d = ce.detail.decision;
      if (d === "execute") {
        finish({ kind: "execute", args: ce.detail.args ?? {} });
      } else if (d === "cancel") {
        finish({ kind: "cancel" });
      }
    };
    window.addEventListener(TOOL_CONFIRM_RESPONSE_EVENT, handler);

    if (signal) {
      abortListener = () => finish(null);
      signal.addEventListener("abort", abortListener);
    }
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => finish(null), timeoutMs);
    }
  });
}
