import { noteNet } from "./net-log";

export const DEFAULT_CALL_TIMEOUT_MS = 60_000;

export interface WorkspaceFile {
  name: string;
  path: string;
  type: "file" | "dir" | "directory";
  size: number;
}

export type E2BFile = WorkspaceFile;

export interface WorkspaceExecResult {
  stdout: string;
  stderr: string;
  exit_code: number;
  sandboxId: string;
  taskId: string;
  logPath: string;
}

export type E2BExecResult = WorkspaceExecResult;

export interface SandboxHistoryMessage {
  role: string;
  content: string | null;
  thinking?: string;
  reasoning?: string;
  tool_call_id?: string;
  name?: string;
  tool_calls?: Array<{
    id: string;
    name?: string;
    type?: string;
    function?: { name: string; arguments?: string };
    args?: Record<string, unknown>;
    result?: string;
    status?: string;
  }>;
  ts?: number;
}

export interface SandboxAgentStatus {
  state?: string;
  status?: string;
  stage?: string;
  round?: number;
  total_rounds?: number;
  max_rounds?: number;
  current_tool?: string;
  finished_at?: number | null;
  error?: string | null;
  error_code?: string;
  run_id?: string;
  started_at?: number;
  completed_at?: number;
  last_progress_at?: number;
  last_heartbeat_at?: number;
  last_update?: number;
  last_token_at?: number;
  last_event_id?: number;
  runner_pid?: number;
  provider_request_id?: string;
  provider_stream?: unknown;
  exec_id?: string;
  cancel_reason?: string;
}

export interface WorkspaceBatchWriteResult {
  written: number;
  results: Array<{ path: string; bytes?: number }>;
  errors: Array<{ path: string; error: string }>;
}

export interface WorkspaceStreamChunk {
  type: "stdout" | "stderr" | "prompt" | "result";
  data?: string;
  prompt?: string;
  exit_code?: number;
}

export interface AgentStatusResponse {
  sandboxId?: string;
  noSandbox?: boolean;
  runnerAlive?: boolean;
  status: SandboxAgentStatus | null;
  history?: SandboxHistoryMessage[] | null;
  logTail?: string | null;
  sandboxTodos?: Array<Record<string, unknown>> | null;
  events?: Array<Record<string, unknown>>;
  exec?: Record<string, unknown>;
  error?: string;
}

export interface StreamMessage {
  type: string;
  data?: Record<string, unknown>;
  seq?: number;
}

export class WorkspaceError extends Error {
  status: number;
  detail?: unknown;

  constructor(message: string, status = 500, detail?: unknown) {
    super(message);
    this.name = "WorkspaceError";
    this.status = status;
    this.detail = detail;
  }
}

export const E2BError = WorkspaceError;

const _clientPool = new Map<string, WorkspaceClient>();

export function sandboxIdStorageKey(conversationId: string | null, mode: "shared" | "separate"): string {
  return `onyx_ws_${mode}_${conversationId || "shared"}`;
}

export function getWorkspaceClient(
  apiKey: string,
  conversationId: string | null = null,
  mode: "shared" | "separate" = "shared",
): WorkspaceClient {
  const k = `${apiKey}::${mode}::${conversationId || "shared"}`;
  let c = _clientPool.get(k);
  if (!c) {
    c = new WorkspaceClient(apiKey, conversationId, mode);
    _clientPool.set(k, c);
  }
  return c;
}

export const getE2BClient = getWorkspaceClient;

export function evictAllWorkspaceClients(): void {
  _clientPool.clear();
}

export const evictAllE2BClients = evictAllWorkspaceClients;

export function evictWorkspaceClient(conversationId: string | null, mode: "shared" | "separate" = "shared"): void {
  for (const key of _clientPool.keys()) {
    if (key.endsWith(`::${mode}::${conversationId || "shared"}`)) {
      _clientPool.delete(key);
    }
  }
}

export class WorkspaceClient {
  readonly apiKey: string;
  readonly conversationId: string | null;
  readonly mode: "shared" | "separate";
  private _workspaceId: string | null = null;

  get currentSandboxId(): string | null {
    return this._workspaceId;
  }

  constructor(
    apiKey: string,
    conversationId: string | null = null,
    mode: "shared" | "separate" = "shared",
  ) {
    this.apiKey = apiKey;
    this.conversationId = conversationId;
    this.mode = mode;
  }

  private async call<T = unknown>(
    action: string,
    args: Record<string, unknown> = {},
    timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  ): Promise<T> {
    const netT0 = Date.now();
    // Stateless routes: attach the browser-vault worker context so the
    // server can reach the user's Cloudflare Worker without any
    // server-side deployment state (BYOK — no DATABASE_URL).
    const { getVaultWorkerContext, getVaultWorkerRecord } = await import("./env-key");
    const { useAuthStore } = await import("@/stores");
    const uid = useAuthStore.getState().user?.id ?? undefined;
    const worker = await getVaultWorkerContext(uid);
    // WORKER AUTO-UPGRADE: the full vault record rides with the ONE action
    // that launches background jobs — the server compares the deployed
    // build against its own bundle and auto-redeploys stale Workers (the
    // "1-minute answers + file-tools-only" report). Never attached to
    // other actions: the CF token only transits where it's needed.
    const workerRecord = action === "exec_create" ? await getVaultWorkerRecord(uid) : null;
    const res = await fetch("/api/sandbox", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        apiKey: this.apiKey,
        sandboxId: this._workspaceId,
        conversationId: this.conversationId,
        sandboxMode: this.mode,
        ...(worker ? { worker } : {}),
        ...(workerRecord ? { workerRecord } : {}),
        action,
        args,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const rawText = await res.text().catch(() => "");
    noteNet(action, Date.now() - netT0, res.status, rawText.length);

    let parsed: Record<string, unknown> = {};
    try {
      parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
    } catch {
      parsed = {};
    }

    if (!res.ok) {
      throw new WorkspaceError(
        typeof parsed.error === "string" ? parsed.error : `Workspace action ${action} failed (${res.status})`,
        res.status,
        parsed,
      );
    }
    if (typeof parsed.sandboxId === "string" && parsed.sandboxId) {
      this._workspaceId = parsed.sandboxId;
    }
    return parsed as T;
  }

  peekSandboxId(): string | null {
    return this._workspaceId;
  }

  setSandboxId(sandboxId: string | null): void {
    this._workspaceId = sandboxId;
  }

  adoptSandboxId(sandboxId: string): void {
    this._workspaceId = sandboxId;
  }

  clearSandboxId(): void {
    this._workspaceId = null;
  }

  async createSandbox(): Promise<string> {
    const res = await this.call<{ sandboxId: string }>("create");
    return res.sandboxId;
  }

  async getSandboxId(): Promise<string> {
    if (this._workspaceId) return this._workspaceId;
    return this.createSandbox();
  }

  async deleteSandbox(): Promise<void> {
    await this.call("delete");
    this._workspaceId = null;
  }

  async listFiles(path = "/home/user"): Promise<WorkspaceFile[]> {
    const res = await this.call<{ files?: WorkspaceFile[] }>("list_files", { path });
    return (res.files ?? []).map((f) => ({ ...f, size: f.size ?? 0 }));
  }

  async walkFiles(): Promise<WorkspaceFile[]> {
    const res = await this.call<{ files?: WorkspaceFile[] }>("walk_files");
    return (res.files ?? []).map((f) => ({ ...f, size: f.size ?? 0 }));
  }

  async walkDirs(): Promise<string[]> {
    const res = await this.call<{ dirs?: string[] }>("walk_dirs");
    return res.dirs ?? [];
  }

  async walkFilesHashed(): Promise<Array<WorkspaceFile & { sha256: string }>> {
    const res = await this.call<{ files?: Array<WorkspaceFile & { sha256?: string }> }>("walk_hashed");
    return (res.files ?? []).map((f) => ({ ...f, size: f.size ?? 0, sha256: f.sha256 ?? "" }));
  }

  async readFile(path: string): Promise<string> {
    const res = await this.call<{ content?: string }>("read_file", { path });
    return res.content ?? "";
  }

  async readFileBytes(path: string): Promise<Blob> {
    const res = await this.call<{ base64?: string }>("read_bytes", { path });
    const bin = atob(res.base64 ?? "");
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return new Blob([out.buffer]);
  }

  async readFilesBatch(paths: string[]): Promise<{
    files: Array<{ path: string; base64: string; size: number }>;
    errors: Array<{ path: string; error: string }>;
  }> {
    const res = await this.call<{
      files?: Record<string, string> | Array<{ path: string; base64: string; size?: number }>;
      errors?: Array<{ path: string; error: string }>;
    }>("read_batch", { paths });
    if (Array.isArray(res.files)) {
      return {
        files: res.files.map((f) => ({
          path: f.path,
          base64: f.base64 ?? "",
          size: typeof f.size === "number" ? f.size : Math.floor(((f.base64 ?? "").length * 3) / 4),
        })),
        errors: Array.isArray(res.errors) ? res.errors : [],
      };
    }
    const entries = Object.entries(res.files ?? {});
    const files = entries.map(([p, content]) => {
      const encoded = typeof content === "string" ? btoa(unescape(encodeURIComponent(content))) : "";
      return { path: p, base64: encoded, size: typeof content === "string" ? content.length : 0 };
    });
    return {
      files,
      errors: Array.isArray(res.errors) ? res.errors : [],
    };
  }

  async writeFile(path: string, content: string): Promise<void> {
    await this.call("write_file", { path, content });
  }

  async batchWrite(files: Array<{ path: string; content: string }>): Promise<WorkspaceBatchWriteResult> {
    await this.call("batch_write", { files });
    return {
      written: files.length,
      results: files.map((f) => ({ path: f.path, bytes: f.content.length })),
      errors: [],
    };
  }

  async batchWriteBytes(files: Array<{ path: string; base64: string }>): Promise<WorkspaceBatchWriteResult> {
    await this.call("batch_write_bytes", { files });
    return {
      written: files.length,
      results: files.map((f) => ({ path: f.path, bytes: Math.floor((f.base64.length * 3) / 4) })),
      errors: [],
    };
  }

  async uploadFile(path: string, file: Blob): Promise<void> {
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
    await this.call("batch_write_bytes", { files: [{ path, base64: btoa(bin) }] });
  }

  async deleteFile(path: string, _recursive = false): Promise<void> {
    await this.call("delete_file", { path });
  }

  async createFolder(path: string): Promise<void> {
    await this.call("mkdir", { path });
  }

  async downloadBlob(path: string, asFolderArchive: boolean): Promise<Blob> {
    if (asFolderArchive) {
      const params = new URLSearchParams({
        action: "download",
        path,
        archive: "1",
        ...(this.conversationId ? { conversationId: this.conversationId } : {}),
        mode: this.mode,
      });
      const res = await fetch(`/api/sandbox?${params.toString()}`);
      if (!res.ok) throw new WorkspaceError(`Download failed (${res.status})`, res.status);
      return res.blob();
    }
    return this.readFileBytes(path);
  }

  async exec(
    command: string,
    opts?: { cwd?: string; timeout?: number; envs?: Record<string, string> },
  ): Promise<WorkspaceExecResult> {
    const res = await this.call<Partial<WorkspaceExecResult>>(
      "exec",
      { command, cwd: opts?.cwd, timeout: opts?.timeout, envs: opts?.envs },
      (opts?.timeout ?? 60) * 1000 + 10_000,
    );
    return {
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
      exit_code: res.exit_code ?? 0,
      sandboxId: res.sandboxId ?? (this._workspaceId || ""),
      taskId: res.taskId ?? `task_${Date.now()}`,
      logPath: res.logPath ?? "",
    };
  }

  async bgExec(command: string, opts?: { cwd?: string }): Promise<WorkspaceExecResult> {
    const res = await this.call<Partial<WorkspaceExecResult>>("exec", {
      command,
      cwd: opts?.cwd,
      background: true,
    });
    return {
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
      exit_code: res.exit_code ?? 0,
      sandboxId: res.sandboxId ?? (this._workspaceId || ""),
      taskId: res.taskId ?? `bg_${Date.now()}`,
      logPath: res.logPath ?? "",
    };
  }

  async *runCommandStream(
    command: string,
    opts?: {
      cwd?: string;
      timeout?: number;
      envs?: Record<string, string>;
      onStdout?: (chunk: string) => void;
      onStderr?: (chunk: string) => void;
    },
  ): AsyncGenerator<WorkspaceStreamChunk, WorkspaceExecResult, void> {
    const res = await this.exec(command, { cwd: opts?.cwd, timeout: opts?.timeout, envs: opts?.envs });
    if (res.stdout) {
      opts?.onStdout?.(res.stdout);
      yield { type: "stdout", data: res.stdout };
    }
    if (res.stderr) {
      opts?.onStderr?.(res.stderr);
      yield { type: "stderr", data: res.stderr };
    }
    yield { type: "result", exit_code: res.exit_code };
    return res;
  }

  async runPython(
    code: string,
    opts?: { timeout?: number; envs?: Record<string, string> },
  ): Promise<WorkspaceExecResult> {
    const res = await this.call<Partial<WorkspaceExecResult>>("run_python", {
      code,
      timeout: opts?.timeout,
      envs: opts?.envs,
    });
    return {
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
      exit_code: res.exit_code ?? 0,
      sandboxId: res.sandboxId ?? (this._workspaceId || ""),
      taskId: res.taskId ?? `py_${Date.now()}`,
      logPath: res.logPath ?? "",
    };
  }

  async *runPythonStream(
    code: string,
    opts?: {
      timeout?: number;
      envs?: Record<string, string>;
      onStdout?: (chunk: string) => void;
      onStderr?: (chunk: string) => void;
    },
  ): AsyncGenerator<WorkspaceStreamChunk, WorkspaceExecResult, void> {
    const res = await this.runPython(code, { timeout: opts?.timeout, envs: opts?.envs });
    if (res.stdout) {
      opts?.onStdout?.(res.stdout);
      yield { type: "stdout", data: res.stdout };
    }
    if (res.stderr) {
      opts?.onStderr?.(res.stderr);
      yield { type: "stderr", data: res.stderr };
    }
    yield { type: "result", exit_code: res.exit_code };
    return res;
  }

  async searchFiles(query: string, path = "/home/user"): Promise<{ matches: Array<{ path: string; line: number; text: string }> }> {
    return this.call("search_files", { query, path });
  }

  async agentDeploy(): Promise<{ ok: boolean }> {
    return this.call("agent_deploy");
  }

  async agentStart(config: unknown): Promise<Record<string, unknown>> {
    return this.call("agent_start", { config });
  }

  async agentStatus(opts?: { includeHistory?: boolean }): Promise<AgentStatusResponse> {
    return this.call("agent_status", { includeHistory: opts?.includeHistory });
  }

  async agentStop(): Promise<{ ok: boolean }> {
    return this.call("agent_stop");
  }

  async agentEnsure(runId: string): Promise<Record<string, unknown>> {
    return this.call("agent_ensure", { runId });
  }

  async execCreate(
    executionId: string,
    config: Record<string, unknown>,
  ): Promise<{ started?: boolean; queued?: boolean; sandboxId: string; executionId?: string; error?: string }> {
    return this.call("exec_create", { executionId, config });
  }

  async execGet(
    executionId: string,
    opts?: { includeHistory?: boolean },
  ): Promise<{
    noSandbox?: boolean;
    notFound?: boolean;
    runnerAlive?: boolean;
    heartbeatAgeMs?: number | null;
    terminal?: boolean;
    sandboxId?: string;
    statusProjection?: Record<string, unknown> | null;
    meta?: Record<string, unknown> | null;
    result?: Record<string, unknown> | null;
    history?: SandboxHistoryMessage[] | null;
    sandboxTodos?: Array<Record<string, unknown>> | null;
    error?: string;
  }> {
    return this.call("exec_get", { executionId, includeHistory: opts?.includeHistory });
  }

  async execEvents(
    executionId: string,
    after = -1,
  ): Promise<{ events?: Array<Record<string, unknown>>; seq?: number; next_seq?: number }> {
    return this.call("exec_events", { executionId, after });
  }

  async execCancel(executionId: string): Promise<{ ok?: boolean; status?: string }> {
    return this.call("exec_cancel", { executionId });
  }

  async execOperations(
    executionId: string,
  ): Promise<{ operations?: Array<Record<string, unknown>>; meta?: Record<string, unknown> | null }> {
    return this.call("exec_operations", { executionId });
  }

  async execRecover(
    executionId: string,
    opts?: Record<string, unknown>,
  ): Promise<{
    recovered?: boolean;
    exhausted?: boolean;
    reason?: string;
    sandboxId?: string;
    execId?: string;
    runnerVersion?: string;
    error?: string;
    [k: string]: unknown;
  }> {
    return this.call("exec_recover", { executionId, ...(opts ?? {}) });
  }

  async execDiagnostics(executionId: string): Promise<Record<string, unknown>> {
    return this.call("exec_diagnostics", { executionId });
  }

  async execList(conversationId?: string, limit = 20): Promise<{ executions?: Array<Record<string, unknown>> }> {
    return this.call("exec_list", { conversationId: conversationId ?? this.conversationId, limit });
  }

  async schedRegister(task: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.call("sched_register", { task });
  }

  async schedList(): Promise<{ tasks?: Array<Record<string, unknown>>; [k: string]: unknown }> {
    return this.call("sched_list");
  }

  async schedUpdate(id: string, fields: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.call("sched_update", { id, fields });
  }

  async schedPause(id: string): Promise<Record<string, unknown>> {
    return this.call("sched_pause", { id });
  }

  async schedResume(id: string): Promise<Record<string, unknown>> {
    return this.call("sched_resume", { id });
  }

  async schedDelete(id: string): Promise<Record<string, unknown>> {
    return this.call("sched_delete", { id });
  }

  async schedRunNow(id: string): Promise<Record<string, unknown>> {
    return this.call("sched_run_now", { id });
  }

  async schedQueue(): Promise<{ rows?: Array<Record<string, unknown>>; [k: string]: unknown }> {
    return this.call("sched_queue");
  }

  async schedInbox(
    taskId: string,
    messages: { client_id?: string; content: string; ts?: number }[],
  ): Promise<Record<string, unknown>> {
    return this.call("sched_inbox", { taskId, messages });
  }

  async schedHistory(
    taskId?: string,
    limit = 25,
  ): Promise<{ runs?: Array<Record<string, unknown>>; [k: string]: unknown }> {
    return this.call("sched_history", { taskId, limit });
  }

  async schedTaskChat(taskId: string): Promise<Record<string, unknown>> {
    return this.call("sched_task_chat", { taskId });
  }

  async schedTick(): Promise<Record<string, unknown>> {
    return this.call("sched_tick");
  }

  async keepalive(): Promise<void> {
    await this.call("keepalive");
  }

  async backupFiles(): Promise<{
    files: Array<{ path: string; content: string; size?: number; base64?: string }>;
  }> {
    const res = await this.call<{
      files?: Array<{ path: string; content: string; size?: number; base64?: string }>;
    }>("backup_files");
    return { files: res.files ?? [] };
  }

  async restoreFiles(files: Array<{ path: string; content: string }>): Promise<void> {
    await this.call("restore_files", { files });
  }

  async reset(): Promise<void> {
    await this.call("reset");
  }

  async restart(): Promise<void> {
    await this.call("restart");
  }

  async freshSandbox(): Promise<string> {
    await this.reset();
    return this.createSandbox();
  }
}

export type E2BClient = WorkspaceClient;
export const E2BClient = WorkspaceClient;
