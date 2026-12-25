import { prisma } from "@/lib/prisma/client";
import type { WorkerJobRecord } from "../../../cloudflare/types";

/**
 * Best-effort mirror of Worker job state into the optional Prisma tables.
 * No-ops (never throws) when no DATABASE_URL is configured — the Worker's
 * KV is the durable source of truth on BYOK deployments.
 */
export async function syncWorkerJobStateToDb(userId: string, wJob: WorkerJobRecord): Promise<void> {
  try {
    await prisma.backgroundJob.updateMany({
      where: { id: wJob.jobId, userId },
      data: {
        status: wJob.status,
        checkpointId: wJob.checkpointId || "",
        checkpointSeq: wJob.checkpointSeq || 0,
        attempts: wJob.attempt || 1,
        hfSnapshotBefore: wJob.hfSnapshotBefore || "",
        hfSnapshotAfter: wJob.hfSnapshotAfter || "",
        resultPayload: wJob.result ? JSON.stringify(wJob.result) : "",
        error: wJob.error || "",
        lastEventSeq: wJob.lastEventSeq || 0,
        lastProgressAt: wJob.lastProgressAt ? new Date(wJob.lastProgressAt) : new Date(),
        completedAt: wJob.completedAt ? new Date(wJob.completedAt) : null,
      },
    });
  } catch {
    // no database configured — Worker KV is the source of truth
  }
}
