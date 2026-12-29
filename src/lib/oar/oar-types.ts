/**
 * OAR (Onyx Agent Runtime) — app-side types.
 *
 * The browser talks to the user's OWN OAR server (their phone/PC on the
 * same network) directly: it submits jobs with the bearer token from the
 * settings vault and subscribes to the runtime's SSE stream for live
 * events. Vercel is never in that path (a serverless function cannot
 * reach a device behind NAT — the browser can).
 */

/**
 * Which architecture NEW turns dispatch through (read once per turn, at
 * dispatch time — running jobs are never migrated):
 *   · "existing" — the default lane (the user's Cloudflare Worker
 *     orchestrates; no selection made),
 *   · "oar"      — the user's own Onyx Agent Runtime device,
 *   · "e2b"      — the E2B Cloud Runner: the headless OnyxAgent runtime
 *     executes INSIDE the E2B sandbox itself (the browser is only an
 *     observer — see src/lib/agent/runner-provider.ts).
 */
export type ExecutionMode = "existing" | "oar" | "e2b";

export const DEFAULT_EXECUTION_MODE: ExecutionMode = "existing";

/** The persisted OAR connection settings (user_settings.extra bag). */
export interface OarConnectionSettings {
  /** e.g. http://192.168.1.5:8787 or http://localhost:8787 */
  serverUrl: string;
  /** The bearer token the OAR server printed at startup. */
  token: string;
}

/** One OAR structured event (the runtime's protocol, PRD §6). */
export interface OarEvent {
  id: string;
  jobId: string;
  sessionId: string;
  sequence: number;
  timestamp: number;
  type: string;
  data: Record<string, unknown>;
}

export type OarEventJobStatus =
  | "CREATED"
  | "QUEUED"
  | "RUNNING"
  | "WAITING_FOR_TOOL"
  | "PAUSED"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED";

/** The public job projection the runtime returns. */
export interface OarJobPublic {
  jobId: string;
  sessionId: string;
  userId: string;
  conversationId: string;
  parentJobId: string | null;
  isSubagent: boolean;
  status: OarEventJobStatus;
  sandboxId: string | null;
  execId: string;
  error: string | null;
  lastEventSequence: number;
  createdAt: number;
  startedAt: number | null;
  completedAt: number | null;
}

export interface OarHealthResponse {
  ok: boolean;
  version: string;
  runtime: { platform: string; label: string; node: string; os?: string };
  uptimeMs: number;
}

export interface OarStatsResponse {
  version: string;
  runtime: { platform: string; label: string; node: string };
  uptimeMs: number;
  jobsActive: number;
  jobsQueued: number;
  jobsCompleted: number;
  jobsFailed: number;
  sseConnections: number;
  streamInterruptions: number;
  toolExecutions: number;
  sandboxConnected: boolean;
}

export interface OarSubmitResult {
  job: OarJobPublic;
  existing: boolean;
  viewerToken: string | null;
  lastSequence: number;
}

/** The Dexie row mirror for OAR turns (the existing detached_runs table;
 * OAR rows are distinguished by run_config.oar_job_id being set). */
export interface OarRunMirror {
  serverUrl: string;
  jobId: string;
  execId: string;
  lastSequence: number;
}
