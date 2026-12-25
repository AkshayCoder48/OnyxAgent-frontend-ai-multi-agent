import { prisma } from "@/lib/prisma/client";
import type { WorkerJobEvent, WorkerJobRecord } from "../../../cloudflare/types";
import type {
  BackgroundJobStatus,
  ExecutionJobEvent,
  ExecutionJobRecord,
} from "./execution-interface";

/**
 * OPTIONAL best-effort server-side mirror of Worker job state. On BYOK
 * deployments without DATABASE_URL every function here no-ops (returns
 * null / []) instead of throwing — the Cloudflare Worker (and its KV
 * namespace) is the durable source of truth; this mirror only exists so
 * instances that DID configure a database get a read cache.
 */

function parseJsonSafe<T>(raw: string): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function mapDbJobToRecord(
  row: {
    id: string;
    userId: string;
    deploymentId: string;
    conversationId: string;
    workspaceId: string;
    executionMode: string;
    objective: string;
    status: string;
    checkpointId: string;
    checkpointSeq: number;
    attempts: number;
    hfSnapshotBefore: string;
    hfSnapshotAfter: string;
    resultPayload: string;
    error: string;
    createdAt: Date;
    updatedAt: Date;
    completedAt: Date | null;
  },
  currentRound = 0,
): ExecutionJobRecord {
  return {
    id: row.id,
    userId: row.userId,
    deploymentId: row.deploymentId,
    conversationId: row.conversationId,
    workspaceId: row.workspaceId,
    executionMode: row.executionMode,
    objective: row.objective,
    status: row.status as BackgroundJobStatus,
    checkpointId: row.checkpointId,
    checkpointSeq: row.checkpointSeq,
    attempts: row.attempts,
    currentRound,
    hfSnapshotBefore: row.hfSnapshotBefore || null,
    hfSnapshotAfter: row.hfSnapshotAfter || null,
    error: row.error || null,
    result: parseJsonSafe(row.resultPayload),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
  };
}

/** Map the Worker's own job record (source of truth) to the app view. */
export function mapWorkerJobToRecord(wJob: WorkerJobRecord): ExecutionJobRecord {
  return {
    id: wJob.jobId,
    userId: wJob.userId,
    deploymentId: wJob.deploymentId,
    conversationId: wJob.conversationId,
    workspaceId: wJob.workspaceId,
    executionMode: "background",
    objective: wJob.objective,
    status: wJob.status as BackgroundJobStatus,
    checkpointId: wJob.checkpointId,
    checkpointSeq: wJob.checkpointSeq,
    attempts: wJob.attempt,
    currentRound: wJob.currentRound,
    hfSnapshotBefore: wJob.hfSnapshotBefore || null,
    hfSnapshotAfter: wJob.hfSnapshotAfter || null,
    error: wJob.error || null,
    result: wJob.result ?? null,
    createdAt: new Date(wJob.createdAt).toISOString(),
    updatedAt: new Date(wJob.updatedAt).toISOString(),
    completedAt: wJob.completedAt ? new Date(wJob.completedAt).toISOString() : null,
  };
}

export async function createBackgroundJob(data: {
  id: string;
  userId: string;
  deploymentId: string;
  conversationId: string;
  workspaceId: string;
  executionMode: string;
  objective: string;
}) {
  try {
    return await prisma.backgroundJob.create({
      data: {
        id: data.id,
        userId: data.userId,
        deploymentId: data.deploymentId,
        conversationId: data.conversationId,
        workspaceId: data.workspaceId,
        executionMode: data.executionMode,
        objective: data.objective.slice(0, 300),
        status: "CREATED",
        attempts: 1,
        lastProgressAt: new Date(),
      },
    });
  } catch {
    // No database configured (BYOK reference deployment) — the Worker is
    // the source of truth; skip the mirror.
    return null;
  }
}

export async function getBackgroundJobForUser(userId: string, jobId: string) {
  try {
    return await prisma.backgroundJob.findFirst({
      where: { id: jobId, userId },
    });
  } catch {
    return null;
  }
}

export async function listBackgroundJobsForUser(userId: string, limit = 25) {
  try {
    return await prisma.backgroundJob.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      take: limit,
    });
  } catch {
    return [];
  }
}

export async function listBackgroundJobsForConversation(
  userId: string,
  conversationId: string,
  limit = 10,
) {
  try {
    return await prisma.backgroundJob.findMany({
      where: { userId, conversationId },
      orderBy: { createdAt: "desc" },
      take: limit,
    });
  } catch {
    return [];
  }
}

export async function persistWorkerEventsToDb(
  jobId: string,
  events: WorkerJobEvent[],
): Promise<void> {
  if (events.length === 0) return;
  for (const ev of events) {
    await prisma.jobEvent
      .upsert({
        where: { jobId_sequence: { jobId, sequence: ev.seq } },
        create: {
          jobId,
          sequence: ev.seq,
          type: ev.type,
          payload: JSON.stringify(ev.data ?? {}),
          timestamp: new Date(ev.timestamp || Date.now()),
        },
        update: {},
      })
      .catch(() => {});
  }
}

export async function readDurableJobEvents(
  jobId: string,
  afterSeq = 0,
): Promise<ExecutionJobEvent[]> {
  try {
    const rows = await prisma.jobEvent.findMany({
      where: { jobId, sequence: { gt: afterSeq } },
      orderBy: { sequence: "asc" },
    });
    return rows.map((r) => ({
      seq: r.sequence,
      type: r.type,
      timestamp: r.timestamp.getTime(),
      data: parseJsonSafe<Record<string, unknown>>(r.payload) ?? {},
    }));
  } catch {
    return [];
  }
}
