"use client";

/**
 * Browser-tool bridge (v3 FULL TOOLSET) — the browser-side half.
 *
 * The background runner (inside the E2B sandbox) exposes the FULL tool
 * surface to the LLM: tools with native sandbox implementations run there;
 * everything else (browser-registry tools backed by Dexie/OPFS stores —
 * chats, memories, skills, MCP configs, custom tools, subagents, ask_user)
 * is BRIDGED: the runner drops a request file + emits a `browser_tool_call`
 * event; this executor (wired into consumeRun in background-turn.ts) runs
 * the REAL registry handler — the same code the in-browser runtime runs —
 * and writes the result back into the sandbox through /api/sandbox
 * write_file, where the runner's poll picks it up.
 *
 * If the browser is closed, the runner's side times out with a graceful,
 * actionable error and the turn continues — background autonomy is intact.
 *
 * HITL APPROVAL GATE (Task 2-d / PRD §8.2 + §13): every bridged call runs
 * through the SAME permission gate the in-browser runtime uses
 * (maybeGateToolCall) BEFORE its handler — bridged tools execute in this
 * browser, so the full interactive approval (card + queue + params-hash
 * verification) applies. The wait is capped just inside the runner's bridge
 * deadline (runBridgeApprovalGate) so a late decision cancels the request
 * instead of executing an operation the model believes timed out.
 */

import { getTool, listTools, type ToolContext } from "@/lib/tools/registry";
import { filterToolsForRequest } from "@/lib/tools/request-scoping";
import "@/lib/tools"; // Side-effect: registers all built-in tools with the registry.
import { waitForAskUser } from "@/lib/agent/ask-user-wait";
import { maybeAskUserGate } from "@/lib/agent/ask-before-exec";
import {
  maybeGateToolCall,
  recordApprovalOutcome,
  respondToApproval,
  selectPendingForToolCall,
  usePendingApprovals,
  type GateOutcome,
} from "@/lib/agent/approval-gate";
import { settingsService } from "@/lib/services";
import type { WSEvent } from "@/types";

const BRIDGE_DONE_KEY = "onyx-bridge-done";

// ---------------------------------------------------------------------------
// HITL APPROVAL GATE (Task 2-d / PRD §8.2 + §13) — bridge half
// ---------------------------------------------------------------------------

/** Mirror of the sandbox runner's bridge budget (bg-agent-script.ts) — kept
 * here so the gate's wait can settle BEFORE the runner stops polling for the
 * result. If the user's decision landed after the runner's deadline, the
 * model would believe the call timed out while the APPROVED action still
 * executed — the horizon cancels the request honestly instead. */
const BRIDGE_TIMEOUT_MS: Record<string, number> = { ask_user: 900_000 };
const BRIDGE_DEFAULT_TIMEOUT_MS = 240_000;
/** Safety margin between the gate's horizon and the runner's deadline. */
const BRIDGE_GATE_SAFETY_MS = 60_000;

/** The approval id the gate opened for one tool call (resolves when the
 * gate publishes its pending payload; the upsert happens BEFORE the wait). */
function approvalIdForToolCall(toolCallId: string): Promise<string | null> {
  const existing = selectPendingForToolCall(usePendingApprovals.getState(), toolCallId);
  if (existing) return Promise.resolve(existing.approval_id);
  return new Promise((resolve) => {
    const unsub = usePendingApprovals.subscribe((s) => {
      const p = selectPendingForToolCall(s, toolCallId);
      if (p) {
        unsub();
        resolve(p.approval_id);
      }
    });
  });
}

/**
 * Gate one bridged tool call. Bridged tools execute in THIS browser, so the
 * FULL interactive gate applies (approval card + queue + params-hash-bound
 * decision) even though the LLM loop runs inside the sandbox. The wait is
 * capped at the bridge budget (see BRIDGE_TIMEOUT_MS): a decision that
 * hasn't arrived in time cancels the request so the sandbox receives an
 * honest result inside its own deadline — never an approved-but-unreported
 * late execution.
 */
async function runBridgeApprovalGate(
  call: Pick<BrowserToolCall, "name" | "args" | "callId" | "conversationId" | "emit" | "signal">,
): Promise<GateOutcome> {
  const gate = maybeGateToolCall({
    toolName: call.name,
    args: call.args ?? {},
    toolCallId: call.callId,
    conversationId: call.conversationId,
    emit: call.emit,
    signal: call.signal,
    // `source` is the approval card's origin label ("chat" | "subagent") —
    // a bridged call belongs to the MAIN chat's conversation (its background
    // turn executes in the user's browser), so it renders as a chat approval.
    source: "chat",
  });
  const timeoutMs = BRIDGE_TIMEOUT_MS[call.name] ?? BRIDGE_DEFAULT_TIMEOUT_MS;
  const horizonMs = Math.max(30_000, timeoutMs - BRIDGE_GATE_SAFETY_MS);
  let horizonTimer: ReturnType<typeof setTimeout> | null = null;
  const horizon = new Promise<"horizon">((resolve) => {
    horizonTimer = setTimeout(() => resolve("horizon"), horizonMs);
  });
  try {
    const raced = await Promise.race([gate, horizon]);
    if (raced === "horizon") {
      // The sandbox is about to give up on this call — wake the gate with a
      // cancel so it never executes a decision that arrives too late. (If
      // the gate never opened a request — permission failure path — there is
      // no id to wake and the gate promise settles on its own.)
      const approvalId = await Promise.race([
        approvalIdForToolCall(call.callId),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000)),
      ]);
      if (approvalId) respondToApproval(approvalId, "cancelled");
      return await gate;
    }
    return raced;
  } finally {
    if (horizonTimer !== null) clearTimeout(horizonTimer);
  }
}

/** Interactive review horizon for confirm-only round-trips (PRD-A) —
 *  stays inside the runner's CONFIRM_TIMEOUT_SECONDS (900s) so a late
 *  decision never executes unreported (same posture as ask_user's budget). */
const BRIDGE_CONFIRM_GATE_TIMEOUT_MS = 870_000;

export interface BrowserToolCall {
  /** Decrypted E2B key (used for the write-back call). */
  e2bApiKey: string;
  /** The run's sandbox — the write-back MUST land there. */
  sandboxId: string;
  execId?: string;
  runId?: string;
  conversationId: string;
  userId: string;
  /** Provider API key (some tools read ctx.aiApiKey). */
  aiApiKey?: string | null;
  /** Tool call id from the model. NOTE: some gateways (kilo-auto and
   *  friends) reuse ids like "call_0_0" across rounds — the id is NOT
   *  unique per call, which is why the dedup key uses eventSeq/bridgeToken. */
  callId: string;
  /** Runner-issued unique bridge token (scoped by exec/run + seq + callId). */
  bridgeToken?: string;
  name: string;
  args: Record<string, unknown>;
  /** CONFIRM-ONLY (PRD-A): the runner gated a SANDBOX-NATIVE tool call
   *  (ask_user:true or the user's ask mode) and is waiting for the user's
   *  review BEFORE its handler runs in the sandbox. This tab renders the
   *  argument-editor card and writes the DECISION back — it NEVER executes
   *  the tool itself. */
  confirmOnly?: boolean;
  /** The native tool's schema (the card derives editable fields from it). */
  schema?: Record<string, unknown> | null;
  /** The native tool's description (card subtitle). */
  description?: string;
  /** The browser_tool_call EVENT's seq — unique + monotonic per run, used
   *  as the dedup key (the call id alone collides across rounds). */
  eventSeq?: number;
  /** The WSEvent pipeline (same emit the in-browser runtime uses). */
  emit: (e: WSEvent) => void;
  signal?: AbortSignal;
}

function bridgeDoneKey(call: {
  execId?: string;
  runId?: string;
  sandboxId: string;
  callId: string;
  name: string;
  eventSeq?: number;
  bridgeToken?: string;
}): string {
  // Prefer execId / runId scope + EVENT SEQ (unique per run — gateways reuse
  // tool-call ids like "call_0_0" across rounds). Fall back to bridgeToken
  // or id+name for seq-less events.
  const scope = call.execId || call.runId || call.sandboxId;
  if (typeof call.eventSeq === "number") return scope + ":s" + call.eventSeq;
  if (call.bridgeToken) return scope + ":t:" + call.bridgeToken;
  return scope + ":" + call.callId + ":" + call.name;
}

/** Done-entry: the timestamp plus (when it fit) the RESULT PAYLOAD — a
 *  replay of an already-executed call re-delivers the cached result file
 *  instead of re-executing browser side effects (Tool Result Delivery PRD
 *  §5.4: durable result retrieval by dedup key). */
interface BridgeDoneEntry {
  at: number;
  /** Cached JSON of the result payload, when ≤ MAX_CACHED_RESULT_BYTES. */
  r?: string;
}

const MAX_CACHED_RESULT_BYTES = 96 * 1024;

/** Reload-safe dedup: consumeRun replays events from seq 0 after a reload, so
 *  a bridge call that already executed (result already written back) must NOT
 *  run again — e.g. memory_save twice. Marks persist for 24h in localStorage.
 *  Values are new-format objects {at, r?} or legacy numbers. */
function readDoneMap(): Record<string, BridgeDoneEntry> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(BRIDGE_DONE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, number | BridgeDoneEntry>;
    const out: Record<string, BridgeDoneEntry> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "number") out[k] = { at: v };
      else if (v && typeof v === "object" && typeof v.at === "number") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function isBridgeDone(key: string): boolean {
  return Boolean(readDoneMap()[key]);
}

function getCachedBridgeResult(key: string): string | null {
  const entry = readDoneMap()[key];
  return typeof entry?.r === "string" ? entry.r : null;
}

function markBridgeDone(key: string, resultPayload?: unknown): void {
  if (typeof window === "undefined") return;
  try {
    const map = readDoneMap();
    let r: string | undefined;
    if (resultPayload !== undefined) {
      try {
        const serialized = JSON.stringify(resultPayload);
        if (serialized.length <= MAX_CACHED_RESULT_BYTES) r = serialized;
      } catch {
        // unserializable payload — cache only the "done" marker
      }
    }
    map[key] = { at: Date.now(), ...(r ? { r } : {}) };
    // Prune entries older than 24h so the map never grows unbounded.
    const cutoff = Date.now() - 24 * 3600_000;
    for (const k of Object.keys(map)) {
      const entry = map[k];
      if (!entry || entry.at < cutoff) delete map[k];
    }
    window.localStorage.setItem(BRIDGE_DONE_KEY, JSON.stringify(map));
  } catch {
    // quota errors — dedup stays best-effort
  }
}

/** Derive the SAME bridge file token the sandbox runner uses — the ack
 * file the runner polls for MUST land at the exact path it expects. */
function bridgeToken(call: { callId: string; name: string; bridgeToken?: string }): string {
  if (call.bridgeToken && typeof call.bridgeToken === "string") {
    return call.bridgeToken.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 120) || "call";
  }
  // NOTE: mirrors legacy runners — `callId || name` fallback, then the
  // charset scrub + 80-char cap.
  return (
    String(call.callId || call.name).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "call"
  );
}

/** Write a file into the run's sandbox through /api/sandbox write_file
 * (with bounded transient retries so cold/5xx hiccups don't drop ack/results). */
async function writeSandboxFile(
  e2bApiKey: string,
  sandboxId: string,
  conversationId: string,
  sandboxPath: string,
  content: string,
): Promise<void> {
  let lastErr: Error | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch("/api/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          apiKey: e2bApiKey,
          conversationId,
          sandboxId,
          action: "write_file",
          args: { path: sandboxPath, content },
        }),
      });
      if (res.ok) return;
      const text = await res.text().catch(() => "");
      const err = new Error("Bridge write-back failed (HTTP " + res.status + "): " + text.slice(0, 200));
      if (res.status !== 408 && res.status !== 429 && res.status < 500) {
        throw err;
      }
      lastErr = err;
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
    }
    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
    }
  }
  throw lastErr ?? new Error("Bridge write-back failed");
}

/** Write the bridge result file into the run's sandbox (same path the
 *  runner polls). Passes sandboxId so cold serverless instances reconnect
 *  to the RIGHT sandbox, and conversationId so warm instances hit the
 *  cached one. */
async function writeBridgeResult(
  e2bApiKey: string,
  sandboxId: string,
  conversationId: string,
  call: { callId: string; name: string; bridgeToken?: string },
  payload: { ok: true; result: unknown } | { ok: false; error: string },
): Promise<void> {
  await writeSandboxFile(
    e2bApiKey,
    sandboxId,
    conversationId,
    ".onyx/bridge/" + bridgeToken(call) + ".res.json",
    JSON.stringify(payload),
  );
}

/** Collect the browser-registry tools the background runner should expose as
 *  BRIDGED tools (everything without a native sandbox implementation).
 *  Called at launch (startBackgroundTurn) after hot-loading custom + MCP
 *  tools, mirroring the in-browser runtime's per-turn loading sequence.
 *  INTENT SCOPING (tool-reliability Part B): the optional scope applies the
 *  same intent-based policy the fg runtime uses (user message + history
 *  latch + model context window) to the bridged snapshot. `nativeNames`
 *  (BG_NATIVE_TOOL_NAMES) already excludes the sandbox-native surface. */
export function collectBridgeableTools(
  nativeNames: ReadonlySet<string>,
  scope?: import("@/lib/tools/request-scoping").RequestToolScope,
): Array<{ name: string; description: string; parameters: Record<string, unknown> }> {
  const tools = filterToolsForRequest(
    listTools().filter((t) => !nativeNames.has(t.name)),
    scope,
  );
  return tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
}

/** Per-tool browser-side handler timeout (Tool Result Delivery PRD §5.5):
 *  mirrors the sandbox runner's BRIDGE_TIMEOUTS minus a margin, so the TAB
 *  always writes an honest timeout result BEFORE the runner's own deadline
 *  expires — the run continues with a real failure result instead of
 *  hanging on a zombie handler. */
const BRIDGE_HANDLER_TIMEOUT_MS: Record<string, number> = {
  // ask_user waits for a HUMAN — the runner polls up to 900s.
  ask_user: 870_000,
  // Browser automation: the runner's default bridge deadline is 240s.
  use_browser: 210_000,
  browser: 210_000,
};
const DEFAULT_BRIDGE_HANDLER_TIMEOUT_MS = 210_000;

function bridgeHandlerTimeoutMs(toolName: string): number {
  return BRIDGE_HANDLER_TIMEOUT_MS[toolName] ?? DEFAULT_BRIDGE_HANDLER_TIMEOUT_MS;
}

function withHandlerTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): { promise: Promise<T>; late: (onLate: (r: T) => void) => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const guarded = new Promise<T>((resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(label + " exceeded its " + Math.round(ms / 1000) + "s browser execution budget")),
      ms,
    );
    promise.then(
      (r) => {
        if (timer) clearTimeout(timer);
        resolve(r);
      },
      (e) => {
        if (timer) clearTimeout(timer);
        reject(e);
      },
    );
  });
  return {
    promise: guarded,
    late: (onLate) => {
      // The ORIGINAL promise may still complete after the timeout — its
      // late result is delivered to the result file (the runner's
      // late-bridge-reap can still consume it on a later round).
      promise.then(onLate, () => undefined);
    },
  };
}

/** Execute one browser_tool_call event. Fire-and-forget (never blocks the
 * event replay loop — the sandbox runner serializes ordering itself).
 */
export async function handleBrowserToolCall(call: BrowserToolCall): Promise<void> {
  const dedupKey = bridgeDoneKey(call);

  // DEDUP BEFORE ACK (Tool Result Delivery PRD §5.2): a replayed call must
  // ANSWER, not silently return after the ack — the old order (ack first,
  // dedup second) is exactly the "acked but never returned a result"
  // failure: the ack landed, the call returned, no .res.json was ever
  // written, and the runner burned its whole 240s deadline.
  if (isBridgeDone(dedupKey)) {
    const cached = getCachedBridgeResult(dedupKey);
    if (cached) {
      // Re-deliver the REAL result from the previous execution (no side
      // effects, no duplicate browser work).
      await writeSandboxFile(
        call.e2bApiKey,
        call.sandboxId,
        call.conversationId,
        ".onyx/bridge/" + bridgeToken(call) + ".ack.json",
        JSON.stringify({ ok: true, ack: true, replay: true, at: Date.now() }),
      ).catch(() => {});
      await writeBridgeResult(
        call.e2bApiKey,
        call.sandboxId,
        call.conversationId,
        call,
        JSON.parse(cached) as { ok: true; result: unknown } | { ok: false; error: string },
      ).catch(() => {});
      return;
    }
    // Executed in a previous tab session but the result was too large to
    // cache — the honest answer is "already executed, result unavailable",
    // never a silent no-op and never a re-execution of side effects.
    await writeSandboxFile(
      call.e2bApiKey,
      call.sandboxId,
      call.conversationId,
      ".onyx/bridge/" + bridgeToken(call) + ".ack.json",
      JSON.stringify({ ok: true, ack: true, replay: true, at: Date.now() }),
    ).catch(() => {});
    await writeBridgeResult(call.e2bApiKey, call.sandboxId, call.conversationId, call, {
      ok: false,
      error:
        "This bridge call was already executed in a previous tab session, but its " +
        "result was too large to cache and cannot be re-delivered. Do not retry " +
        "blindly — the operation's side effects already happened once.",
    }).catch(() => {});
    return;
  }

  // ACK (the runner's liveness signal — now written only for calls this tab
  // will actually execute). Best-effort: an ack write failure never kills
  // the call (the runner would time out exactly as before).
  await writeSandboxFile(
    call.e2bApiKey,
    call.sandboxId,
    call.conversationId,
    ".onyx/bridge/" + bridgeToken(call) + ".ack.json",
    JSON.stringify({ ok: true, ack: true, at: Date.now() }),
  ).catch(() => {});

  const writeBack = (payload: { ok: true; result: unknown } | { ok: false; error: string }) =>
    writeBridgeResult(call.e2bApiKey, call.sandboxId, call.conversationId, call, payload);

  // ── CONFIRM-ONLY ROUND-TRIP (PRD-A; user report 2026-12-23) ───────────
  // The runner gated a SANDBOX-NATIVE tool call (the model set ask_user:true
  // or the user's ask-before-execute mode is on) and is waiting for the
  // user's decision BEFORE its handler runs inside the sandbox. Render the
  // SAME interactive argument-editor card the in-browser runtime uses
  // (maybeAskUserGate: store + WSEvent + orb override + CustomEvent wait)
  // and write the DECISION back — the approved (possibly user-edited) args
  // or the cancellation. This tab NEVER executes the tool: the runner
  // dispatches its own handler with the approved arguments. No registry
  // entry is needed — the runner supplies the schema + description.
  if (call.confirmOnly) {
    const askGate = await maybeAskUserGate({
      toolName: call.name,
      args: call.args ?? {},
      toolCallId: call.callId,
      conversationId: call.conversationId,
      emit: call.emit,
      signal: call.signal,
      schema: call.schema ?? undefined,
      description: call.description ?? "",
      source: "bridge",
      timeoutMs: BRIDGE_CONFIRM_GATE_TIMEOUT_MS,
    });
    if (askGate.verdict !== "allowed") {
      const payload = { ok: false as const, error: askGate.reason };
      try {
        await writeBack(payload);
        markBridgeDone(dedupKey, payload);
      } catch {
        // write-back failed — do NOT mark done (a replay may re-deliver)
      }
      return;
    }
    const payload = {
      ok: true as const,
      result: { decision: "execute" as const, args: askGate.args },
    };
    try {
      await writeBack(payload);
      markBridgeDone(dedupKey, payload);
    } catch {
      markBridgeDone(dedupKey);
    }
    return;
  }

  const tool = getTool(call.name);
  if (!tool) {
    // Unknown on this client (e.g. registered by a different browser
    // session) — answer honestly so the model can adapt.
    const payload = {
      ok: false as const,
      error: "Tool '" + call.name + "' is not registered in this browser session.",
    };
    try {
      await writeBack(payload);
      markBridgeDone(dedupKey, payload);
    } catch {
      // write-back failed — do NOT mark done (a replay may re-deliver)
    }
    return;
  }

  // UNIVERSAL ASK-BEFORE-EXECUTE GATE (PRD "Universal Ask User Field for All
  // Tools") — bridged calls get the SAME argument-review card: ask_user:true
  // OR the user's ask-before-execute mode suspends the call in THIS browser
  // (the LLM loop waits inside the sandbox), the user edits/approves, and
  // the APPROVED arguments execute. Bounded by the bridge budget so the
  // sandbox's runner never waits past its own deadline.
  const askTimeoutMs = BRIDGE_TIMEOUT_MS[call.name] ?? BRIDGE_DEFAULT_TIMEOUT_MS;
  const askHorizonMs = Math.max(30_000, askTimeoutMs - BRIDGE_GATE_SAFETY_MS);
  const askGate = await maybeAskUserGate({
    toolName: call.name,
    args: call.args ?? {},
    toolCallId: call.callId,
    conversationId: call.conversationId,
    emit: call.emit,
    signal: call.signal,
    schema: tool.parameters as Record<string, unknown> | undefined,
    description: tool.description,
    source: "bridge",
    timeoutMs: askHorizonMs,
  });
  if (askGate.verdict !== "allowed") {
    const payload = { ok: false as const, error: askGate.reason };
    try {
      await writeBack(payload);
      markBridgeDone(dedupKey, payload);
    } catch {
      // write-back failed — do NOT mark done (a replay may re-deliver)
    }
    return;
  }
  // The APPROVED (possibly user-edited, always ask_user-stripped) arguments.
  const approvedBridgeArgs = askGate.args;

  // HITL APPROVAL GATE (Task 2-d / PRD §8.2 + §13): bridged tools execute in
  // THIS browser, so the FULL interactive gate applies — the card + queue
  // surface the request, the decision is params-hash-verified, and the wait
  // is capped at the bridge budget (see runBridgeApprovalGate). A blocked
  // verdict never runs the handler: the honest gate message rides the
  // normal write-back protocol.
  const gate = await runBridgeApprovalGate({ ...call, args: approvedBridgeArgs });
  if (gate.verdict !== "allowed") {
    const message = gate.verdict === "denied" ? gate.reason : gate.result;
    const payload = { ok: false as const, error: message };
    try {
      await writeBack(payload);
      markBridgeDone(dedupKey, payload);
    } catch {
      // write-back failed — do NOT mark done (a replay may re-deliver)
    }
    return;
  }
  const gateApprovalId = gate.approvalId;

  try {
    // ToolContext mirrors what the in-browser runtime builds (runtime.ts
    // toolCtx) so bridged tools behave EXACTLY like foreground tools —
    // including ask_user's live UI (waitForAskUser) and event emission.
    let envVars: Record<string, string> = {};
    try {
      envVars = (await settingsService.getDecryptedEnvVars(call.userId)) ?? {};
    } catch {
      envVars = {};
    }
    const ctx: ToolContext = {
      userId: call.userId,
      conversationId: call.conversationId,
      emit: call.emit,
      signal: call.signal,
      waitForAskUser: (questions) => waitForAskUser(questions, call.emit, call.signal),
      e2bApiKey: call.e2bApiKey,
      sandboxApiKey: call.e2bApiKey,
      sandboxMode: "shared",
      aiApiKey: call.aiApiKey ?? undefined,
      envVars,
    };
    // HANDLER TIMEOUT (PRD §5.5): a hung browser tool writes an honest
    // timeout result inside the tab's budget; the run continues. The
    // zombie's LATE completion still writes the real result file, which
    // the runner's late-bridge-reap can consume on a later round.
    const timeoutMs = bridgeHandlerTimeoutMs(call.name);
    const guarded = withHandlerTimeout(
      tool.handler(approvedBridgeArgs, ctx),
      timeoutMs,
      "Browser tool '" + call.name + "'",
    );
    let result: unknown;
    try {
      result = await guarded.promise;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const payload = { ok: false as const, error: message };
      let delivered = false;
      try {
        await writeBack(payload);
        delivered = true;
      } catch {
        // write-back failed — do NOT mark done (a replay may re-deliver)
      }
      if (delivered) {
        // Cache the failure so replays re-deliver it instead of
        // re-executing side effects.
        markBridgeDone(dedupKey, payload);
      }
      if (gateApprovalId) {
        void recordApprovalOutcome(gateApprovalId, message, true);
      }
      if (/exceeded its .* browser execution budget/.test(message)) {
        // The handler may STILL be running — deliver its late result when
        // it eventually settles (overwrites the timeout file; the runner's
        // late-reap picks it up).
        guarded.late((lateResult) => {
          void writeBack({ ok: true, result: lateResult ?? null }).then(
            () => markBridgeDone(dedupKey, { ok: true, result: lateResult ?? null }),
            () => undefined,
          );
        });
      }
      return;
    }
    const payload = { ok: true as const, result: result ?? null };
    try {
      await writeBack(payload);
      markBridgeDone(dedupKey, payload);
    } catch {
      // Write-back failed: mark done WITHOUT blocking (the side effect
      // already happened — a replay must not re-execute it) but record no
      // cached result so replays answer with the honest "already executed,
      // result unavailable" error instead of a silent no-op.
      markBridgeDone(dedupKey);
    }
    // APPROVAL OUTCOME (PRD §13.6): when this call passed the gate via an
    // APPROVAL, record the honest result on the approval row (best-effort).
    if (gateApprovalId) {
      void recordApprovalOutcome(gateApprovalId, result ?? null);
    }
  } catch (err) {
    // Env-vars/settings resolution failure before the handler ran.
    const message = err instanceof Error ? err.message : String(err);
    const payload = { ok: false as const, error: message };
    try {
      await writeBack(payload);
      markBridgeDone(dedupKey, payload);
    } catch {
      // write-back failed — do NOT mark done (a replay may re-deliver)
    }
    if (gateApprovalId) {
      void recordApprovalOutcome(gateApprovalId, message, true);
    }
  }
}
