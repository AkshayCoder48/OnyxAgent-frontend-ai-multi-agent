import type { WorkerDeploymentContext } from "../cloudflare/deployment-record";

export type BackgroundJobStatus =
  | "CREATED"
  | "QUEUED"
  | "STARTING"
  | "RUNNING"
  | "CHECKPOINTING"
  | "PAUSED"
  | "RETRYING"
  | "FAILED"
  | "CANCELLED"
  | "RECOVERING"
  | "COMPLETED";

export const TERMINAL_JOB_STATUSES: ReadonlySet<string> = new Set([
  "COMPLETED",
  "FAILED",
  "CANCELLED",
]);

export function isTerminalJobStatus(status: string | null | undefined): boolean {
  return Boolean(status && TERMINAL_JOB_STATUSES.has(status.toUpperCase()));
}

export interface ExecutionProviderInput {
  chatUrl: string;
  apiKey?: string;
  model: string;
  fallbackModels?: string[];
  temperature?: number;
}

export interface ExecutionJobInput {
  jobId?: string;
  userId: string;
  conversationId: string;
  workspaceId: string;
  executionMode?: "background" | "foreground";
  userMessage: string;
  systemPrompt?: string;
  history?: Array<{ role: string; content: string }>;
  provider: ExecutionProviderInput;
  toolsEnabled?: boolean;
  maxRounds?: number;
  hfRepo?: string | null;
  /** Browser-vault E2B key — passed through to the Worker as a per-job
   *  fallback when its E2B_API_KEY secret is missing (follow-up PRD: E2B
   *  execution must survive Worker secret loss). */
  e2bApiKey?: string;
  /** The app's public origin — the Worker's `search` tool drives the same
   *  /api/search engine the in-app tool uses (2026-12-25 "make all tools
   *  usable in background jobs" fix). */
  appUrl?: string;
  /** Deployment context from the caller's browser vault (workerUrl +
   *  workerAuthSecret). The server keeps no deployment state — OnyxAgent
   *  is BYOK-first and runs without DATABASE_URL on the reference deploy. */
  worker?: WorkerDeploymentContext;
}

export interface ExecutionJobEvent {
  seq: number;
  type: string;
  timestamp: number;
  data: Record<string, unknown>;
}

export interface ExecutionJobRecord {
  id: string;
  userId: string;
  deploymentId: string;
  conversationId: string;
  workspaceId: string;
  executionMode: string;
  objective: string;
  status: BackgroundJobStatus;
  checkpointId: string;
  checkpointSeq: number;
  attempts: number;
  currentRound: number;
  hfSnapshotBefore: string | null;
  hfSnapshotAfter: string | null;
  error: string | null;
  result?: {
    content: string;
    thinking: string;
    toolCalls: Array<{
      id: string;
      name: string;
      args: Record<string, unknown>;
      result: string;
      status: "completed" | "error" | "interrupted";
    }>;
    todos: Array<{ id: string; title: string; status: string }>;
    modifiedFiles: string[];
    hfSnapshotId: string | null;
  } | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface ExecutionSubmitResult {
  accepted: boolean;
  jobId: string;
  status: string;
  job: ExecutionJobRecord;
}

export interface ExecutionJobPollResult {
  events: ExecutionJobEvent[];
  /** The job record read in the SAME round-trip (the bridge no longer
   * needs a separate status call per cycle — halves delivery latency). */
  job: ExecutionJobRecord | null;
  /** True when the Worker actually held the connection (long-poll). Old
   * Workers ignore `wait=1` and answer instantly — the bridge then falls
   * back to a short fixed poll interval. */
  longPoll: boolean;
  /** True when the transport FAILED and the DB mirror had no row either —
   * the job's real status is UNKNOWN (the run almost certainly continues
   * server-side). The stream bridge must NOT treat this as a terminal
   * FAILED (the old behavior killed the client's live view permanently on
   * one transient blip mid-run). Only a Worker-CONFIRMED missing/terminal
   * job is terminal. */
  jobUnknown?: boolean;
}

export interface ExecutionAdapter {
  submitJob(input: ExecutionJobInput): Promise<ExecutionSubmitResult>;
  getJobStatus(
    userId: string,
    jobId: string,
    worker?: WorkerDeploymentContext | null,
  ): Promise<ExecutionJobRecord | null>;
  getJobEvents(
    userId: string,
    jobId: string,
    afterSeq?: number,
    worker?: WorkerDeploymentContext | null,
  ): Promise<ExecutionJobEvent[]>;
  /** REAL-TIME BRIDGE (2026-12-26 streaming PRD): long-poll the Worker —
   * the response returns the INSTANT new events land (or the job goes
   * terminal), instead of the bridge re-polling on a fixed interval. */
  pollJobEvents(
    userId: string,
    jobId: string,
    afterSeq?: number,
    worker?: WorkerDeploymentContext | null,
    waitMs?: number,
  ): Promise<ExecutionJobPollResult>;
  cancelJob(
    userId: string,
    jobId: string,
    worker?: WorkerDeploymentContext | null,
  ): Promise<{ ok: boolean; status: string }>;
  resumeJob(
    userId: string,
    jobId: string,
    worker?: WorkerDeploymentContext | null,
  ): Promise<{ accepted: boolean; status: string }>;
}
