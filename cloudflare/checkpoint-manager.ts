import type { WorkerCheckpoint, WorkerEnv } from "./types";

export const jobKey = (jobId: string) => `job:${jobId}`;
export const jobPayloadKey = (jobId: string) => `job_payload:${jobId}`;
export const jobLockKey = (jobId: string) => `job_lock:${jobId}`;
export const jobEventsKey = (jobId: string) => `job_events:${jobId}`;
export const jobCancelKey = (jobId: string) => `job_cancel:${jobId}`;
export const checkpointKey = (jobId: string, checkpointId: string) =>
  `job_ckpt:${jobId}:${checkpointId}`;
export const dedupKey = (jobId: string, msgId: string) => `job_dedup:${jobId}:${msgId}`;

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

export async function acquireJobLock(
  env: WorkerEnv,
  jobId: string,
  owner: string,
  ttlSeconds = 120,
): Promise<boolean> {
  const existing = await env.AGENT_STATE.get<{ owner: string; expiresAt: number }>(
    jobLockKey(jobId),
    "json",
  );
  const now = Date.now();
  if (existing && existing.owner !== owner && existing.expiresAt > now) {
    return false;
  }
  await env.AGENT_STATE.put(
    jobLockKey(jobId),
    JSON.stringify({ owner, expiresAt: now + ttlSeconds * 1000 }),
    { expirationTtl: Math.max(60, ttlSeconds) },
  );
  const verified = await env.AGENT_STATE.get<{ owner: string }>(jobLockKey(jobId), "json");
  return verified?.owner === owner;
}

export async function releaseJobLock(env: WorkerEnv, jobId: string, owner: string): Promise<void> {
  const existing = await env.AGENT_STATE.get<{ owner: string }>(jobLockKey(jobId), "json");
  if (existing && existing.owner === owner) {
    await env.AGENT_STATE.delete(jobLockKey(jobId));
  }
}

export async function requestCancellation(env: WorkerEnv, jobId: string): Promise<void> {
  await env.AGENT_STATE.put(jobCancelKey(jobId), "1", { expirationTtl: 60 * 60 * 24 });
}

export async function isCancellationRequested(env: WorkerEnv, jobId: string): Promise<boolean> {
  const v = await env.AGENT_STATE.get(jobCancelKey(jobId), "text");
  return v === "1";
}
