import { saveCheckpoint } from "./checkpoint-manager";
import { appendJobEvents, transitionJobStatus } from "./job-manager";
import type { WorkerCheckpoint, WorkerEnv, WorkerJobRecord } from "./types";

export const SAFE_SLICE_DURATION_MS = 10 * 60_000;
export const SAFE_ROUNDS_PER_SLICE = 6;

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
