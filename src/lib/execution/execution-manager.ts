import { CloudflareExecutionAdapter } from "./cloudflare-execution";
import type { WorkerDeploymentContext } from "../cloudflare/deployment-record";
import type {
  ExecutionAdapter,
  ExecutionJobEvent,
  ExecutionJobInput,
  ExecutionJobRecord,
  ExecutionSubmitResult,
} from "./execution-interface";
import {
  listBackgroundJobsForConversation,
  listBackgroundJobsForUser,
  mapDbJobToRecord,
} from "./job-manager";

export class ExecutionManager {
  private readonly adapter: ExecutionAdapter;

  constructor(adapter: ExecutionAdapter = new CloudflareExecutionAdapter()) {
    this.adapter = adapter;
  }

  submitJob(input: ExecutionJobInput): Promise<ExecutionSubmitResult> {
    return this.adapter.submitJob(input);
  }

  getJobStatus(
    userId: string,
    jobId: string,
    worker?: WorkerDeploymentContext | null,
  ): Promise<ExecutionJobRecord | null> {
    return this.adapter.getJobStatus(userId, jobId, worker);
  }

  getJobEvents(
    userId: string,
    jobId: string,
    afterSeq = 0,
    worker?: WorkerDeploymentContext | null,
  ): Promise<ExecutionJobEvent[]> {
    return this.adapter.getJobEvents(userId, jobId, afterSeq, worker);
  }

  cancelJob(
    userId: string,
    jobId: string,
    worker?: WorkerDeploymentContext | null,
  ): Promise<{ ok: boolean; status: string }> {
    return this.adapter.cancelJob(userId, jobId, worker);
  }

  resumeJob(
    userId: string,
    jobId: string,
    worker?: WorkerDeploymentContext | null,
  ): Promise<{ accepted: boolean; status: string }> {
    return this.adapter.resumeJob(userId, jobId, worker);
  }

  async listJobs(userId: string, conversationId?: string | null): Promise<ExecutionJobRecord[]> {
    const rows = conversationId
      ? await listBackgroundJobsForConversation(userId, conversationId)
      : await listBackgroundJobsForUser(userId);
    return rows.map((r) => mapDbJobToRecord(r));
  }
}

export const executionManager = new ExecutionManager();
