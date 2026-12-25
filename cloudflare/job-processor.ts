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
): Promise<ChatCompletionResponse> {
  const models = [submission.provider.model, ...(submission.provider.fallbackModels ?? [])].filter(Boolean);
  // The ladder: the user's own models first, then the anonymous Kilo
  // gateway so a dead/misconfigured/slow provider can never end the run
  // by itself.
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
      const completion = await callModel(
        submission,
        messages,
        async (message) => {
          await appendJobEvents(env, jobForEvents, [
            { type: "provider.fallback", data: { message } },
          ]);
        },
      );
      const choice = completion.choices?.[0]?.message;
      if (!choice) {
        throw new Error(completion.error?.message || "Model returned no choices");
      }

      const roundThinking = choice.reasoning_content ?? choice.reasoning ?? "";
      if (roundThinking) {
        thinking = thinking ? `${thinking}\n\n${roundThinking}` : roundThinking;
        await appendJobEvents(env, job, [
          { type: "thinking_delta", data: { round, delta: roundThinking } },
        ]);
      }

      const toolCalls = choice.tool_calls ?? [];
      if (choice.content) {
        assistantContent = choice.content;
        await appendJobEvents(env, job, [
          { type: "text_delta", data: { round, text: choice.content } },
        ]);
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

        const toolCallId = tc.id || `tc_${round}_${Math.random().toString(36).slice(2, 8)}`;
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

        const executed = await executeWorkerTool(tc.function.name, parsedArgs, {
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
