import { redactSecrets, verifyWorkerAuth } from "./auth";
import { jobPayloadKey, loadCheckpoint, requestCancellation } from "./checkpoint-manager";
import {
  deleteWorkspaceFile,
  getWorkspaceIndex,
  normalizeRelPath,
  pushToHuggingFaceSnapshot,
  readWorkspaceFile,
  restoreFromHuggingFaceIfNeeded,
  writeWorkspaceFile,
} from "./hf-sync";
// Exported so the bundle carries the Durable Object class (the
// AGENT_JOB_STATE namespace binding targets it by name).
export { AgentJobState } from "./job-state-do";
import { getJobEvents, getJobRecord, saveJobRecord, streamJobEvents, transitionJobStatus } from "./job-manager";
import { processQueueJobMessage } from "./job-processor";
import { handleQueueBatch } from "./queue-consumer";
import type {
  ExecutionContext,
  MessageBatch,
  QueueJobMessage,
  WorkerEnv,
  WorkerJobRecord,
  WorkerJobSubmission,
} from "./types";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function isTerminalJobRecord(job: { status?: string } | null): boolean {
  return job?.status === "COMPLETED" || job?.status === "FAILED" || job?.status === "CANCELLED";
}

const worker = {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/health" && request.method === "GET") {
      let kvConnected = false;
      try {
        await env.AGENT_STATE.list({ limit: 1 });
        kvConnected = Boolean(env.AGENT_STATE);
      } catch {
        kvConnected = false;
      }
      const queueConnected = Boolean(env.AGENT_QUEUE);
      return json({
        ok: kvConnected && queueConnected,
        success: kvConnected && queueConnected,
        service: "onyx-agent",
        status: kvConnected && queueConnected ? "healthy" : "degraded",
        queue: queueConnected ? "connected" : "disconnected",
        kv: kvConnected ? "connected" : "disconnected",
        bindings: {
          kv: kvConnected,
          queue: queueConnected,
          hfConfigured: Boolean(env.HF_TOKEN?.trim()),
          e2bConfigured: Boolean(env.E2B_API_KEY?.trim()),
        },
        version: env.ONYX_VERSION || "1.0.0",
        buildId: env.ONYX_BUILD_ID || "dev",
        workerName: env.WORKER_NAME || "onyx-agent",
      });
    }

    const authed = await verifyWorkerAuth(request, env);
    if (!authed) {
      return json({ error: "Unauthorized" }, 401);
    }

    try {
      if (path === "/jobs/submit" && request.method === "POST") {
        const submission = (await request.json()) as WorkerJobSubmission;
        if (!submission?.jobId || !submission?.userId || !submission?.workspaceId) {
          return json({ error: "Missing jobId, userId, or workspaceId" }, 400);
        }

        const now = Date.now();
        const initial: WorkerJobRecord = {
          jobId: submission.jobId,
          userId: submission.userId,
          deploymentId: submission.deploymentId || "",
          conversationId: submission.conversationId || "",
          workspaceId: submission.workspaceId,
          objective: (submission.userMessage || "").slice(0, 240),
          status: "CREATED",
          attempt: 1,
          maxRounds: submission.maxRounds ?? 24,
          currentRound: 0,
          checkpointId: "",
          checkpointSeq: 0,
          lastEventSeq: 0,
          hfSnapshotBefore: null,
          hfSnapshotAfter: null,
          error: null,
          createdAt: now,
          updatedAt: now,
          startedAt: null,
          completedAt: null,
          lastProgressAt: now,
        };

        await env.AGENT_STATE.put(jobPayloadKey(submission.jobId), JSON.stringify(submission), {
          expirationTtl: 60 * 60 * 24 * 14,
        });
        await saveJobRecord(env, initial);
        const queued = await transitionJobStatus(env, initial, "QUEUED");

        // INSTANT START (2026-12-25 latency fix): run the first attempt
        // INLINE in this invocation instead of round-tripping through the
        // queue (measured ~5s of queue delivery before the job even
        // started — on top of KV's 60s read cache, an instant model took
        // ~1min to become visible end-to-end). The DO-backed event log
        // makes every step immediately visible to the polling client.
        // Continuations, retries and resumed jobs still go through the
        // queue (durable, non-interactive paths); if this inline task is
        // killed with the isolate, the app's stalled-run recovery resumes
        // the job from its checkpoint through the queue.
        ctx.waitUntil(
          processQueueJobMessage(
            env,
            { jobId: submission.jobId, action: "start", attempt: 1 },
            `inline:${submission.jobId}:${Date.now()}`,
          ).catch(async (err) => {
            const message = err instanceof Error ? err.message : String(err);
            const record = await getJobRecord(env, submission.jobId).catch(() => null);
            if (record && !["COMPLETED", "FAILED", "CANCELLED"].includes(record.status)) {
              const failed = await transitionJobStatus(env, record, "FAILED", {
                error: message,
                completedAt: Date.now(),
              }).catch(() => null);
              if (failed) {
                const { appendJobEvents } = await import("./job-manager");
                await appendJobEvents(env, failed, [
                  { type: "error", data: { message } },
                  { type: "done", data: { status: "FAILED", error: message } },
                ]).catch(() => {});
              }
            }
          }),
        );

        return json({
          accepted: true,
          jobId: queued.jobId,
          status: "queued",
          job: queued,
        });
      }

      if (path === "/jobs/status" && request.method === "GET") {
        const jobId = url.searchParams.get("jobId") || "";
        const job = await getJobRecord(env, jobId);
        if (!job) return json({ error: "Job not found" }, 404);
        const checkpoint = await loadCheckpoint(env, jobId, job.checkpointId);
        return json({ job, checkpoint });
      }

      if (path === "/jobs/stream" && request.method === "GET") {
        const jobId = url.searchParams.get("jobId") || "";
        const after = Number(url.searchParams.get("after") ?? "0") || 0;
        // LIVE SSE (2026-12-26 real-time delivery PRD): ONE DO request for
        // the whole subscription — the DO replays everything after the
        // cursor, then broadcasts appended events directly to this stream.
        // Replaces the wait-poll loop below (2 DO reads per 150ms), which
        // exhausted the Durable Objects free-tier daily request quota in a
        // handful of runs — throttled appends then failed silently mid-run
        // and finished jobs landed as one accumulated blob. /jobs/events
        // stays for older app builds and non-streaming readers.
        try {
          const sse = await streamJobEvents(env, jobId, after);
          return new Response(sse.body, {
            status: 200,
            headers: {
              "content-type": "text/event-stream; charset=utf-8",
              "cache-control": "no-cache, no-transform",
              "x-accel-buffering": "no",
            },
          });
        } catch (err) {
          return json({ error: err instanceof Error ? err.message : String(err) }, 502);
        }
      }

      if (path === "/jobs/events" && request.method === "GET") {
        const jobId = url.searchParams.get("jobId") || "";
        const after = Number(url.searchParams.get("after") ?? "0") || 0;
        // REAL-TIME DELIVERY (2026-12-26 streaming PRD): `wait=1` turns the
        // endpoint into a LONG-POLL — hold the connection open (up to
        // `timeoutMs`, default 20s, capped at 25s) and return the INSTANT
        // new events land in the Durable Object or the job goes terminal.
        // The client bridge no longer needs its own poll interval: each
        // response carries the next `after` cursor and the cycle repeats.
        const wait = url.searchParams.get("wait") === "1";
        const timeoutMs = Math.min(
          Math.max(Number(url.searchParams.get("timeoutMs") ?? "20000") || 20000, 1000),
          25000,
        );

        const read = () => Promise.all([getJobRecord(env, jobId), getJobEvents(env, jobId, after)]);

        let [job, events] = await read();
        if (!job) return json({ error: "Job not found" }, 404);

        if (wait) {
          const deadline = Date.now() + timeoutMs;
          while (events.length === 0 && !isTerminalJobRecord(job) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 150));
            [job, events] = await read();
          }
          return json({ job, events, longPoll: true });
        }
        return json({ job, events });
      }

      if (path === "/jobs/cancel" && request.method === "POST") {
        const body = (await request.json()) as { jobId?: string };
        const jobId = body.jobId || "";
        await requestCancellation(env, jobId);
        const job = await getJobRecord(env, jobId);
        if (job && (job.status === "CREATED" || job.status === "QUEUED" || job.status === "PAUSED")) {
          const cancelled = await transitionJobStatus(env, job, "CANCELLED", {
            completedAt: Date.now(),
          });
          return json({ ok: true, job: cancelled });
        }
        return json({ ok: true, status: "cancel_requested", job });
      }

      if (path === "/jobs/resume" && request.method === "POST") {
        const body = (await request.json()) as { jobId?: string };
        const jobId = body.jobId || "";
        const job = await getJobRecord(env, jobId);
        if (!job) return json({ error: "Job not found" }, 404);
        if (job.status === "COMPLETED" || job.status === "CANCELLED") {
          return json({ error: `Job already ${job.status}` }, 409);
        }
        const queued = await transitionJobStatus(env, job, "QUEUED", {
          attempt: job.attempt + 1,
          error: null,
        });
        await env.AGENT_QUEUE.send({
          jobId: queued.jobId,
          action: queued.checkpointId ? "continue" : "start",
          checkpointId: queued.checkpointId || undefined,
          attempt: queued.attempt,
        });
        return json({ accepted: true, jobId: queued.jobId, status: "queued", job: queued });
      }

      if (path === "/workspace/tree" && request.method === "GET") {
        const workspaceId = url.searchParams.get("workspaceId") || "";
        if (!workspaceId) return json({ error: "workspaceId required" }, 400);
        const index = await getWorkspaceIndex(env, workspaceId);
        return json({ workspaceId, files: Object.values(index.files), dirs: index.dirs });
      }

      if (path === "/workspace/files" && request.method === "GET") {
        const workspaceId = url.searchParams.get("workspaceId") || "";
        const rel = normalizeRelPath(url.searchParams.get("path") || "");
        const content = await readWorkspaceFile(env, workspaceId, rel);
        if (content === null) return json({ error: "File not found" }, 404);
        return json({ workspaceId, path: rel, content });
      }

      if (path === "/workspace/files" && request.method === "POST") {
        const body = (await request.json()) as {
          workspaceId?: string;
          path?: string;
          content?: string;
        };
        if (!body.workspaceId || !body.path) {
          return json({ error: "workspaceId and path are required" }, 400);
        }
        const written = await writeWorkspaceFile(
          env,
          body.workspaceId,
          body.path,
          body.content ?? "",
        );
        return json({ ok: true, ...written });
      }

      if (path === "/workspace/files" && request.method === "DELETE") {
        const body = (await request.json()) as { workspaceId?: string; path?: string };
        if (!body.workspaceId || !body.path) {
          return json({ error: "workspaceId and path are required" }, 400);
        }
        await deleteWorkspaceFile(env, body.workspaceId, body.path);
        return json({ ok: true });
      }

      if (path === "/workspace/sync" && request.method === "POST") {
        const body = (await request.json()) as {
          workspaceId?: string;
          action?: "push" | "restore";
          hfRepo?: string | null;
          summary?: string;
        };
        if (!body.workspaceId) return json({ error: "workspaceId is required" }, 400);
        if (body.action === "restore") {
          const restored = await restoreFromHuggingFaceIfNeeded(
            env,
            body.workspaceId,
            body.hfRepo,
          );
          return json(restored);
        }
        const pushed = await pushToHuggingFaceSnapshot(env, body.workspaceId, {
          explicitRepo: body.hfRepo,
          summary: body.summary,
        });
        return json(pushed, pushed.ok ? 200 : 502);
      }

      return json({ error: "Not found" }, 404);
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), env);
      return json({ error: msg }, 500);
    }
  },

  async queue(
    batch: MessageBatch<QueueJobMessage>,
    env: WorkerEnv,
    ctx: ExecutionContext,
  ): Promise<void> {
    await handleQueueBatch(batch, env, ctx);
  },
};

export default worker;
