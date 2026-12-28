"use client";

/**
 * E2B Sandbox client — calls the server-side /api/sandbox API route.
 *
 * The E2B SDK (`e2b` / `@e2b/code-interpreter`) depends on `undici` which
 * requires Node.js built-ins (`node:fs`, `node:http2`) that can't be bundled
 * for the browser. So we delegate all SDK operations to the server-side
 * API route at `/api/sandbox`, which runs the SDK in Node.js.
 *
 * Sandbox modes:
 *   - "shared" (default): a single Sandbox instance per apiKey, reused
 *     across all conversations. Lower latency, fewer sandboxes.
 *   - "separate": a new Sandbox per (apiKey, conversationId). Isolation
 *     between conversations, but more sandboxes created.
 *
 * SANDBOX-ID STORAGE (per-mode keys): the persisted sandbox id lives at
 *   - shared:  `e2b-sandbox-id:<apiKey>`                (legacy — unchanged)
 *   - separate: `e2b-sandbox-id:<apiKey>:<conversationId>`
 * so per-conversation clients never fight over one localStorage slot. A
 * separate-mode client WITHOUT a conversationId defensively falls back to
 * the legacy key (it degenerates to the shared sandbox server-side too).
 *
 * Backward-compat: the class is still named `E2BClient` and the factory
 * `getE2BClient()` still exists so existing call sites don't break.
 */

import { getBackupCreds } from "./backup-creds";

const API_ENDPOINT = "/api/e2b/sandbox";

/** Hard client-side deadline for one /api/sandbox attempt. Generous by
 *  design: a cold sandbox CREATE legitimately takes tens of seconds
 *  (orphan reclaim → create → workspace prep), and slow file ops on big
 *  workspaces can too. The point is a BOUND, not speed — without it a
 *  stalled connection hung the first tool call forever (2026-11-28). */
export const DEFAULT_CALL_TIMEOUT_MS = 120_000;

export interface E2BFile {
  path: string;
  type: "file" | "directory";
  size?: number;
  /** Optional file name (some sandbox list responses include it; otherwise
   *  callers can derive it from `path.split("/").pop()`). */
  name?: string;
}

export interface E2BExecResult {
  stdout: string;
  stderr: string;
  exit_code: number;
  duration_ms: number;
}

// ── Detached sandbox agent ("close and resume") response shapes ────────────

/** One entry of the sandbox-resident chat history (OpenAI wire format —
 *  assistant tool_calls + tool role results). Written by headless_runner.py
 *  to /home/user/chat_history.json. */
export interface SandboxHistoryMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  /** The model's chain-of-thought for this assistant turn (thinking models
   *  stream it via reasoning_content / reasoning / thinking deltas). The
   *  landing converts it into the message's thinking UI. */
  reasoning?: string | null;
  tool_calls?: Array<{
    id: string;
    type?: string;
    function: { name: string; arguments?: string };
  }>;
  tool_call_id?: string;
  name?: string;
}

/** Live runner status (agent_status.json inside the sandbox). */
export interface SandboxAgentStatus {
  status: "starting" | "running" | "completed" | "failed" | "stopped";
  stage?: string;
  round?: number;
  total_rounds?: number;
  current_tool?: string | null;
  run_id?: string;
  last_update?: number;
  started_at?: number;
  finished_at?: number | null;
  error?: string | null;
  prompt_preview?: string | null;
  /** v7 EXECUTION-PROOF fields — every one stamped by an observed event
   *  inside the runner (socket connected, token arrived, handler invoked);
   *  absent on runner versions ≤ 6. */
  runner_pid?: number;
  last_event_id?: number;
  provider_request_id?: string | null;
  /** idle | connecting | streaming | non_stream | failed. */
  provider_stream?: string;
  first_token_at?: number | null;
  last_token_at?: number | null;
  current_tool_execution_id?: string | null;
  /** ms — the runner's last REAL execution activity (an event, a round, a
   *  tool result, a token). The heartbeat can be fresh while the MAIN
   *  thread is hung; this field tells a PROGRESSING run from a zombie.
   *  Absent on runner versions ≤ 8 (progress-unknown — never stall
   *  evidence). */
  last_progress_at?: number | null;
  degraded?: boolean;
  tools_wire_mode?: string;
}

/** Response of the `agent_status` action. */
export interface AgentStatusResponse {
  sandboxId: string;
  /** True when NO sandbox could be resolved for this poll (the poll never
   *  creates one — a pagehide handoff beacon may still be deploying into
   *  the real sandbox). Callers must treat this as "keep waiting", never
   *  as "the run failed". */
  noSandbox?: boolean;
  status: SandboxAgentStatus | null;
  /** Full chat history — only when requested (includeHistory: true). */
  history: SandboxHistoryMessage[] | null;
  /** Tail of background.log (runner stdout/stderr), ~4KB. */
  logTail: string | null;
  /** /home/user/todos.json contents (agent + scheduled-task todos). */
  sandboxTodos: unknown[] | null;
  /** pgrep liveness of the runner process. */
  runnerAlive: boolean;
}

export interface StreamMessage {
  type: "stdout" | "stderr" | "result" | "prompt";
  data?: string;
  exit_code?: number;
  prompt?: string;
}

export class E2BError extends Error {
  status: number;
  detail: unknown;
  constructor(message: string, status: number, detail?: unknown) {
    super(message);
    this.name = "E2BError";
    this.status = status;
    this.detail = detail;
  }
}

/** localStorage key for a client's persisted sandbox id. Shared mode keeps
 *  the LEGACY key (no migration); separate mode scopes it per conversation
 *  so each chat's client persists/reconnects to ITS OWN sandbox. Must be
 *  used by EVERY read/write/remove of a sandbox id (the rotation loop in
 *  sandbox-rotation.ts imports this too — one source of truth). */
export function sandboxIdStorageKey(
  apiKey: string,
  conversationId: string | null,
  mode: "shared" | "separate",
): string {
  return mode === "separate" && conversationId
    ? `e2b-sandbox-id:${apiKey}:${conversationId}`
    : `e2b-sandbox-id:${apiKey}`;
}

// Cache of E2BClient instances by (apiKey, conversationId, mode).
const clientCache = new Map<string, E2BClient>();

export function getE2BClient(
  apiKey: string,
  conversationId?: string | null,
  mode: "shared" | "separate" = "shared",
): E2BClient {
  const cacheKey = `${apiKey}:${conversationId ?? ""}:${mode}`;
  let client = clientCache.get(cacheKey);
  if (!client) {
    client = new E2BClient(apiKey, conversationId ?? null, mode);
    clientCache.set(cacheKey, client);
  }
  return client;
}

export function evictAllE2BClients(): void {
  clientCache.clear();
}

/** Evict ONE cached client (exact apiKey + conversationId + mode match).
 *  Used by per-conversation sandbox rotation: only the rotated chat's client
 *  is dropped (it reloads its sandbox id from its per-chat localStorage
 *  key), while every OTHER chat's client keeps its in-memory id. */
export function evictE2BClient(
  apiKey: string,
  conversationId: string | null,
  mode: "shared" | "separate",
): void {
  clientCache.delete(`${apiKey}:${conversationId ?? ""}:${mode}`);
}

export class E2BClient {
  private apiKey: string;
  private conversationId: string | null;
  private mode: "shared" | "separate";
  /** The sandbox ID from the last successful operation. Stored in localStorage
   *  so it survives page refreshes and is passed to the server on each request
   *  — this lets the server reconnect to the existing sandbox instead of
   *  creating a new one (critical for Vercel serverless). */
  private sandboxId: string | null = null;

  constructor(
    apiKey: string,
    conversationId: string | null = null,
    mode: "shared" | "separate" = "shared",
  ) {
    this.apiKey = apiKey;
    this.conversationId = conversationId;
    this.mode = mode;
    // Load the sandbox ID from localStorage — the PER-MODE key (shared =
    // legacy slot, separate = per-conversation slot) so separate-mode
    // clients for different conversations can never adopt each other's
    // sandbox ids.
    if (typeof window !== "undefined") {
      const stored = window.localStorage.getItem(this.sandboxIdKey());
      if (stored) this.sandboxId = stored;
    }
  }

  /** The per-mode localStorage slot this client persists its sandbox id in. */
  private sandboxIdKey(): string {
    return sandboxIdStorageKey(this.apiKey, this.conversationId, this.mode);
  }

  /** Read-only view of the CURRENT sandbox id (null before the first
   *  successful operation). Callers use it to detect rotation/replacement —
   * e.g. the uploads mirror re-stages files when it changes. */
  get currentSandboxId(): string | null {
    return this.sandboxId;
  }

  /** Make a call to the server-side sandbox API. Auto-recovers from dead
   *  sandboxes by restarting (with OPFS backup restore) on "probably not
   *  running" errors. Rate-limited (HTTP 429 / 529) calls back off —
   *  honoring the server's retry-after hint when present — and retry a
   *  bounded number of times. */
  private async call<T>(
    action: string,
    args: Record<string, unknown> = {},
    timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  ): Promise<T> {
    // ── Request coalescing ──────────────────────────────────────────
    // Identical in-flight requests (same action + args + sandbox) share a
    // single promise so concurrent tools don't stampede the rate-limited
    // sandbox API with duplicates. The conversationId is part of the key:
    // two separate-mode clients for DIFFERENT conversations must never share
    // an in-flight call (they target different sandboxes even when the args
    // are identical). The timeout keeps this map SELF-CLEANING: a wedged
    // attempt rejects, its slot frees, and the next caller starts fresh
    // instead of being pinned onto a dead promise forever.
    const coalesceKey = `${this.apiKey}:${this.mode}:${this.conversationId ?? ""}:${action}:${JSON.stringify(args)}`;
    const inFlight = E2BClient.inFlightCalls.get(coalesceKey);
    if (inFlight) {
      try {
        return (await inFlight) as T;
      } catch {
        // The shared attempt failed. For MUTATING actions a blind re-issue
        // would re-run the side effect (a lost bg_exec response would spawn
        // the background job a SECOND time — double installs, double API
        // calls). The tool-retry ladder owns retry policy; here the failure
        // is propagated instead (2026-12-21 bug-hunt).
        const mutating =
          action === "exec" ||
          action === "exec_stream" ||
          action === "run_python" ||
          action === "run_python_stream" ||
          action.startsWith("write") ||
          action.startsWith("batch_write") ||
          action === "delete_file" ||
          action === "delete_files" ||
          action === "move_files" ||
          action === "mkdir" ||
          action === "bg_exec" ||
          action === "push" ||
          action.startsWith("exec_");
        if (mutating) throw new Error("A shared sandbox request failed; re-issuing a mutating action would duplicate its side effects.");
        // Read-only action — fall through and retry below.
      }
    }

    const attempt = this.callUncached<T>(action, args, timeoutMs).finally(() => {
      E2BClient.inFlightCalls.delete(coalesceKey);
    });
    E2BClient.inFlightCalls.set(coalesceKey, attempt);
    return attempt;
  }

  /** In-flight request coalescing map (shared across client instances). */
  private static inFlightCalls = new Map<string, Promise<unknown>>();

  /** The actual (non-coalesced) sandbox API call with a HARD client-side
   *  timeout and bounded rate-limit backoff (429 / 529).
   *
   *  TIMEOUT (the "first tool call hangs forever" fix, 2026-11-28): a bare
   *  fetch() has NO browser-enforced deadline — a stalled connection (proxy
   *  hiccup, serverless function wedged, E2B API unresponsive) left the
   *  first tool call awaiting forever, and worse: request coalescing pinned
   *  every subsequent identical call onto the dead promise. Every call now
   *  races an AbortController; a timeout surfaces as a normal error the
   *  caller's catch already handles, the coalescing slot frees, and the
   *  NEXT call (or the tool's own retry) starts fresh. */
  private async callUncached<T>(
    action: string,
    args: Record<string, unknown> = {},
    timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  ): Promise<T> {
    // Net-log t0 (network diagnostics — one noteNet push per request, see
    // lib/e2b/net-log.ts; the console command `__onyxNetStats()` answers
    // "which endpoint is pumping traffic").
    const netT0 = Date.now();
    const doCall = async (
      sandboxId: string | null,
      forceFresh = false,
    ): Promise<Response> => {
      // Per-attempt abort controller — each fetch gets its own full budget.
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        return await fetch(API_ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            apiKey: this.apiKey,
            action,
            args,
            conversationId: this.conversationId,
            sandboxMode: this.mode,
            // Pass the sandbox ID so the server can reconnect to an existing
            // sandbox instead of creating a new one on each serverless cold start.
            sandboxId: sandboxId,
            // DEAD-SANDBOX RETRY (PRD §2): after a dead-sandbox error the
            // server skips its cached/client handles (both may hold the
            // same dead id) and resolves a fresh sandbox for creating
            // actions. Only the recovery retry ever sets this.
            ...(forceFresh ? { forceFreshSandbox: true } : {}),
            // BYOK workspace persistence (Settings → API Keys): the
            // server prefers these over its env vars for backup/restore.
            ...(await getBackupCreds()),
          }),
          signal: controller.signal,
        });
      } catch (err) {
        // A timeout abort is a NORMAL, described failure — not a crash.
        // Surface it with the action name + budget so logs (and the user)
        // can tell a timeout from a network error. Status 408 keeps it out
        // of the 429/529 retry loop (the budget already covered any
        // legitimate wait).
        if ((err as { name?: string } | null)?.name === "AbortError") {
          throw new E2BError(
            `Sandbox API "${action}" timed out after ${Math.round(timeoutMs / 1000)}s and was aborted (it can be retried).`,
            408,
            { action, timeoutMs },
          );
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    };

    // ── Bounded rate-limit backoff (PRD §30) ──────────────────────
    // E2B (and the serverless route in front of it) throttle with 429/529 —
    // sandbox API quota or Vercel rate limits. Retry a bounded number of
    // times instead of throwing: the operation is recoverable and a
    // transient throttle shouldn't surface as a hard failure. Server hints
    // are honored when present: a `retry_after_ms` body field, or a
    // `Retry-After` header in seconds or HTTP-date form; otherwise
    // exponential backoff (1s, 2s, 4s) capped at 8s. Never loops forever.
    const MAX_RATE_LIMIT_RETRIES = 3;
    const BASE_DELAY_MS = 1_000;
    const MAX_DELAY_MS = 8_000;
    let res = await doCall(this.sandboxId);
    let data = await res.json().catch(() => ({}));
    let rateLimitAttempt = 0;
    while ((res.status === 429 || res.status === 529) && rateLimitAttempt < MAX_RATE_LIMIT_RETRIES) {
      rateLimitAttempt++;
      const retryAfterHeader = res.headers.get("retry-after");
      const retryAfterBody = (data as { retry_after_ms?: number })?.retry_after_ms;
      let delayMs: number;
      if (typeof retryAfterBody === "number" && retryAfterBody > 0) {
        delayMs = Math.min(retryAfterBody, MAX_DELAY_MS);
      } else if (retryAfterHeader) {
        // Retry-After can be seconds or a date — handle both.
        const asNum = Number(retryAfterHeader);
        if (!Number.isNaN(asNum)) {
          delayMs = Math.min(asNum * 1000, MAX_DELAY_MS);
        } else {
          const asDate = Date.parse(retryAfterHeader);
          delayMs = Number.isNaN(asDate)
            ? Math.min(BASE_DELAY_MS * Math.pow(2, rateLimitAttempt - 1), MAX_DELAY_MS)
            : Math.min(asDate - Date.now(), MAX_DELAY_MS);
        }
      } else {
        delayMs = Math.min(BASE_DELAY_MS * Math.pow(2, rateLimitAttempt - 1), MAX_DELAY_MS);
      }
      // Guard against negative / zero delays.
      delayMs = Math.max(delayMs, 100);
      console.warn(
        `[e2b] rate-limited (${res.status}) on action="${action}" — retry ${rateLimitAttempt}/${MAX_RATE_LIMIT_RETRIES} after ${delayMs}ms`,
      );
      await new Promise((r) => setTimeout(r, delayMs));
      res = await doCall(this.sandboxId);
      data = await res.json().catch(() => ({}));
    }

    // Save the sandbox ID from SUCCESSFUL responses only. The server may
    // return HTTP 200 with an `error` field when the sandbox died mid-command
    // — in that case, `data.sandboxId` may be null or a dead ID, so we MUST
    // NOT cache it. Only cache when there's no error AND a sandboxId is present.
    if (res.ok && !(data as { error?: string })?.error) {
      const sid = (data as { sandboxId?: string })?.sandboxId;
      if (sid && sid !== this.sandboxId) {
        this.sandboxId = sid;
        if (typeof window !== "undefined") {
          window.localStorage.setItem(this.sandboxIdKey(), sid);
        }
      }
    }

    // Auto-recover from dead sandbox: check BOTH HTTP errors AND response body
    // errors (the server returns 200 with an error field when the sandbox
    // dies mid-command).
    //
    // Note: the server now also does its own dead-sandbox recovery (evict +
    // fresh create + retry). This client-side retry is a second line of
    // defense for the case where the server's recovery also failed (e.g.
    // Sandbox.create itself failed due to a transient E2B API issue).
    const NON_CREATING_EXEC_ACTIONS = new Set([
      "exec_get",
      "exec_events",
      "exec_cancel",
      "exec_recover",
      "exec_operations",
      "exec_list",
      "exec_diagnostics",
      "agent_status",
      "agent_stop",
    ]);
    const errMsg = (data as { error?: string })?.error ?? "";
    const isDeadSandbox = /not running|probably not|no such|not found|sandbox.*not|unavailable/i.test(errMsg);
    if (
      isDeadSandbox &&
      action !== "restart" &&
      action !== "reset" &&
      !NON_CREATING_EXEC_ACTIONS.has(action)
    ) {
      console.warn(`[e2b] sandbox dead (${errMsg}), clearing cache and retrying...`);
      // Clear the stored sandbox ID so the retry creates a new one.
      this.sandboxId = null;
      if (typeof window !== "undefined") {
        window.localStorage.removeItem(this.sandboxIdKey());
      }
      // Retry the original action with sandboxId=null AND forceFresh —
      // the server's in-memory cache can still hold the same dead handle
      // (its 2-minute liveness fast path would re-serve it), so the retry
      // asks the server to skip cached handles entirely and resolve a
      // fresh sandbox.
      res = await doCall(null, true);
      data = await res.json().catch(() => ({}));
      // Cache the new sandbox ID if the retry succeeded.
      if (res.ok && !(data as { error?: string })?.error) {
        const sid = (data as { sandboxId?: string })?.sandboxId;
        if (sid) {
          this.sandboxId = sid;
          if (typeof window !== "undefined") {
            window.localStorage.setItem(this.sandboxIdKey(), sid);
          }
        }
        // MID-RUN SANDBOX-RESET RECOVERY (2026-12-23): the replacement
        // sandbox is FRESH AND EMPTY — every workspace file the agent had
        // created is gone from its point of view. Fire the workspace
        // restore (latest HF snapshot) best-effort so the run continues
        // on a rehydrated workspace instead of a wiped one. Dynamic
        // import: the recovery module imports this client (cycle-safe).
        void import("@/lib/hf/midrun-recovery")
          .then(({ maybeRestoreAfterSandboxReset }) =>
            maybeRestoreAfterSandboxReset({
              apiKey: this.apiKey,
              conversationId: this.conversationId,
              mode: this.mode,
              reason: "dead-sandbox retry",
            }),
          )
          .catch(() => {
            /* best-effort — the tool call proceeds regardless */
          });
      }
    }

    // Network diagnostics: bytes are the transport's Content-Length (0 when
    // the platform omits it — unknown, not zero). Never stringifies bodies.
    // Noted on success AND error responses (failures/retries are exactly
    // what the diagnostics exist to surface).
    try {
      const { noteNet } = await import("@/lib/e2b/net-log");
      noteNet(action, Date.now() - netT0, res.status, Number(res.headers.get("content-length") ?? 0));
    } catch {
      /* diagnostics must never affect the request */
    }

    if (!res.ok) {
      const msg =
        (data as { error?: string })?.error ?? `HTTP ${res.status}`;
      if (res.status === 401) {
        throw new E2BError(
          "E2B API key is invalid. Get one at https://e2b.dev/dashboard?tab=keys",
          res.status,
          data,
        );
      }
      throw new E2BError(msg, res.status, data);
    }

    return data as T;
  }

  async createSandbox(): Promise<{ id: string }> {
    const r = await this.call<{ sandboxId: string }>("create");
    return { id: r.sandboxId };
  }

  async getSandboxId(): Promise<string> {
    const r = await this.call<{ sandboxId: string }>("create");
    return r.sandboxId;
  }

  /** Current in-memory sandbox ID WITHOUT any network call. The rotation
   *  loop uses this as a fallback when localStorage is unavailable — so a
   *  cold-started rotation can still tell the server which sandbox to back
   *  up before replacing it (PRD §9–10: never lose the live workspace). */
  peekSandboxId(): string | null {
    return this.sandboxId;
  }

  /** Adopt a recovered / replacement sandbox ID and persist it locally. */
  setSandboxId(sandboxId: string | null): void {
    this.sandboxId = sandboxId;
    if (typeof window !== "undefined") {
      try {
        if (sandboxId) window.localStorage.setItem(this.sandboxIdKey(), sandboxId);
        else window.localStorage.removeItem(this.sandboxIdKey());
      } catch {
        // ignore storage quota errors
      }
    }
  }

  async deleteSandbox(): Promise<void> {
    try {
      await this.call("kill");
    } catch {
      // ignore
    }
  }

  // ---------------------------------------------------------------
  // File operations
  // ---------------------------------------------------------------

  async listFiles(path = "/home/user"): Promise<E2BFile[]> {
    const r = await this.call<{ items: E2BFile[] }>("list_files", { path });
    return r.items ?? [];
  }

  /** Hashed workspace walk — [{path, size, sha256}] computed INSIDE the
   *  sandbox (native sha256sum; only the small hash list crosses the wire).
   *  The incremental cloud-sync push compares these against the committed
   *  manifest and fetches bytes ONLY for changed files — the old push
   *  re-read every file through the browser (multi-MB base64 transfers per
   *  push; the reported ~5 MB/s background traffic during long sessions). */
  async walkFilesHashed(): Promise<Array<{ path: string; size: number; sha256: string }>> {
    const r = await this.call<{ files?: Array<{ path: string; size?: number; sha256?: string }> }>(
      "walk_files_hashed",
    );
    return (r.files ?? [])
      .filter((f) => typeof f.sha256 === "string")
      .map((f) => ({ path: f.path, size: f.size ?? 0, sha256: f.sha256 as string }));
  }

  /** Stream a file (or a folder as a server-built zip / tar.gz) down as ONE
   *  binary response — GET /api/sandbox?download=1. Replaces the per-file
   *  base64 waterfall + the synchronous main-thread zip of the old folder
   *  download (which froze every animation and swallowed read errors into a
   *  bogus "Folder is empty" toast). Throws with the server's message on
   *  failure so the UI can show the real reason. */
  async downloadBlob(path: string, asFolderArchive: boolean): Promise<Blob> {
    const params = new URLSearchParams({
      download: "1",
      path,
      ...(asFolderArchive ? { zip: "1" } : {}),
    });
    if (this.conversationId) params.set("conversationId", this.conversationId);
    params.set("mode", this.mode);
    if (this.sandboxId) params.set("sandboxId", this.sandboxId);
    const res = await fetch(`${API_ENDPOINT}?${params.toString()}`, {
      headers: { "x-e2b-key": this.apiKey }, // key out of URLs/logs
    });
    if (!res.ok) {
      let message = `Download failed (HTTP ${res.status})`;
      try {
        const body = (await res.json()) as { error?: string };
        if (body?.error) message = body.error;
      } catch {
        /* non-JSON error body — keep the HTTP line */
      }
      throw new Error(message);
    }
    return res.blob();
  }

  private static mimeForPath(path: string): string {
    const ext = path.includes(".") ? path.split(".").pop()?.toLowerCase() ?? "" : "";
    const map: Record<string, string> = {
      pdf: "application/pdf",
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      gif: "image/gif",
      webp: "image/webp",
      svg: "image/svg+xml",
      bmp: "image/bmp",
      ico: "image/x-icon",
      avif: "image/avif",
      mp3: "audio/mpeg",
      wav: "audio/wav",
      ogg: "audio/ogg",
      m4a: "audio/mp4",
      flac: "audio/flac",
      mp4: "video/mp4",
      webm: "video/webm",
      mov: "video/quicktime",
      html: "text/html;charset=utf-8",
      htm: "text/html;charset=utf-8",
      css: "text/css;charset=utf-8",
      csv: "text/csv;charset=utf-8",
      tsv: "text/tab-separated-values;charset=utf-8",
      json: "application/json;charset=utf-8",
      md: "text/markdown;charset=utf-8",
      markdown: "text/markdown;charset=utf-8",
      txt: "text/plain;charset=utf-8",
      xml: "application/xml;charset=utf-8",
      zip: "application/zip",
    };
    return map[ext] ?? "application/octet-stream";
  }

  async readFile(path: string): Promise<string> {
    const r = await this.call<{ content: string; isBase64?: boolean }>("read_file", { path });
    // Decode base64 bytes through TextDecoder("utf-8") so multibyte UTF-8
    // characters (Unicode prose, emoji, CJK, etc.) never corrupt into mojibake.
    if (r.isBase64 && typeof atob !== "undefined") {
      try {
        const binary = atob(r.content);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
          bytes[i] = binary.charCodeAt(i);
        }
        return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      } catch {
        return r.content ?? "";
      }
    }
    return r.content ?? "";
  }

  /** Read a file as raw bytes (Blob) with an extension-derived MIME type so
   *  PDFs, images, media, and text previews render reliably. */
  async readFileBytes(path: string): Promise<Blob | null> {
    const r = await this.call<{ content: string; isBase64?: boolean }>("read_file", { path });
    const type = E2BClient.mimeForPath(path);
    if (r.isBase64 && typeof atob !== "undefined") {
      try {
        const binary = atob(r.content);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
          bytes[i] = binary.charCodeAt(i);
        }
        return new Blob([bytes], { type });
      } catch {
        return null;
      }
    }
    // Fallback: treat as UTF-8 text.
    return new Blob([r.content ?? ""], { type: type === "application/octet-stream" ? "text/plain;charset=utf-8" : type });
  }

  async writeFile(path: string, content: string): Promise<void> {
    await this.call("write_file", { path, content });
  }

  /** Write N files in ONE HTTP call. Critical for syncOpfsToSandbox —
   *  previously each file was a separate fetch() (20 files = 20 sequential
   *  HTTP round-trips = 1-2 min blocking). Now: 1 HTTP call. */
  async batchWrite(files: Array<{ path: string; content: string }>): Promise<{ written: number; errors: Array<{ path: string; error: string }> }> {
    const r = await this.call<{ written: number; errors: Array<{ path: string; error: string }> }>("batch_write", { files });
    return { written: r.written ?? 0, errors: r.errors ?? [] };
  }

  async uploadFile(path: string, file: Blob): Promise<void> {
    const text = await file.text();
    await this.writeFile(path, text);
  }

  // ---------------------------------------------------------------
  // Workspace cloud-sync transport (OnyxBase KV push/retrieve).
  // Binary-safe bulk operations — the sync engine lives in the browser
  // (src/lib/onyxbase) and calls these to move files in/out of E2B.
  // ---------------------------------------------------------------

  /** Recursive enumeration of the whole workspace with sizes. Returns
   *  workspace-relative paths (relative to /home/user). */
  async walkFiles(): Promise<Array<{ path: string; size: number }>> {
    const r = await this.call<{ files?: Array<{ path: string; size?: number }> }>("walk_files");
    return (r.files ?? []).map((f) => ({ path: f.path, size: f.size ?? 0 }));
  }

  /** List every EMPTY directory (workspace-relative) — for snapshot
   *  manifest capture (empty folders must survive a restore). */
  async walkDirs(): Promise<string[]> {
    const r = await this.call<{ dirs?: string[] }>("walk_dirs");
    return r.dirs ?? [];
  }

  /** Read N files as base64 in ONE HTTP round-trip. Keep batches small
   *  (≤ ~2 MB cumulative base64) so the JSON response stays under the
   *  serverless body limit. */
  async readFilesBatch(
    paths: string[],
  ): Promise<{ files: Array<{ path: string; base64: string; size: number }>; errors: Array<{ path: string; error: string }> }> {
    const r = await this.call<{
      files?: Array<{ path: string; base64: string; size: number }>;
      errors?: Array<{ path: string; error: string }>;
    }>("read_files_batch", { paths });
    return { files: r.files ?? [], errors: r.errors ?? [] };
  }

  /** Write N files (base64-encoded content) in ONE HTTP round-trip.
   *  Binary-safe; parent directories are created implicitly. */
  async batchWriteBytes(
    files: Array<{ path: string; base64: string }>,
  ): Promise<{
    written: number;
    results: Array<{ path: string; bytes: number }>;
    errors: Array<{ path: string; error: string }>;
  }> {
    const r = await this.call<{
      written?: number;
      results?: Array<{ path: string; bytes: number }>;
      errors?: Array<{ path: string; error: string }>;
    }>("batch_write_bytes", { files });
    return {
      written: r.written ?? 0,
      results: r.results ?? [],
      errors: r.errors ?? [],
    };
  }

  async deleteFile(path: string, _recursive = false): Promise<void> {
    await this.call("delete_file", { path });
  }

  async createFolder(path: string): Promise<void> {
    await this.call("create_folder", { path });
  }

  // ---------------------------------------------------------------
  // Process / command execution
  // ---------------------------------------------------------------

  async exec(
    command: string,
    opts?: { cwd?: string; timeout?: number },
  ): Promise<E2BExecResult> {
    const start = Date.now();
    try {
      const r = await this.call<{
        stdout: string;
        stderr: string;
        exit_code: number;
      }>("exec", {
        command,
        cwd: opts?.cwd ?? "/home/user",
        timeout: opts?.timeout ?? 120,
      });
      return {
        stdout: r.stdout ?? "",
        stderr: r.stderr ?? "",
        exit_code: r.exit_code ?? 0,
        duration_ms: Date.now() - start,
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return {
        stdout: "",
        stderr: msg,
        exit_code: -1,
        duration_ms: Date.now() - start,
      };
    }
  }


  async runPython(
    code: string,
    opts?: { timeout?: number },
  ): Promise<E2BExecResult> {
    const start = Date.now();
    try {
      const r = await this.call<{
        stdout: string;
        stderr: string;
        exit_code: number;
      }>("run_python", {
        code,
        timeout: opts?.timeout ?? 60,
      });
      return {
        stdout: r.stdout ?? "",
        stderr: r.stderr ?? "",
        exit_code: r.exit_code ?? 0,
        duration_ms: Date.now() - start,
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return {
        stdout: "",
        stderr: msg,
        exit_code: -1,
        duration_ms: Date.now() - start,
      };
    }
  }

  async *runPythonStream(
    code: string,
    opts?: { timeout?: number; envs?: Record<string, string> },
  ): AsyncIterable<StreamMessage> {
    // REAL STREAMING via SSE — pipes stdout/stderr chunks to the caller
    // as they arrive from the E2B sandbox, instead of waiting for the
    // entire Python execution to finish. This is what makes `run_python`
    // output appear LIVE (e.g. `print()` lines show up immediately).
    // `envs` (PRD §14): the user's env-var VALUES, injected into the
    // execution so `os.environ[...]` resolves to real values.
    yield* this.consumeSSEStream("run_python_stream", {
      code,
      timeout: opts?.timeout ?? 60,
      ...(opts?.envs ? { envs: opts.envs } : {}),
    });
  }


  async *runCommandStream(
    command: string,
    opts?: { cwd?: string; timeout?: number; envs?: Record<string, string> },
  ): AsyncIterable<StreamMessage> {
    // REAL STREAMING via SSE — pipes stdout/stderr chunks to the caller
    // as they arrive from the E2B sandbox, instead of waiting for the
    // entire command to finish. This is what makes `run_terminal` output
    // appear LIVE (e.g. `ls -la` output streams line-by-line).
    // `envs` (PRD §14): the user's env-var VALUES, injected into the
    // command so `$VAR` references resolve to real values.
    yield* this.consumeSSEStream("exec_stream", {
      command,
      cwd: opts?.cwd ?? "/home/user",
      timeout: opts?.timeout ?? 120,
      ...(opts?.envs ? { envs: opts.envs } : {}),
    });
  }

  /**
   * Consume a Server-Sent Events (SSE) stream from the sandbox API.
   * Parses `data: {...}\n\n` lines and yields them as StreamMessage objects.
   * Handles the sandbox ID caching + dead-sandbox recovery (on error, retries
   * once with a fresh sandbox via the server-side logic).
   */
  private async *consumeSSEStream(
    action: string,
    args: Record<string, unknown>,
  ): AsyncIterable<StreamMessage> {
    // HARD BUDGET (2026-12-21 bug-hunt): the "stalled connection hangs the
    // first tool call forever" fix (2026-11-28) covered callUncached but
    // NOT this SSE lane — a proxy/function that accepts the POST then
    // never sends a byte parked run_python / run_terminal (and with them
    // the whole agent turn — tools run under Promise.all) forever; the
    // `timeout` argument sent to the sandbox never bounded the TRANSPORT.
    // Budget = the requested command timeout + 30s transport overhead, so
    // a legitimately silent long command (sleep 100) is NOT punished — only
    // a stream outliving its own command window is cut.
    const requestedTimeout =
      typeof args.timeout === "number" && Number.isFinite(args.timeout) && args.timeout > 0
        ? args.timeout
        : 120;
    const controller = new AbortController();
    const budgetTimer = setTimeout(() => controller.abort(), requestedTimeout * 1000 + 30_000);
    let res: Response;
    try {
      // streamingFetch (Android WebView fix): XHR-onprogress inside
      // WebViews — the WebView's fetch() buffers the SSE body whole (the
      // tool output stream then landed in one burst at the very end).
      const { streamingFetch } = await import("@/lib/net/streaming-fetch");
      res = await streamingFetch(API_ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: JSON.stringify({
          apiKey: this.apiKey,
          action,
          args,
          conversationId: this.conversationId,
          sandboxMode: this.mode,
          sandboxId: this.sandboxId,
          // BYOK workspace persistence — see callUncached.
          ...(await getBackupCreds()),
        }),
        signal: controller.signal,
      });
    } catch (e) {
      clearTimeout(budgetTimer);
      const errMsg = e instanceof Error ? e.message : String(e);
      yield { type: "stderr", data: `Sandbox stream connection failed: ${errMsg}` };
      yield { type: "result", exit_code: -1 };
      return;
    }

    if (!res.ok || !res.body) {
      clearTimeout(budgetTimer);
      const data = await res.json().catch(() => ({}));
      const errMsg = (data as { error?: string })?.error ?? `HTTP ${res.status}`;
      yield { type: "stderr", data: errMsg };
      yield { type: "result", exit_code: -1 };
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        // SSE events are separated by `\n\n`. Parse complete events.
        let idx: number;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const rawEvent = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          // Each event may have multiple `data:` lines — join them.
          const lines = rawEvent.split("\n");
          const dataLines = lines
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trimStart());
          if (dataLines.length === 0) continue;
          const jsonStr = dataLines.join("\n");
          try {
            const msg = JSON.parse(jsonStr) as {
              type: "stdout" | "stderr" | "result" | "error" | "prompt";
              data?: unknown;
              exit_code?: number;
              sandboxId?: string;
              error?: string;
              prompt?: string;
            };
            // Cache the sandbox ID from any message that includes it.
            if (msg.sandboxId && msg.sandboxId !== this.sandboxId) {
              this.sandboxId = msg.sandboxId;
              if (typeof window !== "undefined") {
                window.localStorage.setItem(this.sandboxIdKey(), msg.sandboxId);
              }
            }
            if (msg.type === "stdout" && msg.data) {
              // Ensure data is always a string. Handle both string and
              // OutputMessage object ({ line, timestamp, error }) cases.
              const outStr = typeof msg.data === "string"
                ? msg.data
                : (typeof msg.data === "object" && msg.data && "line" in msg.data
                    ? String((msg.data as { line: unknown }).line ?? "")
                    : String(msg.data));
              if (outStr) {
                yield { type: "stdout", data: outStr };
              }
            } else if (msg.type === "stderr" && msg.data) {
              const errStr = typeof msg.data === "string"
                ? msg.data
                : (typeof msg.data === "object" && msg.data && "line" in msg.data
                    ? String((msg.data as { line: unknown }).line ?? "")
                    : String(msg.data));
              if (errStr) {
                yield { type: "stderr", data: errStr };
              }
            } else if (msg.type === "result") {
              yield { type: "result", exit_code: msg.exit_code ?? 0 };
              return;
            } else if (msg.type === "error") {
              yield { type: "stderr", data: msg.error ?? "Unknown error" };
              yield { type: "result", exit_code: -1 };
              return;
            } else if (msg.type === "prompt" && msg.prompt) {
              // Interactive prompt detected (e.g. "Ok to proceed? (y)")
              // The UI shows an input field so the user can respond.
              yield { type: "prompt", prompt: msg.prompt };
            }
          } catch {
            // ignore malformed JSON
          }
        }
      }
    } catch (streamErr) {
      // Budget exceeded / transport cut mid-stream: surface it as a normal
      // tool error instead of an unhandled generator rejection (the tools'
      // for-await ends cleanly with a result event).
      const errMsg = streamErr instanceof Error ? streamErr.message : String(streamErr);
      yield { type: "stderr", data: `Sandbox stream ended: ${errMsg}` };
      yield { type: "result", exit_code: -1 };
      return;
    } finally {
      clearTimeout(budgetTimer);
      // Force-close the socket (the server lane keeps the PTY command
      // running only to its own clamped timeout; our side is done).
      controller.abort();
      reader.releaseLock();
    }
    // The stream ended WITHOUT a result event — the serverless function was
    // killed mid-execution (Netlify caps synchronous functions at seconds)
    // or the connection dropped. This is a FAILURE, never a fake success:
    // fabricating exit_code 0 here used to mask killed long-running
    // commands (e.g. the browser runtime install) as "completed".
    yield {
      type: "stderr",
      data: "The command stream ended without a result (the connection was closed or the server function timed out).",
    };
    yield { type: "result", exit_code: -1 };
  }

  async searchFiles(query: string, path = "/home/user"): Promise<string> {
    const r = await this.call<{ stdout: string }>("search_files", {
      query,
      path,
    });
    return r.stdout ?? "(no matches)";
  }

  // ---------------------------------------------------------------
  // Detached sandbox agent ("close and resume") — the orchestration
  // loop runs INSIDE the sandbox as a nohup Python process. These
  // methods deploy/start/inspect/stop it through the server route.
  // ---------------------------------------------------------------

  /** Ensure the sandbox carries the current headless_runner.py (version-
   *  stamped deploy; cheap no-op when the version matches). */
  async agentDeploy(): Promise<{ sandboxId: string; version: number }> {
    return await this.call<{ sandboxId: string; version: number }>("agent_deploy");
  }

  /** Write the run config + launch the detached runner (nohup … &). The
   *  command returns immediately; the agent keeps working after the app
   *  closes. `config` is the JSON run-config (prompt, LLM endpoint/key,
   *  seed messages, limits) — sent as a pre-serialized string so the server
   *  never re-shapes it. */
  async agentStart(config: unknown): Promise<{ sandboxId: string; started: boolean }> {
    return await this.call<{ sandboxId: string; started: boolean }>("agent_start", {
      config: typeof config === "string" ? config : JSON.stringify(config),
    });
  }

  /** Read the runner's live state. Light by default (status + log tail);
   *  pass includeHistory for the full chat_history.json (sync path). */
  async agentStatus(opts?: {
    includeHistory?: boolean;
  }): Promise<AgentStatusResponse> {
    return await this.call<AgentStatusResponse>("agent_status", {
      include_history: opts?.includeHistory === true,
    });
  }

  /** Kill the detached runner process (user Stop). */
  async agentStop(): Promise<{ sandboxId: string; ok: boolean }> {
    return await this.call<{ sandboxId: string; ok: boolean }>("agent_stop");
  }

  // ---------------------------------------------------------------
  // EXECUTION CONTROLLER (Task 41 — Unified Execution PRD) — the
  // unified lifecycle surface for background turns + scheduled
  // occurrences. The durable state lives in per-execution dirs inside
  // the sandbox; these calls observe + control it. The browser is a
  // viewer — never the owner.
  // ---------------------------------------------------------------

  /** Create (idempotently) + launch an execution. Duplicate launches of a
   *  live execution are server-side no-ops. */
  async execCreate(
    executionId: string,
    config: Record<string, unknown>,
  ): Promise<{ executionId: string; sandboxId: string; started: boolean; already?: string; error?: string; queued?: boolean }> {
    return await this.call("exec_create", { executionId, config });
  }

  /** Execution state: meta + terminal result + liveness evidence.
   *  includeHistory also returns the execution's chat history + the
   *  sandbox todos (the landing path). */
  async execGet(executionId: string, opts?: { includeHistory?: boolean }): Promise<{
    executionId: string;
    meta?: Record<string, unknown> | null;
    result?: Record<string, unknown> | null;
    runnerAlive?: boolean;
    heartbeatAgeMs?: number | null;
    terminal?: boolean;
    notFound?: boolean;
    noSandbox?: boolean;
    history?: unknown[];
    sandboxTodos?: unknown;
    /** The exec dir's legacy-shaped status.json (status/stage/round_no/
     *  current_tool) — the adoption adapter maps it onto
     *  AgentStatusResponse.status so existing consumers keep working. */
    statusProjection?: Record<string, unknown> | null;
  }> {
    return await this.call("exec_get", {
      executionId,
      include_history: opts?.includeHistory === true,
    });
  }

  /** One-shot replay of events strictly after `after` (the same cursor
   *  semantics as the SSE stream's Last-Event-ID). */
  async execEvents(
    executionId: string,
    after = -1,
  ): Promise<{ events: Record<string, unknown>[]; cursor: number; state?: string | null; terminal?: boolean }> {
    return await this.call("exec_events", { executionId, after });
  }

  /** COOPERATIVE cancellation: the runner notices the cancel flag before
   *  its next round/tool and stops cleanly — completed work is preserved. */
  async execCancel(executionId: string): Promise<{ executionId: string; cancelled: boolean }> {
    return await this.call("exec_cancel", { executionId });
  }

  // EXEC PAUSE/RESUME REMOVED (AI Runner Stability PRD §2): E2B pause was
  // the legacy durable-filesystem mechanism. Continuation of an interrupted
  // run goes through execRecover (replacement sandbox + HF restore +
  // checkpoint resume).

  /** SEE RAW: the execution's actually-recorded API operations (provider
   *  requests + tool executions; secrets masked at the boundary). */
  async execOperations(executionId: string): Promise<{
    executionId: string;
    operations?: Record<string, unknown>[];
    count?: number;
    meta?: Record<string, unknown> | null;
    notFound?: boolean;
  }> {
    return await this.call("exec_operations", { executionId });
  }

  /** Recover an interrupted E2B execution: reconnects existing sandbox first
   *  (auto-resuming paused sandboxes), or provisions a replacement E2B sandbox,
   *  restores verified workspace + mirrored checkpoint, and resumes the runner
   *  inside E2B without duplicating completed steps. */
  async execRecover(
    executionId: string,
    opts?: {
      lastSandboxId?: string | null;
      fallbackRunConfig?: Record<string, unknown> | null;
      maxRecoveryAttempts?: number;
    },
  ): Promise<{
    recovered: boolean;
    mode:
      | "reconnected_live"
      | "relaunched_in_same_sandbox"
      | "restored_in_replacement_sandbox"
      | "already_completed"
      | "failed";
    executionId: string;
    sandboxId: string | null;
    previousSandboxId: string | null;
    resumedInPlace?: boolean;
    resumedFromCheckpoint?: boolean;
    runnerAlive?: boolean;
    terminal?: boolean;
    exhausted?: boolean;
    recoveryAttempt: number;
    maxRecoveryAttempts: number;
    lastCompletedStep?: string | null;
    workspaceRestored?: boolean;
    restoredFileCount?: number;
    snapshotId?: string | null;
    reason?: string;
    error?: string;
  }> {
    const res = await this.call<{
      recovered: boolean;
      mode:
        | "reconnected_live"
        | "relaunched_in_same_sandbox"
        | "restored_in_replacement_sandbox"
        | "already_completed"
        | "failed";
      executionId: string;
      sandboxId: string | null;
      previousSandboxId: string | null;
      resumedInPlace?: boolean;
      resumedFromCheckpoint?: boolean;
      runnerAlive?: boolean;
      terminal?: boolean;
      exhausted?: boolean;
      recoveryAttempt: number;
      maxRecoveryAttempts: number;
      lastCompletedStep?: string | null;
      workspaceRestored?: boolean;
      restoredFileCount?: number;
      snapshotId?: string | null;
      reason?: string;
      error?: string;
    }>("exec_recover", {
      executionId,
      lastSandboxId: opts?.lastSandboxId ?? this.sandboxId,
      ...(opts?.fallbackRunConfig ? { fallbackRunConfig: opts.fallbackRunConfig } : {}),
      ...(typeof opts?.maxRecoveryAttempts === "number"
        ? { maxRecoveryAttempts: opts.maxRecoveryAttempts }
        : {}),
    });
    if (res.recovered && res.sandboxId) {
      this.setSandboxId(res.sandboxId);
    }
    return res;
  }

  /** Fetch secret-free diagnostics and checkpoint summary for an execution. */
  async execDiagnostics(executionId: string): Promise<{
    executionId: string;
    summary: Record<string, unknown> | null;
    diagnostics: Array<Record<string, unknown>>;
  }> {
    return await this.call("exec_diagnostics", { executionId });
  }

  /** List executions (optionally filtered by conversation). */
  async execList(
    conversationId?: string,
    limit = 20,
  ): Promise<{ executions: Record<string, unknown>[] }> {
    return await this.call("exec_list", { conversationId, limit });
  }

  // ---------------------------------------------------------------
  // SCHEDULER (Task 41) — the registry-driven scheduled-task surface.
  // The daemon inside the sandbox fires while the app is closed.
  // ---------------------------------------------------------------

  /** Register (create/update) a scheduled task. `task` carries the
   *  PROVIDER SNAPSHOT the occurrences run with (the same trust model as
   *  a background run config — the key lives inside the user's sandbox). */
  async schedRegister(task: Record<string, unknown>): Promise<{ ok: boolean; task: Record<string, unknown> }> {
    return await this.call("sched_register", { task });
  }

  /** List tasks (secrets stripped server-side) + daemon status. */
  async schedList(): Promise<{
    ok: boolean;
    tasks: Record<string, unknown>[];
    daemon?: Record<string, unknown>;
    queueDepth?: number;
  }> {
    return await this.call("sched_list", {});
  }

  /** Update editable fields (name/instructions/schedule/timezone/policy). */
  async schedUpdate(id: string, fields: Record<string, unknown>): Promise<{ ok: boolean; task: Record<string, unknown> }> {
    return await this.call("sched_update", { id, fields });
  }

  async schedPause(id: string): Promise<{ ok: boolean; task: Record<string, unknown> }> {
    return await this.call("sched_pause", { id });
  }

  async schedResume(id: string): Promise<{ ok: boolean; task: Record<string, unknown> }> {
    return await this.call("sched_resume", { id });
  }

  async schedDelete(id: string): Promise<{ ok: boolean; removed: number }> {
    return await this.call("sched_delete", { id });
  }

  /** Run NOW: enqueues an immediate occurrence; the daemon reacts in ~1s. */
  async schedRunNow(id: string): Promise<{ ok: boolean; occurrenceId: string; execId: string }> {
    return await this.call("sched_run_now", { id });
  }

  /** The occurrence queue (pending + running rows carry exec_ids — the
   *  Stop control cancels the running one cooperatively). */
  async schedQueue(): Promise<{
    rows: Array<Record<string, unknown>>;
  }> {
    return await this.call("sched_queue", {});
  }

  /** Queue user messages for the task's conversation (merged into the
   *  task's persistent chat before the next occurrence). */
  async schedInbox(
    taskId: string,
    messages: { client_id?: string; content: string; ts?: number }[],
  ): Promise<{ ok: boolean; queued: number }> {
    return await this.call("sched_inbox", { taskId, messages });
  }

  /** Occurrence history (newest first). */
  async schedHistory(
    taskId?: string,
    limit = 25,
  ): Promise<{ ok: boolean; runs: Record<string, unknown>[] }> {
    return await this.call("sched_history", { taskId, limit });
  }

  /** The task's persistent conversation inside the sandbox. */
  async schedTaskChat(taskId: string): Promise<{ ok: boolean; messages: Record<string, unknown>[] }> {
    return await this.call("sched_task_chat", { taskId });
  }

  /** THE TICK — re-arm the scheduler (idempotent + duplicate-proof). The
   *  app calls this on open + periodically while open; external crons can
   *  drive it too. */
  async schedTick(): Promise<Record<string, unknown>> {
    return await this.call("sched_tick", {});
  }

  /** RECOVERY: ensure a handed-off run (by run_id) actually has a live
   *  runner — relaunching it from the sandbox's persisted run.json when the
   *  pagehide beacon died before the launch (serverless timeout). Never
   *  double-launches: run_id-guarded + staleness-fenced server-side. */
  async agentEnsure(
    runId: string,
  ): Promise<{
    ensured: boolean;
    reason?: string;
    already?: string;
    launched?: boolean;
    sandboxId?: string;
  }> {
    return await this.call<{
      ensured: boolean;
      reason?: string;
      already?: string;
      launched?: boolean;
      sandboxId?: string;
    }>("agent_ensure", { run_id: runId });
  }

  /** Spawn a DETACHED terminal job inside the sandbox (run_terminal
   *  background:true): the command runs in its own session with stdout/
   *  stderr appended to a log file, so it keeps running after the app
   *  closes. The server re-arms the sandbox window to 24h from job start
   *  (pause-on-timeout — the job is never cut mid-run by the E2B lifetime
   *  cap). Poll with run_terminal `tail <logPath>`; the final
   *  `__ONYX_BG_EXIT__:<code>` line marks completion. */
  async bgExec(
    command: string,
    opts?: { cwd?: string },
  ): Promise<{ sandboxId: string; taskId: string; logPath: string }> {
    return await this.call<{ sandboxId: string; taskId: string; logPath: string }>(
      "bg_exec",
      { command, cwd: opts?.cwd },
    );
  }

  /** Force-adopt a sandbox id (handoff-run discovery): point this client —
  *  and its persisted localStorage slot — at a sandbox the beacon created
   * server-side (the page died before it could save the id). */
  adoptSandboxId(sandboxId: string): void {
    if (!sandboxId || sandboxId === this.sandboxId) return;
    this.sandboxId = sandboxId;
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem(this.sandboxIdKey(), sandboxId);
      } catch {
        // private mode — the in-memory id still helps this session
      }
    }
  }

  /** Rollback for a wrong adoption (candidate sandbox turned out not to
   *  host the run we were looking for) — drop the adopted id everywhere. */
  clearSandboxId(): void {
    this.sandboxId = null;
    if (typeof window !== "undefined") {
      try {
        window.localStorage.removeItem(this.sandboxIdKey());
      } catch {
        // ignore
      }
    }
  }

  // ---------------------------------------------------------------
  // Sandbox management: keepalive, backup, restore, reset, restart
  // ---------------------------------------------------------------

  /** Keepalive ping — resets the sandbox inactivity timer. Called every
   *  5 minutes by the client-side keepalive system. */
  async keepalive(): Promise<boolean> {
    try {
      await this.call<{ ok: boolean }>("keepalive");
      return true;
    } catch {
      return false;
    }
  }

  /** Download ALL files from the sandbox as a backup payload.
   *  Returns { files: [{ path, content }], count }.
   *  Used by the auto-backup system to save sandbox files to OPFS. */
  async backupFiles(): Promise<{ files: Array<{ path: string; content: string }>; count: number }> {
    return await this.call<{ files: Array<{ path: string; content: string }>; count: number }>("backup_files");
  }

  /** Restore a backup to the sandbox. Writes each file to its path.
   *  Used after creating a new sandbox to restore files from OPFS backup. */
  async restoreFiles(files: Array<{ path: string; content: string }>): Promise<number> {
    const r = await this.call<{ ok: boolean; restored: number }>("restore_files", { files });
    return r.restored ?? 0;
  }

  /** Reset the sandbox — kills the current sandbox. The next operation
   *  creates a fresh sandbox with empty files. */
  async reset(): Promise<string | null> {
    const r = await this.call<{ ok: boolean; killed: string | null }>("reset");
    return r.killed;
  }

  /** Restart the sandbox — kills the current sandbox and creates a new one.
   *  The durable workspace is restored from Hugging Face (restore-on-create). */
  async restart(): Promise<{ sandboxId: string }> {
    return await this.call<{ ok: boolean; sandboxId: string }>("restart", {});
  }

  // ---------------------------------------------------------------
  // Static: test API key (used by the settings page test button)
  // ---------------------------------------------------------------

  /** Static: list running sandboxes for an API key. Used by the settings
   *  page test button to verify the key works. */
  static async listSandboxes(
    apiKey: string,
  ): Promise<Array<{ sandboxID: string; startedAt: string; status?: string }>> {
    const res = await fetch(API_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey, action: "list" }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg =
        (data as { error?: string })?.error ?? `HTTP ${res.status}`;
      throw new E2BError(msg, res.status, data);
    }
    return (data as { items: Array<{ sandboxID: string; startedAt: string; status?: string }> }).items ?? [];
  }

  /** Static: kill ALL cached sandboxes for an API key (both shared + separate).
   *  Used when the user switches sandbox allocation mode — the old sandboxes'
   *  file systems are lost and fresh ones are created in the new mode. Also
   *  evicts the local client cache so the next getE2BClient() call creates
   *  a fresh E2BClient that doesn't hold a stale sandbox reference. */
  /** START A NEW SANDBOX (AI Runner Stability PRD §7): terminates the
   *  other active sandboxes for this key and creates a fresh one restored
   *  from Hugging Face. `pending` lists sandboxes that could not be
   *  terminated (termination-pending — never claimed as killed). */
  async freshSandbox(): Promise<{
    ok: boolean;
    sandboxId: string;
    killed: string[];
    pending: string[];
  }> {
    return await this.call("fresh_sandbox", {});
  }

  static async killAllSandboxes(apiKey: string): Promise<string[]> {
    const res = await fetch(API_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey, action: "kill_all" }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg =
        (data as { error?: string })?.error ?? `HTTP ${res.status}`;
      throw new E2BError(msg, res.status, data);
    }
    // Evict all cached E2BClient instances for this apiKey so the next
    // getE2BClient() call creates a fresh client (which will create a new
    // sandbox on its first operation in the new mode).
    for (const [key] of clientCache.entries()) {
      // NOTE the ":" — a bare startsWith(apiKey) would also evict clients of
      // a DIFFERENT api key that merely shares a prefix (e.g. e2b_ab vs
      // e2b_abc), needlessly dropping their in-memory sandbox ids.
      if (key.startsWith(`${apiKey}:`)) {
        clientCache.delete(key);
      }
    }
    // AND clear the persisted sandbox-id slots (AI Runner Stability PRD
    // §3.2): the killed sandboxes must never be reconnected — a stale
    // localStorage id would otherwise resurrect the old filesystem via
    // Sandbox.connect on the next operation.
    if (typeof window !== "undefined") {
      try {
        const doomed: string[] = [];
        for (let i = 0; i < window.localStorage.length; i++) {
          const k = window.localStorage.key(i);
          if (k && k.startsWith("e2b-sandbox-id:")) doomed.push(k);
        }
        for (const k of doomed) window.localStorage.removeItem(k);
      } catch {
        // private mode — best-effort
      }
    }
    return (data as { killed: string[] }).killed ?? [];
  }
}
