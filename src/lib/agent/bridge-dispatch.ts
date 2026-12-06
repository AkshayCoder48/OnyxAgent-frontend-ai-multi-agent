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
import { getEffectiveE2BKey } from "@/lib/e2b/env-key";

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

/** Build the `browser_tool_call` handler for one adoption. The E2B key is
 *  resolved once (the vault decrypt is async) and reused for every call. */
export function makeBridgeDispatcher(
  ctx: BridgeDispatchContext,
): (ev: SandboxStreamEvent) => void {
  const e2bKeyPromise = getEffectiveE2BKey(ctx.userId).catch(() => null);
  return (ev: SandboxStreamEvent) => {
    if (ev.type !== "browser_tool_call") return;
    const data = (ev.data ?? {}) as {
      call_id?: unknown;
      name?: unknown;
      args?: unknown;
    };
    const name = typeof data.name === "string" ? data.name : "";
    const callId = typeof data.call_id === "string" ? data.call_id : "";
    const sandboxId = ctx.sandboxId; // captured for the async closure
    if (!name || !callId || !sandboxId) return;
    void (async () => {
      try {
        const e2bApiKey = await e2bKeyPromise;
        if (!e2bApiKey) return;
        const call: BrowserToolCall = {
          e2bApiKey,
          sandboxId,
          runId: typeof ev.run_id === "string" ? ev.run_id : undefined,
          conversationId: ctx.conversationId,
          userId: ctx.userId,
          aiApiKey: ctx.aiApiKey ?? undefined,
          callId,
          name,
          args:
            data.args && typeof data.args === "object"
              ? (data.args as Record<string, unknown>)
              : {},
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
