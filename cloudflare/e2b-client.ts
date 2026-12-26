/**
 * E2B sandbox execution layer for the Onyx background Worker.
 *
 * Follow-up PRD (2026-12-24): the Cloudflare Worker is the background
 * ORCHESTRATION runtime only — AI provider calls, agent coordination, job
 * state, scheduling and continuation. All Linux execution — terminal
 * commands, filesystem operations, package installs, dev servers — happens
 * in E2B sandboxes, driven through this client with the E2B_API_KEY secret
 * injected at provisioning time.
 *
 * Lifecycle contract (PRD "Important E2B continuity"):
 *   · A job's sandbox id is persisted in every checkpoint; on continuation
 *     the consumer RECONNECTS to it (Sandbox.connect) instead of paying for
 *     a fresh sandbox.
 *   · E2B sandboxes expire; connect failures fall back to create + restore
 *     of the correct Hugging Face workspace snapshot (handled by the
 *     caller via the KV mirror).
 *   · The keepalive (sandbox.setTimeout) is refreshed on activity so an
 *     active long-running job never loses its sandbox mid-run.
 */
import { Sandbox } from "@e2b/code-interpreter";
import type { WorkerEnv } from "./types";

/** The sandbox workspace root — the E2B template's default cwd. All tool
 *  paths are relative to this root (same convention as the interactive
 *  foreground lane, so Hugging Face snapshots restore identically). */
export const WORKSPACE_ROOT = "/home/user";

/** Sandbox lifetime. Generous enough for a long background slice chain;
 *  extended on activity by the keepalive. E2B reaps expired sandboxes. */
export const SANDBOX_TIMEOUT_MS = 55 * 60_000;

/** Default budget for a single terminal command. */
export const COMMAND_TIMEOUT_MS = 120_000;

/** Sync/mirror caps — keep the KV mirror + HF snapshot bounded. */
export const MIRROR_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MIRROR_MAX_FILES = 1200;
export const MIRROR_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
export const READ_FILE_MAX_BYTES = 512 * 1024;

/** Directories never mirrored/persisted — rebuildable artifacts. */
const MIRROR_EXCLUDES = [
  "node_modules",
  ".git",
  ".next",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
  "dist",
  "build",
  ".npm",
  ".pnpm-store",
];

const EXCLUDE_ARGS = MIRROR_EXCLUDES.flatMap((d) => ["-not", "-path", `./${d}/*`]).join(" ");

export class E2BNotConfiguredError extends Error {
  constructor() {
    super(
      "No E2B API key is injected into the background Worker. Add your E2B API key in Settings → API Keys (E2B row), then re-provision the Cloudflare deployment so the key is passed to the Worker.",
    );
    this.name = "E2BNotConfiguredError";
  }
}

export class E2BSandboxExpiredError extends Error {
  constructor(sandboxId: string) {
    super(`E2B sandbox ${sandboxId} expired or became unavailable.`);
    this.name = "E2BSandboxExpiredError";
  }
}

export function resolveE2BApiKey(env: WorkerEnv, submissionKey?: string): string {
  // Worker secret first; the per-submission browser-vault key is the
  // fallback that keeps E2B execution alive when the secret is missing.
  const key = env.E2B_API_KEY?.trim() || submissionKey?.trim();
  if (!key) throw new E2BNotConfiguredError();
  return key;
}

export function e2bConfigured(env: WorkerEnv): boolean {
  return Boolean(env.E2B_API_KEY?.trim());
}

export function shQuote(s: string): string {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

export interface SandboxHandle {
  sandbox: Sandbox;
  sandboxId: string;
  /** true when an existing sandbox was reconnected (no new sandbox billed). */
  reused: boolean;
}

/** Try to reconnect to a prior sandbox; null when it expired/died. */
export async function connectExisting(
  env: WorkerEnv,
  sandboxId: string,
  submissionKey?: string,
): Promise<Sandbox | null> {
  const apiKey = resolveE2BApiKey(env, submissionKey);
  try {
    const sandbox = await Sandbox.connect(sandboxId, { apiKey });
    // Liveness probe — a connect that resolves to a dead sandbox must not
    // be trusted (E2B may return the client before the transport breaks).
    await Promise.race([
      sandbox.files.list(WORKSPACE_ROOT),
      new Promise((_, reject) => setTimeout(() => reject(new Error("probe timeout")), 15_000)),
    ]);
    return sandbox;
  } catch {
    return null;
  }
}

/** Create a fresh sandbox for a background job. */
export async function createSandbox(
  env: WorkerEnv,
  jobId: string,
  submissionKey?: string,
): Promise<Sandbox> {
  const apiKey = resolveE2BApiKey(env, submissionKey);
  const template = env.E2B_SANDBOX_TEMPLATE?.trim() || undefined;
  try {
    return await Sandbox.create({
      apiKey,
      ...(template ? { template } : {}),
      timeoutMs: SANDBOX_TIMEOUT_MS,
      metadata: { app: "onyx-agent-worker", jobId },
    });
  } catch (err) {
    throw new Error(
      `E2B sandbox creation failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * The continuity entry point. Reconnects to `priorSandboxId` while it is
 * alive (no unnecessary new sandbox — PRD), otherwise creates a fresh one
 * (the caller restores the HF workspace snapshot into it).
 */
export async function ensureSandbox(
  env: WorkerEnv,
  opts: { jobId: string; priorSandboxId?: string | null; submissionKey?: string },
): Promise<SandboxHandle> {
  if (opts.priorSandboxId) {
    const sandbox = await connectExisting(env, opts.priorSandboxId, opts.submissionKey);
    if (sandbox) {
      await touch(sandbox);
      return { sandbox, sandboxId: sandbox.sandboxId, reused: true };
    }
  }
  const sandbox = await createSandbox(env, opts.jobId, opts.submissionKey);
  return { sandbox, sandboxId: sandbox.sandboxId, reused: false };
}

/** Keepalive — extend the sandbox's timeout window. Never throws. */
export async function touch(sandbox: Sandbox): Promise<void> {
  try {
    await sandbox.setTimeout(SANDBOX_TIMEOUT_MS);
  } catch {
    // best-effort — the next successful operation refreshes again
  }
}

export interface E2BCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Run a terminal command in the sandbox (the PRD's E2B responsibility:
 *  terminal execution, package installs, dev servers, builds, tests). */
export async function runCommand(
  sandbox: Sandbox,
  opts: { command: string; cwd?: string; timeoutMs?: number; background?: boolean },
): Promise<E2BCommandResult> {
  const cwd = opts.cwd || WORKSPACE_ROOT;
  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? COMMAND_TIMEOUT_MS, 5_000), 15 * 60_000);
  await touch(sandbox);
  if (opts.background) {
    // Long-lived processes (dev servers, watchers): detach under nohup with
    // a stable log location the agent can tail later.
    const script = `nohup bash -c ${shQuote(opts.command)} >/tmp/onyx-bg.log 2>&1 & echo "Background process started — log: /tmp/onyx-bg.log"`;
    const res = await sandbox.commands.run(script, { cwd, timeoutMs: 20_000 });
    return { stdout: res.stdout ?? "", stderr: res.stderr ?? "", exitCode: res.exitCode ?? 0 };
  }
  const res = await sandbox.commands.run(opts.command, { cwd, timeoutMs });
  return { stdout: res.stdout ?? "", stderr: res.stderr ?? "", exitCode: res.exitCode ?? 0 };
}

/** Execute Python code by writing it to a file first (no quoting hazards). */
export async function runPython(
  sandbox: Sandbox,
  opts: { code: string; timeoutMs?: number },
): Promise<E2BCommandResult> {
  const path = `/tmp/onyx_run_${Date.now()}.py`;
  await sandbox.files.write(path, opts.code);
  return runCommand(sandbox, {
    command: `python3 ${shQuote(path)}`,
    timeoutMs: opts.timeoutMs,
  });
}

export async function readTextFile(
  sandbox: Sandbox,
  path: string,
): Promise<{ content: string; bytes: number } | null> {
  try {
    const bytes = await sandbox.files.read(absPath(path), { format: "bytes" });
    if (bytes.byteLength > READ_FILE_MAX_BYTES) {
      throw new Error(
        `File ${path} is ${bytes.byteLength} bytes — over the ${READ_FILE_MAX_BYTES}-byte read limit. Use run_terminal to inspect it in chunks.`,
      );
    }
    return { content: new TextDecoder().decode(bytes), bytes: bytes.byteLength };
  } catch (err) {
    if (err instanceof Error && err.message.includes("read limit")) throw err;
    return null;
  }
}

export async function writeTextFile(sandbox: Sandbox, path: string, content: string): Promise<void> {
  await sandbox.files.write(absPath(path), content);
}

export async function deleteFile(sandbox: Sandbox, path: string): Promise<void> {
  await sandbox.files.remove(absPath(path));
}

/** List workspace files (relative paths + sizes) via `find` — the index for
 *  the KV mirror sync. Excludes rebuildable artifact directories. */
export async function listWorkspaceFiles(
  sandbox: Sandbox,
): Promise<Array<{ path: string; size: number }>> {
  const cmd = `cd ${WORKSPACE_ROOT} && find . -type f ${EXCLUDE_ARGS} -printf '%s\\t%p\\n' | head -n 4000 | sort -k2`;
  const res = await runCommand(sandbox, { command: cmd, timeoutMs: 30_000 });
  const out: Array<{ path: string; size: number }> = [];
  for (const line of res.stdout.split("\n")) {
    const m = /^(\d+)\t(.+)$/.exec(line.trim());
    if (!m) continue;
    const rel = (m[2] ?? "").replace(/^\.\//, "");
    if (!rel) continue;
    out.push({ path: rel, size: Number(m[1]) || 0 });
  }
  return out;
}

export function absPath(rel: string): string {
  const clean = rel.replace(/^\/+/, "");
  return `${WORKSPACE_ROOT}/${clean}`;
}

export function relPath(abs: string): string {
  return abs.startsWith(`${WORKSPACE_ROOT}/`) ? abs.slice(WORKSPACE_ROOT.length + 1) : abs;
}
