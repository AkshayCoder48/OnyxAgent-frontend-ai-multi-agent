// ============================================================================
// EXECUTION CONTROLLER (Task 41 — Unified Execution PRD §2A + §5).
//
// The unified lifecycle owner for EVERY server-side execution type
// (background chat turns, scheduled occurrences, project-agent runs). The
// controller is STATELESS serverless code — the durable execution state
// lives INSIDE the user's E2B sandbox (per-execution directories under
// /home/user/.onyx/exec/<id>/ + the scheduler's registry/queue/history under
// /home/user/.onyx/sched/), which is what makes serverless ownership real:
// the browser is only ever a viewer/control surface; it never owns a run.
//
// PRD §2 separation of responsibilities, implemented:
//   A. THIS MODULE — the Execution Controller: creates + tracks execution
//      ids, drives lifecycle states, idempotent launches, cooperative
//      cancellation, ownership validation (the E2B key authorizes the
//      sandbox; the exec id addresses the run within it).
//   B. E2B RUNTIME — the sandbox itself: headless_runner.py v8 (the unified
//      agent runtime — LLM rounds, tools, workspace) + sched_daemon.py
//      (the scheduler engine). The controller only ever talks to files +
//      processes inside the sandbox.
//   C. DURABLE PERSISTENCE — the per-exec dirs (meta/events/history/result,
//      checkpointed every round) + the sched registry/queue/history + the
//      client Dexie mirrors + (self-hosted) the Prisma records. E2B is the
//      execution environment, NOT the only persistence: a lost E2B
//      connection leaves every record intact (the PRD's core rule).
//
// Every action here is called from /api/sandbox's switch with an already-
// resolved Sandbox, and returns a JSON-able result. All list/get surfaces
// STRIP the provider api_key — secrets never round-trip to the client.
// ============================================================================

import { Sandbox } from "@e2b/code-interpreter";
import { buildDetachedSpawnCommand } from "@/lib/e2b/detached-spawn";
import {
  HEADLESS_RUNNER_VERSION,
  RUNNER_PATH,
  deployHeadlessRunner,
} from "@/lib/e2b/headless-agent";
import {
  SCHED_REGISTRY_PATH,
  SCHED_PGREP_PATTERN,
  SCHED_QUEUE_PATH,
  SCHED_HISTORY_PATH,
  SCHED_HEARTBEAT_PATH,
  SCHED_TASKS_DIR,
  SCHED_INBOX_DIR,
  ensureSchedDaemon,
} from "@/lib/e2b/sched-daemon";

/** The per-execution root (mirrors the runner's EXEC_DIR layout). */
export const EXEC_ROOT = "/home/user/.onyx/exec";
/** Re-exported for the route (pause guard + external tick). */
export { SCHED_REGISTRY_PATH, SCHED_PGREP_PATTERN };

/**
 * Separated timeout budgets (PRD Part A §6) — never tie long-running
 * background execution lifetime to a short frontend HTTP or poll timeout.
 */
export const EXECUTION_TIMEOUTS = {
  /** Short client HTTP request timeout (status / control calls). */
  frontendRequestMs: 15_000,
  /** Status retrieval / liveness probe inside the sandbox. */
  statusRetrievalMs: 15_000,
  /** Individual tool execution ceiling. */
  toolOperationMs: 120_000,
  /** Sandbox provisioning / rotation operation budget. */
  sandboxOperationMs: 60_000,
  /** Worker lease / heartbeat staleness budget before recovery consideration. */
  workerLeaseMs: 90_000,
  /** Single recovery / relaunch attempt ceiling. */
  recoveryAttemptMs: 60_000,
  /** Long-running execution sandbox window (24h). */
  sandboxLifetimeMs: 24 * 60 * 60 * 1000,
} as const;

export type ExecutionState =
  | "queued"
  | "initializing"
  | "starting"
  | "running"
  | "thinking"
  | "executing_tools"
  | "waiting_for_tool"
  | "waiting_tool"
  | "checkpointing"
  | "reconnecting"
  | "recovering"
  | "cancel_requested"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface ExecutionMeta {
  exec_id: string;
  run_id?: string;
  exec_type?: string;
  conversation_id?: string;
  task_id?: string;
  occurrence_id?: string;
  state: ExecutionState | string;
  stage?: string | null;
  state_ts?: Record<string, number>;
  created_at?: number;
  updated_at?: number;
  heartbeat_at?: number;
  runner_pid?: number;
  runner_alive?: boolean;
  cancel_requested?: boolean;
  last_event_seq?: number;
  /** Worker lease + monotonic fencing token (prevents duplicate workers). */
  lease_owner?: string;
  lease_expires_at?: number;
  fencing_token?: number;
  recovery_attempts?: number;
  [key: string]: unknown;
}

export interface ExecutionResult {
  exec_id: string;
  state: string;
  final_text: string;
  error?: string | null;
  error_code?: string | null;
  completed_at?: number;
  tool_count?: number;
  rounds?: number;
  model?: string;
  degraded?: boolean;
  [key: string]: unknown;
}

export interface ScheduledTaskDef {
  id: string;
  name: string;
  instructions: string;
  schedule: Record<string, unknown>;
  timezone: string;
  enabled: boolean;
  misfire_policy: string;
  conversation_id?: string;
  provider?: {
    chat_url?: string;
    api_key?: string;
    model?: string;
    fallback_models?: string[];
  };
  max_attempts?: number;
  created_at?: number;
  updated_at?: number;
  last_due_at?: number;
  next_run_at?: number | null;
  last_run_at?: number | null;
  last_run_state?: string | null;
  last_occurrence_id?: string;
  schedule_problem?: string | null;
  [key: string]: unknown;
}

const TERMINAL_STATES = new Set(["completed", "failed", "cancelled"]);

/** Read + JSON-parse a sandbox file (null when absent/invalid). */
async function readJson(sandbox: Sandbox, path: string): Promise<unknown> {
  try {
    const text = await sandbox.files.read(path, { format: "text" });
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Read a JSONL journal (torn trailing line tolerated). */
async function readJournal(sandbox: Sandbox, path: string): Promise<Record<string, unknown>[]> {
  try {
    const text = await sandbox.files.read(path, { format: "text" });
    const rows: Record<string, unknown>[] = [];
    for (const line of text.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      try {
        rows.push(JSON.parse(t) as Record<string, unknown>);
      } catch {
        // torn trailing line — the completed line re-reads next poll
      }
    }
    return rows;
  } catch {
    return [];
  }
}

/** NEVER return the provider api_key to the client. */
export function stripSchedSecrets(task: ScheduledTaskDef): Record<string, unknown> {
  const { provider, ...rest } = task;
  return {
    ...rest,
    has_provider: !!(provider?.chat_url && provider?.api_key),
    provider_model: provider?.model ?? null,
  };
}

function execDir(execId: string): string {
  // exec ids are server/client-generated [a-z0-9_-]+ — validated so a path
  // can never escape EXEC_ROOT.
  if (!/^[A-Za-z0-9_-]{4,80}$/.test(execId)) {


    throw new Error(`invalid execution id: ${execId}`);
  }
  return `${EXEC_ROOT}/${execId}`;
}

/** Concurrency caps (PRD 9): per-user + global live-execution limits. */
const MAX_CONCURRENT_PER_USER = 3;
const MAX_CONCURRENT_GLOBAL = 6;

/** Count live (starting/running) chat executions in this sandbox, per user
 *  + globally - the cap check in execCreate. One command; a parse failure
 *  never blocks dispatch (best-effort caps). */
async function countLiveExecs(
  sandbox: Sandbox,
): Promise<{ byUser: Record<string, number>; global: number }> {
  // LIVE-PROCESS EVIDENCE (the refresh-auto-stop fix): count the runner
  // PROCESSES pgrep can see (their exec dir is in the argv), not meta state
  // — a crashed runner's meta can say "running" forever (no daemon to
  // dead-letter it), and those stale metas PERMANENTLY poisoned the caps:
  // every later send hit the cap, execCreate queued, and the client failed
  // the turn instantly ("auto stopping"). Only real processes count now.
  const py = [
    "import json,os,re,subprocess",
    "out=subprocess.run(['pgrep','-af','[h]eadless_runner.py'],capture_output=True,text=True).stdout",
    "dirs=set()",
    "for line in out.splitlines():",
    "    m=re.search(r'/home/user/.onyx/exec/([A-Za-z0-9_-]+)/', line)",
    "    if m: dirs.add(m.group(1))",
    "u={}; total=0",
    "for d in dirs:",
    "    try: meta=json.load(open('/home/user/.onyx/exec/%s/meta.json'%d))",
    "    except: continue",
    "    if meta.get('exec_type')=='background':",
    "        total+=1",
    "        uid=str(meta.get('user_id') or '?')",
    "        u[uid]=u.get(uid,0)+1",
    "print(json.dumps({'byUser':u,'global':total}))",
  ].join("\n");
  const probe = await sandbox.commands.run(`python3 -c "${py}"`, { timeoutMs: 20_000 });
  const parsed = JSON.parse((probe.stdout ?? "").trim() || "{}") as {
    byUser?: Record<string, number>;
    global?: number;
  };
  return { byUser: parsed.byUser ?? {}, global: parsed.global ?? 0 };
}

// ============================================================================
// exec_* — the unified execution surface
// ============================================================================

/**
 * Create (idempotently) + launch an execution. THE dispatch path for
 * background turns and manual run-now flows. Duplicate launches of the same
 * execution are no-ops (PRD §7): the exec dir + a live runner + non-terminal
 * meta → already:running, byte-identical config or not.
 */
export async function execCreate(
  sandbox: Sandbox,
  args: { executionId?: string; config: Record<string, unknown> },
): Promise<Record<string, unknown>> {
  const executionId =
    (typeof args.executionId === "string" && /^[A-Za-z0-9_-]{4,80}$/.test(args.executionId)
      ? args.executionId
      : `x_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`);
  const dir = execDir(executionId);
  const config = { ...(args.config ?? {}), exec_id: executionId };

  // 24H WINDOW FROM EXECUTION START (same rule as agent_start).
  try {
    await sandbox.setTimeout(24 * 60 * 60 * 1000);
  } catch {
    await sandbox.setTimeout(60 * 60 * 1000).catch(() => {});
  }

  // Idempotent launch: non-terminal meta + live runner process → no-op.
  const existingMeta = (await readJson(sandbox, `${dir}/meta.json`)) as ExecutionMeta | null;
  if (existingMeta && !TERMINAL_STATES.has(String(existingMeta.state))) {
    let alive = false;
    try {
      const probe = await sandbox.commands.run(
        `pgrep -f "[h]eadless_runner.py ${dir}/run" >/dev/null 2>&1 && echo 1 || echo 0`,
        { timeoutMs: 15_000 },
      );
      alive = (probe.stdout ?? "").trim() === "1";
    } catch {
      // best-effort — fall through to the launch
    }
    if (alive) {
      return { executionId, sandboxId: sandbox.sandboxId, started: true, already: "running" };
    }
    // A stale non-terminal exec (crashed runner) → this create is a RESUME
    // of the same exec id, not a duplicate: the runner re-reads its own
    // persisted state. Record the recovery state (PRD: recovering).
    try {
      const nextFence = (typeof existingMeta.fencing_token === "number" ? existingMeta.fencing_token : 0) + 1;
      const nextRecoveries = (typeof existingMeta.recovery_attempts === "number" ? existingMeta.recovery_attempts : 0) + 1;
      await sandbox.files.write(
        `${dir}/meta.json`,
        JSON.stringify({
          ...existingMeta,
          state: "recovering",
          stage: "Sandbox interrupted — recovering your workspace...",
          fencing_token: nextFence,
          recovery_attempts: nextRecoveries,
          lease_owner: sandbox.sandboxId,
          lease_expires_at: Date.now() + EXECUTION_TIMEOUTS.workerLeaseMs,
          updated_at: Date.now(),
        }),
      );
    } catch {
      // best-effort
    }
  }

  // CONCURRENCY CAPS (the execution-queue PRD §9): count live chat execs
  // per user + globally. Over a cap the execution is persisted as QUEUED
  // (run.json + association already durable BEFORE this point) and the
  // sandbox daemon's monitor spawns it the moment a slot frees — the
  // dispatch still returns immediately (fire-and-forget is preserved).
  const cfg = config as Record<string, unknown>;
  const userId = String(cfg.user_id ?? "");
  let spawnNow = true;
  try {
    const counts = await countLiveExecs(sandbox);
    const perUser = userId ? (counts.byUser[userId] ?? 0) : 0;
    if (perUser >= MAX_CONCURRENT_PER_USER || counts.global >= MAX_CONCURRENT_GLOBAL) {
      spawnNow = false;
    }
  } catch {
    // best-effort — an uncountable queue never blocks dispatch
  }

  // Early durable writes BEFORE the slower deploy (the refresh-race fix
  // from agent_start, generalized to per-exec dirs). The FULL association
  // tuple (PRD §7): userId + conversationId + messageId + executionId +
  // sandboxId — every later read can validate ownership.
  await sandbox.files.makeDir(dir).catch(() => {});
  await sandbox.files.write(
    `${dir}/meta.json`,
    JSON.stringify({
      exec_id: executionId,
      state: spawnNow ? "starting" : "queued",
      stage: spawnNow ? "starting" : "queued",
      state_ts: spawnNow ? { starting: Date.now() } : { queued: Date.now() },
      created_at: Date.now(),
      updated_at: Date.now(),
      heartbeat_at: Date.now(),
      exec_type: cfg.exec_type ?? "background",
      user_id: cfg.user_id ?? "",
      conversation_id: cfg.conversation_id ?? "",
      message_id: cfg.message_id ?? "",
      sandbox_id: sandbox.sandboxId,
      lease_owner: sandbox.sandboxId,
      lease_expires_at: Date.now() + EXECUTION_TIMEOUTS.workerLeaseMs,
      fencing_token: (typeof existingMeta?.fencing_token === "number" ? existingMeta.fencing_token : 0) + 1,
      recovery_attempts: typeof existingMeta?.recovery_attempts === "number" ? existingMeta.recovery_attempts : 0,
      attempts: (typeof existingMeta?.attempts === "number" ? existingMeta.attempts : 0),
    }),
  );
  if (!spawnNow) {
    // The queued job needs a WORKER: ensure the sandbox daemon (the same
    // one that drives scheduled tasks) is deployed + armed — it spawns the
    // job the moment a slot frees. Without this, a queued job on a sandbox
    // with no scheduled tasks never ran at all.
    try {
      const { ensureSchedDaemon } = await import("./sched-daemon");
      await ensureSchedDaemon(sandbox);
    } catch (err) {
      console.warn(`[sandbox] exec ${executionId} queued but the daemon could not be ensured:`, err);
    }
    console.log(
      `[sandbox] exec ${executionId} QUEUED (concurrency cap) — the daemon spawns it when a slot frees`,
    );
    return { executionId, sandboxId: sandbox.sandboxId, started: false, queued: true };
  }
  const configRaw = JSON.stringify(config);
  await sandbox.files.write(`${dir}/run.json`, configRaw);
  await sandbox.commands.run(`chmod 600 ${dir}/run.json`).catch(() => {});

  // Deploy the runner (version-stamped, cheap when current) BEFORE launch.
  await deployHeadlessRunner(sandbox);
  try {
    const result = await sandbox.commands.run(
      buildDetachedSpawnCommand({
        cwd: "/home/user",
        argv: ["python3", RUNNER_PATH, `${dir}/run.json`],
        logPath: `${dir}/runner.log`,
      }) + " && echo started",
      { cwd: "/home/user", timeoutMs: 15_000 },
    );
    const started = (result.stdout ?? "").includes("started") && (result.exitCode ?? 0) === 0;
    console.log(`[sandbox] exec ${executionId} launched (sandbox=${sandbox.sandboxId}, started=${started})`);
    return { executionId, sandboxId: sandbox.sandboxId, started };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return { executionId, sandboxId: sandbox.sandboxId, started: false, error: `launch_failed: ${errMsg}` };
  }
}

/** The execution's current state — meta + terminal result + liveness.
 *  includeHistory also returns the execution's persisted chat history (the
 *  landing path converts its seed-relative slice) + the sandbox todos. */
export async function execGet(
  sandbox: Sandbox,
  args: { executionId: string; includeHistory?: boolean },
): Promise<Record<string, unknown>> {
  const dir = execDir(args.executionId);
  const meta = (await readJson(sandbox, `${dir}/meta.json`)) as ExecutionMeta | null;
  const result = (await readJson(sandbox, `${dir}/result.json`)) as ExecutionResult | null;
  if (!meta && !result) {
    return { executionId: args.executionId, notFound: true };
  }
  // Liveness evidence: heartbeat freshness (the runner rewrites meta every
  // 10s) + the process probe.
  let runnerAlive = false;
  try {
    const probe = await sandbox.commands.run(
      `pgrep -f "[h]eadless_runner.py ${dir}/run" >/dev/null 2>&1 && echo 1 || echo 0`,
      { timeoutMs: 15_000 },
    );
    runnerAlive = (probe.stdout ?? "").trim() === "1";
  } catch {
    // best-effort
  }
  const heartbeatAgeMs =
    typeof meta?.heartbeat_at === "number" ? Date.now() - meta.heartbeat_at : null;
  const payload: Record<string, unknown> = {
    executionId: args.executionId,
    meta,
    result,
    runnerAlive,
    heartbeatAgeMs,
    terminal: result !== null || (meta ? TERMINAL_STATES.has(String(meta.state)) : false),
  };
  if (args.includeHistory === true) {
    const history = await readJson(sandbox, `${dir}/history.json`);
    payload.history = Array.isArray(history) ? history : [];
    payload.sandboxTodos = await readJson(sandbox, "/home/user/todos.json");
  }
  // Legacy status projection: the runner ALSO writes a legacy-shaped
  // status.json inside the exec dir (status/stage/round_no/current_tool)
  // — the adoption adapter maps it 1:1 onto AgentStatusResponse so the
  // existing bubble-status + onProgress consumers keep working unchanged.
  payload.statusProjection = await readJson(sandbox, `${dir}/status.json`);
  return payload;
}

/** Replay events strictly after `after` (one-shot; the SSE stream replays
 *  live). Returns the status snapshot too, so a reconnecting client learns
 *  the current state without a second call. */
export async function execEvents(
  sandbox: Sandbox,
  args: { executionId: string; after?: number },
): Promise<Record<string, unknown>> {
  const dir = execDir(args.executionId);
  const after = Number.isFinite(Number(args.after)) ? Math.trunc(Number(args.after)) : -1;
  const text = await sandbox.files
    .read(`${dir}/events.jsonl`, { format: "text" })
    .catch(() => "");
  const lines = text ? text.split("\n").filter((l) => l.trim()) : [];
  const events: Record<string, unknown>[] = [];
  let cursor = after;
  for (const line of lines) {
    let parsed: { i?: number } & Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as { i?: number };
    } catch {
      break; // torn trailing line — do not advance past it
    }
    const id = typeof parsed.i === "number" ? parsed.i : 0;
    if (id <= cursor) continue;
    events.push(parsed);
    cursor = id;
  }
  const meta = (await readJson(sandbox, `${dir}/meta.json`)) as ExecutionMeta | null;
  return {
    executionId: args.executionId,
    events,
    cursor,
    state: meta?.state ?? null,
    terminal: meta ? TERMINAL_STATES.has(String(meta.state)) : false,
  };
}

/**
 * PAUSE an execution (the PRD's explicit user action, distinct from
 * cancellation): freeze the WHOLE sandbox VM with the runner mid-flight —
 * E2B pause preserves full state indefinitely and any later connect
 * auto-resumes in place, so the runner continues exactly where it froze.
 * meta is marked paused FIRST (the frozen runner cannot object); the
 * runner's next write_status flips it back to running after a resume.
 */
export async function execPause(
  sandbox: Sandbox,
  args: { executionId: string },
): Promise<Record<string, unknown>> {
  const dir = execDir(args.executionId);
  const meta = (await readJson(sandbox, `${dir}/meta.json`)) as ExecutionMeta | null;
  if (!meta) return { executionId: args.executionId, ok: false, reason: "not_found" };
  if (TERMINAL_STATES.has(String(meta.state))) {
    return { executionId: args.executionId, ok: false, reason: "terminal" };
  }
  await sandbox.files.write(
    `${dir}/meta.json`,
    JSON.stringify({
      ...meta,
      state: "paused",
      stage: "paused",
      paused_at: Date.now(),
      updated_at: Date.now(),
    }),
  );
  await sandbox.pause();
  return { executionId: args.executionId, ok: true, paused: true, sandboxId: sandbox.sandboxId };
}

/**
 * RESUME a paused execution: the caller passes an ALREADY-CONNECTED sandbox
 * (connect auto-resumes a paused one), we re-arm the 24h window + flip meta
 * back to running (the frozen runner picks up mid-instruction; its next
 * heartbeat re-stamps liveness).
 */
export async function execResume(
  sandbox: Sandbox,
  args: { executionId: string },
): Promise<Record<string, unknown>> {
  const dir = execDir(args.executionId);
  const meta = (await readJson(sandbox, `${dir}/meta.json`)) as ExecutionMeta | null;
  if (!meta) return { executionId: args.executionId, ok: false, reason: "not_found" };
  try {
    await sandbox.setTimeout(24 * 60 * 60 * 1000);
  } catch {
    await sandbox.setTimeout(60 * 60 * 1000).catch(() => {});
  }
  await sandbox.files.write(
    `${dir}/meta.json`,
    JSON.stringify({
      ...meta,
      state: "running",
      stage: "resumed",
      resumed_at: Date.now(),
      updated_at: Date.now(),
    }),
  );
  return { executionId: args.executionId, ok: true, resumed: true, sandboxId: sandbox.sandboxId };
}

/** Keys whose VALUES are masked at the operations boundary — defense in
 *  depth: the runner never records secrets, but any key that LOOKS like a
 *  credential is masked anyway before anything leaves the sandbox. */
const SENSITIVE_KEY_RE =
  /authorization|api[-_]?key|token|password|passwd|secret|credential|cookie|private[-_]?key|session[-_]?id|x[-_]api[-_]key|bearer|^env$/i;
const INLINE_SECRET_RE =
  /\b(Bearer\s+[A-Za-z0-9._~+/-]{12,}|(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|github_pat|xoxb|xoxp|AIza)[-_A-Za-z0-9]{12,})/g;
const REDACTED = "[redacted]";

export function redactDeep(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[depth-limit]";
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? REDACTED : redactDeep(v, depth + 1);
    }
    return out;
  }
  if (typeof value === "string") {
    const cleaned = value.replace(INLINE_SECRET_RE, REDACTED);
    if (cleaned.length > 8000) {
      return cleaned.slice(0, 8000) + `… (+${cleaned.length - 8000} chars)`;
    }
    return cleaned;
  }
  return value;
}

/**
 * SEE RAW (PRD 6) — the execution's ACTUAL recorded API operations, derived
 * from events.jsonl (the runner's append-only operation log): AI provider
 * requests (endpoint, model, wire mode, HTTP status, duration, retries)
 * and tool executions (name, args, result, duration, success). Nothing is
 * fabricated — operations without HTTP-level detail surface their real
 * recorded metadata, and anything secret-shaped is masked at this boundary.
 */
export async function execOperations(
  sandbox: Sandbox,
  args: { executionId: string },
): Promise<Record<string, unknown>> {
  const dir = execDir(args.executionId);
  const text = await sandbox.files.read(`${dir}/events.jsonl`, { format: "text" }).catch(() => "");
  const lines = text ? text.split("\n").filter((l) => l.trim()) : [];
  type Ev = { i?: number; ts?: number; type?: string; data?: Record<string, unknown> };
  const events: Ev[] = [];
  for (const line of lines) {
    try {
      events.push(JSON.parse(line) as Ev);
    } catch {
      break; // torn trailing line
    }
  }
  type Op = Record<string, unknown> & { op_id: string; started_at: number };
  const byRequest = new Map<string, Op>();
  const byTool = new Map<string, Op>();
  const operations: Op[] = [];
  for (const ev of events) {
    const d = ev.data ?? {};
    const ts = typeof ev.ts === "number" ? ev.ts : 0;
    if (ev.type === "provider.request_started") {
      const reqId = String(d.request_id ?? `r${ev.i}`);
      const op: Op = {
        op_id: `op_${reqId}`,
        kind: "ai_provider",
        method: typeof d.method === "string" ? d.method : "POST",
        endpoint: typeof d.endpoint === "string" ? d.endpoint : null,
        model: d.model ?? null,
        stream: d.stream ?? null,
        tools: d.tools ?? null,
        wire_mode: d.wire_mode ?? null,
        messages_count: d.messages_count ?? null,
        request_id: reqId,
        status: "in_flight",
        started_at: ts,
      };
      byRequest.set(reqId, op);
      operations.push(op);
    } else if (ev.type === "provider.response_received" || ev.type === "provider.request_failed") {
      const reqId = String(d.request_id ?? "");
      const op = byRequest.get(reqId);
      if (op) {
        op.status = ev.type === "provider.response_received" ? "succeeded" : "failed";
        op.http_status = d.http_status ?? null;
        op.duration_ms = d.duration_ms ?? null;
        op.completed_at = ts;
      }
    } else if (ev.type === "provider.request_retry") {
      const reqId = String(d.request_id ?? "");
      const op = byRequest.get(reqId);
      if (op) op.retried = true;
    } else if (ev.type === "tool.started") {
      const callId = String(d.call_id ?? `t${ev.i}`);
      const op: Op = {
        op_id: `op_tool_${callId}`,
        kind: "tool",
        tool_name: d.name ?? null,
        tool_call_id: callId,
        tool_execution_id: d.tool_execution_id ?? null,
        args: d.args ?? null,
        status: "in_flight",
        started_at: ts,
      };
      byTool.set(callId, op);
      operations.push(op);
    } else if (ev.type === "tool.result") {
      const callId = String(d.call_id ?? "");
      const op = byTool.get(callId);
      if (op) {
        op.status = d.ok === true ? "succeeded" : "failed";
        op.duration_ms = d.duration_ms ?? null;
        op.result = d.result ?? null;
        op.dispatched = d.dispatched ?? null;
        op.completed_at = ts;
      }
    }
  }
  const meta = (await readJson(sandbox, `${dir}/meta.json`)) as ExecutionMeta | null;
  return {
    executionId: args.executionId,
    meta: meta
      ? (redactDeep(meta) as Record<string, unknown>)
      : null,
    operations: operations.map((op) => redactDeep(op) as Record<string, unknown>),
    count: operations.length,
  };
}

/**
 * Cancel an execution COOPERATIVELY: write the cancel flag; the runner (v8)
 * notices it before the next round / before the next tool dispatch / between
 * stream chunks — completed rounds + tool results are preserved (PRD §7/§8).
 * `force` (or a dead process) escalates to pkill of THAT exec's runner only.
 */
export async function execCancel(
  sandbox: Sandbox,
  args: { executionId: string; force?: boolean },
): Promise<Record<string, unknown>> {
  const dir = execDir(args.executionId);
  try {
    await sandbox.files.write(`${dir}/cancel`, String(Date.now()));
  } catch {
    // best-effort — the force path below still stops the process
  }

  let runnerAlive = false;
  if (args.force !== true) {
    try {
      const probe = await sandbox.commands.run(
        `pgrep -f "[h]eadless_runner.py ${dir}/run" >/dev/null 2>&1 && echo 1 || echo 0`,
        { timeoutMs: EXECUTION_TIMEOUTS.statusRetrievalMs },
      );
      runnerAlive = (probe.stdout ?? "").trim() === "1";
    } catch {
      runnerAlive = false;
    }
  }

  // Cooperative cancel (PRD Part A §4/§14): while the runner is still settling
  // an in-flight tool or checkpoint, transition to "cancel_requested" so
  // completed tool results are preserved cleanly before settling to "cancelled".
  const nextState: ExecutionState =
    args.force === true || !runnerAlive ? "cancelled" : "cancel_requested";
  const now = Date.now();
  try {
    const prevMeta = ((await readJson(sandbox, `${dir}/meta.json`)) as Record<string, unknown> | null) ?? {};
    if (!TERMINAL_STATES.has(String(prevMeta.state ?? ""))) {
      await sandbox.files.write(
        `${dir}/meta.json`,
        JSON.stringify({
          ...prevMeta,
          cancel_requested: true,
          cancel_requested_at: prevMeta.cancel_requested_at ?? now,
          state: nextState,
          stage: nextState === "cancel_requested" ? "Cancelling safely..." : "cancelled",
          updated_at: now,
        }),
      );
    }
  } catch {
    // best-effort
  }
  if (args.force === true) {
    await sandbox.commands
      .run(`pkill -f "headless_runner.py ${dir}/run.json" 2>/dev/null; true`, {
        timeoutMs: EXECUTION_TIMEOUTS.statusRetrievalMs,
      })
      .catch(() => {});
  }
  return {
    executionId: args.executionId,
    cancelled: nextState === "cancelled",
    cancelRequested: true,
    state: nextState,
    cooperative: args.force !== true,
  };
}

/** List executions (optionally filtered by conversation) — newest first. */
export async function execList(
  sandbox: Sandbox,
  args: { conversationId?: string; limit?: number },
): Promise<Record<string, unknown>> {
  let listing = "";
  try {
    const res = await sandbox.commands.run(`ls -1 ${EXEC_ROOT} 2>/dev/null | tail -60`, {
      timeoutMs: 15_000,
    });
    listing = res.stdout ?? "";
  } catch {
    listing = "";
  }
  const ids = listing.split("\n").map((s) => s.trim()).filter(Boolean).reverse();
  const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 60);
  const out: Record<string, unknown>[] = [];
  for (const id of ids.slice(0, limit)) {
    try {
      const meta = (await readJson(sandbox, `${EXEC_ROOT}/${id}/meta.json`)) as ExecutionMeta | null;
      if (!meta) continue;
      if (args.conversationId && meta.conversation_id !== args.conversationId) continue;
      const { provider, ...safe } = meta as unknown as Record<string, unknown> & { provider?: unknown };
      void provider;
      out.push(safe);
    } catch {
      // skip unreadable dirs
    }
  }
  return { executions: out };
}

// ============================================================================
// sched_* — the scheduled-task surface (registry + daemon + queue + history)
// ============================================================================

async function readRegistry(sandbox: Sandbox): Promise<{ tasks: ScheduledTaskDef[] }> {
  const reg = (await readJson(sandbox, SCHED_REGISTRY_PATH)) as { tasks?: ScheduledTaskDef[] } | null;
  return { tasks: Array.isArray(reg?.tasks) ? reg!.tasks : [] };
}

async function writeRegistry(sandbox: Sandbox, registry: { tasks: ScheduledTaskDef[] }): Promise<void> {
  await sandbox.files.makeDir(SCHED_REGISTRY_PATH.slice(0, SCHED_REGISTRY_PATH.lastIndexOf("/"))).catch(() => {});
  await sandbox.files.write(SCHED_REGISTRY_PATH, JSON.stringify(registry, null, 1));
}

/** Register (create or update-by-id) a task; ensures the daemon is armed.
 *  The task carries the PROVIDER SNAPSHOT the occurrences run with (the
 *  same trust model as background run.json — the key lives inside the
 *  user's own sandbox, chmod'd private by the daemon). */
export async function schedRegister(
  sandbox: Sandbox,
  args: { task: Record<string, unknown> },
): Promise<Record<string, unknown>> {
  const incoming = args.task ?? {};
  const id = typeof incoming.id === "string" && /^[A-Za-z0-9_-]{4,80}$/.test(incoming.id)
    ? incoming.id
    : `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const registry = await readRegistry(sandbox);
  const existingIdx = registry.tasks.findIndex((t) => t.id === id);
  const task: ScheduledTaskDef = {
    ...(existingIdx >= 0 ? registry.tasks[existingIdx] : {}),
    ...incoming,
    id,
    created_at: existingIdx >= 0 ? registry.tasks[existingIdx]!.created_at : Date.now(),
    updated_at: Date.now(),
  } as ScheduledTaskDef;
  // Reset the due cursor when the schedule definition changed.
  const scheduleChanged =
    existingIdx >= 0 &&
    JSON.stringify(registry.tasks[existingIdx]!.schedule) !== JSON.stringify(task.schedule);
  if (scheduleChanged) {
    task.last_due_at = 0;
    task.next_run_at = null;
  }
  if (existingIdx >= 0) registry.tasks[existingIdx] = task;
  else registry.tasks.push(task);
  await writeRegistry(sandbox, registry);
  // Arm the engine + watchdog (a scheduling sandbox gets the 24h window +
  // the cron revive line; the pause guard keeps it un-paused).
  const daemon = await ensureSchedDaemon(sandbox);
  await sandbox.commands.run(`chmod 600 ${SCHED_REGISTRY_PATH}`).catch(() => {});
  // Seed the task's persistent chat so the first occurrence has context.
  await sandbox.files.makeDir(`${SCHED_TASKS_DIR}/${id}`).catch(() => {});
  return { ok: true, task: stripSchedSecrets(task), daemon };
}

/** List tasks (secrets stripped) + daemon status + queue depth. */
export async function schedList(
  sandbox: Sandbox,
  args: { includeQueue?: boolean },
): Promise<Record<string, unknown>> {
  const registry = await readRegistry(sandbox);
  const daemon = await ensureSchedDaemon(sandbox);
  const queue = args.includeQueue === true ? await readJournal(sandbox, SCHED_QUEUE_PATH) : [];
  return {
    ok: true,
    tasks: registry.tasks.map(stripSchedSecrets),
    daemon,
    queueDepth: queue.filter((r) => r.state === "pending" || r.state === "running").length,
  };
}

/** Update task fields (name/instructions/schedule/timezone/misfire/enabled). */
export async function schedUpdate(
  sandbox: Sandbox,
  args: { id: string; fields: Record<string, unknown> },
): Promise<Record<string, unknown>> {
  const registry = await readRegistry(sandbox);
  const idx = registry.tasks.findIndex((t) => t.id === args.id);
  if (idx < 0) return { ok: false, error: "task_not_found" };
  const current = registry.tasks[idx]!;
  const fields = args.fields ?? {};
  const allowed = ["name", "instructions", "schedule", "timezone", "misfire_policy", "enabled", "conversation_id", "provider", "max_attempts"];
  const patch: Record<string, unknown> = {};
  for (const key of allowed) {
    if (key in fields) patch[key] = fields[key];
  }
  if ("schedule" in patch && JSON.stringify(current.schedule) !== JSON.stringify(patch.schedule)) {
    patch.last_due_at = 0;
    patch.next_run_at = null;
  }
  const updated = { ...current, ...patch, id: current.id, updated_at: Date.now() } as ScheduledTaskDef;
  registry.tasks[idx] = updated;
  await writeRegistry(sandbox, registry);
  const daemon = await ensureSchedDaemon(sandbox);
  return { ok: true, task: stripSchedSecrets(updated), daemon };
}

/** Pause (no new occurrences; running ones finish — pause ≠ stop). */
export async function schedPause(
  sandbox: Sandbox,
  args: { id: string },
): Promise<Record<string, unknown>> {
  return schedUpdate(sandbox, { id: args.id, fields: { enabled: false } });
}

/** Resume (the next tick re-computes due occurrences; misfire policy
 *  decides what happens to anything that came due while paused). */
export async function schedResume(
  sandbox: Sandbox,
  args: { id: string },
): Promise<Record<string, unknown>> {
  return schedUpdate(sandbox, { id: args.id, fields: { enabled: true } });
}

/** Delete a task (history is preserved — it is the audit trail). */
export async function schedDelete(
  sandbox: Sandbox,
  args: { id: string },
): Promise<Record<string, unknown>> {
  const registry = await readRegistry(sandbox);
  const before = registry.tasks.length;
  registry.tasks = registry.tasks.filter((t) => t.id !== args.id);
  await writeRegistry(sandbox, registry);
  return { ok: true, removed: before - registry.tasks.length };
}

/** The occurrence queue (pending + running rows — the running rows carry
 *  exec_ids, the input of the Stop control). */
export async function schedQueue(
  sandbox: Sandbox,
  args: { state?: string },
): Promise<Record<string, unknown>> {
  const rows = await readJournal(sandbox, SCHED_QUEUE_PATH);
  const wanted = args.state ? [args.state] : ["pending", "running"];
  return { rows: rows.filter((r) => wanted.includes(String(r.state))) };
}

/** Run NOW: enqueue an immediate occurrence + poke the daemon (it reacts
 *  within ~1s instead of the 15s tick). The occurrence runs through the
 *  SAME unified runtime as every other execution. */
export async function schedRunNow(
  sandbox: Sandbox,
  args: { id: string },
): Promise<Record<string, unknown>> {
  const registry = await readRegistry(sandbox);
  const task = registry.tasks.find((t) => t.id === args.id);
  if (!task) return { ok: false, error: "task_not_found" };
  const occId = `occ_${args.id}_now_${Date.now()}`;
  const execId = `sx_${args.id}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await readJournal(sandbox, SCHED_QUEUE_PATH); // warm the journal read path
  // Append the queue row via shell (atomic append, no read-modify-write of
  // the whole journal from the server side — the daemon owns rewrites).
  const row = {
    occurrence_id: occId,
    task_id: args.id,
    trigger: "run_now",
    scheduled_for: Date.now(),
    state: "pending",
    attempts: 0,
    created_at: Date.now(),
    exec_id: execId,
  };
  await sandbox.files.makeDir(SCHED_QUEUE_PATH.slice(0, SCHED_QUEUE_PATH.lastIndexOf("/"))).catch(() => {});
  await sandbox.commands.run(
    `printf '%s\\n' '${JSON.stringify(row).replace(/'/g, "'\\''")}' >> ${SCHED_QUEUE_PATH}`,
    { timeoutMs: 15_000 },
  );
  await ensureSchedDaemon(sandbox);
  // POKE: the daemon's sleep loop wakes within ~1s on this file.
  await sandbox.files.write(`${SCHED_QUEUE_PATH}.poke`, String(Date.now())).catch(() => {});
  return { ok: true, occurrenceId: occId, execId };
}

/** Queue user messages for the task's conversation (merged into the task
 *  chat by the daemon before the next occurrence — the PRD's "scheduled
 *  task = a normal persistent chat"). */
export async function schedInbox(
  sandbox: Sandbox,
  args: { taskId: string; messages: { client_id?: string; content: string; ts?: number }[] },
): Promise<Record<string, unknown>> {
  const messages = Array.isArray(args.messages) ? args.messages : [];
  if (!messages.length) return { ok: true, queued: 0 };
  await sandbox.files.makeDir(SCHED_INBOX_DIR).catch(() => {});
  const lines = messages
    .filter((m) => typeof m?.content === "string" && m.content.trim())
    .map((m) =>
      JSON.stringify({
        client_id: typeof m.client_id === "string" && m.client_id ? m.client_id : `cm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        content: m.content,
        ts: typeof m.ts === "number" ? m.ts : Date.now(),
      }),
    )
    .join("\n");
  await sandbox.commands.run(
    `printf '%s\\n' '${lines.replace(/'/g, "'\\''")}' >> ${SCHED_INBOX_DIR}/${args.taskId}.jsonl`,
    { timeoutMs: 15_000 },
  );
  return { ok: true, queued: messages.length };
}

/** Occurrence history for a task (newest first). */
export async function schedHistory(
  sandbox: Sandbox,
  args: { taskId?: string; limit?: number },
): Promise<Record<string, unknown>> {
  const rows = await readJournal(sandbox, SCHED_HISTORY_PATH);
  const limit = Math.min(Math.max(Number(args.limit) || 25, 1), 100);
  const filtered = args.taskId ? rows.filter((r) => r.task_id === args.taskId) : rows;
  return { ok: true, runs: filtered.slice(-limit).reverse() };
}

/** The task's persistent chat (the client syncs this into its Dexie
 *  conversation). */
export async function schedTaskChat(
  sandbox: Sandbox,
  args: { taskId: string },
): Promise<Record<string, unknown>> {
  if (!/^[A-Za-z0-9_-]{4,80}$/.test(args.taskId)) {
    return { ok: false, error: "invalid_task_id" };
  }
  const chat = (await readJson(sandbox, `${SCHED_TASKS_DIR}/${args.taskId}/chat.json`)) as
    | { messages?: unknown[] }
    | null;
  return { ok: true, messages: Array.isArray(chat?.messages) ? chat!.messages : [] };
}

/**
 * THE TICK — the external scheduler heartbeat. Anyone can drive it: the
 * app while open (heartbeat), a Vercel cron, a GitHub Actions cron, or any
 * 1-minute external pinger. The tick is IDEMPOTENT and safe to duplicate:
 * the daemon (and every action it takes) is duplicate-proof by
 * construction. It re-arms the daemon + watchdog, re-arms the 24h window,
 * and reports the engine status. This is what makes scheduled tasks fire
 * while nobody has the app open (PRD §5).
 */
export async function schedTick(
  sandbox: Sandbox,
  args: { action?: string },
): Promise<Record<string, unknown>> {
  const registry = await readRegistry(sandbox);
  const daemon = await ensureSchedDaemon(sandbox);
  let heartbeatAgeMs: number | null = null;
  try {
    const hb = await sandbox.files.read(SCHED_HEARTBEAT_PATH, { format: "text" });
    const hbMs = Number.parseInt(String(hb).trim(), 10);
    if (Number.isFinite(hbMs)) heartbeatAgeMs = Date.now() - hbMs;
  } catch {
    // no heartbeat yet
  }
  const queue = await readJournal(sandbox, SCHED_QUEUE_PATH);
  const running = queue.filter((r) => r.state === "running");
  const pending = queue.filter((r) => r.state === "pending");
  const nextDueAt = registry.tasks
    .map((t) => t.next_run_at ?? null)
    .filter((v): v is number => typeof v === "number")
    .sort((a, b) => a - b)[0] ?? null;
  return {
    ok: true,
    ticked: true,
    tasks: registry.tasks.length,
    enabledTasks: registry.tasks.filter((t) => t.enabled).length,
    running: running.length,
    pending: pending.length,
    nextDueAt,
    heartbeatAgeMs,
    daemon,
    registryLost: registry.tasks.length === 0,
  };
}
