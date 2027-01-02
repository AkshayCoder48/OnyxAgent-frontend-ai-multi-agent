"use client";

import { nanoid } from "nanoid";
import type {
  ChatMessage,
  ExecutionPhaseState,
  ResearchTodo,
  Todo,
  ToolCall,
  WSEvent,
} from "@/types";
import { getEventId, getGenerationId } from "@/types";
import { setUrlParam } from "@/lib/utils";
import { logChatIntegrity } from "@/lib/chat/integrity";
import { persistTodos } from "@/lib/tools/todos";
import {
  markerHoldbackIndex,
  resolveToolCall,
  stripInternalMarkers,
  timelineDebug,
} from "@/lib/agent/timeline";
import { useConversationStore, useResearchStore } from "@/stores";
import { logError } from "@/lib/client-logger";
import type { ExecutionChatStore } from "@/stores/chat-store";
import { usePendingApprovals } from "@/lib/agent/approval-gate";
import { usePendingToolConfirms } from "@/lib/agent/ask-before-exec";

/** SEMANTIC SEARCH INDEX (Task 2-b) — turn-end hook. Dynamic import keeps
 *  the indexer out of the streaming hot path's module graph; every failure
 *  (including a missing conversation id) is swallowed silently. */
function scheduleSearchIndexingFor(conversationId: string | null): void {
  if (!conversationId) return;
  void import("@/lib/search/indexer")
    .then(({ scheduleSearchIndexing }) => scheduleSearchIndexing(conversationId))
    .catch(() => {
      // best-effort only — search falls back to the backfill paths
    });
}

/**
 * AgentEventProcessor — the WSEvent → message-state pipeline, extracted from
 * the old `handleAgentEvent` useCallback inside useChat.
 *
 * WHY IT EXISTS AS A CLASS (not a hook): agent executions must outlive the
 * React component that started them. The ExecutionHub (module singleton)
 * owns one processor per execution; events keep flowing into it (and into
 * Dexie checkpoints) while the user is on ANY page of the app. A useChat
 * instance merely SUBSCRIBES to the execution's store when the user views
 * that conversation — navigating away unsubscribes the UI but never stops
 * the execution.
 *
 * The processor writes to:
 *   - its per-execution zustand store (message parts, tool calls, rounds,
 *     isProcessing / pendingQuestions / rateLimitStatus — the same shapes
 *     the UI rendered before),
 *   - the module-level research/subagent stores (todo events, sidebar),
 *   - Dexie via the runtime/consumer's checkpoint paths (unchanged).
 *
 * Everything else (generation-id guards, round tracking, render batching
 * buffers, the stream-start gate) carries over VERBATIM from the original
 * handler — see the preserved comments.
 */

/** How long after the FIRST replayed event the live edge is declared —
 * the SSE bridge forwards the whole historical backlog in one connect burst
 * (the server's first poll), after which events arrive as they happen. */
const HYDRATION_LIVE_EDGE_MS = 500;

/** STREAM-START GATE: a hold before the FIRST flush of a message. Was
 *  120ms (a deliberate visual pause) — 0ms since the 2026-12-08
 *  real-time latency pass: the first visible text must appear the
 *  moment it arrives ("artificial buffering: 0ms"). The gate mechanism
 *  itself stays so flush() semantics are unchanged. */
const STREAM_START_DELAY_MS = 0;

export interface AgentEventProcessorOptions {
  /** The execution's headless chat store — the message-state target. */
  store: ExecutionChatStore;
  /** The execution's conversation id — read AT EVENT TIME (the hub re-keys
   *  it when the runtime creates the conversation for a new chat). */
  getConversationId: () => string | null;
  /** The runtime attached this execution to a NEW conversation (new chat). */
  onConversationCreated?: (conversationId: string) => void;
  /** Terminal notification — "completed" (clean done) / "failed" (error). */
  onTurnEnd?: (status: "completed" | "failed") => void;
  /** EXECUTION-STATE MIRROR (Unified Execution PRD §4): the runtime's
   *  granular phase transitions (RUNNING → WAITING_FOR_TOOL →
   *  TOOL_RUNNING → …) forwarded to the hub so the frontend and backend
   *  share ONE state machine. Never mutates messages. */
  onExecutionState?: (state: ExecutionPhaseState, detail?: string) => void;
}

export class AgentEventProcessor {
  private readonly opts: AgentEventProcessorOptions;
  private readonly store: ExecutionChatStore;

  // ── MESSAGE IDENTITY (was currentMessageIdRef & friends) ──────────────
  /** The streaming assistant message id — read synchronously by events
   *  arriving in the same tick as the message's creation. */
  private currentMessageId: string | null = null;
  /** Temp id of the user message the CURRENT turn is processing (user_prompt
   *  swaps it for the real Dexie row id). */
  private currentUserMessageId: string | null = null;
  private currentGroupId: string | null = null;

  // ── GENERATION IDENTITY (PRD §19) ─────────────────────────────────────
  private activeGenerationId: string | null = null;
  private currentMessageGeneration: string | null = null;

  // ── SETTLED-GENERATION GUARD (Unified Execution PRD §2) ──────────────
  /** Generations whose turn already TERMINATED (complete/error/user stop).
   *  Once settled, any LATE or REPLAYED event carrying that generation id
   *  is REJECTED — it can never re-seed `activeGenerationId`, spawn a NEW
   *  assistant message fragment with its own "Worked" bar, or append
   *  stray text below the settled response (the fragmented-timeline bug:
   *  one user turn rendering multiple "Worked …" summaries). Cleared by
   *  adoptStreamingMessage — a reattach's SSE replay legitimately
   *  re-delivers the SAME generation's events from event 1. */
  private settledGenerationIds = new Set<string>();

  // ── EVENT DEDUP (Unified Execution PRD §2/§6) ─────────────────────────
  /** event_ids already applied — a duplicate delivery (SSE replay overlap,
   *  a racing bridge reopen) applies exactly once. Bounded FIFO: the live
   *  stream never needs more than a few seconds of history. */
  private seenEventIds = new Set<string>();
  private seenEventIdsOrder: string[] = [];
  private static readonly MAX_SEEN_EVENT_IDS = 2048;

  /** Latest runner-supplied `seq` applied (gap/reorder diagnostics). */
  lastEventSeq = 0;
  /** Wall clock of the last applied event — the watchdog's liveness input. */
  lastEventAt = 0;
  /** Latest granular execution phase (PRD §4). */
  lastExecutionState: ExecutionPhaseState | null = null;

  // ── ROUND TRACKING (PRD §9–16) ────────────────────────────────────────
  private activeRound = 1;

  // ── GENERATION TIMING ("Worked {time}" panel) ──────────────────────
  /** Wall-clock when the CURRENT generation's first event arrived — the
   *  "Worked 18s" start point. Stamped per generation (a new generation
   * resets it). */
  private turnStartedAt: number | null = null;
  /** Latest runner wall-clock `ts` seen on ANY event of the current
   *  generation (background mode stamps every event with the sandbox
   *  clock). Terminal stamps ("Worked {time}", round ends) prefer it so a
   *  replayed run reports WHEN the work finished, not when this browser
   * happened to receive the replay. */
  private lastEventTs: number | null = null;
  /** EARLIEST runner wall-clock `ts` seen this generation (sandbox clock).
   *  Together with `lastEventTs` it forms the TRUE work window — computed
   *  entirely in the runner's own clock, so browser↔sandbox clock skew can
   *  never inflate the "Worked {time}" duration (the fake-time bug), and
   *  replay/away gaps never count as work. */
  private runnerFirstTs: number | null = null;

  // ── STREAMING BUFFERS (render batching — see original comments) ───────
  private textDeltaBuffer = "";
  private textDeltaTimer: ReturnType<typeof setTimeout> | null = null;
  private textDeltaHoldbackTimer: ReturnType<typeof setTimeout> | null = null;
  private textAt: number | null = null;
  private thinkingBuffer = "";
  private thinkingTimer: ReturnType<typeof setTimeout> | null = null;
  private thinkingAt: number | null = null;
  private reasoningBuffer = "";
  private reasoningTimer: ReturnType<typeof setTimeout> | null = null;
  private reasoningAt: number | null = null;
  private toolArgBuffer = new Map<number, { id: string; name: string; args: string }>();
  private toolArgTimer: ReturnType<typeof setTimeout> | null = null;
  private toolOutputBuffer = new Map<string, { stdout: string; stderr: string }>();
  private toolOutputTimer: ReturnType<typeof setTimeout> | null = null;

  // ── TIMELINE NORMALIZATION STATE (timeline PRD §2–§7/§17) ────────────
  /** Part ids of pre-emit placeholder tool parts still awaiting adoption
   *  by their finalized `tool_call` event, in emission order. Each
   *  placeholder is consumed at most once — one underlying execution →
   *  exactly one UI component. */
  private preemitPartIds: string[] = [];
  /** Arrival-order sequence for normalized events (providers rarely send
   *  one — stamped at ingestion, §4; the parts array position IS the
   *  timeline). */
  private eventSeq = 0;

  // ── STREAM-START GATE ──────────────────────────────────────────────────
  private streamGate: { messageId: string | null; opened: boolean } = {
    messageId: null,
    opened: false,
  };

  constructor(opts: AgentEventProcessorOptions) {
    this.opts = opts;
    this.store = opts.store;
    // BACKGROUND-TAB CATCH-UP: flush buffered deltas the moment the tab
    // becomes visible again (see installVisibilityFlush). Registered once,
    // removed in dispose().
    this.installVisibilityFlush();
  }

  /** The streaming assistant message id (stop/regenerate paths). */
  get streamingMessageId(): string | null {
    return this.currentMessageId;
  }

  /** Set from doSend — the optimistic user message id for this turn. */
  setUserMessageId(id: string | null): void {
    this.currentUserMessageId = id;
  }

  // ── HYDRATION MODE (the no-recap reattach) ────────────────────────────
  /** While true, replayed historical events reconstruct the ORIGINAL
   *  message state without presenting it as new activity: the streaming
   *  message stays isStreaming:false (the typewriter renders pass-through —
   *  full text instantly, no word-fade cascade over history — and the
   *  working pill stays hidden). An armed live-edge timer flips the message
   *  to REAL streaming shortly after the first replayed event, once the
   *  replay burst has landed; events after that stream normally. A
   *  terminal event during hydration settles the message in place instead
   *  — the landing then owns the final state. */
  private hydrating = false;
  private hydrationTimer: ReturnType<typeof setTimeout> | null = null;
  /** True between adoptStreamingMessage(..., { hydrate: true }) and the
   *  arrival of the first replayed event from the event log. Keeps the
   *  checkpointed state rendered during reconnect/cold-start, then atomically
   *  resets it before replaying from event 1 so replayed Round 1..N parts
   *  never append after preserved late-round checkpoint parts. */
  private pendingReplayReset = false;

  private clearPendingDeltaBuffers(): void {
    for (const t of [
      this.textDeltaTimer,
      this.textDeltaHoldbackTimer,
      this.thinkingTimer,
      this.reasoningTimer,
      this.toolArgTimer,
      this.toolOutputTimer,
    ]) {
      if (t) clearTimeout(t);
    }
    this.textDeltaTimer =
      this.textDeltaHoldbackTimer =
      this.thinkingTimer =
      this.reasoningTimer =
      this.toolArgTimer =
      this.toolOutputTimer =
        null;
    this.textDeltaBuffer = "";
    this.textAt = null;
    this.thinkingBuffer = "";
    this.thinkingAt = null;
    this.reasoningBuffer = "";
    this.reasoningAt = null;
    this.toolArgBuffer.clear();
    this.toolOutputBuffer.clear();
  }

  /**
   * INTERRUPTED-EXECUTION SETTLEMENT (PRD Part E §9 — cancelled state): a
   * turn that settles while tool calls are still live (user stop, stream
   * error, task interruption) must never leave phantom "running"
   * executions in its history. Every still-live tool part of the current
   * message settles honestly as `cancelled` with its real stamps — the
   * completion summary then counts it as cancelled, not completed.
   * Idempotent: parts already settled keep their status.
   */
  private settleInterruptedToolExecutions(): void {
    const mid = this.currentMessageId;
    if (!mid) return;
    const endTs = this.lastEventTs ?? Date.now();
    const store = this.store.getState();
    const msg = store.messages.find((m) => m.id === mid);
    if (!msg?.parts) return;
    const liveIds = msg.parts
      .filter(
        (p) =>
          p.type === "tool" &&
          p.toolCall &&
          (p.toolCall.status === "pending" ||
            p.toolCall.status === "running" ||
            p.toolCall.status === "awaiting_approval"),
      )
      .map((p) => p.toolCall!.id);
    for (const id of liveIds) {
      store.updateToolCallPart(mid, id, {
        status: "cancelled",
        result: {
          error: {
            code: "TASK_INTERRUPTED",
            message:
              "The task was interrupted before this tool call finished.",
          },
        },
        ...(endTs > 0 ? { endedAt: endTs } : {}),
      });
      timelineDebug(`tool_call ${id} settled as cancelled (task interrupted)`);
    }
  }

  private applyPendingReplayReset(roundHint?: number): void {
    if (!this.pendingReplayReset) return;
    this.pendingReplayReset = false;
    this.clearPendingDeltaBuffers();
    this.preemitPartIds = [];
    if (typeof roundHint === "number" && roundHint >= 1) {
      this.activeRound = Math.floor(roundHint);
    } else {
      this.activeRound = 1;
    }
    const mid = this.currentMessageId;
    if (!mid) return;
    this.store.getState().updateMessage(mid, (m) => ({
      ...m,
      content: "",
      parts: [],
      thinking: "",
      reasoning: "",
      toolCalls: [],
      generation: undefined,
    }));
  }

  private exitHydration(settled: boolean): void {
    if (this.hydrationTimer !== null) {
      clearTimeout(this.hydrationTimer);
      this.hydrationTimer = null;
    }
    if (!this.hydrating) return;
    this.hydrating = false;
    this.pendingReplayReset = false;
    const mid = this.currentMessageId;
    if (!mid) return;
    if (!this.store.getState().messages.some((m) => m.id === mid)) return;
    this.store.getState().updateMessage(mid, (m) => ({
      ...m,
      isHydrating: false,
      // Flip to REAL streaming only when the run is still going — a
      // terminal event settles in place (never a working state on a
      // finished message).
      isStreaming: settled ? false : true,
    }));
  }

  /** Clear all pending timers (hub calls this when unregistering). */
  dispose(): void {
    if (this.hydrationTimer !== null) {
      clearTimeout(this.hydrationTimer);
      this.hydrationTimer = null;
    }
    this.hydrating = false;
    this.pendingReplayReset = false;
    this.clearPendingDeltaBuffers();
    // BACKGROUND-TAB CATCH-UP (PRD §8): the visibility listener installed
    // in the constructor goes away with the processor.
    if (this.visibilityFlushHandler) {
      document.removeEventListener("visibilitychange", this.visibilityFlushHandler);
      this.visibilityFlushHandler = null;
    }
  }

  // ── BACKGROUND-TAB CATCH-UP (PRD §8 "Preserve Genuine Real-Time
  //    Streaming" + §5 “Background Tab UI Freezing”) ──────────────────
  // While the tab is HIDDEN the browser throttles this page's timers to
  // ~1/minute (and after 5+ minutes to once per minute AT BEST), so the
  // delta flush timers (16–32ms steady cadence) effectively stop. Events
  // keep arriving and accumulate in the buffers — the UI is then several
  // SECONDS of deltas behind the moment the user returns, and stays
  // behind until one of the throttled timers finally fires (the exact
  // "stale activity, not reflected immediately" report). On the
  // visibility RETURN the buffers flush SYNCHRONOUSLY: every delta that
  // already arrived is in the store and rendered immediately, and the
  // live edge resumes at its normal cadence. No event is fabricated —
  // this only drains what genuinely arrived.
  private visibilityFlushHandler: (() => void) | null = null;
  private installVisibilityFlush(): void {
    if (typeof document === "undefined" || this.visibilityFlushHandler) return;
    this.visibilityFlushHandler = () => {
      if (document.visibilityState !== "visible") return;
      if (!this.currentMessageId) return;
      // Only when there is actually something buffered (a settled
      // processor has empty buffers — a no-op flush).
      if (
        this.textDeltaBuffer === "" &&
        this.thinkingBuffer === "" &&
        this.reasoningBuffer === "" &&
        this.toolArgBuffer.size === 0 &&
        this.toolOutputBuffer.size === 0
      ) {
        return;
      }
      this.flush();
    };
    document.addEventListener("visibilitychange", this.visibilityFlushHandler);
  }

  // ── GATE HELPERS ────────────────────────────────────────────────────────
  /** Delay for the NEXT scheduled flush: the start-gate hold for the
   *  message's very first flush, the caller's steady cadence afterwards. */
  private gateDelayFor(steadyMs: number): number {
    const mid = this.currentMessageId;
    if (!mid) return steadyMs;
    const gate = this.streamGate;
    if (gate.messageId !== mid) {
      gate.messageId = mid;
      gate.opened = false;
    }
    return gate.opened ? steadyMs : STREAM_START_DELAY_MS;
  }

  /** Mark the stream as visibly started — later flushes use steady cadence. */
  private openStreamGate(): void {
    const gate = this.streamGate;
    if (gate.messageId && gate.messageId === this.currentMessageId) gate.opened = true;
  }

  // ── FLUSH (force — final_result / error / complete) ─────────────────────
  /** Flush ONLY the text/thinking/reasoning delta buffers (§20 boundary
   *  flush): called synchronously before a tool part is added so text
   *  that ARRIVED before the tool call lands in an earlier timeline
   *  position — the parts array keeps true arrival order. Tool-arg and
   *  tool-output buffers are untouched. */
  private flushTextBuffers(): void {
    if (this.textDeltaTimer) { clearTimeout(this.textDeltaTimer); this.textDeltaTimer = null; }
    if (this.textDeltaHoldbackTimer) { clearTimeout(this.textDeltaHoldbackTimer); this.textDeltaHoldbackTimer = null; }
    if (this.textDeltaBuffer && this.currentMessageId) {
      // §8 second pass: a marker split across SSE chunks is only whole in
      // the accumulated buffer.
      const clean = stripInternalMarkers(this.textDeltaBuffer);
      if (clean) {
        this.store.getState().appendTextDelta(this.currentMessageId, clean, this.activeRound, this.textAt ?? undefined);
      }
      this.textDeltaBuffer = "";
      this.textAt = null;
    }
    if (this.thinkingTimer) { clearTimeout(this.thinkingTimer); this.thinkingTimer = null; }
    if (this.thinkingBuffer && this.currentMessageId) {
      this.store.getState().appendThinkingDelta(this.currentMessageId, this.thinkingBuffer, this.activeRound, this.thinkingAt ?? undefined);
      this.thinkingBuffer = "";
      this.thinkingAt = null;
    }
    if (this.reasoningTimer) { clearTimeout(this.reasoningTimer); this.reasoningTimer = null; }
    if (this.reasoningBuffer && this.currentMessageId) {
      this.store.getState().appendReasoningDelta(this.currentMessageId, this.reasoningBuffer, this.activeRound, this.reasoningAt ?? undefined);
      this.reasoningBuffer = "";
      this.reasoningAt = null;
    }
    // Content became visible — later flushes use steady cadence.
    this.openStreamGate();
  }

  flush(): void {
    this.flushTextBuffers();
    if (this.toolArgTimer) { clearTimeout(this.toolArgTimer); this.toolArgTimer = null; }
    this.toolArgBuffer.clear();
    if (this.toolOutputTimer) { clearTimeout(this.toolOutputTimer); this.toolOutputTimer = null; }
    if (this.currentMessageId && this.toolOutputBuffer.size > 0) {
      for (const [tcId, chunks] of this.toolOutputBuffer) {
        if (chunks.stdout) this.store.getState().appendToolStreamingOutput(this.currentMessageId, tcId, chunks.stdout, "stdout");
        if (chunks.stderr) this.store.getState().appendToolStreamingOutput(this.currentMessageId, tcId, chunks.stderr, "stderr");
      }
      this.toolOutputBuffer.clear();
    }
    // A force flush means the turn/round ended — never gate later content.
    this.openStreamGate();
  }

  /** Freeze the given round's timing on the streaming message. */
  private endActiveRound(round: number, at?: number): void {
    if (this.currentMessageId) this.store.getState().endRound(this.currentMessageId, round, at);
  }

  /** Settle the round's reasoning the moment its stream stops. */
  private endActiveReasoning(round: number, at?: number): void {
    if (this.currentMessageId) this.store.getState().endReasoning(this.currentMessageId, round, at);
  }

  // ── MESSAGE CREATION ────────────────────────────────────────────────────
  private createNewMessage(content: string): string {
    // Flush any pending delta buffers into the PREVIOUS message before
    // switching (cross-generation contamination guard).
    this.flush();
    // New message → new adoption queue (placeholders belong to their own
    // message's timeline).
    this.preemitPartIds = [];
    if (this.currentMessageId) {
      this.store.getState().updateMessage(this.currentMessageId, (msg) => ({
        ...msg,
        isStreaming: false,
      }));
    }
    const newMsgId = nanoid();
    // The EXECUTION's conversation id — read at event time; the hub re-keys
    // it synchronously on conversation_created, so a lazily-created
    // assistant message always carries the real id (never a stale one from
    // wherever the user happens to be browsing).
    const effectiveConversationId = this.opts.getConversationId() ?? undefined;
    this.store.getState().addMessage({
      id: newMsgId,
      role: "assistant",
      content,
      timestamp: new Date(),
      isStreaming: true,
      toolCalls: [],
      parts: content === "" ? [] : undefined,
      groupId: this.currentGroupId || undefined,
      conversationId: effectiveConversationId,
      isTemporaryId: true,
    });
    this.currentMessageId = newMsgId;
    return newMsgId;
  }

  /** Ensure an assistant message exists and belongs to the ACTIVE
   *  generation (rounds 2+ reuse the message). */
  private ensureMessageForActiveGeneration(): void {
    if (
      this.currentMessageId !== null &&
      this.currentMessageGeneration === this.activeGenerationId
    ) {
      return; // same generation still streaming — reuse the message
    }
    // New generation → new "Worked {time}" window.
    this.turnStartedAt = Date.now();
    this.lastEventTs = null;
    this.runnerFirstTs = null;
    this.createNewMessage("");
    this.currentMessageGeneration = this.activeGenerationId;
  }

  /** REATTACH ADOPTION (PRD "directly visible live streaming" §6/§10):
   *  claim an EXISTING message row — the checkpointed streaming bubble —
   *  as this processor's streaming message and RESET it. The SSE replay
   *  (the bridge re-reads agent_events.jsonl from event 1 on every
   *  reconnect) then rebuilds the FULL timeline into that one row:
   *  thinking parts, tool parts, text — a refresh shows ONE message
   *  continuing in place, never a frozen checkpoint bubble plus a
   *  duplicate live bubble below it, and never duplicated text. */
  adoptStreamingMessage(
    messageId: string,
    generationId: string | null,
    opts?: { hydrate?: boolean },
  ): void {
    this.flush();
    if (this.hydrationTimer !== null) {
      clearTimeout(this.hydrationTimer);
      this.hydrationTimer = null;
    }
    this.hydrating = opts?.hydrate === true;
    this.pendingReplayReset = opts?.hydrate === true;
    this.activeRound = 1;
    this.currentMessageId = messageId;
    this.currentMessageGeneration = generationId;
    if (generationId) this.activeGenerationId = generationId;
    // REATTACH: the SSE bridge re-delivers the SAME generation's events
    // from event 1 — a previously-settled id becomes live again. Also
    // reset the dedup window so replayed event_ids re-apply cleanly
    // after the replay reset clears the message.
    this.settledGenerationIds.clear();
    this.seenEventIds.clear();
    this.seenEventIdsOrder = [];
    this.lastEventSeq = 0;
    this.lastExecutionState = null;
    this.preemitPartIds = [];
    this.streamGate = { messageId: null, opened: false };
    this.turnStartedAt = Date.now();
    this.lastEventTs = null;
    this.runnerFirstTs = null;
    // SEED-FAILURE GUARD: the caller seeds the store with the conversation's
    // rows and adopts the bubble among them; if that seed ever missed (a
    // mapping throw, a store race), appending into a message id that is not
    // in the store would silently no-op — the whole replay would render
    // nothing. Create the row under its own id so the replay always has a
    // target.
    if (!this.store.getState().messages.some((m) => m.id === messageId)) {
      this.store.getState().addMessage({
        id: messageId,
        role: "assistant",
        content: "",
        timestamp: new Date(),
        isStreaming: true,
        toolCalls: [],
        parts: [],
        conversationId: this.opts.getConversationId() ?? undefined,
      });
    }
    this.store.getState().updateMessage(messageId, (m) =>
      this.hydrating
        ? {
            ...m,
            // HYDRATION (instant working state + no-recap reattach): KEEP the
            // checkpointed state as the display base AND keep isStreaming:true
            // immediately so the UI shows "Working" right away (never flashing
            // "Finished" / bottom action buttons for 1–40s while reconnecting).
            // isHydrating:true alone disables the word-fade typewriter recap
            // over historical text until the live-edge timer clears it.
            isStreaming: true,
            isHydrating: true,
          }
        : {
            ...m,
            // Empty slate — the replay re-appends every part with its own
            // runner timestamps; the checkpointed copy in this row is stale
            // the moment the first replayed event lands.
            content: "",
            parts: [],
            thinking: "",
            reasoning: "",
            toolCalls: [],
            isStreaming: true,
            generation: undefined,
          },
    );
  }

  // ── GENERATION SUMMARY ("Worked {time}" panel) ─────────────────────
  /** Stamp `generation` metadata on the current message so the settled
   *  turn collapses into a "Worked {duration}" panel (PRD §§12–22).
   *  AUTO-CALCULATED from REAL execution timestamps — never a fabricated
   *  window:
   *    · BACKGROUND runs: every event carries the runner's wall clock
   *      (sandbox `ts`). The window is [earliest known runner stamp →
   *      latest runner stamp] — a SINGLE clock basis, so browser↔sandbox
   *      clock skew can never fake the duration, and replay/away gaps
   *      never count as work. Resumed runs backdate the start with the
   *      checkpointed part stamps (the same runner clock) so pre-gap work
   *      time is included.
   *    · FOREGROUND runs: no runner stamps exist — the browser window
   *      [turn start → now] IS the true work window. */
  private stampGeneration(outcome: { failed?: boolean; stopped?: boolean }): void {
    const id = this.currentMessageId;
    if (!id) return;
    const store = this.store.getState();
    const msg = store.messages.find((m) => m.id === id);
    if (!msg || msg.generation) return; // never overwrite a settled summary

    // ── BACKGROUND path: pure runner-clock window. ──
    if (
      this.runnerFirstTs !== null &&
      this.runnerFirstTs > 0 &&
      this.lastEventTs !== null &&
      this.lastEventTs > 0
    ) {
      let startedAt = this.runnerFirstTs;
      // Resumed-run backdate: parts persisted BEFORE the away gap carry
      // the same runner clock — the window must include that work too.
      for (const p of msg.parts ?? []) {
        if (
          p.roundStartedAt !== undefined &&
          p.roundStartedAt > 0 &&
          p.roundStartedAt < startedAt
        ) {
          startedAt = p.roundStartedAt;
        }
        const tcStarted = (p as { toolCall?: { startedAt?: number } }).toolCall?.startedAt;
        if (tcStarted !== undefined && tcStarted > 0 && tcStarted < startedAt) {
          startedAt = tcStarted;
        }
      }
      const completedAt = this.lastEventTs;
      const durationMs = Math.max(0, completedAt - startedAt);
      store.updateMessage(id, (m) => ({
        ...m,
        generation: {
          startedAt,
          completedAt,
          durationMs,
          ...(outcome.failed ? { failed: true } : {}),
          ...(outcome.stopped ? { stopped: true } : {}),
        },
      }));
      return;
    }

    // ── FOREGROUND path: browser wall-clock window. ──
    const completedAt = Date.now();
    let startedAt = this.turnStartedAt ?? undefined;
    if (startedAt === undefined) {
      // Fallback: earliest part stamp on the message.
      for (const p of msg.parts ?? []) {
        if (p.roundStartedAt !== undefined && (startedAt === undefined || p.roundStartedAt < startedAt)) {
          startedAt = p.roundStartedAt;
        }
        const tcStarted = (p as { toolCall?: { startedAt?: number } }).toolCall?.startedAt;
        if (tcStarted !== undefined && (startedAt === undefined || tcStarted < startedAt)) {
          startedAt = tcStarted;
        }
      }
    }
    if (startedAt === undefined) startedAt = msg.timestamp instanceof Date ? msg.timestamp.getTime() : completedAt;
    // Clock-skew guard: the summary window can never be negative.
    const durationMs = Math.max(0, completedAt - startedAt);
    store.updateMessage(id, (m) => ({
      ...m,
      generation: {
        startedAt,
        completedAt,
        durationMs,
        ...(outcome.failed ? { failed: true } : {}),
        ...(outcome.stopped ? { stopped: true } : {}),
      },
    }));
  }

  // ── STOP PATH (explicit user stop only) ────────────────────────────────
  /** Mark the streaming message's tool calls as stopped + finalize. Called
   *  by the hub's stop() — mirrors the old stopGeneration store mutations. */
  markStoppedByUser(): void {
    this.pendingReplayReset = false;
    this.exitHydration(true);
    // SETTLED (PRD §2): the user's stop terminates this generation — any
    // event still in flight for it is stale and must never re-open the
    // timeline or spawn a new message fragment.
    if (this.activeGenerationId) this.settledGenerationIds.add(this.activeGenerationId);
    if (this.currentMessageId) {
      const msgId = this.currentMessageId;
      const msg = this.store.getState().messages.find((m) => m.id === msgId);
      const seen = new Set<string>();
      // (2026-12-21 bug-hunt) Settled as "cancelled" (matching
      // settleInterruptedToolExecutions) — "completed" misreported
      // never-finished tools as done in the history and the work summary.
      const stopped = { status: "cancelled" as const, result: { stopped: true, message: "Stopped by user" } };
      const markStopped = (tc: ToolCall) => {
        if (seen.has(tc.id)) return;
        seen.add(tc.id);
        if (tc.status === "running" || tc.status === "pending") {
          this.store.getState().updateToolCallPart(msgId, tc.id, stopped);
        }
      };
      msg?.toolCalls?.forEach(markStopped);
      msg?.parts?.forEach((p) => {
        if (p.type === "tool" && p.toolCall) markStopped(p.toolCall);
      });
      const stopTs = this.lastEventTs ?? Date.now();
      this.store.getState().updateMessage(msgId, (m) => ({
        ...m,
        isStreaming: false,
        isHydrating: false,
        parts: m.parts?.map((p) =>
          (p.type === "thinking" || p.type === "reasoning") && p.reasoningEndedAt === undefined
            ? { ...p, reasoningEndedAt: stopTs }
            : p,
        ),
      }));
      // User-stopped turns keep their work summary too ("Worked {time}").
      this.stampGeneration({ stopped: true });
    }
    this.flush();
    this.currentMessageId = null;
    this.currentGroupId = null;
    this.activeGenerationId = null;
    this.currentMessageGeneration = null;
    this.turnStartedAt = null;
    this.lastEventTs = null;
    this.runnerFirstTs = null;
    this.store.getState().setPendingQuestions(null);
    this.store.getState().setProcessing(false);
    // Any still-open media_generation confirmation resolves as cancelled
    // (the tool's waiter also resolves on its own abort signal, but the
    // dialog must not linger in the UI).
    void import("@/lib/pollinations/store").then(({ usePollinationsStore }) => {
      usePollinationsStore.getState().setPendingConfirmation(null);
    });
  }

  // ── THE EVENT HANDLER ───────────────────────────────────────────────────
  handle = (wsEvent: WSEvent): void => {
    // EVENT-LEVEL DEDUP (PRD §2/§6): an event_id already applied is a
    // duplicate delivery (SSE replay overlap, a racing bridge reopen,
    // a replayed tool result) — it applies EXACTLY once. Events without
    // an id (legacy lanes, older runners) pass through as before.
    const dedupId = getEventId(wsEvent);
    if (dedupId) {
      if (this.seenEventIds.has(dedupId)) return;
      this.seenEventIds.add(dedupId);
      this.seenEventIdsOrder.push(dedupId);
      if (this.seenEventIdsOrder.length > AgentEventProcessor.MAX_SEEN_EVENT_IDS) {
        const evict = this.seenEventIdsOrder.shift();
        if (evict) this.seenEventIds.delete(evict);
      }
    }
    this.lastEventAt = Date.now();
    const rawSeq =
      wsEvent.data && typeof wsEvent.data === "object"
        ? (wsEvent.data as { seq?: unknown }).seq
        : undefined;
    if (typeof rawSeq === "number" && rawSeq > this.lastEventSeq) {
      this.lastEventSeq = rawSeq;
    }

    const eventGenId = getGenerationId(wsEvent);
    const activeGenId = this.activeGenerationId;

    // ── SETTLED-GENERATION REJECT (Unified Execution PRD §2): the turn
    // for this generation already terminated — a late or replayed event
    // must NEVER re-open the timeline (no new message fragment, no stray
    // text below the settled response, no second "Worked" bar).
    if (eventGenId && this.settledGenerationIds.has(eventGenId)) {
      timelineDebug(
        `dropped stale event ${wsEvent.type} from settled generation ${eventGenId}`,
      );
      return;
    }

    // ── HYDRATION LIVE-EDGE (the no-recap reattach): the replay burst
    // lands back-to-back on one bridge connect; anything after it is LIVE.
    // Arm on the first replayed event and flip to real streaming once the
    // burst has had time to land; a terminal event settles in place
    // instead (the landing owns the final state).
    if (this.hydrating) {
      const terminal =
        wsEvent.type === "final_result" ||
        wsEvent.type === "complete" ||
        wsEvent.type === "error";
      if (terminal) {
        this.exitHydration(true);
      } else if (this.hydrationTimer === null) {
        this.hydrationTimer = setTimeout(() => {
          this.hydrationTimer = null;
          this.exitHydration(false);
        }, HYDRATION_LIVE_EDGE_MS);
      }
    }

    // HONEST DURATIONS (bg-run replay fix): track the LATEST runner
    // wall-clock stamp seen on any event (`ts` rides text/reasoning deltas,
    // tool_call / tool_result, llm_completed… in background mode). The
    // generation summary ("Worked {time}") and the round stamps then use
    // WHEN THE WORK ACTUALLY FINISHED IN THE SANDBOX — not this browser's
    // receive time. Without it, a run that finished while the app was left
    // in the background replayed its terminal events minutes/hours later
    // and the summary showed the entire away-gap as work time.
    // GUARDED READ: data-less events (e.g. a bare `complete`) are legal —
    // an unguarded `.ts` here crashed the whole handle() with "Cannot read
    // properties of undefined (reading 'ts')" (seen 2026-10-21).
    const evTs = (wsEvent.data as { ts?: number } | undefined)?.ts;
    if (typeof evTs === "number" && evTs > 0) {
      // AUTO-CALCULATED "Worked {time}": remember the EARLIEST runner
      // stamp too — the generation window is then computed purely in the
      // runner's clock ([runnerFirstTs → lastEventTs]), immune to
      // browser↔sandbox skew and to replay delays.
      if (this.runnerFirstTs === null || evTs < this.runnerFirstTs) {
        this.runnerFirstTs = evTs;
      }
      this.lastEventTs = evTs;
      // RESUMED-RUN BACKDATING (honest durations — Persistent Execution
      // PRD §12): turnStartedAt was stamped at browser-RECEIVE time
      // (Date.now() at resume); replayed events carry the sandbox's
      // ORIGINAL wall clock. Backdate the window start to the earliest
      // runner stamp so "Worked {time}" reports the REAL work window —
      // never the away gap, never a clamped 0s.
      if (this.turnStartedAt !== null && evTs < this.turnStartedAt) {
        this.turnStartedAt = evTs;
      }
    }

    const isFromActiveGeneration = (): boolean => {
      if (!eventGenId) return true; // legacy / external event
      if (this.settledGenerationIds.has(eventGenId)) return false; // settled — stale
      if (!activeGenId) return true; // no active generation — accept
      return eventGenId === activeGenId;
    };

    switch (wsEvent.type) {
      case "conversation_created": {
        const { conversation_id } = wsEvent.data as { conversation_id: string };
        // Attach the UI ONLY when the user is still on the new-chat (null)
        // state — if they already switched to another conversation, a late
        // attach would hijack the view. The hub re-keys the execution
        // regardless (below).
        const convStore = useConversationStore.getState();
        const isTemporary = convStore.isTemporaryMode;
        const attachToView = convStore.currentConversationId === null;
        if (attachToView) {
          // `attachConversation` switches the id WITHOUT clearing anything
          // and marks the conversation hydrated — the live streaming
          // messages are authoritative, no DB reload may fire for this id.
          convStore.attachConversation(conversation_id);
          // Temporary chats stay out of the URL so a reload never restores
          // them as permanent saved chats.
          if (!isTemporary) {
            setUrlParam("id", conversation_id);
          }
        }
        // Dev-time integrity tracing (PRD §14 chat_created envelope).
        logChatIntegrity("chat_created", {
          chatId: conversation_id,
          attachedToView: attachToView,
          viewedChatId: useConversationStore.getState().currentConversationId,
        });
        // Associate persisted (sessionStorage) messages with the new
        // conversation ID for saved chats only (never persist temporary chats).
        if (typeof window !== "undefined" && !isTemporary) {
          window.sessionStorage.setItem("chat-store:conversationId", conversation_id);
        }
        // Update all messages that don't have a conversationId yet — in the
        // EXECUTION's store (where the live stream actually lives).
        this.store.getState().updateMessagesWhere(
          (msg) => !msg.conversationId,
          (msg) => ({ ...msg, conversationId: conversation_id }),
        );
        const migratedTodos = useResearchStore.getState().migrateTurn("default", conversation_id);
        if (migratedTodos.length > 0) {
          void persistTodos(conversation_id, migratedTodos).catch(() => {});
        }
        this.opts.onConversationCreated?.(conversation_id);
        break;
      }

      case "user_prompt": {
        if (!isFromActiveGeneration()) break;
        const { message_id } = wsEvent.data as { message_id: string };
        const tempUserId = this.currentUserMessageId;
        if (tempUserId && tempUserId !== message_id) {
          this.store.getState().replaceMessageId(tempUserId, message_id);
          this.currentUserMessageId = message_id;
        }
        break;
      }

      case "message_saved": {
        if (!isFromActiveGeneration()) break;
        const { message_id } = wsEvent.data as { message_id: string };
        const oldId = this.currentMessageId;
        if (oldId && oldId !== message_id) {
          // RELOAD-RESUME DEDUP (PRD §38): on background-turn resume the
          // store was seeded from the Dexie checkpoint, which ALREADY holds
          // a row with `message_id`. Renaming the fresh temp shell on top
          // of it would leave TWO rows sharing the id (an empty duplicate
          // bubble + deltas landing on the first match). Adopt the
          // checkpointed row instead and drop the shell.
          const exists = this.store.getState().messages.some((m) => m.id === message_id);
          if (exists) {
            this.store.getState().removeMessage(oldId);
          } else {
            this.store.getState().replaceMessageId(oldId, message_id);
          }
          this.currentMessageId = message_id;
        } else if (!oldId) {
          const messages = this.store.getState().messages;
          const lastTemp = [...messages]
            .reverse()
            .find((msg) => msg.role === "assistant" && !!msg.isTemporaryId);
          if (lastTemp && lastTemp.id !== message_id) {
            this.store.getState().replaceMessageId(lastTemp.id, message_id);
            this.currentMessageId = message_id;
          }
        }
        break;
      }

      case "model_request_start": {
        if (eventGenId && activeGenId && eventGenId !== activeGenId) {
          break; // stale event from a previous generation
        }
        const eventRoundRaw = (wsEvent.data as { round?: unknown }).round;
        const eventRound =
          typeof eventRoundRaw === "number" && eventRoundRaw >= 1 ? Math.floor(eventRoundRaw) : null;
        this.applyPendingReplayReset(eventRound ?? 1);
        const isNewGeneration =
          this.currentMessageId === null ||
          (Boolean(eventGenId) && (!activeGenId || activeGenId !== eventGenId));
        if (eventGenId && !activeGenId) {
          // Re-seed ONLY when this generation is genuinely new — a settled
          // generation was already rejected at the handler entry, so an
          // event here belongs to a LIVE turn (or a pre-turn warm-up).
          this.activeGenerationId = eventGenId;
        }
        if (isNewGeneration && this.currentMessageGeneration !== this.activeGenerationId) {
          this.activeRound = eventRound ?? 1;
        } else if (!isNewGeneration) {
          const roundChanged = eventRound !== null ? eventRound !== this.activeRound : true;
          if (roundChanged) {
            this.flush();
            const at = (wsEvent.data as { ts?: number }).ts;
            const endStamp = typeof at === "number" ? at : undefined;
            this.endActiveReasoning(this.activeRound, endStamp);
            this.endActiveRound(this.activeRound, endStamp);
            this.activeRound = eventRound ?? this.activeRound + 1;
          }
        }
        this.ensureMessageForActiveGeneration();
        // SERVED-MODEL BADGE (Auto Router): the runtime stamps the model that
        // serves THIS round onto the event (absent on legacy/background
        // emitters). Record it on the active assistant message so any badge
        // reading message.model_name shows the model that ACTUALLY served —
        // with the Auto Router this can differ round to round.
        const servedModel = (wsEvent.data as { model?: unknown }).model;
        if (typeof servedModel === "string" && servedModel && this.currentMessageId) {
          const messageId = this.currentMessageId;
          this.store.getState().updateMessage(messageId, (m) =>
            m.model_name === servedModel ? m : { ...m, model_name: servedModel },
          );
        }
        break;
      }

      case "text_delta": {
        if (!isFromActiveGeneration()) break;
        this.applyPendingReplayReset();
        if (this.currentMessageId) {
          const d = wsEvent.data as { index: number; content: string; ts?: number };
          // §8 PARSER-LAYER GUARD: whole-chunk internal lifecycle markers
          // (PROCESS & friends) never enter the text timeline. The
          // flush-time pass in flushTextBuffers catches markers split
          // across SSE chunks.
          const content = stripInternalMarkers(d.content ?? "");
          if (content) {
            this.eventSeq += 1;
            if (!this.textDeltaBuffer) this.textAt = typeof d.ts === "number" ? d.ts : Date.now();
            this.textDeltaBuffer += content;
            if (this.textDeltaHoldbackTimer) {
              clearTimeout(this.textDeltaHoldbackTimer);
              this.textDeltaHoldbackTimer = null;
            }
            if (!this.textDeltaTimer) {
              this.textDeltaTimer = setTimeout(() => {
                this.textDeltaTimer = null;
                if (this.textDeltaBuffer && this.currentMessageId) {
                  // §8 cadence pass: drop whole markers + hold back a
                  // trailing marker PREFIX (a marker split across chunks
                  // stays recognizable by the next pass).
                  const safeEnd = markerHoldbackIndex(this.textDeltaBuffer);
                  const safe = stripInternalMarkers(this.textDeltaBuffer.slice(0, safeEnd));
                  if (safe) {
                    this.store.getState().appendTextDelta(this.currentMessageId, safe, this.activeRound, this.textAt ?? undefined);
                  }
                  this.textDeltaBuffer = this.textDeltaBuffer.slice(safeEnd);
                  if (!this.textDeltaBuffer) {
                    this.textAt = null;
                  } else if (!this.textDeltaHoldbackTimer) {
                    // Never leave a held-back trailing prefix stranded when the
                    // stream pauses before a tool call: flush after 120ms if no
                    // follow-up text token completes a marker.
                    this.textDeltaHoldbackTimer = setTimeout(() => {
                      this.textDeltaHoldbackTimer = null;
                      if (this.textDeltaBuffer && this.currentMessageId) {
                        const tail = stripInternalMarkers(this.textDeltaBuffer);
                        if (tail) {
                          this.store.getState().appendTextDelta(this.currentMessageId, tail, this.activeRound, this.textAt ?? undefined);
                        }
                        this.textDeltaBuffer = "";
                        this.textAt = null;
                      }
                    }, 120);
                  }
                  this.openStreamGate();
                }
              }, this.gateDelayFor(32)); // ~120ms start-gate, then 32ms (~30fps)
            }
          }
        }
        break;
      }

      case "thinking_delta": {
        if (!isFromActiveGeneration()) break;
        this.applyPendingReplayReset();
        if (this.currentMessageId) {
          const d = wsEvent.data as { index: number; content: string; ts?: number };
          if (d.content) {
            if (!this.thinkingBuffer) this.thinkingAt = typeof d.ts === "number" ? d.ts : Date.now();
            this.thinkingBuffer += d.content;
            if (!this.thinkingTimer) {
              this.thinkingTimer = setTimeout(() => {
                if (this.thinkingBuffer && this.currentMessageId) {
                  this.store.getState().appendThinkingDelta(this.currentMessageId, this.thinkingBuffer, this.activeRound, this.thinkingAt ?? undefined);
                  this.thinkingBuffer = "";
                  this.thinkingAt = null;
                  this.openStreamGate();
                }
                this.thinkingTimer = null;
              }, this.gateDelayFor(32)); // ~300ms start-gate, then 32ms (~30fps). PERF: was 16ms (60 store writes/sec) — the thinking path re-copies the parts array + re-splits every sentence on each flush; 32ms halves that work with no visible difference (StreamingSentence paces its own letter reveal).
            }
          }
        }
        break;
      }

      case "reasoning_delta": {
        if (!isFromActiveGeneration()) break;
        this.applyPendingReplayReset();
        if (this.currentMessageId) {
          const d = wsEvent.data as { index: number; content: string; ts?: number };
          if (d.content) {
            if (!this.reasoningBuffer) this.reasoningAt = typeof d.ts === "number" ? d.ts : Date.now();
            this.reasoningBuffer += d.content;
            if (!this.reasoningTimer) {
              this.reasoningTimer = setTimeout(() => {
                if (this.reasoningBuffer && this.currentMessageId) {
                  this.store.getState().appendReasoningDelta(this.currentMessageId, this.reasoningBuffer, this.activeRound, this.reasoningAt ?? undefined);
                  this.reasoningBuffer = "";
                  this.reasoningAt = null;
                  this.openStreamGate();
                }
                this.reasoningTimer = null;
              }, this.gateDelayFor(32)); // PERF: was 16ms — see the thinking_delta note above.
            }
          }
        }
        break;
      }

      case "llm_started":
      case "llm_completed": {
        if (wsEvent.type === "llm_completed" && this.currentMessageId) {
          this.flush();
          const at = (wsEvent.data as { ts?: number }).ts;
          this.endActiveReasoning(this.activeRound, typeof at === "number" ? at : undefined);
        }
        this.store.getState().setRateLimitStatus(null);
        break;
      }

      case "rate_limited": {
        // TRANSIENT-FAILURE RECOVERY BANNER (PRD §16): the runtimes retry
        // transport/stream errors INDEFINITELY (2s→30s backoff) — this is
        // the "Recovering…" surface, never a fatal error. maxAttempts is
        // absent for uncapped retries; when present (legacy emitters) the
        // old "attempt X/Y" copy is kept.
        const d = wsEvent.data as {
          retryAfterMs?: number;
          attempt?: number;
          maxAttempts?: number;
          reason?: string;
        };
        const attempt = d.attempt ?? 1;
        const max = d.maxAttempts;
        const secs = Math.max(1, Math.round((d.retryAfterMs ?? 1000) / 1000));
        const text = max
          ? d.reason
            ? `Provider hiccup — retrying in ${secs}s (attempt ${attempt}/${max}): ${d.reason}`
            : `Provider hiccup — retrying automatically in ${secs}s… (attempt ${attempt}/${max})`
          : d.reason
            ? `Recovering — ${d.reason}. Retrying in ${secs}s (attempt ${attempt}, the task keeps running).`
            : `Recovering from a temporary stream error — retrying in ${secs}s (attempt ${attempt}, the task keeps running).`;
        this.store.getState().setRateLimitStatus(text);
        break;
      }

      case "tool_call_delta": {
        if (!isFromActiveGeneration()) break;
        if (this.currentMessageId) {
          // Flush any pending text/thinking/reasoning immediately as soon as
          // tool-call argument streaming starts so prose never freezes mid-sentence
          // while waiting for the finalized tool_call payload.
          if (this.textDeltaBuffer || this.thinkingBuffer || this.reasoningBuffer) {
            this.flushTextBuffers();
          }
          const data = wsEvent.data as {
            tool_calls?: Array<{
              index: number;
              id?: string;
              name?: string;
              arguments?: string;
            }>;
          };
          const toolCalls = data.tool_calls ?? [];
          for (const tc of toolCalls) {
            const existing = this.toolArgBuffer.get(tc.index);
            const isSameSlot =
              Boolean(existing) &&
              (!tc.id ||
                tc.id === existing!.id ||
                existing!.id.startsWith("pending-"));
            if (!isSameSlot) {
              this.toolArgBuffer.set(tc.index, {
                id: tc.id || `pending-${tc.index}`,
                name: tc.name || "",
                args: tc.arguments || "",
              });
            } else if (existing) {
              if (tc.id) existing.id = tc.id;
              if (tc.name) {
                if (!existing.name || tc.name.startsWith(existing.name)) {
                  existing.name = tc.name;
                } else if (!existing.name.startsWith(tc.name)) {
                  existing.name += tc.name;
                }
              }
              if (tc.arguments) existing.args += tc.arguments;
            }
          }
          if (!this.toolArgTimer) {
            this.toolArgTimer = setTimeout(() => {
              this.toolArgTimer = null;
              if (!this.currentMessageId) return;
              const msgs = this.store.getState().messages;
              const msg = msgs.find((m) => m.id === this.currentMessageId);
              if (!msg?.parts) return;

              for (const [index, buffered] of this.toolArgBuffer) {
                // Live arg fragments update the EXISTING placeholder part
                // (by part id — safe id swaps) — they never create cards
                // (only the tool_call event does, §18).
                const parts = msg.parts.filter(
                  (p) => p.type === "tool" && p.toolCall,
                ) as Array<import("@/types/chat").MessagePart & {
                  toolCall: import("@/types").ToolCall;
                }>;
                let target = parts.find((p) => p.toolCall.id === buffered.id);
                if (!target) {
                  target = parts.find((p) => p.toolCall.id === `pending-${index}`);
                }
                const realName = buffered.name && !buffered.name.startsWith("pending-")
                  ? buffered.name
                  : "";
                if (!target && realName) {
                  target = parts.find(
                    (p) =>
                      p.toolCall.name === realName &&
                      (p.toolCall.status === "pending" ||
                        (p.toolCall.args as { _streaming?: string })?._streaming !== undefined),
                  );
                }
                if (target && this.currentMessageId) {
                  const idSwap =
                    buffered.id &&
                    !buffered.id.startsWith("pending-") &&
                    target.toolCall.id.startsWith("pending-")
                      ? { id: buffered.id }
                      : {};
                  this.store.getState().updateToolCallPartByPart(
                    this.currentMessageId,
                    target.id,
                    {
                      args: { _streaming: buffered.args },
                      name: realName || target.toolCall.name,
                      ...idSwap,
                    },
                  );
                }
                // DO NOT create a new card here — only the tool_call event
                // (pre-emit or final) creates cards.
              }
            }, 16);
          }
        }
        break;
      }

      case "tool_call": {
        if (!isFromActiveGeneration()) break;
        this.applyPendingReplayReset();

        if (!this.currentMessageId) break;
        const data = wsEvent.data as {
          tool_name: string;
          args: Record<string, unknown>;
          tool_call_id: string;
          _preemit?: boolean;
          ts?: number;
          /** Task 2-d (additive): an explicit status for this update — the
           *  approval gate emits "awaiting_approval" to flip the card from
           *  running to the approval state without touching any other
           *  field. Absent → the pre-existing behavior. */
          status?: string;
        };
        const { tool_name, args, tool_call_id } = data;
        const isPreemit = !!data._preemit;
        const ts = typeof data.ts === "number" ? data.ts : undefined;
        // Execution states (PRD §9): an explicit status rides the event —
        // the approval gate's "awaiting_approval", a cancellation, a
        // timeout. Absent → the pre-existing behavior.
        const explicitStatus =
          data.status === "pending" ||
          data.status === "running" ||
          data.status === "awaiting_approval" ||
          data.status === "completed" ||
          data.status === "error" ||
          data.status === "cancelled" ||
          data.status === "timed_out"
            ? data.status
            : undefined;
        this.eventSeq += 1;

        // ── TIMELINE NORMALIZER + DEDUPLICATOR (§2/§6/§17) ─────────────
        // Raw provider events never reach the renderer directly. The
        // resolution decides EXACTLY ONE disposition for this call:
        // update the existing part (replay / pre-emit→final with same
        // id), adopt the pre-emit placeholder (provider id arrived after
        // pre-emit), or create the one new part. A second card can never
        // appear for the same underlying execution.

        // §20 BOUNDARY FLUSH: text/thinking that arrived BEFORE this tool
        // call occupies its timeline position first — the parts array
        // keeps true arrival order (text above this tool part).
        this.flushTextBuffers();

        const store = this.store.getState();
        const msg = store.messages.find((m) => m.id === this.currentMessageId);
        const toolParts = (msg?.parts ?? []).flatMap((p) =>
          p.type === "tool" && p.toolCall
            ? [{ partId: p.id, toolCall: p.toolCall }]
            : [],
        );

        const resolution = resolveToolCall({
          toolCallId: tool_call_id,
          toolName: tool_name,
          preemit: isPreemit,
          toolParts,
          preemitQueue: this.preemitPartIds,
        });

        // The pre-emit arg stream's buffered entry is spent once the final
        // call lands — a stale entry must not clobber the parsed args.
        if (!isPreemit) {
          for (const [idx, buffered] of this.toolArgBuffer) {
            if (
              buffered.name === tool_name ||
              buffered.id === tool_call_id ||
              buffered.id === `pending-${idx}`
            ) {
              this.toolArgBuffer.delete(idx);
              break;
            }
          }
        }

        if (resolution.action === "update") {
          const existing = toolParts.find((p) => p.toolCall.id === tool_call_id)!;
          if (!isPreemit) {
            this.preemitPartIds = this.preemitPartIds.filter((id) => id !== existing.partId);
          }
          const hasStreamingArgs =
            (existing.toolCall.args as { _streaming?: string } | undefined)?._streaming !== undefined;
          store.updateToolCallPart(this.currentMessageId, tool_call_id, {
            name: tool_name || existing.toolCall.name,
            args: !isPreemit ? args : (hasStreamingArgs ? existing.toolCall.args : args),
            status: explicitStatus ?? (isPreemit ? "pending" : "running"),
          });
          timelineDebug(
            `tool_call ${tool_call_id} (${tool_name || "?"}) → updated existing part${isPreemit ? " (pre-emit)" : ""}${explicitStatus ? ` [status: ${explicitStatus}]` : ""}`,
          );
          break;
        }

        if (resolution.action === "adopt") {
          this.preemitPartIds = this.preemitPartIds.filter((id) => id !== resolution.partId);
          store.updateToolCallPartByPart(this.currentMessageId, resolution.partId, {
            id: tool_call_id,
            name: tool_name,
            args,
            status: "running",
          });
          timelineDebug(
            `tool_call ${tool_call_id} (${tool_name || "?"}) → adopted placeholder part ${resolution.partId}`,
          );
          break;
        }

        const partId = store.addToolCallPart(
          this.currentMessageId,
          {
            id: tool_call_id,
            name: tool_name,
            args,
            status: explicitStatus ?? (isPreemit ? "pending" : "running"),
          },
          this.activeRound,
          ts,
        );
        if (isPreemit && partId) this.preemitPartIds.push(partId);
        timelineDebug(
          `tool_call ${tool_call_id} (${tool_name || "?"}) → created part ${partId}${isPreemit ? " (pre-emit placeholder)" : ""}`,
        );
        break;
      }

      case "tool_result": {
        if (!isFromActiveGeneration()) break;
        if (this.currentMessageId) {
          const { tool_call_id, content, ts, status } = wsEvent.data as {
            tool_call_id: string;
            content: string;
            ts?: number;
            /** PRD Part E §9: the honest outcome — an error/cancelled/
             *  timed_out result must never render as "completed". Absent
             *  (older runners) → the historical completed default. */
            status?: "completed" | "error" | "cancelled" | "timed_out";
          };
          this.eventSeq += 1;
          if (this.toolOutputBuffer.has(tool_call_id)) {
            const chunks = this.toolOutputBuffer.get(tool_call_id)!;
            if (chunks.stdout) this.store.getState().appendToolStreamingOutput(this.currentMessageId, tool_call_id, chunks.stdout, "stdout");
            if (chunks.stderr) this.store.getState().appendToolStreamingOutput(this.currentMessageId, tool_call_id, chunks.stderr, "stderr");
            this.toolOutputBuffer.delete(tool_call_id);
            if (this.toolOutputBuffer.size === 0 && this.toolOutputTimer) {
              clearTimeout(this.toolOutputTimer);
              this.toolOutputTimer = null;
            }
          }
          // §7: the result attaches to ITS tool call's existing part —
          // it never renders as an independent assistant message, and a
          // replayed result only re-writes the same part (idempotent).
          // HONEST DURATIONS: carry the runner's wall-clock `ts` (bg mode)
          // as endedAt — the store prefers it over Date.now() so a
          // replayed run settles each tool card with the time it ACTUALLY
          // finished in the sandbox, never the browser-return gap.
          this.store.getState().updateToolCallPart(this.currentMessageId, tool_call_id, {
            result: content,
            status: status ?? "completed",
            ...(typeof ts === "number" && ts > 0 ? { endedAt: ts } : {}),
          });
          timelineDebug(`tool_result ${tool_call_id} attached (${String(content).length} chars${status ? ` [${status}]` : ""})`);
        }
        // Broadcast a window event so other components (e.g. FileSidebar)
        // can auto-refresh when the agent mutates the workspace.
        try {
          const data = wsEvent.data as { tool_call_id?: string };
          const msgs = this.store.getState().messages;
          outer: for (let i = msgs.length - 1; i >= 0; i--) {
            const msg = msgs[i];
            if (!msg?.parts) continue;
            for (const p of msg.parts) {
              if (
                p.type === "tool" &&
                p.toolCall?.id === data.tool_call_id &&
                p.toolCall
              ) {
                window.dispatchEvent(
                  new CustomEvent("tool_result", {
                    detail: { tool_name: p.toolCall.name },
                  }),
                );
                break outer;
              }
            }
          }
        } catch {
          // ignore — best-effort event
        }
        break;
      }

      case "tool_output": {
        if (!isFromActiveGeneration()) break;
        if (this.currentMessageId) {
          const { tool_call_id, content, type } = wsEvent.data as {
            tool_call_id: string;
            content: string;
            type: "stdout" | "stderr";
          };
          const existing = this.toolOutputBuffer.get(tool_call_id) ?? { stdout: "", stderr: "" };
          if (type === "stdout") existing.stdout += content;
          else existing.stderr += content;
          this.toolOutputBuffer.set(tool_call_id, existing);
          if (!this.toolOutputTimer) {
            this.toolOutputTimer = setTimeout(() => {
              this.toolOutputTimer = null;
              if (!this.currentMessageId) return;
              for (const [tcId, chunks] of this.toolOutputBuffer) {
                if (chunks.stdout) this.store.getState().appendToolStreamingOutput(this.currentMessageId, tcId, chunks.stdout, "stdout");
                if (chunks.stderr) this.store.getState().appendToolStreamingOutput(this.currentMessageId, tcId, chunks.stderr, "stderr");
              }
              this.toolOutputBuffer.clear();
            }, 50);
          }
        }
        break;
      }

      case "round_retry": {
        if (!isFromActiveGeneration()) break;
        // IDEMPOTENT INGESTION (§17): the provider is about to RE-STREAM
        // this round. Drop the unflushed delta buffers (their content is
        // re-sent) and rewind everything the failed attempt already
        // flushed — partial text, thinking/reasoning, pre-emit tool
        // placeholders — so the retry can never duplicate content.
        for (const t of [this.textDeltaTimer, this.textDeltaHoldbackTimer, this.thinkingTimer, this.reasoningTimer]) {
          if (t) clearTimeout(t);
        }
        this.textDeltaTimer = this.textDeltaHoldbackTimer = this.thinkingTimer = this.reasoningTimer = null;
        this.textDeltaBuffer = "";
        this.textAt = null;
        this.thinkingBuffer = "";
        this.thinkingAt = null;
        this.reasoningBuffer = "";
        this.reasoningAt = null;
        const retryRoundRaw = (wsEvent.data as { round?: unknown }).round;
        const retryRound =
          typeof retryRoundRaw === "number" && retryRoundRaw >= 1
            ? Math.floor(retryRoundRaw)
            : this.activeRound;
        if (this.currentMessageId) {
          this.store.getState().rewindRoundParts(this.currentMessageId, retryRound);
          // Pre-emit placeholders of the rewound round are gone — drop
          // their part ids from the adoption queue.
          const msg = this.store
            .getState()
            .messages.find((m) => m.id === this.currentMessageId);
          const liveIds = new Set((msg?.parts ?? []).map((p) => p.id));
          this.preemitPartIds = this.preemitPartIds.filter((id) => liveIds.has(id));
        }
        timelineDebug(`round_retry round=${retryRound} → rewound streamed parts`);
        break;
      }

      // (AUTOMATIC CONTEXT COMPACTION REMOVED — user directive 2026-12-29.
      //  The compaction WSEvents no longer exist; PERSISTED "compaction"
      //  message parts from the retired feature still render through the
      //  timeline renderers, so history stays intact.)

      case "final_result": {
        if (!isFromActiveGeneration()) break;
        this.pendingReplayReset = false;
        this.flush();
        const endTs = this.lastEventTs ?? Date.now();
        this.endActiveReasoning(this.activeRound, endTs);
        this.endActiveRound(this.activeRound, endTs);
        // Interrupted executions settle honestly as cancelled (§9).
        this.settleInterruptedToolExecutions();
        if (this.currentMessageId) {
          const { output } = wsEvent.data as { output: string };
          const fr = this.store.getState().messages.find((m) => m.id === this.currentMessageId);
          if (output && fr && !fr.content && this.currentMessageId) {
            this.store.getState().appendTextDelta(this.currentMessageId, output, this.activeRound, endTs);
          }
          this.store.getState().updateMessage(this.currentMessageId, (msg) => ({
            ...msg,
            isStreaming: false,
            isHydrating: false,
            parts: msg.parts?.map((p) =>
              (p.type === "thinking" || p.type === "reasoning") && p.reasoningEndedAt === undefined
                ? { ...p, reasoningEndedAt: endTs }
                : p,
            ),
          }));
        }
        this.store.getState().setProcessing(false);
        this.currentGroupId = null;
        break;
      }

      case "error": {
        if (!isFromActiveGeneration()) break;
        // SETTLED-GENERATION MARK (PRD §2): a failed turn terminates its
        // generation just like a completed one — late events are stale.
        if (activeGenId) this.settledGenerationIds.add(activeGenId);
        if (eventGenId) this.settledGenerationIds.add(eventGenId);
        this.pendingReplayReset = false;
        this.store.getState().setRateLimitStatus(null);
        this.flush();
        // HONEST DURATIONS: same as `complete` — the runner's last `ts`
        // (when present) is when the work actually stopped.
        this.endActiveRound(this.activeRound, this.lastEventTs ?? undefined);
        // A failed turn never leaves phantom running executions (§9).
        this.settleInterruptedToolExecutions();
        // "Worked {time} · Failed" — the work done before the failure stays
        // inspectable in the collapsed panel (PRD §22).
        this.stampGeneration({ failed: true });
        this.lastEventTs = null;
        this.runnerFirstTs = null;
        // IN-APP ERROR LOG: mirror the surfaced chat error into the Logs
        // store so the full trail (LLM body, self-heal steps, retries) is
        // one click away.
        logError("chat", (wsEvent.data as { message?: string })?.message || "Unknown chat error");
        if (this.currentMessageId) {
          const id = this.currentMessageId;
          const { message } = wsEvent.data as { message: string };
          const errText = `\n\n❌ Error: ${message || "Unknown error"}\n\n_Full details in the Logs panel — click the 🐛 button (bottom-left) or the Logs icon in the top bar._`;
          const cur = this.store.getState().messages.find((m) => m.id === id);
          if (cur?.parts) {
            this.store.getState().appendTextDelta(id, errText, this.activeRound);
          } else {
            this.store.getState().updateMessage(id, (msg) => ({ ...msg, content: msg.content + errText }));
          }
          const errEndTs = this.lastEventTs ?? Date.now();
          this.store.getState().updateMessage(id, (msg) => ({
            ...msg,
            isStreaming: false,
            isHydrating: false,
            parts: msg.parts?.map((p) =>
              (p.type === "thinking" || p.type === "reasoning") && p.reasoningEndedAt === undefined
                ? { ...p, reasoningEndedAt: errEndTs }
                : p,
            ),
          }));
        } else {
          const { message } = wsEvent.data as { message: string };
          const errText = `❌ Error: ${message || "Unknown error"}`;
          const id = this.createNewMessage(errText);
          this.store.getState().updateMessage(id, (msg) => ({ ...msg, isStreaming: false }));
        }
        this.store.getState().setProcessing(false);
        this.activeGenerationId = null;
        this.currentMessageId = null;
        // SEMANTIC SEARCH INDEX (Task 2-b): failed turns still checkpointed —
        // schedule the debounced re-index so the partial work stays
        // searchable. Fire-and-forget, never blocks anything.
        scheduleSearchIndexingFor(this.opts.getConversationId());
        this.opts.onTurnEnd?.("failed");
        break;
      }

      case "ask_user": {
        const { questions } = wsEvent.data as {
          questions: { question: string; options: string[]; allow_custom: boolean }[];
        };
        this.store.getState().setPendingQuestions(
          (questions ?? []).map((q) => ({
            question: q.question,
            options: q.options ?? [],
            allowCustom: q.allow_custom,
          })),
        );
        break;
      }

      case "approval_request": {
        // HITL APPROVAL GATE (Task 2-d / PRD §13): a gate opened somewhere in
        // THIS execution (foreground runtime, a subagent, or a bridged
        // background tool). Route the payload into the live pending-approvals
        // store so the chat card / queue can render it. NOT generation-guarded
        // (subagent + bridge approvals legitimately carry no generation id,
        // and the store upsert is idempotent with the gate's own publish).
        {
          const data = wsEvent.data as {
            approval_id?: string;
            tool_name?: string;
            operation_type?: string;
            operation_parameters?: Record<string, unknown>;
            risk_note?: string | null;
            expires_at?: string | null;
            tool_call_id?: string;
          };
          if (data && typeof data.approval_id === "string" && data.approval_id) {
            usePendingApprovals.getState().upsert({
              approval_id: data.approval_id,
              tool_call_id: data.tool_call_id ?? null,
              tool_name: typeof data.tool_name === "string" ? data.tool_name : "unknown",
              operation_type:
                typeof data.operation_type === "string" ? data.operation_type : "Approval required",
              operation_parameters:
                data.operation_parameters && typeof data.operation_parameters === "object"
                  ? data.operation_parameters
                  : {},
              risk_note: typeof data.risk_note === "string" ? data.risk_note : null,
              expires_at: typeof data.expires_at === "string" ? data.expires_at : null,
              project_id: null,
              conversation_id: this.opts.getConversationId() ?? "",
              source: "chat",
              opened_at: Date.now(),
            });
          }
        }
        break;
      }

      case "tool_confirm_request": {
        // UNIVERSAL ASK-BEFORE-EXECUTE GATE (PRD "Universal Ask User Field
        // for All Tools"): a gate opened somewhere in THIS execution. Route
        // the payload into the live pending-tool-confirms store so the
        // argument-editor cards can render. NOT generation-guarded
        // (subagent + bridge confirms legitimately carry no generation id,
        // and the store upsert is idempotent with the gate's own publish).
        {
          const data = wsEvent.data as {
            confirm_id?: string;
            tool_call_id?: string | null;
            tool_name?: string;
            description?: string;
            original_args?: Record<string, unknown>;
            args_schema?: Record<string, unknown> | null;
            reason?: "ai_flag" | "user_mode";
            source?: "chat" | "subagent" | "bridge";
          };
          if (data && typeof data.confirm_id === "string" && data.confirm_id) {
            usePendingToolConfirms.getState().upsert({
              confirm_id: data.confirm_id,
              tool_call_id: data.tool_call_id ?? null,
              tool_name: typeof data.tool_name === "string" ? data.tool_name : "unknown",
              description: typeof data.description === "string" ? data.description : "",
              original_args:
                data.original_args && typeof data.original_args === "object" ? data.original_args : {},
              args_schema:
                data.args_schema && typeof data.args_schema === "object" ? data.args_schema : null,
              conversation_id: this.opts.getConversationId() ?? "",
              source: data.source === "subagent" || data.source === "bridge" ? data.source : "chat",
              reason: data.reason === "user_mode" ? "user_mode" : "ai_flag",
              opened_at: Date.now(),
            });
          }
        }
        break;
      }

      case "media_generation_confirm": {
        // media_generation tool ⇄ chat UI — surface the two-step generation
        // confirmation (prompt prep → final confirm). The tool BLOCKS on a
        // window CustomEvent; the dialog (mounted near the composer, like
        // QuestionPrompt) dispatches it. Abort/turn-end resolves as cancel.
        const payload = wsEvent.data as import("@/lib/pollinations/types").ConfirmRequestPayload;
        if (payload && typeof payload === "object" && payload.requestId) {
          void import("@/lib/pollinations/store").then(({ usePollinationsStore }) => {
            usePollinationsStore.getState().setPendingConfirmation(payload);
          });
        }
        break;
      }

      case "todo_event": {
        // ONE TODO PIPELINE (2026-11-14 directive: "it's all todos, not a
        // separate plan thing"): every todo_event — new shape (title +
        // 4 statuses from manage_todo/show_todo) OR legacy backend shape
        // (content/active_form + pending/in_progress/completed/blocked) —
        // lands in the SAME agentTodos bucket that the Todos dock above
        // the composer and the TodoPreview tables read. There is no second
        // "plan" data path anymore.
        const { all_todos } = wsEvent.data as {
          event_type: string;
          todo: ResearchTodo | null;
          all_todos?: ResearchTodo[] | null;
        };
        if (!Array.isArray(all_todos)) break;

        const turnId = this.opts.getConversationId() || "default";
        const isNewShape = (all_todos as unknown[]).some(
          (t) => t && typeof t === "object" && "title" in (t as Record<string, unknown>),
        );

        let todos: Todo[];
        if (isNewShape) {
          todos = (all_todos as unknown as Array<Record<string, unknown>>)
            .filter((t) => t && typeof t === "object" && (t.title || t.content))
            .map((t) => {
              const rawStatus = typeof t.status === "string" ? t.status : "not_planned";
              const status: Todo["status"] =
                rawStatus === "in_progress" || rawStatus === "done" || rawStatus === "not_done"
                  ? rawStatus
                  : "not_planned";
              const nowMs = Date.now();
              return {
                id: String(t.id ?? ""),
                title: String(t.title ?? t.content ?? "Task"),
                ...(typeof t.description === "string" && t.description ? { description: t.description } : {}),
                status,
                createdAt: typeof t.createdAt === "number" ? t.createdAt : nowMs,
                updatedAt: typeof t.updatedAt === "number" ? t.updatedAt : nowMs,
              };
            });
        } else {
          // Legacy shape → mapped onto the Todo contract (statuses folded
          // onto the 4 user-facing ones; subtask/dependency fields dropped).
          todos = (all_todos as ResearchTodo[])
            .filter((t) => t && typeof t === "object" && (t.content || t.active_form))
            .map((t) => ({
              id: t.id,
              title: t.content || t.active_form || "Task",
              status:
                t.status === "completed"
                  ? ("done" as const)
                  : t.status === "in_progress"
                    ? ("in_progress" as const)
                    : t.status === "blocked"
                      ? ("not_done" as const)
                      : ("not_planned" as const),
              createdAt: Date.now(),
              updatedAt: Date.now(),
            }));
        }

        useResearchStore.getState().setAgentTodos(turnId, todos);
        if (turnId !== "default") {
          void persistTodos(turnId, todos).catch(() => {});
        }
        break;
      }

      case "execution_state": {
        // EXECUTION-STATE MACHINE MIRROR (Unified Execution PRD §4): the
        // runtime's granular phase transitions, forwarded to the hub so
        // frontend and backend share ONE state machine. Pure mirror —
        // never mutates the streaming message, never gates on the
        // generation (a late terminal mirror after complete is a no-op).
        const es = wsEvent.data as { state?: ExecutionPhaseState; detail?: string };
        if (es && typeof es.state === "string") {
          const state = es.state as ExecutionPhaseState;
          this.lastExecutionState = state;
          this.opts.onExecutionState?.(
            state,
            typeof es.detail === "string" ? es.detail : undefined,
          );
        }
        break;
      }

      case "complete": {
        this.store.getState().setRateLimitStatus(null);
        if (!isFromActiveGeneration()) break;
        // SETTLED-GENERATION MARK (PRD §2): the turn for the active
        // generation terminated cleanly — every subsequent event carrying
        // this id is stale and must be dropped at the handler entry.
        // (Marked AFTER the guard above so this terminal event can never
        // reject itself.)
        if (activeGenId) this.settledGenerationIds.add(activeGenId);
        if (eventGenId) this.settledGenerationIds.add(eventGenId);
        this.pendingReplayReset = false;
        this.flush();
        // HONEST DURATIONS: end the round at the runner's last wall-clock
        // stamp when the stream carried one (bg replay) — not at receive
        // time — so no away-gap leaks into the timeline stamps.
        const endTs = this.lastEventTs ?? Date.now();
        this.endActiveRound(this.activeRound, endTs);
        // Interrupted executions settle honestly as cancelled (§9) — a
        // completed turn whose tools all landed is a no-op here.
        this.settleInterruptedToolExecutions();
        if (this.currentMessageId) {
          this.store.getState().updateMessage(this.currentMessageId, (m) => ({
            ...m,
            isStreaming: false,
            isHydrating: false,
            parts: m.parts?.map((p) =>
              (p.type === "thinking" || p.type === "reasoning") && p.reasoningEndedAt === undefined
                ? { ...p, reasoningEndedAt: endTs }
                : p,
            ),
          }));
        }
        // Settled — the whole generation collapses into "Worked {time}".
        this.stampGeneration({});
        this.store.getState().setProcessing(false);
        this.currentMessageId = null;
        this.activeGenerationId = null;
        this.currentMessageGeneration = null;
        this.turnStartedAt = null;
        this.lastEventTs = null;
        this.runnerFirstTs = null;
        // SEMANTIC SEARCH INDEX (Task 2-b): the turn's final Dexie saves have
        // landed (message_saved precedes complete) — schedule the debounced
        // conversation re-index + best-effort embedding pass. Fire-and-forget
        // (dynamic import, error-swallowing) — NEVER blocks the UI/stream.
        scheduleSearchIndexingFor(this.opts.getConversationId());
        this.opts.onTurnEnd?.("completed");
        break;
      }
    }
  };
}

export type { ChatMessage };
