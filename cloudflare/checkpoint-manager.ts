import { callJobState } from "./job-manager";
import type { WorkerCheckpoint, WorkerEnv } from "./types";

/**
 * KV key helpers — payloads + checkpoints stay in Workers KV (values can
 * reach megabytes; they are written once and read by the consumer, never
 * polled by the client). The lock / cancellation / dedup marks moved to
 * the per-job Durable Object (atomic + strongly consistent — see
 * job-state-do.ts).
 */

export const jobKey = (jobId: string) => `job:${jobId}`;
export const jobPayloadKey = (jobId: string) => `job_payload:${jobId}`;
export const jobLockKey = (jobId: string) => `job_lock:${jobId}`; // legacy KV lock (unused)
export const jobEventsKey = (jobId: string) => `job_events:${jobId}`; // legacy KV events (unused)
export const jobCancelKey = (jobId: string) => `job_cancel:${jobId}`; // legacy KV flag (unused)
export const checkpointKey = (jobId: string, checkpointId: string) =>
  `job_ckpt:${jobId}:${checkpointId}`;

export async function saveCheckpoint(env: WorkerEnv, checkpoint: WorkerCheckpoint): Promise<void> {
  await env.AGENT_STATE.put(
    checkpointKey(checkpoint.jobId, checkpoint.checkpointId),
    JSON.stringify(checkpoint),
    { expirationTtl: 60 * 60 * 24 * 14 },
  );
}

export async function loadCheckpoint(
  env: WorkerEnv,
  jobId: string,
  checkpointId?: string,
): Promise<WorkerCheckpoint | null> {
  if (!checkpointId) return null;
  return env.AGENT_STATE.get<WorkerCheckpoint>(checkpointKey(jobId, checkpointId), "json");
}

/**
 * Atomic job lock via the DO (single-threaded per job — no read-verify
 * race; the old KV lock could be double-acquired across colos).
 */
export async function acquireJobLock(
  env: WorkerEnv,
  jobId: string,
  owner: string,
  ttlSeconds = 120,
): Promise<boolean> {
  return callJobState<boolean>(env, jobId, {
    op: "acquireLock",
    owner,
    ttlSeconds,
  });
}

export async function releaseJobLock(env: WorkerEnv, jobId: string, owner: string): Promise<void> {
  await callJobState(env, jobId, { op: "releaseLock", owner });
}

export async function requestCancellation(env: WorkerEnv, jobId: string): Promise<void> {
  await callJobState(env, jobId, { op: "requestCancellation" });
}

export async function isCancellationRequested(env: WorkerEnv, jobId: string): Promise<boolean> {
  return callJobState<boolean>(env, jobId, { op: "isCancellationRequested" });
}
