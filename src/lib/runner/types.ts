/**
 * MULTI-RUNNER ARCHITECTURE — shared types (Multi-Runner PRD).
 *
 * Onyx Agent executes on a pluggable "Runner":
 *   • browser — the default: everything runs inside the active browser
 *     session (the in-page agent loop + existing E2B sandbox code
 *     execution where configured). No background execution.
 *   • vps    — the user's own Linux VPS: the Onyx runner daemon is
 *     provisioned over SSH and executes jobs persistently, 24/7, with
 *     event streaming + replay to the frontend.
 *
 * The selected runner decides WHERE execution happens — never WHICH
 * agent capabilities are available (providers, model selection, system
 * prompt / ONYX.md, tools and workspace rules stay shared).
 */

export type RunnerMode = "browser" | "vps";

export const RUNNER_MODES: readonly RunnerMode[] = ["browser", "vps"] as const;

export function isRunnerMode(v: unknown): v is RunnerMode {
  return v === "browser" || v === "vps";
}

/* ────────────────────────────────────────────────────────────────────────
 * SSH CONNECTION CONFIG (client → server, per call — BYOK like the E2B key)
 * ──────────────────────────────────────────────────────────────────────── */

export type VpsAuthMethod = "private_key" | "password";

/** Everything needed to reach the user's VPS over SSH. Stored CLIENT-side
 *  only (vault-encrypted in Dexie `user_settings.extra.vps_ssh_encrypted`)
 *  and re-submitted per API call — the server never persists it. */
export interface VpsSshConfig {
  host: string;
  port: number;
  username: string;
  authMethod: VpsAuthMethod;
  /** PEM/OPENSSH private key body (private_key auth). */
  privateKey?: string;
  /** SSH password (password auth). */
  password?: string;
  /** Optional passphrase for an encrypted private key. */
  passphrase?: string;
  /** Optional human-friendly connection name. */
  name?: string;
}

/** A config safe to keep in non-secret stores / logs: everything sensitive
 *  stripped, host masked. */
export interface VpsConnectionInfo {
  connectionId: string;
  name: string;
  hostMasked: string;
  port: number;
  username: string;
  /** SSH host-key fingerprint (SHA256 …, OpenSSH format) — pinned on first
   *  connect and verified on every later connect (identity validation). */
  hostFingerprint: string;
  os: string;
  arch: string;
  /** Runner daemon reachability + version, from the last health check. */
  runnerStatus: "connected" | "disconnected" | "unverified";
  runnerVersion?: string;
  lastHealthCheck?: number;
  connectedAt?: number;
}

export function maskHost(host: string): string {
  if (!host) return "";
  if (/^[0-9.]+$/.test(host)) {
    // IPv4 — keep first two octets
    const parts = host.split(".");
    if (parts.length === 4) return `${parts[0]}.${parts[1]}.*.*`;
    return host;
  }
  if (host.includes(":")) return host; // IPv6 — leave as-is (masking is ambiguous)
  const dot = host.indexOf(".");
  if (dot <= 0) return host;
  const base = host.slice(0, dot);
  return `${base.slice(0, Math.max(1, Math.min(8, base.length)))}***${host.slice(dot)}`;
}

/* ────────────────────────────────────────────────────────────────────────
 * VERIFICATION (connect workflow — structured, step-by-step)
 * ─────────────────────────────────────────────────────────────────────── */

export type VpsVerifyState = "pending" | "running" | "passed" | "failed" | "skipped";

export interface VpsVerifyStep {
  id: string;
  label: string;
  state: VpsVerifyState;
  detail?: string;
}

export interface VpsConnectResult {
  ok: boolean;
  /** Populated on success. */
  connection?: VpsConnectionInfo;
  /** Every workflow step with its outcome — the UI renders these live. */
  steps: VpsVerifyStep[];
  /** Human-readable failure summary (actionable, no secrets). */
  error?: string;
  /** Machine-readable failure code (ssh_auth_rejected, host_mismatch,
   *  timeout, unsupported_os, missing_deps, resources, install_failed,
   *  health_failed, unreachable …). */
  errorCode?: string;
}

/* ────────────────────────────────────────────────────────────────────────
 * RUNNER JOBS (durable, replayable execution records)
 * ─────────────────────────────────────────────────────────────────────── */

export type VpsJobStatus =
  | "queued"
  | "starting"
  | "running"
  | "thinking"
  | "working"
  | "waiting_for_tool"
  | "recovering"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled";

export const VPS_JOB_TERMINAL: readonly VpsJobStatus[] = [
  "completed",
  "failed",
  "cancelled",
] as const;

export function isVpsJobTerminal(s: VpsJobStatus | string): boolean {
  return (VPS_JOB_TERMINAL as readonly string[]).includes(s);
}

/** One durable job record as the runner daemon serves it (no secrets). */
export interface VpsJobRecord {
  id: string;
  chatId: string;
  conversationId: string;
  status: VpsJobStatus;
  /** Human-readable current activity ("Running tool run_terminal"). */
  currentTask?: string;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number | null;
  workspaceDir: string;
  runnerAlive: boolean;
  rounds?: number;
  toolCount?: number;
  error?: string | null;
  /** Only on terminal fetches — the final assistant content. */
  result?: { content: string; usage?: Record<string, unknown> } | null;
}

/** The job creation payload (client → backend → runner). Mirrors the E2B
 *  DetachedRunConfig: the runner calls the user's AI provider directly,
 *  exactly like the sandbox runner does. */
export interface VpsJobConfig {
  jobId?: string;
  chatId: string;
  conversationId: string;
  prompt: string;
  systemPrompt: string;
  chatUrl: string;
  apiKey: string;
  model: string;
  fallbackModels?: string[];
  temperature?: number | null;
  maxRounds?: number;
  /** Seed conversation rows ({role, content}) — full multi-turn context. */
  history?: Array<{ role: string; content: string }>;
}

/* ────────────────────────────────────────────────────────────────────────
 * RUNNER EVENT STREAM (replay log — SAME vocabulary as the E2B lane)
 * ─────────────────────────────────────────────────────────────────────── */

/** One structured event from the runner's replay log (`events.jsonl`).
 *  Byte-compatible with SandboxStreamEvent so the frontend mapper
 *  (`sandboxEventFeeder`) is reused verbatim: `i` is the 1-based sequence
 *  number that doubles as the reconnect cursor (`?after=`). */
export interface RunnerStreamEvent {
  i: number;
  type: string;
  ts: number;
  data?: Record<string, unknown> | null;
}

/** Resource snapshot for the VPS management dashboard. */
export interface VpsResourceStats {
  cpuPercent: number;
  memTotalMb: number;
  memUsedMb: number;
  diskTotalGb: number;
  diskUsedGb: number;
  loadAvg1: number;
  cores: number;
  uptimeSeconds: number;
  sampleTs: number;
}

export interface VpsHealthReport {
  connection: VpsConnectionInfo;
  runner: {
    status: "connected" | "disconnected";
    version: string;
    uptimeSeconds: number;
    startedAt: number;
    supervised: boolean;
    jobs: { running: number; queued: number; completed: number; failed: number };
  };
  resources?: VpsResourceStats;
  jobs?: VpsJobRecord[];
}

export type VpsRunnerControlAction =
  | "restart"
  | "stop"
  | "start"
  | "verify"
  | "reconnect";

export const RUNNER_DAEMON_PORT_MIN = 41000;
export const RUNNER_DAEMON_PORT_MAX = 41999;

/** vps config blob persisted (vault-encrypted) client-side. */
export interface VpsStoredConfig extends VpsSshConfig {
  /** Pinned from the first successful connect (host identity). */
  hostFingerprint?: string;
  /** Last known connection info for instant UI paint. */
  info?: VpsConnectionInfo;
  savedAt?: number;
}
