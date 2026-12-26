import { saveCheckpoint } from "./checkpoint-manager";
import { appendJobEvents, transitionJobStatus } from "./job-manager";
import type { WorkerCheckpoint, WorkerEnv, WorkerJobRecord } from "./types";

/**
 * SLICE CAPS — sized to survive Cloudflare's invocation limits. The
 * 2026-12-26 repro proved the old 6-round/10-minute slice NEVER survived:
 * the invocation (inline waitUntil AND queue consumer alike) is killed at
 * ~2.5-4 minutes of streaming work (cumulative CPU), dying mid-handoff and
 * leaving the continuation un-enqueued. Three rounds / 150 seconds keeps
 * every handoff well inside one invocation's budget — and the FIRST
 * checkpoint lands ~60s in, so a later kill resumes from the checkpoint
 * instead of restarting the task.
 */
export const SAFE_SLICE_DURATION_MS = 150_000;
export const SAFE_ROUNDS_PER_SLICE = 3;

export function shouldContinueInNextSlice(opts: {
  sliceStartedAt: number;
  roundsInSlice: number;
}): boolean {
  if (opts.roundsInSlice >= SAFE_ROUNDS_PER_SLICE) return true;
  if (Date.now() - opts.sliceStartedAt >= SAFE_SLICE_DURATION_MS) return true;
  return false;
}

export async function checkpointAndEnqueueContinuation(
  env: WorkerEnv,
  job: WorkerJobRecord,
  state: Omit<WorkerCheckpoint, "checkpointId" | "seq" | "jobId" | "updatedAt">,
): Promise<WorkerJobRecord> {
  const nextSeq = job.checkpointSeq + 1;
  const checkpointId = `ckpt_${job.jobId}_${nextSeq}`;
  await saveCheckpoint(env, {
    checkpointId,
    seq: nextSeq,
    jobId: job.jobId,
    updatedAt: Date.now(),
    ...state,
  });

  const checkpointedJob = await transitionJobStatus(env, job, "CHECKPOINTING", {
    checkpointId,
    checkpointSeq: nextSeq,
    currentRound: state.round,
  });

  const queuedJob = await transitionJobStatus(env, checkpointedJob, "QUEUED", {
    checkpointId,
    checkpointSeq: nextSeq,
    attempt: checkpointedJob.attempt + 1,
  });

  await appendJobEvents(env, queuedJob, [
    {
      type: "job.resumed",
      data: {
        checkpointId,
        seq: nextSeq,
        round: state.round,
        nextAttempt: queuedJob.attempt,
      },
    },
  ]);

  await env.AGENT_QUEUE.send(
    {
      jobId: queuedJob.jobId,
      action: "continue",
      checkpointId,
      attempt: queuedJob.attempt,
    },
    { delaySeconds: 1 },
  );

  return queuedJob;
}
