import { prisma } from "@/lib/prisma/client";
import type { WorkerJobEvent } from "../../../cloudflare/types";
import type {
  BackgroundJobStatus,
  ExecutionJobEvent,
  ExecutionJobRecord,
} from "./execution-interface";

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

export async function createBackgroundJob(data: {
  id: string;
  userId: string;
  deploymentId: string;
  conversationId: string;
  workspaceId: string;
  executionMode: string;
  objective: string;
}) {
  return prisma.backgroundJob.create({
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
}

export async function getBackgroundJobForUser(userId: string, jobId: string) {
  return prisma.backgroundJob.findFirst({
    where: { id: jobId, userId },
  });
}

export async function listBackgroundJobsForUser(userId: string, limit = 25) {
  return prisma.backgroundJob.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    take: limit,
  });
}

export async function listBackgroundJobsForConversation(
  userId: string,
  conversationId: string,
  limit = 10,
) {
  return prisma.backgroundJob.findMany({
    where: { userId, conversationId },
    orderBy: { createdAt: "desc" },
    take: limit,
  });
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
}
