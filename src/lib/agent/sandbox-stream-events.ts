import type { AgentEventProcessor } from "@/lib/agent/event-processor";

/**
 * SANDBOX STREAM EVENTS — the typed bridge between the sandbox runner's
 * replay log (agent_events.jsonl, tailed by /api/sandbox?stream=1) and the
 * app's AgentEvent vocabulary.
 *
 * The headless runner appends one JSON object per line:
 *   { i: <1-based id>, type, ts, run_id, data } — `i` doubles as the SSE
 *   Last-Event-ID so reconnects (or a page refresh mid-run) replay exactly
 *   the missing tail.
 *
 * mapSandboxStreamEvent is PURE (trivially testable); sandboxEventFeeder is
 * the processor-bound closure use-chat uses for both the live send path and
 * the reattach-on-return path.
 */

/** One structured event from the runner's replay log. */
export interface SandboxStreamEvent {
  i: number;
  type: string;
  ts: number;
  exec_id?: string;
  run_id?: string;
  data?: Record<string, unknown> | null;
}

/** The processor event shapes the mapper emits (the same literals the
 *  foreground runtime emits — see event-processor.ts cases). */
export type MappedProcessorEvent =
  | {
      type: "model_request_start";
      data: {
        round: number;
        generation_id: string;
        model?: string;
        ts?: number;
      };
    }
  | { type: "round_retry"; data: Record<string, unknown> }
  | { type: "text_delta"; data: { index: number; content: string; ts: number } }
  | {
      type: "thinking_delta";
      data: { index: number; content: string; ts: number };
    }
  | {
      type: "tool_call_delta";
      data: {
        tool_calls: Array<{
          index: number;
          id?: string;
          name?: string;
          arguments?: string;
        }>;
      };
    }
  | {
      type: "tool_call";
      data: {
        tool_call_id: string;
        tool_name: string;
        args: Record<string, unknown>;
        _preemit?: boolean;
        ts: number;
      };
    }
  | {
      type: "tool_result";
      data: { tool_call_id: string; content: string; ts: number };
    }
  | {
      type: "todo_event";
      data: {
        event_type: string;
        todo: unknown;
        all_todos: unknown[];
      };
    };

/** Map ONE sandbox stream event onto the processor vocabulary, or null when
 *  the event carries no processor counterpart (response.completed /
 *  run.failed terminal markers land via the status poll's authoritative
 *  chat_history landing instead — streaming them would risk duplicate
 *  content in the final bubble). */
export function mapSandboxStreamEvent(
  generationId: string,
  ev: SandboxStreamEvent,
): MappedProcessorEvent | null {
  switch (ev.type) {
    case "run.started": {
      const model = typeof ev.data?.model === "string" ? ev.data.model : undefined;
      return {
        type: "model_request_start",
        data: { round: 1, generation_id: generationId, ts: ev.ts, ...(model ? { model } : {}) },
      };
    }
    case "round.started": {
      const round = Number(ev.data?.round ?? 1) || 1;
      return {
        type: "model_request_start",
        data: { round, generation_id: generationId, ts: ev.ts },
      };
    }
    case "provider.request_retry": {
      return {
        type: "round_retry",
        data: {},
      };
    }
    case "response.delta": {
      const text = typeof ev.data?.text === "string" ? ev.data.text : "";
      if (!text) return null;
      return {
        type: "text_delta",
        data: { index: 0, content: text, ts: ev.ts },
      };
    }
    case "reasoning.delta": {
      // The model's chain-of-thought (thinking models) — streamed live into
      // the processor's thinking panel. Was silently dropped before, which
      // is why the live view showed NOTHING while the model thought.
      const text = typeof ev.data?.text === "string" ? ev.data.text : "";
      if (!text) return null;
      return {
        type: "thinking_delta",
        data: { index: 0, content: text, ts: ev.ts },
      };
    }
    case "tool.preemit": {
      const toolCallId = String(ev.data?.call_id ?? "");
      const toolName = String(ev.data?.name ?? "");
      if (!toolCallId) return null;
      return {
        type: "tool_call",
        data: {
          tool_call_id: toolCallId,
          tool_name: toolName || "pending-0",
          args: {},
          _preemit: true,
          ts: ev.ts,
        },
      };
    }
    case "tool.delta": {
      const idx = Number(ev.data?.index ?? 0);
      const id = typeof ev.data?.call_id === "string" ? ev.data.call_id : undefined;
      const name = typeof ev.data?.name === "string" ? ev.data.name : undefined;
      const args = typeof ev.data?.arguments === "string" ? ev.data.arguments : "";
      return {
        type: "tool_call_delta",
        data: {
          tool_calls: [
            {
              index: Number.isFinite(idx) ? idx : 0,
              ...(id ? { id } : {}),
              ...(name ? { name } : {}),
              arguments: args,
            },
          ],
        },
      };
    }
    case "tool.started":
      return {
        type: "tool_call",
        data: {
          tool_call_id: String(ev.data?.call_id ?? ""),
          tool_name: String(ev.data?.name ?? ""),
          args: (ev.data?.args as Record<string, unknown> | null) ?? {},
          ts: ev.ts,
        },
      };
    case "tool.result":
      return {
        type: "tool_result",
        data: {
          tool_call_id: String(ev.data?.call_id ?? ""),
          content: typeof ev.data?.result === "string" ? ev.data.result : "",
          // OK FORWARDING (2026-12-30 fix): the sandbox runner's ok flag
          // must reach the UI — a failed tool (ok:false) previously mapped
          // to a bare result and landed as "completed" live, then flipped to
          // "error" only after the refresh-time history rewrite (the live
          // vs landed status inconsistency).
          ...(ev.data?.ok === false ? { status: "error" } : {}),
          ts: ev.ts,
        },
      };
    case "todo_event": {
      const allTodos = ev.data?.all_todos;
      if (!Array.isArray(allTodos)) return null;
      return {
        type: "todo_event",
        data: {
          event_type: typeof ev.data?.event_type === "string" ? ev.data.event_type : "updated",
          todo: ev.data?.todo ?? null,
          all_todos: allTodos,
        },
      };
    }
    default:
      return null;
  }
}

/** The processor-bound closure: every mapped event flows into the processor
 *  (which owns the streaming UI), unmapped events are dropped.
 *
 *  SIBLING-RUN ISOLATION (Unified Execution PRD §6): the legacy SSE lane
 *  tails the sandbox's SHARED agent_events.jsonl — a scheduler tick, a
 *  subagent run or a prior execution in the SAME sandbox appends there
 *  too. An event whose `run_id`/`exec_id` names a DIFFERENT execution is
 *  dropped before mapping: it must never render into THIS conversation's
 *  message (extra rounds, stray text, a second "Worked" fragment). Events
 *  with NO run/exec id (older runners) pass through — indistinguishable
 *  from our own, accepted for backward compatibility. */
export function sandboxEventFeeder(
  processor: AgentEventProcessor,
  generationId: string,
  opts?: { acceptedRunIds?: readonly string[] },
): (ev: SandboxStreamEvent) => void {
  const accepted = new Set<string>(
    [generationId, ...(opts?.acceptedRunIds ?? [])].filter((id) => typeof id === "string" && id.length > 0),
  );
  return (ev) => {
    const evRunId = typeof ev.run_id === "string" ? ev.run_id.trim() : "";
    const evExecId = typeof ev.exec_id === "string" ? ev.exec_id.trim() : "";
    if (evRunId && !accepted.has(evRunId)) return;
    if (evExecId && !accepted.has(evExecId)) return;
    const mapped = mapSandboxStreamEvent(generationId, ev);
    if (mapped) {
      processor.handle(mapped as Parameters<AgentEventProcessor["handle"]>[0]);
    }
  };
}
