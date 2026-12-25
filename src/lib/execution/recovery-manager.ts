import type { WorkerJobRecord } from "../../../cloudflare/types";
import type { WorkerDeploymentContext } from "../cloudflare/deployment-record";
import { executionManager } from "./execution-manager";
import { isTerminalJobStatus, type ExecutionJobRecord } from "./execution-interface";
import { syncWorkerJobStateToDb } from "./checkpoint-manager";

/** Nudge a stalled job back onto the queue. Stateless: the worker context
 *  arrives from the caller's browser vault. */
export async function recoverJobIfStalled(
  userId: string,
  jobId: string,
  worker?: WorkerDeploymentContext | null,
): Promise<{ recovered: boolean; job: ExecutionJobRecord | null; reason?: string }> {
  const current = await executionManager.getJobStatus(userId, jobId, worker);
  if (!current) return { recovered: false, job: null, reason: "not_found" };
  if (isTerminalJobStatus(current.status)) {
    return { recovered: false, job: current, reason: "already_terminal" };
  }

  await syncWorkerJobStateToDb(userId, {
    jobId,
    status: "RECOVERING",
  } as WorkerJobRecord).catch(() => {});

  await executionManager.resumeJob(userId, jobId, worker);
  const refreshed = await executionManager.getJobStatus(userId, jobId, worker);
  return { recovered: true, job: refreshed };
}
