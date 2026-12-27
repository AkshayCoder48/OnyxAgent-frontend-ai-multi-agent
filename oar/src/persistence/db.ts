/**
 * OAR persistence — embedded SQLite via Node's built-in `node:sqlite`
 * (Node ≥22.5). One file under OAR_DATA_DIR; no external database, no
 * Redis, no server OAR depends on at runtime (PRD §12: independently
 * deployable; §13: OAR must not require the existing execution server).
 *
 * Why not BullMQ/Redis (the PRD's "recommended" queue)? The reference Onyx
 * deployment has NO Redis infrastructure, and the behavioral requirements
 * (durable queues, idempotency, recovery, bounded concurrency) are fully
 * satisfied by SQLite-backed queues for a single-node OAR. The queue is
 * accessed exclusively through the job manager's interface, so a Redis
 * driver can be added behind it without touching callers.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export interface OarDb {
  sqlite: DatabaseSync;
  close(): void;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  job_id            TEXT PRIMARY KEY,
  session_id        TEXT NOT NULL,
  user_id           TEXT NOT NULL,
  project_id        TEXT,
  conversation_id   TEXT NOT NULL,
  parent_job_id     TEXT,
  is_subagent       INTEGER NOT NULL DEFAULT 0,
  status            TEXT NOT NULL,
  idempotency_key   TEXT,
  sandbox_id        TEXT,
  exec_id           TEXT NOT NULL,
  prompt            TEXT NOT NULL,
  run_config        TEXT,
  error             TEXT,
  last_event_sequence INTEGER NOT NULL DEFAULT 0,
  last_runner_seq   INTEGER NOT NULL DEFAULT 0,
  last_progress_at  INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL,
  started_at        INTEGER,
  completed_at      INTEGER,
  updated_at        INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS jobs_idem ON jobs(user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS jobs_session ON jobs(session_id);
CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status);

CREATE TABLE IF NOT EXISTS sessions (
  session_id      TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL,
  project_id     TEXT,
  conversation_id TEXT NOT NULL,
  active_job_id  TEXT,
  execution_mode TEXT NOT NULL DEFAULT 'oar',
  provider       TEXT,
  model          TEXT,
  sandbox_id     TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS sessions_conv ON sessions(user_id, conversation_id);

-- Append-only event log. (job_id, sequence) is the replay cursor; the
-- pair is unique so a crash between insert and broadcast can never
-- double-append. Events are persisted BEFORE broadcast (PRD §6).
CREATE TABLE IF NOT EXISTS events (
  id        TEXT PRIMARY KEY,
  job_id    TEXT NOT NULL,
  sequence  INTEGER NOT NULL,
  timestamp INTEGER NOT NULL,
  type      TEXT NOT NULL,
  session_id TEXT NOT NULL,
  data      TEXT NOT NULL,
  UNIQUE(job_id, sequence)
);
CREATE INDEX IF NOT EXISTS events_job_seq ON events(job_id, sequence);

CREATE TABLE IF NOT EXISTS history (
  session_id TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  role       TEXT NOT NULL,
  content    TEXT NOT NULL,
  meta       TEXT,
  PRIMARY KEY (session_id, seq)
);
`;

export function openDb(dataDir: string): OarDb {
  mkdirSync(dataDir, { recursive: true });
  const sqlite = new DatabaseSync(join(dataDir, "oar.sqlite"));
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA synchronous = NORMAL;");
  sqlite.exec(SCHEMA);
  // Pre-release DBs (before the runner-cursor split) lack the column.
  try {
    sqlite.exec("ALTER TABLE jobs ADD COLUMN last_runner_seq INTEGER NOT NULL DEFAULT 0");
  } catch {
    /* column already exists */
  }
  return { sqlite, close: () => sqlite.close() };
}

// Column → camelCase row mapping (kept explicit and boring).
export interface JobRow {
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
