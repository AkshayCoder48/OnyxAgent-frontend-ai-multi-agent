#!/usr/bin/env python3
"""PATCH C — browser bridge result delivery (Tool Result Delivery PRD §5).

Fixes the "acked but never returned a result" class:
  1. DEDUP BEFORE ACK: a replayed call answers with its CACHED result (or
     an honest "already executed, result not cached" error) instead of
     silently returning after the ack.
  2. markBridgeDone only after a SUCCESSFUL write-back (a swallowed
     write-back failure used to permanently disable replay recovery).
  3. The done-map caches the result payload (capped) so replays re-deliver
     the REAL result instead of re-executing browser side effects.
  4. Handler timeout per tool (mirrors the runner's 240s/900s budgets minus
     a margin) — a hung browser tool writes an honest timeout result and
     the run continues; the zombie's late completion still writes the real
     result file for the runner's late-reap.
"""
import sys

P = "src/lib/agent/browser-tool-bridge.ts"
s = open(P).read()


def sub(old, new, label, count=1):
    global s
    if old not in s:
        print(f"MISS: {label}")
        sys.exit(1)
    s = s.replace(old, new, count)
    print(f"ok  {label}")


# ── 1. done-map caches results; isBridgeDone reads both shapes ───────────
sub(
    """/** Reload-safe dedup: consumeRun replays events from seq 0 after a reload, so
 *  a bridge call that already executed (result already written back) must NOT
 *  run again — e.g. memory_save twice. Marks persist for 24h in localStorage. */
function isBridgeDone(key: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    const raw = window.localStorage.getItem(BRIDGE_DONE_KEY);
    if (!raw) return false;
    const map = JSON.parse(raw) as Record<string, number>;
    return Boolean(map[key]);
  } catch {
    return false;
  }
}

function markBridgeDone(key: string): void {
  if (typeof window === "undefined") return;
  try {
    let map: Record<string, number> = {};
    try {
      const raw = window.localStorage.getItem(BRIDGE_DONE_KEY);
      if (raw) map = JSON.parse(raw) as Record<string, number>;
    } catch {
      map = {};
    }
    map[key] = Date.now();
    // Prune entries older than 24h so the map never grows unbounded.
    const cutoff = Date.now() - 24 * 3600_000;
    for (const k of Object.keys(map)) {
      if (typeof map[k] === "number" && map[k] < cutoff) delete map[k];
    }
    window.localStorage.setItem(BRIDGE_DONE_KEY, JSON.stringify(map));
  } catch {
    // quota errors — dedup stays best-effort
  }
}""",
    """/** Done-entry: the timestamp plus (when it fit) the RESULT PAYLOAD — a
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
      if (map[k].at < cutoff) delete map[k];
    }
    window.localStorage.setItem(BRIDGE_DONE_KEY, JSON.stringify(map));
  } catch {
    // quota errors — dedup stays best-effort
  }
}""",
    "done-map with cached results",
)

# ── 2. handler timeouts (mirror the runner's budgets, minus a margin) ─────
sub(
    """/**
 * Execute one browser_tool_call event. Fire-and-forget (never blocks the
 * event replay loop — the sandbox runner serializes ordering itself).
 */
export async function handleBrowserToolCall(call: BrowserToolCall): Promise<void> {
  // ACK FIRST (the 240s timeout fix): the moment this browser receives the
  // call it writes .ack.json — the runner's liveness signal. When no tab
  // is open, no ack ever lands and the runner fails fast (~25s) instead of
  // burning its full 240s timeout on every bridged tool call. Best-effort:
  // an ack write failure never kills the call (the runner would time out
  // exactly as before).
  await writeSandboxFile(
    call.e2bApiKey,
    call.sandboxId,
    call.conversationId,
    ".onyx/bridge/" + bridgeToken(call) + ".ack.json",
    JSON.stringify({ ok: true, ack: true, at: Date.now() }),
  ).catch(() => {});

  const dedupKey = bridgeDoneKey(call);
  if (isBridgeDone(dedupKey)) return; // replay after reload — already handled

  const writeBack = (payload: { ok: true; result: unknown } | { ok: false; error: string }) =>
    writeBridgeResult(call.e2bApiKey, call.sandboxId, call.conversationId, call, payload);

  const tool = getTool(call.name);
  if (!tool) {
    // Unknown on this client (e.g. registered by a different browser
    // session) — answer honestly so the model can adapt.
    await writeBack({
      ok: false,
      error: "Tool '" + call.name + "' is not registered in this browser session.",
    }).catch(() => {});
    markBridgeDone(dedupKey);
    return;
  }""",
    """/** Per-tool browser-side handler timeout (Tool Result Delivery PRD §5.5):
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
  }""",
    "dedup-before-ack + replay answers + unknown-tool honesty",
)

# ── 3. gate-deny path: mark only on successful write-back ─────────────────
sub(
    """  const gate = await runBridgeApprovalGate(call);
  if (gate.verdict !== "allowed") {
    const message = gate.verdict === "denied" ? gate.reason : gate.result;
    await writeBack({ ok: false, error: message }).catch(() => {});
    markBridgeDone(dedupKey);
    return;
  }""",
    """  const gate = await runBridgeApprovalGate(call);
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
  }""",
    "gate-deny: honest marking",
)

# ── 4. execution path: timeout + zombie late-delivery + success-gated marks ─
sub(
    """    const result = await tool.handler(call.args ?? {}, ctx);
    await writeBack({ ok: true, result: result ?? null });
    markBridgeDone(dedupKey);
    // APPROVAL OUTCOME (PRD §13.6): when this call passed the gate via an
    // APPROVAL, record the honest result on the approval row (best-effort).
    if (gateApprovalId) {
      void recordApprovalOutcome(gateApprovalId, result ?? null);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await writeBack({ ok: false, error: message }).catch(() => {});
    markBridgeDone(dedupKey);
    if (gateApprovalId) {
      void recordApprovalOutcome(gateApprovalId, message, true);
    }
  }
}""",
    """    // HANDLER TIMEOUT (PRD §5.5): a hung browser tool writes an honest
    // timeout result inside the tab's budget; the run continues. The
    // zombie's LATE completion still writes the real result file, which
    // the runner's late-bridge-reap can consume on a later round.
    const timeoutMs = bridgeHandlerTimeoutMs(call.name);
    const guarded = withHandlerTimeout(
      tool.handler(call.args ?? {}, ctx),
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
}""",
    "handler timeout + zombie late-delivery + gated marking",
)

open(P, "w").write(s)
print("PATCH C COMPLETE")
