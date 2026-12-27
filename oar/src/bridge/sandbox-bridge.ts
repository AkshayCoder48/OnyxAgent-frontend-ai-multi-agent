/**
 * SANDBOX BRIDGE (PRD §8) — OAR's ONLY touchpoint with E2B.
 *
 * The in-sandbox engine is the EXISTING single-copy Onyx agent
 * (headless_runner.py, imported from the app's
 * src/lib/e2b/headless-agent.ts — never duplicated). This bridge
 * reproduces the app's launch mechanics 1:1 (same run.json protocol,
 * same detached spawn, same meta/result/events/history files), so tool
 * behavior, ONYX.md/skills initialization, workspace persistence and HF
 * snapshots are IDENTICAL to the existing execution mode.
 *
 * The `SandboxPort` interface exists so tests (and any future sandbox
 * backend) can substitute an in-memory sandbox without touching the
 * orchestrator.
 */
import type { RunnerLogEvent } from "../protocol.js";

export const EXEC_ROOT = "/home/user/.onyx/exec";
// Runner paths (RUNNER_PATH, RUNNER_VERSION_PATH, …) come from the app's
// src/lib/e2b/headless-agent.ts — the single source of truth. See
// e2b-provider.ts.

/** exec ids are [A-Za-z0-9_-]{4,80} — validated so a path can never
 * escape EXEC_ROOT (same rule as the app's exec-controller). */
export function execDir(execId: string): string {
  if (!/^[A-Za-z0-9_-]{4,80}$/.test(execId)) {
    throw new Error(`invalid execution id: ${execId}`);
  }
  return `${EXEC_ROOT}/${execId}`;
}

export interface LaunchResult {
  started: boolean;
  error?: string;
}

/** The per-execution operations OAR needs (a strict subset of the app's
 * exec-controller surface — reusing its wire protocol exactly). */
export interface SandboxPort {
  readonly sandboxId: string;
  /** Version-stamped runner deploy (cheap no-op when current). */
  deployRunner(): Promise<void>;
  /** Write meta.json + run.json and launch the detached runner. */
  launchExecution(execId: string, config: Record<string, unknown>): Promise<LaunchResult>;
  /** Runner log entries strictly after `after` (torn tail excluded). */
  readEvents(execId: string, after: number): Promise<RunnerLogEvent[]>;
  /** The execution meta (state, heartbeat_at, stage …) or null. */
  readMeta(execId: string): Promise<Record<string, unknown> | null>;
  /** The terminal result payload or null. */
  readResult(execId: string): Promise<Record<string, unknown> | null>;
  /** The execution's persisted history.json (the landing source). */
  readHistory(execId: string): Promise<unknown[] | null>;
  /** Liveness: is the runner process actually alive (pgrep), or null when
   * the probe itself could not run (fail-open — never classify as dead). */
  isRunnerAlive(execId: string): Promise<boolean | null>;
  /** Cooperative cancel: writes the cancel file + updates meta; force
   * additionally pkills. Mirrors the app's execCancel semantics. */
  cancelExecution(execId: string, opts?: { force?: boolean }): Promise<{ cooperative: boolean }>;
  /** Whole-sandbox VM pause/resume (E2B state-preserving freeze). */
  pauseSandbox(): Promise<void>;
  resumeSandbox(): Promise<void>;
  /** Fire-and-forget cleanup (never throws). */
  close(): void;
}

/** Acquires sandboxes for sessions (create or reconnect by id). */
export interface SandboxProvider {
  acquire(opts: {
    e2bApiKey: string;
    templateId?: string | null;
    sandboxId?: string | null;
  }): Promise<SandboxPort>;
}

// ── Shared helpers ───────────────────────────────────────────────────────

/** Parse the runner's append-only events.jsonl strictly after `after`,
 * stopping at the first torn line (a concurrent append mid-file must
 * never surface a half-written event). */
export function parseEventLines(text: string, after: number): RunnerLogEvent[] {
  const out: RunnerLogEvent[] = [];
  if (!text) return out;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let parsed: RunnerLogEvent;
    try {
      parsed = JSON.parse(line) as RunnerLogEvent;
    } catch {
      break; // torn trailing line — do not advance past it
    }
    if (typeof parsed.i !== "number") continue;
    if (parsed.i <= after) continue;
    out.push(parsed);
  }
  return out;
}

/** The detached-spawn command (identical to the app's detached-spawn.ts —
 * a setsid'd process whose stdio go to the exec log, never tied to any
 * request or connection lifetime). */
export function buildDetachedSpawnCommand(opts: {
  cwd: string;
  argv: string[];
  logPath: string;
}): string {
  const q = (s: string) => `'` + s.replace(/'/g, `'\\''`) + `'`;
  const py = [
    "import os,subprocess,json;",
    'subprocess.Popen(json.loads(os.environ["ONYX_SPAWN_ARGV"]),',
    "stdin=subprocess.DEVNULL,",
    'stdout=open(os.environ["ONYX_SPAWN_LOG"],"ab"),',
    "stderr=subprocess.STDOUT,",
    "start_new_session=True)",
  ].join("");
  return [
    `cd ${q(opts.cwd)}`,
    `&& ONYX_SPAWN_ARGV=${q(JSON.stringify(opts.argv))}`,
    `ONYX_SPAWN_LOG=${q(opts.logPath)}`,
    `python3 -c ${q(py)}`,
  ].join(" ");
}

/** The initial meta.json (the app's exact shape — state/stage/state_ts,
 * heartbeat, lease + fencing so a resumed exec never double-runs). */
export function initialMeta(
  execId: string,
  sandboxId: string,
  userId: string,
  conversationId: string,
  queued: boolean,
): Record<string, unknown> {
  const now = Date.now();
  return {
    exec_id: execId,
    state: queued ? "queued" : "starting",
    stage: queued ? "queued" : "starting",
    state_ts: { [queued ? "queued" : "starting"]: now },
    created_at: now,
    updated_at: now,
    heartbeat_at: now,
    exec_type: "background",
    user_id: userId,
    conversation_id: conversationId,
    message_id: "",
    sandbox_id: sandboxId,
    lease_owner: sandboxId,
    lease_expires_at: now + 15 * 60_000,
    fencing_token: 1,
    recovery_attempts: 0,
    attempts: 0,
  };
}
