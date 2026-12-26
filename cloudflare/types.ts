export interface KVNamespace {
  get<T = string>(key: string, type?: "text" | "json"): Promise<T | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; limit?: number }): Promise<{ keys: Array<{ name: string }> }>;
}

export interface Queue<T = unknown> {
  send(message: T, options?: { delaySeconds?: number }): Promise<void>;
}

export interface QueueMessage<T = unknown> {
  readonly id: string;
  readonly timestamp: Date;
  readonly body: T;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface MessageBatch<T = unknown> {
  readonly queue: string;
  readonly messages: ReadonlyArray<QueueMessage<T>>;
}

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

/**
 * ── Durable Object (per-job SQLite state) ─────────────────────────────────
 * THE LATENCY FIX (2026-12-25): the job record + event log used to live in
 * Workers KV, whose reads are served from per-colo caches for up to 60s.
 * The client polls /jobs/events from ITS nearest colo while the queue
 * consumer writes from another — measured live, the ENTIRE finished answer
 * stayed invisible to the client for ~45-50s and then popped at once
 * ("instant model takes 1 minute to answer"). A per-job Durable Object
 * instance is single-threaded + strongly consistent (works on the free
 * plan, SQLite-backed): writes are visible to every read immediately.
 * It also makes the job lock atomic (the old KV lock had a read-verify
 * race). Payloads + checkpoints stay in KV (large values, not polled).
 */
export interface DOStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string | string[]): Promise<void>;
  list<T = unknown>(options?: {
    prefix?: string;
    startAfter?: string;
    limit?: number;
  }): Promise<Map<string, T>>;
  deleteAll(): Promise<void>;
  setAlarm(time: number): Promise<void>;
  getAlarm(): Promise<number | null>;
}

export interface DOState {
  storage: DOStorage;
  id: { name?: string; toString(): string };
}

export interface DurableObjectStub {
  fetch(url: string, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectId {
  toString(): string;
}

export interface DurableObjectNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): DurableObjectStub;
}

export interface WorkerEnv {
  AGENT_STATE: KVNamespace;
  AGENT_QUEUE: Queue<QueueJobMessage>;
  AGENT_DLQ?: Queue<QueueJobMessage>;
  /** Per-job Durable Object (strongly consistent job record + event log). */
  AGENT_JOB_STATE: DurableObjectNamespace;
  WORKER_AUTH_SECRET?: string;
  HF_TOKEN?: string;
  /** E2B sandbox API key — injected at provisioning (follow-up PRD: E2B is
   *  the execution engine; the Worker only orchestrates). */
  E2B_API_KEY?: string;
  /** Optional custom E2B sandbox template id (defaults to the SDK's). */
  E2B_SANDBOX_TEMPLATE?: string;
  ONYX_BUILD_ID?: string;
  ONYX_VERSION?: string;
  WORKER_NAME?: string;
  CALLBACK_URL?: string;
}

export type WorkerJobStatus =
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

export interface WorkerProviderConfig {
  chatUrl: string;
  apiKey?: string;
  model: string;
  fallbackModels?: string[];
  temperature?: number;
}

export interface WorkerJobSubmission {
  jobId: string;
  userId: string;
  deploymentId: string;
  conversationId: string;
  workspaceId: string;
  executionMode: "background" | "foreground";
  userMessage: string;
  systemPrompt?: string;
  history: Array<{ role: string; content: string }>;
  provider: WorkerProviderConfig;
  toolsEnabled?: boolean;
  maxRounds?: number;
  hfRepo?: string | null;
  /** Per-submission E2B key fallback (used when the Worker's E2B_API_KEY
   *  secret is absent — keeps E2B execution independent of deployment
   *  state, per the follow-up PRD). */
  e2bApiKey?: string;
  /** The app's public origin — lets the `search` tool drive the SAME
   *  /api/search engine (Yandex → Miklium → DuckDuckGo) the in-app tool
   *  uses, so web research works in background jobs (2026-12-25: "no
   *  tools other than file tools work in background jobs" fix). */
  appUrl?: string;
}

export interface QueueJobMessage {
  jobId: string;
  action: "start" | "continue" | "resume";
  checkpointId?: string;
  attempt: number;
}

export interface WorkerToolRecord {
  id: string;
  name: string;
  args: Record<string, unknown>;
  result: string;
  /** "interrupted" = the call was dispatched but its slice died before a
   * result was recorded; reconciliation settled it with a verify-don't-
   * repeat error so the resumed slice never blindly re-runs it. */
  status: "completed" | "error" | "interrupted";
}

export interface WorkerCheckpoint {
  checkpointId: string;
  seq: number;
  jobId: string;
  round: number;
  messages: Array<Record<string, unknown>>;
  completedToolIds: string[];
  toolRecords: WorkerToolRecord[];
  modifiedFiles: string[];
  deletedFiles: string[];
  assistantContent: string;
  thinking: string;
  todos: Array<{ id: string; title: string; status: string }>;
  hfSnapshotId?: string | null;
  /** The E2B sandbox this job's execution lives in (continuity: reconnect,
   *  never recreate unnecessarily — follow-up PRD). */
  e2bSandboxId?: string | null;
  updatedAt: number;
}

export interface WorkerJobEvent {
  seq: number;
  type: string;
  timestamp: number;
  data: Record<string, unknown>;
}

export interface WorkerJobRecord {
  jobId: string;
  userId: string;
  deploymentId: string;
  conversationId: string;
  workspaceId: string;
  objective: string;
  status: WorkerJobStatus;
  attempt: number;
  maxRounds: number;
  currentRound: number;
  checkpointId: string;
  checkpointSeq: number;
  lastEventSeq: number;
  hfSnapshotBefore: string | null;
  hfSnapshotAfter: string | null;
  /** Live E2B sandbox id for observability (authoritative copy lives in the
   *  checkpoint). */
  e2bSandboxId?: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  completedAt: number | null;
  lastProgressAt: number;
  /** Watchdog (2026-12-26 stuck-jobs PRD): how many times the DO alarm
   * re-enqueued this job after its slice died without a terminal state.
   * Bounded in the DO — beyond the cap the job fails honestly. */
  watchdogResumes?: number;
  result?: {
    content: string;
    thinking: string;
    toolCalls: WorkerToolRecord[];
    todos: Array<{ id: string; title: string; status: string }>;
    modifiedFiles: string[];
    hfSnapshotId: string | null;
  };
}

export interface WorkspaceIndex {
  workspaceId: string;
  files: Record<string, { path: string; size: number; updatedAt: number; sha256?: string }>;
  dirs: string[];
  lastSnapshotId?: string | null;
  updatedAt: number;
}
