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
import { appendJobEvents, getJobRecord, saveJobRecord, transitionJobStatus } from "./job-manager";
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

/** Streaming delta accumulation — one flush per coalescing window. */
class StreamEventCoalescer {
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
async function streamOneRung(
  rung: { url: string; key: string; model: string; anon: boolean },
  submission: WorkerJobSubmission,
  messages: Array<Record<string, unknown>>,
  round: number,
  coalescer: StreamEventCoalescer,
): Promise<StreamedGeneration> {
  const headers: Record<string, string> = { "content-type": "application/json" };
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

  const gen: StreamedGeneration = { content: "", reasoning: "", toolCalls: [], emittedAny: false };
  const toolByIndex = new Map<number, StreamedToolCall>();
  const seenToolIndexes = new Set<number>();
  let chunkCount = 0;

  for await (const data of sseDataChunks(res)) {
    if (data.trim() === "[DONE]") break;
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
      }>;
      error?: { message?: string };
    };
    try {
      parsed = JSON.parse(data);
    } catch {
      continue; // keep-alive / non-JSON noise
    }
    if (parsed.error?.message) throw new Error(parsed.error.message);
    const delta = parsed.choices?.[0]?.delta;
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
      if (tc.function?.name) acc.name += tc.function.name;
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
          },
        ],
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      lastError = message;
      if (!coalescer.hasEmitted) {
        // Nothing reached the client from THIS rung — safe to retry the
        // same rung NON-streaming (some gateways ship broken SSE).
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
  const acquired = await acquireJobLock(env, queueMsg.jobId, lockOwner);
  if (!acquired) {
    return "retry";
  }

  try {
    let job = await getJobRecord(env, queueMsg.jobId);
    if (!job) return "acked";

    if (job.status === "COMPLETED" || job.status === "CANCELLED" || job.status === "FAILED") {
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
      await transitionJobStatus(env, job, "FAILED", {
        error: "Missing job submission payload in Worker state",
        completedAt: Date.now(),
      });
      return "acked";
    }

    const sliceStartedAt = Date.now();
    job = await transitionJobStatus(env, job, "STARTING", {
      attempt: queueMsg.attempt,
      startedAt: job.startedAt ?? sliceStartedAt,
    });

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

    while (round < maxRounds) {
      if (await isCancellationRequested(env, job.jobId)) {
        job = await transitionJobStatus(env, job, "CANCELLED", { completedAt: Date.now() });
        await appendJobEvents(env, job, [{ type: "done", data: { status: "CANCELLED" } }]);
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
      const choice = completion.choices?.[0]?.message;
      if (!choice) {
        throw new Error(completion.error?.message || "Model returned no choices");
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

        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = tc.function.arguments ? (JSON.parse(tc.function.arguments) as Record<string, unknown>) : {};
        } catch {
          parsedArgs = {};
        }

        await appendJobEvents(env, job, [
          {
            type: "tool_call",
            data: { id: toolCallId, name: tc.function.name, args: parsedArgs, round },
          },
        ]);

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
                name: tc.function.name,
                elapsedMs: Date.now() - toolStartedAt,
              },
            },
          ]).catch(() => undefined);
        }, 60_000);

        let executed: Awaited<ReturnType<typeof executeWorkerTool>>;
        try {
          executed = await executeWorkerTool(tc.function.name, parsedArgs, {
            env,
            workspaceId: job.workspaceId,
            jobId: job.jobId,
            hfRepo: submission.hfRepo,
            todos,
            modifiedFiles: modifiedFileSet,
            sandboxRef,
            e2bApiKey: submission.e2bApiKey,
            appUrl: submission.appUrl,
          });
        } finally {
          clearInterval(toolHeartbeat);
        }

        completedToolSet.add(toolCallId);
        toolRecords.push({
          id: toolCallId,
          name: tc.function.name,
          args: parsedArgs,
          result: executed.result,
          status: executed.isError ? "error" : "completed",
        });

        await appendJobEvents(env, job, [
          {
            type: "tool_result",
            data: {
              id: toolCallId,
              name: tc.function.name,
              result: executed.result,
              status: executed.isError ? "error" : "completed",
              round,
            },
          },
        ]);

        messages.push({
          role: "tool",
          tool_call_id: toolCallId,
          name: tc.function.name,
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
