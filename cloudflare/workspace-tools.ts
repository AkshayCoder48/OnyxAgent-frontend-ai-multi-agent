/**
 * Background job tool execution — E2B-backed (follow-up PRD 2026-12-24).
 *
 * The Worker orchestrates; E2B executes. Every filesystem/terminal/dev-server
 * operation below is forwarded to the job's E2B Linux sandbox through the
 * injected E2B_API_KEY. The Cloudflare KV store is NOT the workspace — it is
 * only a write-through METADATA/CONTENT MIRROR so the frontend's workspace
 * views (worker /workspace/tree + /workspace/files) and the Hugging Face
 * snapshot push (hf-sync) keep working unchanged. Durable persistence is
 * always Hugging Face; the live filesystem is always E2B.
 *
 * Continuity: the sandbox id lives in the shared mutable `sandboxRef`
 * (seeded from the job checkpoint by job-processor) so every checkpoint
 * persists the current E2B sandbox identifier and the next consumer slice
 * reconnects instead of recreating.
 */
import type { Sandbox } from "@e2b/code-interpreter";
import {
  ensureSandbox,
  listWorkspaceFiles,
  MIRROR_MAX_FILE_BYTES,
  MIRROR_MAX_FILES,
  MIRROR_MAX_TOTAL_BYTES,
  readTextFile,
  relPath,
  runCommand,
  runPython,
  shQuote,
  writeTextFile,
  deleteFile as e2bDeleteFile,
  WORKSPACE_ROOT,
} from "./e2b-client";
import {
  deleteWorkspaceFile,
  getWorkspaceIndex,
  normalizeRelPath,
  pushToHuggingFaceSnapshot,
  readWorkspaceFile,
  restoreFromHuggingFaceIfNeeded,
  saveWorkspaceIndex,
  writeWorkspaceFile,
} from "./hf-sync";
import { seedSandboxPrerequisites } from "./sandbox-bootstrap";
import type { WorkerEnv } from "./types";

export interface WorkerToolContext {
  env: WorkerEnv;
  workspaceId: string;
  jobId: string;
  hfRepo?: string | null;
  todos: Array<{ id: string; title: string; status: string }>;
  modifiedFiles: Set<string>;
  /** Shared mutable sandbox slot (seeded from the checkpoint; read back at
   *  checkpoint time). Holds the live handle once a tool needed E2B. */
  sandboxRef: { sandboxId: string | null; sandbox: Sandbox | null };
  /** Per-submission E2B key fallback (from the browser vault). */
  e2bApiKey?: string;
  /** The app's public origin — the search tool drives the app's /api/search
   *  engine (the same unified Yandex → Miklium → DuckDuckGo ladder the
   *  in-app tool uses). */
  appUrl?: string;
}

/** Empty-path semantics (the `{ "path": "" } → "Path is required" }
 * report): listing/inspection operations treat an empty path as the
 * workspace ROOT; operations that need a concrete target answer with an
 * actionable error that tells the model exactly what to pass. */
export function normalizeOptionalPath(raw: string): string {
  const cleaned = raw.trim();
  const withoutTrailing = cleaned.replace(/\/+$/, "");
  if (
    !cleaned ||
    !withoutTrailing ||
    withoutTrailing === "." ||
    withoutTrailing === "/" ||
    withoutTrailing === "/home/user"
  ) {
    return ".";
  }
  return normalizeRelPath(cleaned);
}

const PATH_REQUIRED_HINT =
  "path is required — pass a path RELATIVE to the workspace root /home/user, e.g. 'Onyx.md', 'skills/MASTER-INDEX.md', 'reports/q3.md'. To see what exists, call list_folder with path '.' (the workspace root).";

async function resolveCaseInsensitive(
  sandbox: Sandbox,
  relPath: string,
): Promise<string | null> {
  const slash = relPath.lastIndexOf("/");
  const dir = slash === -1 ? "." : relPath.slice(0, slash);
  const name = slash === -1 ? relPath : relPath.slice(slash + 1);
  if (!name) return null;
  try {
    const res = await runCommand(sandbox, {
      command: `cd ${shQuote(dir)} 2>/dev/null && find . -maxdepth 1 -type f -iname ${shQuote(name)} | head -n 1`,
      timeoutMs: 15_000,
    });
    const hit = res.stdout.trim().replace(/^\.\//, "");
    return hit || null;
  } catch {
    return null;
  }
}

/** Get (or create) the job's E2B sandbox, reconnecting when possible. */
async function getSandbox(ctx: WorkerToolContext): Promise<Sandbox> {
  if (ctx.sandboxRef.sandbox) return ctx.sandboxRef.sandbox;
  const handle = await ensureSandbox(ctx.env, {
    jobId: ctx.jobId,
    priorSandboxId: ctx.sandboxRef.sandboxId,
    submissionKey: ctx.e2bApiKey,
  });
  ctx.sandboxRef.sandbox = handle.sandbox;
  ctx.sandboxRef.sandboxId = handle.sandboxId;
  if (!handle.reused) {
    // Fresh sandbox → materialize the persistent workspace (KV mirror, which
    // restoreFromHuggingFaceIfNeeded keeps synced from the HF snapshot)
    // into the Linux filesystem. Continuation slices skip this (reused).
    await materializeMirrorIntoSandbox(ctx);
  }
  // THE SIDEBAR PARITY FIX (2026-12-26): the background sandbox must carry
  // the SAME prerequisites the foreground lane seeds — /home/user/Onyx.md +
  // the 56-skill master library. Before this, a background agent could
  // not read Onyx.md or any skill while the sidebar showed them (the two
  // lanes ran different-content sandboxes). Version-stamped: a reused,
  // up-to-date sandbox costs two tiny bounded reads; a fresh sandbox
  // (or a pre-fix one) seeds fully.
  await seedSandboxPrerequisites(handle.sandbox, { appUrl: ctx.appUrl });
  return handle.sandbox;
}

/** Write the KV mirror's files into a freshly created sandbox. */
async function materializeMirrorIntoSandbox(ctx: WorkerToolContext): Promise<void> {
  const index = await getWorkspaceIndex(ctx.env, ctx.workspaceId);
  const paths = Object.keys(index.files).slice(0, MIRROR_MAX_FILES);
  for (const p of paths) {
    const meta = index.files[p];
    if (!meta || meta.size > MIRROR_MAX_FILE_BYTES) continue;
    const content = await readWorkspaceFile(ctx.env, ctx.workspaceId, p);
    if (content === null) continue;
    try {
      await writeTextFile(ctx.sandboxRef.sandbox as Sandbox, p, content);
    } catch {
      // best-effort per file — the snapshot restore continues
    }
  }
}

/** Pull the sandbox filesystem back into the KV mirror before an HF push so
 *  terminal-created files (npm scaffolds, build output, git clones…) are
 *  persisted too — E2B stays the source of truth at persistence time. */
async function syncSandboxToMirror(ctx: WorkerToolContext): Promise<{ files: number; skipped: number }> {
  const sandbox = await getSandbox(ctx);
  const files = await listWorkspaceFiles(sandbox);
  const index = await getWorkspaceIndex(ctx.env, ctx.workspaceId);
  let synced = 0;
  let skipped = 0;
  let total = 0;
  for (const f of files.slice(0, MIRROR_MAX_FILES)) {
    if (f.size > MIRROR_MAX_FILE_BYTES) {
      skipped += 1;
      continue;
    }
    if (total + f.size > MIRROR_MAX_TOTAL_BYTES) {
      skipped += 1;
      continue;
    }
    const existing = index.files[f.path];
    if (existing && existing.size === f.size && existing.updatedAt > 0) {
      // same size — assume unchanged (cheap heuristic; edited files change size)
      continue;
    }
    try {
      const read = await readTextFile(sandbox, f.path);
      if (!read) continue;
      await writeWorkspaceFile(ctx.env, ctx.workspaceId, f.path, read.content);
      ctx.modifiedFiles.add(f.path);
      total += f.size;
      synced += 1;
    } catch {
      skipped += 1;
    }
  }
  return { files: synced, skipped };
}

export async function executeWorkerTool(
  name: string,
  args: Record<string, unknown>,
  ctx: WorkerToolContext,
): Promise<{ result: string; isError?: boolean }> {
  try {
    switch (name) {
      case "list_folder": {
        const sandbox = await getSandbox(ctx);
        // Empty path = the workspace ROOT (the old code threw
        // "Path is required" — the exact reported failure).
        const prefix = normalizeOptionalPath(String(args.path ?? ".")).replace(/\/+$/, "");
        const res = await runCommand(sandbox, {
          command: `find ${prefix === "." || prefix === "" ? "." : prefix} -type f -printf '%s\\t%p\\n' | sort -k2 | head -n 400`,
          timeoutMs: 20_000,
        });
        const entries = res.stdout
          .split("\n")
          .map((line) => /^(\d+)\t(.+)$/.exec(line.trim()))
          .filter((m): m is RegExpExecArray => Boolean(m))
          .map((m) => ({ path: (m[2] ?? "").replace(/^\.\//, ""), type: "file", size: Number(m[1]) || 0 }));
        return {
          result: JSON.stringify({ path: prefix || ".", entries, count: entries.length }),
        };
      }
      case "read_file": {
        // Validate arguments BEFORE resolving the sandbox — an argument
        // error must not burn a sandbox creation.
        const rawPath = String(args.path ?? "").trim();
        if (!rawPath) {
          return { result: JSON.stringify({ error: PATH_REQUIRED_HINT }), isError: true };
        }
        const sandbox = await getSandbox(ctx);
        const path = normalizeRelPath(rawPath);
        let read = await readTextFile(sandbox, path);
        if (read === null) {
          // Linux is case-sensitive but models write Onyx.md / ONYX.md /
          // onyx.md interchangeably — try the case-insensitive sibling
          // before reporting not-found.
          const resolved = await resolveCaseInsensitive(sandbox, path);
          if (resolved && resolved !== path) read = await readTextFile(sandbox, resolved);
        }
        if (read === null) {
          return {
            result: JSON.stringify({
              error: `File not found: ${path} — call list_folder with path '.' to see the workspace root (Onyx.md and skills/ live there).`,
            }),
            isError: true,
          };
        }
        // write-through mirror (foreground UI can preview the file)
        try {
          await writeWorkspaceFile(ctx.env, ctx.workspaceId, path, read.content);
        } catch { /* mirror is best-effort */ }
        return { result: JSON.stringify({ path, content: read.content }) };
      }
      case "create_file":
      case "write_file": {
        const rawPath = String(args.path ?? "").trim();
        if (!rawPath) {
          return { result: JSON.stringify({ error: PATH_REQUIRED_HINT }), isError: true };
        }
        const sandbox = await getSandbox(ctx);
        const path = normalizeRelPath(rawPath);
        const content = String(args.content ?? "");
        // Parent directories are created automatically ('reports/q3.md'
        // works without a prior create_folder).
        const slash = path.lastIndexOf("/");
        if (slash > 0) {
          await runCommand(sandbox, {
            command: `mkdir -p ${shQuote(path.slice(0, slash))}`,
            timeoutMs: 10_000,
          }).catch(() => undefined);
        }
        await writeTextFile(sandbox, path, content);
        ctx.modifiedFiles.add(path);
        try {
          await writeWorkspaceFile(ctx.env, ctx.workspaceId, path, content);
        } catch { /* mirror is best-effort */ }
        return { result: JSON.stringify({ ok: true, path, bytes: content.length }) };
      }
      case "edit_file": {
        const rawPath = String(args.path ?? "").trim();
        if (!rawPath) {
          return { result: JSON.stringify({ error: PATH_REQUIRED_HINT }), isError: true };
        }
        const sandbox = await getSandbox(ctx);
        const path = normalizeRelPath(rawPath);
        const oldStr = String(args.old_str ?? args.oldText ?? "");
        const newStr = String(args.new_str ?? args.newText ?? "");
        let existing = await readTextFile(sandbox, path);
        if (existing === null) {
          const resolved = await resolveCaseInsensitive(sandbox, path);
          if (resolved && resolved !== path) existing = await readTextFile(sandbox, resolved);
        }
        if (existing === null) {
          return { result: JSON.stringify({ error: `File not found: ${path}` }), isError: true };
        }
        if (!existing.content.includes(oldStr)) {
          return { result: JSON.stringify({ error: `Target snippet not found in ${path}` }), isError: true };
        }
        const next = existing.content.replace(oldStr, newStr);
        await writeTextFile(sandbox, path, next);
        ctx.modifiedFiles.add(path);
        try {
          await writeWorkspaceFile(ctx.env, ctx.workspaceId, path, next);
        } catch { /* mirror is best-effort */ }
        return { result: JSON.stringify({ ok: true, path }) };
      }
      case "delete_file": {
        const rawPath = String(args.path ?? "").trim();
        if (!rawPath) {
          return { result: JSON.stringify({ error: PATH_REQUIRED_HINT }), isError: true };
        }
        const sandbox = await getSandbox(ctx);
        const path = normalizeRelPath(rawPath);
        await e2bDeleteFile(sandbox, path);
        ctx.modifiedFiles.add(path);
        try {
          await deleteWorkspaceFile(ctx.env, ctx.workspaceId, path);
        } catch { /* mirror is best-effort */ }
        return { result: JSON.stringify({ ok: true, deleted: path }) };
      }
      case "create_folder": {
        const rawPath = String(args.path ?? "").trim();
        if (!rawPath || rawPath === "." || rawPath === "/") {
          return {
            result: JSON.stringify({
              error: "path is required — pass the folder to create, relative to the workspace root /home/user (e.g. 'reports' or 'src/components').",
            }),
            isError: true,
          };
        }
        const sandbox = await getSandbox(ctx);
        const path = normalizeRelPath(rawPath);
        const res = await runCommand(sandbox, { command: `mkdir -p ${path}`, timeoutMs: 15_000 });
        if (res.exitCode !== 0) {
          return { result: JSON.stringify({ error: res.stderr || "mkdir failed" }), isError: true };
        }
        const index = await getWorkspaceIndex(ctx.env, ctx.workspaceId);
        if (!index.dirs.includes(path)) {
          index.dirs.push(path);
          await saveWorkspaceIndex(ctx.env, index);
        }
        return { result: JSON.stringify({ ok: true, dir: path }) };
      }
      case "search_files": {
        const sandbox = await getSandbox(ctx);
        const query = String(args.query ?? args.pattern ?? "");
        if (!query) return { result: JSON.stringify({ query, matches: [] }) };
        const res = await runCommand(sandbox, {
          command: `grep -rn -i -I --exclude-dir=node_modules --exclude-dir=.git -e ${JSON.stringify(query)} . | head -n 40 || true`,
          timeoutMs: 30_000,
        });
        const matches = res.stdout
          .split("\n")
          .filter(Boolean)
          .slice(0, 40)
          .map((line) => {
            const sep = line.indexOf(":");
            const second = line.indexOf(":", sep + 1);
            if (sep < 0 || second < 0) return { line: line.slice(0, 180) };
            return {
              path: line.slice(0, sep),
              line: Number(line.slice(sep + 1, second)) || 0,
              snippet: line.slice(second + 1).slice(0, 180),
            };
          });
        return { result: JSON.stringify({ query, matches }) };
      }
      case "run_terminal": {
        const sandbox = await getSandbox(ctx);
        const command = String(args.command ?? args.cmd ?? "");
        if (!command.trim()) {
          return { result: JSON.stringify({ error: "Empty command" }), isError: true };
        }
        const timeoutMs = typeof args.timeout_ms === "number" ? args.timeout_ms : undefined;
        const background = args.background === true;
        const res = await runCommand(sandbox, { command, timeoutMs, background });
        return {
          result: JSON.stringify({
            ok: res.exitCode === 0,
            exit_code: res.exitCode,
            stdout: res.stdout.slice(0, 30_000),
            stderr: res.stderr.slice(0, 10_000),
          }),
          isError: res.exitCode !== 0,
        };
      }
      case "run_python": {
        const sandbox = await getSandbox(ctx);
        const code = String(args.code ?? "");
        if (!code.trim()) {
          return { result: JSON.stringify({ error: "Empty code" }), isError: true };
        }
        const res = await runPython(sandbox, {
          code,
          timeoutMs: typeof args.timeout_ms === "number" ? args.timeout_ms : undefined,
        });
        return {
          result: JSON.stringify({
            ok: res.exitCode === 0,
            exit_code: res.exitCode,
            stdout: res.stdout.slice(0, 30_000),
            stderr: res.stderr.slice(0, 10_000),
          }),
          isError: res.exitCode !== 0,
        };
      }
      case "web_fetch": {
        const url = String(args.url ?? "").trim();
        if (!/^https?:\/\//i.test(url)) {
          return { result: JSON.stringify({ error: "Invalid HTTP/HTTPS URL" }), isError: true };
        }
        const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
        const text = (await res.text()).slice(0, 32_000);
        return { result: JSON.stringify({ url, status: res.status, content: text }) };
      }
      case "search": {
        // 2026-12-25 ("no tools other than file tools work in background
        // jobs"): the model's system prompt is the FULL app prompt — it
        // tells the model to research the web, but this lane never had a
        // search implementation. Drive the app's own /api/search proxy
        // (the same unified Yandex → Miklium → DuckDuckGo engine the
        // in-app tool and the E2B headless runner both use), so web
        // research works in background jobs with zero extra credentials.
        const appUrl = (ctx.appUrl ?? "").trim().replace(/\/+$/, "");
        if (!appUrl) {
          return {
            result: JSON.stringify({
              query: String(args.query ?? ""),
              type: String(args.type ?? "web"),
              results: [],
              count: 0,
              message:
                "Search unavailable: this deployment did not send its public app URL with the job. Web research needs the app server reachable.",
            }),
          };
        }
        const query = String(args.query ?? "").trim();
        const type = String(args.type ?? "web");
        if (!query && type !== "reverse_image") {
          return { result: JSON.stringify({ error: "Query is required" }), isError: true };
        }
        const sp = new URLSearchParams({ q: query, type, limit: String(Math.min(Number(args.limit ?? 10) || 10, 50)) });
        if (args.page) sp.set("page", String(args.page));
        if (args.imageUrl) sp.set("image", String(args.imageUrl));
        if (args.domain) sp.set("domain", String(args.domain));
        if (args.region) sp.set("region", String(args.region));
        if (args.language) sp.set("language", String(args.language));
        if (args.sortBy) sp.set("sort_by", String(args.sortBy));
        if (args.safeSearch !== undefined) sp.set("safe_search", String(args.safeSearch));
        try {
          const res = await fetch(`${appUrl}/api/search?${sp.toString()}`, {
            headers: { accept: "application/json" },
            signal: AbortSignal.timeout(30_000),
          });
          const bodyText = (await res.text()).slice(0, 60_000);
          if (!res.ok) {
            return {
              result: JSON.stringify({ query, type, results: [], count: 0, message: `Search engine returned ${res.status}: ${bodyText.slice(0, 160)}` }),
            };
          }
          return { result: bodyText };
        } catch (err) {
          return {
            result: JSON.stringify({
              query,
              type,
              results: [],
              count: 0,
              message: `Search couldn't be reached just now (${err instanceof Error ? err.message : String(err)}). Try again in a moment.`,
            }),
          };
        }
      }
      case "datetime": {
        // The model has no clock — the foreground app has a datetime tool
        // and the background lane now has the same answer.
        const now = new Date();
        const tz = String(args.timezone ?? "UTC");
        try {
          const fmt = new Intl.DateTimeFormat("en-GB", {
            timeZone: tz,
            dateStyle: "full",
            timeStyle: "long",
          });
          return {
            result: JSON.stringify({
              iso: now.toISOString(),
              timezone: tz,
              readable: fmt.format(now),
              epoch_ms: now.getTime(),
            }),
          };
        } catch {
          return {
            result: JSON.stringify({
              iso: now.toISOString(),
              timezone: "UTC",
              readable: now.toUTCString(),
              epoch_ms: now.getTime(),
              note: `Unknown timezone "${tz}" — returned UTC.`,
            }),
          };
        }
      }
      case "manage_todo": {
        const action = String(args.action ?? "list");
        if (action === "create") {
          const id = `todo_${Math.random().toString(36).slice(2, 8)}`;
          ctx.todos.push({
            id,
            title: String(args.title ?? "Untitled task"),
            status: String(args.status ?? "pending"),
          });
          return { result: JSON.stringify({ ok: true, id, todos: ctx.todos }) };
        }
        if (action === "update") {
          const id = String(args.id ?? "");
          const target = ctx.todos.find((t) => t.id === id);
          if (target) {
            if (typeof args.status === "string") target.status = args.status;
            if (typeof args.title === "string") target.title = args.title;
          }
          return { result: JSON.stringify({ ok: Boolean(target), todos: ctx.todos }) };
        }
        if (action === "clear") {
          ctx.todos.length = 0;
          return { result: JSON.stringify({ ok: true, todos: [] }) };
        }
        return { result: JSON.stringify({ todos: ctx.todos }) };
      }
      case "push_workspace": {
        const summary = typeof args.summary === "string" ? args.summary : undefined;
        // E2B is the source of truth — sync it into the KV mirror first so
        // terminal-created files reach the HF snapshot too.
        const synced = await syncSandboxToMirror(ctx);
        const pushed = await pushToHuggingFaceSnapshot(ctx.env, ctx.workspaceId, {
          explicitRepo: ctx.hfRepo,
          jobId: ctx.jobId,
          summary,
        });
        return {
          result: JSON.stringify({ ...pushed, sandboxSync: synced }),
          isError: !pushed.ok,
        };
      }
      case "retrieve_workspace": {
        const restored = await restoreFromHuggingFaceIfNeeded(ctx.env, ctx.workspaceId, ctx.hfRepo);
        // If a sandbox is already live for this job, materialize the freshly
        // restored files into it; if not, the next tool call creates one and
        // materialization happens at creation.
        if (ctx.sandboxRef.sandbox) {
          await materializeMirrorIntoSandbox(ctx);
        }
        return { result: JSON.stringify(restored) };
      }
      default: {
        return {
          result: JSON.stringify({
            error: `Tool "${name}" is not supported inside Cloudflare background jobs.`,
          }),
          isError: true,
        };
      }
    }
  } catch (err) {
    return {
      result: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
      isError: true,
    };
  }
}

export const WORKER_TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "run_terminal",
      description:
        "Execute a terminal command in the job's E2B Linux sandbox (real shell: package installs, builds, git, dev servers, file ops). Long-lived processes (dev servers, watchers) should pass background=true.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to run" },
          timeout_ms: { type: "number", description: "Optional timeout in milliseconds (default 120000)" },
          background: { type: "boolean", description: "Detach under nohup (log: /tmp/onyx-bg.log)" },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_python",
      description: "Execute Python code inside the E2B sandbox.",
      parameters: {
        type: "object",
        properties: {
          code: { type: "string" },
          timeout_ms: { type: "number" },
        },
        required: ["code"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_folder",
      description:
        "List files in a folder of the E2B sandbox workspace (the SAME workspace the app's File System sidebar shows). Paths are RELATIVE to the workspace root /home/user. path '' or '.' lists the workspace root, where Onyx.md and skills/ live.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Folder path relative to /home/user. Empty string or '.' = the workspace root. Nested paths like 'skills/anthropic' work too.",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read a UTF-8 text file from the E2B sandbox workspace (the SAME workspace the File System sidebar shows). Paths are RELATIVE to /home/user — the operating manual is 'Onyx.md', the skill index is 'skills/MASTER-INDEX.md'. Case-insensitive fallback: 'ONYX.md' resolves to 'Onyx.md'.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Required. File path relative to /home/user, e.g. 'Onyx.md', 'skills/MASTER-INDEX.md'. To see what exists, call list_folder with path '.'.",
          },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description:
        "Write or overwrite a workspace file in the E2B sandbox. Paths are RELATIVE to the workspace root /home/user (e.g. 'reports/q3.md'). Directories are created automatically.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Required. File path relative to /home/user, e.g. 'notes.md'." },
          content: { type: "string" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "Edit a snippet inside an existing workspace file (find-and-replace). Paths are RELATIVE to /home/user.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Required. File path relative to /home/user." },
          old_str: { type: "string" },
          new_str: { type: "string" },
        },
        required: ["path", "old_str", "new_str"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_file",
      description: "Delete a workspace file. Paths are RELATIVE to /home/user.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Required. File path relative to /home/user." } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_folder",
      description: "Create a folder (mkdir -p) in the workspace. Paths are RELATIVE to /home/user.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Required. Folder to create, relative to /home/user (e.g. 'reports')." } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_files",
      description: "Grep across workspace files for a text query.",
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_fetch",
      description: "Fetch an HTTP/HTTPS URL cleanly.",
      parameters: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "manage_todo",
      description: "Create, update, list, or clear execution task items.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string" },
          id: { type: "string" },
          title: { type: "string" },
          status: { type: "string" },
        },
        required: ["action"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "push_workspace",
      description: "Persist the E2B sandbox workspace to the user's Hugging Face dataset snapshot.",
      parameters: {
        type: "object",
        properties: { summary: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "retrieve_workspace",
      description: "Restore the latest Hugging Face workspace snapshot into the job's E2B sandbox.",
      parameters: {
        type: "object",
        properties: {},
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search",
      description:
        "Unified external search — ONE tool for every search type. type=web: general web results (titles, URLs, descriptions). type=images: find pictures. type=videos: find videos. type=suggestions: autocomplete. ALWAYS use this for external research; pick the type that matches the ask (pictures need images, videos need videos — never substitute web results).",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query (required except for reverse_image)." },
          type: {
            type: "string",
            enum: ["web", "images", "videos", "reverse_image", "suggestions"],
            description: "What to search: web (pages/information), images, videos, reverse_image (pages holding a picture — pass imageUrl), suggestions.",
          },
          limit: { type: "number", description: "Max results (default 10, max 50)" },
          page: { type: "number", description: "Result page (default 1)" },
          imageUrl: { type: "string", description: "reverse_image only: a direct public link of the picture." },
          domain: { type: "string", description: "web only: site to search on (yandex.com default)." },
          region: { type: "number", description: "web/suggestions: Yandex region id (84 United States)." },
          language: { type: "string", description: "suggestions only: en (default) or tr." },
          sortBy: { type: "string", description: "web/videos: best_match (default) or newest_first." },
          safeSearch: { type: "boolean", description: "true filters adult content; false returns unfiltered results." },
        },
        required: ["type"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "datetime",
      description:
        "Get the current date and time (the model has no clock — use this whenever 'today', 'now', or relative dates matter). Pass a timezone for local time.",
      parameters: {
        type: "object",
        properties: {
          timezone: { type: "string", description: "IANA timezone (e.g. Asia/Kolkata, America/New_York). Default UTC." },
        },
      },
    },
  },
] as const;
