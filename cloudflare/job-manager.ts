import type {
  DurableObjectNamespace,
  WorkerEnv,
  WorkerJobEvent,
  WorkerJobRecord,
  WorkerJobStatus,
} from "./types";

/**
 * Job record + event log access — now backed by the per-job Durable Object
 * (see job-state-do.ts for why: KV's 60s per-colo read cache made finished
 * answers invisible to the polling client for ~45-50s). The exported
 * signatures are unchanged; every caller (worker.ts, queue-consumer.ts,
 * job-processor.ts) keeps working.
 */

// Streaming deltas (one coalesced batch per ~120ms window) make the log
// ~10× denser than the old one-delta-per-round log; mirrors the DO's
// MAX_STORED_EVENTS cap.
const MAX_STORED_EVENTS = 6000;

/** One JSON round-trip to the job's Durable Object instance. */
export async function callJobState<T>(
  env: WorkerEnv,
  jobId: string,
  payload: Record<string, unknown>,
): Promise<T> {
  if (!env.AGENT_JOB_STATE) {
    throw new Error("AGENT_JOB_STATE Durable Object binding missing (redeploy the Worker)");
  }
  const stub = env.AGENT_JOB_STATE.get(env.AGENT_JOB_STATE.idFromName(jobId));
  const res = await stub.fetch("https://agent-job-state/", {
    method: "POST",
    body: JSON.stringify(payload),
    headers: { "content-type": "application/json" },
  });
  const body = (await res.json()) as { ok: boolean; result?: T; error?: string };
  if (!body.ok) {
    throw new Error(body.error ?? `Job-state DO call failed (${JSON.stringify(payload).slice(0, 80)})`);
  }
  return body.result as T;
}

export async function getJobRecord(env: WorkerEnv, jobId: string): Promise<WorkerJobRecord | null> {
  return callJobState<WorkerJobRecord | null>(env, jobId, { op: "getJob" });
}

export async function saveJobRecord(env: WorkerEnv, job: WorkerJobRecord): Promise<void> {
  await callJobState(env, job.jobId, { op: "saveJob", record: job });
}

export async function appendJobEvents(
  env: WorkerEnv,
  job: WorkerJobRecord,
  entries: Array<{ type: string; data: Record<string, unknown> }>,
): Promise<WorkerJobEvent[]> {
  if (entries.length === 0) return [];
  if (entries.length > MAX_STORED_EVENTS) entries = entries.slice(-MAX_STORED_EVENTS);
  return callJobState<WorkerJobEvent[]>(env, job.jobId, {
    op: "appendEvents",
    job,
    entries,
  });
}

export async function getJobEvents(
  env: WorkerEnv,
  jobId: string,
  afterSeq = 0,
): Promise<WorkerJobEvent[]> {
  return callJobState<WorkerJobEvent[]>(env, jobId, { op: "getEvents", afterSeq });
}

export async function transitionJobStatus(
  env: WorkerEnv,
  job: WorkerJobRecord,
  nextStatus: WorkerJobStatus,
  patch: Partial<WorkerJobRecord> = {},
): Promise<WorkerJobRecord> {
  return callJobState<WorkerJobRecord>(env, job.jobId, {
    op: "transition",
    record: job,
    nextStatus,
    patch,
  });
}

export async function hasProcessedQueueMessage(
  env: WorkerEnv,
  jobId: string,
  messageId: string,
): Promise<boolean> {
  const v = await callJobState<unknown>(env, jobId, { op: "kvGet", key: `dedup:${messageId}` });
  return v === "1";
}

export async function markProcessedQueueMessage(
  env: WorkerEnv,
  jobId: string,
  messageId: string,
): Promise<void> {
  await callJobState(env, jobId, {
    op: "kvPut",
    key: `dedup:${messageId}`,
    value: "1",
    ttlSeconds: 60 * 60 * 24 * 7,
  });
}
