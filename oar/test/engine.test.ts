/**
 * Execution-engine behavioral suite — the PRD's hard promises, exercised
 * against the scripted in-memory sandbox with REAL timed deltas:
 *
 *  · FSM happy path + zero-viewer completion
 *  · incremental streaming (first delta lands long before completion)
 *  · honest failure classes: launch error, dead runner → FAILED (never
 *    fake-completed), runner-reported failure
 *  · cooperative cancel → CANCELLED (never COMPLETED)
 *  · pause honesty on this SDK version
 *  · sandbox handover (the app's sandbox id is CONNECTED to, not
 *    re-created)
 *  · bounded concurrency (the embedded queue)
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { openDb, type OarDb } from "../src/persistence/db.js";
import { JobManager, SessionManager } from "../src/orchestrator/job-manager.js";
import { EventStore } from "../src/streaming/event-store.js";
import { ExecutionEngine } from "../src/orchestrator/execution-engine.js";
import type { OarConfig } from "../src/config.js";
import { FakeProvider, FakeSandbox, waitFor } from "./helpers/fake-sandbox.js";

const SECRET = "test-e2b-key";

let dirs: string[] = [];
let db: OarDb;
let jobs: JobManager;
let sessions: SessionManager;
let events: EventStore;

function makeCfg(over: Partial<OarConfig> = {}): OarConfig {
  return {
    port: 8799,
    host: "127.0.0.1",
    sharedSecret: "secret",
    dataDir: ".",
    allowedOrigin: null,
    viewerTokenTtlMs: 60_000,
    tailIntervalMs: 15,
    heartbeatIntervalMs: 10_000,
    maxConcurrentJobs: 4,
    e2bApiKey: SECRET,
    e2bTemplateId: null,
    staleProgressMs: 45 * 60_000,
    tlsCert: null,
    tlsKey: null,
    ...over,
  };
}

function submitJob(runConfig: Record<string, unknown> = {}) {
  const session = sessions.getOrCreate("u1", "conv1", null, null, null);
  const job = jobs.insert({
    sessionId: session.sessionId,
    userId: "u1",
    projectId: null,
    conversationId: "conv1",
    execId: "x_testexec0001",
    prompt: "say hi",
    runConfig: { e2b_api_key: SECRET, ...runConfig },
  });
  return { session, job };
}

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "oar-engine-"));
  dirs.push(dir);
  db = openDb(dir);
  jobs = new JobManager(db.sqlite);
  sessions = new SessionManager(db.sqlite);
  events = new EventStore(db.sqlite);
});

afterAll(() => {
  db?.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("execution engine", () => {
  it("runs the full FSM to COMPLETED with ZERO connected viewers", async () => {
    const provider = new FakeProvider(() => ({ mode: "complete", deltaCount: 3 }));
    const engine = new ExecutionEngine(makeCfg(), jobs, sessions, events, provider);
    const { job } = submitJob();
    const queued = engine.submit(job, sessions.get(job.sessionId)!);
    expect(queued.status).toBe("QUEUED");

    await waitFor(() => jobs.get(job.jobId)!.status === "COMPLETED", 6000, "job COMPLETED");
    const final = jobs.get(job.jobId)!;
    expect(final.sandboxId).toBeTruthy();
    expect(final.completedAt).toBeGreaterThan(0);

    const log = events.eventsAfter(job.jobId, 0);
    const types = log.map((e) => e.type);
    expect(types[0]).toBe("job.created");
    expect(types).toContain("job.started");
    expect(types).toContain("agent.thinking"); // run.started + round.started
    expect(types.filter((t) => t === "agent.reasoning.delta")).toHaveLength(3);
    expect(types).toContain("agent.text.delta");
    expect(types[types.length - 1]).toBe("job.completed");
    const completed = log.find((e) => e.type === "job.completed")!;
    expect(completed.data.text).toBe("final answer");
    expect(completed.data.history).toEqual([{ role: "assistant", content: "final answer" }]);
  });

  it("streams incrementally: the first delta is persisted (and broadcast) long before the run completes", async () => {
    const provider = new FakeProvider(() => ({
      mode: "complete",
      deltaCount: 6,
      deltaDelayMs: 60, // ~420ms of scripted streaming
    }));
    const engine = new ExecutionEngine(makeCfg(), jobs, sessions, events, provider);
    const { job } = submitJob();

    let firstDeltaAt: number | null = null;
    let liveDeltas = 0;
    events.subscribe(job.jobId, (ev) => {
      if (ev.type === "agent.reasoning.delta") {
        liveDeltas += 1;
        if (firstDeltaAt === null) firstDeltaAt = ev.timestamp;
      }
    });

    engine.submit(job, sessions.get(job.sessionId)!);
    await waitFor(() => jobs.get(job.jobId)!.status === "COMPLETED", 8000, "completion");

    // The first delta arrived BEFORE the terminal event — and its timestamp
    // is durably persisted (persist-before-broadcast, provable after the
    // fact through the store).
    const log = events.eventsAfter(job.jobId, 0);
    const firstDelta = log.find((e) => e.type === "agent.reasoning.delta")!;
    const completed = log.find((e) => e.type === "job.completed")!;
    expect(firstDeltaAt).not.toBeNull();
    expect(firstDelta.timestamp).toBe(firstDeltaAt);
    expect(completed.timestamp - firstDelta.timestamp).toBeGreaterThan(150);
    expect(liveDeltas).toBeGreaterThanOrEqual(4);
  });

  it("fails the job when the runner never launches (launch error)", async () => {
    const provider = new FakeProvider(() => ({ mode: "launch-error" }));
    const engine = new ExecutionEngine(makeCfg(), jobs, sessions, events, provider);
    const { job } = submitJob();
    engine.submit(job, sessions.get(job.sessionId)!);

    await waitFor(() => jobs.get(job.jobId)!.status === "FAILED", 6000, "FAILED");
    const final = jobs.get(job.jobId)!;
    // the sandbox's own launch error propagates verbatim
    expect(final.error).toContain("runner.py");
    expect(events.eventsAfter(job.jobId, 0).at(-1)?.type).toBe("job.failed");
  });

  it("reports a dead runner as FAILED — never fake-completed", async () => {
    const provider = new FakeProvider(() => ({ mode: "die", deltaCount: 2, deltaDelayMs: 10 }));
    const cfg = makeCfg({ staleProgressMs: 250 });
    const engine = new ExecutionEngine(cfg, jobs, sessions, events, provider);
    const { job } = submitJob();
    engine.submit(job, sessions.get(job.sessionId)!);

    await waitFor(() => jobs.get(job.jobId)!.status === "FAILED", 8000, "FAILED after death");
    const final = jobs.get(job.jobId)!;
    expect(final.error).toContain("runner stopped before completion");
    const log = events.eventsAfter(job.jobId, 0);
    expect(log.some((e) => e.type === "job.completed")).toBe(false);
    expect(log.at(-1)?.type).toBe("job.failed");
  });

  it("lands the runner's own failure as FAILED with its error message", async () => {
    const provider = new FakeProvider(() => ({ mode: "fail" }));
    const engine = new ExecutionEngine(makeCfg(), jobs, sessions, events, provider);
    const { job } = submitJob();
    engine.submit(job, sessions.get(job.sessionId)!);

    await waitFor(() => jobs.get(job.jobId)!.status === "FAILED", 6000, "FAILED");
    expect(jobs.get(job.jobId)!.error).toBe("provider exploded");
    expect(events.eventsAfter(job.jobId, 0).at(-1)?.type).toBe("job.failed");
  });

  it("cancels cooperatively → CANCELLED, never COMPLETED", async () => {
    const provider = new FakeProvider(() => ({ mode: "cancel", deltaCount: 2, deltaDelayMs: 10 }));
    const engine = new ExecutionEngine(makeCfg(), jobs, sessions, events, provider);
    const { job } = submitJob();
    engine.submit(job, sessions.get(job.sessionId)!);

    await waitFor(() => (events.eventsAfter(job.jobId, 0).some((e) => e.type === "agent.reasoning.delta")), 6000, "deltas flowing");
    const ok = await engine.cancel(job.jobId);
    expect(ok).toBe(true);

    await waitFor(() => jobs.get(job.jobId)!.status === "CANCELLED", 6000, "CANCELLED");
    const log = events.eventsAfter(job.jobId, 0);
    expect(log.some((e) => e.type === "job.completed")).toBe(false);
    expect(log.at(-1)?.type).toBe("job.cancelled");
    // the sandbox actually received the cooperative cancel
    const sbx = [...provider.registry.values()][0] as FakeSandbox;
    expect(sbx.cancelCount).toBe(1);
  });

  it("refuses to fake a pause on this SDK version (honest error, job stays RUNNING)", async () => {
    const provider = new FakeProvider(() => ({ mode: "cancel", deltaCount: 8, deltaDelayMs: 40 }));
    const engine = new ExecutionEngine(makeCfg(), jobs, sessions, events, provider);
    const { job } = submitJob();
    engine.submit(job, sessions.get(job.sessionId)!);
    await waitFor(() => jobs.get(job.jobId)!.status === "RUNNING", 3000, "RUNNING");

    await expect(engine.pause(job.jobId)).rejects.toThrow(/not supported/);
    expect(jobs.get(job.jobId)!.status).toBe("RUNNING");
    expect(engine.isPaused(job.jobId)).toBe(false);

    await engine.cancel(job.jobId);
    await waitFor(() => jobs.get(job.jobId)!.status === "CANCELLED", 6000, "cleanup");
  });

  it("connects to the app-provided sandbox id instead of creating a second sandbox", async () => {
    const provider = new FakeProvider(() => ({ mode: "complete", deltaCount: 2 }));
    // A sandbox the app already owns (e.g. its shared chat sandbox).
    const shared = new FakeSandbox("sbx_from_app", { mode: "complete", deltaCount: 2 });
    provider.registry.set("sbx_from_app", shared);

    const engine = new ExecutionEngine(makeCfg(), jobs, sessions, events, provider);
    const { job } = submitJob({ e2b_sandbox_id: "sbx_from_app" });
    engine.submit(job, sessions.get(job.sessionId)!);

    await waitFor(() => jobs.get(job.jobId)!.status === "COMPLETED", 6000, "COMPLETED");
    // acquire was asked for the EXISTING id; no second sandbox was created
    expect(provider.acquireCalls[0].sandboxId).toBe("sbx_from_app");
    expect(provider.acquireCalls).toHaveLength(1);
    expect(provider.registry.has("sbx_1")).toBe(false);
    expect(jobs.get(job.jobId)!.sandboxId).toBe("sbx_from_app");
    // the session now binds to that sandbox
    expect(sessions.get(job.sessionId)!.sandboxId).toBe("sbx_from_app");
  });

  it("enforces maxConcurrentJobs: the second job waits in the queue", async () => {
    const provider = new FakeProvider(() => ({ mode: "cancel", deltaCount: 20, deltaDelayMs: 60 }));
    const cfg = makeCfg({ maxConcurrentJobs: 1 });
    const engine = new ExecutionEngine(cfg, jobs, sessions, events, provider);

    const a = submitJob({});
    const sessionB = sessions.getOrCreate("u1", "conv2", null, null, null);
    const jobB = jobs.insert({
      sessionId: sessionB.sessionId,
      userId: "u1",
      projectId: null,
      conversationId: "conv2",
      execId: "x_testexec0002",
      prompt: "second",
      runConfig: { e2b_api_key: SECRET },
    });

    engine.submit(a.job, sessions.get(a.job.sessionId)!);
    engine.submit(jobB, sessions.get(jobB.sessionId)!);

    await waitFor(() => jobs.get(a.job.jobId)!.status === "RUNNING", 3000, "first RUNNING");
    expect(engine.runningCount()).toBe(1);
    expect(jobs.get(jobB.jobId)!.status).toBe("QUEUED");

    await engine.cancel(a.job.jobId);
    await waitFor(() => jobs.get(jobB.jobId)!.status === "RUNNING", 6000, "second starts");
    await engine.cancel(jobB.jobId);
    await waitFor(
      () => jobs.get(a.job.jobId)!.status === "CANCELLED" && jobs.get(jobB.jobId)!.status === "CANCELLED",
      6000,
      "both cancelled",
    );
  });
});
