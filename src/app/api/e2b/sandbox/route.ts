// ============================================================================
// Sandbox API — server-side E2B SDK wrapper.
//
// The E2B SDK (`e2b` / `@e2b/code-interpreter`) depends on `undici` which
// requires Node.js built-ins (`node:fs`, `node:http2`) that can't be bundled
// for the browser. So we run the SDK here on the server and expose a simple
// POST API that the client calls.
//
// Request body:
//   { apiKey, action, args, conversationId?, sandboxMode? }
//
// The client sends the decrypted E2B API key in the body; we use it to
// create/reuse a Sandbox instance and perform the requested action.
//
// Sandbox caching: we keep a module-level Map of Sandbox instances keyed by
// (apiKey, conversationId, mode) so repeated calls reuse the same sandbox
// (24h TTL). The 10-sandbox limit is enforced across all cached instances.
//
// DEAD-SANDBOX RECOVERY: when the SDK throws "Sandbox is probably not running
// anymore" (SandboxNotFoundError), we evict the dead cache entry and retry
// the action ONCE with a fresh Sandbox.create. This is critical because E2B
// sandboxes can die at any time (quota, pause, kill, network) and without
// recovery the user is stuck with a dead sandbox until the 24h TTL expires.
// ============================================================================

import { after, NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { Sandbox } from "@e2b/code-interpreter";
import { gateServerEnvKey } from "@/lib/server-key-gate";
import { checkRateLimit, clientIpFrom, tooManyRequests } from "@/lib/rate-limit";
// FULL Onyx.md (Onyx identity + compressed tool compendium + complete GenUI
// reference) bundled as a module so it ships with the serverless bundle —
// the system prompt tells the AI to read the "Generative UI (GenUI)"
// section from this file, so the sandbox MUST receive the full document,
// not a short stub.
import { ONYX_MD } from "@/lib/agent/onyx-md";
import {
  AGENT_MD_VERSION as SHARED_AGENT_MD_VERSION,
  ONYX_MD_STAMP_PATH as SHARED_ONYX_MD_STAMP_PATH,
} from "@/lib/agent/onyx-md";
import { advanceEventCursor } from "@/lib/agent/event-cursor";
import { MASTER_SKILLS, MASTER_SKILLS_VERSION } from "@/lib/agent/master-skills";
import { ensureMasterSkillsInBackground } from "@/lib/e2b/attach-master-skills";
import { warmYandexServerInBackground } from "@/lib/search/yandex-sandbox";
import {
  backupSandboxWorkspace,
  getBackupStatus,
  resolveConfiguredBackupAdapter,
  restoreSandboxWorkspace,
  sanitizeWorkspaceKey,
  scheduleSnapshotGcIfDue,
  type BackupTrigger,
} from "@/lib/e2b/workspace-backup";
import {
  ensureWorkspaceCheckpointLoop,
  finalWorkspaceCheckpoint,
  logCheckpointEvent,
  runWorkspaceCheckpoint,
  workspaceKeyFor,
} from "@/lib/e2b/workspace-checkpoint-scheduler";
import {
  bootstrapWorkspaceTemplate,
  listWorkspaceSnapshots,
  parseBackupCreds,
  runWithBackupCreds,
  setWipeGuardLogger,
  verifyHuggingFaceBackupAccess,
} from "@/lib/e2b/workspace-backup";
// HEADLESS SANDBOX AGENT ("close and resume"): the detached Python
// orchestration loop + its protocol file paths. See
// src/lib/e2b/headless-agent.ts for the full architecture notes.
import {
  HEADLESS_RUNNER_PY,
  HEADLESS_RUNNER_VERSION,
  RUNNER_PATH,
  AGENT_DIR,
  RUN_CONFIG_PATH,
  RUNNER_VERSION_PATH,
  CHAT_HISTORY_PATH,
  AGENT_STATUS_PATH,
  AGENT_EVENTS_PATH,
  BACKGROUND_LOG_PATH,
  SANDBOX_TODOS_PATH,
  RUNNER_PGREP_PATTERN,
  deployHeadlessRunner,
} from "@/lib/e2b/headless-agent";
// EXECUTION CONTROLLER (Task 41 — Unified Execution PRD): the unified
// lifecycle owner for background turns + scheduled occurrences. The durable
// state lives INSIDE the sandbox (per-exec dirs + the sched registry); this
// controller is the stateless server-side logic driving it.
import {
  SCHED_PGREP_PATTERN,
  execCreate,
  execGet,
  execEvents,
  execCancel,
  execOperations,
  execList,
  schedRegister,
  schedList,
  schedUpdate,
  schedPause,
  schedResume,
  schedDelete,
  schedRunNow,
  schedQueue,
  schedInbox,
  schedHistory,
  schedTaskChat,
  schedTick,
  EXEC_ROOT,
} from "@/lib/e2b/exec-controller";
import {
  globalExecCheckpointMirror,
  globalExecutionDiagnostics,
  recoverExecutionInE2B,
} from "@/lib/e2b/exec-recovery-manager";
// (The retired use_browser tool's driver/boot.sh deploy lived here — the
// browser now runs through the cloak-browser skill via run_python /
// run_terminal; only the detached-spawn launcher below remains, used by
// the headless-agent runner's background launch.)
import { buildDetachedSpawnCommand } from "@/lib/e2b/detached-spawn";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const DEFAULT_CWD = "/home/user";
const SANDBOX_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours — files persist for a full day
// PERSISTENT-AGENT TIMEOUT: 24h (E2B's documented max) so a detached
// headless-agent run keeps working long after the user closes the app. If
// the account's tier rejects the 24h window the create falls back to 1h
// (with onTimeout:"pause" + autoResume, even that never loses state — the
// sandbox freezes at the limit and the next connect resumes in place).
const SANDBOX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const SANDBOX_TIMEOUT_FALLBACK_MS = 60 * 60 * 1000;
// ROTATION: E2B sandboxes have a 24h hard TTL. We rotate at 23h to avoid
// hitting the limit (backup → kill → create → restore). The client-side
// `ensureFreshSandbox` in `src/lib/e2b/sandbox-rotation.ts` is the primary
// trigger; the server-side check in `getSandbox` is a safety net for when
// the client-side rotation didn't run (e.g., user closed the tab for >23h
// but the server instance is still alive with the cached entry).
const ROTATION_AGE_MS = 23 * 60 * 60 * 1000; // 23 hours
// SHARED SANDBOX ARCHITECTURE: ONE sandbox per API key — the E2B sandbox is
// the SINGLE source of truth for files (no OPFS mirror; the OnyxBase cloud
// workspace is the durable backup layer). When the sandbox quota is exceeded
// (e.g. "20/20"), we kill ALL sandboxes on the account, create ONE fresh
// sandbox, and the cloud auto-restore (src/lib/e2b/sandbox-rotation.ts)
// repopulates it from the last OnyxBase snapshot when configured.
//
// FILE-LOSS SAFETY (PRD §9–10): a sandbox is NEVER killed merely because it
// is absent from this instance's in-memory cache — on serverless the cache
// is EMPTY on every cold start, so "unknown to me" says nothing about
// whether a sandbox is abandoned. Only sandboxes that are BOTH unknown to
// the cache AND older than STALE_SANDBOX_KILL_AGE_MS (E2B's 24h hard TTL
// kills them within hours anyway) are reclaimed as stale; explicit kill
// paths are the user-initiated reset/kill actions and quota-error recovery.
//
// We keep MAX_SANDBOXES=3 in the local cache as headroom (the shared one
// + maybe a stale entry during dead-sandbox recovery). Cache-pressure
// eviction drops fresh entries WITHOUT killing them (the client reconnects
// by sandbox ID); stale ones (>20h) are killed to protect the quota.
const MAX_SANDBOXES = 3;

// ── E2B PERSISTENCY METADATA (docs.e2b.dev/sandbox/persistence) ─────────────
// Every Onyx sandbox is TAGGED at creation so it can be found again later
// via `Sandbox.list({ query: { metadata } })` — the documented way to reuse
// the SAME sandbox instance across conversation turns, sessions, and
// devices (when the browser lost its localStorage id). The sandbox itself
// persists through E2B's pause/resume: onTimeout:"pause" + autoResume
// freezes the FULL state (filesystem AND RAM — running processes, open
// connections) and the next Sandbox.connect resumes it in place.
const ONYX_APP_TAG = "onyx";
function onyxSandboxMetadata(
  mode: "shared" | "separate",
  conversationId: string | null,
): Record<string, string> {
  return {
    "onyx-app": ONYX_APP_TAG,
    "onyx-scope": mode,
    "onyx-conversation": mode === "separate" && conversationId ? conversationId : "",
  };
}

/** A sandbox this old is demonstrably stale — E2B's 24h hard TTL kills it
 *  within hours no matter what we do, so reclaiming it (quota protection)
 *  can no longer destroy a workspace that would otherwise have survived.
 *  Anything YOUNGER is never killed just for being unknown to this
 *  instance's cache (it may be a live workspace on a cold-started server). */
const STALE_SANDBOX_KILL_AGE_MS = 20 * 60 * 60 * 1000; // 20 hours

/**
 * Normalize a file path to an absolute path rooted at /home/user (the
 * code-interpreter template's default working directory). The client-side
 * `safePath` helper strips leading slashes, so we receive relative paths
 * like "bcrypt_auth.py" or "subdir/file.txt". The E2B SDK's `files.*`
 * methods require absolute paths, so we prepend /home/user here.
 *
 * Already-absolute paths (starting with /) are passed through unchanged.
 */
function normalizePath(p: string | undefined | null): string {
  if (!p || typeof p !== "string" || p.trim() === "") {
    return DEFAULT_CWD;
  }
  const trimmed = p.trim();
  if (trimmed.startsWith("/")) {
    return trimmed;
  }
  // Relative path — prepend the default working directory.
  return `${DEFAULT_CWD}/${trimmed}`;
}

/** E2B entry type helper — "dir" | "directory" | "FILE_TYPE_DIRECTORY". */
function isDirType(t: string | undefined): boolean {
  return t === "dir" || t === "directory" || t === "FILE_TYPE_DIRECTORY";
}

/** "/home/user/src/app.ts" → "src/app.ts" (workspace-relative path used by
 *  the OnyxBase cloud sync; anything outside /home/user is kept absolute). */
function relFromHome(p: string): string {
  if (p === "/home/user" || p === "/home/user/") return "";
  if (p.startsWith("/home/user/")) return p.slice("/home/user/".length);
  return p;
}

/**
 * DIRECTORIES NEVER HASH-WALKED in the sandbox (walk_files_hashed): the huge
 * regenerable trees the cloud-sync ignore rules exclude anyway (see
 * src/lib/onyxbase/ignore.ts — the client re-applies the exact rules; this
 * list only keeps the native `find` from grinding through node_modules).
 * Shell-safe names only (no spaces — they go straight into a find -name).
 */
const WALK_HASH_PRUNE_DIRS = [
  "node_modules", ".git", ".next", ".nuxt", ".output", ".svelte-kit",
  ".turbo", ".vercel", ".cache", ".parcel-cache", ".mypy_cache",
  ".pytest_cache", ".ruff_cache", "dist", "build", "out", "coverage",
  "tmp", "temp", ".tmp", "__pycache__", ".venv", "venv", "env", ".idea",
  ".gradle", "target", ".terraform",
] as const;

interface CacheEntry {
  sandbox: Sandbox;
  /** API key used to create this sandbox. Stored separately because the
   *  E2B Sandbox type doesn't expose apiKey publicly. */
  apiKey: string;
  createdAt: number;
  key: string;
  /** Set to true after a liveness check has confirmed the sandbox is alive.
   *  Prevents redundant pings on every call. Reset on cache lookup miss. */
  verifiedAliveAt?: number;
  /** Which Onyx.md version this sandbox received. Bump AGENT_MD_VERSION
   *  whenever Onyx.md meaningfully changes — cached/reconnected sandboxes
   *  then get the updated documentation on their next use. */
  agentMdVersion?: number;
  /** Which master skill library version this sandbox received (the zip
   *  attached at startup — see attach-master-skills.ts). Sandboxes adopted
   *  through reconnect paths are re-attached when this drifts. */
  masterSkillsVersion?: string;
}

/** Bump when Onyx.md (→ src/lib/agent/onyx-md.ts) changes meaningfully.
 *  Version 2 = the FULL GenUI reference (previously sandboxes received a
 *  short stub with NO GenUI docs at all — the root cause of malformed
 *  `<<<genui>>>` specs).
 *  Version 3 = rename agent.md → Onyx.md with the Onyx identity + the
 *  compressed 47-tool compendium; stale /home/user/agent.md is purged.
 *  Version 4 = cloud workspace persistence tools + policy (49 tools;
 *  since removed from the manual).
 *  Version 6 = workspace-sync tools + persistent-workspace policy removed
 *  from the manual (61 tools).
 *  Version 7 = MCP reality docs — manage_mcp scope clarified (remote
 *  HTTP/SSE only; sandbox-installed stdio servers need their CLI / an
 *  MCP client there) + digest trimmed back under the 8KB cap.
 *  Version 8 = Skills PRD — manage_skill catalog/browse_repository/
 *  install_from_repository actions, manage_mcp market action,
 *  analyze_workspace skill-repository index + metadata-first policy.
 *  Version 9 = MASTER SKILL LIBRARY — the skill-repository system is
 *  REPLACED by one master library zip attached to every sandbox at
 *  startup (extracted to /home/user/skills/ with MASTER-INDEX.md);
 *  manage_skill trimmed to list/read/create/edit/delete; the fixed
 *  read-Onyx.md-and-MASTER-INDEX rule added.
 *  Version 10 = SKILL DIRECTORY AS THE DEFAULT — manage_skill list shows
 *  the master library (/home/user/skills, 55) BY DEFAULT + new actions
 *  catalog / search_marketplace / install_from_marketplace (live SkillsMP
 *  directory, hundreds of skills); analyze_workspace skill_marketplace.
 *  Version 12 = use_browser tool REMOVED (Task 65): browser automation is now
 *  the cloak-browser SKILL in the master library, run through run_python/run_terminal
 *  (self-healing recipes + the optional Pro key via Settings → API Keys); master library
 *  grew to 56 skills (cloak-browser added). */
/** Where a sandbox records the Onyx.md version it carries (same stamping
 *  pattern as the master-skills version). Cold-start reconnects read this
 *  ~40-byte file instead of blindly rewriting the 44KB Onyx.md on every
 *  serverless instance cold start — that write (plus the agent.md remove)
 *  was paid on EVERY basic command (`ls -la`, `cat …`) whenever the request
 *  landed on a fresh Vercel instance, adding seconds of latency each time.
 *  The constant lives in onyx-md.ts — the Cloudflare Worker's background
 *  sandbox bootstrap stamps the SAME marker (one source of truth). */
const AGENT_MD_VERSION = SHARED_AGENT_MD_VERSION;
const ONYX_MD_STAMP_PATH = SHARED_ONYX_MD_STAMP_PATH;

/** Refresh Onyx.md ONLY when the sandbox's stamp is missing or outdated.
 *  Returns true when the document is current (either it already was, or the
 *  refresh succeeded). Cheap steady-state: one tiny file read. */
async function ensureOnyxMdCurrent(sandbox: Sandbox): Promise<boolean> {
  // BOUNDED stamp read (the "1-3 minute simple tools" fix): an unbounded
  // files.read against a still-resuming sandbox hung for the SDK's whole
  // retry window. On timeout treat the stamp as unknown — the 44 KB rewrite
  // below is cheap enough to be idempotent.
  try {
    const stamped = await Promise.race([
      sandbox.files.read(ONYX_MD_STAMP_PATH, { format: "text" }).catch(() => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000)),
    ]);
    if (stamped !== null && stamped.trim() === String(AGENT_MD_VERSION)) return true;
  } catch {
    // No stamp yet (pre-stamping sandbox or fresh state) — fall through and
    // (re)write the document + stamp. This is the one-time cost path.
  }
  try {
    await sandbox.files.write("/home/user/Onyx.md", ONYX_MD);
    await sandbox.files.write(ONYX_MD_STAMP_PATH, String(AGENT_MD_VERSION));
    try {
      await sandbox.files.remove("/home/user/agent.md");
    } catch {
      // legacy agent.md already gone
    }
    return true;
  } catch {
    return false; // best-effort — the next adoption retries
  }
}

const sharedCache = new Map<string, CacheEntry>();
const separateCache = new Map<string, CacheEntry>();

function cacheKey(
  apiKey: string,
  conversationId: string | null,
  mode: "shared" | "separate",
): string {
  return mode === "separate" && conversationId
    ? `${apiKey}:${conversationId}`
    : apiKey;
}

function getCache(mode: "shared" | "separate"): Map<string, CacheEntry> {
  return mode === "separate" ? separateCache : sharedCache;
}

/** Evict a cache entry by key + mode. Kills the sandbox best-effort. */
function evictCacheEntry(
  mode: "shared" | "separate",
  key: string,
): CacheEntry | null {
  const cache = getCache(mode);
  const entry = cache.get(key);
  if (!entry) return null;
  cache.delete(key);
  void entry.sandbox.kill().catch(() => {});
  return entry;
}

/** Drop cache entries pointing at a sandbox WITHOUT killing it — used by
 *  the `pause` action: the paused sandbox is PRESERVED (full state), we
 *  just release this instance's SDK handle (its websocket dies with the
 *  pause; the next use reconnects via Sandbox.connect which auto-resumes
 *  the sandbox in place). */
function dropCacheEntriesForSandbox(sandboxId: string): void {
  for (const [key, entry] of [...sharedCache]) {
    if (entry.sandbox.sandboxId === sandboxId) sharedCache.delete(key);
  }
  for (const [key, entry] of [...separateCache]) {
    if (entry.sandbox.sandboxId === sandboxId) separateCache.delete(key);
  }
}

/** Detect "sandbox is dead" errors from the E2B SDK. The SDK throws
 *  `SandboxNotFoundError` with message "Sandbox is probably not running
 *  anymore" when envd is unreachable.
 *
 *  Deliberately NARROW (2026-12-21 bug-hunt): the old regex also matched
 *  "not found" / "no such" from FILE-level errors — a read_file on a
 *  missing path made evictCacheEntry KILL a perfectly healthy sandbox
 *  (destroying every unsaved file in it) and mint a fresh one just to
 *  get "not found" again. Only E2B's own sandbox-state phrasing (always
 *  mentioning the sandbox) and connect-level failures may trigger the
 *  recovery path; a CommandExitError is extracted by commandExitInfo()
 *  BEFORE this runs, so command stderr can't false-positive either. */
function isDeadSandboxError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: unknown };
  if (
    typeof e.name === "string" &&
    /sandbox/i.test(e.name) &&
    /notfound|notrunning|terminated|unavailable|closed/i.test(e.name)
  ) {
    return true; // SDK error classes (SandboxNotFoundError, …)
  }
  const msg = err instanceof Error ? err.message : String(err);
  return (
    /sandbox[^\n]{0,60}(not running|probably not|not found|no longer|terminated|unavailable|does not exist|closed)/i.test(
      msg,
    ) ||
    /sandbox (was )?(paused|expired)/i.test(msg) ||
    /connect (ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ECONNRESET)/i.test(msg)
  );
}

/**
 * E2B SDK v2 throw-on-nonzero-exit recovery. `commands.run()` THROWS
 * `CommandExitError` when a command exits non-zero — a legitimate RESULT,
 * not a sandbox failure. Previously every failed command (a compile error,
 * `grep` with no match, an append to a directory) surfaced as
 * `{ exit_code: -1, stderr: "exit status 1" }` with the REAL stdout/stderr
 * DISCARDED — callers could never see WHY the command failed (user report:
 * "Append failed (exit -1): exit status 1" on every chunked writefile).
 *
 * The error carries the full result (envd's Go message + accumulated
 * stdout/stderr). This helper recognizes it and extracts the real values.
 */
function commandExitInfo(err: unknown): {
  exitCode: number;
  stdout: string;
  stderr: string;
} | null {
  if (!err || typeof err !== "object") return null;
  const e = err as {
    name?: unknown;
    exitCode?: unknown;
    stdout?: unknown;
    stderr?: unknown;
    error?: unknown;
    result?: {
      exitCode?: unknown;
      stdout?: unknown;
      stderr?: unknown;
      error?: unknown;
    };
  };
  if (e.name !== "CommandExitError") return null;
  const exitCode =
    typeof e.exitCode === "number"
      ? e.exitCode
      : typeof e.result?.exitCode === "number"
        ? e.result.exitCode
        : 1;
  const stdout =
    typeof e.stdout === "string"
      ? e.stdout
      : typeof e.result?.stdout === "string"
        ? e.result.stdout
        : "";
  const stderr =
    typeof e.stderr === "string"
      ? e.stderr
      : typeof e.result?.stderr === "string"
        ? e.result.stderr
        : "";
  const errStr =
    typeof e.error === "string"
      ? e.error
      : typeof e.result?.error === "string"
        ? e.result.error
        : "";
  // envd reports the Go exec message ("exit status 1") as `error`; the
  // command's own stderr (e.g. "bash: .: Is a directory") is in `stderr`.
  // Prefer the real stderr; fall back to the exec message only if empty.
  return { exitCode, stdout, stderr: stderr || errStr };
}

/**
 * Liveness check — pings the sandbox with a cheap filesystem operation to
 * verify envd is reachable. Returns true if alive, false if dead (in which
 * case the caller should evict the cache entry and create a new sandbox).
 *
 * Uses `sandbox.files.list("/home/user")` with a 3-second timeout. The
 * timeout is enforced via Promise.race because the SDK doesn't accept a
 * timeoutMs on files.list.
 */
async function isAlive(sandbox: Sandbox): Promise<boolean> {
  try {
    const ping = sandbox.files.list(DEFAULT_CWD);
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("ping timeout")), 8_000),
    );
    await Promise.race([ping, timeout]);
    return true;
  } catch {
    return false;
  }
}

function lookupCached(
  apiKey: string,
  conversationId: string | null,
  mode: "shared" | "separate",
): CacheEntry | null {
  const key = cacheKey(apiKey, conversationId, mode);
  const entry = getCache(mode).get(key);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > SANDBOX_TTL_MS) {
    evictCacheEntry(mode, key);
    return null;
  }
  return entry;
}

/**
 * Resolve a sandbox WITHOUT ever creating one — for read-only agent
 * flows (agent_status polls, agent_stop, agent_ensure). Creating here was
 * the "everything auto-cancels after refreshing" amplifier: a status poll
 * with an empty/stale client slot minted a VIRGIN sandbox whose missing
 * agent_status.json read as "the run failed", instantly settling a live
 * handoff run as failed. This resolver instead returns null (an honest
 * "nothing to talk to yet") so the caller can keep waiting — the pagehide
 * handoff beacon may still be deploying into the real sandbox.
 *
 * Never kills anything either: an unreachable cached sandbox might be
 * PAUSED (E2B timeout pause freezes envd) — connect auto-resumes it, kill
 * would destroy it.
 */
async function resolveExistingSandbox(
  apiKey: string,
  conversationId: string | null,
  mode: "shared" | "separate",
  clientSandboxId?: string | null,
): Promise<Sandbox | null> {
  const key = cacheKey(apiKey, conversationId, mode);
  const cached = lookupCached(apiKey, conversationId, mode);
  if (cached) {
    if (cached.verifiedAliveAt && Date.now() - cached.verifiedAliveAt < 120_000) {
      return cached.sandbox;
    }
    if (await isAlive(cached.sandbox)) {
      cached.verifiedAliveAt = Date.now();
      return cached.sandbox;
    }
    // Unreachable — DEAD or PAUSED. Reconnect by id (auto-resumes a paused
    // one); only a genuinely dead sandbox falls through (entry dropped
    // WITHOUT killing — the client's next creating call decides its fate).
    try {
      const resumed = await Sandbox.connect(cached.sandbox.sandboxId, { apiKey });
      const resumedEntry: CacheEntry = {
        ...cached,
        sandbox: resumed,
        verifiedAliveAt: Date.now(),
      };
      getCache(mode).set(key, resumedEntry);
      return resumed;
    } catch {
      getCache(mode).delete(key);
    }
  }
  if (clientSandboxId) {
    try {
      const sandbox = await Sandbox.connect(clientSandboxId, { apiKey });
      const entry: CacheEntry = {
        sandbox,
        apiKey,
        createdAt: Date.now(),
        key,
        verifiedAliveAt: Date.now(),
      };
      const mdCurrent = await ensureOnyxMdCurrent(sandbox);
      if (mdCurrent) entry.agentMdVersion = AGENT_MD_VERSION;
      getCache(mode).set(key, entry);
      return sandbox;
    } catch {
      return null; // dead or never existed — DO NOT create
    }
  }
  return null;
}

async function enforceLimit(): Promise<void> {
  const all = [
    ...sharedCache.entries(),
    ...separateCache.entries(),
  ];
  if (all.length < MAX_SANDBOXES) return;
  all.sort((a, b) => a[1].createdAt - b[1].createdAt);
  const [oldestKey, oldest] = all[0]!;
  if (sharedCache.has(oldestKey)) sharedCache.delete(oldestKey);
  else separateCache.delete(oldestKey);
  // Cache-pressure eviction KILLS the sandbox only when it is demonstrably
  // stale (>20h — E2B kills it within hours anyway). A fresh sandbox is
  // merely DROPPED from this instance's cache: it keeps running on E2B and
  // its owner's client reconnects to it by sandbox ID on the next request.
  // (The module cache is shared across ALL requests/users on this serverless
  // instance — killing here could destroy another user's live workspace.)
  if (Date.now() - oldest.createdAt > STALE_SANDBOX_KILL_AGE_MS) {
    void oldest.sandbox.kill().catch(() => {});
  }
  // Reclaim stale sandboxes unknown to this instance (previous sessions,
  // dead serverless instances) — never fresh ones (see
  // killOrphanedSandboxes). Best-effort — don't block on it.
  void killOrphanedSandboxes(oldest.apiKey).catch(() => {});
}

/** Age of a listed sandbox in ms. `SandboxInfo.startedAt` is a Date, but be
 *  defensive about SDK shape drift (string ISO timestamps). UNKNOWN age is
 *  reported as 0 — i.e. treated as brand new — so an unreadable start time
 *  can never make us kill a possibly-live sandbox. */
function sandboxAgeMs(s: { startedAt?: unknown }, now: number): number {
  const sa = s.startedAt;
  if (sa instanceof Date) {
    const t = sa.getTime();
    return Number.isFinite(t) ? now - t : 0;
  }
  if (typeof sa === "string") {
    const t = Date.parse(sa);
    return Number.isNaN(t) ? 0 : now - t;
  }
  if (sa && typeof (sa as { getTime?: unknown }).getTime === "function") {
    try {
      const t = (sa as Date).getTime();
      return Number.isFinite(t) ? now - t : 0;
    } catch {
      return 0;
    }
  }
  return 0;
}

/**
 * Reclaim STALE sandboxes on E2B for an API key: running sandboxes that are
 * (a) NOT in this instance's local cache and (b) OLDER than
 * STALE_SANDBOX_KILL_AGE_MS (20h — E2B's 24h hard TTL kills them within
 * hours anyway). This still protects the account
 * from the "20/20 sandbox limit reached" error caused by sandboxes leaking
 * from previous sessions / dead serverless instances.
 *
 * FILE-LOSS SAFETY (PRD §9–10): sandboxes younger than the stale age are
 * NEVER killed, no matter how "orphaned" they look. On serverless, this
 * module's cache is EMPTY on every cold start — the user's LIVE workspace
 * is exactly as "unknown" as a genuinely abandoned sandbox, and the old
 * kill-anything-unknown behavior destroyed live workspaces on page refresh,
 * chat navigation, and every sandbox re-create. Deletion must be explicit
 * (user reset) or forced (quota) — never inferred from an empty cache.
 *
 * Best-effort — never throws.
 *
 * The `knownApiKey` param is the API key of the sandbox that triggered this
 * call (we need it to list sandboxes — E2B's list endpoint requires a key).
 */
async function killOrphanedSandboxes(knownApiKey: string): Promise<void> {
  try {
    const paginator = Sandbox.list({ apiKey: knownApiKey, limit: 50 });
    const page = await paginator.nextItems();
    // Build a set of sandbox IDs we have in our local caches.
    const localIds = new Set<string>();
    for (const [, entry] of sharedCache) localIds.add(entry.sandbox.sandboxId);
    for (const [, entry] of separateCache) localIds.add(entry.sandbox.sandboxId);
    // STALE-ONLY KILL: local-cache absence alone is NOT evidence of
    // abandonment (serverless cold start = empty cache). Only age makes a
    // sandbox demonstrably idle-and-doomed.
    const now = Date.now();
    // PAUSED sandboxes are NEVER orphans (user report: "the sandbox is
    // still resetting" — pause-with-keepMemory is the WORKSPACE PERSISTENCE
    // mechanism; killing a >20h paused sandbox destroys the only preserved
    // copy of an agency-scale workspace). Only RUNNING unknown sandboxes
    // older than the stale threshold are reclaimable.
    const toKill = page.filter(
      (s) =>
        (s.state as string) !== "closed" &&
        (s.state as string) !== "paused" &&
        !localIds.has(s.sandboxId) &&
        sandboxAgeMs(s, now) > STALE_SANDBOX_KILL_AGE_MS,
    );
    await Promise.all(
      toKill.map((s) =>
        Sandbox.kill(s.sandboxId, { apiKey: knownApiKey }).catch(() => {}),
      ),
    );
    if (toKill.length > 0) {
      console.log(`[sandbox] reclaimed ${toKill.length} stale sandbox(es) (>20h, unknown to this instance)`);
    }
  } catch {
    // best-effort — don't fail the operation if listing/killing fails.
  }
}

/** Detect "sandbox quota reached" errors from the E2B SDK. The SDK throws
 *  when you try to create a sandbox but you've hit the plan's concurrent
 *  sandbox limit (e.g. "20/20" on the free plan). */
function isQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  // REGEX HARDENING (user report 2026-10-21): the old pattern also matched
  // ANY bare fraction (\d+/\d+) — a create error like "retry 1/5" was
  // misread as a quota failure and KILLED EVERY SANDBOX ON THE ACCOUNT.
  // Only explicit quota wording counts now.
  return /quota|limit reached|concurrent|too many|20\/20|sandbox limit|maximum number of sandboxes/i.test(msg);
}

/**
 * Kill ALL running sandboxes on the account (E2B's side). Used ONLY when we
 * hit the sandbox quota limit — the shared-sandbox architecture means we
 * only ever need ONE sandbox per API key, so when E2B refuses to create
 * another one we nuke everything and start fresh. This is the explicit,
 * forced kill path (PRD §9: deletion must be explicit or forced, never
 * inferred): the durable workspace lives in the OnyxBase cloud snapshot, so
 * the cloud auto-restore repopulates the fresh sandbox when configured.
 *
 * Best-effort — never throws. Returns the count of killed sandboxes.
 */
async function killAllSandboxesOnAccount(apiKey: string): Promise<number> {
  try {
    const paginator = Sandbox.list({ apiKey, limit: 50 });
    const page = await paginator.nextItems();
    const running = page.filter((s) => (s.state as string) !== "closed");
    await Promise.all(
      running.map((s) =>
        Sandbox.kill(s.sandboxId, { apiKey }).catch(() => {}),
      ),
    );
    if (running.length > 0) {
      console.log(`[sandbox] killed ${running.length} sandbox(es) on account to free quota`);
    }
    return running.length;
  } catch {
    return 0;
  }
}

/** A single file in a rotation backup: raw BYTES as base64. Backing up
 *  EVERY file as base64 (text included) is what makes rotation lossless —
 *  the old text-only backup silently dropped every binary file. */
interface BackupFile {
  path: string;
  base64: string;
}

/** Volatile shell state + template dotfiles. These are NEVER user workspace
 *  content: they are re-created by the sandbox template (a stale copy restored
 *  into a fresh sandbox would be wrong) or are throwaway shell history. Every
 *  OTHER file — binary included, dotfiles included — is backed up. */
const ROTATION_SKIP_FILES = new Set([
  ".bash_history",
  ".bash_logout",
  ".bashrc",
  ".profile",
  ".sudo_as_admin_successful",
  ".wget-hsts",
  ".viminfo",
  ".python_history",
  ".node_repl_history",
  ".lesshst",
]);

/**
 * Recursively walk /home/user in a sandbox and return ALL files (binary
 * included) as base64 { path, base64 } pairs. Used by the `rotate` and
 * `backup_all` actions to migrate files to a new sandbox.
 *
 * BINARY-SAFE (PRD §9–10 file-loss fix): every file is read as bytes and
 * base64-encoded — the previous implementation detected binary files by
 * null bytes in the first 1KB and SKIPPED them, so every rotation silently
 * lost all images, archives, databases, PDFs, etc. There is no size limit:
 * the backup stays in server memory for the duration of the rotation and
 * the response only carries counts, not contents.
 */
async function backupAllFilesFromSandbox(
  sandbox: Sandbox,
): Promise<BackupFile[]> {
  const files: BackupFile[] = [];

  /** Master-library paths that NEVER need a rotation backup: the library
   *  is static and re-attached (version-gated) to every new sandbox at
   *  startup — backing up ~700 files / 7MB per rotation would slow it for
   *  no benefit. USER skills under /home/user/skills/ are still backed up. */
  const MASTER_LIBRARY_PATHS: ReadonlySet<string> = new Set(
    MASTER_SKILLS.flatMap((s) => [
      `/home/user/skills/${s.name}`,
      `/home/user/skills/${s.name}/`,
      "/home/user/skills/MASTER-INDEX.md",
    ]),
  );

  function isMasterLibraryPath(p: string): boolean {
    if (MASTER_LIBRARY_PATHS.has(p)) return true;
    if (!p.startsWith("/home/user/skills/")) return false;
    const rest = p.slice("/home/user/skills/".length);
    const head = rest.split("/", 1)[0];
    return MASTER_SKILLS.some((s) => s.name === head);
  }

  async function walkDir(dirPath: string) {
    let entries;
    try {
      entries = await sandbox.files.list(dirPath);
    } catch {
      return; // can't list this dir — skip
    }
    for (const entry of entries) {
      const fname = entry.name ?? entry.path.split("/").pop() ?? "";
      if (ROTATION_SKIP_FILES.has(fname)) continue;
      if (isMasterLibraryPath(entry.path)) continue; // static — re-attached at startup
      if (isDirType(entry.type as string)) {
        await walkDir(entry.path);
      } else {
        try {
          // Read as raw bytes — preserves binary content exactly.
          const bytes = await sandbox.files.read(entry.path, { format: "bytes" });
          files.push({
            path: entry.path,
            base64: Buffer.from(bytes).toString("base64"),
          });
        } catch {
          // skip unreadable files (permissions, etc.)
        }
      }
    }
  }

  await walkDir(DEFAULT_CWD);
  return files;
}

/** Write a base64 backup entry to a sandbox as raw bytes (binary-safe;
 *  parent directories are created implicitly by the E2B write). */
async function restoreBackupFile(
  sandbox: Sandbox,
  file: BackupFile,
): Promise<boolean> {
  try {
    const bytes = Buffer.from(file.base64, "base64");
    await sandbox.files.write(file.path, new Blob([new Uint8Array(bytes)]));
    return true;
  } catch {
    return false;
  }
}

/** Where the rotation archive is staged inside the sandbox. */
const ROTATION_TAR_PATH = "/tmp/onyx-rotation-backup.tgz";

/** tar --exclude flags mirroring the per-file skip rules (volatile shell
 *  state + the static master skill library — the latter is re-attached
 *  version-gated to every fresh sandbox, so shipping ~700 files / 7MB per
 *  rotation is pure waste). */
function rotationTarExcludeArgs(): string[] {
  const args: string[] = [];
  for (const f of ROTATION_SKIP_FILES) args.push(`--exclude=./${f}`);
  args.push("--exclude=./skills/MASTER-INDEX.md");
  for (const s of MASTER_SKILLS) args.push(`--exclude=./skills/${s.name}`);
  return args;
}

/** FAST ROTATION BACKUP (the "rotation takes 2-5 minutes" fix): ONE tar
 *  command inside the old sandbox + ONE byte read, instead of a recursive
 *  per-directory `files.list` + per-file `files.read` walk (each an SDK
 *  round trip — hundreds of round trips ≈ minutes for a real workspace,
 *  and the rotation runs synchronously in front of a user-visible tool
 *  call). Binary-safe (raw tgz bytes), gz-compressed (smaller than the sum
 *  of files), same skip semantics as the per-file walk. Returns null when
 *  tar is unavailable or fails — the caller falls back to the per-file
 *  walk (identical semantics, just slower). */
async function backupSandboxViaTar(
  sandbox: Sandbox,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; files: number } | null> {
  try {
    const cmd = [
      "cd /home/user",
      `rm -f ${ROTATION_TAR_PATH}`,
      `tar -czf ${ROTATION_TAR_PATH} ${rotationTarExcludeArgs().join(" ")} .`,
      `tar -tzf ${ROTATION_TAR_PATH} | wc -l`,
    ].join(" && ");
    const res = await sandbox.commands.run(cmd, { timeoutMs: 180_000 });
    const files = Number(String(res.stdout ?? "").trim().split(/\s+/).pop() ?? "0");
    if (res.exitCode !== 0 || !Number.isFinite(files) || files <= 0) {
      console.warn(
        `[sandbox] rotation tar backup unavailable (exit ${res.exitCode}) — falling back to per-file backup: ${String(res.stderr ?? "").slice(0, 160)}`,
      );
      return null;
    }
    const bytes = await sandbox.files.read(ROTATION_TAR_PATH, { format: "bytes" });
    await sandbox.commands.run(`rm -f ${ROTATION_TAR_PATH}`).catch(() => {});
    // Standalone ArrayBuffer-backed view (BlobPart-safe — same pattern as
    // attach-master-skills' zipBytes).
    return { bytes: new Uint8Array(bytes), files };
  } catch (err) {
    console.warn(
      `[sandbox] rotation tar backup threw — falling back to per-file backup:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

/** Restore a tar backup: ONE byte write + ONE extract command (vs one
 *  `files.write` per file). Extracts with cwd=/home/user so the archived
 *  ./relative paths land exactly where the per-file restore put them. */
async function restoreSandboxViaTar(
  sandbox: Sandbox,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  try {
    await sandbox.files.write(ROTATION_TAR_PATH, new Blob([bytes]));
    const res = await sandbox.commands.run(
      `cd /home/user && tar -xzf ${ROTATION_TAR_PATH} && rm -f ${ROTATION_TAR_PATH}`,
      { timeoutMs: 180_000 },
    );
    if (res.exitCode !== 0) {
      console.warn(
        `[sandbox] rotation tar restore failed (exit ${res.exitCode}): ${String(res.stderr ?? "").slice(0, 160)}`,
      );
      return false;
    }
    return true;
  } catch (err) {
    console.warn(
      `[sandbox] rotation tar restore threw:`,
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}

/** Return type of performRotation — `skipped` explains a NO-OP rotation
 *  (the live sandbox was left untouched; the client re-stamps its rotation
 *  clock and retries after the blocking condition clears). */
interface RotationResult {
  sandbox: Sandbox;
  backedUp: number;
  restored: number;
  skipped?: "running-commands";
  /** Rotation ABORTED because the backup failed — the OLD sandbox keeps
   *  running untouched (never destroy a workspace we could not read). */
  aborted?: "backup-failed";
}

/** True when a running sandbox process must BLOCK a rotation (killing the
 *  sandbox would destroy it) — any in-flight SDK command (an exec from
 *  another tab/client racing this rotation).
 *  Template service processes (the code-interpreter start command —
 *  jupyter — run FOREVER) are ignored so they can never block rotation. */
function isBlockingProcess(c: { cmd?: string; args?: string[] }): boolean {
  const cmdline = `${c.cmd ?? ""} ${(c.args ?? []).join(" ")}`;
  if (/jupyter|start\.sh|envd/i.test(cmdline)) return false;
  return true; // in-flight execs, anything user-started
}

/**
 * Perform an atomic sandbox rotation: backup → kill old → create → restore.
 *
 * Used by:
 *   - The `rotate` action (called by the client-side `ensureFreshSandbox`
 *     rotation loop). The client passes its CURRENT sandbox ID so a
 *     serverless cold start (empty server-side cache) can still find, back
 *     up, and replace the old sandbox — previously a cold rotation created
 *     an empty sandbox and orphaned the old one with all its files.
 *   - The `getSandbox` safety-net check (when the server's cached entry is
 *     >23h old).
 *
 * FILE-LOSS SAFETY: rotation NEVER kills anything except the ONE sandbox it
 * is replacing, and only AFTER its files have been backed up. The old
 * "kill orphaned sandboxes first" step killed the live workspace before the
 * backup ran whenever this instance's cache was cold — catastrophic data
 * loss on every rotation. Stale-sandbox reclaiming stays in
 * createAndCacheSandbox (age-guarded, >20h only).
 *
 * LIVE-PROCESS GUARD: if the old sandbox has LIVE processes (an in-flight
 * exec from any tab/client), the rotation is
 * SKIPPED — killing the sandbox would kill the run mid-flight. Skipping is
 * SAFE: sandboxes are created with lifecycle onTimeout:"pause" +
 * autoResume, so even when the rotation window lapses the sandbox
 * auto-PAUSES (full RAM + filesystem preserved — E2B's documented
 * pause/resume persistence) and the next Sandbox.connect auto-resumes it,
 * continuing the run exactly where it froze.
 *
 * Returns the new sandbox + counts of files backed up and restored, or the
 * LIVE sandbox with skipped:"running-commands" when the guard tripped.
 */
async function performRotation(
  apiKey: string,
  conversationId: string | null,
  mode: "shared" | "separate",
  clientSandboxId?: string | null,
): Promise<RotationResult> {
  const key = cacheKey(apiKey, conversationId, mode);

  // 1. Resolve the OLD sandbox: local cache first (warm instance), then the
  //    client-provided sandbox ID (cold start — the client stores the
  //    current id at `e2b-sandbox-id:<apiKey>` and sends it on every
  //    request). Sandbox.connect also auto-resumes a paused sandbox.
  let oldSandbox: Sandbox | null = null;
  const cached = lookupCached(apiKey, conversationId, mode);
  if (cached) {
    oldSandbox = (await isAlive(cached.sandbox)) ? cached.sandbox : null;
  }
  if (!oldSandbox && clientSandboxId) {
    try {
      oldSandbox = await Sandbox.connect(clientSandboxId, { apiKey });
    } catch {
      // Dead or already gone — nothing to back up.
    }
  }

  // 1.5 LIVE-PROCESS GUARD — a live process on the old sandbox blocks the
  //     rotation (see docblock). Re/adopt the live sandbox and return it
  //     unchanged; the client re-stamps its rotation clock and retries
  //     after the process finishes.
  //
  //     DETACHED-RUNNER + CRON GUARD: commands.list() only sees E2B-tracked
  //     execs — a nohup'd headless runner (started via `commands.run('nohup
  //     … &')`, whose wrapper already exited) and the cron daemon are
  //     INVISIBLE to it. Probing both explicitly: rotation kills the
  //     sandbox, which would kill an active background run / every
  //     installed schedule.
  if (oldSandbox) {
    try {
      const bgProbe = await oldSandbox.commands.run(
        `pgrep -f "${RUNNER_PGREP_PATTERN}" >/dev/null 2>&1 && echo RUNNER; ` +
          `out=$(grep -lE '"state": *"(queued|initializing|starting|running|thinking|executing_tools|waiting_tool|waiting_for_tool|checkpointing|reconnecting|recovering|cancel_requested)"' /home/user/.onyx/exec/*/meta.json 2>/dev/null | head -1); [ -n "$out" ] && echo EXEC_LIVE; ` +
          `crontab -l 2>/dev/null | grep -q '/home/user' && echo CRON; true`,
        { timeoutMs: 10_000 },
      );
      const bgOut = bgProbe.stdout ?? "";
      if (bgOut.includes("RUNNER") || bgOut.includes("EXEC_LIVE") || bgOut.includes("CRON")) {
        console.log(
          `[sandbox] rotation SKIPPED — ${bgOut.includes("RUNNER") || bgOut.includes("EXEC_LIVE") ? "detached agent run" : "cron schedules"} active on ${oldSandbox.sandboxId}; the sandbox pauses at the E2B timeout instead and auto-resumes on next use`,
        );
        const liveBg = cached?.sandbox && oldSandbox === cached.sandbox ? cached.sandbox : oldSandbox;
        const bgEntry: CacheEntry = {
          sandbox: liveBg,
          apiKey,
          createdAt: Date.now(),
          key,
          verifiedAliveAt: Date.now(),
          ...(cached?.agentMdVersion ? { agentMdVersion: cached.agentMdVersion } : {}),
          ...(cached?.masterSkillsVersion ? { masterSkillsVersion: cached.masterSkillsVersion } : {}),
        };
        getCache(mode).set(key, bgEntry);
        return { sandbox: liveBg, backedUp: 0, restored: 0, skipped: "running-commands" };
      }
    } catch {
      // FAIL-SAFE: the background-work probe failed — we cannot prove the
      // sandbox is idle, and rotation destroys state. Skip (same contract
      // as the live-process guard below).
      console.warn(
        `[sandbox] rotation SKIPPED — background-work probe unavailable on ${oldSandbox.sandboxId}; the sandbox is left untouched`,
      );
      const liveProbeFail = cached?.sandbox && oldSandbox === cached.sandbox ? cached.sandbox : oldSandbox;
      const probeFailEntry: CacheEntry = {
        sandbox: liveProbeFail,
        apiKey,
        createdAt: Date.now(),
        key,
        verifiedAliveAt: Date.now(),
        ...(cached?.agentMdVersion ? { agentMdVersion: cached.agentMdVersion } : {}),
        ...(cached?.masterSkillsVersion ? { masterSkillsVersion: cached.masterSkillsVersion } : {}),
      };
      getCache(mode).set(key, probeFailEntry);
      return { sandbox: liveProbeFail, backedUp: 0, restored: 0, skipped: "running-commands" };
    }
    try {
      const running = await oldSandbox.commands.list();
      const blocking = running.filter((c) => isBlockingProcess(c));
      if (blocking.length > 0) {
        console.log(
          `[sandbox] rotation SKIPPED — ${blocking.length} live process(es) on ${oldSandbox.sandboxId} (in-flight exec); the sandbox keeps running until its timeout window`,
        );
        const live = cached?.sandbox && oldSandbox === cached.sandbox ? cached.sandbox : oldSandbox;
        // Adopt the connect()-resolved live sandbox into this instance's
        // cache so subsequent calls reuse it instead of cold-creating.
        const entry: CacheEntry = {
          sandbox: live,
          apiKey,
          createdAt: Date.now(),
          key,
          verifiedAliveAt: Date.now(),
          ...(cached?.agentMdVersion ? { agentMdVersion: cached.agentMdVersion } : {}),
          ...(cached?.masterSkillsVersion ? { masterSkillsVersion: cached.masterSkillsVersion } : {}),
        };
        getCache(mode).set(key, entry);
        return { sandbox: live, backedUp: 0, restored: 0, skipped: "running-commands" };
      }
    } catch {
      // FAIL-SAFE GUARD: commands.list() failed (envd blip / connect
      // flakiness) — the old code PROCEEDED with the rotation in that case,
      // killing sandboxes that could not be inspected. Rotation is an
      // OPTIMIZATION (the E2B 24h TTL is the only hard deadline); skipping
      // when the liveness check is unavailable can never destroy work. The
      // client re-stamps its rotation clock and retries later.
      console.warn(
        `[sandbox] rotation SKIPPED — live-process guard unavailable (commands.list failed) on ${oldSandbox.sandboxId}; the sandbox is left untouched`,
      );
      const live = cached?.sandbox && oldSandbox === cached.sandbox ? cached.sandbox : oldSandbox;
      const guardEntry: CacheEntry = {
        sandbox: live,
        apiKey,
        createdAt: Date.now(),
        key,
        verifiedAliveAt: Date.now(),
        ...(cached?.agentMdVersion ? { agentMdVersion: cached.agentMdVersion } : {}),
        ...(cached?.masterSkillsVersion ? { masterSkillsVersion: cached.masterSkillsVersion } : {}),
      };
      getCache(mode).set(key, guardEntry);
      return { sandbox: live, backedUp: 0, restored: 0, skipped: "running-commands" };
    }
  }

  // 2. Back up ALL files (binary-safe) from the old sandbox before touching
  //    anything. TAR FAST PATH first (one command + one byte read); the
  //    per-file walk stays as the fallback for sandboxes without tar.
  //    Best-effort — a failed backup logs and continues with an empty one
  //    rather than killing a live workspace we couldn't read.
  let backupFiles: BackupFile[] = [];
  let backupTar: { bytes: Uint8Array<ArrayBuffer>; files: number } | null = null;
  let backupFailed = false;
  // HF-FIRST (AI Runner Stability PRD §2/§6): when durable storage is
  // configured, the VERIFIED pre_rotate HF snapshot committed below is the
  // ONLY transfer — the new sandbox restores the workspace from Hugging
  // Face inside createAndCacheSandbox (restore-on-create). The in-memory
  // E2B→E2B tar sync below is the LEGACY filesystem-transfer path, kept
  // ONLY as the fallback for deployments with no storage configured.
  const durableConfigured = Boolean(resolveConfiguredBackupAdapter());
  if (oldSandbox && !durableConfigured) {
    backupTar = await backupSandboxViaTar(oldSandbox);
    if (backupTar) {
      console.log(
        `[sandbox] rotation: tar-backed up ${backupTar.files} entries (${Math.round(backupTar.bytes.byteLength / 1024)}KB gz) from ${oldSandbox.sandboxId}`,
      );
    } else {
      try {
        backupFiles = await backupAllFilesFromSandbox(oldSandbox);
        console.log(`[sandbox] rotation: backed up ${backupFiles.length} files from ${oldSandbox.sandboxId}`);
      } catch (err) {
        backupFailed = true;
        console.warn(`[sandbox] rotation: backup failed:`, err instanceof Error ? err.message : String(err));
      }
    }
  }

  // NEVER KILL A WORKSPACE WE COULD NOT READ (user directive 2026-12-17:
  // the sandbox must never reset while work runs on it — and must never
  // lose files). The old code "continued with an empty backup", which
  // destroyed every file on rotation when the backup read failed. Abort
  // instead: the OLD sandbox stays alive and untouched, and the rotation
  // retries on a later call. An EMPTY backup (0 files, no error) is a
  // success and rotates normally.
  if (oldSandbox && !backupTar && backupFailed) {
    console.warn(
      `[sandbox] rotation ABORTED (backup failed) — old sandbox ${oldSandbox.sandboxId} keeps running; retrying on a later rotation`,
    );
    return { sandbox: oldSandbox, backedUp: 0, restored: 0, aborted: "backup-failed" };
  }

  // 2.5 DURABLE-FIRST ROTATION (PRD §3/§8): when server-side backup
  //     storage is configured, commit a VERIFIED pre_rotate snapshot to
  //     durable storage BEFORE killing the old sandbox. The in-memory tar
  //     above only helps if this very instance survives; the HF dataset
  //     snapshot survives anything. Failure → ABORT (the old sandbox keeps
  //     running; rotation retries later) — we never destroy a workspace
  //     we could not durably snapshot.
  const rotationAdapter = resolveConfiguredBackupAdapter();
  if (oldSandbox && rotationAdapter) {
    const rotationKey = workspaceKeyFor(mode, conversationId);
    const durable = await backupSandboxWorkspace(
      oldSandbox,
      rotationKey,
      "pre_rotate",
      rotationAdapter,
    );
    if (!durable.ok) {
      console.warn(
        `[sandbox] rotation ABORTED (durable pre_rotate snapshot failed) — old sandbox ${oldSandbox.sandboxId} keeps running; retrying on a later rotation: ${durable.error}`,
      );
      return {
        sandbox: oldSandbox,
        backedUp: 0,
        restored: 0,
        aborted: "backup-failed",
      };
    }
    console.log(
      `[sandbox] rotation: durable pre_rotate snapshot ${durable.snapshotId} committed (${durable.fileCount} files)`,
    );
  }

  // 3. Kill the OLD sandbox only (after the backup). Evicting the cache
  //    entry kills + removes it; a connect()-resolved sandbox is killed
  //    directly.
  if (cached) {
    evictCacheEntry(mode, key);
  } else if (oldSandbox) {
    void oldSandbox.kill().catch(() => {});
  }

  // 4. Create a new sandbox (createAndCacheSandbox handles quota recovery;
  //    its stale-reclaim is age-guarded and cannot touch live sandboxes).
  const sandbox = await createAndCacheSandbox(apiKey, conversationId, mode);

  // 5. Restore the backup (if any) to the new sandbox — tar fast path first,
  //    per-file fallback otherwise.
  let restored = 0;
  if (backupTar) {
    const ok = await restoreSandboxViaTar(sandbox, backupTar.bytes);
    restored = ok ? backupTar.files : 0;
    console.log(
      `[sandbox] rotation: ${ok ? "tar-restored" : "tar-restore FAILED"} ${restored} entries to ${sandbox.sandboxId}`,
    );
    if (!ok && backupFiles.length === 0) {
      // tar restore failed and there is no per-file fallback payload — try a
      // direct per-file restore of nothing is impossible; log honestly.
      console.warn(`[sandbox] rotation: no fallback payload available after tar-restore failure`);
    }
  }
  if (!backupTar && backupFiles.length > 0) {
    for (const f of backupFiles) {
      if (await restoreBackupFile(sandbox, f)) restored++;
    }
    console.log(`[sandbox] rotation: restored ${restored}/${backupFiles.length} files to ${sandbox.sandboxId}`);
  }

  return { sandbox, backedUp: backupTar ? backupTar.files : backupFiles.length, restored };
}

/** Create a fresh sandbox and cache it. Used by getSandbox() and the
 *  dead-sandbox recovery path. Creates predefined folders best-effort.
 *
 *  STALE-RECLAIM: `killOrphanedSandboxes(apiKey)` runs at the start of EVERY
 *  create, but is AGE-GUARDED — it only reclaims sandboxes from previous
 *  sessions / dead serverless instances that are ALSO older than 20h (E2B's
 *  24h TTL kills them within hours anyway). This still prevents the
 *  "20/20 sandbox limit reached" error from leaked sandboxes while never
 *  touching a live workspace that merely happens to be unknown to this
 *  instance's cold cache.
 *
 *  QUOTA RECOVERY: if `Sandbox.create` fails with a quota error (e.g.
 *  "20/20 sandbox limit reached"), we kill ALL sandboxes on the account
 *  (the forced path — see killAllSandboxesOnAccount), clear our local
 *  cache, and retry the create. The OnyxBase cloud auto-restore then
 *  repopulates the fresh sandbox when configured. */
/** Sanitize client-supplied env vars for sandbox injection (PRD §14):
 *  only string→string entries, sane size caps, no empty names. Values are
 *  NEVER logged. */
function sanitizeEnvs(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= 100) break;
    if (typeof k !== "string" || !k.trim() || k.length > 256) continue;
    const val = typeof v === "string" ? v : String(v ?? "");
    if (val.length > 32_768) continue;
    out[k] = val;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

/**
 * Read + JSON-parse a small protocol file (null when absent/invalid).
 * (deployHeadlessRunner moved to src/lib/e2b/headless-agent.ts in Task 41 —
 * the exec controller + sched daemon deploy the runner too.)
 */
async function readJsonFile(sandbox: Sandbox, path: string): Promise<unknown> {
  try {
    const text = await sandbox.files.read(path, { format: "text" });
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// ============================================================================
// (BROWSER RUNTIME PREPARE — retired with the use_browser tool, Task 65.
// The browser now runs through the cloak-browser skill: run_python /
// run_terminal in the sandbox + the self-healing recipes in
// /home/user/skills/cloak-browser/SKILL.md.)
// ============================================================================


async function createAndCacheSandbox(
  apiKey: string,
  conversationId: string | null,
  mode: "shared" | "separate",
  envs?: Record<string, string>,
): Promise<Sandbox> {
  // Reclaim STALE sandboxes (>20h, unknown to this instance — leaked from
  // previous sessions / dead serverless instances) before creating a new
  // one. Age-guarded inside killOrphanedSandboxes: a live workspace that is
  // merely unknown to this cold instance's cache is NEVER killed.
  await killOrphanedSandboxes(apiKey);

  await enforceLimit();

  // Create with the 24h persistent-agent window; fall back to 1h when the
  // account's tier rejects the larger window (the lifecycle pause/resume
  // still preserves everything either way).
  const createSandbox = async (timeoutMs: number): Promise<Sandbox> => {
    const templateId = process.env.E2B_TEMPLATE_ID?.trim() || undefined;
    if (templateId) {
      console.log(`[sandbox] using custom template: ${templateId}`);
    }
    //
    // LIFECYCLE (AI Runner Stability PRD §2/§4): NO E2B pause/autoResume.
    // Pausing preserved the FULL filesystem + RAM inside E2B — a second
    // durable filesystem next to Hugging Face, and the root cause of "old
    // crashed sandbox files" reappearing after a reset (any later connect
    // auto-resumed the frozen old sandbox). The sandbox now simply dies at
    // timeout; durable files live in Hugging Face (restore-on-create below)
    // and the AI runner resumes from its last committed checkpoint on a
    // replacement sandbox (exec_recover).
    return await Sandbox.create({
      apiKey,
      ...(templateId ? { template: templateId } : {}),
      timeoutMs,
      envs,
      metadata: onyxSandboxMetadata(mode, conversationId),
    });
  };

  let sandbox: Sandbox;
  try {
    // ENV INJECTION (PRD §14): sandbox-level env vars so interactive shells
    // see them too. Per-execution envs (commands.run / runCode opts) are the
    // always-fresh authoritative source — this create-time set is a
    // best-effort baseline for connected sandboxes.
    //
    // CUSTOM TEMPLATE (CloakBrowser): when E2B_TEMPLATE_ID is set
    // (the operator built e2b-template/Dockerfile — cloakbrowser + the
    // stealth Chromium binary baked in), sandboxes start from it and the
    // browser skill skips its runtime install. Unset → the default
    // code-interpreter template, and the cloak-browser skill self-installs
    // on first use. Never hardcode the name: a missing template on the E2B
    // account would break ALL sandbox creation.
    sandbox = await createSandbox(SANDBOX_TIMEOUT_MS);
  } catch (createErr) {
    // QUOTA RECOVERY: kill ALL sandboxes on the account and retry.
    // The shared-sandbox architecture means we only ever need ONE sandbox
    // per API key. When quota is exceeded, nuke everything and start fresh.
    if (isQuotaError(createErr)) {
      console.warn(`[sandbox] quota exceeded, killing ALL sandboxes on account and retrying...`);
      await killAllSandboxesOnAccount(apiKey);
      // Clear our local caches (the sandboxes we just killed are dead).
      sharedCache.clear();
      separateCache.clear();
      // Retry the create — should succeed now that the account has 0 sandboxes.
      sandbox = await createSandbox(SANDBOX_TIMEOUT_MS).catch(() =>
        createSandbox(SANDBOX_TIMEOUT_FALLBACK_MS),
      );
    } else {
      // Tier may cap the timeout window (e.g. 1h max continuous runtime) —
      // retry once with the fallback before surfacing the error.
      try {
        sandbox = await createSandbox(SANDBOX_TIMEOUT_FALLBACK_MS);
      } catch (fallbackErr) {
        if (isQuotaError(fallbackErr)) {
          await killAllSandboxesOnAccount(apiKey);
          sharedCache.clear();
          separateCache.clear();
          sandbox = await createSandbox(SANDBOX_TIMEOUT_FALLBACK_MS);
        } else {
          throw fallbackErr;
        }
      }
    }
  }

  // Create predefined folders so the workspace is organized from the start.
  // These folders are created best-effort — if they fail (e.g. sandbox doesn't
  // support makeDir), we continue anyway.
  const predefinedFolders = [
    "/home/user/uploads",    // User-uploaded files
    "/home/user/skills",     // Installed skills
    "/home/user/projects",   // AI-created project files
    "/home/user/output",     // Tool output / generated files
  ];
  for (const folder of predefinedFolders) {
    try {
      await sandbox.files.makeDir(folder);
    } catch {
      // best-effort — folder may already exist or makeDir may fail
    }
  }

  // Write Onyx.md to the sandbox — contains the Onyx identity + the
  // compressed tool compendium AND the full GenUI reference (all 33 node
  // types, custom_html/custom_card deep guide, the common-mistakes table,
  // worked examples). The system prompt promises this documentation — the
  // sandbox must actually receive it, or the model improvises GenUI specs
  // and produces broken markers/JS.
  try {
    await sandbox.files.write("/home/user/Onyx.md", ONYX_MD);
    // Version STAMP (the "every basic command is slow" fix): sandboxes
    // record which Onyx.md they carry so the cold-start reconnect path can
    // skip the 44KB rewrite with a ~40-byte read instead (it used to rewrite
    // the full document on EVERY serverless-cold-instance reconnect —
    // seconds of pure overhead per `ls -la`).
    await sandbox.files.write(ONYX_MD_STAMP_PATH, String(AGENT_MD_VERSION));
  } catch {
    // best-effort — file may already exist or write may fail
  }

  // VERIFIED WORKSPACE RESTORATION (PRD §§6-8): when a snapshot EXISTS for
  // this workspace, restore it BEFORE the sandbox is returned — the first
  // tool call must never see a half-restored or empty workspace. No
  // snapshot (fresh task) → template initialization only, marked once so
  // a later restore NEVER re-applies the template over existing work.
  const backupAdapter = resolveConfiguredBackupAdapter();
  let restoredFromSnapshot = false;
  if (backupAdapter) {
    const workspaceKey = workspaceKeyFor(mode, conversationId);
    try {
      const status = await getBackupStatus({ adapter: backupAdapter, workspaceKey });
      if (status.hasVerifiedBackup) {
        const restored = await restoreSandboxWorkspace(sandbox, workspaceKey, {
          adapter: backupAdapter,
          forceOverwrite: true,
        });
        if (restored.ok) {
          restoredFromSnapshot = true;
          logCheckpointEvent({
            event: "workspace_restoration_completed",
            workspace_key: workspaceKey,
            sandbox_id: sandbox.sandboxId,
            snapshot_id: restored.snapshotId,
          });
        } else {
          logCheckpointEvent({
            event: "workspace_restoration_failed",
            workspace_key: workspaceKey,
            sandbox_id: sandbox.sandboxId,
            error: restored.error,
          });
        }
      } else {
        // GENUINELY new workspace (no snapshot ever existed): bootstrap
        // ONYX.md + the knowledge/ skeleton (PRD §§2.1, 5). Restored
        // workspaces keep the ONYX.md version they saved.
        await bootstrapWorkspaceTemplate(sandbox);
        try {
          await sandbox.files.write("/home/user/.onyx/initialized", String(Date.now()));
        } catch {
          // best-effort marker
        }
      }
    } catch (restoreErr) {
      logCheckpointEvent({
        event: "workspace_restoration_failed",
        workspace_key: workspaceKey,
        sandbox_id: sandbox.sandboxId,
        error: restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
      });
    }
  }

  // CACHE IMMEDIATELY after Onyx.md — the heavy extras below must NEVER
  // sit between a tool call and its sandbox (the "simple tools take 2-3
  // minutes" fix, cold-start edition 2026-11-14): the 2 MB master-skills
  // write + extract (90 s ceiling) and the browser-runtime kick (~15 s)
  // now land in the BACKGROUND while the user chats. A first `ls` /
  // `verify_path` / `list_files` returns as soon as the sandbox exists
  // with its workspace folders + Onyx.md — seconds, not minutes.
  const key = cacheKey(apiKey, conversationId, mode);
  const entry: CacheEntry = {
    sandbox,
    apiKey,
    createdAt: Date.now(),
    key,
    verifiedAliveAt: Date.now(),
    agentMdVersion: AGENT_MD_VERSION,
    masterSkillsVersion: MASTER_SKILLS_VERSION,
  };
  getCache(mode).set(key, entry);

  // PERIODIC WORKSPACE CHECKPOINTS (PRD §4): every
  // ONYX_WORKSPACE_CHECKPOINT_INTERVAL_MS (default 5 min) while this
  // instance is warm. Restore-on-create already finished above, so the
  // first checkpoint sees the restored tree.
  if (backupAdapter) {
    ensureWorkspaceCheckpointLoop(sandbox, workspaceKeyFor(mode, conversationId), backupAdapter);
  }

  // MASTER SKILL LIBRARY — background attach (deduped + failure backoff
  // inside ensureMasterSkillsInBackground). Same semantics as the
  // reconnect paths: the library lands while the user chats, and the
  // skill tools retry on next use if they beat it.
  ensureMasterSkillsInBackground(sandbox);

  // YANDEX SEARCH SERVER (2026-12-22 PRD §3): every sandbox gets its own
  // self-hosted yandex-scraper instance on 127.0.0.1:8000 — fire-and-
  // forget warm-up, deduped + cooldown-guarded + crash-recoverable
  // inside ensureYandexServer. The sandbox returns to the caller
  // INSTANTLY; the warm promise is shared with the search route, so
  // first searches fall back to Miklium/DDG only when the bootstrap
  // genuinely cannot finish. One server per sandbox — never shared
  // across sandboxes, dies with this sandbox (no stale references).
  warmYandexServerInBackground(sandbox, `yandex|sdk|${cacheKey}`);

  return sandbox;
}

async function getSandbox(
  apiKey: string,
  conversationId: string | null,
  mode: "shared" | "separate",
  clientSandboxId?: string | null,
  /** The CLIENT's dead-sandbox retry (PRD §2): the browser already tried
   *  this (apiKey, conversation) with its stored id and got a dead-sandbox
   *  error — skip the in-memory cache AND the client id (both may hold the
   *  same dead handle) and resolve a fresh one via the metadata lookup /
   *  create. Only the recovery path ever sets this; ordinary calls keep
   *  the full resolution chain. */
  forceFresh = false,
): Promise<Sandbox> {
  const key = cacheKey(apiKey, conversationId, mode);

  if (forceFresh) {
    // A dead-sandbox retry — the cached + client handles are known-stale.
    // Jump straight to the metadata lookup (age-guarded; connect failures
    // return null) and then a fresh create.
    console.log("[sandbox] getSandbox: forceFresh (client dead-sandbox retry) — skipping cached handles");
    const byMetadata = await resolveSandboxByMetadata(apiKey, conversationId, mode);
    if (byMetadata) return byMetadata;
    return await createAndCacheSandbox(apiKey, conversationId, mode);
  }

  // 1. Check the in-memory cache first.
  const cached = lookupCached(apiKey, conversationId, mode);
  if (cached) {
    // PER-CHAT DIVERGENCE GUARD: every call for a per-chat ("separate"
    // mode) sandbox carries the CLIENT's sandboxId — the authoritative
    // per-chat slot (localStorage e2b-sandbox-id:<key>:<conversationId>)
    // that the per-chat tools resolve through. If this server's cache
    // entry for the same key holds a DIFFERENT live sandbox (a rotation
    // whose kill failed, a replaced entry from another flow), preferring
    // the cache would silently point the call at the WRONG (stale)
    // sandbox. For "separate" (per-chat) sandboxes the CLIENT's id wins;
    // the cache is derived state. If the client's id can't be connected
    // (dead), the cached sandbox remains the fallback.
    if (
      clientSandboxId &&
      mode === "separate" &&
      conversationId &&
      cached.sandbox.sandboxId !== clientSandboxId
    ) {
      try {
        const clientSandbox = await Sandbox.connect(clientSandboxId, { apiKey });
        console.log(
          `[sandbox] divergence guard: cache had ${cached.sandbox.sandboxId} but the chat's client says ${clientSandboxId} — following the client (per-chat slot is authoritative)`,
        );
        const clientEntry: CacheEntry = {
          sandbox: clientSandbox,
          apiKey,
          createdAt: Date.now(),
          key,
          verifiedAliveAt: Date.now(),
        };
        getCache(mode).set(key, clientEntry);
        return clientSandbox;
      } catch {
        // The client's id is dead — keep the cached sandbox (it may be a
        // server-side rotation the client hasn't caught up with).
      }
    }
    // ONYX.MD REFRESH: cached sandboxes created before an Onyx.md update
    // still carry the old documentation. Re-write it (best-effort) when the
    // version differs so the AI always reads the current tool compendium +
    // GenUI reference — and purge the legacy agent.md so only one guide
    // exists in the workspace.
    if (cached.agentMdVersion !== AGENT_MD_VERSION) {
      try {
        await cached.sandbox.files.write("/home/user/Onyx.md", ONYX_MD);
        await cached.sandbox.files.remove("/home/user/agent.md");
        cached.agentMdVersion = AGENT_MD_VERSION;
      } catch {
        // best-effort — a dead sandbox falls through the liveness path
      }
    }
    // MASTER SKILL LIBRARY: re-attach when this cached sandbox predates
    // the current library version — IN THE BACKGROUND (the "simple tools
    // take 1-3 minutes" fix): the 2 MB write + 90 s-timeout extract must
    // never sit between a tool call and its sandbox. Stamp-checked inside
    // the sandbox (one tiny file read when already current).
    if (cached.masterSkillsVersion !== MASTER_SKILLS_VERSION) {
      ensureMasterSkillsInBackground(cached.sandbox);
      cached.masterSkillsVersion = MASTER_SKILLS_VERSION;
    }
    // ROTATION SAFETY NET: if the cached sandbox is >23h old, rotate it
    // (backup → kill → create → restore) before use. The client-side
    // `ensureFreshSandbox` is the primary trigger; this is a fallback for
    // when the client didn't rotate (e.g., user closed the tab for >23h
    // but the server instance is still alive with the cached entry).
    // Without this, the sandbox would be killed by E2B's 24h hard limit
    // and all files would be lost.
    if (Date.now() - cached.createdAt > ROTATION_AGE_MS) {
      console.log(`[sandbox] getSandbox: cached sandbox ${cached.sandbox.sandboxId} is >23h old, rotating...`);
      const { sandbox: rotated } = await performRotation(apiKey, conversationId, mode, clientSandboxId);
      return rotated;
    }
    // Liveness check — if the cached sandbox is dead, evict + fall through
    // to create a new one. Skip the ping if we verified alive in the last
    // 2 minutes (avoids redundant 3s pings on rapid back-to-back calls —
    // the ping was the #2 cause of slow tool execution after the OPFS
    // getFile() issue). If the sandbox dies between checks, the actual
    // operation will fail and the dead-sandbox recovery handles it.
    if (cached.verifiedAliveAt && Date.now() - cached.verifiedAliveAt < 120_000) {
      return cached.sandbox;
    }
    if (await isAlive(cached.sandbox)) {
      cached.verifiedAliveAt = Date.now();
      return cached.sandbox;
    }
    // NOT VERIFIABLY ALIVE — but "unreachable envd" cannot distinguish DEAD
    // from PAUSED (an E2B timeout-pause freezes envd; the SDK handle's
    // websocket dies with it). Killing here would DESTROY a paused sandbox
    // (with the user's whole workspace + any detached-agent state) instead
    // of auto-resuming it. So: reconnect by id FIRST — connect auto-resumes
    // a paused sandbox in place; only when connect also fails is the
    // sandbox truly dead (evict + fall through to create).
    try {
      const resumed = await Sandbox.connect(cached.sandbox.sandboxId, { apiKey });
      const resumedEntry: CacheEntry = {
        ...cached,
        sandbox: resumed,
        verifiedAliveAt: Date.now(),
      };
      getCache(mode).set(key, resumedEntry);
      return resumed;
    } catch {
      // Unreachable — drop from local cache WITHOUT calling kill() so a busy
      // sandbox experiencing a transient blip is never destroyed mid-execution.
      getCache(mode).delete(key);
    }
  }

  // 2. If the client provided a sandbox ID, try to reconnect to it.
  //    This is critical for Vercel serverless — the server-side cache is
  //    empty on each cold start, so without reconnecting, every request
  //    creates a new sandbox. We TRUST the client's sandboxId (skip the
  //    liveness check) to avoid the 3s ping delay — if the sandbox is dead,
  //    the actual operation will fail and the dead-sandbox recovery will
  //    handle it.
  if (clientSandboxId) {
    try {
      const sandbox = await Sandbox.connect(clientSandboxId, { apiKey });
      const entry: CacheEntry = {
        sandbox,
        apiKey,
        createdAt: Date.now(),
        key,
        verifiedAliveAt: Date.now(), // trust it's alive
      };
      // Reconnected sandboxes may predate the current Onyx.md — refresh it
      // ONLY when the sandbox's own version stamp says so (a ~40-byte read;
      // the old unconditional 44KB write + agent.md remove on every cold
      // reconnect added seconds to every basic command on a fresh serverless
      // instance). Same for the master skill library (stamp-checked — only
      // sandboxes that predate the current library version pay the write +
      // extract).
      const mdCurrent = await ensureOnyxMdCurrent(sandbox);
      if (mdCurrent) entry.agentMdVersion = AGENT_MD_VERSION;
      // BACKGROUND (the "1-3 minute simple tools" fix): this reconnect path
      // runs on EVERY serverless cold instance — the version-gated 2 MB
      // library attach must not block the tool call that triggered it.
      ensureMasterSkillsInBackground(sandbox);
      entry.masterSkillsVersion = MASTER_SKILLS_VERSION;
      getCache(mode).set(key, entry);
      return sandbox;
    } catch {
      // Sandbox is dead or doesn't exist — fall through to create a new one.
    }
  }

  // 2.5 METADATA LOOKUP (E2B persistency — reuse the same sandbox instance
  //     across conversation turns / sessions / devices): when the browser
  //     lost its localStorage id (fresh device, cleared storage, another
  //     browser), find this (apiKey, scope, conversation)'s PREVIOUS
  //     sandbox by its creation metadata and reconnect — instead of
  //     (extracted into resolveSandboxByMetadata so the forceFresh path
  //     shares the exact same resolution + guards below)
  //     cold-creating an empty workspace. Sandbox.connect auto-RESUMES a
  //     paused sandbox, so a workspace frozen by the E2B timeout pause
  //     picks right back up with its full filesystem + RAM state.
  //     Age-guarded (<20h): older ones are near the 24h hard TTL and are
  //     the stale-reclaim's territory.
  const byMetadata = await resolveSandboxByMetadata(apiKey, conversationId, mode);
  if (byMetadata) return byMetadata;

  // 3. Create a new sandbox.
  return await createAndCacheSandbox(apiKey, conversationId, mode);
}

/** METADATA LOOKUP (E2B persistency) — find this (apiKey, scope,
 *  conversation)'s PREVIOUS sandbox by its creation metadata and
 *  reconnect, instead of cold-creating an empty workspace. Shared by the
 *  ordinary resolution chain (step 2.5) and the forceFresh recovery path
 *  (both need the SAME state + age guards). Returns null when no
 *  candidate exists or the connect fails — the callers fall through to a
 *  fresh create. */
async function resolveSandboxByMetadata(
  apiKey: string,
  conversationId: string | null,
  mode: "shared" | "separate",
): Promise<Sandbox | null> {
  const key = cacheKey(apiKey, conversationId, mode);
  try {
    const paginator = Sandbox.list({
      apiKey,
      limit: 20,
      query: { metadata: onyxSandboxMetadata(mode, conversationId) },
    });
    const page = await paginator.nextItems();
    const now = Date.now();
    const candidates = page
      .filter((s) => (s.state as string) !== "closed" && sandboxAgeMs(s, now) < STALE_SANDBOX_KILL_AGE_MS)
      .sort((a, b) => sandboxAgeMs(b, now) - sandboxAgeMs(a, now)); // newest first
    // RUNNING only (AI Runner Stability PRD §2/§3.1): a paused sandbox is
    // a frozen E2B filesystem — an old crashed sandbox's files must NEVER
    // be silently resumed into a new execution. Paused sandboxes are
    // skipped and left to expire; the durable workspace comes from the
    // Hugging Face snapshot instead.
    const running = candidates.find((s) => s.state === "running");
    if (running) {
      const sandbox = await Sandbox.connect(running.sandboxId, { apiKey });
      console.log(`[sandbox] metadata lookup: reconnected to previous ${mode} sandbox ${running.sandboxId} (state=${running.state})`);
      const entry: CacheEntry = {
        sandbox,
        apiKey,
        createdAt: Date.now(),
        key,
        verifiedAliveAt: Date.now(),
      };
      const mdCurrent2 = await ensureOnyxMdCurrent(sandbox);
      if (mdCurrent2) entry.agentMdVersion = AGENT_MD_VERSION;
      ensureMasterSkillsInBackground(sandbox);
      entry.masterSkillsVersion = MASTER_SKILLS_VERSION;
      getCache(mode).set(key, entry);
      return sandbox;
    }
  } catch {
    // Metadata lookup failed (API blip / SDK list error) — fall through to
    // a fresh create; the previous sandbox is still findable next time.
  }
  return null;
}

interface RequestBody {
  apiKey: string;
  action: string;
  /** BYOK workspace-persistence credentials (Settings → API Keys →
   * Hugging Face) — ride along from the browser vault; the server prefers
   * them over WORKSPACE_BACKUP_HF_* env vars for every backup/restore op
   * in this request. Never logged. */
  hfToken?: string;
  hfRepo?: string;
  args?: Record<string, unknown>;
  conversationId?: string | null;
  sandboxMode?: "shared" | "separate";
  /** Dead-sandbox recovery (PRD §2): set by the CLIENT's one retry after a
   *  dead-sandbox error — the server then skips its cached/client handles
   *  (both may hold the same dead id) when resolving creating actions. */
  forceFreshSandbox?: boolean;
  /** Client-provided sandbox ID — if set, the server tries to reconnect
   *  to this sandbox instead of creating a new one. This is critical for
   *  Vercel serverless — each request may hit a different instance with
   *  an empty cache, so without this, every request creates a new sandbox. */
  sandboxId?: string | null;
}

/** Sentinel the client sends when the user has no key stored locally but
 *  the server reported E2B_API_KEY is set in the environment (see GET).
 *  The REAL key never leaves the server — the client only ever holds this
 *  placeholder. */
const ENV_KEY_SENTINEL = "USE_SERVER_ENV";

function resolveApiKey(clientKey: unknown, req?: Request): string {
  const k = typeof clientKey === "string" ? clientKey.trim() : "";
  // Real client-held key (vault/localStorage) wins.
  if (k && k !== ENV_KEY_SENTINEL) return k;
  // SERVER-KEY GATE (pre-launch audit 2.1 + 2026-12-21 hacker-audit): the
  // env key is the operator's credential — before ANY caller can spend it,
  // the request must prove it comes from THIS deployment. The shared
  // server-key-gate module accepts: a matching APP_ACCESS_TOKEN, a
  // same-origin browser Origin, or a no-Origin LOCAL (private/loopback)
  // connection (dev / self-hosted LAN). The old inline version handed the
  // key to ANY remote curl when APP_ACCESS_TOKEN was unset — that lane is
  // closed. Anonymous cross-site or remote non-browser use of the shared
  // key is refused.
  const envKey = process.env.E2B_API_KEY?.trim();
  if (envKey && req && gateServerEnvKey(req).allowed) return envKey;
  // No request to gate against (or the gate refused) — never spend the env
  // key blindly; the caller must BYOK.
  return k;
}

// GET — two roles:
//   1. Capability probe (default): does the server have E2B_API_KEY
//      configured? The client uses this to enable sandbox features (file
//      tools) without the key ever crossing the wire.
//   2. SSE AGENT-EVENT BRIDGE (?stream=1): the real-time sandbox → UI
//      transport (PRD "Real-Time Sandbox-to-UI Streaming"). The headless
//      runner appends structured events to /home/user/agent_events.jsonl;
//      this endpoint tails the file and forwards each new line as an SSE
//      `agent` event whose id is the event's `i` — so a reconnect (or a
//      page refresh) replays exactly the missing tail via Last-Event-ID.
//      While the stream is open it ALSO extends the sandbox timeout
//      periodically (the PRD-sanctioned mid-run keep-alive: the explicit
//      setTimeout pushes the pause deadline out — within E2B's 24h cap —
//      so an active run is never wiped mid-response).
export async function GET(req: NextRequest): Promise<Response> {
  const url = new URL(req.url);

  // ── EXTERNAL SCHEDULER HEARTBEAT (Task 41, PRD §5) ─────────────────────
  // GET /api/sandbox?tick=1 — the always-on heartbeat for scheduled tasks
  // while nobody has the app open: a Vercel/GitHub cron or any 1-minute
  // external pinger drives it. Scope (honest, by design):
  //   · It serves deployments with a SERVER E2B_API_KEY env var (the
  //     server key's own sandboxes — including every sandbox created with
  //     the USE_SERVER_ENV vault sentinel).
  //   · Vault-key users' sandboxes are driven by the app-open heartbeat +
  //     the daemon + cron watchdog inside the sandbox (the 24h window) —
  //     the server has no key to reach them, and it never pretends to.
  // The tick arms ONLY sandboxes that actually carry schedules (a registry
  // with tasks) — an idle sandbox is never kept alive by it.
  if (url.searchParams.get("tick") === "1") {
    // Anonymous-drive guard (2026-12-21 bug-hunt): each tick spends a
    // Sandbox.list + connect cycle on the operator's E2B quota — an
    // anonymous internet caller must not be able to fire it at will.
    //   · SCHED_TICK_SECRET set → it is REQUIRED (vercel.json cron carries
    //     it as ?secret=…);
    //   · unset → the lane is restricted to same-origin/local callers and
    //     rate-limited per IP (self-host schedulers hit it from the box).
    const tickIp = clientIpFrom(req);
    const tickLimit = checkRateLimit(`sched-tick:${tickIp}`, 6, 60_000);
    if (!tickLimit.ok) return tooManyRequests(tickLimit.retryAfterSec);
    const secret = process.env.SCHED_TICK_SECRET?.trim();
    if (secret) {
      const provided = url.searchParams.get("secret") ?? req.headers.get("x-tick-secret");
      if (provided !== secret) {
        return NextResponse.json({ ok: false, error: "invalid tick secret" }, { status: 401 });
      }
    } else if (!gateServerEnvKey(req).allowed) {
      return NextResponse.json(
        {
          ok: false,
          reason: "tick_secret_required",
          note: "Set SCHED_TICK_SECRET on the server (and pass ?secret=… from the cron) to drive scheduler ticks from outside; vault-key sandboxes tick on every app open.",
        },
        { status: 401 },
      );
    }
    const envKey = process.env.E2B_API_KEY?.trim();
    if (!envKey) {
      return NextResponse.json({
        ok: false,
        reason: "no_env_key",
        note: "Set E2B_API_KEY (and optionally SCHED_TICK_SECRET) on the server for external scheduler ticks; vault-key sandboxes tick on every app open.",
      });
    }
    try {
      const { schedTick, SCHED_REGISTRY_PATH } = await import("@/lib/e2b/exec-controller");
      const readReg = async (sandboxId: string) => {
        const sbx = await Sandbox.connect(sandboxId, { apiKey: envKey });
        try {
          const raw = await sbx.files.read(SCHED_REGISTRY_PATH, { format: "text" });
          const reg = JSON.parse(raw) as { tasks?: unknown[] };
          return Array.isArray(reg.tasks) ? (reg.tasks.length as number) : 0;
        } catch {
          return 0; // no registry (or unreadable) — nothing to schedule
        }
      };
      const paginator = Sandbox.list({ apiKey: envKey, limit: 50 });
      const page = await paginator.nextItems();
      let ticked = 0;
      let withSchedules = 0;
      for (const info of page) {
        const meta = (info as unknown as { metadata?: Record<string, string> }).metadata ?? {};
        if (meta["onyx-app"] !== "onyx") continue;
        const sandboxId = info.sandboxId;
        try {
          const taskCount = await readReg(sandboxId);
          if (taskCount <= 0) continue;
          withSchedules++;
          const sbx = await Sandbox.connect(sandboxId, { apiKey: envKey });
          const result = await schedTick(sbx, {});
          ticked += result.ok === true ? 1 : 0;
        } catch {
          // best-effort per sandbox — a paused/expired sandbox skips this tick
        }
      }
      return NextResponse.json({ ok: true, ticked, withSchedules, inspected: page.length });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return NextResponse.json({ ok: false, error: errMsg }, { status: 500 });
    }
  }

  // ── BINARY FILE / FOLDER DOWNLOAD (the broken-download fix, 2026-12-09) ──
  // GET /api/sandbox?download=1&path=<rel>&zip=1&key=…&conversationId=…&mode=…
  // The old client-side folder download walked the sandbox PER FILE (one
  // HTTP round-trip each, base64-in-JSON), zipped SYNCHRONOUSLY on the main
  // thread (multi-second freeze of every animation/modal/button) and
  // swallowed every per-file error into a "Folder is empty" toast. The zip
  // now builds INSIDE the sandbox (native zip, tar.gz fallback) and streams
  // back as ONE binary response — no waterfall, no base64, no zipSync, no
  // atob loops, and nested structure + special characters preserved by the
  // archiver itself.
  if (url.searchParams.get("download") === "1") {
    const apiKeyDl = resolveApiKey(
      req.headers.get("x-e2b-key") ?? url.searchParams.get("key"),
      req,
    );
    if (!apiKeyDl) {
      return NextResponse.json({ error: "Missing apiKey" }, { status: 401 });
    }
    const dlPathRaw = url.searchParams.get("path") ?? "";
    const dlZip = url.searchParams.get("zip") === "1";
    if (!dlPathRaw.trim()) {
      return NextResponse.json({ error: "Missing path" }, { status: 400 });
    }
    // RELATIVE paths only — normalizePath would accept "/etc/passwd".
    const dlPath = dlPathRaw.replace(/\.\./g, "").replace(/^\/+/, "").replace(/\/+/g, "/");
    const absPath = `/home/user/${dlPath}`;
    const sandboxDl = await resolveExistingSandbox(
      apiKeyDl,
      url.searchParams.get("conversationId") ?? null,
      url.searchParams.get("mode") === "separate" ? "separate" : "shared",
      url.searchParams.get("sandboxId"),
    );
    if (!sandboxDl) {
      return NextResponse.json({ error: "Sandbox not found" }, { status: 404 });
    }
    const DOWNLOAD_MAX_BYTES = 250 * 1024 * 1024; // hard ceiling — 413 above it
    const baseName = (dlPath.split("/").filter(Boolean).pop() ?? "download")
      .replace(/[^\w.\- ]+/g, "_")
      .slice(0, 80) || "download";
    try {
      let bytes: Uint8Array;
      let filename: string;
      let contentType: string;
      if (dlZip) {
        // Archive from INSIDE the folder (cwd = the folder) so the root is
        // the folder's CONTENTS — matching the old client walk's layout.
        // Hardened 2026-12-13 after "Folder download errored with exit
        // status 2" — the previous one-liner had two failure modes:
        //   1. An unreadable member (root-owned file from a sudo'd agent
        //      step, chmod 000) made zip fail AND tar abort with "Cannot
        //      open: Permission denied" → exit 2 → envd surfaces the raw Go
        //      message "exit status 2" in the download toast. tar now gets
        //      --ignore-failed-read (unreadable members are SKIPPED with a
        //      warning) and exit ≤ 1 is tolerated (GNU tar exits 1 for
        //      "file changed as we read it"); a non-empty archive is still
        //      required.
        //   2. A vanished folder (sandbox rotated between panel load and
        //      click) failed `cd`, fell through `||` into tar, and archived
        //      the WHOLE workspace (cwd) as the "folder". `cd … || exit 42`
        //      now guards it.
        // Marker protocol: stdout's last line is "zip" or "tar"; exit 42 =
        // folder gone; exit 43 = archive failed (real stderr in the 500).
        let archive: { stdout?: string };
        try {
          archive = await sandboxDl.commands.run(
            `cd ${JSON.stringify(absPath)} || exit 42; rm -rf /tmp/onyx_dl.zip /tmp/onyx_dl.tar.gz && ` +
              `(command -v zip >/dev/null 2>&1 && zip -r -q /tmp/onyx_dl.zip . && printf 'zip') || ` +
              `{ tar -czf /tmp/onyx_dl.tar.gz --ignore-failed-read .; rc=$?; ` +
              `if [ "$rc" -le 1 ] && [ -s /tmp/onyx_dl.tar.gz ]; then printf 'tar'; else exit 43; fi; }`,
            { cwd: DEFAULT_CWD, timeoutMs: 180_000 },
          );
        } catch (runErr) {
          const info = commandExitInfo(runErr);
          if (info?.exitCode === 42) {
            return NextResponse.json(
              {
                error: `Folder not found: "${dlPath}" — the sandbox may have been rotated. Refresh the Files panel and retry.`,
              },
              { status: 404 },
            );
          }
          // Real stderr (why zip/tar failed), not envd's "exit status 2".
          const detail = (info?.stderr ?? "").trim().split("\n").slice(-3).join(" | ");
          return NextResponse.json(
            {
              error: `Archiving "${dlPath}" failed${info ? ` (exit ${info.exitCode})` : ""}${
                detail ? `: ${detail}` : `: ${runErr instanceof Error ? runErr.message : String(runErr)}`
              }`,
            },
            { status: 500 },
          );
        }
        const which =
          (archive.stdout ?? "")
            .trim()
            .split("\n")
            .filter(Boolean)
            .pop() ?? "";
        if (which === "zip") {
          bytes = await sandboxDl.files.read("/tmp/onyx_dl.zip", { format: "bytes" });
          filename = `${baseName}.zip`;
          contentType = "application/zip";
        } else if (which === "tar") {
          bytes = await sandboxDl.files.read("/tmp/onyx_dl.tar.gz", { format: "bytes" });
          filename = `${baseName}.tar.gz`;
          contentType = "application/gzip";
        } else {
          return NextResponse.json(
            { error: `Could not archive "${dlPath}" (the folder may not exist).` },
            { status: 404 },
          );
        }
        // Best-effort cleanup of the temp archive (fire-and-forget).
        void sandboxDl.commands
          .run("rm -rf /tmp/onyx_dl.zip /tmp/onyx_dl.tar.gz", { cwd: DEFAULT_CWD, timeoutMs: 15_000 })
          .catch(() => undefined);
      } else {
        bytes = await sandboxDl.files.read(absPath, { format: "bytes" });
        filename = baseName;
        contentType = "application/octet-stream";
      }
      if (bytes.length > DOWNLOAD_MAX_BYTES) {
        return NextResponse.json(
          { error: `Too large to download (${(bytes.length / 1048576).toFixed(1)} MB — the limit is 250 MB).` },
          { status: 413 },
        );
      }
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: {
          "Content-Type": contentType,
          "Content-Length": String(bytes.length),
          "Content-Disposition": `attachment; filename="${filename.replace(/"/g, "")}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
          "Cache-Control": "no-store",
        },
      });
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Download failed" },
        { status: 500 },
      );
    }
  }

  if (url.searchParams.get("stream") !== "1") {
    return NextResponse.json({
      hasEnvKey: !!process.env.E2B_API_KEY?.trim(),
      // Workspace persistence: server-side env fallback is configured —
      // the UI hides the BYOK hint when the user already has coverage.
      hasEnvBackup: !!(
        process.env.WORKSPACE_BACKUP_HF_TOKEN?.trim() &&
        process.env.WORKSPACE_BACKUP_HF_REPO?.trim()
      ),
    });
  }

  // Key via header (the Task 41 fetch-based SSE reader) OR the legacy URL
  // param (old cached bundles). The header keeps the E2B key out of server
  // access logs entirely.
  const apiKey = resolveApiKey(
    req.headers.get("x-e2b-key") ?? url.searchParams.get("key"),
    req,
  );
  if (!apiKey) {
    return NextResponse.json({ error: "Missing apiKey" }, { status: 401 });
  }
  const conversationId = url.searchParams.get("conversationId");
  const mode = url.searchParams.get("mode") === "separate" ? "separate" : "shared";
  const clientSandboxId = url.searchParams.get("sandboxId");
  // EXEC-SCOPED STREAM (Task 41): ?stream=1&exec=<id> tails THAT execution's
  // own event log (per-execution isolation — concurrent executions never
  // interleave), with the same Last-Event-ID/?after= replay semantics.
  const execParam = url.searchParams.get("exec") ?? "";
  const execScoped = /^[A-Za-z0-9_-]{4,80}$/.test(execParam) ? execParam : "";
  const streamEventsPath = execScoped ? `${EXEC_ROOT}/${execScoped}/events.jsonl` : AGENT_EVENTS_PATH;
  const streamMetaPath = execScoped ? `${EXEC_ROOT}/${execScoped}/meta.json` : AGENT_STATUS_PATH;
  const afterRaw = Number(url.searchParams.get("after") ?? req.headers.get("last-event-id") ?? -1);
  let after = Number.isFinite(afterRaw) ? Math.trunc(afterRaw) : -1;
  if (after < -1) after = -1;

  const encoder = new TextEncoder();
  const sseHeaders: Record<string, string> = {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  };

  // NON-CREATING: the bridge must never mint a fresh sandbox. Nothing to
  // resolve → a `done` marker with noSandbox lets the client fall back to
  // its status-poll watchdog (which owns the vanished-sandbox grace).
  const sandbox = await resolveExistingSandbox(apiKey, conversationId, mode, clientSandboxId);
  if (!sandbox) {
    const canRecover = execScoped ? globalExecCheckpointMirror.hasRecoverableBundle(execScoped) : false;
    const body = `event: done\ndata: ${JSON.stringify({ noSandbox: true, canRecover })}\n\n`;
    return new Response(body, { status: 200, headers: sseHeaders });
  }

  const STREAM_POLL_OPENING_MS = 60; // first-token window: run-start latency matters most
  const STREAM_POLL_OPENING_FOR_MS = 4_000;
  const STREAM_POLL_ACTIVE_MS = 120;
  const STREAM_POLL_IDLE_MS = 220;
  const STREAM_HEARTBEAT_MS = 15_000;
  const STREAM_KEEPALIVE_MS = 4 * 60_000; // extend the sandbox timeout every 4 min
  const STREAM_MAX_LIFETIME_MS = 240_000; // hard cap — EventSource reconnects w/ Last-Event-ID
  const startedAt = Date.now();
  let lastBeatAt = 0;
  let lastKeepaliveAt = 0;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const send = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
        }
      };

      // BYTE-OFFSET TAIL (PRD §5/§7 — streaming latency): the bridge used to
      // re-read + re-parse the ENTIRE events.jsonl on every tick — the per-
      // poll cost grew with the run's whole history (a 30-min run paid a
      // full-file JSON.parse of thousands of lines every 120 ms — exactly
      // the "streaming feels delayed / progressively slower" profile).
      // Now each poll slices only the bytes appended since the last fully
      // consumed line; the cursor (`after`) stays the 1-based event id, so
      // reconnect replay semantics are unchanged.
      let byteOffset = 0;

      while (!closed && !req.signal.aborted && Date.now() - startedAt < STREAM_MAX_LIFETIME_MS) {
        let emittedThisTick = false;
        try {
          // Tail the event log + read status/meta in parallel to halve RTT.
          // Events read: gzip first (JSONL compresses ~10×, cutting the
          // per-poll transfer cost) with a plain-read fallback — an envd
          // that predates the gzip param must never look like "no events"
          // (that would silently stall the stream). An empty file reads ""
          // either way, so the fallback only ever fires on a real failure.
          const [text, metaOrStatus] = await Promise.all([
            (async (): Promise<string> => {
              try {
                const gz = await sandbox.files
                  .read(streamEventsPath, { format: "text", gzip: true } as never)
                  .catch(() => "");
                if (gz) return gz;
                return await sandbox.files
                  .read(streamEventsPath, { format: "text" })
                  .catch(() => "");
              } catch {
                return "";
              }
            })(),
            readJsonFile(sandbox, streamMetaPath).catch(() => null),
          ]);

          if (typeof text === "string" && text.length > 0) {
            // The file can only grow within one live run — if it SHRANK it
            // was reset (fresh exec log): restart from byte 0 and replay per
            // the client's `after` cursor, exactly like a first poll.
            if (text.length < byteOffset) {
              byteOffset = 0;
            }
            if (text.length > byteOffset) {
              const slice = text.slice(byteOffset);
              const lines = slice.split("\n");
              // A trailing element after split is only complete when the
              // slice ended on a newline; a torn (mid-append) tail line is
              // popped and re-read next tick.
              let tornTail = "";
              if (lines.length > 0 && lines[lines.length - 1] !== "") {
                tornTail = lines.pop() ?? "";
              } else {
                lines.pop(); // drop the empty trailing element
              }
              const complete = lines.filter((l) => l.trim());
              if (complete.length > 0) {
                const step = advanceEventCursor(complete, after);
                if (step.events.length > 0) {
                  emittedThisTick = true;
                  for (const ev of step.events) {
                    send(`id: ${ev.id}\nevent: agent\ndata: ${ev.line}\n\n`);
                    after = ev.id;
                  }
                }
                // Advance past ALL fully consumed complete lines — even
                // when nothing was forwarded (an up-to-date cursor must not
                // cause the whole file to be re-parsed on every poll).
                byteOffset += slice.length - tornTail.length;
              }
            }
          }

          let terminal = false;
          let terminalState: string | null = null;
          if (execScoped) {
            const meta = metaOrStatus as { state?: string } | null;
            terminalState = meta?.state ?? null;
            terminal =
              terminalState === "completed" ||
              terminalState === "failed" ||
              terminalState === "cancelled";
          } else {
            const status = metaOrStatus as { status?: string } | null;
            terminalState = status?.status ?? null;
            terminal =
              terminalState === "completed" ||
              terminalState === "failed" ||
              terminalState === "stopped";
          }
          if (execScoped && emittedThisTick) {
            // Keep external checkpoint mirror fresh while streaming (throttled
            // internally) so permanent sandbox loss preserves recent checkpoints.
            void globalExecCheckpointMirror.syncFromSandbox(sandbox, execScoped).catch(() => {});
          }
          if (terminal) {
            if (execScoped) {
              void globalExecCheckpointMirror.syncFromSandbox(sandbox, execScoped, { force: true }).catch(() => {});
            }
            send(`event: done\ndata: ${JSON.stringify({ status: terminalState })}\n\n`);
            break;
          }

          const now = Date.now();
          if (now - lastBeatAt >= STREAM_HEARTBEAT_MS) {
            lastBeatAt = now;
            send(`: heartbeat ${now}\n\n`);
          }
          if (now - lastKeepaliveAt >= STREAM_KEEPALIVE_MS) {
            lastKeepaliveAt = now;
            try {
              await sandbox.setTimeout(SANDBOX_TIMEOUT_MS);
            } catch {
              try {
                await sandbox.setTimeout(SANDBOX_TIMEOUT_FALLBACK_MS);
              } catch {
                // best-effort — the run survives a pause + auto-resume anyway
              }
            }
          }
        } catch {
          // A poll failed (sandbox pausing, network blip) — back off briefly
          // and retry; only the terminal/done or the cap closes the stream.
        }
        // OPENING BURST: the first seconds after connect cover run start →
        // first token — the latency the user actually feels. Poll fast while
        // the stream is young, then settle to the active/idle cadence.
        const opening = Date.now() - startedAt < STREAM_POLL_OPENING_FOR_MS;
        await new Promise((r) =>
          setTimeout(
            r,
            opening
              ? STREAM_POLL_OPENING_MS
              : emittedThisTick
                ? STREAM_POLL_ACTIVE_MS
                : STREAM_POLL_IDLE_MS,
          ),
        );
      }
      if (!closed) {
        try {
          controller.close();
        } catch {
          // already closed by cancel()
        }
      }
    },
  });

  return new Response(stream, { headers: sseHeaders });
}

// ─────────────────────────────────────────────────────────────────────────────
// POST-JOB AUTO-PERSISTENCE (PRD §7.1): every completed mutating AI job
// ends in a durable snapshot. Actions run on the serverless route, so the
// push happens in `after()` — after the response is flushed, the platform
// keeps the function alive for it (maxDuration 300). A 2s debounce
// coalesces bursts; the engine's byte-identical dedup makes unchanged
// jobs free; the wipe guard + self-heal below make a wiped sandbox
// restore its snapshot instead of overwriting it. Works identically for
// foreground tool calls, detached/background runs and jobs cut mid-work
// (whatever completed before the cut is what gets pushed).
// ─────────────────────────────────────────────────────────────────────────────
const POST_JOB_MUTATING_ACTIONS = new Set([
  "exec", "run_python", "run_python_stream", "exec_stream", "exec_create", "bg_exec",
  "write_file", "batch_write", "batch_write_bytes", "delete_file", "create_folder",
  "restore_files", "agent_start", "agent_stop", "agent_deploy",
  "sched_register", "sched_run_now", "sched_update", "sched_delete",
  "sched_pause", "sched_resume", "sched_tick",
]);
const POST_JOB_DEBOUNCE_MS = 2_000;
const postJobPending = new Map<string, Promise<void>>();

function schedulePostJobCheckpoint(opts: {
  action: string;
  creds: { hfToken?: string; hfRepo?: string };
  apiKey: string;
  conversationId: string | null;
  mode: "shared" | "separate";
  clientSandboxId?: string | null;
}): void {
  if (!POST_JOB_MUTATING_ACTIONS.has(opts.action)) return;
  const workspaceKey = workspaceKeyFor(opts.mode, opts.conversationId);
  if (postJobPending.has(workspaceKey)) return; // already scheduled — coalesce
  const run = (async () => {
    await new Promise((resolve) => setTimeout(resolve, POST_JOB_DEBOUNCE_MS));
    // Re-enter the request's BYOK scope so the checkpoint uses the same
    // credentials the job ran with (server env is the fallback).
    await runWithBackupCreds(opts.creds, async () => {
      try {
        const sandbox = await resolveExistingSandbox(
          opts.apiKey,
          opts.conversationId,
          opts.mode,
          opts.clientSandboxId ?? null,
        );
        if (!sandbox) return; // sandbox gone — nothing to checkpoint
        const result = await runWorkspaceCheckpoint(sandbox, workspaceKey, "post_job");
        // WIPE SELF-HEAL: the local workspace emptied out while a good
        // snapshot exists → restore it instead of pushing emptiness.
        if (result.wipedWorkspace) {
          await restoreSandboxWorkspace(sandbox, workspaceKey, { forceOverwrite: true });
        }
      } catch {
        // best-effort: the periodic loop + rotation/pause hooks still cover.
      } finally {
        postJobPending.delete(workspaceKey);
      }
    });
  })();
  postJobPending.set(workspaceKey, run);
  after(() => run);
}

// Wipe-guard trips land in the checkpoint event log (observability, PRD §16).
setWipeGuardLogger((workspaceKey, trigger, fileCount) => {
  logCheckpointEvent({
    event: "wipe_guard_refused_push",
    workspace_key: workspaceKey,
    trigger,
    error: `active snapshot holds ${fileCount} file(s); empty workspace push refused`,
  });
});

export async function POST(req: NextRequest) {
  let body: RequestBody;
  try {
    body = (await req.json()) as RequestBody;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const { action, args = {}, conversationId = null, sandboxMode = "shared", sandboxId: clientSandboxId } = body;

  // Resolve the E2B key: client-held key → server env fallback (gated by
  // the same-origin/app-token check inside resolveApiKey — audit 2.1).
  const apiKey = resolveApiKey(body.apiKey, req);

  if (!apiKey) {
    return NextResponse.json({ error: "Missing apiKey" }, { status: 401 });
  }
  if (!action) {
    return NextResponse.json({ error: "Missing action" }, { status: 400 });
  }

  // BYOK backup credentials: validated, then scoped to this whole request
  // (restore-on-create, rotation pre_rotate, pause pre_pause, manual
  // backup/restore + the checkpoint loop all resolve through the same
  // request-scoped adapter). AsyncLocalStorage keeps concurrent requests
  // on a warm instance from bleeding into each other.
  const backupCreds = parseBackupCreds({ hfToken: body.hfToken, hfRepo: body.hfRepo });

  try {
    const response = await runWithBackupCreds(backupCreds, async () => {
    switch (action) {
      case "list": {
        const paginator = Sandbox.list({ apiKey, limit: 20 });
        const page = await paginator.nextItems();
        return NextResponse.json({
          items: page.map((s) => ({
            sandboxID: s.sandboxId,
            startedAt: s.startedAt ?? new Date().toISOString(),
            status: s.state,
          })),
        });
      }

      case "create": {
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        return NextResponse.json({ sandboxId: sandbox.sandboxId });
      }

      case "exec": {
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        const command = args.command as string;
        const cwd = (args.cwd as string) ?? DEFAULT_CWD;
        // Coerce + clamp: a string "abc" would yield NaN seconds (SDK
        // behavior undefined) and an unbounded value lets one command
        // outlive the request window on self-host.
        const rawTimeout = Number(args.timeout);
        const timeout = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(rawTimeout, 600) : 120;
        // MANAGED BACKGROUND PROCESS (Yandex per-sandbox search server,
        // 2026-12-22): args.background:true starts an SDK-SUPERVISED
        // background command — it survives past this exec and dies with
        // the sandbox (a plain `nohup … &` inside a foreground exec gets
        // SIGTERM'd when the exec's process group is reaped — live-verified).
        if (args.background === true) {
          try {
            await sandbox.commands.run(command, {
              cwd,
              background: true,
              timeoutMs: timeout * 1000,
            });
            return NextResponse.json({
              sandboxId: sandbox.sandboxId,
              background: true,
              stdout: "",
              stderr: "",
              exit_code: null,
            });
          } catch (bgErr) {
            const errMsg = bgErr instanceof Error ? bgErr.message : String(bgErr);
            return NextResponse.json({
              sandboxId: sandbox.sandboxId,
              background: true,
              stdout: "",
              stderr: errMsg,
              exit_code: -1,
              error: errMsg,
            });
          }
        }
        try {
          const result = await sandbox.commands.run(command, {
            cwd,
            timeoutMs: timeout * 1000,
          });
          return NextResponse.json({
            sandboxId: sandbox.sandboxId,
            stdout: result.stdout ?? "",
            stderr: result.stderr ?? "",
            exit_code: result.exitCode ?? 0,
          });
        } catch (execErr) {
          // NON-ZERO EXIT (E2B SDK v2 throws CommandExitError): a
          // legitimate command result, NOT a sandbox failure. Return the
          // real exit code + stdout + stderr so callers see WHY the command
          // failed (previously masked as exit_code -1 / "exit status 1").
          const exitInfo = commandExitInfo(execErr);
          if (exitInfo) {
            return NextResponse.json({
              sandboxId: sandbox.sandboxId,
              stdout: exitInfo.stdout,
              stderr: exitInfo.stderr,
              exit_code: exitInfo.exitCode,
            });
          }
          // DEAD-SANDBOX RECOVERY: if the sandbox died mid-command, evict
          // it from the cache, create a fresh one, and retry the command
          // once. This prevents the user from being stuck with a dead
          // sandbox until the 24h TTL expires.
          if (isDeadSandboxError(execErr)) {
            const key = cacheKey(apiKey, conversationId, sandboxMode);
            evictCacheEntry(sandboxMode, key);
            console.warn(`[sandbox] exec: dead sandbox ${sandbox.sandboxId} evicted, retrying with fresh sandbox...`);
            try {
              const fresh = await createAndCacheSandbox(apiKey, conversationId, sandboxMode);
              const result = await fresh.commands.run(command, {
                cwd,
                timeoutMs: timeout * 1000,
              });
              return NextResponse.json({
                sandboxId: fresh.sandboxId,
                stdout: result.stdout ?? "",
                stderr: result.stderr ?? "",
                exit_code: result.exitCode ?? 0,
              });
            } catch (retryErr) {
              // The retried command itself may exit non-zero — same
              // CommandExitError recovery as above.
              const retryExit = commandExitInfo(retryErr);
              if (retryExit) {
                return NextResponse.json({
                  sandboxId: null,
                  stdout: retryExit.stdout,
                  stderr: retryExit.stderr,
                  exit_code: retryExit.exitCode,
                });
              }
              const errMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
              return NextResponse.json({
                sandboxId: null,
                stdout: "",
                stderr: errMsg,
                exit_code: -1,
                error: errMsg,
              });
            }
          }
          // Non-dead-sandbox error — return as-is for the client to handle.
          const errMsg = execErr instanceof Error ? execErr.message : String(execErr);
          return NextResponse.json({
            sandboxId: sandbox.sandboxId,
            stdout: "",
            stderr: errMsg,
            exit_code: -1,
            error: errMsg,
          });
        }
      }

      case "exec_stream": {
        // REAL STREAMING via Server-Sent Events (SSE). The E2B SDK supports
        // onStdout/onStderr callbacks that fire as output is produced — we
        // pipe each chunk to the client as an SSE `data:` line. This is what
        // makes `run_terminal` / `run_python` output appear LIVE instead of
        // all-at-once after the command finishes.
        //
        // SSE format:
        //   data: {"type":"stdout","data":"hello\n"}\n\n
        //   data: {"type":"stderr","data":"error!\n"}\n\n
        //   data: {"type":"result","exit_code":0}\n\n
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          async start(controller) {
            let sandbox: Sandbox;
            try {
              sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "error", error: errMsg })}\n\n`));
              controller.close();
              return;
            }
            const command = args.command as string;
            const cwd = (args.cwd as string) ?? DEFAULT_CWD;
            const rawTimeoutS = Number(args.timeout);
            const timeout = Number.isFinite(rawTimeoutS) && rawTimeoutS > 0 ? Math.min(rawTimeoutS, 600) : 120;
            // ENV INJECTION (PRD §14): pass the user's env-var VALUES so
            // `$VAR` references in shell commands resolve to real values
            // instead of the variable NAME being echoed.
            const envs = sanitizeEnvs(args.envs);
            let closed = false;
            const send = (obj: Record<string, unknown>) => {
              // Client-abort safe: enqueue() on a cancelled/closed
              // controller THROWS ("Controller is already closed") — without
              // the guard a Stop click would turn the SDK's onStdout
              // callback into an unhandled rejection and the PTY command
              // would keep running to its full timeout.
              if (closed) return;
              try {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
              } catch {
                closed = true;
              }
            };
            // UNIVERSAL STREAMING: Use `script` to create a PTY (pseudo-terminal)
            // wrapper. This forces ALL programs to think they're connected to a
            // terminal → line-buffering → live streaming for EVERY command.
            //
            // `script -qec 'COMMAND' /dev/null` creates a PTY for the ENTIRE
            // command string. All shell operators (|, &&, ;, >, 2>&1) work
            // because the command is passed to $SHELL -c.
            //
            // NOTE: `script` merges stdout+stderr into one PTY stream, so
            // onStderr never fires — all output comes through onStdout. This
            // is fine for display purposes (the live output box shows everything).
            //
            //   -q  = quiet (no start/end messages)
            //   -e  = return the exit code of the command
            //   -c  = run command (passed to $SHELL -c, so operators work)
            //   /dev/null = discard the typescript file
            const escapedCommand = command.replace(/'/g, "'\\''");
            const ptyCommand = `script -qec '${escapedCommand}' /dev/null`;

            // STATEFUL ANSI STRIPPER: Escape sequences can be split across
            // chunks (the PTY emits them in small pieces). A naive per-chunk
            // regex would leave fragments like "[1G" when ESC is in one chunk
            // and "[1G" is in the next. This stateful stripper buffers
            // incomplete escape sequences and emits ONLY THE NEW clean text.
            //
            // THE DUPLICATION BUG this rewrite fixes (live-incident
            // 2026-11-01, "use_browser runs forever"): the previous version
            // returned the ENTIRE accumulated buffer on every chunk, so the
            // client received the output duplicated once PER CHUNK
            // (empirically: `echo transport_ok` streamed "transport_ok"
            // twice). Every exact-match consumer broke — most fatally the
            // browser boot's probes (`test -f .ready && pgrep … && echo
            // READY` produced "READY\r\nREADY", which `=== "READY"` never
            // matched), so the boot poll never recognized a READY driver and
            // spun to its ceiling on every call: the multi-minute
            // "browser runtime didn't finish booting" hang.
            let ansiPending = "";
            const stripAnsiStream = (s: string): string => {
              ansiPending += s;
              // Remove complete ANSI escape sequences:
              // CSI: ESC [ ... letter (e.g. ESC[1G, ESC[0K, ESC[32m)
              // OSC: ESC ] ... BEL or ESC ] ... ESC \
              // Other: ESC =, ESC >, ESC M, etc.
              ansiPending = ansiPending
                .replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "")   // CSI
                .replace(/\x1b\][^\x07]*\x07/g, "")             // OSC (BEL-terminated)
                .replace(/\x1b\][^\x1b]*\x1b\\/g, "")           // OSC (ST-terminated)
                .replace(/\x1b[=>NMcD]/g, "")                   // Simple escapes
                .replace(/\x1b\([AB0]/g, "");                   // Charset designation
              // HOLD BACK a trailing INCOMPLETE escape sequence (lone ESC, or
              // ESC [ with a partial parameter run) so a sequence split across
              // chunks is never half-emitted as visible text — it completes
              // (and is stripped) when the rest arrives.
              const partial = /\x1b(?:\[[0-9;?]*[ -\/]*)?$/.exec(ansiPending);
              let emit = ansiPending;
              if (partial) {
                emit = ansiPending.slice(0, partial.index);
                ansiPending = ansiPending.slice(partial.index);
              } else {
                ansiPending = "";
              }
              // Bare ESC cleanup on the EMITTED part only (a lone ESC that
              // never completed its sequence — the held-back tail above is
              // preserved for the next chunk instead of being destroyed).
              return emit.replace(/\x1b/g, "");
            };
            /** Flush anything the stripper is still holding (call at stream
             *  end so a trailing incomplete escape never swallows text). */
            const flushAnsiStream = (): string => {
              const rest = ansiPending.replace(/\x1b/g, "");
              ansiPending = "";
              return rest;
            };

            let promptDetected = false;
            // Detect interactive prompts like "Ok to proceed? (y)",
            // "[Y/n]", "Enter password:", "Continue? (y/N)", etc.
            const PROMPT_RE = /\b(ok to proceed\?\s*\(.*?\)|\(y\/n\)|\(y\/N\)|\(Y\/n\)|\(Y\/N\)|\[y\/n\]|\[Y\/N\]|continue\?\s*\(.*?\)|are you sure\?\s*\(.*?\)|enter password:|username:|>\s*$|:\s*$)/i;

            try {
              await sandbox.commands.run(ptyCommand, {
                cwd,
                envs,
                timeoutMs: timeout * 1000,
                onStdout: (data: string) => {
                  // `script` merges stdout+stderr → all output comes here.
                  const clean = stripAnsiStream(data);
                  if (clean) {
                    send({ type: "stdout", data: clean });
                    if (PROMPT_RE.test(clean) && !promptDetected) {
                      promptDetected = true;
                      send({ type: "prompt", prompt: clean.trim() });
                    }
                  }
                },
                onStderr: (data: string) => {
                  // Rarely fires with `script` (merged into stdout), but
                  // handle it just in case.
                  const clean = stripAnsiStream(data);
                  if (clean) {
                    send({ type: "stderr", data: clean });
                    if (PROMPT_RE.test(clean) && !promptDetected) {
                      promptDetected = true;
                      send({ type: "prompt", prompt: clean.trim() });
                    }
                  }
                },
              });
              // Flush anything the ANSI stripper is still holding back
              // (a trailing incomplete escape sequence).
              const flushed = flushAnsiStream();
              if (flushed) {
                send({ type: "stdout", data: flushed });
              }
              send({ type: "result", exit_code: 0, sandboxId: sandbox.sandboxId });
            } catch (execErr) {
              // NON-ZERO EXIT (E2B SDK v2 throws CommandExitError): the
              // command RAN — its output already streamed. Send the REAL
              // exit code as a normal result frame instead of an opaque
              // error frame ("exit status 1") that loses the code.
              const exitInfo = commandExitInfo(execErr);
              if (exitInfo) {
                const flushed = flushAnsiStream();
                if (flushed) {
                  send({ type: "stdout", data: flushed });
                }
                if (exitInfo.stderr) send({ type: "stderr", data: exitInfo.stderr });
                send({ type: "result", exit_code: exitInfo.exitCode, sandboxId: sandbox.sandboxId });
              } else if (isDeadSandboxError(execErr)) {
                const key = cacheKey(apiKey, conversationId, sandboxMode);
                evictCacheEntry(sandboxMode, key);
                let freshSandboxId: string | undefined;
                try {
                  const fresh = await createAndCacheSandbox(apiKey, conversationId, sandboxMode, envs);
                  freshSandboxId = fresh.sandboxId;
                  await fresh.commands.run(ptyCommand, {
                    cwd,
                    envs,
                    timeoutMs: timeout * 1000,
                    onStdout: (data: string) => send({ type: "stdout", data }),
                    onStderr: (data: string) => send({ type: "stderr", data }),
                  });
                  send({ type: "result", exit_code: 0, sandboxId: fresh.sandboxId });
                } catch (retryErr) {
                  // The retried command may also exit non-zero — same
                  // CommandExitError recovery (real exit code, not an error).
                  const retryExit = commandExitInfo(retryErr);
                  if (retryExit) {
                    if (retryExit.stderr) send({ type: "stderr", data: retryExit.stderr });
                    send({ type: "result", exit_code: retryExit.exitCode, sandboxId: freshSandboxId });
                  } else {
                    const errMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
                    send({ type: "error", error: errMsg });
                  }
                }
              } else {
                const errMsg = execErr instanceof Error ? execErr.message : String(execErr);
                send({ type: "error", error: errMsg });
              }
            }
            controller.close();
          },
        });
        return new Response(stream, {
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            // CRITICAL for Vercel: without `x-vercel-no-buffering: 1`, Vercel's
            // serverless platform buffers the entire response and only flushes
            // when the function completes — defeating the point of SSE. This
            // header tells Vercel's proxy to stream chunks as they arrive.
            "x-vercel-no-buffering": "1",
            // Disable Next.js response buffering too.
            "x-accel-buffering": "no",
          },
        });
      }

      case "run_python_stream": {
        // REAL STREAMING for Python via SSE. Uses the code-interpreter's
        // runCode with onStdout/onStderr (if available) or falls back to
        // the shell `python3 -c` with streaming.
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          async start(controller) {
            let sandbox: Sandbox;
            try {
              sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "error", error: errMsg })}\n\n`));
              controller.close();
              return;
            }
            const code = args.code as string;
            const rawTimeoutPy = Number(args.timeout);
            const timeout = Number.isFinite(rawTimeoutPy) && rawTimeoutPy > 0 ? Math.min(rawTimeoutPy, 600) : 60;
            // ENV INJECTION (PRD §14) — same rationale as exec_stream.
            const envs = sanitizeEnvs(args.envs);
            let closed = false;
            const send = (obj: Record<string, unknown>) => {
              // Client-abort safe: enqueue() on a cancelled/closed
              // controller THROWS ("Controller is already closed") — without
              // the guard a Stop click would turn the SDK's onStdout
              // callback into an unhandled rejection and the PTY command
              // would keep running to its full timeout.
              if (closed) return;
              try {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
              } catch {
                closed = true;
              }
            };
            try {
              // Try the code-interpreter's runCode with streaming callbacks.
              //
              // CRITICAL: The E2B code-interpreter SDK's `runCode` method
              // invokes onStdout/onStderr with an `OutputMessage` OBJECT
              // ({ line: string, timestamp: string, error: boolean }), NOT
              // a plain string. Previously the callback was typed as
              // `(data: string) => void` which lied to TypeScript — at
              // runtime, `data` was the object, and `send({ type: "stdout",
              // data })` serialized it as `{"line":"...","timestamp":"..."}`.
              // The client then did `stdout += chunk.data` which concatenated
              // the object → became `"[object Object]"`. The actual Python
              // output only appeared at the very END via trailing logs
              // (exec.logs.stdout.join), so Python NEVER streamed live — it
              // all appeared at once at completion. This is the root cause
              // of "python 3 isn't getting [streaming]".
              //
              // FIX: Extract `.line` from the OutputMessage object before
              // sending it through the SSE stream.
              const exec = await (sandbox as unknown as {
                runCode: (
                  code: string,
                  opts?: {
                    timeoutMs?: number;
                    envs?: Record<string, string>;
                    onStdout?: (msg: { line: string; timestamp?: string; error?: boolean }) => void;
                    onStderr?: (msg: { line: string; timestamp?: string; error?: boolean }) => void;
                  },
                ) => Promise<{
                  logs: { stdout?: string[]; stderr?: string[] };
                  error?: { value?: string };
                }>;
              }).runCode(code, {
                timeoutMs: timeout * 1000,
                envs,
                onStdout: (msg) => {
                  // Extract the actual output line from the OutputMessage
                  // object. The SDK passes { line, timestamp, error }.
                  // Handle both object and string (for robustness).
                  const line = typeof msg === "string" ? msg : (msg?.line ?? "");
                  if (line) send({ type: "stdout", data: line });
                },
                onStderr: (msg) => {
                  const line = typeof msg === "string" ? msg : (msg?.line ?? "");
                  if (line) send({ type: "stderr", data: line });
                },
              });
              // Send any remaining buffered logs (some templates only emit
              // logs at the end, not via callbacks).
              const trailingStdout = (exec.logs.stdout ?? []).join("\n");
              const trailingStderr = exec.error?.value ?? (exec.logs.stderr ?? []).join("\n");
              if (trailingStdout) send({ type: "stdout", data: trailingStdout });
              if (trailingStderr) send({ type: "stderr", data: trailingStderr });
              send({ type: "result", exit_code: exec.error ? 1 : 0, sandboxId: sandbox.sandboxId });
            } catch (_pyErr) {
              // Fallback: python3 -c with PTY streaming via `script` so
              // print() output flushes immediately (line-buffering).
              try {
                const escaped = code.replace(/'/g, "'\\''");
                await sandbox.commands.run(`script -qec 'python3 -c '\''${escaped}'\''' /dev/null`, {
                  cwd: DEFAULT_CWD,
                  timeoutMs: timeout * 1000,
                  onStdout: (data: string) => send({ type: "stdout", data }),
                  onStderr: (data: string) => send({ type: "stderr", data }),
                });
                send({ type: "result", exit_code: 0, sandboxId: sandbox.sandboxId });
              } catch (fallbackErr) {
                // Python exited non-zero (uncaught exception — the traceback
                // already streamed via the PTY). Recover the REAL exit code
                // from the SDK's CommandExitError instead of masking it as
                // an opaque "exit status 1" error frame.
                const exitInfo = commandExitInfo(fallbackErr);
                if (exitInfo) {
                  if (exitInfo.stderr) send({ type: "stderr", data: exitInfo.stderr });
                  send({ type: "result", exit_code: exitInfo.exitCode, sandboxId: sandbox.sandboxId });
                } else if (isDeadSandboxError(fallbackErr)) {
                  const key = cacheKey(apiKey, conversationId, sandboxMode);
                  evictCacheEntry(sandboxMode, key);
                  let freshSandboxId: string | undefined;
                  try {
                    const fresh = await createAndCacheSandbox(apiKey, conversationId, sandboxMode);
                    freshSandboxId = fresh.sandboxId;
                    const escaped = code.replace(/'/g, "'\\''");
                    await fresh.commands.run(`script -qec 'python3 -c '\''${escaped}'\''' /dev/null`, {
                      cwd: DEFAULT_CWD,
                      timeoutMs: timeout * 1000,
                      onStdout: (data: string) => send({ type: "stdout", data }),
                      onStderr: (data: string) => send({ type: "stderr", data }),
                    });
                    send({ type: "result", exit_code: 0, sandboxId: fresh.sandboxId });
                  } catch (retryErr) {
                    const retryExit = commandExitInfo(retryErr);
                    if (retryExit) {
                      if (retryExit.stderr) send({ type: "stderr", data: retryExit.stderr });
                      send({ type: "result", exit_code: retryExit.exitCode, sandboxId: freshSandboxId });
                    } else {
                      const errMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
                      send({ type: "error", error: errMsg });
                    }
                  }
                } else {
                  const errMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
                  send({ type: "error", error: errMsg });
                }
              }
            }
            controller.close();
          },
        });
        return new Response(stream, {
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "x-vercel-no-buffering": "1",
            "x-accel-buffering": "no",
          },
        });
      }

      case "run_python": {
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        const code = args.code as string;
        // Coerce + clamp (NaN/strings/absurd values must not reach the SDK).
        const rawTimeoutPy2 = Number(args.timeout);
        const timeout = Number.isFinite(rawTimeoutPy2) && rawTimeoutPy2 > 0 ? Math.min(rawTimeoutPy2, 600) : 60;
        try {
          const exec = await (sandbox as unknown as {
            runCode: (
              code: string,
              opts?: { timeoutMs?: number },
            ) => Promise<{
              logs: { stdout?: string[]; stderr?: string[] };
              error?: { value?: string };
            }>;
          }).runCode(code, { timeoutMs: timeout * 1000 });
          const stdout = (exec.logs.stdout ?? []).join("\n");
          const stderr =
            exec.error?.value ?? (exec.logs.stderr ?? []).join("\n");
          return NextResponse.json({
            sandboxId: sandbox.sandboxId,
            stdout,
            stderr,
            exit_code: exec.error ? 1 : 0,
          });
        } catch (_pyErr) {
          // First failure — try python3 -c as fallback (works if the sandbox
          // is alive but runCode's Jupyter kernel crashed).
          try {
            const result = await sandbox.commands.run(
              `python3 -c '${code.replace(/'/g, "'\\''")}'`,
              { cwd: DEFAULT_CWD, timeoutMs: timeout * 1000 },
            );
            return NextResponse.json({
              sandboxId: sandbox.sandboxId,
              stdout: result.stdout ?? "",
              stderr: result.stderr ?? "",
              exit_code: result.exitCode ?? 0,
            });
          } catch (fallbackErr) {
            // DEAD-SANDBOX RECOVERY: both runCode and the shell fallback
            // failed — this is almost certainly a dead sandbox. Evict +
            // create fresh + retry the shell fallback.
            if (isDeadSandboxError(fallbackErr)) {
              const key = cacheKey(apiKey, conversationId, sandboxMode);
              evictCacheEntry(sandboxMode, key);
              console.warn(`[sandbox] run_python: dead sandbox ${sandbox.sandboxId} evicted, retrying with fresh sandbox...`);
              try {
                const fresh = await createAndCacheSandbox(apiKey, conversationId, sandboxMode);
                const result = await fresh.commands.run(
                  `python3 -c '${code.replace(/'/g, "'\\''")}'`,
                  { cwd: DEFAULT_CWD, timeoutMs: timeout * 1000 },
                );
                return NextResponse.json({
                  sandboxId: fresh.sandboxId,
                  stdout: result.stdout ?? "",
                  stderr: result.stderr ?? "",
                  exit_code: result.exitCode ?? 0,
                });
              } catch (retryErr) {
                const errMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
                return NextResponse.json({
                  sandboxId: null,
                  stdout: "",
                  stderr: errMsg,
                  exit_code: -1,
                  error: errMsg,
                });
              }
            }
            // Non-dead-sandbox error.
            const errMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
            return NextResponse.json({
              sandboxId: sandbox.sandboxId,
              stdout: "",
              stderr: errMsg,
              exit_code: -1,
              error: errMsg,
            });
          }
        }
      }

      case "list_files": {
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        try {
          const path = normalizePath(args.path as string);
          const entries = await sandbox.files.list(path);
          return NextResponse.json({
            sandboxId: sandbox.sandboxId,
            items: entries.map((e) => ({
              path: e.path,
              // The E2B SDK returns type as "file" or "dir" (lowercase 3-letter).
              // Also handle "directory" and "FILE_TYPE_DIRECTORY" for safety.
              type:
                (e.type as string) === "dir" ||
                (e.type as string) === "directory" ||
                (e.type as string) === "FILE_TYPE_DIRECTORY"
                  ? "directory"
                  : "file",
              name: e.name,
              size: e.size,
            })),
          });
        } catch (err) {
          if (isDeadSandboxError(err)) {
            const key = cacheKey(apiKey, conversationId, sandboxMode);
            evictCacheEntry(sandboxMode, key);
            const fresh = await createAndCacheSandbox(apiKey, conversationId, sandboxMode);
            const path = normalizePath(args.path as string);
            const entries = await fresh.files.list(path);
            return NextResponse.json({
              sandboxId: fresh.sandboxId,
              items: entries.map((e) => ({
                path: e.path,
                type:
                  (e.type as string) === "dir" ||
                  (e.type as string) === "directory" ||
                  (e.type as string) === "FILE_TYPE_DIRECTORY"
                    ? "directory"
                    : "file",
                name: e.name,
                size: e.size,
              })),
            });
          }
          throw err;
        }
      }

      case "read_file": {
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        try {
          const path = normalizePath(args.path as string);
          // Read as bytes to avoid UTF-8 corruption of binary files.
          const bytes = await sandbox.files.read(path, { format: "bytes" });
          // Convert to base64 for JSON transport.
          const base64 = Buffer.from(bytes).toString("base64");
          return NextResponse.json({
            sandboxId: sandbox.sandboxId,
            content: base64,
            isBase64: true,
          });
        } catch (err) {
          if (isDeadSandboxError(err)) {
            const key = cacheKey(apiKey, conversationId, sandboxMode);
            evictCacheEntry(sandboxMode, key);
            const fresh = await createAndCacheSandbox(apiKey, conversationId, sandboxMode);
            const path = normalizePath(args.path as string);
            const bytes = await fresh.files.read(path, { format: "bytes" });
            const base64 = Buffer.from(bytes).toString("base64");
            return NextResponse.json({
              sandboxId: fresh.sandboxId,
              content: base64,
              isBase64: true,
            });
          }
          throw err;
        }
      }

      case "write_file": {
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        try {
          const path = normalizePath(args.path as string);
          const content = args.content as string;
          await sandbox.files.write(path, content);
          return NextResponse.json({ sandboxId: sandbox.sandboxId, ok: true });
        } catch (err) {
          if (isDeadSandboxError(err)) {
            const key = cacheKey(apiKey, conversationId, sandboxMode);
            evictCacheEntry(sandboxMode, key);
            const fresh = await createAndCacheSandbox(apiKey, conversationId, sandboxMode);
            const path = normalizePath(args.path as string);
            const content = args.content as string;
            await fresh.files.write(path, content);
            return NextResponse.json({ sandboxId: fresh.sandboxId, ok: true });
          }
          throw err;
        }
      }

      case "batch_write": {
        // PERF: Write N files in ONE HTTP call instead of N separate calls.
        // This is the critical optimization for syncOpfsToSandbox —
        // previously each file was a separate fetch() to /api/sandbox,
        // and with 20 files that was 20 sequential HTTP round-trips
        // (each potentially cold-starting a Vercel serverless function)
        // = 1-2 minutes of blocking before every run_terminal/run_python.
        // Now: 1 HTTP call, sandbox looked up once, all files written
        // sequentially on the server (the E2B SDK doesn't support parallel
        // writes, but the single HTTP round-trip is the big win).
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        const files = (args.files as Array<{ path: string; content: string }>) ?? [];
        const written: string[] = [];
        const errors: Array<{ path: string; error: string }> = [];
        for (const f of files) {
          try {
            const path = normalizePath(f.path);
            await sandbox.files.write(path, f.content);
            written.push(f.path);
          } catch (err) {
            errors.push({
              path: f.path,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        return NextResponse.json({
          sandboxId: sandbox.sandboxId,
          ok: true,
          written: written.length,
          errors,
        });
      }

      // ─────────────────────────────────────────────────────────────────────
      // Workspace cloud-sync actions (OnyxBase KV push/retrieve support).
      // These are TRANSPORT actions only — the OnyxBase API key never comes
      // near this route; all KV traffic happens in the browser.
      // ─────────────────────────────────────────────────────────────────────

      case "walk_files_hashed": {
        // SANDBOX-SIDE HASHED WALK (the 5 MB/s fix, 2026-12-09): push_workspace
        // used to re-read EVERY file's bytes through the browser (batched
        // base64 JSON) just to SHA-256 them and decide nothing changed — a
        // multi-MB transfer per push, with the model instructed to push after
        // every file-modifying task. The hash comparison now happens against
        // hashes computed INSIDE the sandbox (native sha256sum — nothing but
        // the small hash list crosses the wire); the browser only fetches
        // bytes for files that actually changed. The client re-applies its
        // own exact ignore rules on top, so pruning here is a SPEED filter
        // (skip the huge regenerable trees), not the correctness filter.
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        const PRUNE = WALK_HASH_PRUNE_DIRS.map((d) => `-name ${d}`).join(" -o ");
        const cmd =
          `cd /home/user && ` +
          `find . \\( ${PRUNE} \\) -prune -o -type f -print0 2>/dev/null | xargs -0 -r sha256sum 2>/dev/null; ` +
          `printf '__SIZES__\\n'; ` +
          `find . \\( ${PRUNE} \\) -prune -o -type f -printf '%s\\t%p\\n' 2>/dev/null`;
        const run = await sandbox.commands.run(cmd, {
          cwd: DEFAULT_CWD,
          timeoutMs: 120_000,
        });
        const out = run.stdout ?? "";
        const [hashPart, sizePart] = out.split("__SIZES__");
        const files: Array<{ path: string; size: number; sha256: string }> = [];
        // sha256sum lines: "<hash>  ./rel/path" (paths may contain spaces —
        // split on the FIRST double space, never globally).
        for (const line of (hashPart ?? "").split("\n")) {
          if (!line.trim()) continue;
          const sep = line.indexOf("  ");
          if (sep <= 0) continue;
          const sha256 = line.slice(0, sep).trim();
          const path = line.slice(sep + 2).trim().replace(/^\.\//, "");
          if (/^[a-f0-9]{64}$/.test(sha256) && path) files.push({ path, size: 0, sha256 });
        }
        const sizes = new Map<string, number>();
        for (const line of (sizePart ?? "").split("\n")) {
          if (!line.trim()) continue;
          const tab = line.indexOf("\t");
          if (tab <= 0) continue;
          const size = Number(line.slice(0, tab));
          const path = line.slice(tab + 1).trim().replace(/^\.\//, "");
          if (Number.isFinite(size)) sizes.set(path, size);
        }
        for (const f of files) f.size = sizes.get(f.path) ?? 0;
        return NextResponse.json({ sandboxId: sandbox.sandboxId, ok: true, files });
      }

      case "walk_files": {
        // Recursive enumeration of the workspace with sizes. One SDK call
        // via depth: 64 (deeper than any real workspace tree).
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        let entries: Array<{ path: string; type?: string; size?: number }>;
        try {
          entries = await sandbox.files.list("/home/user", { depth: 64 });
        } catch (err) {
          if (isDeadSandboxError(err)) {
            const key = cacheKey(apiKey, conversationId, sandboxMode);
            evictCacheEntry(sandboxMode, key);
            const fresh = await createAndCacheSandbox(apiKey, conversationId, sandboxMode);
            entries = await fresh.files.list("/home/user", { depth: 64 });
            return NextResponse.json({
              sandboxId: fresh.sandboxId,
              ok: true,
              files: entries
                .filter((e) => !isDirType(e.type))
                .map((e) => ({ path: relFromHome(e.path), size: e.size ?? 0 })),
            });
          }
          throw err;
        }
        return NextResponse.json({
          sandboxId: sandbox.sandboxId,
          ok: true,
          files: entries
            .filter((e) => !isDirType(e.type))
            .map((e) => ({ path: relFromHome(e.path), size: e.size ?? 0 })),
        });
      }

      case "walk_dirs": {
        // EMPTY DIRECTORIES ONLY (2026-12-19 user report: snapshots dropped
        // empty folders — manifests are file lists, so a folder with no
        // files vanished on restore). Same prune set as the hashed walk.
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        const PRUNE_D = WALK_HASH_PRUNE_DIRS.map((d) => `-name ${d}`).join(" -o ");
        const cmdD =
          `cd /home/user && find . \\( ${PRUNE_D} \\) -prune -o -type d -empty -print 2>/dev/null`;
        const runD = await sandbox.commands.run(cmdD, {
          cwd: DEFAULT_CWD,
          timeoutMs: 60_000,
        });
        const dirs = (runD.stdout ?? "")
          .split("\n")
          .map((l) => l.trim().replace(/^\.\//, ""))
          .filter(Boolean);
        return NextResponse.json({ sandboxId: sandbox.sandboxId, ok: true, dirs });
      }

      case "read_files_batch": {
        // Binary-safe batch read: N files → ONE HTTP round-trip, each file
        // returned as base64. The client keeps request batches small enough
        // that the JSON response stays well under serverless body limits.
        //
        // PARALLEL READS (the v3 push-speed fix, 2026-12-19): the per-file
        // `sandbox.files.read` is an HTTP round trip (~230 ms sequential;
        // ~15 ms amortized 8-way parallel — measured against E2B). The old
        // sequential loop was THE bottleneck of every workspace push:
        // reading ~125 files for staging burned ~30 s alone.
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        const paths = (args.paths as string[] | undefined) ?? [];
        const files: Array<{ path: string; base64: string; size: number }> = [];
        const errors: Array<{ path: string; error: string }> = [];
        let ri = 0;
        const readWorkers = Array.from({ length: Math.min(8, Math.max(1, paths.length)) }, async () => {
          for (;;) {
            const i = ri++;
            if (i >= paths.length) return;
            const p = paths[i] as string;
            try {
              const abs = normalizePath(p);
              const bytes = await sandbox.files.read(abs, { format: "bytes" });
              files.push({ path: p, base64: Buffer.from(bytes).toString("base64"), size: bytes.length });
            } catch (err) {
              errors.push({ path: p, error: err instanceof Error ? err.message : String(err) });
            }
          }
        });
        await Promise.all(readWorkers);
        return NextResponse.json({
          sandboxId: sandbox.sandboxId,
          ok: errors.length === 0,
          files,
          errors,
        });
      }

      case "batch_write_bytes": {
        // Binary-safe batch write: files as [{ path, base64 }]. Directories
        // are created implicitly by the E2B write. Used by cloud restore.
        //
        // PARALLEL WRITES (the v3 restore-speed fix, 2026-12-19): same
        // measurement as read_files_batch — 10-way parallel writes are
        // ~8× faster than the old sequential loop.
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        const files = (args.files as Array<{ path: string; base64: string }> | undefined) ?? [];
        let written = 0;
        const errors: Array<{ path: string; error: string }> = [];
        // Per-file byte counts let the caller VERIFY the write (uploads
        // staging checks size === metadata before telling the AI the file
        // is available — PRD §8.5).
        const results: Array<{ path: string; bytes: number }> = [];
        let wi = 0;
        const writeWorkers = Array.from({ length: Math.min(8, Math.max(1, files.length)) }, async () => {
          for (;;) {
            const i = wi++;
            if (i >= files.length) return;
            const f = files[i] as { path: string; base64: string };
            try {
              const abs = normalizePath(f.path);
              const bytes = Buffer.from(f.base64, "base64");
              await sandbox.files.write(abs, new Blob([new Uint8Array(bytes)]));
              written++;
              results.push({ path: f.path, bytes: bytes.byteLength });
            } catch (err) {
              errors.push({ path: f.path, error: err instanceof Error ? err.message : String(err) });
            }
          }
        });
        await Promise.all(writeWorkers);
        return NextResponse.json({
          sandboxId: sandbox.sandboxId,
          ok: errors.length === 0,
          written,
          results,
          errors,
        });
      }

      case "delete_file": {
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        try {
          const path = normalizePath(args.path as string);
          await sandbox.files.remove(path);
          return NextResponse.json({ sandboxId: sandbox.sandboxId, ok: true });
        } catch (err) {
          if (isDeadSandboxError(err)) {
            const key = cacheKey(apiKey, conversationId, sandboxMode);
            evictCacheEntry(sandboxMode, key);
            const fresh = await createAndCacheSandbox(apiKey, conversationId, sandboxMode);
            // On a fresh sandbox, the file doesn't exist — treat as success.
            return NextResponse.json({ sandboxId: fresh.sandboxId, ok: true });
          }
          throw err;
        }
      }

      case "create_folder": {
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        try {
          const path = normalizePath(args.path as string);
          await sandbox.files.makeDir(path);
          return NextResponse.json({ sandboxId: sandbox.sandboxId, ok: true });
        } catch (err) {
          if (isDeadSandboxError(err)) {
            const key = cacheKey(apiKey, conversationId, sandboxMode);
            evictCacheEntry(sandboxMode, key);
            const fresh = await createAndCacheSandbox(apiKey, conversationId, sandboxMode);
            const path = normalizePath(args.path as string);
            await fresh.files.makeDir(path);
            return NextResponse.json({ sandboxId: fresh.sandboxId, ok: true });
          }
          throw err;
        }
      }

      case "search_files": {
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        const query = args.query as string;
        const path = normalizePath(args.path as string);
        try {
          const result = await sandbox.commands.run(
            `grep -rni --include='*' -m 50 '${query.replace(/'/g, "'\\''")}' '${path.replace(/'/g, "'\\''")}' 2>/dev/null | head -50`,
            { cwd: DEFAULT_CWD, timeoutMs: 15000 },
          );
          return NextResponse.json({
            sandboxId: sandbox.sandboxId,
            stdout: result.stdout || "(no matches)",
          });
        } catch (err) {
          if (isDeadSandboxError(err)) {
            const key = cacheKey(apiKey, conversationId, sandboxMode);
            evictCacheEntry(sandboxMode, key);
            const fresh = await createAndCacheSandbox(apiKey, conversationId, sandboxMode);
            const result = await fresh.commands.run(
              `grep -rni --include='*' -m 50 '${query.replace(/'/g, "'\\''")}' '${path.replace(/'/g, "'\\''")}' 2>/dev/null | head -50`,
              { cwd: DEFAULT_CWD, timeoutMs: 15000 },
            );
            return NextResponse.json({
              sandboxId: fresh.sandboxId,
              stdout: result.stdout || "(no matches)",
            });
          }
          throw err;
        }
      }

      case "kill": {
        const key = cacheKey(apiKey, conversationId, sandboxMode);
        evictCacheEntry(sandboxMode, key);
        return NextResponse.json({ ok: true });
      }

      // ── E2B PERSISTENCY LIFECYCLE (docs.e2b.dev/sandbox/persistence) ──
      // pause/resume freeze and restore the FULL sandbox state — the
      // filesystem AND the RAM (running processes, variables, open
      // connections) — so a workspace survives between sessions with no
      // automatic deletion until it is explicitly killed. Any later
      // Sandbox.connect (resume action, or the next tool call through
      // getSandbox) auto-resumes it in place.

      // PAUSE/RESUME REMOVED (AI Runner Stability PRD §2): E2B pause was
      // the legacy durable-filesystem mechanism (full FS + RAM frozen in
      // E2B, auto-resumed on any later connect) — replaced by Hugging Face
      // workspace snapshots + exec checkpoint recovery. The keepalive
      // action below still extends a RUNNING sandbox's window while the app
      // is open; Settings' lifecycle UI uses lifecycle_status.

      case "lifecycle_status": {
        // List this account's Onyx sandboxes with their lifecycle state
        // (running | paused) — powers the Settings → E2B lifecycle UI.
        try {
          const paginator = Sandbox.list({ apiKey, limit: 20 });
          const page = await paginator.nextItems();
          const now = Date.now();
          const sandboxes = page
            .filter((s) => (s.state as string) !== "closed")
            .map((s) => {
              const m = s.metadata as Record<string, string> | string | null | undefined;
              let meta: Record<string, string> = {};
              try {
                meta = typeof m === "string" ? (JSON.parse(m) as Record<string, string>) : (m ?? {});
              } catch {
                meta = {};
              }
              return {
                sandboxId: s.sandboxId,
                state: s.state as string,
                startedAt: s.startedAt instanceof Date ? s.startedAt.toISOString() : String(s.startedAt ?? ""),
                ageMs: sandboxAgeMs(s, now),
                scope: typeof meta["onyx-scope"] === "string" ? meta["onyx-scope"] : null,
                conversationId:
                  typeof meta["onyx-conversation"] === "string" && meta["onyx-conversation"]
                    ? meta["onyx-conversation"]
                    : null,
              };
            });
          return NextResponse.json({ ok: true, sandboxes });
        } catch (e) {
          const errMsg = e instanceof Error ? e.message : String(e);
          return NextResponse.json({ error: errMsg }, { status: 500 });
        }
      }

      case "keepalive": {
        // Keepalive ping — touches the sandbox to reset the inactivity
        // timer AND (critically) extends the E2B 1h timeout window via an
        // explicit setTimeout. Without the setTimeout a mere ping does NOT
        // push the pause deadline out, so an interactive session's sandbox
        // still auto-paused at the 1h mark — and the user's next `ls -la`
        // paid a full auto-resume (tens of seconds) before the first byte
        // (the "basic commands take 2-5 minutes" report).
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        // Reset the timeout window (per the E2B lifecycle the explicit
        // setTimeout restarts the countdown; the limit resets after each
        // cycle). 24h persistent-agent window with a 1h tier fallback.
        try {
          await sandbox.setTimeout(SANDBOX_TIMEOUT_MS);
        } catch {
          try {
            await sandbox.setTimeout(SANDBOX_TIMEOUT_FALLBACK_MS);
          } catch {
            // best-effort — the liveness touch below still helps
          }
        }
        // Touch the sandbox safely. CRITICAL (E2B Auto-Stop fix): NEVER call
        // evictCacheEntry() / sandbox.kill() from keepalive on an isAlive
        // timeout — a sandbox busy running a heavy AI tool can take >3s to
        // answer files.list, and killing it here destroys active orchestration!
        const alive = await isAlive(sandbox);
        if (!alive) {
          try {
            const reconnected = await Sandbox.connect(sandbox.sandboxId, { apiKey });
            await reconnected.setTimeout(SANDBOX_TIMEOUT_MS).catch(() =>
              reconnected.setTimeout(SANDBOX_TIMEOUT_FALLBACK_MS).catch(() => {}),
            );
            return NextResponse.json({
              ok: true,
              sandboxId: reconnected.sandboxId,
              timestamp: Date.now(),
              reconnected: true,
            });
          } catch {
            // Drop stale handle WITHOUT killing — let exec_recover or the next
            // creating call handle permanent replacement cleanly.
            dropCacheEntriesForSandbox(sandbox.sandboxId);
            return NextResponse.json({
              ok: false,
              sandboxId: sandbox.sandboxId,
              timestamp: Date.now(),
              unreachable: true,
            });
          }
        }
        return NextResponse.json({
          ok: true,
          sandboxId: sandbox.sandboxId,
          timestamp: Date.now(),
        });
      }

      // ── DETACHED SANDBOX AGENT ("close and resume") ──────────────────────
      // The orchestration loop runs INSIDE the sandbox as a nohup-detached
      // Python process (headless_runner.py). The browser only starts it and
      // syncs the results from chat_history.json / agent_status.json when
      // the user returns — closing the app does NOT stop the run (the E2B
      // sandbox keeps executing for up to 24h on E2B's cloud).

      case "agent_deploy": {
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        await deployHeadlessRunner(sandbox);
        return NextResponse.json({
          sandboxId: sandbox.sandboxId,
          deployed: true,
          version: HEADLESS_RUNNER_VERSION,
        });
      }

      case "agent_start": {
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        // 24H WINDOW FROM RUN START — without this the run inherits whatever
        // window remained (a sandbox created hours ago, or a 1h tier cap)
        // and E2B auto-pauses it mid-run while the user is away (the "came
        // back and it was paused" report, 2026-10-22). The E2B lifecycle
        // resets the countdown on each explicit setTimeout.
        try {
          await sandbox.setTimeout(SANDBOX_TIMEOUT_MS);
        } catch {
          await sandbox.setTimeout(SANDBOX_TIMEOUT_FALLBACK_MS).catch(() => {});
        }
        // Config arrives as a pre-serialized JSON string (the client builds
        // it; the server never re-shapes it — one source of truth).
        const configRaw = typeof args.config === "string" ? args.config : JSON.stringify(args.config ?? null);
        let config: Record<string, unknown>;
        try {
          config = JSON.parse(configRaw) as Record<string, unknown>;
        } catch {
          return NextResponse.json({ error: "Run config is not valid JSON" }, { status: 400 });
        }
        if (!config || typeof config.prompt !== "string" || !config.prompt.trim()) {
          return NextResponse.json({ error: "Run config is missing the prompt" }, { status: 400 });
        }
        if (typeof config.chat_url !== "string" || !/^https?:\/\//.test(config.chat_url)) {
          return NextResponse.json({ error: "Run config is missing a valid chat_url" }, { status: 400 });
        }
        // IDEMPOTENT LAUNCH (PRD §4 — no duplicate generations): a re-fired
        // dispatch (pagehide-beacon re-send, client retry) used to launch a
        // SECOND runner process for the SAME run_id — two processes
        // interleaving rounds against one history + one event log (observed
        // in background.log: the same run_id "starting" twice). If this
        // EXACT run is already live (config on disk matches the incoming
        // run_id + a runner process exists + the status file belongs to this
        // run and is non-terminal), the start is a no-op.
        const incomingRunId = typeof config.run_id === "string" ? config.run_id : "";
        if (incomingRunId) {
          const existingCfg = (await readJsonFile(sandbox, RUN_CONFIG_PATH)) as { run_id?: string } | null;
          if (existingCfg?.run_id === incomingRunId) {
            let alreadyAlive = false;
            try {
              const aliveProbe = await sandbox.commands.run(
                `pgrep -f "${RUNNER_PGREP_PATTERN}" >/dev/null 2>&1 && echo 1 || echo 0`,
                { cwd: DEFAULT_CWD, timeoutMs: 15_000 },
              );
              alreadyAlive = (aliveProbe.stdout ?? "").trim() === "1";
            } catch {
              // best-effort — a failed probe just means the normal launch path
            }
            if (alreadyAlive) {
              const existingStatus = (await readJsonFile(sandbox, AGENT_STATUS_PATH)) as {
                run_id?: string;
                status?: string;
              } | null;
              if (
                existingStatus?.run_id === incomingRunId &&
                (existingStatus?.status === "running" || existingStatus?.status === "starting")
              ) {
                console.log(`[sandbox] agent_start IDEMPOTENT SKIP — run ${incomingRunId} already live`);
                return NextResponse.json({ sandboxId: sandbox.sandboxId, started: true, already: "running" });
              }
            }
          }
        }
        // ── EARLY DURABLE WRITES (the refresh-race fix) ──────────────────
        // The pagehide beacon fires this and the page immediately reloads;
        // the returning mount-sync's first agent_status poll used to beat
        // these writes (they sat AFTER deploy) and read "no status + no
        // runner" as "the run failed" — the everything-auto-cancels bug.
        // The starting status + run config now land BEFORE the (slower)
        // deploy so any poll that can see the sandbox at all already sees
        // an honest "starting"; the run config also makes a killed beacon
        // recoverable (agent_ensure relaunches from it).
        const runId = typeof config.run_id === "string" ? config.run_id : "";
        try {
          const starting = {
            status: "starting",
            stage: "starting",
            run_id: runId,
            last_update: Date.now(),
            started_at: Date.now(),
            finished_at: null,
            error: null,
          };
          await sandbox.files.write(AGENT_STATUS_PATH, JSON.stringify(starting, null, 2));
        } catch {
          // best-effort — the runner overwrites this within a second
        }
        try {
          await sandbox.files.write(RUN_CONFIG_PATH, configRaw);
          // The config carries the provider API key — keep it private to
          // the sandbox user.
          await sandbox.commands.run(`chmod 600 ${RUN_CONFIG_PATH}`).catch(() => {});
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          return NextResponse.json({ error: `Failed to write the run config: ${errMsg}` }, { status: 500 });
        }
        // Deploy (version-stamped, cheap when current) BEFORE launching.
        await deployHeadlessRunner(sandbox);
        try {
          // DETACHED LAUNCH — the Popen(start_new_session) launcher: the
          // command returns in ~1s while the runner keeps executing inside
          // the sandbox. (The previous `nohup … &` shape made the direct
          // commands.run wait 15s for its descendant and then throw
          // TimeoutError — the runner survived only by accident, and the
          // same kick through a PTY KILLS the target outright. See
          // buildDetachedSpawnCommand in detached-spawn.ts.)
          const result = await sandbox.commands.run(
            buildDetachedSpawnCommand({
              cwd: DEFAULT_CWD,
              argv: ["python3", RUNNER_PATH],
              logPath: BACKGROUND_LOG_PATH,
            }) + " && echo started",
            { cwd: DEFAULT_CWD, timeoutMs: 15_000 },
          );
          const started = (result.stdout ?? "").includes("started") && (result.exitCode ?? 0) === 0;
          console.log(`[sandbox] headless agent launched (sandbox=${sandbox.sandboxId}, started=${started})`);
          return NextResponse.json({ sandboxId: sandbox.sandboxId, started });
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          return NextResponse.json({ error: `Failed to launch the runner: ${errMsg}` }, { status: 500 });
        }
      }

      case "agent_ensure": {
        // RECOVERY for a handoff whose pagehide beacon died before the
        // runner launched (serverless function killed mid-deploy — e.g. a
        // paused sandbox whose auto-resume exceeded the function window).
        // The beacon writes run.json + a starting status BEFORE deploying,
        // so this action can finish the job: relaunch the runner FROM the
        // persisted run config, run_id-guarded and staleness-fenced so a
        // beacon that is merely still deploying is never double-launched.
        const ensureRunId = typeof args.run_id === "string" ? args.run_id : "";
        if (!ensureRunId) {
          return NextResponse.json({ error: "Missing run_id" }, { status: 400 });
        }
        const ensureSandbox = await resolveExistingSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        if (!ensureSandbox) {
          return NextResponse.json({ ensured: false, reason: "sandbox-unreachable", sandboxId: "" });
        }
        const runCfg = (await readJsonFile(ensureSandbox, RUN_CONFIG_PATH)) as { run_id?: string } | null;
        if (!runCfg || runCfg.run_id !== ensureRunId) {
          // No matching run config — either a NEWER run took over this
          // sandbox (never stomp it) or the beacon died before writing it
          // (nothing to relaunch from — honest failure after the grace).
          return NextResponse.json({ ensured: false, reason: "no-matching-run", sandboxId: ensureSandbox.sandboxId });
        }
        // Runner already alive → nothing to do.
        let ensureAlive = false;
        try {
          const probe = await ensureSandbox.commands.run(
            `pgrep -f "${RUNNER_PGREP_PATTERN}" >/dev/null 2>&1 && echo 1 || echo 0`,
            { cwd: DEFAULT_CWD, timeoutMs: 15_000 },
          );
          ensureAlive = (probe.stdout ?? "").trim() === "1";
        } catch {
          // best-effort — treat as not alive, the staleness fence decides
        }
        if (ensureAlive) {
          return NextResponse.json({ ensured: true, already: "running", sandboxId: ensureSandbox.sandboxId });
        }
        const ensureState = (await readJsonFile(ensureSandbox, AGENT_STATUS_PATH)) as {
          status?: string;
          last_update?: number;
        } | null;
        const ensureStatus = ensureState?.status;
        if (ensureStatus === "completed" || ensureStatus === "failed" || ensureStatus === "stopped") {
          return NextResponse.json({ ensured: true, already: ensureStatus, sandboxId: ensureSandbox.sandboxId });
        }
        // STALENESS FENCE: a fresh "starting" status means the beacon (or a
        // just-booted runner) is still in flight — relaunching now would
        // double-run the turn. Only a status untouched for 45s (>> the 10s
        // serverless window — the beacon can no longer be alive) plus a
        // dead runner is genuinely a run that never started.
        const ensureLastUpdate = typeof ensureState?.last_update === "number" ? ensureState.last_update : 0;
        if (ensureStatus && Date.now() - ensureLastUpdate < 45_000) {
          return NextResponse.json({ ensured: true, already: "starting", sandboxId: ensureSandbox.sandboxId });
        }
        // Relaunch: fresh starting status → (re)deploy → nohup launch.
        try {
          try {
            await ensureSandbox.setTimeout(SANDBOX_TIMEOUT_MS);
          } catch {
            await ensureSandbox.setTimeout(SANDBOX_TIMEOUT_FALLBACK_MS).catch(() => {});
          }
          const starting = {
            status: "starting",
            stage: "starting",
            run_id: ensureRunId,
            last_update: Date.now(),
            started_at: Date.now(),
            finished_at: null,
            error: null,
          };
          await ensureSandbox.files.write(AGENT_STATUS_PATH, JSON.stringify(starting, null, 2));
          await deployHeadlessRunner(ensureSandbox);
          const result = await ensureSandbox.commands.run(
            buildDetachedSpawnCommand({
              cwd: DEFAULT_CWD,
              argv: ["python3", RUNNER_PATH],
              logPath: BACKGROUND_LOG_PATH,
            }) + " && echo started",
            { cwd: DEFAULT_CWD, timeoutMs: 15_000 },
          );
          const launched = (result.stdout ?? "").includes("started") && (result.exitCode ?? 0) === 0;
          console.log(`[sandbox] agent_ensure relaunched run ${ensureRunId} (sandbox=${ensureSandbox.sandboxId}, launched=${launched})`);
          return NextResponse.json({ ensured: true, launched, sandboxId: ensureSandbox.sandboxId });
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          return NextResponse.json({ ensured: false, reason: `relaunch-failed: ${errMsg}`, sandboxId: ensureSandbox.sandboxId });
        }
      }

      case "agent_status": {
        // NON-CREATING: a status poll must never mint a fresh sandbox — a
        // virgin sandbox has no agent_status.json and reads as "failed",
        // which instantly auto-cancelled live handoff runs (the refresh
        // bug). When nothing is resolvable we return noSandbox so the
        // caller keeps waiting inside its grace window instead.
        const sandbox = await resolveExistingSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        if (!sandbox) {
          return NextResponse.json({
            sandboxId: "",
            noSandbox: true,
            status: null,
            history: null,
            logTail: null,
            sandboxTodos: null,
            runnerAlive: false,
          });
        }
        const includeHistory = args.include_history === true;
        const status = await readJsonFile(sandbox, AGENT_STATUS_PATH);
        const history = includeHistory
          ? ((await readJsonFile(sandbox, CHAT_HISTORY_PATH)) as unknown[] | null)
          : null;
        const sandboxTodos = await readJsonFile(sandbox, SANDBOX_TODOS_PATH);
        // Log tail (bounded) for the live strip.
        let logTail: string | null = null;
        try {
          const tail = await sandbox.commands.run(
            `tail -c 4096 ${BACKGROUND_LOG_PATH} 2>/dev/null || true`,
            { cwd: DEFAULT_CWD, timeoutMs: 15_000 },
          );
          logTail = (tail.stdout ?? "").trim() || null;
        } catch {
          // best-effort
        }
        // Runner liveness (bracket pattern never matches the probe itself).
        let runnerAlive = false;
        try {
          const probe = await sandbox.commands.run(
            `pgrep -f "${RUNNER_PGREP_PATTERN}" >/dev/null 2>&1 && echo 1 || echo 0`,
            { cwd: DEFAULT_CWD, timeoutMs: 15_000 },
          );
          runnerAlive = (probe.stdout ?? "").trim() === "1";
        } catch {
          // best-effort
        }
        return NextResponse.json({
          sandboxId: sandbox.sandboxId,
          status,
          history: Array.isArray(history) ? history : null,
          logTail,
          sandboxTodos: Array.isArray(sandboxTodos) ? sandboxTodos : null,
          runnerAlive,
        });
      }

      case "agent_events": {
        // The event-log reader behind the SSE bridge: returns the events
        // AFTER `args.after` (0-based line index) plus a status snapshot.
        // Used by the reattach path to replay a run's tail in one shot when
        // the SSE bridge is unavailable (or for tests).
        const sandbox = await resolveExistingSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        if (!sandbox) {
          return NextResponse.json({
            sandboxId: "",
            noSandbox: true,
            events: [],
            status: null,
            lastEventId: null,
          });
        }
        const afterRaw = Math.trunc(Number(args.after ?? -1));
        const after = Number.isFinite(afterRaw) && afterRaw >= -1 ? afterRaw : -1;
        let text = "";
        try {
          text = await sandbox.files.read(AGENT_EVENTS_PATH, { format: "text" });
        } catch {
          // No events file yet — an empty stream is a valid answer.
        }
        const lines = text ? text.split("\n").filter((l) => l.trim()) : [];
        // Same 1-based-event-id cursor semantics as the SSE bridge (see
        // advanceEventCursor): the old `slice(after + 1)` treated the cursor
        // as a 0-based line index and skipped the first event after it.
        const step = advanceEventCursor(lines, after);
        const events: unknown[] = [];
        for (const ev of step.events) {
          events.push(JSON.parse(ev.line));
        }
        const status = await readJsonFile(sandbox, AGENT_STATUS_PATH);
        return NextResponse.json({
          sandboxId: sandbox.sandboxId,
          events,
          status,
          lastEventId: step.cursor,
        });
      }

      case "agent_stop": {
        // NON-CREATING (see agent_status): stopping must never mint a fresh
        // sandbox just to write a stopped marker into it. Unreachable →
        // honest ok:false; the client settles its local run row regardless.
        const sandbox = await resolveExistingSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        if (!sandbox) {
          return NextResponse.json({ sandboxId: "", ok: false, unreachable: true });
        }
        try {
          await sandbox.commands.run(`pkill -f "${RUNNER_PGREP_PATTERN}" 2>/dev/null; echo done`, {
            cwd: DEFAULT_CWD,
            timeoutMs: 15_000,
          });
        } catch {
          // best-effort — the runner may already be gone
        }
        // Record the stop so a later sync doesn't wait on "running" forever.
        try {
          const stopped = {
            status: "stopped",
            stage: "stopped",
            last_update: Date.now(),
            finished_at: Date.now(),
            error: null,
          };
          await sandbox.files.write(AGENT_STATUS_PATH, JSON.stringify(stopped, null, 2));
        } catch {
          // best-effort
        }
        console.log(`[sandbox] headless agent stopped (sandbox=${sandbox.sandboxId})`);
        return NextResponse.json({ sandboxId: sandbox.sandboxId, ok: true });
      }

      case "bg_exec": {
        // DETACHED TERMINAL JOB — run_terminal with background:true (the
        // E2B-native background lane; the Trigger.dev redispatch was
        // removed 2026-11-15). The command runs in the sandbox as its own
        // session via buildDetachedSpawnCommand — the launcher returns in
        // ~1s while the job keeps running after the app closes (see the
        // TimeoutError probe notes at agent_start). A fresh 24h window is
        // armed from job start so the E2B lifetime cap can never cut the
        // job mid-run; on timeout the sandbox auto-PAUSES (freeze) and
        // resumes on the next connect.
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        try {
          await sandbox.setTimeout(SANDBOX_TIMEOUT_MS);
        } catch {
          await sandbox.setTimeout(SANDBOX_TIMEOUT_FALLBACK_MS).catch(() => {});
        }
        const command = typeof args.command === "string" ? args.command : "";
        if (!command.trim()) {
          return NextResponse.json({ error: "Missing command" }, { status: 400 });
        }
        const cwd =
          typeof args.cwd === "string" && args.cwd.trim() ? args.cwd : DEFAULT_CWD;
        const taskId = `bg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
        const dir = `${DEFAULT_CWD}/.onyx/bg`;
        const logPath = `${dir}/${taskId}.log`;
        const statusPath = `${dir}/${taskId}.json`;
        try {
          await sandbox.commands.run(`mkdir -p ${dir}`, {
            cwd: DEFAULT_CWD,
            timeoutMs: 15_000,
          });
          // Job marker (audit + discoverability: ls .onyx/bg).
          await sandbox.files.write(
            statusPath,
            JSON.stringify({ task_id: taskId, command, cwd, started_at: Date.now() }, null, 2),
          );
          // The wrapper ALWAYS appends the exit marker: the log's last
          // `__ONYX_BG_EXIT__:<code>` line marks completion (a dead process
          // with no marker = killed/crashed). bash -c receives the command
          // as ONE argv element — no shell re-interpretation of its body.
          const wrapped = `${command}\n__ONYX_BG_EXIT__:$?`;
          await sandbox.commands.run(
            buildDetachedSpawnCommand({
              cwd,
              argv: ["bash", "-c", wrapped],
              logPath,
            }) + " && echo spawned",
            { cwd: DEFAULT_CWD, timeoutMs: 15_000 },
          );
          console.log(`[sandbox] background job ${taskId} spawned (sandbox=${sandbox.sandboxId})`);
          return NextResponse.json({ sandboxId: sandbox.sandboxId, taskId, logPath });
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          return NextResponse.json(
            { error: `Failed to spawn the background command: ${errMsg}` },
            { status: 500 },
          );
        }
      }

      case "backup_files": {
        // Download ALL files from the sandbox at /home/user (recursive) so
        // the client can save them to OPFS as a backup. Returns a JSON
        // object: { files: [{ path, content, isBase64 }] }.
        // NO file size limit — back up ALL files (code, images, etc.).
        // Binary files are returned as base64 to avoid UTF-8 corruption.
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        const files: Array<{ path: string; content: string; isBase64?: boolean }> = [];

        async function walkDir(dirPath: string) {
          try {
            const entries = await sandbox.files.list(dirPath);
            for (const entry of entries) {
              const entryPath = entry.path;
              if ((entry.type as string) === "dir" || (entry.type as string) === "directory" || (entry.type as string) === "FILE_TYPE_DIRECTORY" || (entry.type as string) === "dir") {
                // Recurse into subdirectories
                await walkDir(entryPath);
              } else {
                // Read file content as bytes to avoid UTF-8 corruption.
                try {
                  const bytes = await sandbox.files.read(entryPath, { format: "bytes" });
                  // NO size limit — back up ALL files regardless of size.
                  // Convert to base64 for safe JSON transport.
                  const base64 = Buffer.from(bytes).toString("base64");
                  files.push({ path: entryPath, content: base64, isBase64: true });
                } catch {
                  // skip unreadable files (binary, too large, etc.)
                }
              }
            }
          } catch {
            // directory listing failed — skip
          }
        }

        await walkDir(DEFAULT_CWD);
        return NextResponse.json({ sandboxId: sandbox.sandboxId, files, count: files.length });
      }

      case "backup_all": {
        // Recursively walk /home/user and return ALL files as
        // { path, base64 } pairs (BINARY-SAFE — every file, including
        // images/archives, is base64-encoded; only volatile shell-state
        // dotfiles are skipped).
        //
        // Used by the auto-rotation system to migrate files to a new sandbox.
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        const files = await backupAllFilesFromSandbox(sandbox);
        return NextResponse.json({
          sandboxId: sandbox.sandboxId,
          files,
          count: files.length,
        });
      }

      case "rotate": {
        // Atomic sandbox rotation: backup → kill old → create → restore.
        // Called by the client-side `ensureFreshSandbox` rotation loop
        // (every 50 min — before E2B's 1h timeout window ends).
        //
        // The client sends its CURRENT sandbox ID in `sandboxId`, so a
        // serverless cold start (empty server-side cache) still finds and
        // backs up the old sandbox before replacing it. The rotation is
        // TRANSPARENT — the new sandbox has the SAME files as the old one
        // (ALL files, binary included). Tools don't know it happened; they
        // just see the new sandboxId on the next call.
        //
        // Returns { sandboxId, backedUp, restored, rotated, skipped? } —
        // `skipped: "running-commands"` means a live process (or an
        // in-flight exec) blocked the rotation and the SAME sandbox was
        // returned untouched (it auto-pauses at the E2B timeout and
        // auto-resumes on the next use instead of being killed).
        const { sandbox, backedUp, restored, skipped } = await performRotation(
          apiKey,
          conversationId,
          sandboxMode,
          clientSandboxId,
        );
        return NextResponse.json({
          sandboxId: sandbox.sandboxId,
          backedUp,
          restored,
          rotated: !skipped,
          ...(skipped ? { skipped } : {}),
        });
      }

      case "restore_files": {
        // Upload a backup (from OPFS) to the sandbox. The client sends
        // { files: [{ path, content }] } and we write each file.
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        const backupFiles = (args.files as Array<{ path: string; content: string }>) ?? [];
        let restored = 0;
        for (const f of backupFiles) {
          try {
            await sandbox.files.write(f.path, f.content);
            restored++;
          } catch {
            // skip files that fail to write
          }
        }
        return NextResponse.json({ sandboxId: sandbox.sandboxId, ok: true, restored });
      }

      case "list_sandboxes": {
        // List all running sandboxes on the E2B account (via the SDK paginator).
        const paginator = Sandbox.list({ apiKey, limit: 20 });
        const page = await paginator.nextItems();
        return NextResponse.json({
          sandboxes: page.map((s) => ({
            sandboxID: s.sandboxId,
            startedAt: s.startedAt ?? new Date().toISOString(),
            state: s.state,
            templateID: s.templateId,
          })),
        });
      }

      case "reset": {
        // AI Runner Stability PRD §3.2 — a reset TERMINATES the old sandbox,
        // not just this instance's cache entry. The cached entry is killed
        // via evictCacheEntry; any OTHER still-RUNNING sandbox carrying this
        // scope's metadata (found through the exact lookup the reconnect
        // path uses) is connected + killed too, so nothing can silently
        // reconnect to the old filesystem afterwards. Durable files live in
        // Hugging Face — the next operation creates a fresh sandbox and
        // restores the workspace snapshot. Paused sandboxes are left to
        // expire (the metadata lookup only reconnects RUNNING ones now).
        const key = cacheKey(apiKey, conversationId, sandboxMode);
        const killed: string[] = [];
        const entry = evictCacheEntry(sandboxMode, key);
        if (entry) killed.push(entry.sandbox.sandboxId);
        try {
          const paginator = Sandbox.list({
            apiKey,
            limit: 20,
            query: { metadata: onyxSandboxMetadata(sandboxMode, conversationId) },
          });
          const page = await paginator.nextItems();
          for (const s of page) {
            if ((s.state as string) !== "running" || killed.includes(s.sandboxId)) continue;
            try {
              const sb = await Sandbox.connect(s.sandboxId, { apiKey });
              await sb.kill();
              killed.push(s.sandboxId);
            } catch {
              // already dead / unreachable — nothing to terminate
            }
          }
        } catch {
          // listing failed — the cached kill already happened; the metadata
          // lookup re-checks liveness on the next call anyway
        }
        for (const id of killed) dropCacheEntriesForSandbox(id);
        return NextResponse.json({ ok: true, killed });
      }

      case "restart": {
        // Kill the current cached sandbox, then create a new one immediately.
        // NO client-OPFS file restore (AI Runner Stability PRD §2 — legacy
        // E2B-side file recovery removed): the durable workspace comes from
        // the Hugging Face snapshot inside createAndCacheSandbox's
        // restore-on-create.
        const key = cacheKey(apiKey, conversationId, sandboxMode);
        evictCacheEntry(sandboxMode, key);
        // Force-create a new sandbox by bypassing the cache lookup.
        const sandbox = await createAndCacheSandbox(apiKey, conversationId, sandboxMode);
        return NextResponse.json({ ok: true, sandboxId: sandbox.sandboxId });
      }

      case "fresh_sandbox": {
        // AI Runner Stability PRD §7 — Settings → "Start a New Sandbox".
        // Terminates the ACTIVE sandboxes for this API key (cached + every
        // RUNNING Onyx-tagged sandbox discoverable by metadata), then
        // creates a fresh one whose workspace is restored from Hugging
        // Face — NEVER inherited from a killed sandbox's filesystem.
        // Failures are reported honestly: a sandbox that could not be
        // killed is listed in `pending` (termination-pending) and its
        // cache handle is dropped so it can never become the active
        // workspace writer again.
        const killed: string[] = [];
        const pending: string[] = [];
        const killOne = async (sandboxId: string) => {
          if (killed.includes(sandboxId) || pending.includes(sandboxId)) return;
          try {
            const sb = await Sandbox.connect(sandboxId, { apiKey });
            await sb.kill();
            killed.push(sandboxId);
          } catch {
            // connect/kill failed — either already dead (fine) or
            // unreachable (termination-pending; reported, not claimed)
            try {
              const probe = await Sandbox.connect(sandboxId, { apiKey });
              void probe;
              pending.push(sandboxId);
            } catch {
              killed.push(sandboxId); // unreachable twice = dead
            }
          }
        };
        // 1. every CACHED sandbox for this key (shared + separate) — the
        //    handles we hold; kill via the cached object.
        for (const [k, entry] of sharedCache.entries()) {
          if (k.startsWith(apiKey)) {
            try {
              await entry.sandbox.kill();
              killed.push(entry.sandbox.sandboxId);
            } catch {
              pending.push(entry.sandbox.sandboxId);
            }
            sharedCache.delete(k);
          }
        }
        for (const [k, entry] of separateCache.entries()) {
          if (k.startsWith(apiKey)) {
            try {
              await entry.sandbox.kill();
              killed.push(entry.sandbox.sandboxId);
            } catch {
              pending.push(entry.sandbox.sandboxId);
            }
            separateCache.delete(k);
          }
        }
        // 2. RUNNING Onyx sandboxes found by metadata (any scope) — the
        //    same discovery the reconnect path uses, so nothing is left
        //    behind that a later reconnect could resume.
        try {
          const paginator = Sandbox.list({ apiKey, limit: 50 });
          const page = await paginator.nextItems();
          for (const s of page) {
            if ((s.state as string) !== "running") continue; // paused ones expire on their own
            const m = s.metadata as Record<string, string> | string | null | undefined;
            let meta: Record<string, string> = {};
            try {
              meta = typeof m === "string" ? (JSON.parse(m) as Record<string, string>) : (m ?? {});
            } catch {
              meta = {};
            }
            if (meta["onyx-app"] !== ONYX_APP_TAG) continue; // not ours — never touch
            await killOne(s.sandboxId);
          }
        } catch {
          // listing failed — cached kills already happened; the metadata
          // lookup re-checks liveness before any reconnect anyway
        }
        for (const id of [...killed, ...pending]) dropCacheEntriesForSandbox(id);
        // 3. Fresh sandbox — createAndCacheSandbox restores the Hugging
        //    Face workspace snapshot BEFORE the sandbox is returned, so the
        //    first tool call never sees a half-restored workspace.
        const sandbox = await createAndCacheSandbox(apiKey, conversationId, sandboxMode);
        return NextResponse.json({
          ok: pending.length === 0,
          sandboxId: sandbox.sandboxId,
          killed,
          pending,
        });
      }

      case "kill_all": {
        // Kill ALL cached sandboxes for this API key (both shared + separate).
        // Used when the user switches sandbox allocation mode — the old
        // sandboxes are terminated and fresh ones are created on the next
        // operation in the new mode (durable files: Hugging Face snapshots).
        const killed: string[] = [];
        // Exact-key or key+":"+conversationId match ONLY — a plain
        // startsWith(apiKey) would also kill another user whose key merely
        // starts with this one ("abc" vs "abc123").
        const ownsCacheKey = (k: string) => k === apiKey || k.startsWith(`${apiKey}:`);
        for (const [k, entry] of sharedCache.entries()) {
          if (ownsCacheKey(k)) {
            killed.push(entry.sandbox.sandboxId);
            sharedCache.delete(k);
            void entry.sandbox.kill().catch(() => {});
          }
        }
        for (const [k, entry] of separateCache.entries()) {
          if (ownsCacheKey(k)) {
            killed.push(entry.sandbox.sandboxId);
            separateCache.delete(k);
            void entry.sandbox.kill().catch(() => {});
          }
        }
        return NextResponse.json({ ok: true, killed });
      }

      // ═══════════════════════════════════════════════════════════════════
      // EXECUTION CONTROLLER (Task 41 — Unified Execution PRD). The unified
      // lifecycle surface: background turns + scheduled occurrences run
      // through the same runner with per-execution state. See
      // src/lib/e2b/exec-controller.ts for the architecture notes.
      // ═══════════════════════════════════════════════════════════════════

      case "exec_create": {
        const execArgs = args as { executionId?: string; config: Record<string, unknown> };
        const launchOn = async (sb: Sandbox) => {
          const enrichedConfig = {
            ...(execArgs.config ?? {}),
            sandbox_id: sb.sandboxId,
          };
          const created = await execCreate(sb, {
            executionId: execArgs.executionId,
            config: enrichedConfig,
          });
          const createdExecId = String(created.executionId ?? execArgs.executionId ?? "");
          if (createdExecId) {
            try {
              globalExecCheckpointMirror.saveInitialRun({
                executionId: createdExecId,
                conversationId,
                sandboxMode,
                sandboxId: sb.sandboxId,
                runConfig: enrichedConfig,
                meta: {
                  exec_id: createdExecId,
                  sandbox_id: sb.sandboxId,
                  conversation_id: conversationId ?? "",
                  state: created.queued ? "queued" : "starting",
                  created_at: Date.now(),
                  updated_at: Date.now(),
                },
              });
            } catch {
              // best-effort mirror — never blocks execution launch
            }
          }
          return created;
        };
        try {
          const sandbox = await getSandbox(
            apiKey,
            conversationId,
            sandboxMode,
            clientSandboxId,
            body.forceFreshSandbox === true,
          );
          return NextResponse.json(await launchOn(sandbox));
        } catch (e) {
          if (!isDeadSandboxError(e)) throw e;
          console.warn(
            `[sandbox] exec_create: dead sandbox handle (${e instanceof Error ? e.message : String(e)}) — dropping entry and retrying on a fresh sandbox`,
          );
          getCache(sandboxMode).delete(cacheKey(apiKey, conversationId, sandboxMode));
          const fresh = await createAndCacheSandbox(apiKey, conversationId, sandboxMode);
          return NextResponse.json(await launchOn(fresh));
        }
      }

      case "exec_get": {
        // NON-CREATING: an execution query must never mint a sandbox.
        const execId = String(args.executionId ?? "");
        const sandbox = await resolveExistingSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        if (!sandbox) {
          return NextResponse.json({
            executionId: execId,
            notFound: true,
            noSandbox: true,
            canRecover: execId ? globalExecCheckpointMirror.hasRecoverableBundle(execId) : false,
            mirroredSummary: execId ? globalExecCheckpointMirror.getSanitizedSummary(execId) : null,
          });
        }
        const result = await execGet(
          sandbox,
          args as { executionId: string; includeHistory?: boolean },
        );
        if (execId && !result.notFound) {
          void globalExecCheckpointMirror.syncFromSandbox(sandbox, execId).catch(() => {});
        }
        return NextResponse.json({
          ...result,
          sandboxId: sandbox.sandboxId,
          canRecover: execId ? globalExecCheckpointMirror.hasRecoverableBundle(execId) : false,
        });
      }

      case "exec_events": {
        const execId = String(args.executionId ?? "");
        const sandbox = await resolveExistingSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        if (!sandbox) {
          return NextResponse.json({
            executionId: execId,
            events: [],
            cursor: -1,
            noSandbox: true,
            canRecover: execId ? globalExecCheckpointMirror.hasRecoverableBundle(execId) : false,
            terminal: false,
          });
        }
        const result = await execEvents(sandbox, args as { executionId: string; after?: number });
        if (execId) {
          void globalExecCheckpointMirror.syncFromSandbox(sandbox, execId).catch(() => {});
        }
        return NextResponse.json(result);
      }

      case "exec_recover": {
        const execId = String(args.executionId ?? "");
        const lastSandboxId =
          typeof args.lastSandboxId === "string" && args.lastSandboxId.trim()
            ? args.lastSandboxId.trim()
            : clientSandboxId ?? null;
        const recovery = await recoverExecutionInE2B({
          executionId: execId,
          lastSandboxId,
          conversationId,
          sandboxMode,
          fallbackRunConfig:
            args.fallbackRunConfig && typeof args.fallbackRunConfig === "object"
              ? (args.fallbackRunConfig as Record<string, unknown>)
              : null,
          maxRecoveryAttempts:
            typeof args.maxRecoveryAttempts === "number" ? args.maxRecoveryAttempts : undefined,
          connectSandbox: async (sid: string) => {
            try {
              const sb = await Sandbox.connect(sid, { apiKey });
              const key = cacheKey(apiKey, conversationId, sandboxMode);
              getCache(sandboxMode).set(key, {
                sandbox: sb,
                apiKey,
                createdAt: Date.now(),
                key,
                verifiedAliveAt: Date.now(),
              });
              return sb;
            } catch {
              return null;
            }
          },
          createReplacementSandbox: async () => {
            getCache(sandboxMode).delete(cacheKey(apiKey, conversationId, sandboxMode));
            return await createAndCacheSandbox(apiKey, conversationId, sandboxMode);
          },
        });
        return NextResponse.json(recovery);
      }

      case "exec_diagnostics": {
        const execId = String(args.executionId ?? "");
        return NextResponse.json({
          executionId: execId,
          summary: execId ? globalExecCheckpointMirror.getSanitizedSummary(execId) : null,
          diagnostics: execId ? globalExecutionDiagnostics.list(execId) : [],
        });
      }

      case "exec_cancel": {
        const execId = String(args.executionId ?? "");
        const sandbox = await resolveExistingSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        if (execId) {
          globalExecCheckpointMirror.markUserCancelled(execId, sandbox?.sandboxId ?? clientSandboxId ?? null);
        }
        if (!sandbox) {
          return NextResponse.json({ executionId: execId, cancelled: true, noSandbox: true });
        }
        const result = await execCancel(sandbox, args as { executionId: string; force?: boolean });
        return NextResponse.json(result);
      }

      // EXEC PAUSE/RESUME REMOVED (AI Runner Stability PRD §2/§5): pausing
      // a run froze the whole sandbox VM inside E2B (legacy persistence).
      // A user-paused logical task now simply lands its last committed
      // state — the exec lane's checkpoint mirror + HF snapshots make any
      // later continuation resume from the last committed point on a fresh
      // sandbox via exec_recover.

      case "backup_snapshot": {
        const sandbox = await resolveExistingSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        if (!sandbox) {
          return NextResponse.json({
            ok: false,
            configured: Boolean(resolveConfiguredBackupAdapter()),
            error: "No active sandbox found to back up.",
            noSandbox: true,
          });
        }
        const workspaceKey = sanitizeWorkspaceKey(
          typeof args.workspaceKey === "string" && args.workspaceKey.trim()
            ? args.workspaceKey
            : sandboxMode === "separate" && conversationId
              ? `conv_${conversationId}`
              : "shared_workspace",
        );
        const trigger: BackupTrigger =
          args.trigger === "checkpoint" ||
          args.trigger === "pre_pause" ||
          args.trigger === "pre_rotate" ||
          args.trigger === "pre_reset" ||
          args.trigger === "periodic" ||
          args.trigger === "post_job"
            ? args.trigger
            : "manual";
        const result = await backupSandboxWorkspace(sandbox, workspaceKey, trigger, undefined, {
          // Wipe-guard escape hatch (explicit deliberate wipe only).
          allowEmpty: args.allowEmpty === true,
        });
        if (result.ok) {
          // Throttled snapshot recycling after a successful push.
          try {
            scheduleSnapshotGcIfDue(resolveConfiguredBackupAdapter(), workspaceKey);
          } catch {
            // best-effort
          }
        }
        if (typeof args.reason === "string" && args.reason.trim()) {
          console.log(`[backup_snapshot] ${workspaceKey} (${trigger}): ${args.reason.trim().slice(0, 200)}`);
        }
        return NextResponse.json(result);
      }

      case "backup_status": {
        const workspaceKey = sanitizeWorkspaceKey(
          typeof args.workspaceKey === "string" && args.workspaceKey.trim()
            ? args.workspaceKey
            : sandboxMode === "separate" && conversationId
              ? `conv_${conversationId}`
              : "shared_workspace",
        );
        const status = await getBackupStatus({
          adapter: resolveConfiguredBackupAdapter(),
          workspaceKey,
        });
        return NextResponse.json(status);
      }

      case "backup_restore": {
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        const workspaceKey = sanitizeWorkspaceKey(
          typeof args.workspaceKey === "string" && args.workspaceKey.trim()
            ? args.workspaceKey
            : sandboxMode === "separate" && conversationId
              ? `conv_${conversationId}`
              : "shared_workspace",
        );
        const result = await restoreSandboxWorkspace(sandbox, workspaceKey, {
          snapshotId: typeof args.snapshotId === "string" ? args.snapshotId : null,
          forceOverwrite: args.forceOverwrite === true,
        });
        return NextResponse.json({
          sandboxId: sandbox.sandboxId,
          ...result,
        });
      }

      case "exec_operations": {
        // NON-CREATING (like exec_get): the inspector must never mint a sandbox.
        const sandbox = await resolveExistingSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        if (!sandbox) {
          return NextResponse.json({ executionId: args.executionId, operations: [], count: 0, notFound: true, noSandbox: true });
        }
        const result = await execOperations(sandbox, args as { executionId: string });
        return NextResponse.json(result);
      }

      case "exec_list": {
        const sandbox = await resolveExistingSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        if (!sandbox) {
          return NextResponse.json({ executions: [], noSandbox: true });
        }
        const result = await execList(sandbox, args as { conversationId?: string; limit?: number });
        return NextResponse.json(result);
      }

      // ═══════════════════════════════════════════════════════════════════
      // SCHEDULER (Task 41): registry-driven durable scheduling inside the
      // sandbox; the daemon fires while the app is closed. See
      // src/lib/e2b/sched-daemon.ts.
      // ═══════════════════════════════════════════════════════════════════

      case "sched_register": {
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        const result = await schedRegister(sandbox, args as { task: Record<string, unknown> });
        return NextResponse.json(result);
      }

      case "sched_list": {
        const sandbox = await resolveExistingSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        if (!sandbox) {
          return NextResponse.json({ ok: false, tasks: [], noSandbox: true });
        }
        const result = await schedList(sandbox, args as { includeQueue?: boolean });
        return NextResponse.json(result);
      }

      case "sched_update":
      case "sched_pause":
      case "sched_resume": {
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        const result =
          action === "sched_pause"
            ? await schedPause(sandbox, args as { id: string })
            : action === "sched_resume"
              ? await schedResume(sandbox, args as { id: string })
              : await schedUpdate(sandbox, args as { id: string; fields: Record<string, unknown> });
        return NextResponse.json(result);
      }

      case "sched_delete": {
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        const result = await schedDelete(sandbox, args as { id: string });
        return NextResponse.json(result);
      }

      case "sched_queue": {
        const sandbox = await resolveExistingSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        if (!sandbox) {
          return NextResponse.json({ rows: [], noSandbox: true });
        }
        const result = await schedQueue(sandbox, args as { state?: string });
        return NextResponse.json(result);
      }

      case "sched_run_now": {
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        const result = await schedRunNow(sandbox, args as { id: string });
        return NextResponse.json(result);
      }

      case "sched_inbox": {
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        const result = await schedInbox(
          sandbox,
          args as { taskId: string; messages: { client_id?: string; content: string; ts?: number }[] },
        );
        return NextResponse.json(result);
      }

      case "sched_history": {
        const sandbox = await resolveExistingSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        if (!sandbox) {
          return NextResponse.json({ ok: false, runs: [], noSandbox: true });
        }
        const result = await schedHistory(sandbox, args as { taskId?: string; limit?: number });
        return NextResponse.json(result);
      }

      case "sched_task_chat": {
        const sandbox = await resolveExistingSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        if (!sandbox) {
          return NextResponse.json({ ok: false, messages: [], noSandbox: true });
        }
        const result = await schedTaskChat(sandbox, args as { taskId: string });
        return NextResponse.json(result);
      }

      case "sched_tick": {
        // THE EXTERNAL HEARTBEAT: the app while open, a Vercel/GitHub cron,
        // or any 1-minute external pinger. Idempotent + duplicate-proof.
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        const result = await schedTick(sandbox, args as { action?: string });
        return NextResponse.json(result);
      }

      case "test_backup": {
        // Settings → API Keys → Hugging Face "Test": verifies the BYOK
        // token (whoami) and that the dataset repo exists — creating it as
        // a PRIVATE repo when missing. Falls back to server env creds when
        // the client sent none. The token itself is never logged or
        // returned.
        const creds = parseBackupCreds({
          hfToken: (args.hfToken as string) ?? body.hfToken,
          hfRepo: (args.hfRepo as string) ?? body.hfRepo,
        });
        const token = creds.hfToken ?? process.env.WORKSPACE_BACKUP_HF_TOKEN?.trim();
        const repo = creds.hfRepo ?? process.env.WORKSPACE_BACKUP_HF_REPO?.trim();
        if (!token || !repo) {
          return NextResponse.json({
            ok: false,
            error: "No backup credentials set — add a Hugging Face token and repo in Settings → API Keys.",
          });
        }
        const verified = await verifyHuggingFaceBackupAccess({ token, repo });
        return NextResponse.json(verified);
      }

      case "backup_list": {
        // Settings → API Keys → Hugging Face status block: what is
        // ACTUALLY in the snapshot store right now (unconfigured / empty /
        // active with the latest snapshot per workspace). BYOK creds ride
        // the request (parseBackupCreds + ALS) and override server env.
        const adapter = resolveConfiguredBackupAdapter();
        const listing = await listWorkspaceSnapshots(adapter);
        return NextResponse.json(listing);
      }

      default:
        return NextResponse.json(
          { error: `Unknown action: ${action}` },
          { status: 400 },
        );
    }
    });
    // Every completed mutating job ends in a durable snapshot (PRD §7.1).
    schedulePostJobCheckpoint({
      action,
      creds: backupCreds,
      apiKey,
      conversationId,
      mode: sandboxMode,
      clientSandboxId,
    });
    return response;
  } catch (e) {
    // Log the FULL detail server-side; return a GENERIC message — raw
    // e.message can leak sandbox paths, upstream provider text and config
    // values, and the old /invalid/i → 401 mapping mis-filed any error
    // containing the word "invalid" (e.g. "Invalid path") as auth.
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[sandbox] action=${action} failed:`, msg);
    const status =
      /E2B_API_KEY|api key|unauthorized|forbidden/i.test(msg) || (e as { status?: number }).status === 401
        ? 401
        : 500;
    return NextResponse.json(
      { error: status === 401 ? "Sandbox request rejected (invalid API key)." : "Sandbox request failed." },
      { status },
    );
  }
}
