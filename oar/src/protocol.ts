/**
 * OAR STRUCTURED EVENT PROTOCOL (PRD §6).
 *
 * Every event carries the same envelope; `sequence` is monotonically
 * increasing PER JOB, assigned at persist time (events are persisted
 * BEFORE they are broadcast to SSE subscribers — a reconnect replays
 * exactly the missing tail, never a gap, never a duplicate).
 *
 * `type` is one of the OAREventType literals below. Events are ALWAYS
 * generated from real backend activity — a tool.call.completed only ever
 * follows an actual tool execution inside the sandbox; there are no
 * fabricated progress events anywhere in this runtime.
 *
 * The `runner` envelope: the in-sandbox Onyx agent (headless_runner.py —
 * the SAME single-copy agent the existing execution mode uses) appends its
 * own vocabulary to the per-execution events.jsonl (run.started,
 * response.delta, reasoning.delta, tool_call, tool_result, …). OAR tails
 * that log and wraps each entry as an `agent.*` / `tool.*` OAREvent whose
 * `data` preserves the runner's payload shape 1:1 — the Onyx frontend
 * reuses its EXISTING event mappers (sandbox-stream-events.ts) on the
 * other side, so no tool or rendering logic is duplicated.
 */
export interface OAREvent {
  id: string;
  jobId: string;
  sessionId: string;
  /** Monotonic per-job sequence; SSE Last-Event-ID resume anchor. */
  sequence: number;
  timestamp: number;
  type: OAREventType;
  data: Record<string, unknown>;
}

export type OAREventType =
  | "job.created"
  | "job.started"
  | "job.heartbeat"
  | "agent.thinking"
  | "agent.text.delta"
  | "agent.text.completed"
  | "agent.reasoning.delta"
  | "tool.call.started"
  | "tool.call.arguments"
  | "tool.call.completed"
  | "tool.call.failed"
  | "tool.output"
  | "subagent.created"
  | "subagent.updated"
  | "subagent.completed"
  | "job.paused"
  | "job.resumed"
  | "job.completed"
  | "job.failed"
  | "job.cancelled";

/** One entry from the runner's append-only events.jsonl (stable `i` ids). */
export interface RunnerLogEvent {
  i: number;
  type: string;
  ts: number;
  data?: Record<string, unknown> | null;
}

/**
 * Map a runner log entry to its OAR event type. The runner's payload is
 * passed through 1:1 plus `__runnerType` — the ORIGINAL runner event
 * type — so the Onyx frontend can reconstruct a byte-identical
 * SandboxStreamEvent and feed it through its EXISTING mapper
 * (sandbox-stream-events.ts). OAR is a transparent transport over the
 * runner's vocabulary; nothing is re-encoded, re-derived or fabricated.
 * Unknown runner event types map to null (never fabricated).
 */
export function mapRunnerEvent(
  ev: RunnerLogEvent,
): { type: OAREventType; data: Record<string, unknown> } | null {
  const passthrough = { ...safe(ev.data), __runnerType: ev.type };
  switch (ev.type) {
    case "run.started":
    case "round.started":
    case "provider.request_retry":
    case "todo_event":
      return { type: "agent.thinking", data: passthrough };
    case "response.delta":
      return { type: "agent.text.delta", data: passthrough };
    case "reasoning.delta":
      return { type: "agent.reasoning.delta", data: passthrough };
    case "tool.started":
    case "tool_call":
    case "tool.preemit":
      return { type: "tool.call.started", data: passthrough };
    case "tool.delta":
    case "tool_call_delta":
      return { type: "tool.call.arguments", data: passthrough };
    case "tool.result":
    case "tool_result":
      return { type: "tool.output", data: passthrough };
    default:
      return null;
  }
}

function safe(d: Record<string, unknown> | null | undefined): Record<string, unknown> {
  return d ?? {};
}

// ── Job lifecycle (PRD §7) ────────────────────────────────────────────────

export type OarJobStatus =
  | "CREATED"
  | "QUEUED"
  | "RUNNING"
  | "WAITING_FOR_TOOL"
  | "PAUSED"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED";

export const TERMINAL_JOB_STATUSES: ReadonlySet<OarJobStatus> = new Set([
  "COMPLETED",
  "FAILED",
  "CANCELLED",
]);

/** Explicit legal transitions — the job manager rejects everything else. */
export const JOB_TRANSITIONS: Readonly<Record<OarJobStatus, readonly OarJobStatus[]>> = {
  CREATED: ["QUEUED", "CANCELLED"],
  QUEUED: ["RUNNING", "CANCELLED", "FAILED"],
  RUNNING: [
    "WAITING_FOR_TOOL",
    "PAUSED",
    "COMPLETED",
    "FAILED",
    "CANCELLED",
  ],
  // The runner executes tools synchronously in-sandbox; WAITING_FOR_TOOL is
  // the observed mid-tool state (also the ask-user gate's pause point).
  WAITING_FOR_TOOL: ["RUNNING", "PAUSED", "COMPLETED", "FAILED", "CANCELLED"],
  PAUSED: ["RUNNING", "CANCELLED", "FAILED"],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
};

export function canTransition(from: OarJobStatus, to: OarJobStatus): boolean {
  return JOB_TRANSITIONS[from]?.includes(to) ?? false;
}

/** Session record (PRD §9): the persistent binding between a conversation
 * and its sandbox + the agent's message/tool history. History survives
 * process restarts and is rebuilt for every provider request — OAR never
 * resets conversation context between responses. */
export interface OarSession {
  sessionId: string;
  userId: string;
  projectId: string | null;
  conversationId: string;
  activeJobId: string | null;
  executionMode: "oar";
  provider: string | null;
  model: string | null;
  sandboxId: string | null;
  createdAt: number;
  updatedAt: number;
}

/** Job record (PRD §7) — persisted before any state is acted on. */
export interface OarJob {
  jobId: string;
  sessionId: string;
  userId: string;
  projectId: string | null;
  conversationId: string;
  parentJobId: string | null;
  isSubagent: boolean;
  status: OarJobStatus;
  /** Idempotency key from the app; a duplicate submission returns the SAME
   * job instead of double-dispatching (PRD §7 "prevent duplicate job
   * execution"). */
  idempotencyKey: string | null;
  sandboxId: string | null;
  /** The per-execution dir inside the sandbox: .onyx/exec/<execId>/. */
  execId: string;
  prompt: string;
  runConfig: Record<string, unknown> | null;
  error: string | null;
  /** Highest OAR event sequence persisted for the job (replay cursor). */
  lastEventSequence: number;
  /** Highest RUNNER event index (`i` in events.jsonl) consumed for this
   * job — a DIFFERENT numbering space than lastEventSequence (the OAR log
   * also contains job.* events and skips unmapped runner entries). After
   * a restart, the sandbox tail resumes from HERE, never from the OAR
   * sequence, or runner events silently go missing. */
  lastRunnerSeq: number;
  lastProgressAt: number;
  createdAt: number;
  startedAt: number | null;
  completedAt: number | null;
  updatedAt: number;
}

export interface OarStats {
  version: string;
  uptimeMs: number;
  jobsActive: number;
  jobsQueued: number;
  jobsCompleted: number;
  jobsFailed: number;
  sseConnections: number;
  sandboxConnected: boolean;
}
