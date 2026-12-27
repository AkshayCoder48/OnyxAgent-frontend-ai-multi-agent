import { randomUUID } from "node:crypto";
import { callWorkerSigned } from "@/lib/cloudflare";
import type { WorkerDeploymentContext } from "@/lib/cloudflare/deployment-record";
import type { WorkerJobEvent, WorkerJobRecord } from "../../../cloudflare/types";
import { syncWorkerJobStateToDb } from "./checkpoint-manager";
import {
  isTerminalJobStatus,
  type ExecutionAdapter,
  type ExecutionJobEvent,
  type ExecutionJobInput,
  type ExecutionJobPollResult,
  type ExecutionJobRecord,
  type ExecutionSubmitResult,
} from "./execution-interface";
import { translateWorkerEventForClient, type WorkerLaneEvent } from "./worker-event-vocabulary";
import {
  createBackgroundJob,
  getBackgroundJobForUser,
  mapDbJobToRecord,
  mapWorkerJobToRecord,
  persistWorkerEventsToDb,
  readDurableJobEvents,
} from "./job-manager";

/**
 * Cloudflare background execution — the user's dedicated Worker (with its
 * KV namespace) is the ORCHESTRATOR and the durable source of truth. The
 * workerUrl + signing secret arrive with each request from the caller's
 * browser vault (BYOK: the app server keeps no deployment state, and the
 * reference Vercel deployment runs without DATABASE_URL). The Prisma
 * BackgroundJob/JobEvent tables are an OPTIONAL best-effort mirror — every
 * mirror call no-ops when no database is configured.
 */
export class CloudflareExecutionAdapter implements ExecutionAdapter {
  async submitJob(input: ExecutionJobInput): Promise<ExecutionSubmitResult> {
    const worker = input.worker;
    if (!worker?.workerUrl || !worker.workerAuthSecret) {
      throw new Error(
        "Cloudflare Worker infrastructure is not connected. Connect Cloudflare in Settings -> API Keys first.",
      );
    }

    const jobId = input.jobId || `job_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    // Best-effort app-side mirror; null when no database is configured.
    const dbRow = await createBackgroundJob({
      id: jobId,
      userId: input.userId,
      deploymentId: "browser-vault",
      conversationId: input.conversationId,
      workspaceId: input.workspaceId,
      executionMode: input.executionMode || "background",
      objective: input.userMessage,
    });

    const submitBody = JSON.stringify({
      jobId,
      userId: input.userId,
      deploymentId: "browser-vault",
      conversationId: input.conversationId,
      workspaceId: input.workspaceId,
      executionMode: input.executionMode || "background",
      userMessage: input.userMessage,
      systemPrompt: input.systemPrompt,
      history: input.history ?? [],
      provider: input.provider,
      toolsEnabled: input.toolsEnabled ?? true,
      maxRounds: input.maxRounds ?? 24,
      hfRepo: input.hfRepo ?? null,
      e2bApiKey: input.e2bApiKey || undefined,
      appUrl: input.appUrl || undefined,
    });
    // One retry: a Worker fresh off an auto-upgrade can 404/500 for a few
    // seconds while workers.dev propagates the new script across colos —
    // a one-time blip must not fail the job submit.
    let workerRes = await callWorkerSigned(worker.workerUrl, worker.workerAuthSecret, "/jobs/submit", {
      method: "POST",
      body: submitBody,
    });
    if (!workerRes.ok && (workerRes.status === 404 || workerRes.status >= 500)) {
      await new Promise((r) => setTimeout(r, 1_500));
      workerRes = await callWorkerSigned(worker.workerUrl, worker.workerAuthSecret, "/jobs/submit", {
        method: "POST",
        body: submitBody,
      });
    }

    if (!workerRes.ok) {
      const errText = await workerRes.text().catch(() => "");
      const msg = `Cloudflare Worker rejected job submission (${workerRes.status}): ${errText.slice(0, 200)}`;
      await syncWorkerJobStateToDb(input.userId, {
        jobId,
        status: "FAILED",
        error: msg,
      } as WorkerJobRecord).catch(() => {});
      throw new Error(msg);
    }

    const body = (await workerRes.json()) as {
      accepted: boolean;
      jobId: string;
      status: string;
      job?: WorkerJobRecord;
    };

    if (body.job) {
      await syncWorkerJobStateToDb(input.userId, body.job).catch(() => {});
    }

    const updated = (await getBackgroundJobForUser(input.userId, jobId)) ?? dbRow;
    const status = updated?.status ?? body.status ?? "QUEUED";
    // When no database mirror exists (BYOK reference deployment), build the
    // record directly from the Worker's own response.
    const fallbackWorkerJob: WorkerJobRecord =
      body.job ?? {
        jobId,
        userId: input.userId,
        deploymentId: "browser-vault",
        conversationId: input.conversationId,
        workspaceId: input.workspaceId,
        objective: input.userMessage,
        status: (body.status ?? "QUEUED") as WorkerJobRecord["status"],
        attempt: 1,
        maxRounds: input.maxRounds ?? 24,
        currentRound: 0,
        checkpointId: "",
        checkpointSeq: 0,
        lastEventSeq: 0,
        hfSnapshotBefore: null,
        hfSnapshotAfter: null,
        error: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        startedAt: null,
        completedAt: null,
        lastProgressAt: Date.now(),
      };
    return {
      accepted: Boolean(body.accepted),
      jobId,
      status,
      job: updated
        ? mapDbJobToRecord(updated, body.job?.currentRound ?? 0)
        : mapWorkerJobToRecord(fallbackWorkerJob),
    };
  }

  async getJobStatus(
    userId: string,
    jobId: string,
    worker?: WorkerDeploymentContext,
  ): Promise<ExecutionJobRecord | null> {
    const dbRow = await getBackgroundJobForUser(userId, jobId);
    if (dbRow && isTerminalJobStatus(dbRow.status)) {
      return mapDbJobToRecord(dbRow);
    }

    if (worker?.workerUrl && worker.workerAuthSecret) {
      try {
        const res = await callWorkerSigned(
          worker.workerUrl,
          worker.workerAuthSecret,
          `/jobs/status?jobId=${encodeURIComponent(jobId)}`,
          { method: "GET" },
        );
        if (res.ok) {
          const data = (await res.json()) as { job?: WorkerJobRecord };
          if (data.job) {
            await syncWorkerJobStateToDb(userId, data.job).catch(() => {});
            const fresh = await getBackgroundJobForUser(userId, jobId);
            if (fresh) return mapDbJobToRecord(fresh, data.job.currentRound);
            return mapWorkerJobToRecord(data.job);
          }
        }
      } catch {
        // fall back to the persisted mirror (may be null without a DB)
      }
    }

    return dbRow ? mapDbJobToRecord(dbRow) : null;
  }

  async getJobEvents(
    userId: string,
    jobId: string,
    afterSeq = 0,
    worker?: WorkerDeploymentContext,
  ): Promise<ExecutionJobEvent[]> {
    if (worker?.workerUrl && worker.workerAuthSecret) {
      try {
        const res = await callWorkerSigned(
          worker.workerUrl,
          worker.workerAuthSecret,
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
            await syncWorkerJobStateToDb(userId, payload.job).catch(() => {});
          }
          if (payload.events?.length) {
            // VOCABULARY TRANSLATION (the stuck-at-working / empty-landing
            // fix): the Worker emits its own event types (text_delta,
            // thinking_delta, tool_call, tool_result) while the client's
            // live bridge, processor and landing assembler all speak the
            // sandbox vocabulary. Without this mapping a Cloudflare-lane run
            // painted nothing live and landed with an empty bubble even
            // though the Worker held a full event log.
            return payload.events.map((ev) => {
              const t = translateWorkerEventForClient(ev as WorkerLaneEvent);
              return {
                seq: t.seq,
                type: t.type,
                timestamp: t.timestamp,
                data: t.data,
              } as ExecutionJobEvent;
            });
          }
        }
      } catch {
        // fall back to durable mirror events below
      }
    }

    return readDurableJobEvents(jobId, afterSeq);
  }

  async pollJobEvents(
    userId: string,
    jobId: string,
    afterSeq = 0,
    worker?: WorkerDeploymentContext | null,
    waitMs = 20_000,
  ): Promise<ExecutionJobPollResult> {
    // No worker record at all (cold serverless instance without the
    // header-warmed context) means we NEVER contacted the Worker — the
    // job's true status is UNKNOWN, not "confirmed missing". Treating it
    // as confirmed-missing made the bridge emit a bogus terminal
    // done{FAILED} on window rollover, permanently killing the client's
    // live pump on long jobs.
    const haveWorker = Boolean(worker?.workerUrl && worker.workerAuthSecret);
    let transportFailed = false;
    if (haveWorker && worker) {
      try {
        // Hold the connection open on the Worker (wait=1) — the response
        // returns the instant events land in the Durable Object. The fetch
        // budget must exceed the Worker-side long-poll window (25s cap).
        const holdMs = Math.min(Math.max(waitMs, 1000), 25_000);
        const res = await callWorkerSigned(
          worker.workerUrl,
          worker.workerAuthSecret,
          `/jobs/events?jobId=${encodeURIComponent(jobId)}&after=${afterSeq}&wait=1&timeoutMs=${holdMs}`,
          { method: "GET", signal: AbortSignal.timeout(holdMs + 8_000) },
        );
        if (res.ok) {
          const payload = (await res.json()) as {
            job?: WorkerJobRecord;
            events?: WorkerJobEvent[];
            longPoll?: boolean;
          };
          if (payload.events?.length) {
            await persistWorkerEventsToDb(jobId, payload.events);
          }
          if (payload.job) {
            await syncWorkerJobStateToDb(userId, payload.job).catch(() => {});
          }
          const events = (payload.events ?? []).map((ev) => {
            const t = translateWorkerEventForClient(ev as WorkerLaneEvent);
            return {
              seq: t.seq,
              type: t.type,
              timestamp: t.timestamp,
              data: t.data,
            } as ExecutionJobEvent;
          });
          return {
            events,
            job: payload.job ? mapWorkerJobToRecord(payload.job) : null,
            longPoll: payload.longPoll === true,
          };
        }
        // Worker answered but not OK (5xx/429) — status unknown, not dead.
        transportFailed = true;
      } catch {
        // network / timeout — fall through to the one-shot poll below
        transportFailed = true;
      }
    }
    // Fallback (old Worker without long-poll, or transport failure): a
    // single immediate read — the bridge applies its own short interval.
    const events = await this.getJobEvents(userId, jobId, afterSeq, worker ?? undefined);
    const job = await this.getJobStatus(userId, jobId, worker ?? undefined);
    return {
      events,
      job,
      longPoll: false,
      // The Worker was unreachable (or never contacted — no worker
      // record) AND the DB mirror has nothing — the status is UNKNOWN, not
      // FAILED. A transient blip mid-run must not kill the client's live
      // view (the job keeps running server-side).
      jobUnknown: (transportFailed || !haveWorker) && !job,
    };
  }

  async cancelJob(
    userId: string,
    jobId: string,
    worker?: WorkerDeploymentContext,
  ): Promise<{ ok: boolean; status: string }> {
    const dbRow = await getBackgroundJobForUser(userId, jobId);

    if (worker?.workerUrl && worker.workerAuthSecret) {
      try {
        const res = await callWorkerSigned(
          worker.workerUrl,
          worker.workerAuthSecret,
          "/jobs/cancel",
          {
            method: "POST",
            body: JSON.stringify({ jobId }),
          },
        );
        if (res.ok) {
          const data = (await res.json()) as { job?: WorkerJobRecord };
          if (data.job) {
            await syncWorkerJobStateToDb(userId, data.job).catch(() => {});
            return { ok: true, status: data.job.status };
          }
        }
      } catch {
        // fallback below
      }
    }

    if (!dbRow && !worker?.workerUrl) return { ok: false, status: "not_found" };
    await syncWorkerJobStateToDb(userId, {
      jobId,
      status: "CANCELLED",
      completedAt: Date.now(),
    } as WorkerJobRecord).catch(() => {});
    return { ok: true, status: "CANCELLED" };
  }

  async resumeJob(
    userId: string,
    jobId: string,
    worker?: WorkerDeploymentContext,
  ): Promise<{ accepted: boolean; status: string }> {
    if (!worker?.workerUrl || !worker.workerAuthSecret) {
      throw new Error("Cloudflare infrastructure unavailable");
    }

    const res = await callWorkerSigned(
      worker.workerUrl,
      worker.workerAuthSecret,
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
      await syncWorkerJobStateToDb(userId, payload.job).catch(() => {});
    }
    return { accepted: Boolean(payload.accepted), status: payload.job?.status || "QUEUED" };
  }
}
