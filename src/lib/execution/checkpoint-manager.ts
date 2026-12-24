import { prisma } from "@/lib/prisma/client";
import type { WorkerJobRecord } from "../../../cloudflare/types";

export async function syncWorkerJobStateToDb(userId: string, wJob: WorkerJobRecord): Promise<void> {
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

  if (wJob.status === "COMPLETED") {
    await prisma.cloudflareDeployment
      .updateMany({
        where: { userId },
        data: { lastSuccessfulJobAt: new Date() },
      })
      .catch(() => {});
  }
}
