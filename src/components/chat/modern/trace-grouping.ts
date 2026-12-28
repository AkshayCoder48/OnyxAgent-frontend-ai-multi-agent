/**
 * TRACE GROUPING — the Modern tool UI's data layer.
 *
 * Two responsibilities:
 *
 *  1. WORKED-SECTION SEPARATION (PRD "Modern Tool UI" §6 + §8): the
 *     conversation's chronological FlowItems are split into alternating
 *     segments —
 *       · a "worked" segment = a maximal run of CONSECUTIVE thinking/tool
 *         items (five back-to-back tool calls stay in ONE section);
 *       · a "text" segment = normal assistant text, which ENDS the current
 *         worked section and renders as an ordinary message bubble;
 *       · any later tool execution opens a NEW worked section.
 *     The grouping is purely event-order based (never time intervals),
 *     never merges across turns, preserves chronology, and never emits
 *     an empty section.
 *
 *  2. UNIVERSAL TOOL MAPPING (PRD §5): every registered tool name maps
 *     to a TraceToolKind (the icon family) + a friendly actionLabel +
 *     the primary argument chip, with a generic fallback that renders
 *     unknown/custom tools normally instead of breaking.
 */

import type { FlowItem } from "../activity-bar";
import type { ToolCall } from "@/types";

// ── The trace step model (the supplied implementation's shape, extended
//    with the real execution states PRD §10 requires) ────────────────────────

/** The icon family — see ./trace-icons.tsx (ToolIcon dispatches on this). */
export type TraceToolKind =
  | "read_file"
  | "edit_file"
  | "create_file"
  | "delete_file"
  | "folder"
  | "grep"
  | "bash"
  | "python"
  | "web_search"
  | "browser"
  | "image"
  | "subagent"
  | "todo"
  | "skill"
  | "mcp"
  | "database"
  | "git"
  | "chat"
  | "env"
  | "shield"
  | "clock"
  | "chart"
  | "memory"
  | "workspace"
  | "upload"
  | "ocr"
  | "ask_user"
  | "generic";

export type TraceStepStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface BaseTraceStep {
  id: string;
  status?: TraceStepStatus;
}

export interface ThoughtTraceStep extends BaseTraceStep {
  type: "thought";
  label: string;
  preview: string;
  fullText: string;
  durationMs?: number;
}

export interface ToolTraceStep extends BaseTraceStep {
  type: "tool";
  toolKind: TraceToolKind;
  actionLabel: string;
  target: string;
  durationMs: number;
  inputSummary: Record<string, string | number | boolean>;
  outputPreview: string;
  outputLabel?: string;
}

export type TraceStep = ThoughtTraceStep | ToolTraceStep;

export type WorkedSegment =
  | {
      kind: "worked";
      /** Stable segment key (first item's part id — stable React key). */
      id: string;
      steps: TraceStep[];
      /** The section has at least one pending/running step, or the turn
       *  is live and this is the last section (live thinking tail). */
      isRunning: boolean;
      /** Wall-clock span of the section's own steps, in ms. */
      workedMs: number | null;
      /** Sum of the section's thinking spans, in ms. */
      thoughtMs: number | null;
      /** The section's earliest live start (for the running-seconds tick). */
      startedAt?: number;
    }
  | { kind: "text"; partId: string; text: string };

// ── Timestamps ─────────────────────────────────────────────────────────────

/** Normalize a stamp (seconds or epoch-ms) to epoch-ms. */
function normMs(t: number | undefined): number | undefined {
  if (typeof t !== "number" || !Number.isFinite(t) || t <= 0) return undefined;
  return t < 1e11 ? Math.round(t * 1000) : Math.round(t);
}

// ── Universal tool mapping ──────────────────────────────────────────────────

/** The primary argument chip for a tool row (monospace, first meaningful). */
export function primaryTarget(name: string, args: Record<string, unknown>): string {
  const pick = (...keys: string[]): string | null => {
    for (const k of keys) {
      const v = args?.[k];
      if (typeof v === "string" && v.trim()) return v;
    }
    return null;
  };
  const base = pick(
    "path",
    "file_path",
    "command",
    "cmd",
    "query",
    "q",
    "url",
    "name",
    "pattern",
    "code",
    "skill",
    "repo",
    "target",
    "folder",
    "dir",
    "prompt",
  );
  if (base) {
    const t = base.replace(/\s+/g, " ").trim();
    return t.length > 72 ? `${t.slice(0, 72)}…` : t;
  }
  // Fallback: the first string argument of any key.
  for (const v of Object.values(args ?? {})) {
    if (typeof v === "string" && v.trim()) {
      const t = v.replace(/\s+/g, " ").trim();
      return t.length > 72 ? `${t.slice(0, 72)}…` : t;
    }
  }
  return "";
}

interface ToolVisual {
  kind: TraceToolKind;
  actionLabel: string;
}

/** Exact-name visual mapping for the registered tool families. */
const TOOL_VISUALS: Record<string, ToolVisual> = {
  // Files — read / create / edit / delete / move
  read_file: { kind: "read_file", actionLabel: "Read file" },
  read_file_section: { kind: "read_file", actionLabel: "Read file" },
  list_folder: { kind: "folder", actionLabel: "Listed folder" },
  create_folder: { kind: "folder", actionLabel: "Created folder" },
  delete_folder: { kind: "folder", actionLabel: "Deleted folder" },
  move_file: { kind: "folder", actionLabel: "Moved file" },
  write_file: { kind: "create_file", actionLabel: "Created file" },
  create_file: { kind: "create_file", actionLabel: "Created file" },
  create_file_chunk: { kind: "create_file", actionLabel: "Appended file" },
  edit_file: { kind: "edit_file", actionLabel: "Edited file" },
  delete_file: { kind: "delete_file", actionLabel: "Deleted file" },
  send_file: { kind: "folder", actionLabel: "Sent file" },
  send_folder: { kind: "folder", actionLabel: "Sent folder" },
  verify_path: { kind: "folder", actionLabel: "Checked path" },

  // Terminals
  run_terminal: { kind: "bash", actionLabel: "Ran bash" },
  bash: { kind: "bash", actionLabel: "Ran bash" },
  run_python: { kind: "python", actionLabel: "Ran python" },
  run_build: { kind: "bash", actionLabel: "Ran build" },
  run_tests: { kind: "bash", actionLabel: "Ran tests" },
  run_lint: { kind: "bash", actionLabel: "Ran lint" },
  run_typecheck: { kind: "bash", actionLabel: "Ran typecheck" },
  run_diagnostics: { kind: "bash", actionLabel: "Ran diagnostics" },
  e2b_exec: { kind: "bash", actionLabel: "Ran command" },

  // Web
  web_search: { kind: "web_search", actionLabel: "Searched the web" },
  search: { kind: "web_search", actionLabel: "Searched" },
  image_search: { kind: "web_search", actionLabel: "Searched images" },
  video_search: { kind: "web_search", actionLabel: "Searched videos" },
  web_fetch: { kind: "browser", actionLabel: "Fetched page" },
  webcmd: { kind: "browser", actionLabel: "Browsed" },
  use_browser: { kind: "browser", actionLabel: "Browsed" },
  browser_eval: { kind: "browser", actionLabel: "Browsed" },
  inspect_elements: { kind: "browser", actionLabel: "Inspected page" },

  // Images / media
  generate_image: { kind: "image", actionLabel: "Generated image" },
  media_generation: { kind: "image", actionLabel: "Generated media" },
  preview_image: { kind: "image", actionLabel: "Previewed image" },
  image_preview: { kind: "image", actionLabel: "Previewed image" },
  inspect_image: { kind: "image", actionLabel: "Inspected image" },

  // Subagents
  spawn_subagent: { kind: "subagent", actionLabel: "Spawned subagent" },
  poll_subagent: { kind: "subagent", actionLabel: "Checked subagent" },
  query_subagent: { kind: "subagent", actionLabel: "Chatted subagent" },
  steer_subagent: { kind: "subagent", actionLabel: "Steered subagent" },
  complete_subagent: { kind: "subagent", actionLabel: "Completed subagent" },
  cancel_subagent: { kind: "subagent", actionLabel: "Cancelled subagent" },
  list_subagents: { kind: "subagent", actionLabel: "Listed subagents" },
  set_subagent_config: { kind: "subagent", actionLabel: "Set subagent up" },
  manage_subagent_chat: { kind: "subagent", actionLabel: "Subagent chat" },

  // Todos
  manage_todo: { kind: "todo", actionLabel: "Updated todos" },
  manage_todos: { kind: "todo", actionLabel: "Updated todos" },
  show_todo: { kind: "todo", actionLabel: "Read todos" },

  // Skills
  manage_skill: { kind: "skill", actionLabel: "Managed skills" },
  list_skill: { kind: "skill", actionLabel: "Listed skills" },
  load_skill: { kind: "skill", actionLabel: "Loaded skill" },
  read_skill: { kind: "skill", actionLabel: "Read skill" },

  // MCP / integrations
  mcp_call_tool: { kind: "mcp", actionLabel: "Called MCP" },
  mcp_search_tools: { kind: "mcp", actionLabel: "Searched MCP" },
  composio_execute_tool: { kind: "mcp", actionLabel: "Ran integration" },
  composio_search_tools: { kind: "mcp", actionLabel: "Searched integrations" },
  composio_connect_platform: { kind: "mcp", actionLabel: "Connected integration" },
  composio_upload_file: { kind: "mcp", actionLabel: "Uploaded to integration" },

  // Databases / storage
  manage_database: { kind: "database", actionLabel: "Managed database" },
  inspect_database: { kind: "database", actionLabel: "Inspected database" },
  schema_upsert: { kind: "database", actionLabel: "Upserted schema" },
  kv_get: { kind: "database", actionLabel: "Read KV" },
  kv_set: { kind: "database", actionLabel: "Set KV" },
  kv_list: { kind: "database", actionLabel: "Listed KV" },
  kv_delete: { kind: "database", actionLabel: "Deleted KV" },
  storage_read: { kind: "database", actionLabel: "Read storage" },
  storage_write: { kind: "database", actionLabel: "Wrote storage" },
  storage_list: { kind: "database", actionLabel: "Listed storage" },
  storage_delete: { kind: "database", actionLabel: "Deleted storage" },
  storage_metadata: { kind: "database", actionLabel: "Read storage meta" },

  // Git / workspace
  git_commit: { kind: "git", actionLabel: "Committed" },
  git_pull: { kind: "git", actionLabel: "Pulled" },
  push_workspace: { kind: "git", actionLabel: "Pushed workspace" },
  fuse_snapshots: { kind: "git", actionLabel: "Fused snapshots" },
  search_snapshots: { kind: "git", actionLabel: "Searched snapshots" },
  retrieve_workspace: { kind: "workspace", actionLabel: "Retrieved workspace" },
  analyze_workspace: { kind: "workspace", actionLabel: "Analyzed workspace" },
  workspace_sync: { kind: "workspace", actionLabel: "Synced workspace" },

  // Chats
  manage_chats: { kind: "chat", actionLabel: "Managed chats" },
  read_chat: { kind: "chat", actionLabel: "Read chat" },
  chat_inspect: { kind: "chat", actionLabel: "Inspected chat" },
  local_chats: { kind: "chat", actionLabel: "Read local chats" },
  search_documents: { kind: "chat", actionLabel: "Searched documents" },

  // Environment
  manage_env_var: { kind: "env", actionLabel: "Managed env" },
  env_get: { kind: "env", actionLabel: "Read env" },
  env_set: { kind: "env", actionLabel: "Set env" },
  env_list: { kind: "env", actionLabel: "Listed env" },
  env_delete: { kind: "env", actionLabel: "Deleted env" },

  // Security
  security_audit: { kind: "shield", actionLabel: "Audited security" },
  solve_captcha: { kind: "shield", actionLabel: "Solved captcha" },
  bypass_cloudflare: { kind: "shield", actionLabel: "Bypassed check" },
  cf_clearance: { kind: "shield", actionLabel: "Cleared check" },

  // Time
  current_datetime: { kind: "clock", actionLabel: "Read the clock" },

  // Charts / apps
  create_chart: { kind: "chart", actionLabel: "Created chart" },
  chart: { kind: "chart", actionLabel: "Rendered chart" },
  create_app: { kind: "workspace", actionLabel: "Created app" },
  manage_preview: { kind: "workspace", actionLabel: "Managed preview" },
  start_preview: { kind: "workspace", actionLabel: "Started preview" },
  run_diagnostics_app: { kind: "workspace", actionLabel: "Ran diagnostics" },
  code_app: { kind: "workspace", actionLabel: "Ran app tool" },
  code_database: { kind: "database", actionLabel: "Ran db tool" },
  code_diagnostics: { kind: "bash", actionLabel: "Ran diagnostics" },
  code_preview: { kind: "workspace", actionLabel: "Previewed" },
  code_web_session: { kind: "browser", actionLabel: "Ran web session" },

  // Memory
  manage_memory: { kind: "memory", actionLabel: "Managed memory" },
  project_memory: { kind: "memory", actionLabel: "Read project memory" },
  memory: { kind: "memory", actionLabel: "Memory" },

  // Uploads
  list_uploaded_files: { kind: "upload", actionLabel: "Listed uploads" },
  read_uploaded_file: { kind: "upload", actionLabel: "Read upload" },
  upload_file: { kind: "upload", actionLabel: "Uploaded file" },

  // OCR / documents
  ocr_document: { kind: "ocr", actionLabel: "Read document" },

  // ask_user
  ask_user: { kind: "ask_user", actionLabel: "Asked" },
};

/** Fuzzy fallbacks for names the exact table doesn't carry (custom tools,
 *  dynamically registered tools, future tools). */
function fuzzyVisual(name: string): ToolVisual {
  const n = name.toLowerCase();
  if (n.includes("python")) return { kind: "python", actionLabel: "Ran python" };
  if (n.includes("bash") || n.includes("terminal") || n.includes("exec"))
    return { kind: "bash", actionLabel: "Ran command" };
  if (n.includes("search")) return { kind: "web_search", actionLabel: "Searched" };
  if (n.includes("browser") || n.includes("web") || n.includes("fetch") || n.includes("url"))
    return { kind: "browser", actionLabel: "Browsed" };
  if (n.includes("image") || n.includes("video") || n.includes("media") || n.includes("photo"))
    return { kind: "image", actionLabel: "Generated media" };
  if (n.includes("file") || n.includes("folder") || n.includes("path") || n.includes("dir"))
    return { kind: "read_file", actionLabel: "File operation" };
  if (n.includes("subagent") || n.includes("agent") || n.includes("swarm"))
    return { kind: "subagent", actionLabel: "Subagent" };
  if (n.includes("skill")) return { kind: "skill", actionLabel: "Ran skill" };
  if (n.includes("todo") || n.includes("task") || n.includes("plan"))
    return { kind: "todo", actionLabel: "Planned" };
  if (n.includes("mcp") || n.includes("composio") || n.includes("integration"))
    return { kind: "mcp", actionLabel: "Integration" };
  if (n.includes("database") || n.includes("db") || n.includes("kv") || n.includes("storage") || n.includes("schema"))
    return { kind: "database", actionLabel: "Database" };
  if (n.includes("git") || n.includes("commit") || n.includes("push") || n.includes("pull"))
    return { kind: "git", actionLabel: "Git" };
  if (n.includes("chat") || n.includes("message") || n.includes("conversation"))
    return { kind: "chat", actionLabel: "Chat" };
  if (n.includes("env") || n.includes("var") || n.includes("secret") || n.includes("key"))
    return { kind: "env", actionLabel: "Environment" };
  if (n.includes("security") || n.includes("audit") || n.includes("captcha") || n.includes("cloudflare"))
    return { kind: "shield", actionLabel: "Security" };
  if (n.includes("time") || n.includes("date"))
    return { kind: "clock", actionLabel: "Time" };
  if (n.includes("chart") || n.includes("graph") || n.includes("plot"))
    return { kind: "chart", actionLabel: "Chart" };
  if (n.includes("memory") || n.includes("recall") || n.includes("knowledge"))
    return { kind: "memory", actionLabel: "Memory" };
  if (n.includes("workspace") || n.includes("project") || n.includes("snapshot"))
    return { kind: "workspace", actionLabel: "Workspace" };
  if (n.includes("upload") || n.includes("attachment") || n.includes("download"))
    return { kind: "upload", actionLabel: "Upload" };
  if (n.includes("ocr") || n.includes("scan") || n.includes("document") || n.includes("pdf"))
    return { kind: "ocr", actionLabel: "Document" };
  if (n.includes("ask") || n.includes("user") || n.includes("question"))
    return { kind: "ask_user", actionLabel: "Asked" };
  return { kind: "generic", actionLabel: "Ran tool" };
}

/** The visual spec (icon family + action label) for a tool name. */
export function visualForTool(name: string): ToolVisual {
  return TOOL_VISUALS[name] ?? fuzzyVisual(name ?? "");
}

// ── Step building ───────────────────────────────────────────────────────────

/** Map the app's ToolCall status onto the trace's execution states. */
export function traceStatusFor(tc: ToolCall): TraceStepStatus {
  switch (tc.status) {
    case "pending":
    case "awaiting_approval":
      return "pending";
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "error":
    case "timed_out":
      return "failed";
    case "cancelled":
      return "cancelled";
    default:
      return "completed";
  }
}

/** Flatten args into the drawer's k: v lines (values stringified). */
export function inputSummaryFor(
  args: Record<string, unknown> | null | undefined,
  maxEntries = 12,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  const entries = Object.entries(args ?? {}).slice(0, maxEntries);
  for (const [k, v] of entries) {
    if (v === null || v === undefined) {
      out[k] = "";
    } else if (typeof v === "string") {
      out[k] = v.length > 400 ? `${v.slice(0, 400)}…` : v;
    } else if (typeof v === "number" || typeof v === "boolean") {
      out[k] = v;
    } else {
      const s = JSON.stringify(v);
      out[k] = s.length > 400 ? `${s.slice(0, 400)}…` : s;
    }
  }
  return out;
}

/** The drawer's output preview (string results verbatim, objects JSON). */
export function outputPreviewFor(tc: ToolCall, cap = 6000): string {
  if (tc.status === "running" || tc.status === "pending") {
    const live = [tc.streamingOutput, tc.streamingError].filter(Boolean).join("\n");
    return live.length ? live.slice(0, cap) : "";
  }
  const r = tc.result;
  let text: string;
  if (typeof r === "string") {
    text = r;
  } else if (r === null || r === undefined) {
    text = "";
  } else {
    try {
      text = JSON.stringify(r, null, 2);
    } catch {
      text = String(r);
    }
  }
  if (text.length > cap) {
    return `${text.slice(0, cap)}\n… (${text.length.toLocaleString()} chars)`;
  }
  return text;
}

/** Build one ToolTraceStep from a ToolCall. */
export function toolStepFor(tc: ToolCall, id: string): ToolTraceStep {
  const visual = visualForTool(tc.name ?? "");
  const start = normMs(tc.startedAt);
  const end = normMs(tc.endedAt);
  const running = tc.status === "running" || tc.status === "pending";
  const durationMs =
    end !== undefined && start !== undefined && end > start
      ? end - start
      : running && start !== undefined
        ? Math.max(0, Date.now() - start)
        : 0;
  return {
    id,
    type: "tool",
    status: traceStatusFor(tc),
    toolKind: visual.kind,
    actionLabel: visual.actionLabel,
    target: primaryTarget(tc.name ?? "", tc.args ?? {}),
    durationMs,
    inputSummary: inputSummaryFor(tc.args),
    outputPreview: outputPreviewFor(tc),
  };
}

/** Build one ThoughtTraceStep from a thinking FlowItem. */
export function thoughtStepFor(
  it: Extract<FlowItem, { kind: "thinking" }>,
): ThoughtTraceStep {
  const preview = (it.text ?? "").replace(/\s+/g, " ").trim();
  return {
    id: it.partId,
    type: "thought",
    status: it.open ? "running" : "completed",
    label: it.open ? "Thinking" : "Thinking process",
    preview: preview.slice(0, 80),
    fullText: it.text ?? "",
    durationMs:
      it.startedAt !== undefined && it.endedAt !== undefined && it.endedAt > it.startedAt
        ? it.endedAt - it.startedAt
        : undefined,
  };
}

// ── Worked-section separation ──────────────────────────────────────────────

/**
 * Split the chronological flow into worked/text segments (PRD §6 + §8).
 *
 * Rules (event-order based, never time based):
 *   1. Consecutive tool/thinking items belong to the SAME section.
 *   2. A text item ENDS the current section and becomes its own segment.
 *   3. Any subsequent tool execution opens a NEW section.
 *   4. Sections never merge across assistant turns (each call walks one
 *      message's items).
 *   5. Chronological order is preserved; no empty sections are emitted.
 */
export function buildWorkedSections(
  items: readonly FlowItem[],
): WorkedSegment[] {
  const segments: WorkedSegment[] = [];
  let current: {
    steps: TraceStep[];
    first: number | undefined;
    last: number | undefined;
    thoughtMs: number;
    thoughtCount: number;
    anyLive: boolean;
    startedAt: number | undefined;
  } | null = null;

  const closeCurrent = () => {
    if (!current || current.steps.length === 0) {
      current = null;
      return;
    }
    const span =
      current.first !== undefined && current.last !== undefined && current.last > current.first
        ? current.last - current.first
        : null;
    segments.push({
      kind: "worked",
      id: `worked-${current.steps[0]!.id}`,
      steps: current.steps,
      isRunning: current.anyLive,
      workedMs: span,
      thoughtMs: current.thoughtCount > 0 ? current.thoughtMs : null,
      startedAt: current.startedAt,
    });
    current = null;
  };

  const seenToolIds = new Set<string>();
  for (const it of items) {
    if (it.kind === "text") {
      // Normal assistant text ends the current worked section.
      closeCurrent();
      segments.push({ kind: "text", partId: it.partId, text: it.text });
      continue;
    }
    if (it.kind === "thinking") {
      const s = normMs(it.startedAt);
      const e = normMs(it.endedAt);
      if (s === undefined) {
        // A live/unknown-start thinking run still counts from now.
        if (!current) current = emptySection();
        current.steps.push(thoughtStepFor(it));
        current.anyLive = current.anyLive || it.open;
        continue;
      }
      if (!current) current = emptySection();
      if (current.first === undefined || s < current.first) current.first = s;
      if (current.last === undefined || (e ?? s) > current.last) current.last = e ?? s;
      if (current.startedAt === undefined || s < current.startedAt) current.startedAt = s;
      if (s !== undefined && e !== undefined && e > s) current.thoughtMs += e - s;
      current.thoughtCount++;
      current.steps.push(thoughtStepFor(it));
      current.anyLive = current.anyLive || it.open;
      continue;
    }
    // Tool item.
    const tc = it.toolCall;
    if (!tc || !tc.name || tc.name.startsWith("pending-")) continue;
    if (tc.id) {
      if (seenToolIds.has(tc.id)) continue;
      seenToolIds.add(tc.id);
    }
    if (!current) current = emptySection();
    const s = normMs(tc.startedAt);
    const e = normMs(tc.endedAt) ?? (tc.status === "running" ? Date.now() : undefined);
    if (s !== undefined) {
      if (current.first === undefined || s < current.first) current.first = s;
      if (current.startedAt === undefined || s < current.startedAt) current.startedAt = s;
    }
    if (e !== undefined) {
      if (current.last === undefined || e > current.last) current.last = e;
    }
    current.steps.push(toolStepFor(tc, it.partId));
    if (tc.status === "running" || tc.status === "pending" || tc.status === "awaiting_approval") {
      current.anyLive = true;
    }
  }
  closeCurrent();
  return segments;
}

function emptySection() {
  return {
    steps: [] as TraceStep[],
    first: undefined as number | undefined,
    last: undefined as number | undefined,
    thoughtMs: 0,
    thoughtCount: 0,
    anyLive: false,
    startedAt: undefined as number | undefined,
  };
}

/** Compact duration: 45ms · 1.2s · 12s · 2m 34s (the reference style). */
export function formatTraceMs(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  if (m < 60) return `${m}m ${s.toString().padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${(m % 60).toString().padStart(2, "0")}m`;
}
