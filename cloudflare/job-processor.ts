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

async function callModel(
  submission: WorkerJobSubmission,
  messages: Array<Record<string, unknown>>,
): Promise<ChatCompletionResponse> {
  const models = [submission.provider.model, ...(submission.provider.fallbackModels ?? [])].filter(Boolean);
  let lastError = "Model request failed";

  for (const model of models) {
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (submission.provider.apiKey?.trim()) {
      headers.authorization = `Bearer ${submission.provider.apiKey.trim()}`;
    }

    const body: Record<string, unknown> = {
      model,
      messages,
      stream: false,
      temperature: submission.provider.temperature ?? 0.4,
    };
    if (submission.toolsEnabled !== false) {
      body.tools = WORKER_TOOL_DEFINITIONS;
      body.tool_choice = "auto";
    }

    const res = await fetch(submission.provider.chatUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
    });

    if (res.ok) {
      return (await res.json()) as ChatCompletionResponse;
    }

    const text = await res.text().catch(() => "");
    lastError = `Provider returned ${res.status}: ${text.slice(0, 240)}`;
    if (res.status !== 429 && res.status < 500) break;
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
        ...(submission.systemPrompt ? [{ role: "system", content: submission.systemPrompt }] : []),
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

      const completion = await callModel(submission, messages);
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
