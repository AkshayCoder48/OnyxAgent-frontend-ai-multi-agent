import type { WorkerEnv } from "./types";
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

export interface WorkerToolContext {
  env: WorkerEnv;
  workspaceId: string;
  jobId: string;
  hfRepo?: string | null;
  todos: Array<{ id: string; title: string; status: string }>;
  modifiedFiles: Set<string>;
}

export async function executeWorkerTool(
  name: string,
  args: Record<string, unknown>,
  ctx: WorkerToolContext,
): Promise<{ result: string; isError?: boolean }> {
  try {
    switch (name) {
      case "list_folder": {
        const prefix = String(args.path ?? ".").trim().replace(/^\/+/, "");
        const normPrefix = prefix === "." || prefix === "" ? "" : `${prefix.replace(/\/+$/, "")}/`;
        const index = await getWorkspaceIndex(ctx.env, ctx.workspaceId);
        const entries = Object.values(index.files)
          .filter((f) => !normPrefix || f.path.startsWith(normPrefix))
          .map((f) => ({ path: f.path, type: "file", size: f.size }));
        return {
          result: JSON.stringify({ path: prefix || ".", entries, count: entries.length }),
        };
      }
      case "read_file": {
        const path = normalizeRelPath(String(args.path ?? ""));
        const content = await readWorkspaceFile(ctx.env, ctx.workspaceId, path);
        if (content === null) {
          return { result: JSON.stringify({ error: `File not found: ${path}` }), isError: true };
        }
        return { result: JSON.stringify({ path, content }) };
      }
      case "create_file":
      case "write_file": {
        const path = normalizeRelPath(String(args.path ?? ""));
        const content = String(args.content ?? "");
        await writeWorkspaceFile(ctx.env, ctx.workspaceId, path, content);
        ctx.modifiedFiles.add(path);
        return { result: JSON.stringify({ ok: true, path, bytes: content.length }) };
      }
      case "edit_file": {
        const path = normalizeRelPath(String(args.path ?? ""));
        const oldStr = String(args.old_str ?? args.oldText ?? "");
        const newStr = String(args.new_str ?? args.newText ?? "");
        const existing = await readWorkspaceFile(ctx.env, ctx.workspaceId, path);
        if (existing === null) {
          return { result: JSON.stringify({ error: `File not found: ${path}` }), isError: true };
        }
        if (!existing.includes(oldStr)) {
          return { result: JSON.stringify({ error: `Target snippet not found in ${path}` }), isError: true };
        }
        const next = existing.replace(oldStr, newStr);
        await writeWorkspaceFile(ctx.env, ctx.workspaceId, path, next);
        ctx.modifiedFiles.add(path);
        return { result: JSON.stringify({ ok: true, path }) };
      }
      case "delete_file": {
        const path = normalizeRelPath(String(args.path ?? ""));
        await deleteWorkspaceFile(ctx.env, ctx.workspaceId, path);
        ctx.modifiedFiles.add(path);
        return { result: JSON.stringify({ ok: true, deleted: path }) };
      }
      case "create_folder": {
        const path = normalizeRelPath(String(args.path ?? ""));
        const index = await getWorkspaceIndex(ctx.env, ctx.workspaceId);
        if (!index.dirs.includes(path)) {
          index.dirs.push(path);
          await saveWorkspaceIndex(ctx.env, index);
        }
        return { result: JSON.stringify({ ok: true, dir: path }) };
      }
      case "search_files": {
        const query = String(args.query ?? args.pattern ?? "").toLowerCase();
        const index = await getWorkspaceIndex(ctx.env, ctx.workspaceId);
        const matches: Array<{ path: string; line: number; snippet: string }> = [];
        for (const p of Object.keys(index.files)) {
          if (!query) continue;
          const content = await readWorkspaceFile(ctx.env, ctx.workspaceId, p);
          if (!content) continue;
          const lines = content.split("\n");
          for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i] ?? "";
            if (line.toLowerCase().includes(query)) {
              matches.push({ path: p, line: i + 1, snippet: line.slice(0, 180) });
              if (matches.length >= 40) break;
            }
          }
          if (matches.length >= 40) break;
        }
        return { result: JSON.stringify({ query, matches }) };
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
        const pushed = await pushToHuggingFaceSnapshot(ctx.env, ctx.workspaceId, {
          explicitRepo: ctx.hfRepo,
          jobId: ctx.jobId,
          summary,
        });
        return { result: JSON.stringify(pushed), isError: !pushed.ok };
      }
      case "retrieve_workspace": {
        const restored = await restoreFromHuggingFaceIfNeeded(ctx.env, ctx.workspaceId, ctx.hfRepo);
        return { result: JSON.stringify(restored) };
      }
      case "run_terminal":
      case "run_python": {
        return {
          result: JSON.stringify({
            error:
              "This background execution runs inside a Cloudflare Worker isolate (V8 JavaScript/Web APIs + KV/Hugging Face workspace storage). Native Linux OS shell/Python processes are unavailable in Worker isolates.",
          }),
          isError: true,
        };
      }
      default: {
        return {
          result: JSON.stringify({
            error: `Tool "${name}" is not supported inside Cloudflare Worker background jobs.`,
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
      name: "list_folder",
      description: "List workspace files stored in Cloudflare KV/Hugging Face.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a file from the workspace.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Write or overwrite a workspace file.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description: "Edit a snippet inside an existing workspace file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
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
      description: "Delete a workspace file.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_files",
      description: "Search across workspace files for a text query.",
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
      description: "Persist workspace files to the user's Hugging Face dataset snapshot.",
      parameters: {
        type: "object",
        properties: { summary: { type: "string" } },
      },
    },
  },
] as const;
