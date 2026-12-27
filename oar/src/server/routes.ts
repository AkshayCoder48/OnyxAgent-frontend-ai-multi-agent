/**
 * OAR HTTP surface (PRD §10 + §12 + §16).
 *
 *  POST /oar/jobs                    create (idempotent) — bearer or app-signed
 *  GET  /oar/jobs/:jobId             status + lastSequence — bearer / viewer token / app-signed
 *  GET  /oar/jobs/:jobId/events      SSE — viewer token (browser) / bearer / app-signed
 *  POST /oar/jobs/:jobId/cancel      bearer or app-signed
 *  POST /oar/jobs/:jobId/pause       bearer or app-signed
 *  POST /oar/jobs/:jobId/resume      bearer or app-signed
 *  POST /oar/subagents              spawn a child job — bearer or app-signed
 *  GET  /oar/sessions/:sessionId     session + jobs — bearer or app-signed
 *  GET  /oar/health                  public liveness + platform
 *  GET  /oar/stats                   monitoring — bearer or app-signed
 *  OPTIONS *                         CORS preflight (Private Network Access aware)
 *
 * Auth accepts either scheme (see server/auth.ts):
 *  · `Authorization: Bearer <shared secret>` — the LOCAL STREAMING PROXY
 *    model (browser → device on the same network);
 *  · HMAC-SHA256 over method + path + exact body bytes + timestamp — the
 *    server-to-server model. A custom content-type parser keeps `req.body`
 *    as the raw string so the signature covers the exact received bytes.
 */
import type { FastifyInstance } from "fastify";
import type { OarConfig } from "../config.js";
import type { EventStore } from "../streaming/event-store.js";
import type { JobManager, SessionManager } from "../orchestrator/job-manager.js";
import type { ExecutionEngine } from "../orchestrator/execution-engine.js";
import type { SubagentManager } from "../orchestrator/subagent-manager.js";
import {
  mintViewerToken,
  verifyAppRequest,
  verifyBearerToken,
  verifyViewerToken,
} from "./auth.js";
import { openJobStream } from "../streaming/sse-transport.js";
import { TERMINAL_JOB_STATUSES, type OarJob, type OarJobStatus } from "../protocol.js";
import { runtimePlatform } from "./runtime-info.js";

export const OAR_VERSION = "0.1.0";

export interface OarDeps {
  cfg: OarConfig;
  jobs: JobManager;
  sessions: SessionManager;
  events: EventStore;
  engine: ExecutionEngine;
  subagents: SubagentManager;
  startedAt: number;
}

interface CreateJobBody {
  userId: string;
  conversationId: string;
  projectId?: string | null;
  prompt: string;
  provider?: string | null;
  model?: string | null;
  execId?: string;
  idempotencyKey?: string | null;
  parentJobId?: string | null;
  runConfig: Record<string, unknown>;
}

export function registerRoutes(app: FastifyInstance, deps: OarDeps): void {
  const { cfg, jobs, sessions, events, engine, subagents } = deps;

  // Keep JSON bodies as the raw string (signature input) and parse lazily.
  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (_req, body: string, done: (err: Error | null, result?: unknown) => void) => {
      done(null, body);
    },
  );

  // ── CORS + Private Network Access ─────────────────────────────────────
  // The Onyx web UI is usually HTTPS (Vercel); OAR on the LAN is usually
  // plain HTTP. Browsers then (a) preflight the cross-origin call and
  // (b) — since the page is public and the target private — send a Private
  // Network Access preflight. Both are answered here with the headers the
  // W3C PNA draft expects. `*` is safe: this server authenticates by
  // bearer token, never by ambient cookies.
  const corsOrigin = (reqOrigin: string | undefined): string => cfg.allowedOrigin ?? reqOrigin ?? "*";
  app.addHook("onRequest", async (req, reply) => {
    const origin = (req.headers.origin as string | undefined) ?? undefined;
    reply.header("access-control-allow-origin", corsOrigin(origin));
    reply.header("access-control-allow-methods", "GET, POST, OPTIONS");
    reply.header("access-control-allow-headers", "authorization, content-type, x-oar-timestamp, x-oar-signature, last-event-id, cache-control");
    reply.header("access-control-expose-headers", "x-oar-job-sequence");
  });
  app.options("/*", async (req, reply) => {
    // Chrome PNA preflight asks for private-network permission.
    reply.header("access-control-allow-private-network", "true");
    return reply.code(204).send();
  });

  const rawOf = (body: unknown): string => (typeof body === "string" ? body : "");
  const jsonOf = (body: unknown): Record<string, unknown> => {
    try {
      const parsed = JSON.parse(rawOf(body) || "{}") as Record<string, unknown>;
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  };

  const requireAppAuth = (req: { method: string; headers: Record<string, string | string[] | undefined>; url: string }, rawBody: string): boolean => {
    if (!cfg.sharedSecret) return process.env.OAR_ALLOW_NO_AUTH === "1";
    // Local streaming proxy model: the browser presents the shared secret
    // as a bearer token (Vercel cannot reach a device behind NAT — the
    // browser on the same network is the natural client).
    if (verifyBearerToken(req.headers["authorization"], cfg.sharedSecret)) return true;
    // Server-to-server model: HMAC signature over the exact bytes.
    const h = req.headers;
    const tsRaw = h["x-oar-timestamp"];
    const sigRaw = h["x-oar-signature"];
    const ts = Number(Array.isArray(tsRaw) ? tsRaw[0] : tsRaw);
    const sig = Array.isArray(sigRaw) ? sigRaw[0] : sigRaw;
    if (!ts || !sig) return false;
    const path = (req.url ?? "").split("?")[0];
    return verifyAppRequest({
      secret: cfg.sharedSecret,
      method: req.method,
      path,
      rawBody,
      timestamp: ts,
      signature: String(sig),
    });
  };

  /** A job READ is authorized by the bearer secret, an app signature (any
   * job the runtime owns), or a viewer token bound to exactly that job —
   * never the id alone (PRD §13). SSE connections may pass the bearer
   * secret or viewer token as `?token=` because EventSource cannot set
   * headers. */
  const authorizeJobRead = (
    req: { method: string; headers: Record<string, string | string[] | undefined>; url: string },
    jobId: string,
    query: Record<string, unknown>,
  ): OarJob | null => {
    if (!cfg.sharedSecret) {
      return process.env.OAR_ALLOW_NO_AUTH === "1" ? jobs.get(jobId) : null;
    }
    if (verifyBearerToken(req.headers["authorization"], cfg.sharedSecret)) {
      return jobs.get(jobId);
    }
    const h = req.headers;
    const tsRaw = h["x-oar-timestamp"];
    const sigRaw = h["x-oar-signature"];
    const ts = Number(Array.isArray(tsRaw) ? tsRaw[0] : tsRaw);
    const sig = Array.isArray(sigRaw) ? sigRaw[0] : sigRaw;
    if (ts && sig) {
      const path = (req.url ?? "").split("?")[0];
      if (
        verifyAppRequest({
          secret: cfg.sharedSecret,
          method: req.method,
          path,
          rawBody: "",
          timestamp: ts,
          signature: String(sig),
        })
      ) {
        return jobs.get(jobId);
      }
    }
    const token = query.token;
    if (typeof token === "string" && token) {
      if (token === cfg.sharedSecret) return jobs.get(jobId);
      const v = verifyViewerToken(cfg.sharedSecret, token, { jobId, aud: "sse" });
      return v.ok ? jobs.get(jobId) : null;
    }
    return null;
  };

  // ── Health (public) + stats (bearer / app-signed) ─────────────────────
  app.get("/oar/health", async () => ({
    ok: true,
    version: OAR_VERSION,
    runtime: runtimePlatform(),
    uptimeMs: Date.now() - deps.startedAt,
  }));

  app.get("/oar/stats", async (req, reply) => {
    if (!requireAppAuth(req, "")) return reply.code(401).send({ error: "unauthorized" });
    const s = engine.getStats();
    return {
      version: OAR_VERSION,
      runtime: runtimePlatform(),
      uptimeMs: Date.now() - deps.startedAt,
      jobsActive: s.active,
      jobsQueued: jobs.countByStatus("QUEUED"),
      jobsCompleted: jobs.countByStatus("COMPLETED"),
      jobsFailed: jobs.countByStatus("FAILED"),
      sseConnections: events.subscriberCount(),
      streamInterruptions: s.streamInterruptions,
      toolExecutions: s.toolExecutions,
      sandboxConnected: s.active > 0,
    };
  });

  // ── Job creation (idempotent) ───────────────────────────────────────────
  app.post("/oar/jobs", async (req, reply) => {
    const raw = rawOf(req.body);
    if (!requireAppAuth(req, raw)) return reply.code(401).send({ error: "unauthorized" });
    const body = jsonOf(req.body) as unknown as CreateJobBody;
    if (!body.userId || !body.conversationId || !body.prompt || !body.runConfig) {
      return reply.code(400).send({ error: "userId, conversationId, prompt and runConfig are required" });
    }
    const mintToken = (jobId: string): string | null =>
      cfg.sharedSecret
        ? mintViewerToken(cfg.sharedSecret, {
            userId: body.userId,
            jobId,
            aud: "sse",
            exp: Date.now() + cfg.viewerTokenTtlMs,
          })
        : null;

    // DUPLICATE SUBMISSION GUARD: the same idempotency key returns the
    // original job — never a second execution (PRD §7/§13).
    if (body.idempotencyKey) {
      const existing = jobs.findByIdempotencyKey(body.userId, body.idempotencyKey);
      if (existing) {
        return {
          job: publicJob(existing),
          existing: true,
          viewerToken: mintToken(existing.jobId),
          lastSequence: events.lastSequence(existing.jobId),
        };
      }
    }
    const session = sessions.getOrCreate(
      body.userId,
      body.conversationId,
      body.projectId ?? null,
      body.provider ?? null,
      body.model ?? null,
    );
    const execId =
      body.execId && /^[A-Za-z0-9_-]{4,80}$/.test(body.execId)
        ? body.execId
        : `x_oar${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const job = jobs.insert({
      sessionId: session.sessionId,
      userId: body.userId,
      projectId: body.projectId ?? null,
      conversationId: body.conversationId,
      parentJobId: body.parentJobId ?? null,
      isSubagent: Boolean(body.parentJobId),
      execId,
      prompt: body.prompt,
      runConfig: body.runConfig,
      idempotencyKey: body.idempotencyKey ?? null,
    });
    const submitted = engine.submit(job, session);
    return { job: publicJob(submitted), existing: false, viewerToken: mintToken(submitted.jobId), lastSequence: 0 };
  });

  // ── Job status ──────────────────────────────────────────────────────────
  app.get("/oar/jobs/:jobId", async (req, reply) => {
    const { jobId } = req.params as { jobId: string };
    const job = authorizeJobRead(req, jobId, req.query as Record<string, unknown>);
    if (!job) return reply.code(404).send({ error: "job not found or not authorized" });
    return {
      job: publicJob(job),
      lastSequence: events.lastSequence(jobId),
      paused: engine.isPaused(jobId),
    };
  });

  // ── SSE event stream ────────────────────────────────────────────────────
  app.get("/oar/jobs/:jobId/events", async (req, reply) => {
    const { jobId } = req.params as { jobId: string };
    const query = req.query as Record<string, unknown>;
    const job = authorizeJobRead(req, jobId, query);
    if (!job) return reply.code(404).send({ error: "job not found or not authorized" });

    const lastEventHeader = req.headers["last-event-id"];
    const afterRaw = query.after ?? (Array.isArray(lastEventHeader) ? lastEventHeader[0] : lastEventHeader) ?? 0;
    const afterSeq = Number(afterRaw) || 0;

    // Hijack the reply — this connection lives outside Fastify's lifecycle
    // for as long as the VIEWER keeps it open.
    reply.hijack();
    const origin = (req.headers.origin as string | undefined) ?? undefined;
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
      "access-control-allow-origin": corsOrigin(origin),
    });
    reply.raw.write(": connected\n\n");
    reply.raw.on("close", () => {
      /* viewer left — the job keeps running server-side (PRD §7) */
    });
    await openJobStream({
      events,
      job,
      afterSeq,
      send: (chunk) => reply.raw.write(chunk),
      close: () => reply.raw.end(),
      onClose: () => undefined,
      isTerminal: () =>
        TERMINAL_JOB_STATUSES.has((jobs.get(jobId)?.status ?? "RUNNING") as OarJobStatus),
    }).start();
  });

  // ── Job control ─────────────────────────────────────────────────────────
  const control = (action: "cancel" | "pause" | "resume") => {
    app.post(`/oar/jobs/:jobId/${action}`, async (req, reply) => {
      const raw = rawOf(req.body);
      if (!requireAppAuth(req, raw)) return reply.code(401).send({ error: "unauthorized" });
      const { jobId } = req.params as { jobId: string };
      const body = jsonOf(req.body);
      const job = jobs.get(jobId);
      if (!job) return reply.code(404).send({ error: "job not found" });
      const ok =
        action === "cancel"
          ? await engine.cancel(jobId, { force: body.force === true })
          : action === "pause"
            ? await engine.pause(jobId)
            : await engine.resume(jobId);
      return { ok, job: publicJob(jobs.get(jobId)!) };
    });
  };
  control("cancel");
  control("pause");
  control("resume");

  // ── Subagents (PRD §11) ─────────────────────────────────────────────────
  app.post("/oar/subagents", async (req, reply) => {
    const raw = rawOf(req.body);
    if (!requireAppAuth(req, raw)) return reply.code(401).send({ error: "unauthorized" });
    const body = jsonOf(req.body) as {
      parentJobId?: string;
      name?: string;
      prompt?: string;
      systemPrompt?: string;
      model?: string | null;
    };
    if (!body.parentJobId || !body.prompt) {
      return reply.code(400).send({ error: "parentJobId and prompt are required" });
    }
    const parent = jobs.get(body.parentJobId);
    if (!parent) return reply.code(404).send({ error: "parent job not found" });
    const session = sessions.get(parent.sessionId);
    if (!session) return reply.code(409).send({ error: "parent session missing" });
    const child = await subagents.create(
      parent,
      session,
      {
        name: body.name ?? "subagent",
        prompt: body.prompt,
        systemPrompt: body.systemPrompt,
        model: body.model ?? null,
      },
      (parent.runConfig ?? {}) as Record<string, unknown>,
    );
    return { job: publicJob(child) };
  });

  // ── Sessions ───────────────────────────────────────────────────────────
  app.get("/oar/sessions/:sessionId", async (req, reply) => {
    if (!requireAppAuth(req, "")) return reply.code(401).send({ error: "unauthorized" });
    const { sessionId } = req.params as { sessionId: string };
    const session = sessions.get(sessionId);
    if (!session) return reply.code(404).send({ error: "session not found" });
    const sessionJobs = jobs.listByConversation(session.userId, session.conversationId);
    return { session, jobs: sessionJobs.map((j) => publicJob(j)) };
  });
}

function publicJob(j: OarJob | null): Record<string, unknown> | null {
  if (!j) return null;
  return {
    jobId: j.jobId,
    sessionId: j.sessionId,
    userId: j.userId,
    conversationId: j.conversationId,
    parentJobId: j.parentJobId,
    isSubagent: j.isSubagent,
    status: j.status,
    sandboxId: j.sandboxId,
    execId: j.execId,
    error: j.error,
    lastEventSequence: j.lastEventSequence,
    createdAt: j.createdAt,
    startedAt: j.startedAt,
    completedAt: j.completedAt,
  };
}
