/**
 * YANDEX SCRAPER — PER-SANDBOX SELF-HOSTED SEARCH SERVER (PRD "Replace DDG
 * with Yandex", 2026-12-22).
 *
 * Every acquired E2B sandbox runs its OWN instance of our yandex-scraper
 * fork (github.com/AkshayCoder48/yandex-scraper — forked from
 * omkarcloud/yandex-scraper, MIT, upstream commit 002ace6) serving the five
 * endpoints on http://127.0.0.1:8000:
 *
 *   GET /search                web results (+ knowledge panel, places, inline media)
 *   GET /search/suggestions    as-you-type suggestions
 *   GET /images/search         image search
 *   GET /images/reverse-search reverse image search (image=<direct public link>)
 *   GET /videos/search         video search
 *   GET /health                {"status":"ok",…} (readiness probe)
 *
 * WHY IN-SANDBOX: Yandex serves its images/videos endpoints a challenge
 * page to datacenter egress IPs (live-verified 2026-12-22: this very host
 * got HTTP 502 HTML on /images/search + /videos/search while the SAME
 * server answered 200 with 30 images + 17 videos from an E2B sandbox IP;
 * /search + /search/suggestions answered from both). The E2B sandbox is
 * the app's own always-fresh cloud machine — exactly the egress Yandex
 * serves.
 *
 * LIFECYCLE (one isolated server per sandbox — no cross-sandbox sharing):
 *   1. The sandbox route fires warmYandexServerInBackground(sandbox) right
 *      after a sandbox is created (fire-and-forget — the sandbox returns to
 *      the caller instantly; the server warms while the user chats).
 *   2. The search path calls ensureYandexServer() — a bounded (default 12s)
 *      readiness await on the SAME warm-up promise. Not ready in budget →
 *      the provider chain falls to Miklium/DDG; the warm-up keeps running
 *      and later calls find it healthy. Nothing blocks on the server.
 *   3. Crash recovery: a search that hits a dead server re-runs the
 *      bootstrap (bounded, cooldown-guarded) once, then retries the call.
 *   4. Sandbox death (timeout/kill): the server dies with it; a fresh
 *      sandbox re-warms via step 1. Nothing stale survives — /tmp install
 *      + process live and die with the sandbox.
 *
 * DEPENDENCY MATH: the fork needs bottle, cheroot, pillow, curl_cffi
 * (>=0.16,<0.17), marshmallow, requests. The operator's E2B_TEMPLATE_ID
 * template pre-installs them (dep check passes in ~0.2s); the DEFAULT
 * code-interpreter template does not, so the bootstrap pip-installs into
 * /tmp/yandex-deps (NOT ~/.local — pip user-site would bloat every
 * workspace snapshot; /tmp is outside the backed-up tree entirely).
 *
 * HONESTY: this module reports real probe/exec outcomes. It never
 * fabricates a healthy state, and every failure carries a machine-readable
 * reason that the provider chain surfaces (never silently dropped).
 */

// ---------------------------------------------------------------------------
// Constants — the deployment contract (pinned + testable)
// ---------------------------------------------------------------------------

/** Port the scraper listens on inside every sandbox (run.py binds 0.0.0.0). */
export const YANDEX_SERVER_PORT = 8000;

/** The address the AI tool runtime calls — INSIDE the sandbox, loopback. */
export const YANDEX_BASE_URL = `http://127.0.0.1:${YANDEX_SERVER_PORT}`;

/** Our fork (AkshayCoder48/yandex-scraper, MIT, upstream 002ace6 intact). */
export const YANDEX_FORK_URL = "https://github.com/AkshayCoder48/yandex-scraper";

/** Install location — /tmp (outside /home/user: never snapshotted, never
 *  listed for the AI, never pushed; dies with the sandbox — correct). */
export const YANDEX_DIR = "/tmp/yandex-scraper";
export const YANDEX_DEPS_DIR = "/tmp/yandex-deps";

/** The exact endpoint paths (verified live 2026-12-22 against the fork). */
export const YANDEX_ENDPOINTS = {
  web: "/search",
  suggestions: "/search/suggestions",
  images: "/images/search",
  reverse_image: "/images/reverse-search",
  videos: "/videos/search",
  health: "/health",
} as const;

/** Runtime deps (subset of the fork's requirements.txt — pytest excluded:
 *  never installed into a serving sandbox). curl_cffi <0.17 is the fork's
 *  pin (0.17.0's TLS handshake is reset by some ISPs — upstream note). */
const YANDEX_PIP_DEPS = [
  "bottle",
  "cheroot",
  "pillow",
  "curl_cffi>=0.16,<0.17",
  "marshmallow",
  "requests",
] as const;

// ---------------------------------------------------------------------------
// Shell snippets — shared verbatim by BOTH drivers (SDK-direct warm-up and
// the HTTP /api/sandbox path). Pure string builders, unit-tested.
// ---------------------------------------------------------------------------

/**
 * Idempotent bootstrap PREP (no server start): clone the fork if missing,
 * then pip-install the runtime deps ONLY when the import probe fails.
 * Runs as a foreground exec — returns when the sandbox can start the
 * server. Everything is keyed on fixed paths; no caller-controlled text
 * appears anywhere in the command (injection-safe by construction).
 */
export function buildYandexPrepCommand(): string {
  return [
    `set -e`,
    `if [ ! -f ${YANDEX_DIR}/run.py ]; then`,
    `  git clone --depth 1 --quiet ${YANDEX_FORK_URL} ${YANDEX_DIR}`,
    `fi`,
    `if ! python3 -c "import bottle, cheroot, curl_cffi, marshmallow, PIL, requests" >/dev/null 2>&1; then`,
    // Each dep SINGLE-QUOTED: the curl_cffi pin contains '>' and '<' — unquoted,
    // bash reads them as redirections (`0.17: No such file or directory`,
    // found live 2026-12-22). Fixed literals only; no caller input here.
    `  python3 -m pip install -q --no-input --target ${YANDEX_DEPS_DIR} ${YANDEX_PIP_DEPS.map((d) => `'${d}'`).join(" ")}`,
    `fi`,
    `echo PREP_OK`,
  ].join("\n");
}

/**
 * The PERSISTENT server start command — must run as a MANAGED BACKGROUND
 * process (SDK `background: true`). A plain `nohup … &` inside a foreground
 * exec gets SIGTERM'd when the exec's process group is reaped (verified
 * live 2026-12-22); the SDK-supervised background process survives for the
 * sandbox's lifetime and dies with it.
 *
 * Background execs get a MINIMAL environment (PATH may lack /usr/local/bin
 * — the python3 that has the deps) — hence the explicit PATH export.
 * PYTHONPATH picks up the /tmp/yandex-deps install when it exists (default
 * template); on the operator template the imports already resolve.
 */
export function buildYandexServerCommand(): string {
  return [
    `export PATH=/usr/local/bin:/usr/bin:/bin`,
    `if [ -d ${YANDEX_DEPS_DIR} ]; then export PYTHONPATH=${YANDEX_DEPS_DIR}:$PYTHONPATH; fi`,
    `cd ${YANDEX_DIR} && exec python3 run.py > ${YANDEX_DIR}/server.log 2>&1`,
  ].join("\n");
}

/**
 * The in-sandbox fetch script (stdlib-only Python — no curl dependency, no
 * quoting surface): GET http://127.0.0.1:8000$PATH (base64-transported via
 * YX_PATH) and print ONE JSON line:
 *   {"status": <http code>, "body": "<raw body>", "error"?: "…"}
 * status 0 = transport failure (server down / refused / timeout). The body
 * rides as a STRING (the caller JSON.parses it) — no re-encoding drift.
 */
const YANDEX_FETCH_SCRIPT = `import base64, json, os, sys, urllib.error, urllib.request

try:
    path = base64.b64decode(os.environ.get("YX_PATH", "")).decode("utf-8", "replace")
    limit = max(3, min(90, int(os.environ.get("YX_TIMEOUT", "70"))))
except Exception:
    print(json.dumps({"status": 0, "error": "bad-env"}))
    sys.exit(0)

url = ${JSON.stringify(YANDEX_BASE_URL)} + path
req = urllib.request.Request(url, headers={"Accept": "application/json"})
try:
    with urllib.request.urlopen(req, timeout=limit) as r:
        body = r.read().decode("utf-8", "replace")
        print(json.dumps({"status": r.status, "body": body}))
except urllib.error.HTTPError as e:
    try:
        body = e.read().decode("utf-8", "replace")
    except Exception:
        body = ""
    print(json.dumps({"status": e.code, "body": body[:4000]}))
except Exception as e:
    print(json.dumps({"status": 0, "error": repr(e)[:160]}))
sys.exit(0)`;

/**
 * Build the health-probe command: `YX_PATH=<b64 of /health> YX_TIMEOUT=3`
 * + the fetch script (a heredoc with a QUOTED delimiter so the shell never
 * expands the Python body).
 */
export function buildYandexProbeCommand(timeoutSeconds = 3): string {
  const b64 = Buffer.from(YANDEX_ENDPOINTS.health, "utf8").toString("base64");
  return [
    `YX_PATH='${b64}' YX_TIMEOUT='${timeoutSeconds}' python3 - <<'YXPY'`,
    YANDEX_FETCH_SCRIPT,
    `YXPY`,
  ].join("\n");
}

/**
 * Build the search-call command for an endpoint path + already-encoded
 * querystring (URLSearchParams.toString() — the values themselves are
 * URL-encoded exactly once; base64 transport keeps the shell out of it).
 */
export function buildYandexCallCommand(pathAndQuery: string, timeoutSeconds = 70): string {
  if (!pathAndQuery.startsWith("/")) {
    throw new Error("buildYandexCallCommand: path must start with /");
  }
  const b64 = Buffer.from(pathAndQuery, "utf8").toString("base64");
  return [
    `YX_PATH='${b64}' YX_TIMEOUT='${timeoutSeconds}' python3 - <<'YXPY'`,
    YANDEX_FETCH_SCRIPT,
    `YXPY`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Sandbox exec transports (two shapes, one contract)
// ---------------------------------------------------------------------------

/** What both drivers need to run commands in the sandbox. */
export interface SandboxExecTarget {
  /** Run a FOREGROUND command; resolves stdout/exit code. */
  run(command: string, timeoutSeconds: number): Promise<{ stdout: string; exitCode: number; error?: string }>;
  /** Start a MANAGED BACKGROUND process (SDK background:true — survives
   *  past the call, dies with the sandbox). */
  runBackground(command: string, timeoutSeconds: number): Promise<{ ok: boolean; error?: string }>;
  /** The sandbox id (for cache invalidation when the sandbox changes). */
  sandboxId: string;
}

/** One probe result: the raw parsed line of the fetch script. */
export interface YandexFetchLine {
  status: number;
  body?: string;
  error?: string;
}

/** Parse the fetch script's stdout into a probe result. Never throws. */
export function parseYandexFetchLine(stdout: string): YandexFetchLine | null {
  const trimmed = (stdout ?? "").trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as YandexFetchLine;
    if (typeof parsed.status !== "number") return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Run one fetch-script command against the sandbox (health or search). */
export async function execYandexFetch(
  target: SandboxExecTarget,
  command: string,
  timeoutSeconds: number,
): Promise<YandexFetchLine | null> {
  const res = await target.run(command, timeoutSeconds);
  if (res.exitCode !== 0) {
    return { status: 0, error: `exec-exit-${res.exitCode}` };
  }
  return parseYandexFetchLine(res.stdout);
}

// ---------------------------------------------------------------------------
// Warm-up / ensure — the startup manager (per sandbox, cached, bounded)
// ---------------------------------------------------------------------------

/** Outcome of a warm-up/ensure attempt. Honest by construction. */
export interface YandexEnsureResult {
  ok: boolean;
  sandboxId: string;
  /** "healthy" | "already-healthy" on success; a machine-readable reason on failure. */
  reason: string;
  /** How long the ensure took (ms) — observability (PRD §11). */
  durationMs: number;
}

/** Per-sandbox warm state (module cache; serverless instances hold their
 *  own — invalidated the moment a probe reports a different sandboxId). */
interface WarmState {
  sandboxId: string;
  /** In-flight warm-up promise (both the route hook and searches await it). */
  warming: Promise<YandexEnsureResult> | null;
  /** Last time a warm-up FAILED — cooldown guards the retry cadence. */
  lastFailureAt: number;
  lastFailureReason: string;
}

/** Module-level warm-state cache (mirrors the sandbox route's own caches). */
const warmStates = new Map<string, WarmState>();

/** Never re-attempt a full bootstrap more often than this (bounded retries). */
const BOOTSTRAP_COOLDOWN_MS = 60_000;

/**
 * THE STARTUP MANAGER. Brings the yandex server up inside one sandbox:
 *   1. health probe (fast path — warm server answers in one ~300ms exec)
 *   2. prep exec (clone if missing + pip install only when needed)
 *   3. background server start (SDK-supervised)
 *   4. health poll until 200 (bounded)
 * Cooldown-guarded: a sandbox that just failed a bootstrap does not get
 * hammered (one retry per minute); concurrent callers share ONE promise.
 * The warm-up is NEVER undone on timeout — step callers decide what to do.
 */
export async function ensureYandexServer(
  cacheKey: string,
  target: SandboxExecTarget,
  opts: { pollMs?: number; pollBudgetMs?: number } = {},
): Promise<YandexEnsureResult> {
  const started = Date.now();
  const pollBudget = Math.min(Math.max(opts.pollBudgetMs ?? 25_000, 0), 60_000);
  const probe = () => execYandexFetch(target, buildYandexProbeCommand(), 12);

  // Different sandbox behind this cache key → drop all prior state.
  const prior = warmStates.get(cacheKey);
  if (prior && prior.sandboxId !== target.sandboxId) {
    warmStates.delete(cacheKey);
  }
  const state =
    warmStates.get(cacheKey) ?? { sandboxId: target.sandboxId, warming: null, lastFailureAt: 0, lastFailureReason: "" };

  // An in-flight warm-up owns the work — join it (deduped).
  if (state.warming) return state.warming;

  // Cooldown: a bootstrap that just failed must not retry-spin.
  if (state.lastFailureAt && Date.now() - state.lastFailureAt < BOOTSTRAP_COOLDOWN_MS) {
    return {
      ok: false,
      sandboxId: target.sandboxId,
      reason: `cooldown:${state.lastFailureReason}`,
      durationMs: Date.now() - started,
    };
  }

  const warm = (async (): Promise<YandexEnsureResult> => {
    // 1) fast path — already healthy?
    const before = await probe();
    if (before?.status === 200) {
      return { ok: true, sandboxId: target.sandboxId, reason: "already-healthy", durationMs: Date.now() - started };
    }

    // 2) prep (clone + conditional pip install). Budget: the exec timeout
    //    covers it; failure → honest reason, no retry here (cooldown will).
    const prep = await target.run(buildYandexPrepCommand(), 200);
    if (!prep.stdout.includes("PREP_OK") || prep.exitCode !== 0) {
      return { ok: false, sandboxId: target.sandboxId, reason: `prep-failed:${prep.error ?? `exit-${prep.exitCode}`}`, durationMs: Date.now() - started };
    }

    // 3) persistent start (managed background).
    const bg = await target.runBackground(buildYandexServerCommand(), 60 * 60);
    if (!bg.ok) {
      return { ok: false, sandboxId: target.sandboxId, reason: `start-failed:${bg.error ?? "unknown"}`, durationMs: Date.now() - started };
    }

    // 4) health poll until ready (bounded).
    const deadline = Date.now() + pollBudget;
    while (Date.now() < deadline) {
      const p = await probe();
      if (p?.status === 200) {
        return { ok: true, sandboxId: target.sandboxId, reason: "healthy", durationMs: Date.now() - started };
      }
      await new Promise((r) => setTimeout(r, 1_200));
    }
    return { ok: false, sandboxId: target.sandboxId, reason: "health-poll-timeout", durationMs: Date.now() - started };
  })();

  state.warming = warm;
  warmStates.set(cacheKey, state);
  try {
    const result = await warm;
    if (!result.ok) {
      state.lastFailureAt = Date.now();
      state.lastFailureReason = result.reason;
    }
    return result;
  } finally {
    state.warming = null;
  }
}

/**
 * Await the warm-up with a BUDGET (the search path must not stall on a
 * slow bootstrap): resolves true/false. A cold-start bootstrap on the
 * default template takes ~5s (clone 1s + pip 3s + poll) — well inside the
 * default 12s budget; the operator template skips pip entirely.
 */
export async function awaitYandexReady(
  cacheKey: string,
  target: SandboxExecTarget,
  budgetMs = 12_000,
  pollBudgetMs?: number,
): Promise<boolean> {
  const started = Date.now();
  const ensure = ensureYandexServer(cacheKey, target, pollBudgetMs ? { pollBudgetMs } : undefined);
  const timeout = new Promise<YandexEnsureResult>((resolve) =>
    setTimeout(() => resolve({ ok: false, sandboxId: target.sandboxId, reason: "budget-timeout", durationMs: budgetMs }), budgetMs),
  );
  const result = await Promise.race([ensure, timeout]);
  // Budget expiry does NOT cancel the bootstrap (it keeps warming; the
  // state cache holds the in-flight promise). Only failure marks it.
  if (!result.ok && result.reason !== "budget-timeout" && result.reason !== "cooldown:health-poll-timeout") {
    // already recorded inside ensureYandexServer
  }
  void started;
  return result.ok;
}

/** Test hook: clear the warm-state cache. */
export function __resetYandexWarmCacheForTests(): void {
  warmStates.clear();
}

/** Drop a cache entry whose sandbox is gone (called with the fresh id). */
export function invalidateYandexWarmState(cacheKey: string, newSandboxId?: string): void {
  if (newSandboxId) {
    const prior = warmStates.get(cacheKey);
    if (prior && prior.sandboxId !== newSandboxId) warmStates.delete(cacheKey);
  } else {
    warmStates.delete(cacheKey);
  }
}

// ---------------------------------------------------------------------------
// Driver 1 — SDK-direct (the sandbox route's warm-up hook)
// ---------------------------------------------------------------------------

/**
 * SDK-direct exec target: runs commands on a LIVE Sandbox object (the
 * route just created/reused it — no HTTP self-call needed).
 */
export function sdkExecTarget(sandbox: {
  sandboxId: string;
  commands: {
    run: (
      command: string,
      opts: { cwd?: string; timeoutMs?: number; background?: boolean },
    ) => Promise<{ stdout?: string; stderr?: string; exitCode?: number }>;
  };
}): SandboxExecTarget {
  return {
    sandboxId: sandbox.sandboxId,
    async run(command, timeoutSeconds) {
      try {
        const res = await sandbox.commands.run(command, { timeoutMs: timeoutSeconds * 1000 });
        return { stdout: res.stdout ?? "", exitCode: res.exitCode ?? 0 };
      } catch (err) {
        // E2B SDK v2 throws CommandExitError on non-zero exits — a real
        // command result, not a sandbox failure. The payload rides on the
        // error DIRECTLY and (older builds) nested under .result — capture
        // both shapes (the same discipline the sandbox route uses).
        const e = err as {
          exitCode?: unknown;
          stdout?: unknown;
          stderr?: unknown;
          result?: { exitCode?: unknown; stdout?: unknown; stderr?: unknown };
        };
        const exitCode =
          typeof e.exitCode === "number" ? e.exitCode
          : typeof e.result?.exitCode === "number" ? e.result.exitCode
          : -1;
        const stdout =
          typeof e.stdout === "string" ? e.stdout
          : typeof e.result?.stdout === "string" ? e.result.stdout
          : "";
        const stderr =
          typeof e.stderr === "string" ? e.stderr
          : typeof e.result?.stderr === "string" ? e.result.stderr
          : "";
        if (exitCode >= 0) {
          return { stdout, exitCode, error: stderr || undefined };
        }
        return { stdout, exitCode: -1, error: stderr || (err instanceof Error ? err.message : String(err)) };
      }
    },
    async runBackground(command, timeoutSeconds) {
      try {
        await sandbox.commands.run(command, { background: true, timeoutMs: timeoutSeconds * 1000 });
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

/**
 * THE SANDBOX-ROUTE HOOK — fire-and-forget warm-up for every freshly
 * created/reused sandbox (PRD §3: every sandbox gets its own server, no
 * manual startup, no blocking). Fire-and-forget: the sandbox returns to
 * the caller immediately; searches later await the SAME warm promise
 * through the ensure cache. Failures are logged (never swallowed) and
 * cooldown-guarded — the next search retries with a bounded budget.
 */
export function warmYandexServerInBackground(
  sandbox: Parameters<typeof sdkExecTarget>[0],
  cacheKey: string,
): void {
  const target = sdkExecTarget(sandbox);
  void ensureYandexServer(cacheKey, target, { pollBudgetMs: 25_000 })
    .then((result) => {
      if (result.ok) {
        console.log(`[yandex] server ready in sandbox ${result.sandboxId} (${result.reason}, ${result.durationMs}ms)`);
      } else {
        console.warn(`[yandex] warm-up failed in sandbox ${result.sandboxId}: ${result.reason} (${result.durationMs}ms) — search falls back to Miklium/DDG`);
      }
    })
    .catch((err) => {
      console.warn(`[yandex] warm-up crashed in sandbox ${sandbox.sandboxId}:`, err instanceof Error ? err.message : err);
    });
}

// ---------------------------------------------------------------------------
// Driver 2 — HTTP self-call to /api/sandbox (the search route's path —
// mirrors ddg-e2b.ts: server modules never import the E2B SDK directly)
// ---------------------------------------------------------------------------

/** Options for the HTTP driver (the /api/sandbox POST). */
export interface HttpSandboxEgressOptions {
  /** This deployment's absolute origin (APP_URL or the request's origin). */
  origin: string;
  /** E2B API key: the caller's BYOK key or the (gated) server key. */
  apiKey: string;
}

interface SandboxExecResponse {
  sandboxId?: string | null;
  stdout?: string;
  stderr?: string;
  exit_code?: number;
  error?: string;
  background?: boolean;
}

async function postSandboxExec(
  opts: HttpSandboxEgressOptions,
  body: { command: string; timeout: number; background?: boolean },
): Promise<SandboxExecResponse> {
  const res = await fetch(new URL("/api/sandbox", opts.origin).toString(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      apiKey: opts.apiKey,
      action: "exec",
      args: { command: body.command, timeout: body.timeout, ...(body.background ? { background: true } : {}) },
      sandboxMode: "shared",
    }),
    signal: AbortSignal.timeout((body.timeout + 15) * 1000),
  });
  if (!res.ok) {
    throw new Error(`E2B sandbox call HTTP ${res.status}`);
  }
  return (await res.json().catch(() => ({}))) as SandboxExecResponse;
}

/**
 * HTTP exec target: runs commands through the app's own /api/sandbox
 * route (shared-sandbox mode — the same sandbox the chat's code-execution
 * tools use, exactly like the ddg-e2b.ts leg it replaces).
 *
 * The warm-state cache invalidates itself the moment an exec response
 * reports a DIFFERENT sandboxId (sandbox died + was replaced) — no stale
 * server references survive a sandbox rotation (PRD §10.D).
 */
export function httpSandboxTarget(opts: HttpSandboxEgressOptions): SandboxExecTarget {
  let lastSandboxId = "";
  const cacheKey = `yandex|${opts.origin}|${Buffer.from(opts.apiKey).toString("base64").slice(0, 24)}`;
  const target: SandboxExecTarget = {
    get sandboxId() {
      return lastSandboxId || "http-shared-sandbox";
    },
    async run(command, timeoutSeconds) {
      try {
        const res = await postSandboxExec(opts, { command, timeout: Math.min(timeoutSeconds, 600) });
        if (res.sandboxId && res.sandboxId !== lastSandboxId) {
          invalidateYandexWarmState(cacheKey, res.sandboxId);
          lastSandboxId = res.sandboxId;
        }
        if (typeof res.error === "string" && res.error) {
          return { stdout: "", exitCode: -1, error: res.error.slice(0, 120) };
        }
        return { stdout: res.stdout ?? "", exitCode: res.exit_code ?? 0, error: res.stderr || undefined };
      } catch (err) {
        return { stdout: "", exitCode: -1, error: err instanceof Error ? err.message.slice(0, 120) : "http-failed" };
      }
    },
    async runBackground(command, timeoutSeconds) {
      try {
        const res = await postSandboxExec(opts, { command, timeout: Math.min(timeoutSeconds, 600), background: true });
        if (res.background === true && !res.error) return { ok: true };
        return { ok: false, error: (res.error ?? "background-start-refused").slice(0, 120) };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message.slice(0, 120) : "http-failed" };
      }
    },
  };
  return target;
}

/** The cache key for the HTTP driver's warm state. */
export function httpSandboxCacheKey(opts: HttpSandboxEgressOptions): string {
  return `yandex|${opts.origin}|${Buffer.from(opts.apiKey).toString("base64").slice(0, 24)}`;
}
