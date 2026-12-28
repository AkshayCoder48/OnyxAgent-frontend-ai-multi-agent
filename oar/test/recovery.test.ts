/**
 * Restart-recovery suite (PRD §14) — the sandbox outlives an OAR restart:
 *
 *  · a job RUNNING when OAR dies is re-attached on reconcile(); the loop
 *    resumes the runner tail from the persisted RUNNER cursor and lands
 *    the job COMPLETED with its REAL outcome — zero lost events, zero
 *    duplicates across the restart
 *  · a job that finished while OAR was down lands with its real outcome
 *    (the loop reads ONLY persisted sandbox state)
 *  · a job whose sandbox cannot be re-attached is honestly FAILED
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
import { FakeProvider, waitFor } from "./helpers/fake-sandbox.js";

const SECRET = "recovery-key";

let dirs: string[] = [];
let db: OarDb;
let jobs: JobManager;
let sessions: SessionManager;
let events: EventStore;

function cfg(over: Partial<OarConfig> = {}): OarConfig {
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

function submitJob(execId: string) {
  const session = sessions.getOrCreate("u1", `conv-${execId}`, null, null, null);
  const job = jobs.insert({
    sessionId: session.sessionId,
    userId: "u1",
    projectId: null,
    conversationId: `conv-${execId}`,
    execId,
    prompt: "say hi",
    runConfig: { e2b_api_key: SECRET },
  });
  return { session, job };
}

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "oar-recovery-"));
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

describe("restart recovery", () => {
  it("re-attaches a RUNNING job, resumes the runner tail, and loses zero events", async () => {
    // Phase 1 — engine A starts a long run, we kill it mid-stream.
    const sandboxScript = { mode: "complete", deltaCount: 6, deltaDelayMs: 70, persistAfterClose: true } as const;
    const providerA = new FakeProvider(() => ({ ...sandboxScript }));
    const engineA = new ExecutionEngine(cfg(), jobs, sessions, events, providerA);
    const { job } = submitJob("x_recovery0001");
    engineA.submit(job, sessions.get(job.sessionId)!);

    await waitFor(
      () => events.eventsAfter(job.jobId, 0).filter((e) => e.type === "agent.reasoning.delta").length >= 2,
      8000,
      "deltas streaming under engine A",
    );
    engineA.shutdown(); // OAR dies mid-run — the loop stops, the job stays RUNNING
    // The sandbox is persistAfterClose: its scripted timeline keeps running
    // (exactly like an E2B VM that outlives the OAR process).

    expect(jobs.get(job.jobId)!.status).toBe("RUNNING");
    const beforeRestart = events.eventsAfter(job.jobId, 0);

    // Phase 2 — engine B boots over the SAME database and reconciles.
    // A shared registry reconnects it to the still-running sandbox by id.
    const providerB = new FakeProvider(() => ({ ...sandboxScript }));
    for (const [k, v] of providerA.registry) providerB.registry.set(k, v);
    const engineB = new ExecutionEngine(cfg(), jobs, sessions, events, providerB);
    await engineB.reconcile();

    await waitFor(() => jobs.get(job.jobId)!.status === "COMPLETED", 8000, "recovered job COMPLETED");
    const afterRestart = events.eventsAfter(job.jobId, 0);

    // Zero lost events, zero duplicates: every sequence 1..N exactly once,
    // strictly ordered, and the second engine appended only NEW rows.
    const seqs = afterRestart.map((e) => e.sequence);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(afterRestart.length).toBeGreaterThan(beforeRestart.length);
    for (const e of beforeRestart) {
      expect(afterRestart.find((x) => x.sequence === e.sequence)).toBeDefined();
    }
    // ALL six scripted deltas made it through the restart
    const deltas = afterRestart.filter((e) => e.type === "agent.reasoning.delta");
    expect(deltas).toHaveLength(6);
    // The job landed COMPLETED with the runner's real answer
    const completed = afterRestart.find((e) => e.type === "job.completed")!;
    expect(completed.data.text).toBe("final answer");
  });

  it("re-attaches by the job's sandbox id and does not create a second sandbox", async () => {
    const provider = new FakeProvider(() => ({ mode: "complete", deltaCount: 2, persistAfterClose: true }));
    const engineA = new ExecutionEngine(cfg(), jobs, sessions, events, provider);
    const { job } = submitJob("x_recovery0002");
    engineA.submit(job, sessions.get(job.sessionId)!);
    await waitFor(() => jobs.get(job.jobId)!.status === "RUNNING", 3000, "RUNNING");
    const sandboxId = jobs.get(job.jobId)!.sandboxId!;
    engineA.shutdown();

    const engineB = new ExecutionEngine(cfg(), jobs, sessions, events, provider);
    provider.acquireCalls = [];
    await engineB.reconcile();
    await waitFor(() => jobs.get(job.jobId)!.status === "COMPLETED", 8000, "COMPLETED after restart");

    expect(provider.acquireCalls.length).toBeGreaterThanOrEqual(1);
    expect(provider.acquireCalls[0].sandboxId).toBe(sandboxId);
    expect(provider.registry.size).toBe(1); // no second sandbox
    expect(jobs.get(job.jobId)!.sandboxId).toBe(sandboxId);
  });

  it("honestly FAILS a job whose sandbox cannot be re-attached", async () => {
    const providerA = new FakeProvider(() => ({ mode: "complete", deltaCount: 3 }));
    const engineA = new ExecutionEngine(cfg(), jobs, sessions, events, providerA);
    const { job } = submitJob("x_recovery0003");
    engineA.submit(job, sessions.get(job.sessionId)!);
    await waitFor(() => jobs.get(job.jobId)!.status === "RUNNING", 3000, "RUNNING");
    engineA.shutdown();

    // Engine B boots with an EMPTY registry: acquire-by-id throws, and —
    // unlike the real E2B fallback — this provider also cannot create a
    // fresh sandbox (simulating an expired/invalid sandbox + no key).
    const providerB = new FakeProvider(() => {
      throw new Error("sandbox gone");
    });
    providerB.acquire = () => Promise.reject(new Error("sandbox gone"));
    const engineB = new ExecutionEngine(cfg(), jobs, sessions, events, providerB);
    await engineB.reconcile();

    await waitFor(() => jobs.get(job.jobId)!.status === "FAILED", 5000, "FAILED after failed re-attach");
    expect(jobs.get(job.jobId)!.error).toContain("recovery could not re-attach");
    const log = events.eventsAfter(job.jobId, 0);
    expect(log.some((e) => e.type === "job.completed")).toBe(false);
  });
});
