/**
 * Job manager (PRD §7) — lifecycle, idempotency, and the embedded queue.
 *
 * Every mutation goes through `transition`, which enforces the explicit
 * state machine and persists the row BEFORE any side effect (events,
 * sandbox ops). Duplicate submissions with the same idempotency key
 * return the ORIGINAL job — the engine never double-dispatches.
 *
 * The queue: SQLite-backed FIFO over QUEUED jobs; slots are released by
 * the execution engine on terminal. Bounded concurrency here, a Redis
 * driver could replace it later without touching callers.
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  canTransition,
  TERMINAL_JOB_STATUSES,
  type OarJob,
  type OarJobStatus,
  type OarSession,
} from "../protocol.js";

interface JobRow {
  job_id: string;
  session_id: string;
  user_id: string;
  project_id: string | null;
  conversation_id: string;
  parent_job_id: string | null;
  is_subagent: number;
  status: string;
  idempotency_key: string | null;
  sandbox_id: string | null;
  exec_id: string;
  prompt: string;
  run_config: string | null;
  error: string | null;
  last_event_sequence: number;
  last_runner_seq: number;
  last_progress_at: number;
  created_at: number;
  started_at: number | null;
  completed_at: number | null;
  updated_at: number;
}

export class JobManager {
  constructor(private readonly sqlite: DatabaseSync) {}

  insert(input: {
    sessionId: string;
    userId: string;
    projectId: string | null;
    conversationId: string;
    parentJobId?: string | null;
    isSubagent?: boolean;
    execId: string;
    prompt: string;
    runConfig: Record<string, unknown>;
    idempotencyKey?: string | null;
  }): OarJob {
    const now = Date.now();
    const job: OarJob = {
      jobId: `job_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
      sessionId: input.sessionId,
      userId: input.userId,
      projectId: input.projectId,
      conversationId: input.conversationId,
      parentJobId: input.parentJobId ?? null,
      isSubagent: input.isSubagent ?? false,
      status: "CREATED",
      idempotencyKey: input.idempotencyKey ?? null,
      sandboxId: null,
      execId: input.execId,
      prompt: input.prompt,
      runConfig: input.runConfig,
      error: null,
      lastEventSequence: 0,
      lastRunnerSeq: 0,
      lastProgressAt: now,
      createdAt: now,
      startedAt: null,
      completedAt: null,
      updatedAt: now,
    };
    this.sqlite
      .prepare(
        `INSERT INTO jobs (job_id, session_id, user_id, project_id, conversation_id, parent_job_id,
          is_subagent, status, idempotency_key, sandbox_id, exec_id, prompt, run_config, error,
          last_event_sequence, last_runner_seq, last_progress_at, created_at, started_at, completed_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        job.jobId,
        job.sessionId,
        job.userId,
        job.projectId,
        job.conversationId,
        job.parentJobId,
        job.isSubagent ? 1 : 0,
        job.status,
        job.idempotencyKey,
        job.sandboxId,
        job.execId,
        job.prompt,
        JSON.stringify(job.runConfig),
        job.error,
        job.lastEventSequence,
        job.lastRunnerSeq,
        job.lastProgressAt,
        job.createdAt,
        job.startedAt,
        job.completedAt,
        job.updatedAt,
      );
    return job;
  }

  /** Idempotency: the existing job for (userId, key), if any. */
  findByIdempotencyKey(userId: string, key: string): OarJob | null {
    const row = this.sqlite
      .prepare("SELECT * FROM jobs WHERE user_id = ? AND idempotency_key = ?")
      .get(userId, key) as JobRow | undefined;
    return row ? this.toJob(row) : null;
  }

  get(jobId: string): OarJob | null {
    const row = this.sqlite.prepare("SELECT * FROM jobs WHERE job_id = ?").get(jobId) as
      | JobRow
      | undefined;
    return row ? this.toJob(row) : null;
  }

  /** Ownership check (PRD §13): a jobId alone authorizes NOTHING. */
  getOwned(jobId: string, userId: string): OarJob | null {
    const job = this.get(jobId);
    return job && job.userId === userId ? job : null;
  }

  listByConversation(userId: string, conversationId: string): OarJob[] {
    const rows = this.sqlite
      .prepare(
        "SELECT * FROM jobs WHERE user_id = ? AND conversation_id = ? ORDER BY created_at DESC",
      )
      .all(userId, conversationId) as unknown as JobRow[];
    return rows.map((r) => this.toJob(r));
  }

  /** Legal-transition-guarded update; throws on illegal moves. */
  transition(
    jobId: string,
    to: OarJobStatus,
    patch: Partial<Pick<OarJob, "sandboxId" | "error" | "startedAt" | "completedAt">> = {},
  ): OarJob {
    const current = this.get(jobId);
    if (!current) throw new Error(`job not found: ${jobId}`);
    if (current.status === to) return current; // idempotent no-op
    if (!canTransition(current.status, to)) {
      throw new Error(`illegal job transition ${current.status} → ${to} (${jobId})`);
    }
    const now = Date.now();
    this.sqlite
      .prepare(
        `UPDATE jobs SET status = ?, sandbox_id = COALESCE(?, sandbox_id), error = ?,
          started_at = COALESCE(?, started_at), completed_at = COALESCE(?, completed_at),
          updated_at = ? WHERE job_id = ?`,
      )
      .run(
        to,
        patch.sandboxId ?? null,
        patch.error ?? null,
        patch.startedAt ?? (to === "RUNNING" ? now : null),
        patch.completedAt ?? (TERMINAL_JOB_STATUSES.has(to) ? now : null),
        now,
        jobId,
      );
    return this.get(jobId)!;
  }

  touchProgress(jobId: string): void {
    this.sqlite
      .prepare("UPDATE jobs SET last_progress_at = ?, updated_at = ? WHERE job_id = ?")
      .run(Date.now(), Date.now(), jobId);
  }

  /** Non-terminal jobs (the recovery manager's input). */
  nonTerminal(): OarJob[] {
    const rows = this.sqlite
      .prepare(
        `SELECT * FROM jobs WHERE status NOT IN ('COMPLETED','FAILED','CANCELLED')
         ORDER BY created_at ASC`,
      )
      .all() as unknown as JobRow[];
    return rows.map((r) => this.toJob(r));
  }

  /** FIFO queue head for a session-scoped dispatch. */
  queued(limit: number): OarJob[] {
    const rows = this.sqlite
      .prepare("SELECT * FROM jobs WHERE status = 'QUEUED' ORDER BY created_at ASC LIMIT ?")
      .all(limit) as unknown as JobRow[];
    return rows.map((r) => this.toJob(r));
  }

  countByStatus(status: OarJobStatus): number {
    const row = this.sqlite
      .prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = ?")
      .get(status) as { n: number };
    return row.n;
  }

  private toJob(r: JobRow): OarJob {
    return {
      jobId: r.job_id,
      sessionId: r.session_id,
      userId: r.user_id,
      projectId: r.project_id,
      conversationId: r.conversation_id,
      parentJobId: r.parent_job_id,
      isSubagent: r.is_subagent === 1,
      status: r.status as OarJobStatus,
      idempotencyKey: r.idempotency_key,
      sandboxId: r.sandbox_id,
      execId: r.exec_id,
      prompt: r.prompt,
      runConfig: r.run_config ? (JSON.parse(r.run_config) as Record<string, unknown>) : null,
      error: r.error,
      lastEventSequence: r.last_event_sequence,
      lastRunnerSeq: r.last_runner_seq,
      lastProgressAt: r.last_progress_at,
      createdAt: r.created_at,
      startedAt: r.started_at,
      completedAt: r.completed_at,
      updatedAt: r.updated_at,
    };
  }
}

export interface SessionRow {
  session_id: string;
  user_id: string;
  project_id: string | null;
  conversation_id: string;
  active_job_id: string | null;
  execution_mode: string;
  provider: string | null;
  model: string | null;
  sandbox_id: string | null;
  created_at: number;
  updated_at: number;
}

export class SessionManager {
  constructor(private readonly sqlite: DatabaseSync) {}

  /** One session per (user, conversation) — the persistent binding to the
   * sandbox + the last event sequence the session observed. */
  getOrCreate(
    userId: string,
    conversationId: string,
    projectId: string | null,
    provider: string | null,
    model: string | null,
  ): OarSession {
    const existing = this.sqlite
      .prepare("SELECT * FROM sessions WHERE user_id = ? AND conversation_id = ?")
      .get(userId, conversationId) as SessionRow | undefined;
    const now = Date.now();
    if (existing) {
      this.sqlite
        .prepare(
          "UPDATE sessions SET provider = ?, model = ?, updated_at = ?, active_job_id = ? WHERE session_id = ?",
        )
        .run(provider, model, now, existing.active_job_id, existing.session_id);
      return {
        ...this.toSession(existing),
        provider,
        model,
      };
    }
    const sessionId = `sess_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    this.sqlite
      .prepare(
        `INSERT INTO sessions (session_id, user_id, project_id, conversation_id, active_job_id,
           execution_mode, provider, model, sandbox_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, 'oar', ?, ?, NULL, ?, ?)`,
      )
      .run(sessionId, userId, projectId, conversationId, provider, model, now, now);
    return {
      sessionId,
      userId,
      projectId,
      conversationId,
      activeJobId: null,
      executionMode: "oar",
      provider,
      model,
      sandboxId: null,
      createdAt: now,
      updatedAt: now,
    };
  }

  get(sessionId: string): OarSession | null {
    const row = this.sqlite.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId) as
      | SessionRow
      | undefined;
    return row ? this.toSession(row) : null;
  }

  getByConversation(userId: string, conversationId: string): OarSession | null {
    const row = this.sqlite
      .prepare("SELECT * FROM sessions WHERE user_id = ? AND conversation_id = ?")
      .get(userId, conversationId) as SessionRow | undefined;
    return row ? this.get(row.session_id) : null;
  }

  setActiveJob(sessionId: string, jobId: string | null): void {
    this.sqlite
      .prepare("UPDATE sessions SET active_job_id = ?, updated_at = ? WHERE session_id = ?")
      .run(jobId, Date.now(), sessionId);
  }

  setSandbox(sessionId: string, sandboxId: string): void {
    this.sqlite
      .prepare("UPDATE sessions SET sandbox_id = ?, updated_at = ? WHERE session_id = ?")
      .run(sandboxId, Date.now(), sessionId);
  }

  private toSession(row: SessionRow): OarSession {
    return {
      sessionId: row.session_id,
      userId: row.user_id,
      projectId: row.project_id,
      conversationId: row.conversation_id,
      activeJobId: row.active_job_id,
      executionMode: "oar",
      provider: row.provider,
      model: row.model,
      sandboxId: row.sandbox_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
