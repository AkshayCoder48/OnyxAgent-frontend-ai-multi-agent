import {
  dedupKey,
  jobEventsKey,
  jobKey,
} from "./checkpoint-manager";
import type {
  WorkerEnv,
  WorkerJobEvent,
  WorkerJobRecord,
  WorkerJobStatus,
} from "./types";

const JOB_TTL_SECONDS = 60 * 60 * 24 * 14;
const MAX_STORED_EVENTS = 600;

function lifecycleEventTypeForStatus(status: WorkerJobStatus): string | null {
  switch (status) {
    case "CREATED":
      return "job.created";
    case "QUEUED":
      return "job.queued";
    case "STARTING":
      return "job.started";
    case "CHECKPOINTING":
      return "checkpoint.created";
    case "COMPLETED":
      return "job.completed";
    case "FAILED":
      return "job.failed";
    case "CANCELLED":
      return "job.cancelled";
    default:
      return null;
  }
}

export async function getJobRecord(env: WorkerEnv, jobId: string): Promise<WorkerJobRecord | null> {
  return env.AGENT_STATE.get<WorkerJobRecord>(jobKey(jobId), "json");
}

export async function saveJobRecord(env: WorkerEnv, job: WorkerJobRecord): Promise<void> {
  await env.AGENT_STATE.put(jobKey(job.jobId), JSON.stringify(job), {
    expirationTtl: JOB_TTL_SECONDS,
  });
}

export async function appendJobEvents(
  env: WorkerEnv,
  job: WorkerJobRecord,
  entries: Array<{ type: string; data: Record<string, unknown> }>,
): Promise<WorkerJobEvent[]> {
  if (entries.length === 0) return [];
  const existing = (await env.AGENT_STATE.get<WorkerJobEvent[]>(jobEventsKey(job.jobId), "json")) ?? [];
  let seq = job.lastEventSeq;
  const now = Date.now();
  const created: WorkerJobEvent[] = entries.map((e) => {
    seq += 1;
    return { seq, type: e.type, timestamp: now, data: e.data };
  });
  const merged = [...existing, ...created].slice(-MAX_STORED_EVENTS);
  job.lastEventSeq = seq;
  job.lastProgressAt = now;
  job.updatedAt = now;
  await Promise.all([
    env.AGENT_STATE.put(jobEventsKey(job.jobId), JSON.stringify(merged), {
      expirationTtl: JOB_TTL_SECONDS,
    }),
    saveJobRecord(env, job),
  ]);
  return created;
}

export async function getJobEvents(
  env: WorkerEnv,
  jobId: string,
  afterSeq = 0,
): Promise<WorkerJobEvent[]> {
  const events = (await env.AGENT_STATE.get<WorkerJobEvent[]>(jobEventsKey(jobId), "json")) ?? [];
  return events.filter((e) => e.seq > afterSeq);
}

export async function transitionJobStatus(
  env: WorkerEnv,
  job: WorkerJobRecord,
  nextStatus: WorkerJobStatus,
  patch: Partial<WorkerJobRecord> = {},
): Promise<WorkerJobRecord> {
  const now = Date.now();
  const updated: WorkerJobRecord = {
    ...job,
    ...patch,
    status: nextStatus,
    updatedAt: now,
    lastProgressAt: now,
  };
  await saveJobRecord(env, updated);
  const eventType = lifecycleEventTypeForStatus(nextStatus);
  if (eventType) {
    await appendJobEvents(env, updated, [
      {
        type: eventType,
        data: {
          status: nextStatus,
          attempt: updated.attempt,
          round: updated.currentRound,
          checkpointId: updated.checkpointId,
          ...(updated.error ? { error: updated.error } : {}),
        },
      },
    ]);
  }
  return updated;
}

export async function hasProcessedQueueMessage(
  env: WorkerEnv,
  jobId: string,
  messageId: string,
): Promise<boolean> {
  const v = await env.AGENT_STATE.get(dedupKey(jobId, messageId), "text");
  return v === "1";
}

export async function markProcessedQueueMessage(
  env: WorkerEnv,
  jobId: string,
  messageId: string,
): Promise<void> {
  await env.AGENT_STATE.put(dedupKey(jobId, messageId), "1", {
    expirationTtl: 60 * 60 * 24 * 7,
  });
}
