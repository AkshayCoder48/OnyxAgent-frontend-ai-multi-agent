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

export interface WorkerEnv {
  AGENT_STATE: KVNamespace;
  AGENT_QUEUE: Queue<QueueJobMessage>;
  AGENT_DLQ?: Queue<QueueJobMessage>;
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
  status: "completed" | "error";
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
