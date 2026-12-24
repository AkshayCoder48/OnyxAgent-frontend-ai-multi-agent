import { executionManager } from "./execution-manager";
import { isTerminalJobStatus, type ExecutionJobRecord } from "./execution-interface";
import { prisma } from "@/lib/prisma/client";

export async function recoverJobIfStalled(
  userId: string,
  jobId: string,
): Promise<{ recovered: boolean; job: ExecutionJobRecord | null; reason?: string }> {
  const current = await executionManager.getJobStatus(userId, jobId);
  if (!current) return { recovered: false, job: null, reason: "not_found" };
  if (isTerminalJobStatus(current.status)) {
    return { recovered: false, job: current, reason: "already_terminal" };
  }

  await prisma.backgroundJob.updateMany({
    where: { id: jobId, userId },
    data: { status: "RECOVERING" },
  });

  await executionManager.resumeJob(userId, jobId);
  const refreshed = await executionManager.getJobStatus(userId, jobId);
  return { recovered: true, job: refreshed };
}
