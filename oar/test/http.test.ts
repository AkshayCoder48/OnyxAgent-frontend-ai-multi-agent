/**
 * HTTP surface integration suite — the full Fastify app with injected
 * (fake-sandbox) dependencies, driven through app.inject() (no sockets):
 *
 *  · auth gate: no token → 401; bad token → 401; bearer → 200
 *  · health is public; stats requires auth
 *  · job submission → job row + viewer token; duplicate idempotency key
 *    returns the SAME job (existing=true)
 *  · SSE replay after completion: ?after= semantics — the union of two
 *    connections is exactly the event log (no gaps, no duplicates)
 *  · a viewer token authorizes ITS job's stream — not another job's
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import Fastify from "fastify";
import { openDb, type OarDb } from "../src/persistence/db.js";
import { JobManager, SessionManager } from "../src/orchestrator/job-manager.js";
import { SubagentManager } from "../src/orchestrator/subagent-manager.js";
import { EventStore } from "../src/streaming/event-store.js";
import { ExecutionEngine } from "../src/orchestrator/execution-engine.js";
import { registerRoutes, type OarDeps } from "../src/server/routes.js";
import type { OarConfig } from "../src/config.js";
import { FakeProvider, waitFor } from "./helpers/fake-sandbox.js";

const SECRET = "http-test-secret";
const E2B_KEY = "e2b-test-key";

let dir: string;
let db: OarDb;
let app: ReturnType<typeof Fastify>;
let deps: OarDeps;
let jobs: JobManager;

function makeDeps(over: Partial<OarConfig> = {}): OarDeps {
  const cfg: OarConfig = {
    port: 8799,
    host: "127.0.0.1",
    sharedSecret: SECRET,
    dataDir: dir,
    allowedOrigin: null,
    viewerTokenTtlMs: 60_000,
    tailIntervalMs: 15,
    heartbeatIntervalMs: 10_000,
    maxConcurrentJobs: 4,
    e2bApiKey: E2B_KEY,
    e2bTemplateId: null,
    staleProgressMs: 45 * 60_000,
    tlsCert: null,
    tlsKey: null,
    ...over,
  };
  jobs = new JobManager(db.sqlite);
  const sessions = new SessionManager(db.sqlite);
  const events = new EventStore(db.sqlite);
  const engine = new ExecutionEngine(cfg, jobs, sessions, events, new FakeProvider(() => ({ mode: "complete", deltaCount: 3 })));
  const subagents = new SubagentManager(db.sqlite, jobs, engine, events);
  return { cfg, jobs, sessions, events, engine, subagents, startedAt: Date.now() };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "oar-http-"));
  db = openDb(dir);
  deps = makeDeps();
  app = Fastify();
  registerRoutes(app, deps);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

function jobBody(over: Record<string, unknown> = {}) {
  return {
    userId: "u1",
    conversationId: "conv1",
    prompt: "say hi",
    provider: "freeai",
    model: "m1",
    execId: "x_http0000001",
    idempotencyKey: `idem-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    runConfig: {
      e2b_api_key: E2B_KEY,
      chat_url: "https://example.invalid/v1/chat/completions",
      model: "m1",
    },
    ...over,
  };
}

describe("HTTP surface", () => {
  it("health is public; stats requires auth", async () => {
    const health = await app.inject({ method: "GET", url: "/oar/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json().ok).toBe(true);

    const noAuth = await app.inject({ method: "GET", url: "/oar/stats" });
    expect(noAuth.statusCode).toBe(401);
    const bad = await app.inject({
      method: "GET",
      url: "/oar/stats",
      headers: { authorization: "Bearer wrong" },
    });
    expect(bad.statusCode).toBe(401);

    const ok = await app.inject({
      method: "GET",
      url: "/oar/stats",
      headers: { authorization: `Bearer ${SECRET}` },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().jobsCompleted).toBe(0);
  });

  it("POST /oar/jobs: no auth → 401, bearer → job + viewer token", async () => {
    const rejected = await app.inject({ method: "POST", url: "/oar/jobs", payload: jobBody() });
    expect(rejected.statusCode).toBe(401);

    const accepted = await app.inject({
      method: "POST",
      url: "/oar/jobs",
      headers: { authorization: `Bearer ${SECRET}` },
      payload: jobBody(),
    });
    expect(accepted.statusCode).toBe(200);
    const body = accepted.json();
    expect(body.job.status).toBe("QUEUED");
    expect(body.job.jobId).toMatch(/^job_/);
    expect(typeof body.viewerToken).toBe("string");
    expect(body.existing).toBe(false);
  });

  it("a duplicate idempotency key returns the SAME job (existing=true)", async () => {
    const payload = jobBody({ idempotencyKey: "dup-key-1" });
    const first = await app.inject({
      method: "POST",
      url: "/oar/jobs",
      headers: { authorization: `Bearer ${SECRET}` },
      payload,
    });
    const second = await app.inject({
      method: "POST",
      url: "/oar/jobs",
      headers: { authorization: `Bearer ${SECRET}` },
      payload,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().job.jobId).toBe(first.json().job.jobId);
    expect(second.json().existing).toBe(true);
  });

  it("SSE replay: after completion, ?after=0 delivers the whole log once; ?after=k delivers only the tail", async () => {
    const submit = await app.inject({
      method: "POST",
      url: "/oar/jobs",
      headers: { authorization: `Bearer ${SECRET}` },
      payload: jobBody(),
    });
    const { job, viewerToken } = submit.json();
    await waitFor(() => jobs.get(job.jobId)!.status === "COMPLETED", 8000, "job COMPLETED");

    const full = await app.inject({
      method: "GET",
      url: `/oar/jobs/${job.jobId}/events?after=0&token=${encodeURIComponent(viewerToken)}`,
    });
    expect(full.statusCode).toBe(200);

    // Parse the SSE frames: one id per event, strictly ordered.
    const seqs = [...full.body.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    expect(seqs.length).toBeGreaterThan(4);
    expect(new Set(seqs).size).toBe(seqs.length); // no duplicates
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b)); // ordered
    expect(full.body).toContain("event: job.completed");

    // Reconnect at the midpoint: only the missing tail.
    const mid = seqs[Math.floor(seqs.length / 2)];
    const tail = await app.inject({
      method: "GET",
      url: `/oar/jobs/${job.jobId}/events?after=${mid}&token=${encodeURIComponent(viewerToken)}`,
    });
    const tailSeqs = [...tail.body.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    expect(tailSeqs.every((s) => s > mid)).toBe(true);
    expect(tailSeqs).toEqual(seqs.filter((s) => s > mid));
  });

  it("a viewer token for one job does not authorize another job's stream", async () => {
    const a = await app.inject({
      method: "POST",
      url: "/oar/jobs",
      headers: { authorization: `Bearer ${SECRET}` },
      payload: jobBody(),
    });
    const b = await app.inject({
      method: "POST",
      url: "/oar/jobs",
      headers: { authorization: `Bearer ${SECRET}` },
      payload: jobBody(),
    });
    const { job: jobA } = a.json();
    const { job: jobB, viewerToken: viewerB } = b.json();

    const wrong = await app.inject({
      method: "GET",
      url: `/oar/jobs/${jobA.jobId}/events?token=${encodeURIComponent(viewerB)}`,
    });
    expect([401, 404]).toContain(wrong.statusCode);

    const right = await app.inject({
      method: "GET",
      url: `/oar/jobs/${jobB.jobId}/events?token=${encodeURIComponent(viewerB)}`,
    });
    expect(right.statusCode).toBe(200);
  });

  it("GET /oar/jobs/:id answers with the job projection (bearer or viewer token)", async () => {
    const submit = await app.inject({
      method: "POST",
      url: "/oar/jobs",
      headers: { authorization: `Bearer ${SECRET}` },
      payload: jobBody(),
    });
    const { job, viewerToken } = submit.json();
    await waitFor(() => jobs.get(job.jobId)!.status === "COMPLETED", 8000, "job COMPLETED");

    const viaBearer = await app.inject({
      method: "GET",
      url: `/oar/jobs/${job.jobId}`,
      headers: { authorization: `Bearer ${SECRET}` },
    });
    expect(viaBearer.statusCode).toBe(200);
    expect(viaBearer.json().job.status).toBe("COMPLETED");
    expect(viaBearer.json().job.sandboxId).toMatch(/^sbx_/);

    const viaViewer = await app.inject({
      method: "GET",
      url: `/oar/jobs/${job.jobId}?token=${encodeURIComponent(viewerToken)}`,
    });
    expect(viaViewer.statusCode).toBe(200);

    // A viewer token in the Authorization header is NOT a bearer secret —
    // and the Authorization lane only accepts the shared secret.
    const viaHeader = await app.inject({
      method: "GET",
      url: `/oar/jobs/${job.jobId}`,
      headers: { authorization: `Bearer ${viewerToken}` },
    });
    expect(viaHeader.statusCode).toBe(404);

    const anon = await app.inject({ method: "GET", url: `/oar/jobs/${job.jobId}` });
    // 404, not 401 — an unauthorized caller must not learn the job exists.
    expect(anon.statusCode).toBe(404);
  });

  it("CORS + Private Network Access preflight is answered", async () => {
    const pre = await app.inject({
      method: "OPTIONS",
      url: "/oar/jobs",
      headers: { origin: "https://onyx.example.com", "access-control-request-method": "POST" },
    });
    expect(pre.statusCode).toBe(204);
    expect(pre.headers["access-control-allow-private-network"]).toBe("true");
    expect(pre.headers["access-control-allow-origin"]).toBe("https://onyx.example.com");
  });
});
