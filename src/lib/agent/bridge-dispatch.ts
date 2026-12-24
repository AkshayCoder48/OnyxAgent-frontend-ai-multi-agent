"use client";

/**
 * Bridge dispatch — the WIRING half of the browser tool bridge (v3 FULL
 * TOOLSET). The sandbox runner exposes the app's browser-registry tools
 * (ask_user, memories, skills, MCP servers, custom tools…) to the model as
 * BRIDGED tool definitions; when the model calls one, the runner writes a
 * request file + emits a `browser_tool_call` SSE event. This dispatcher
 * turns that event into a handleBrowserToolCall (browser-tool-bridge.ts),
 * which executes the REAL registry handler in this tab — the same code the
 * in-browser runtime runs — and writes the result back into the sandbox.
 *
 * FIRE-AND-FORGET: never blocks the event stream. The runner's own poll
 * owns the deadline (fast-fails when no tab answers). Refresh-safe: the
 * replay re-delivers unanswered events; the executor's localStorage dedup
 * skips the ones it already handled.
 *
 * ask_user is the flagship: waitForAskUser renders the interactive question
 * card through the processor (the same UI the foreground runtime uses) and
 * resolves when the user answers — the runner's bridge poll stays parked
 * (ask_user waits up to 15 minutes), so the SAME execution resumes with
 * the answer in context. No new conversation, no restart.
 */

import { handleBrowserToolCall, type BrowserToolCall } from "./browser-tool-bridge";
import type { AgentEventProcessor } from "./event-processor";
import type { SandboxStreamEvent } from "./sandbox-stream-events";
import { getEffectiveE2BKey } from "@/lib/workspace/env-key";
import { getE2BClient } from "@/lib/workspace/client";

export interface BridgeDispatchContext {
  userId: string;
  conversationId: string;
  /** The run's sandbox — the ack + result files MUST land there. */
  sandboxId: string | null;
  /** The execution's processor — bridged events (ask_user's card) render
   *  through it exactly like foreground ones. */
  processor: AgentEventProcessor;
  /** The turn's provider key (some tools read ctx.aiApiKey). */
  aiApiKey?: string | null;
}

async function resolveActiveAiKey(userId: string): Promise<string | null> {
  try {
    const [{ aiProviderService }, { listUsableProviders }] = await Promise.all([
      import("@/lib/services"),
      import("@/lib/agent/provider-resolution"),
    ]);
    const providers = await listUsableProviders(userId);
    const active = providers.find((p) => p.is_active) ?? providers[0];
    if (!active) return null;
    return (await aiProviderService.getDecryptedApiKey(active.id)) ?? null;
  } catch {
    return null;
  }
}

/** Build the `browser_tool_call` handler for one adoption. Never caches a
 *  transient null E2B key across cold vault decryption on reload. */
export function makeBridgeDispatcher(
  ctx: BridgeDispatchContext,
): (ev: SandboxStreamEvent) => void {
  let cachedE2bKey: string | null = null;
  let inFlightE2bKey: Promise<string | null> | null = null;
  let cachedAiKey: string | null = ctx.aiApiKey ?? null;

  const resolveE2BKey = async (): Promise<string | null> => {
    if (cachedE2bKey) return cachedE2bKey;
    if (inFlightE2bKey) return inFlightE2bKey;
    inFlightE2bKey = (async () => {
      for (let attempt = 0; attempt < 8; attempt++) {
        const key = await getEffectiveE2BKey(ctx.userId).catch(() => null);
        if (key) {
          cachedE2bKey = key;
          return key;
        }
        if (attempt < 7) {
          await new Promise((r) => setTimeout(r, 400));
        }
      }
      return null;
    })().finally(() => {
      inFlightE2bKey = null;
    });
    return inFlightE2bKey;
  };

  return (ev: SandboxStreamEvent) => {
    if (ev.type !== "browser_tool_call") return;
    const data = (ev.data ?? {}) as {
      call_id?: unknown;
      name?: unknown;
      args?: unknown;
      bridge_token?: unknown;
      sandbox_id?: unknown;
      /** PRD-A confirm-only round-trip: the runner gated a sandbox-native
       *  tool call and wants the user's review — this tab renders the card
       *  and writes the decision back (never executes the tool). */
      confirm_only?: unknown;
      args_schema?: unknown;
      description?: unknown;
      called_name?: unknown;
    };
    const name = typeof data.name === "string" ? data.name : "";
    const callId = typeof data.call_id === "string" ? data.call_id : "";
    const bridgeToken = typeof data.bridge_token === "string" ? data.bridge_token : undefined;
    const execId = typeof ev.exec_id === "string" ? ev.exec_id : undefined;
    const initialSandboxId =
      ctx.sandboxId ?? (typeof data.sandbox_id === "string" ? data.sandbox_id : null);
    if (!name || !callId) return;
    void (async () => {
      try {
        const e2bApiKey = await resolveE2BKey();
        if (!e2bApiKey) return;
        const sandboxId =
          initialSandboxId ||
          (await getE2BClient(e2bApiKey, ctx.conversationId, "shared")
            .getSandboxId()
            .catch(() => ""));
        if (!sandboxId) return;
        if (!cachedAiKey) {
          cachedAiKey = await resolveActiveAiKey(ctx.userId);
        }
        const call: BrowserToolCall = {
          e2bApiKey,
          sandboxId,
          execId,
          runId: typeof ev.run_id === "string" ? ev.run_id : undefined,
          conversationId: ctx.conversationId,
          userId: ctx.userId,
          aiApiKey: cachedAiKey ?? undefined,
          callId,
          bridgeToken,
          name,
          args:
            data.args && typeof data.args === "object"
              ? (data.args as Record<string, unknown>)
              : {},
          confirmOnly: data.confirm_only === true,
          schema:
            data.args_schema && typeof data.args_schema === "object" && !Array.isArray(data.args_schema)
              ? (data.args_schema as Record<string, unknown>)
              : null,
          description: typeof data.description === "string" ? data.description : undefined,
          // The event seq — unique per run (gateways reuse call ids across
          // rounds), so the executor's dedup keys on it.
          eventSeq: typeof ev.i === "number" ? ev.i : undefined,
          // Processor-bound emit: ask_user's card + approval events render
          // in the SAME execution's message timeline.
          emit: (e) => ctx.processor.handle(e),
        };
        await handleBrowserToolCall(call);
      } catch {
        // Fire-and-forget: the runner's poll fast-fails honestly when
        // nothing answers; a transient bridge failure must never break the
        // event stream.
      }
    })();
  };
}
