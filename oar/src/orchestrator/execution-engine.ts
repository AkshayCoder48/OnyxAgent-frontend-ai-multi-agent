/**
 * Execution engine — runs one job end-to-end on its sandbox (PRD §5 + §7).
 *
 * THE STREAMING CONTRACT: the runner appends every provider chunk to
 * events.jsonl as it happens; this engine tails that file every
 * tailIntervalMs and persists each entry as an OAREvent, which SSE
 * subscribers receive the instant it is persisted. There is no buffering
 * of the full AI response and no artificial pacing anywhere on this path.
 *
 * BACKGROUND INDEPENDENCE: the loop is a detached async task on the OAR
 * process — it has NO dependency on any connected viewer. Zero SSE
 * subscribers? The job runs identically to completion.
 */
import type { OarConfig } from "../config.js";
import type { EventStore } from "../streaming/event-store.js";
import { JobManager, SessionManager } from "./job-manager.js";
import type { SandboxPort, SandboxProvider } from "../bridge/sandbox-bridge.js";
import type { OarJob, OarSession } from "../protocol.js";
import { TERMINAL_JOB_STATUSES } from "../protocol.js";

interface ActiveRun {
  job: OarJob;
  session: OarSession;
  sandbox: SandboxPort | null;
  stopped: boolean;
  paused: boolean;
  cancelRequested: boolean;
  lastRunnerSeq: number;
  loop: Promise<void>;
}

const TERMINAL_RUNNER_STATES = new Set(["completed", "failed", "cancelled"]);
const CANCEL_STATES = new Set(["cancelled", "cancel_requested"]);

export class ExecutionEngine {
  private active = new Map<string, ActiveRun>();
  private stats = { completed: 0, failed: 0, streamInterruptions: 0, toolExecutions: 0 };

  constructor(
    private readonly cfg: OarConfig,
    private readonly jobs: JobManager,
    private readonly sessions: SessionManager,
    private readonly events: EventStore,
    private readonly provider: SandboxProvider,
  ) {}

  runningCount(): number {
    return this.active.size;
  }

  getStats() {
    return { ...this.stats, active: this.active.size };
  }

  /** Submit → queue → maybe start. Returns the job after job.created. */
  submit(job: OarJob, session: OarSession): OarJob {
    this.events.append(job, "job.created", {
      jobId: job.jobId,
      sessionId: session.sessionId,
      conversationId: job.conversationId,
      promptPreview: job.prompt.slice(0, 200),
      isSubagent: job.isSubagent,
      parentJobId: job.parentJobId,
    });
    const queued = this.jobs.transition(job.jobId, "QUEUED");
    this.pump();
    return queued;
  }

  /** Start queued jobs while concurrency allows. */
  pump(): void {
    if (this.active.size >= this.cfg.maxConcurrentJobs) return;
    for (const job of this.jobs.queued(this.cfg.maxConcurrentJobs - this.active.size)) {
      if (this.active.size >= this.cfg.maxConcurrentJobs) break;
      if (this.active.has(job.jobId)) continue;
      this.start(job).catch((err) => {
        this.failJob(job, err instanceof Error ? err.message : String(err));
      });
    }
  }

  private async start(job: OarJob): Promise<void> {
    const session = this.sessions.get(job.sessionId);
    if (!session) throw new Error(`session missing for job ${job.jobId}`);
    const run: ActiveRun = {
      job,
      session,
      sandbox: null,
      stopped: false,
      paused: false,
      cancelRequested: false,
      lastRunnerSeq: 0,
      loop: Promise.resolve(),
    };
    this.active.set(job.jobId, run);

    const cfg = (job.runConfig ?? {}) as Record<string, unknown>;
    const e2bKey = (cfg.e2b_api_key as string) || this.cfg.e2bApiKey;
    if (!e2bKey) throw new Error("No E2B API key available (set E2B_API_KEY or pass one with the job)");

    try {
      // SANDBOX CONTINUITY (single authoritative sandbox/session mapping —
      // PRD §8): the app hands its shared sandbox id with the job
      // (e2b_sandbox_id) so OAR connects instead of creating a second
      // sandbox; otherwise the session's previously bound sandbox; only a
      // session with neither creates a fresh one. A stale/expired sandbox
      // id (E2B sandboxes live ~24h) falls back to creating a new one —
      // the runner state is per-execution, a fresh sandbox just
      // redeploys.
      const preferredSandboxId =
        (cfg.e2b_sandbox_id as string | undefined) || session.sandboxId || undefined;
      try {
        run.sandbox = await this.provider.acquire({
          e2bApiKey: e2bKey,
          templateId: (cfg.e2b_template_id as string) || this.cfg.e2bTemplateId,
          sandboxId: preferredSandboxId ?? null,
        });
      } catch (connectErr) {
        if (!preferredSandboxId) throw connectErr;
        run.sandbox = await this.provider.acquire({
          e2bApiKey: e2bKey,
          templateId: (cfg.e2b_template_id as string) || this.cfg.e2bTemplateId,
          sandboxId: null,
        });
      }
      this.sessions.setSandbox(session.sessionId, run.sandbox.sandboxId);
      this.jobs.transition(job.jobId, "RUNNING", { sandboxId: run.sandbox.sandboxId });
      this.sessions.setActiveJob(session.sessionId, job.jobId);
      this.events.append(job, "job.started", {
        sandboxId: run.sandbox.sandboxId,
        execId: job.execId,
      });
      await run.sandbox.deployRunner();
      const launched = await run.sandbox.launchExecution(job.execId, cfg);
      if (!launched.started) {
        throw new Error(launched.error ?? "runner failed to launch in the sandbox");
      }
    } catch (err) {
      this.active.delete(job.jobId);
      this.failJob(job, err instanceof Error ? err.message : String(err));
      this.pump();
      return;
    }

    run.loop = this.runLoop(run).catch((err) => {
      this.stats.streamInterruptions += 1;
      this.active.delete(job.jobId);
      this.failJob(run.job, err instanceof Error ? err.message : String(err));
      this.pump();
    });
  }

  /** The tail loop — real-time event forwarding + liveness + terminal
   * detection. Runs detached from any viewer connection. */
  private async runLoop(run: ActiveRun): Promise<void> {
    const { job } = run;
    const sandbox = run.sandbox!;
    let lastHeartbeat = Date.now();
    let lastMetaCheck = 0;
    let lastResultCheck = 0;
    let sawTerminalMarker = false;
    let lastMeta: Record<string, unknown> = {};

    while (!run.stopped) {
      if (run.paused) {
        // VM frozen — probing would fail; idle until resumed.
        await sleep(500);
        continue;
      }
      // 1. Forward every NEW runner event the instant it is read.
      let newEvents = 0;
      try {
        const evs = await sandbox.readEvents(job.execId, run.lastRunnerSeq);
        for (const ev of evs) {
          run.lastRunnerSeq = ev.i;
          if (ev.type === "done" || ev.type === "error") sawTerminalMarker = true;
          const oarEvent = this.events.appendRunnerEvent(job, ev);
          if (oarEvent) {
            newEvents += 1;
            if (oarEvent.type === "tool.call.started") this.stats.toolExecutions += 1;
          }
        }
      } catch {
        // transient sandbox read failure — the watchdog reconciles below
      }

      // 2. Periodic meta read: state, heartbeat, cancel signals.
      const now = Date.now();
      if (now - lastMetaCheck > 2500) {
        lastMetaCheck = now;
        try {
          lastMeta = (await sandbox.readMeta(job.execId)) ?? lastMeta;
          const state = String(lastMeta.state ?? "");
          if (CANCEL_STATES.has(state)) run.cancelRequested = true;
        } catch {
          /* transient */
        }
      }
      if (newEvents > 0) this.jobs.touchProgress(job.jobId);

      // 3. Heartbeat events (only while genuinely running).
      if (now - lastHeartbeat > this.cfg.heartbeatIntervalMs && !run.cancelRequested) {
        lastHeartbeat = now;
        this.events.append(job, "job.heartbeat", {
          at: now,
          lastRunnerSeq: run.lastRunnerSeq,
        });
      }

      // 4. Terminal detection — from the runner's OWN persisted state,
      // never guessed: result.json is written exactly once at terminal.
      // Probed on the terminal marker OR at the meta cadence (the runner
      // may have finished while OAR was restarting — no marker seen).
      if (sawTerminalMarker || now - lastResultCheck > 2500) {
        lastResultCheck = now;
        const result = await sandbox.readResult(job.execId).catch(() => null);
        if (result) {
          await this.finalize(run, result);
          return;
        }
      }

      // 5. Watchdog: stale progress AND a dead runner probe → the sandbox
      // daemon normally dead-letters; read the meta state honestly. If the
      // sandbox is unreachable entirely, report that — NEVER fake success.
      const job_ = this.jobs.get(job.jobId);
      if (job_ && now - job_.lastProgressAt > this.cfg.staleProgressMs) {
        const alive = await sandbox.isRunnerAlive(job.execId).catch(() => null);
        if (alive === false) {
          const state = String(lastMeta.state ?? "");
          if (TERMINAL_RUNNER_STATES.has(state)) {
            await this.finalize(run, null);
          } else {
            this.active.delete(job.jobId);
            this.failJob(job, `runner stopped before completion (last sandbox state: ${state || "unknown"})`);
            this.pump();
          }
          return;
        }
        // alive === true (still working) or null (probe failed — fail open)
      }
      await sleep(this.cfg.tailIntervalMs);
    }
  }

  /** Terminal: read the runner's final history + result and close the job
   * with REAL data (PRD §9/§14 — no fabricated completion). */
  private async finalize(run: ActiveRun, result: Record<string, unknown> | null): Promise<void> {
    const { job } = run;
    const sandbox = run.sandbox!;
    this.active.delete(job.jobId);
    const state = String(((await sandbox.readMeta(job.execId).catch(() => null)) as Record<string, unknown> | null)?.state ?? (result?.status ?? "completed"));
    const history = await sandbox.readHistory(job.execId).catch(() => null);
    const finalText = typeof result?.text === "string" ? result.text : "";
    const error = typeof result?.error === "string" ? result.error : null;
    if (state === "failed") {
      this.jobs.transition(job.jobId, "FAILED", { error: error ?? "runner reported failure" });
      this.events.append(job, "job.failed", { error: error ?? "runner reported failure", history });
      this.stats.failed += 1;
    } else if (run.cancelRequested || state === "cancelled") {
      this.jobs.transition(job.jobId, "CANCELLED");
      this.events.append(job, "job.cancelled", { history });
    } else {
      this.jobs.transition(job.jobId, "COMPLETED");
      this.events.append(job, "job.completed", {
        text: finalText,
        history,
        result: result ?? {},
      });
      this.stats.completed += 1;
    }
    if (this.sessions.get(job.sessionId)?.activeJobId === job.jobId) {
      this.sessions.setActiveJob(job.sessionId, null);
    }
    this.pump();
  }

  failJob(job: OarJob, message: string): void {
    try {
      this.jobs.transition(job.jobId, "FAILED", { error: message, completedAt: Date.now() });
      this.events.append(job, "job.failed", { error: message });
      this.stats.failed += 1;
    } catch {
      // already terminal — the engine never invents a second outcome
    }
  }

  // ── Control surface (PRD §10 endpoints) ─────────────────────────────────

  async cancel(jobId: string, opts?: { force?: boolean }): Promise<boolean> {
    const run = this.active.get(jobId);
    const job = this.jobs.get(jobId);
    if (!job) return false;
    if (run?.sandbox) {
      await run.sandbox.cancelExecution(run.job.execId, opts).catch(() => {});
      run.cancelRequested = true;
      return true;
    }
    // not started yet (QUEUED) — terminate directly
    this.events.append(job, "job.cancelled", {});
    this.jobs.transition(jobId, "CANCELLED");
    return true;
  }

  async pause(jobId: string): Promise<boolean> {
    const run = this.active.get(jobId);
    if (!run?.sandbox) return false;
    await run.sandbox.pauseSandbox();
    run.paused = true;
    this.jobs.transition(jobId, "PAUSED");
    this.events.append(run.job, "job.paused", { at: Date.now() });
    return true;
  }

  async resume(jobId: string): Promise<boolean> {
    const run = this.active.get(jobId);
    if (!run?.sandbox) return false;
    await run.sandbox.resumeSandbox();
    run.paused = false;
    this.jobs.transition(jobId, "RUNNING");
    this.events.append(run.job, "job.resumed", { at: Date.now() });
    return true;
  }

  isPaused(jobId: string): boolean {
    return this.active.get(jobId)?.paused ?? false;
  }

  /** Recovery (PRD §14): after an OAR restart, re-attach loops to jobs
   * whose sandboxes are still alive; honestly close the rest. */
  async reconcile(): Promise<void> {
    for (const job of this.jobs.nonTerminal()) {
      if (job.status === "QUEUED") continue; // pump() will dispatch
      if (this.active.has(job.jobId)) continue;
      const session = this.sessions.get(job.sessionId);
      if (!session?.sandboxId) {
        this.failJob(job, "OAR restarted before the job's sandbox was bound");
        continue;
      }
      // Job row still says RUNNING — but the runner may have finished
      // while OAR was down. Re-attach: the loop reads ONLY persisted
      // state (events.jsonl after the last sequence + result.json), so a
      // completed-in-the-meantime job lands with its real outcome.
      const run: ActiveRun = {
        job,
        session,
        sandbox: null,
        stopped: false,
        paused: false,
        cancelRequested: false,
        // Resume from the RUNNER's own event index (a different numbering
        // space than the OAR sequence — see protocol.ts lastRunnerSeq).
        lastRunnerSeq: job.lastRunnerSeq,
        loop: Promise.resolve(),
      };
      this.active.set(job.jobId, run);
      try {
        const cfg = (job.runConfig ?? {}) as Record<string, unknown>;
        const e2bKey = (cfg.e2b_api_key as string) || this.cfg.e2bApiKey;
        if (!e2bKey) throw new Error("no E2B key available for recovery");
        // Same sandbox preference as start(): the app-provided id, then the
        // session's bound sandbox.
        const preferredSandboxId =
          (cfg.e2b_sandbox_id as string | undefined) || session.sandboxId || null;
        try {
          run.sandbox = await this.provider.acquire({
            e2bApiKey: e2bKey,
            templateId: (cfg.e2b_template_id as string) || this.cfg.e2bTemplateId,
            sandboxId: preferredSandboxId,
          });
        } catch (connectErr) {
          if (!preferredSandboxId) throw connectErr;
          run.sandbox = await this.provider.acquire({
            e2bApiKey: e2bKey,
            templateId: (cfg.e2b_template_id as string) || this.cfg.e2bTemplateId,
            sandboxId: null,
          });
        }
      } catch (err) {
        this.active.delete(job.jobId);
        this.failJob(job, `recovery could not re-attach to the sandbox: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      run.loop = this.runLoop(run).catch((err) => {
        this.active.delete(job.jobId);
        this.failJob(job, err instanceof Error ? err.message : String(err));
        this.pump();
      });
    }
    this.pump();
  }

  shutdown(): void {
    for (const run of this.active.values()) {
      run.stopped = true;
      run.sandbox?.close();
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
