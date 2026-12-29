import {
  acquireJobLock,
  isCancellationRequested,
  jobPayloadKey,
  loadCheckpoint,
  releaseJobLock,
  saveCheckpoint,
} from "./checkpoint-manager";
import { checkpointAndEnqueueContinuation, shouldContinueInNextSlice } from "./continuation";
import { pushToHuggingFaceSnapshot, restoreFromHuggingFaceIfNeeded } from "./hf-sync";
import { appendJobEvents, getJobEvents, getJobRecord, saveJobRecord, transitionJobStatus } from "./job-manager";
import type {
  QueueJobMessage,
  WorkerCheckpoint,
  WorkerEnv,
  WorkerJobRecord,
  WorkerJobSubmission,
  WorkerToolRecord,
} from "./types";
import { executeWorkerTool, WORKER_TOOL_DEFINITIONS } from "./workspace-tools";

interface ChatCompletionChoice {
  message?: {
    role?: string;
    content?: string | null;
    reasoning?: string;
    reasoning_content?: string;
    tool_calls?: Array<{
      id: string;
      type?: string;
      function: { name: string; arguments?: string };
    }>;
  };
  /** "stop" | "tool_calls" | "length" | provider-specific. NULL/absent on
   * a response whose stream DIED before the provider signalled the end —
   * the truncation detector below depends on it. */
  finish_reason?: string | null;
}

interface ChatCompletionResponse {
  choices?: ChatCompletionChoice[];
  error?: { message?: string };
}

/**
 * The anonymous Kilo gateway — the run's LAST-RUNG model fallback. The
 * reported 2026-12-25 failure: the user's provider (NVIDIA NIM,
 * moonshotai/kimi-k3.1-pro) aborted every call at the old 90s timeout and
 * the job died after 4 queue retries with NOTHING to show. The user's ask:
 * "use kilo code anonymous ai api" — when the user's own provider can't
 * be reached, the run must still work. Anonymous :free models serve
 * OpenAI-compatible tool-calling completions with no Authorization header
 * (verified live from a deployed Worker 2026-12-25).
 */
const KILO_ANON_CHAT_URL = "https://ai-gateway.kilo.ai/api/v1/chat/completions";
const KILO_ANON_MODELS: readonly string[] = [
  "kilo-auto/free",
  "nvidia/nemotron-3.5-super-vl:free",
  "scaledown/toolcall:free",
];

/** Per-call model timeout. The old 90s AbortSignal killed legitimate
 *  long-form generations (big reasoning models + tool schemas exceed it
 *  non-streaming); 5 minutes fits the 10-minute slice budget with room
 *  for the tool phase. */
const MODEL_CALL_TIMEOUT_MS = 300_000;
/** Hard per-tool execution cap. Above the longest legitimate single tool
 * (a 15-min terminal command) but FINITE — a hung E2B WS/filesystem
 * operation must become an honest timeout error instead of a forever
 * spinner. */
const TOOL_EXECUTION_CAP_MS = 16 * 60_000;
/** Total ladder budget across ALL rungs in one slice — keeps a queue
 *  delivery (user models + Kilo fallbacks) inside the consumer's
 *  wall-clock limit; the slice checkpoint system re-enqueues the rest. */
const MODEL_LADDER_BUDGET_MS = 480_000;

async function callModel(
  submission: WorkerJobSubmission,
  messages: Array<Record<string, unknown>>,
  note?: (message: string) => Promise<void>,
  /** Ladder override (used by the streaming path's per-rung non-streaming
   * fallback): call EXACTLY this rung, no ladder. */
  onlyRung?: { url: string; key: string; model: string; anon: boolean },
): Promise<ChatCompletionResponse> {
  const models = [submission.provider.model, ...(submission.provider.fallbackModels ?? [])].filter(Boolean);
  // The ladder: the user's own models first, then the anonymous Kilo
  // gateway so a dead/misconfigured/slow provider can never end the run
  // by itself.
  const rungs: Array<{ url: string; key: string; model: string; anon: boolean }> = onlyRung
    ? [onlyRung]
    : [
        ...models.map((model) => ({
          url: submission.provider.chatUrl,
          key: submission.provider.apiKey?.trim() ?? "",
          model,
          anon: false,
        })),
        ...KILO_ANON_MODELS.map((model) => ({ url: KILO_ANON_CHAT_URL, key: "", model, anon: true })),
      ];

  let lastError = "Model request failed";
  const ladderStartedAt = Date.now();
  for (const rung of rungs) {
    if (Date.now() - ladderStartedAt > MODEL_LADDER_BUDGET_MS) {
      throw new Error(
        `${lastError} (model ladder budget of ${MODEL_LADDER_BUDGET_MS / 1000}s exhausted)`,
      );
    }
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (rung.key) headers.authorization = `Bearer ${rung.key}`;

    const body: Record<string, unknown> = {
      model: rung.model,
      messages,
      stream: false,
      temperature: submission.provider.temperature ?? 0.4,
    };
    if (submission.toolsEnabled !== false) {
      body.tools = WORKER_TOOL_DEFINITIONS;
      body.tool_choice = "auto";
    }

    if (rung.anon) {
      await note?.(
        `Provider fallback: using the free anonymous Kilo gateway (${rung.model})`,
      ).catch(() => {});
    }

    try {
      const res = await fetch(rung.url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(MODEL_CALL_TIMEOUT_MS),
      });

      if (res.ok) {
        return (await res.json()) as ChatCompletionResponse;
      }

      const text = await res.text().catch(() => "");
      lastError = `Provider returned ${res.status}: ${text.slice(0, 240)}`;
      // Every rung is tried — a 401/400 on the user's provider now falls
      // through to the anonymous gateway instead of ending the run.
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  throw new Error(lastError);
}

// ── TRUE STREAMING GENERATION (2026-12-26 PRD: real-time AI streaming) ────

/**
 * The measured root cause of "minutes of work appear at once": callModel
 * sent `stream: false`, so the Worker sat SILENT for the entire generation
 * (often 30-120s), then dumped one thinking_delta (whole reasoning), one
 * text_delta (whole text) and every tool_call back-to-back. The client was
 * already fully streaming-capable — the pipeline is now incremental at
 * every stage:
 *
 *   provider SSE chunk → Worker event (≤120ms coalesced) → Durable Object
 *   → long-poll bridge → browser SSE → event processor → UI
 *
 * Coalescing (one appendJobEvents per ~120ms window, NOT per token) keeps
 * the event log sane — a 20s generation produces ~160 events, not ~1500 —
 * while staying far below human-perceptible latency.
 */
const STREAM_COALESCE_MS = 120;
const STREAM_COALESCE_MAX_EVENTS = 12;

/** Streaming delta accumulation — one flush per coalescing window. */
export class StreamEventCoalescer {
  private pending: Array<{ type: string; data: Record<string, unknown> }> = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private flushPromise: Promise<void> | null = null;
  /** Did THIS round already forward anything to the client? A mid-stream
   * failure after emitted content must be followed by a round_retry
   * (client rewind) before any further rung output — otherwise the
   * partial attempt's text would duplicate in the bubble. */
  private roundEmitted = false;
  private roundEmittedThinking = false;
  private roundEmittedText = false;

  constructor(
    private readonly env: WorkerEnv,
    private readonly job: WorkerJobRecord,
  ) {}

  /** True once anything was forwarded for the current round. */
  get hasEmitted(): boolean {
    return this.roundEmitted;
  }

  /** Did the stream already forward THINKING for this round? (A completed
   * non-streaming fallback must not double-emit what already streamed.) */
  get emittedThinking(): boolean {
    return this.roundEmittedThinking;
  }

  /** Did the stream already forward TEXT for this round? */
  get emittedText(): boolean {
    return this.roundEmittedText;
  }

  /** New round: a failure after this point rewinds only the new round. */
  resetRound(): void {
    this.roundEmitted = false;
    this.roundEmittedThinking = false;
    this.roundEmittedText = false;
  }

  push(type: string, data: Record<string, unknown>): void {
    this.roundEmitted = true;
    if (type === "thinking_delta") this.roundEmittedThinking = true;
    if (type === "text_delta") this.roundEmittedText = true;
    // EVERY delta enters `pending` — the timer only controls WHEN the
    // window flushes. (The live E2E caught the first version of this
    // dropping every delta after the first of each 120ms window: a
    // 1152-char answer streamed only 287 chars of text_delta events.)
    this.pending.push({ type, data });
    // FIRST-TOKEN FLUSH (PRD §7): a round's OPENING delta forwards
    // immediately — time-to-first-token dominates perceived latency, so
    // the first event of a round never waits out the coalescing window.
    // The comment above said "~120ms" while the code waited up to 250ms;
    // the first-token case is now exempt entirely and the window itself
    // is tightened to match the documented cadence.
    const isFirstOfRound =
      !this.timer &&
      (type === "thinking_delta" || type === "text_delta") &&
      this.pending.length === 1;
    if (isFirstOfRound) {
      void this.flush();
      return;
    }
    // Early flush: a dense burst (fast token stream) must not sit in the
    // window — flush the moment the batch grows past the bound.
    if (this.pending.length >= STREAM_COALESCE_MAX_EVENTS) {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      void this.flush();
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush();
      }, STREAM_COALESCE_MS);
    }
  }

  /**
   * Boundary flush (before tool execution / at round end). MUST await any
   * in-flight window flush first — otherwise the tool events appended
   * right after this call could reach the Durable Object BEFORE the
   * deltas they chronologically follow, reordering the event log's seq
   * numbers (the timeline would show text below a tool that came after).
   */
  async flush(): Promise<void> {
    if (this.flushPromise) {
      await this.flushPromise;
      if (this.pending.length === 0 && !this.timer) return;
    }
    const p = (async () => {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      if (this.pending.length > 0) {
        const batch = this.pending;
        this.pending = [];
        await appendJobEvents(this.env, this.job, batch);
      }
    })();
    this.flushPromise = p;
    try {
      await p;
    } finally {
      if (this.flushPromise === p) this.flushPromise = null;
    }
  }
}

interface StreamedToolCall {
  index: number;
  id: string;
  name: string;
  arguments: string;
}

interface StreamedGeneration {
  content: string;
  reasoning: string;
  toolCalls: StreamedToolCall[];
  emittedAny: boolean;
  /** The provider's terminal signal for this turn: a chunk carrying
   * `finish_reason` (OpenAI-compatible) or the `[DONE]` sentinel. NULL when
   * the connection ended WITHOUT one — a mid-stream death (proxy timeout,
   * stalled upstream) that must NEVER be treated as a completed response. */
  finishReason: string | null;
}

/** Iterate an SSE byte stream: yields parsed `data:` payloads as they
 * arrive (each SSE event as soon as its terminating blank line lands). */
async function* sseDataChunks(res: Response): AsyncGenerator<string> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const separator = /\r?\n\r?\n/;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let match = buffer.match(separator);
      while (match && match.index !== undefined) {
        const raw = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const dataLines = raw
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart());
        if (dataLines.length > 0) yield dataLines.join("\n");
        match = buffer.match(separator);
      }
    }
    // Trailing event without a blank line terminator (some gateways).
    const dataLines = buffer
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart());
    if (dataLines.length > 0) yield dataLines.join("\n");
  } finally {
    reader.releaseLock();
  }
}

/**
 * Stream ONE provider rung, forwarding thinking / text / tool-call events
 * as they arrive. Returns the assembled completion (the round loop's
 * state handling stays unchanged) plus whether any event was emitted
 * (a mid-stream failure after emitted content requires a client rewind).
 */
export async function streamOneRung(
  rung: { url: string; key: string; model: string; anon: boolean },
  submission: WorkerJobSubmission,
  messages: Array<Record<string, unknown>>,
  round: number,
  coalescer: StreamEventCoalescer,
): Promise<StreamedGeneration> {
  // `accept: text/event-stream` — some OpenAI-compatible gateways decide the
  // response shape from the Accept header and answered a stream:true request
  // with a whole JSON completion (the "full response at once, not even
  // streamed" report). Declaring the accepted content-type removes the
  // ambiguity; streaming-capable gateways were unaffected either way.
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "text/event-stream",
  };
  if (rung.key) headers.authorization = `Bearer ${rung.key}`;
  const body: Record<string, unknown> = {
    model: rung.model,
    messages,
    stream: true,
    temperature: submission.provider.temperature ?? 0.4,
  };
  if (submission.toolsEnabled !== false) {
    body.tools = WORKER_TOOL_DEFINITIONS;
    body.tool_choice = "auto";
  }

  const res = await fetch(rung.url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(MODEL_CALL_TIMEOUT_MS),
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    throw new Error(`Provider returned ${res.status}: ${text.slice(0, 240)}`);
  }
  if (res.headers.get("content-type")?.includes("application/json")) {
    // A JSON body on a streaming request = the gateway ignored stream:true
    // (returned the full completion at once). Consume it whole — still
    // correct, just not incremental.
    const completion = (await res.json()) as ChatCompletionResponse;
    const choice = completion.choices?.[0]?.message;
    const gen: StreamedGeneration = {
      content: choice?.content ?? "",
      reasoning: choice?.reasoning_content ?? choice?.reasoning ?? "",
      toolCalls: (choice?.tool_calls ?? []).map((tc, i) => ({
        index: i,
        id: tc.id || `tc_${round}_${i}`,
        name: tc.function.name,
        arguments: tc.function.arguments ?? "",
      })),
      emittedAny: false,
      finishReason: completion.choices?.[0]?.finish_reason ?? "stop",
    };
    if (gen.reasoning) {
      coalescer.push("thinking_delta", { round, delta: gen.reasoning });
      gen.emittedAny = true;
    }
    if (gen.content) {
      coalescer.push("text_delta", { round, text: gen.content });
      gen.emittedAny = true;
    }
    for (const tc of gen.toolCalls) {
      coalescer.push("tool_call", { id: tc.id, name: tc.name, args: {}, round });
      gen.emittedAny = true;
    }
    return gen;
  }

  const gen: StreamedGeneration = { content: "", reasoning: "", toolCalls: [], emittedAny: false, finishReason: null };
  const toolByIndex = new Map<number, StreamedToolCall>();
  const seenToolIndexes = new Set<number>();
  let chunkCount = 0;

  for await (const data of sseDataChunks(res)) {
    if (data.trim() === "[DONE]") {
      gen.finishReason = gen.finishReason ?? "stop";
      break;
    }
    let parsed: {
      choices?: Array<{
        delta?: {
          content?: string | null;
          reasoning?: string | null;
          reasoning_content?: string | null;
          tool_calls?: Array<{
            index?: number;
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
        finish_reason?: string | null;
      }>;
      error?: { message?: string };
    };
    try {
      parsed = JSON.parse(data);
    } catch {
      continue; // keep-alive / non-JSON noise
    }
    if (parsed.error?.message) throw new Error(parsed.error.message);
    const choice0 = parsed.choices?.[0];
    if (choice0?.finish_reason) {
      // The provider's explicit end-of-turn signal — without it a closed
      // connection is indistinguishable from a TRUNCATED response.
      gen.finishReason = choice0.finish_reason;
    }
    const delta = choice0?.delta;
    if (!delta) continue;
    chunkCount += 1;

    const reasoningChunk = delta.reasoning_content ?? delta.reasoning ?? "";
    if (reasoningChunk) {
      gen.reasoning += reasoningChunk;
      coalescer.push("thinking_delta", { round, delta: reasoningChunk });
      gen.emittedAny = true;
    }
    if (delta.content) {
      gen.content += delta.content;
      coalescer.push("text_delta", { round, text: delta.content });
      gen.emittedAny = true;
    }
    for (const tc of delta.tool_calls ?? []) {
      const idx = tc.index ?? 0;
      let acc = toolByIndex.get(idx);
      if (!acc) {
        acc = { index: idx, id: "", name: "", arguments: "" };
        toolByIndex.set(idx, acc);
      }
      if (tc.id) acc.id = tc.id;
      // REPEAT-NAME GUARD: some OpenAI-compatible providers resend the
      // FULL function name on every argument fragment — naive
      // concatenation produced "create_filecreate_file…" and the call
      // dispatched as an unknown tool. A legitimate name fragment is
      // never identical to the already-accumulated whole name.
      if (tc.function?.name && !acc.name.endsWith(tc.function.name)) {
        acc.name += tc.function.name;
      }
      if (tc.function?.arguments) acc.arguments += tc.function.arguments;
      // Deterministic fallback id (matching the assembled completion's
      // `tc_${round}_${index}`) so the first-seen card, the argument
      // stream and the final tool_call all resolve to ONE card even when
      // the gateway sends no tool_call ids.
      if (!acc.id) acc.id = `tc_${round}_${idx}`;
      // The card appears the moment the call is first seen — arguments
      // still streaming — never only when the tool finishes executing.
      if (!seenToolIndexes.has(idx) && (tc.id || acc.name)) {
        seenToolIndexes.add(idx);
        coalescer.push("tool_call", { id: acc.id, name: acc.name, args: {}, round });
      }
      coalescer.push("tool_call_delta", {
        round,
        index: idx,
        id: acc.id || undefined,
        name: acc.name || undefined,
        arguments: tc.function?.arguments ?? "",
      });
      gen.emittedAny = true;
    }
  }

  if (chunkCount === 0) {
    throw new Error("Provider stream closed without any SSE data");
  }
  gen.toolCalls = [...toolByIndex.values()].filter((tc) => tc.id || tc.name);

  // ── TRUNCATION DETECTION (the "thinking streams, tool call never
  // executes, agent silently stops" root cause): a connection that dies
  // mid-generation closes the body WITHOUT finish_reason and WITHOUT
  // [DONE]. The old code returned whatever had accumulated — a
  // thinking-only stream whose tool-call chunks were lost came back as a
  // COMPLETE response with zero tool calls, the round loop marked the
  // task COMPLETED, and the intended create_file vanished with no error
  // and no retry. A turn without the provider's terminal signal is a
  // TRUNCATED stream: fail it, so the rung ladder rewinds this round
  // (round_retry → the client's §17 idempotence path) and the next rung
  // regenerates it.
  if (!gen.finishReason) {
    const err = new Error(
      `Provider stream ended without a finish signal (truncated mid-response after ${chunkCount} chunks)`,
    );
    // Tagged: the ladder retries THIS rung non-streaming even though the
    // round had already streamed partial content (the round_retry rewind
    // discards it client-side) — regenerating on the SAME model keeps
    // continuity instead of falling through to a different rung.
    (err as Error & { truncated?: boolean }).truncated = true;
    throw err;
  }
  // The provider SAID tool_calls but no complete call survived the stream
  // (fragments lost between chunks) — dispatching nothing would end the
  // turn as a phantom "final answer"; retrying regenerates the calls.
  if (gen.finishReason === "tool_calls" && gen.toolCalls.length === 0) {
    throw new Error("Provider signalled tool_calls but no complete tool call arrived (stream fragments lost)");
  }
  // tool_calls was signalled — every accumulated argument buffer must be
  // COMPLETE JSON. A lost fragment leaves half an object; dispatching it
  // blind executed the tool with dropped/empty arguments.
  if (gen.finishReason === "tool_calls") {
    for (const tc of gen.toolCalls) {
      const raw = tc.arguments.trim();
      if (!raw) continue; // empty args is a valid call (no-arg tools)
      try {
        JSON.parse(raw);
      } catch {
        const err = new Error(
          `Tool "${tc.name}" arguments arrived incomplete (unparsable JSON — stream fragments lost)`,
        );
        (err as Error & { truncated?: boolean }).truncated = true;
        throw err;
      }
    }
  }
  return gen;
}

/**
 * Streaming model call with the same ladder semantics as callModel. Per
 * rung: stream; if it fails BEFORE any event was forwarded, retry the rung
 * NON-streaming (some gateways ship broken SSE); if it fails AFTER partial
 * content, emit a round_retry (the client rewinds the round's partial
 * parts — the same §17 idempotence contract the in-app runtime uses) and
 * continue to the next rung.
 */
async function callModelStreamed(
  submission: WorkerJobSubmission,
  messages: Array<Record<string, unknown>>,
  round: number,
  coalescer: StreamEventCoalescer,
  note?: (message: string) => Promise<void>,
): Promise<ChatCompletionResponse> {
  const models = [submission.provider.model, ...(submission.provider.fallbackModels ?? [])].filter(Boolean);
  const rungs: Array<{ url: string; key: string; model: string; anon: boolean }> = [
    ...models.map((model) => ({
      url: submission.provider.chatUrl,
      key: submission.provider.apiKey?.trim() ?? "",
      model,
      anon: false,
    })),
    ...KILO_ANON_MODELS.map((model) => ({ url: KILO_ANON_CHAT_URL, key: "", model, anon: true })),
  ];

  let lastError = "Model request failed";
  const ladderStartedAt = Date.now();
  for (const rung of rungs) {
    if (Date.now() - ladderStartedAt > MODEL_LADDER_BUDGET_MS) {
      throw new Error(
        `${lastError} (model ladder budget of ${MODEL_LADDER_BUDGET_MS / 1000}s exhausted)`,
      );
    }
    if (rung.anon) {
      await note?.(
        `Provider fallback: using the free anonymous Kilo gateway (${rung.model})`,
      ).catch(() => {});
    }

    try {
      const gen = await streamOneRung(rung, submission, messages, round, coalescer);
      // Assemble the same shape the non-streaming path produced, so the
      // round loop's state handling is untouched.
      return {
        choices: [
          {
            message: {
              role: "assistant",
              content: gen.content || null,
              reasoning: gen.reasoning || undefined,
              reasoning_content: gen.reasoning || undefined,
              ...(gen.toolCalls.length > 0
                ? {
                    tool_calls: gen.toolCalls.map((tc) => ({
                      id: tc.id || `tc_${round}_${tc.index}`,
                      type: "function",
                      function: { name: tc.name, arguments: tc.arguments },
                    })),
                  }
                : {}),
            },
            finish_reason: gen.finishReason,
          },
        ],
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const truncated = err instanceof Error && (err as Error & { truncated?: boolean }).truncated === true;
      lastError = message;
      if (!coalescer.hasEmitted || truncated) {
        // Nothing reached the client from THIS rung — OR the stream was
        // TRUNCATED mid-response: retry the same rung NON-streaming (some
        // gateways ship broken SSE; a truncated stream regenerates whole
        // on the same model). Rewind FIRST when the truncated attempt
        // already streamed partial content — otherwise the regenerated
        // answer would duplicate it in the bubble.
        if (truncated && coalescer.hasEmitted) {
          coalescer.push("round_retry", { round, reason: message.slice(0, 200) });
          await coalescer.flush();
          coalescer.resetRound();
        }
        try {
          return await callModel(submission, messages, undefined, rung);
        } catch (err2) {
          lastError = err2 instanceof Error ? err2.message : String(err2);
        }
      } else {
        // Partial content already landed in the bubble. Tell the client
        // to rewind THIS round's parts (round_retry → the processor's
        // §17 idempotence path), then continue with the next rung —
        // its output replaces the failed attempt with zero duplicates.
        coalescer.push("round_retry", { round, reason: message.slice(0, 200) });
        await coalescer.flush();
        coalescer.resetRound();
      }
    }
  }
  throw new Error(lastError);
}

export async function processQueueJobMessage(
  env: WorkerEnv,
  queueMsg: QueueJobMessage,
  queueMessageId: string,
): Promise<"acked" | "retry"> {
  const lockOwner = `${queueMessageId}:${Date.now()}`;
  const trace = (stage: string, extra: Record<string, unknown> = {}) =>
    appendJobEvents(env, { jobId: queueMsg.jobId } as never, [
      { type: "debug", data: { stage, action: queueMsg.action, msgId: queueMessageId, ...extra } },
    ]).catch(() => undefined);

  // LIFECYCLE TRACE: the tab-freeze repro showed resumed continuations
  // dying with ZERO events — these markers pinpoint the exact await that
  // swallows them (lock contention, missing payload, checkpoint load).
  await trace("slice.entry");
  const acquired = await acquireJobLock(env, queueMsg.jobId, lockOwner);
  if (!acquired) {
    await trace("slice.lock.busy");
    return "retry";
  }
  await trace("slice.lock.acquired");

  try {
    let job = await getJobRecord(env, queueMsg.jobId);
    if (!job) {
      await trace("slice.record.missing");
      return "acked";
    }

    if (job.status === "COMPLETED" || job.status === "CANCELLED" || job.status === "FAILED") {
      await trace("slice.record.terminal", { status: job.status });
      return "acked";
    }

    if (await isCancellationRequested(env, job.jobId)) {
      job = await transitionJobStatus(env, job, "CANCELLED", { completedAt: Date.now() });
      await appendJobEvents(env, job, [{ type: "done", data: { status: "CANCELLED" } }]);
      return "acked";
    }

    const submission = await env.AGENT_STATE.get<WorkerJobSubmission>(
      jobPayloadKey(job.jobId),
      "json",
    );
    if (!submission) {
      await trace("slice.payload.missing");
      await transitionJobStatus(env, job, "FAILED", {
        error: "Missing job submission payload in Worker state",
        completedAt: Date.now(),
      });
      return "acked";
    }
    await trace("slice.payload.loaded");

    const sliceStartedAt = Date.now();
    job = await transitionJobStatus(env, job, "STARTING", {
      attempt: queueMsg.attempt,
      startedAt: job.startedAt ?? sliceStartedAt,
    });
    await trace("slice.starting", { status: job.status, round: job.currentRound });

    let checkpoint: WorkerCheckpoint | null =
      queueMsg.action === "continue"
        ? await loadCheckpoint(env, job.jobId, queueMsg.checkpointId)
        : null;
    if (!checkpoint && job.checkpointId) {
      // RETRY IDEMPOTENCE (watchdog PRD): a queue RETRY of the first
      // message (the consumer died mid-slice after an earlier slice had
      // already checkpointed) used to rebuild from scratch — re-running
      // completed rounds and duplicating side effects. Prefer the recorded
      // checkpoint whenever one exists; only a genuinely fresh job
      // rebuilds.
      checkpoint = await loadCheckpoint(env, job.jobId, job.checkpointId);
    }
    await trace("slice.checkpoint.loaded", {
      checkpointId: checkpoint?.checkpointId ?? null,
      round: checkpoint?.round ?? null,
    });

    if (!checkpoint) {
      const restored = await restoreFromHuggingFaceIfNeeded(
        env,
        job.workspaceId,
        submission.hfRepo,
      );
      if (restored.restored && restored.snapshotId) {
        job.hfSnapshotBefore = restored.snapshotId;
        await saveJobRecord(env, job);
        await appendJobEvents(env, job, [
          {
            type: "hf_snapshot",
            data: {
              phase: "restored",
              snapshotId: restored.snapshotId,
              filesRestored: restored.filesRestored,
            },
          },
        ]);
      }

      const initialMessages: Array<Record<string, unknown>> = [
        ...(submission.systemPrompt
          ? [
              {
                role: "system",
                // BG-LANE TOOLSET ADDENDUM (2026-12-25 "no tools other than
                // file tools work" fix): the submission's system prompt is
                // the FULL app prompt — it advertises browser-hosted tools
                // (image generation, integrations, code preview…) this
                // headless lane cannot run, so the model called them and got
                // "not supported" errors. State exactly what THIS lane has.
                content: `${submission.systemPrompt}\n\nTOOLSET NOTE (Cloudflare background run): in this background lane you have EXACTLY these tools: ${WORKER_TOOL_DEFINITIONS.map((t) => t.function.name).join(", ")}. Anything else the prompt above describes (image/video generation, OCR, integrations, code preview, browser sessions) is browser-only and unavailable here — never call those; say plainly what you used instead. File, terminal, Python and web operations run in the job's E2B Linux sandbox or through the app server.`,
              },
            ]
          : []),
        ...submission.history.map((h) => ({ role: h.role, content: h.content })),
        { role: "user", content: submission.userMessage },
      ];

      checkpoint = {
        checkpointId: `ckpt_init_${job.jobId}`,
        seq: 0,
        jobId: job.jobId,
        round: 0,
        messages: initialMessages,
        completedToolIds: [],
        toolRecords: [],
        modifiedFiles: [],
        deletedFiles: [],
        assistantContent: "",
        thinking: "",
        todos: [],
        hfSnapshotId: restored.snapshotId ?? null,
        updatedAt: Date.now(),
      };
    }

    job = await transitionJobStatus(env, job, "RUNNING");

    // E2B continuity (follow-up PRD): the shared sandbox slot is seeded from
    // the checkpoint — a continuation slice reconnects to the same sandbox
    // instead of creating a new one. The id is persisted back into every
    // checkpoint below.
    const sandboxRef = { sandboxId: checkpoint.e2bSandboxId ?? null, sandbox: null };

    const completedToolSet = new Set<string>(checkpoint.completedToolIds);
    const modifiedFileSet = new Set<string>(checkpoint.modifiedFiles);
    const toolRecords: WorkerToolRecord[] = [...checkpoint.toolRecords];
    const todos = [...checkpoint.todos];
    const messages = [...checkpoint.messages];
    let round = checkpoint.round;
    let roundsInSlice = 0;
    let assistantContent = checkpoint.assistantContent;
    let thinking = checkpoint.thinking;
    const maxRounds = job.maxRounds || submission.maxRounds || 24;
    // Streaming deltas flow through ONE coalescer for the whole slice —
    // reset per round, boundary-flushed before tool execution / completion.
    const coalescer = new StreamEventCoalescer(env, job);

    // ── INTERRUPTED-TOOL RECONCILIATION (PRD §8 "never blindly replay"):
    // a slice that died between a tool's dispatch and its result left a
    // tool_call event in the durable log with NO tool_result. The
    // checkpoint's completedToolIds can't know about it — so the resumed
    // slice used to re-execute the tool blind. A non-idempotent operation
    // (a terminal command, a delete) could then run TWICE. Reconcile:
    // every dispatched-but-unfinished call gets a synthetic tool message
    // telling the model the outcome is UNKNOWN — it verifies instead of
    // repeating, and the slice marks it settled (never re-runs it).
    try {
      const priorEvents = await getJobEvents(env, job.jobId, 0);
      const dispatched = new Map<string, { name: string }>();
      const settled = new Set<string>();
      for (const ev of priorEvents) {
        if (ev.type === "tool_call" && ev.data?.id) {
          dispatched.set(String(ev.data.id), { name: String(ev.data.name ?? "tool") });
        } else if (ev.type === "tool_result" && ev.data?.id) {
          settled.add(String(ev.data.id));
        }
      }
      for (const [interruptedId, info] of dispatched) {
        if (settled.has(interruptedId) || completedToolSet.has(interruptedId)) continue;
        if (toolRecords.some((t) => t.id === interruptedId)) continue;
        const interruptedResult = JSON.stringify({
          error:
            "This tool call was dispatched but interrupted before a result was recorded (execution recovered from its checkpoint). The operation may or may not have completed — VERIFY the outcome (inspect the file/sandbox) before attempting it again.",
        });
        completedToolSet.add(interruptedId);
        toolRecords.push({
          id: interruptedId,
          name: info.name,
          args: {},
          result: interruptedResult,
          status: "interrupted",
        });
        // A tool message MUST attach to an assistant tool_calls message.
        // A mid-round death means the checkpoint predates the round that
        // dispatched the tool — synthesize the carrying assistant message
        // too, or the provider 400s on an orphan tool message.
        const hasMatchingAssistantCall = messages.some(
          (m) =>
            m.role === "assistant" &&
            Array.isArray(m.tool_calls) &&
            m.tool_calls.some((tc) => tc?.id === interruptedId),
        );
        if (!hasMatchingAssistantCall) {
          messages.push({
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: interruptedId,
                type: "function",
                function: { name: info.name, arguments: "{}" },
              },
            ],
          });
        }
        messages.push({
          role: "tool",
          tool_call_id: interruptedId,
          name: info.name,
          content: interruptedResult,
        });
        await appendJobEvents(env, job, [
          {
            type: "tool_result",
            data: { id: interruptedId, name: info.name, result: interruptedResult, status: "interrupted", round },
          },
        ]);
      }
    } catch {
      // Reconciliation is best-effort — a failed read must never block
      // the resume itself.
    }

    while (round < maxRounds) {
      if (await isCancellationRequested(env, job.jobId)) {
        job = await transitionJobStatus(env, job, "CANCELLED", { completedAt: Date.now() });
        await appendJobEvents(env, job, [{ type: "done", data: { status: "CANCELLED" } }]);
        return "acked";
      }

      // LOCK RENEWAL (same owner): a round can spend minutes inside ONE
      // silent model call with no events to auto-extend the processing
      // lock. Re-acquiring at every round boundary keeps a live slice's
      // lock fresh across silent phases. If renewal FAILS, another
      // consumer legitimately owns this run (the watchdog resumed it
      // after this slice was presumed dead) — continuing would
      // double-execute: yield immediately and let the owner carry on.
      if (!(await acquireJobLock(env, queueMsg.jobId, lockOwner))) {
        await trace("slice.lock.lost");
        return "acked";
      }

      if (roundsInSlice > 0 && shouldContinueInNextSlice({ sliceStartedAt, roundsInSlice })) {
        await checkpointAndEnqueueContinuation(env, job, {
          round,
          messages,
          completedToolIds: Array.from(completedToolSet),
          toolRecords,
          modifiedFiles: Array.from(modifiedFileSet),
          deletedFiles: [],
          assistantContent,
          thinking,
          todos,
          hfSnapshotId: job.hfSnapshotAfter ?? job.hfSnapshotBefore,
          e2bSandboxId: sandboxRef.sandboxId,
        });
        return "acked";
      }

      round += 1;
      roundsInSlice += 1;

      // The fallback note lands in the job's event log so the run history
      // shows exactly WHEN and WHY the anonymous gateway took over. The
      // captured job is non-null from the guard above; `job` may be
      // reassigned by later transitions but appendJobEvents only needs the
      // stable jobId.
      const jobForEvents = job;

      // REAL-TIME PAINT (2026-12-26 streaming PRD): round boundary first —
      // the client's processor opens a new thinking phase per round (and
      // the landing assembler increments its round counter), so multi-
      // round runs group phases correctly instead of merging every round
      // into one part.
      coalescer.resetRound();
      await appendJobEvents(env, jobForEvents, [{ type: "round.started", data: { round } }]);

      const completion = await callModelStreamed(submission, messages, round, coalescer, async (message) => {
        await appendJobEvents(env, jobForEvents, [
          { type: "provider.fallback", data: { message } },
        ]);
      });
      // Boundary flush: every streamed delta of this round is in the log
      // before the tool phase starts (§20 ordering — text/thinking occupy
      // their timeline position above the tool cards).
      await coalescer.flush();
      const streamedChoice = completion.choices?.[0];
      const choice = streamedChoice?.message;
      if (!choice) {
        throw new Error(completion.error?.message || "Model returned no choices");
      }
      // PHANTOM FINAL-ANSWER GUARD: the provider signalled tool_calls but
      // the message carries none (atomic non-streaming path responding to
      // a truncated-stream retry, or a broken gateway). Treating it as the
      // model's FINAL answer silently dropped the intended tool calls and
      // ended the task with truncated content — the "thinking streams,
      // create_file never executes" failure. Fail the round so the rung
      // ladder regenerates it.
      const finishReason = streamedChoice?.finish_reason ?? null;
      if (finishReason === "tool_calls" && (choice.tool_calls ?? []).length === 0) {
        throw new Error("Model response signalled tool_calls but carried no tool calls");
      }

      const roundThinking = choice.reasoning_content ?? choice.reasoning ?? "";
      if (roundThinking && !coalescer.emittedThinking) {
        // The non-streaming per-rung fallback answered without streaming —
        // emit the round's thinking in one piece (the streamed path
        // already forwarded it incrementally).
        thinking = thinking ? `${thinking}\n\n${roundThinking}` : roundThinking;
        await appendJobEvents(env, job, [
          { type: "thinking_delta", data: { round, delta: roundThinking } },
        ]);
      } else if (roundThinking) {
        thinking = thinking ? `${thinking}\n\n${roundThinking}` : roundThinking;
      }

      const toolCalls = choice.tool_calls ?? [];
      if (choice.content && !coalescer.emittedText) {
        assistantContent = choice.content;
        await appendJobEvents(env, job, [
          { type: "text_delta", data: { round, text: choice.content } },
        ]);
      } else if (choice.content) {
        assistantContent = choice.content;
      }

      messages.push({
        role: "assistant",
        content: choice.content ?? null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });

      if (toolCalls.length === 0) {
        let finalSnapshotId = job.hfSnapshotAfter;
        if (modifiedFileSet.size > 0) {
          const pushed = await pushToHuggingFaceSnapshot(env, job.workspaceId, {
            explicitRepo: submission.hfRepo,
            jobId: job.jobId,
            summary: job.objective || "Cloudflare background task output",
          });
          if (pushed.ok && pushed.snapshotId) {
            finalSnapshotId = pushed.snapshotId;
            await appendJobEvents(env, job, [
              {
                type: "hf_snapshot",
                data: {
                  phase: "committed",
                  snapshotId: pushed.snapshotId,
                  filesCommitted: pushed.filesCommitted,
                },
              },
            ]);
          }
        }

        const finalCkptId = `ckpt_${job.jobId}_final`;
        await saveCheckpoint(env, {
          checkpointId: finalCkptId,
          seq: job.checkpointSeq + 1,
          jobId: job.jobId,
          round,
          messages,
          completedToolIds: Array.from(completedToolSet),
          toolRecords,
          modifiedFiles: Array.from(modifiedFileSet),
          deletedFiles: [],
          assistantContent,
          thinking,
          todos,
          hfSnapshotId: finalSnapshotId,
          e2bSandboxId: sandboxRef.sandboxId,
          updatedAt: Date.now(),
        });

        const completedJob: WorkerJobRecord = {
          ...job,
          status: "COMPLETED",
          currentRound: round,
          checkpointId: finalCkptId,
          checkpointSeq: job.checkpointSeq + 1,
          hfSnapshotAfter: finalSnapshotId,
          e2bSandboxId: sandboxRef.sandboxId,
          completedAt: Date.now(),
          updatedAt: Date.now(),
          result: {
            content: assistantContent,
            thinking,
            toolCalls: toolRecords,
            todos,
            modifiedFiles: Array.from(modifiedFileSet),
            hfSnapshotId: finalSnapshotId,
          },
        };
        await saveJobRecord(env, completedJob);
        await appendJobEvents(env, completedJob, [
          {
            type: "done",
            data: {
              status: "COMPLETED",
              content: assistantContent,
              thinking,
              toolCalls: toolRecords,
              todos,
              modifiedFiles: Array.from(modifiedFileSet),
              hfSnapshotId: finalSnapshotId,
            },
          },
        ]);
        return "acked";
      }

      for (const tc of toolCalls) {
        if (await isCancellationRequested(env, job.jobId)) {
          job = await transitionJobStatus(env, job, "CANCELLED", { completedAt: Date.now() });
          await appendJobEvents(env, job, [{ type: "done", data: { status: "CANCELLED" } }]);
          return "acked";
        }

        // Deterministic positional fallback (matches the streamed path's
        // first-seen id — one card per call even without gateway ids).
        const toolCallId = tc.id || `tc_${round}_${toolCalls.indexOf(tc)}`;
        if (completedToolSet.has(toolCallId)) {
          const prior = toolRecords.find((t) => t.id === toolCallId);
          messages.push({
            role: "tool",
            tool_call_id: toolCallId,
            name: tc.function.name,
            content: prior?.result ?? JSON.stringify({ skipped: "Already completed in prior checkpoint" }),
          });
          continue;
        }

        // NAME NORMALIZATION: the repeat-name provider quirk (the full
        // function name resent on every argument fragment) can still slip
        // a doubled name through ("create_filecreate_file"). Dispatching
        // an unknown name returns a confusing "not supported" error and
        // can burn the whole round budget — recover to the known prefix.
        const knownToolNames = new Set<string>(WORKER_TOOL_DEFINITIONS.map((d) => d.function.name));
        let dispatchName = tc.function.name;
        if (!knownToolNames.has(dispatchName)) {
          const knownPrefix = WORKER_TOOL_DEFINITIONS.map((d) => d.function.name)
            .filter((n) => dispatchName.startsWith(n))
            .sort((a, b) => b.length - a.length)[0];
          if (knownPrefix) {
            await appendJobEvents(env, job, [
              {
                type: "tool.progress",
                data: {
                  id: toolCallId,
                  name: dispatchName,
                  note: `normalized tool name "${dispatchName}" → "${knownPrefix}"`,
                },
              },
            ]);
            dispatchName = knownPrefix;
          }
        }

        // ARGUMENT VALIDATION: unparsable arguments are NEVER dispatched
        // blind (the old fallback ran the tool with {} — create_file with
        // no path, terminal with no command). The model gets an honest
        // error and corrects the call itself.
        let parsedArgs: Record<string, unknown> = {};
        let argsError: string | null = null;
        if (tc.function.arguments && tc.function.arguments.trim()) {
          try {
            const parsed = JSON.parse(tc.function.arguments) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              parsedArgs = parsed as Record<string, unknown>;
            } else {
              argsError = `Tool arguments must be a JSON object (got ${typeof parsed})`;
            }
          } catch {
            argsError = "Tool arguments were not valid JSON";
          }
        }

        await appendJobEvents(env, job, [
          {
            type: "tool_call",
            data: { id: toolCallId, name: dispatchName, args: parsedArgs, round },
          },
        ]);

        if (argsError) {
          const errResult = JSON.stringify({ error: argsError, receivedArguments: tc.function.arguments?.slice(0, 200) ?? "" });
          completedToolSet.add(toolCallId);
          toolRecords.push({
            id: toolCallId,
            name: dispatchName,
            args: { raw: tc.function.arguments ?? "" },
            result: errResult,
            status: "error",
          });
          messages.push({
            role: "tool",
            tool_call_id: toolCallId,
            name: dispatchName,
            content: errResult,
          });
          await appendJobEvents(env, job, [
            { type: "tool_result", data: { id: toolCallId, name: dispatchName, result: errResult, status: "error", round } },
          ]);
          continue;
        }

        // TOOL HEARTBEAT (watchdog PRD): a long tool (a 15-min terminal
        // build, an HF snapshot push) is the one legitimately silent phase
        // of a slice. Without progress events the DO's heartbeat goes
        // stale and the watchdog would resume a STILL-RUNNING consumer.
        // A light 60s progress event keeps the heartbeat + lock fresh (and
        // gives the UI an honest "still working" signal).
        const toolStartedAt = Date.now();
        const toolHeartbeat = setInterval(() => {
          void appendJobEvents(env, jobForEvents, [
            {
              type: "tool.progress",
              data: {
                id: toolCallId,
                name: dispatchName,
                elapsedMs: Date.now() - toolStartedAt,
              },
            },
          ]).catch(() => undefined);
        }, 60_000);

        let executed: Awaited<ReturnType<typeof executeWorkerTool>>;
        try {
          // HARD EXECUTION CAP: no tool may await forever. The E2B SDK's
          // filesystem/WS operations have no per-op timeout — a dead
          // half-open connection used to hang the round indefinitely while
          // the tool.progress heartbeat (correctly) kept the DO watchdog
          // satisfied. The cap turns a hung tool into an honest timeout
          // error the model can react to; the slice never stalls.
          executed = await Promise.race([
            // The cap may settle the race first while the real tool is
            // still hung — swallow its (late) rejection so it can never
            // crash the isolate as an unhandled promise rejection.
            executeWorkerTool(dispatchName as Parameters<typeof executeWorkerTool>[0], parsedArgs, {
              env,
              workspaceId: job.workspaceId,
              jobId: job.jobId,
              hfRepo: submission.hfRepo,
              todos,
              modifiedFiles: modifiedFileSet,
              sandboxRef,
              e2bApiKey: submission.e2bApiKey,
              appUrl: submission.appUrl,
            }).catch((err: unknown) => ({
              result: JSON.stringify({
                error: `Tool "${dispatchName}" crashed: ${err instanceof Error ? err.message : String(err)}`,
              }),
              isError: true,
            })) as Promise<Awaited<ReturnType<typeof executeWorkerTool>>>,
            new Promise<{ result: string; isError: boolean }>((resolve) =>
              setTimeout(
                () =>
                  resolve({
                    result: JSON.stringify({
                      error: `Tool "${dispatchName}" exceeded its hard execution cap (${TOOL_EXECUTION_CAP_MS / 60000} min) and was aborted. The operation may or may not have completed — verify the outcome before repeating it.`,
                    }),
                    isError: true,
                  }),
                TOOL_EXECUTION_CAP_MS,
              ),
            ),
          ]) as Awaited<ReturnType<typeof executeWorkerTool>>;
        } finally {
          clearInterval(toolHeartbeat);
        }

        completedToolSet.add(toolCallId);
        toolRecords.push({
          id: toolCallId,
          name: dispatchName,
          args: parsedArgs,
          result: executed.result,
          status: executed.isError ? "error" : "completed",
        });

        await appendJobEvents(env, job, [
          {
            type: "tool_result",
            data: {
              id: toolCallId,
              name: dispatchName,
              result: executed.result,
              status: executed.isError ? "error" : "completed",
              round,
            },
          },
        ]);

        messages.push({
          role: "tool",
          tool_call_id: toolCallId,
          name: dispatchName,
          content: executed.result,
        });
      }
    }

    await checkpointAndEnqueueContinuation(env, job, {
      round,
      messages,
      completedToolIds: Array.from(completedToolSet),
      toolRecords,
      modifiedFiles: Array.from(modifiedFileSet),
      deletedFiles: [],
      assistantContent,
      thinking,
      todos,
      hfSnapshotId: job.hfSnapshotAfter ?? job.hfSnapshotBefore,
      e2bSandboxId: sandboxRef.sandboxId,
    });
    return "acked";
  } finally {
    await releaseJobLock(env, queueMsg.jobId, lockOwner);
  }
}
