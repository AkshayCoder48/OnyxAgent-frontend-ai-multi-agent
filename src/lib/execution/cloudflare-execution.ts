import { randomUUID } from "node:crypto";
import { callWorkerSigned, getDeploymentWithSecrets } from "@/lib/cloudflare";
import { prisma } from "@/lib/prisma/client";
import type { WorkerJobEvent, WorkerJobRecord } from "../../../cloudflare/types";
import { syncWorkerJobStateToDb } from "./checkpoint-manager";
import {
  isTerminalJobStatus,
  type ExecutionAdapter,
  type ExecutionJobEvent,
  type ExecutionJobInput,
  type ExecutionJobRecord,
  type ExecutionSubmitResult,
} from "./execution-interface";
import {
  createBackgroundJob,
  getBackgroundJobForUser,
  mapDbJobToRecord,
  persistWorkerEventsToDb,
  readDurableJobEvents,
} from "./job-manager";

export class CloudflareExecutionAdapter implements ExecutionAdapter {
  async submitJob(input: ExecutionJobInput): Promise<ExecutionSubmitResult> {
    const ctx = await getDeploymentWithSecrets(input.userId);
    if (!ctx || !ctx.row.workerUrl || ctx.row.deploymentStatus === "DISCONNECTED") {
      throw new Error(
        "Cloudflare Worker infrastructure is not connected. Connect Cloudflare in Settings -> API Keys first.",
      );
    }

    const jobId = input.jobId || `job_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const dbRow = await createBackgroundJob({
      id: jobId,
      userId: input.userId,
      deploymentId: ctx.row.id,
      conversationId: input.conversationId,
      workspaceId: input.workspaceId,
      executionMode: input.executionMode || "background",
      objective: input.userMessage,
    });

    const workerRes = await callWorkerSigned(ctx.row.workerUrl, ctx.workerAuthSecret, "/jobs/submit", {
      method: "POST",
      body: JSON.stringify({
        jobId,
        userId: input.userId,
        deploymentId: ctx.row.id,
        conversationId: input.conversationId,
        workspaceId: input.workspaceId,
        executionMode: input.executionMode || "background",
        userMessage: input.userMessage,
        systemPrompt: input.systemPrompt,
        history: input.history ?? [],
        provider: input.provider,
        toolsEnabled: input.toolsEnabled ?? true,
        maxRounds: input.maxRounds ?? 24,
        hfRepo: input.hfRepo ?? (ctx.row.hfRepo || null),
        e2bApiKey: input.e2bApiKey || undefined,
      }),
    });

    if (!workerRes.ok) {
      const errText = await workerRes.text().catch(() => "");
      const msg = `Cloudflare Worker rejected job submission (${workerRes.status}): ${errText.slice(0, 200)}`;
      await prisma.backgroundJob.updateMany({
        where: { id: jobId, userId: input.userId },
        data: { status: "FAILED", error: msg, completedAt: new Date() },
      });
      throw new Error(msg);
    }

    const body = (await workerRes.json()) as {
      accepted: boolean;
      jobId: string;
      status: string;
      job?: WorkerJobRecord;
    };

    if (body.job) {
      await syncWorkerJobStateToDb(input.userId, body.job);
    } else {
      await prisma.backgroundJob.updateMany({
        where: { id: jobId, userId: input.userId },
        data: { status: "QUEUED" },
      });
    }

    const updated = (await getBackgroundJobForUser(input.userId, jobId)) ?? dbRow;
    return {
      accepted: Boolean(body.accepted),
      jobId,
      status: updated.status,
      job: mapDbJobToRecord(updated, body.job?.currentRound ?? 0),
    };
  }

  async getJobStatus(userId: string, jobId: string): Promise<ExecutionJobRecord | null> {
    const dbRow = await getBackgroundJobForUser(userId, jobId);
    if (!dbRow) return null;

    if (isTerminalJobStatus(dbRow.status)) {
      return mapDbJobToRecord(dbRow);
    }

    const ctx = await getDeploymentWithSecrets(userId).catch(() => null);
    if (!ctx?.row.workerUrl || ctx.row.deploymentStatus === "DISCONNECTED") {
      return mapDbJobToRecord(dbRow);
    }

    try {
      const res = await callWorkerSigned(
        ctx.row.workerUrl,
        ctx.workerAuthSecret,
        `/jobs/status?jobId=${encodeURIComponent(jobId)}`,
        { method: "GET" },
      );
      if (res.ok) {
        const data = (await res.json()) as { job?: WorkerJobRecord };
        if (data.job) {
          await syncWorkerJobStateToDb(userId, data.job);
          const fresh = (await getBackgroundJobForUser(userId, jobId)) ?? dbRow;
          return mapDbJobToRecord(fresh, data.job.currentRound);
        }
      }
    } catch {
      // fall back cleanly to persisted Prisma record
    }

    return mapDbJobToRecord(dbRow);
  }

  async getJobEvents(
    userId: string,
    jobId: string,
    afterSeq = 0,
  ): Promise<ExecutionJobEvent[]> {
    const dbRow = await getBackgroundJobForUser(userId, jobId);
    if (!dbRow) return [];

    if (!isTerminalJobStatus(dbRow.status)) {
      const ctx = await getDeploymentWithSecrets(userId).catch(() => null);
      if (ctx?.row.workerUrl && ctx.row.deploymentStatus !== "DISCONNECTED") {
        try {
          const res = await callWorkerSigned(
            ctx.row.workerUrl,
            ctx.workerAuthSecret,
            `/jobs/events?jobId=${encodeURIComponent(jobId)}&after=${afterSeq}`,
            { method: "GET" },
          );
          if (res.ok) {
            const payload = (await res.json()) as {
              job?: WorkerJobRecord;
              events?: WorkerJobEvent[];
            };
            if (payload.events?.length) {
              await persistWorkerEventsToDb(jobId, payload.events);
            }
            if (payload.job) {
              await syncWorkerJobStateToDb(userId, payload.job);
            }
          }
        } catch {
          // return durable events already synced
        }
      }
    }

    return readDurableJobEvents(jobId, afterSeq);
  }

  async cancelJob(userId: string, jobId: string): Promise<{ ok: boolean; status: string }> {
    const dbRow = await getBackgroundJobForUser(userId, jobId);
    if (!dbRow) return { ok: false, status: "not_found" };

    const ctx = await getDeploymentWithSecrets(userId).catch(() => null);
    if (ctx?.row.workerUrl && ctx.row.deploymentStatus !== "DISCONNECTED") {
      try {
        const res = await callWorkerSigned(
          ctx.row.workerUrl,
          ctx.workerAuthSecret,
          "/jobs/cancel",
          {
            method: "POST",
            body: JSON.stringify({ jobId }),
          },
        );
        if (res.ok) {
          const data = (await res.json()) as { job?: WorkerJobRecord };
          if (data.job) {
            await syncWorkerJobStateToDb(userId, data.job);
            return { ok: true, status: data.job.status };
          }
        }
      } catch {
        // fallback below
      }
    }

    await prisma.backgroundJob.updateMany({
      where: { id: jobId, userId },
      data: { status: "CANCELLED", completedAt: new Date() },
    });
    return { ok: true, status: "CANCELLED" };
  }

  async resumeJob(userId: string, jobId: string): Promise<{ accepted: boolean; status: string }> {
    const dbRow = await getBackgroundJobForUser(userId, jobId);
    if (!dbRow) throw new Error("Job not found");

    const ctx = await getDeploymentWithSecrets(userId);
    if (!ctx?.row.workerUrl || ctx.row.deploymentStatus === "DISCONNECTED") {
      throw new Error("Cloudflare infrastructure unavailable");
    }

    const res = await callWorkerSigned(
      ctx.row.workerUrl,
      ctx.workerAuthSecret,
      "/jobs/resume",
      {
        method: "POST",
        body: JSON.stringify({ jobId }),
      },
    );
    if (!res.ok) {
      const msg = await res.text().catch(() => "");
      throw new Error(`Resume failed (${res.status}): ${msg.slice(0, 180)}`);
    }

    const payload = (await res.json()) as { accepted: boolean; status: string; job?: WorkerJobRecord };
    if (payload.job) {
      await syncWorkerJobStateToDb(userId, payload.job);
    } else {
      await prisma.backgroundJob.updateMany({
        where: { id: jobId, userId },
        data: { status: "QUEUED", attempts: dbRow.attempts + 1 },
      });
    }
    return { accepted: Boolean(payload.accepted), status: payload.job?.status || "QUEUED" };
  }
}
