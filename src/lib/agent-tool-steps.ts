import type { LucideIcon } from "lucide-react";
import {
  BarChart3,
  Brain,
  Clock,
  FileMinus,
  FilePlus,
  FileSearch,
  FolderOpen,
  Globe,
  ListChecks,
  ListTodo,
  MessageCircleQuestion,
  PenLine,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import type { ToolCall } from "@/types";
import type { TimelineStat, TimelineStep } from "@/components/assistant-ui/elements/tool-timeline";
import type { FileTreeNode } from "@/components/assistant-ui/elements/file-tree";
import type { DiffLine } from "@/components/assistant-ui/elements/code-diff";
import { toolDisplayName } from "@/lib/tool-display-names";
import { resolveEffectiveToolCall } from "@/lib/agent/tool-umbrella";

/**
 * Shared derivation for the assistant-ui "tool use" elements —
 * `ToolTimeline`, `FileTree` and `CodeDiff` — turning a list of raw tool
 * calls into the shapes those props-driven components consume.
 *
 * Used by:
 *  - `CollapsibleToolGroup` (chat message flow): one ToolTimeline per
 *    consecutive group of tool calls, verbs/chips/stats derived here.
 *  - `TimelineDialog` (header zoomed view): the whole session as one trace.
 *  - `MessageItem`: the end-of-turn FileTree ("N files changed").
 *  - `ToolCallCard`: the `edit_file` CodeDiff.
 *
 * Dependency-free (only types + icons) — safe to import anywhere.
 */

// ---------------------------------------------------------------------------
// Verbs — one per tool name (past tense, assistant-ui recipe).
// ---------------------------------------------------------------------------

interface VerbRule {
  verb: string;
  icon: LucideIcon;
}

export const VERB_RULES: Record<string, VerbRule> = {
  read_file: { verb: "Read", icon: FileSearch },
  read_file_section: { verb: "Read", icon: FileSearch },
  read_uploaded_file: { verb: "Read", icon: FileSearch },
  list_uploaded_files: { verb: "Read", icon: FileSearch },
  verify_path: { verb: "Read", icon: FileSearch },
  web_search: { verb: "Searched", icon: Search },
  image_search: { verb: "Searched", icon: Search },
  video_search: { verb: "Searched", icon: Search },
  search_documents: { verb: "Searched", icon: Search },
  search_workspace: { verb: "Searched", icon: Search },
  run_terminal: { verb: "Ran", icon: Terminal },
  run_python: { verb: "Ran", icon: Terminal },
  edit_file: { verb: "Edited", icon: PenLine },
  create_file: { verb: "Created", icon: FilePlus },
  write_file: { verb: "Wrote", icon: FilePlus },
  create_file_chunk: { verb: "Wrote", icon: FilePlus },
  delete_file: { verb: "Deleted", icon: FileMinus },
  list_folder: { verb: "Listed", icon: FolderOpen },
  list_files: { verb: "Listed", icon: FolderOpen },
  list_workspace_files: { verb: "Listed", icon: FolderOpen },
  manage_todo: { verb: "Planned", icon: ListTodo },
  manage_todos: { verb: "Planned", icon: ListTodo },
  show_todo: { verb: "Listed", icon: ListChecks },
  web_fetch: { verb: "Fetched", icon: Globe },
  fetch_url: { verb: "Fetched", icon: Globe },
  create_chart: { verb: "Charted", icon: BarChart3 },
  ask_user: { verb: "Asked", icon: MessageCircleQuestion },
  // Memory + time (client-side tools — always available).
  memory_save: { verb: "Remembered", icon: Brain },
  memory_list: { verb: "Listed", icon: Brain },
  memory_search: { verb: "Recalled", icon: Brain },
  get_current_datetime: { verb: "Checked", icon: Clock },
  current_datetime: { verb: "Checked", icon: Clock },
  // Merged multi-function tools (tool-count cap) — each maps to the old
  // family it absorbed (verbs stay generic; the action rides the chip via
  // toolChip()'s args.action fallback).
  manage_memory: { verb: "Remembered", icon: Brain },
  manage_env_var: { verb: "Set", icon: Wrench },
  manage_skill: { verb: "Managed", icon: Wrench },
  manage_mcp: { verb: "Managed", icon: Globe },
  manage_custom_tool: { verb: "Built", icon: Wrench },
  manage_subagent_chat: { verb: "Managed", icon: MessageCircleQuestion },
  manage_chats: { verb: "Read", icon: FileSearch },
  ocr_document: { verb: "Read", icon: FileSearch },
};

/** Tools that change a file in the workspace (feed FileTree + timeline stats). */
export const FILE_TOOLS = new Set([
  "edit_file",
  "create_file",
  "write_file",
  "create_file_chunk",
  "delete_file",
]);

/** Plain UI label for an unmapped tool (never a raw registry identifier). */
function humanize(name: string): string {
  return toolDisplayName(name);
}

/** The primary argument shown as a step's chip. */
export function toolChip(toolCall: ToolCall): string {
  const args = toolCall.args ?? {};
  const candidates = [
    "path",
    "file_path",
    "command",
    "code",
    "query",
    "url",
    "filename",
    "file_name",
    "name",
    "todo_id",
    "content",
    "prompt",
    "title",
  ];
  for (const key of candidates) {
    const v = args[key];
    if (typeof v === "string" && v.trim()) {
      // Truncate long values so chips never blow the layout (PRD §27).
      return v.length > 42 ? `${v.slice(0, 39)}…` : v;
    }
  }
  // show_todo → the requested IDs (or "all").
  if (toolCall.name === "show_todo") {
    const ids =
      (Array.isArray(args.todo_ids) && args.todo_ids) ||
      (Array.isArray(args.todoIds) && args.todoIds) ||
      [];
    return ids.length ? ids.map(String).join(", ") : "all todos";
  }
  if (typeof args.action === "string") return args.action;
  // No chip-worthy argument — the plain UI label, never the raw identifier.
  return toolDisplayName(toolCall.name);
}

/** Best-effort object view of a tool result (handles JSON-string results). */
function asObject(result: unknown): Record<string, unknown> | null {
  if (result == null) return null;
  if (typeof result === "object") return result as Record<string, unknown>;
  if (typeof result === "string") {
    try {
      const parsed = JSON.parse(result);
      return typeof parsed === "object" && parsed !== null
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** File path a tool touched, or null. */
function touchedFile(toolCall: ToolCall): string | null {
  const args = toolCall.args ?? {};
  const file =
    (typeof args.path === "string" && args.path) ||
    (typeof args.file_path === "string" && args.file_path) ||
    null;
  return file && file.trim() ? file : null;
}

/** Shorten a path for chip display (keep the tail — filenames matter most). */
function shortPath(file: string, max = 28): string {
  return file.length > max ? `…${file.slice(-(max - 2))}` : file;
}

/** True when a tool call finished successfully (no error, not in flight). */
function landed(toolCall: ToolCall): boolean {
  if (toolCall.status !== "completed") return false;
  const parsed = asObject(toolCall.result);
  if (parsed && parsed.error !== undefined) return false;
  return true;
}

/** File-change stat for file-affecting tools, with counts when derivable. */
export function fileStat(toolCall: ToolCall): TimelineStat | null {
  if (!FILE_TOOLS.has(toolCall.name)) return null;
  // Only LANDED changes count — a failed write never touched the file, and
  // the UI must never claim a state the app hasn't reached.
  if (!landed(toolCall)) return null;
  const file = touchedFile(toolCall);
  if (!file) return null;
  let added: number | undefined;
  let removed: number | undefined;
  if (toolCall.name === "edit_file") {
    const args = toolCall.args ?? {};
    const find = typeof args.find === "string" ? args.find : "";
    const replace = typeof args.replace === "string" ? args.replace : "";
    if (find) removed = countLines(find);
    if (replace) added = countLines(replace);
    // Only report counts when the edit actually landed (replacements > 0).
    const parsed = asObject(toolCall.result);
    const reps =
      typeof parsed?.replacements === "number" ? parsed.replacements : undefined;
    if (parsed && reps === 0) {
      added = undefined;
      removed = undefined;
    }
  } else if (
    toolCall.name === "create_file" ||
    toolCall.name === "write_file" ||
    toolCall.name === "create_file_chunk"
  ) {
    const args = toolCall.args ?? {};
    const content = typeof args.content === "string" ? args.content : "";
    if (content) added = countLines(content);
  }
  return { file: shortPath(file), added, removed };
}

/** Line count that doesn't count the phantom line after a trailing newline. */
function countLines(text: string): number {
  if (!text) return 0;
  return text.replace(/\n$/, "").split("\n").length;
}

// ---------------------------------------------------------------------------
// ToolTimeline derivation.
// ---------------------------------------------------------------------------

export interface TimelineDerivation {
  steps: TimelineStep[];
  stats: TimelineStat[];
  filesChanged: number;
}

/**
 * Turn a list of tool calls into the ToolTimeline props: one step (verb,
 * chip, icon) per call, plus aggregated file-change stats.
 */
export function deriveTimeline(toolCalls: readonly ToolCall[]): TimelineDerivation {
  const steps: TimelineStep[] = [];
  const stats = new Map<string, TimelineStat>();
  for (const tc of toolCalls) {
    if (!tc || !tc.name || tc.name.startsWith("pending-")) continue;
    // STABLE IDENTITY (MASTER PRD §5): every step carries its tool_call_id —
    // never an array index — so streaming updates and reloads reconcile
    // into the same row.
    steps.push(timelineStepFor(tc));
    const stat = fileStat(tc);
    if (stat) {
      const prev = stats.get(stat.file);
      stats.set(stat.file, {
        file: stat.file,
        added: (prev?.added ?? 0) + (stat.added ?? 0) || undefined,
        removed: (prev?.removed ?? 0) + (stat.removed ?? 0) || undefined,
      });
    }
  }
  return { steps, stats: [...stats.values()], filesChanged: stats.size };
}

// ---------------------------------------------------------------------------
// FileTree derivation — "everything a run touched, as a tree".
// ---------------------------------------------------------------------------

export interface FileTreeDerivation {
  nodes: FileTreeNode[];
  totalAdditions: number;
  totalDeletions: number;
  /** Distinct files (kind: "file" rows) — folder headers never count. */
  fileCount: number;
}

/**
 * Build the FileTree row list from file-affecting tool calls.
 *
 * Every distinct touched file becomes one `kind: "file"` row (additions /
 * deletions aggregated across calls — e.g. a file written in 5 chunks sums
 * to one row). Each distinct parent folder becomes a static `kind:
 * "folder"` header row placed before its files, in first-touch order.
 * `depth` is assigned per node: a file's depth is its parent's segment
 * count; a folder's depth is (its own segment count − 1). Root files have
 * no folder header and depth 0.
 */
export function deriveFileTree(toolCalls: readonly ToolCall[]): FileTreeDerivation {
  // Aggregate per full path, in first-touch order.
  interface FileEntry {
    path: string;
    name: string;
    additions: number;
    deletions: number;
    hasCounts: boolean;
  }
  const files = new Map<string, FileEntry>();
  for (const tc of toolCalls) {
    if (!tc || !tc.name || !FILE_TOOLS.has(tc.name)) continue;
    // Only LANDED changes become tree rows — the tree answers "everything a
    // run TOUCHED", and a failed write touched nothing.
    if (!landed(tc)) continue;
    const path = touchedFile(tc);
    if (!path) continue;
    const name = path.split("/").pop() ?? path;
    let additions = 0;
    let deletions = 0;
    if (tc.name === "edit_file") {
      const args = tc.args ?? {};
      const find = typeof args.find === "string" ? args.find : "";
      const replace = typeof args.replace === "string" ? args.replace : "";
      const parsed = asObject(tc.result);
      const reps = typeof parsed?.replacements === "number" ? parsed.replacements : 1;
      if (parsed && reps === 0) continue; // edit didn't land — not a change
      if (find) deletions += countLines(find) * Math.max(1, reps);
      if (replace) additions += countLines(replace) * Math.max(1, reps);
    } else if (
      tc.name === "create_file" ||
      tc.name === "write_file" ||
      tc.name === "create_file_chunk"
    ) {
      const args = tc.args ?? {};
      const content = typeof args.content === "string" ? args.content : "";
      if (content) additions += countLines(content);
    } else if (tc.name === "delete_file") {
      // No line counts available — the file row itself is the signal.
    }
    const prev = files.get(path);
    if (prev) {
      prev.additions += additions;
      prev.deletions += deletions;
      prev.hasCounts = prev.hasCounts || additions > 0 || deletions > 0;
    } else {
      files.set(path, {
        path,
        name,
        additions,
        deletions,
        hasCounts: additions > 0 || deletions > 0,
      });
    }
  }

  // Group files by parent folder, folders in first-touch order.
  const folderOrder: string[] = [];
  const byFolder = new Map<string, FileEntry[]>();
  for (const [path, entry] of files) {
    const idx = path.lastIndexOf("/");
    const folder = idx === -1 ? "." : path.slice(0, idx);
    if (!byFolder.has(folder)) {
      byFolder.set(folder, []);
      folderOrder.push(folder);
    }
    byFolder.get(folder)!.push(entry);
  }

  const nodes: FileTreeNode[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const folder of folderOrder) {
    if (folder !== ".") {
      const segments = folder.split("/");
      nodes.push({
        path: folder,
        name: folder,
        depth: segments.length - 1,
        kind: "folder",
      });
    }
    const fileDepth = folder === "." ? 0 : folder.split("/").length;
    for (const entry of byFolder.get(folder)!) {
      nodes.push({
        path: entry.path,
        name: entry.name,
        depth: fileDepth,
        kind: "file",
        // Omitted (not zero) when no counts were derivable — e.g. deletions
        // without line info (FileTree recipe: "omitted, not shown as zero").
        additions: entry.hasCounts && entry.additions > 0 ? entry.additions : undefined,
        deletions: entry.hasCounts && entry.deletions > 0 ? entry.deletions : undefined,
      });
      totalAdditions += entry.additions;
      totalDeletions += entry.deletions;
    }
  }

  return {
    nodes,
    totalAdditions,
    totalDeletions,
    fileCount: files.size,
  };
}

// ---------------------------------------------------------------------------
// CodeDiff derivation — an `edit_file` call's find/replace as a diff.
// ---------------------------------------------------------------------------

export interface EditDiff {
  filename: string;
  additions: number;
  deletions: number;
  lines: DiffLine[];
}

/**
 * Turn an `edit_file` tool call into CodeDiff props: the `find` string's
 * lines as removals and the `replace` string's lines as additions. All diff
 * lines are rendered without truncation.
 * Returns null when the call isn't a completed, successful edit_file.
 */
export function deriveEditDiff(toolCall: ToolCall): EditDiff | null {
  if (toolCall.name !== "edit_file" || toolCall.status !== "completed") return null;
  const args = toolCall.args ?? {};
  const path = typeof args.path === "string" ? args.path : null;
  const find = typeof args.find === "string" ? args.find : null;
  const replace = typeof args.replace === "string" ? args.replace : null;
  if (!path || find === null || replace === null) return null;

  // The edit must have landed — a "substring not found" result is not a
  // change, and errors fall back to the raw view.
  const parsed = asObject(toolCall.result);
  if (parsed) {
    if (parsed.error !== undefined) return null;
    if (parsed.replacements === 0) return null;
  }

  const removedLines = find ? find.split("\n") : [];
  const addedLines = replace ? replace.split("\n") : [];
  const lines: DiffLine[] = [
    ...removedLines.map((text) => ({ kind: "removed" as const, text })),
    ...addedLines.map((text) => ({ kind: "added" as const, text })),
  ];

  return {
    filename: path,
    additions: addedLines.length,
    deletions: removedLines.length,
    lines,
  };
}

// ---------------------------------------------------------------------------
// Elapsed clock — "0:04" style (m:ss) for AgentStatus.
// ---------------------------------------------------------------------------

/** Seconds → `m:ss` (the AgentStatus docs' elapsed format). */
export function formatClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// Consecutive-group presentation registry (MASTER PRD Parts 3, 7 + user
// directive 2026-12-19: "Ran"-limited group vocabulary).
//
// One ToolTimeline renders each run of CONSECUTIVE tool calls; these pure
// helpers derive that group's presentation — never a raw registry
// identifier on screen.
// ---------------------------------------------------------------------------

/** Presentation family: classifies a tool for the "Ran N commands · N
 *  tools" group labels (commands vs everything else). */
interface ToolFamily {
  /** Past-tense verb ("Read", "Ran"). */
  verb: string;
  /** The noun the verb acts on ("File", "Command", "Web"). */
  noun: string;
  /** Countable nouns pluralize ("2 Files"); mass nouns use "×N" ("Web ×3"). */
  countable: boolean;
  /** Workspace ops use the PRD2 summary format ("2 Workspace Push"). */
  workspace?: "push" | "retrieve";
}

/** Effective tool name → aggregation family. Effective (umbrella-resolved)
 *  names only — classifyGroupCall resolves first. Keep aligned with
 *  VERB_RULES above (the verb shown aggregated matches the step's verb). */
const TOOL_FAMILIES: Record<string, ToolFamily> = {
  read_file: { verb: "Read", noun: "File", countable: true },
  read_file_section: { verb: "Read", noun: "File", countable: true },
  read_uploaded_file: { verb: "Read", noun: "File", countable: true },
  list_uploaded_files: { verb: "Read", noun: "File", countable: true },
  verify_path: { verb: "Read", noun: "File", countable: true },

  web_search: { verb: "Searched", noun: "Web", countable: false },
  image_search: { verb: "Searched", noun: "Web", countable: false },
  video_search: { verb: "Searched", noun: "Web", countable: false },
  search_documents: { verb: "Searched", noun: "Web", countable: false },
  search_workspace: { verb: "Searched", noun: "Web", countable: false },

  run_terminal: { verb: "Ran", noun: "Command", countable: true },
  run_python: { verb: "Ran", noun: "Python", countable: false },
  run_build: { verb: "Ran", noun: "Command", countable: true },
  run_tests: { verb: "Ran", noun: "Command", countable: true },
  run_lint: { verb: "Ran", noun: "Command", countable: true },
  run_typecheck: { verb: "Ran", noun: "Command", countable: true },
  run_diagnostics: { verb: "Ran", noun: "Command", countable: true },
  code_diagnostics: { verb: "Ran", noun: "Command", countable: true },
  webcmd: { verb: "Ran", noun: "Command", countable: true },

  edit_file: { verb: "Edited", noun: "File", countable: true },
  write_file: { verb: "Updated", noun: "File", countable: true },
  create_file: { verb: "Created", noun: "File", countable: true },
  create_file_chunk: { verb: "Updated", noun: "File", countable: true },
  delete_file: { verb: "Removed", noun: "File", countable: true },
  delete_folder: { verb: "Removed", noun: "File", countable: true },
  move_file: { verb: "Moved", noun: "File", countable: true },
  rename_file: { verb: "Moved", noun: "File", countable: true },
  list_folder: { verb: "Inspected", noun: "Directory", countable: true },
  list_files: { verb: "Inspected", noun: "Directory", countable: true },
  list_workspace_files: { verb: "Inspected", noun: "Directory", countable: true },
  create_folder: { verb: "Created", noun: "Directory", countable: true },

  // PRD2 §3 — the workspace summary vocabulary, exactly: "2 Workspace Push",
  // "3 Workspace Retrieve".
  push_workspace: { verb: "Pushed", noun: "Workspace", countable: false, workspace: "push" },
  retrieve_workspace: { verb: "Retrieved", noun: "Workspace", countable: false, workspace: "retrieve" },
  analyze_workspace: { verb: "Analyzed", noun: "Workspace", countable: false },
  analyse_workspace: { verb: "Analyzed", noun: "Workspace", countable: false },
  capture_checkpoint: { verb: "Checkpointed", noun: "Workspace", countable: false },
  restore_checkpoint: { verb: "Restored", noun: "Workspace", countable: false },

  web_fetch: { verb: "Retrieved", noun: "Page", countable: true },
  fetch_url: { verb: "Retrieved", noun: "Page", countable: true },
  use_browser: { verb: "Browsed", noun: "Web", countable: false },
  browser_navigate: { verb: "Browsed", noun: "Web", countable: false },
  screenshot: { verb: "Captured", noun: "Screenshot", countable: true },
  capture_screenshot: { verb: "Captured", noun: "Screenshot", countable: true },

  ocr_document: { verb: "Extracted", noun: "Text", countable: false },
  analyze_image: { verb: "Analyzed", noun: "Image", countable: true },
  generate_image: { verb: "Generated", noun: "Image", countable: true },
  image_generation: { verb: "Generated", noun: "Image", countable: true },
  video_generation: { verb: "Generated", noun: "Video", countable: true },
  process_video: { verb: "Processed", noun: "Video", countable: true },

  upload_file: { verb: "Uploaded", noun: "File", countable: true },
  download_file: { verb: "Downloaded", noun: "File", countable: true },
  api_request: { verb: "Called", noun: "API", countable: true },
};

/** The presentation call — umbrella-resolved so `files {action:"read_file"}`
 *  aggregates like a granular `read_file`. */
export function presentationToolCall(toolCall: ToolCall): ToolCall {
  return resolveEffectiveToolCall(toolCall);
}

/** True when the (umbrella-resolved) tool is a terminal-style command
 * execution — commands carry their preview / their count inside the
 * "Ran …" labels; every other tool is a plain "tool". */
function isCommandTool(effName: string): boolean {
  if (effName === "run_python") return true;
  const family = TOOL_FAMILIES[effName];
  if (family?.noun === "Command") return true;
  // Umbrella families with a "Ran" verb (managed command-ish umbrellas)
  // count as commands too.
  const rule = VERB_RULES[effName];
  return rule?.verb === "Ran";
}

/** A single command's PREVIEW for the lone-call label ("Ran cd /tmp && …")
 * — the raw command/code text, truncated like a chip. null when the call
 * carries no readable command (the label falls back to a count). */
function commandPreview(eff: ToolCall): string | null {
  const args = eff.args ?? {};
  const v = args.command ?? args.code;
  if (typeof v !== "string" || !v.trim()) return null;
  const t = v.trim();
  return t.length > 42 ? `${t.slice(0, 39)}…` : t;
}

/**
 * The group's resting label (user directive 2026-12-19: tool groups are
 * LIMITED to "Ran …" vocabulary — never "Working"/"Worked", never the old
 * multi-verb aggregation):
 *
 *   "Ran 2 commands"  ·  "Ran 3 tools"  ·  "Ran 2 commands · 1 tool"
 *
 * Summarizes the COMPLETE group without discarding execution history — the
 * expanded timeline always shows every call. Deduplicates by tool_call_id
 * (replays never inflate the label).
 */
export function toolGroupRestingLabel(calls: readonly ToolCall[]): string {
  const seen = new Set<string>();
  let commands = 0;
  let tools = 0;
  for (const raw of calls) {
    if (!raw || !raw.name || raw.name.startsWith("pending-")) continue;
    const id = raw.id;
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    const eff = presentationToolCall(raw);
    if (isCommandTool(eff.name ?? "")) commands += 1;
    else tools += 1;
  }
  const parts: string[] = [];
  if (commands > 0) {
    parts.push(`${commands} command${commands === 1 ? "" : "s"}`);
  }
  if (tools > 0) parts.push(`${tools} tool${tools === 1 ? "" : "s"}`);
  // "Ran" is stated ONCE for the whole label — "Ran 2 commands · 1 tool"
  // (never "Ran … · Ran …").
  if (parts.length === 0) return "";
  return `Ran ${parts.join(" · ")}`;
}

/**
 * The resting label for a SINGLE-call run (user directive 2026-12-19: a
 * lone tool call must look exactly like the grouped ToolTimelines — same
 * disclosure, same "Ran" vocabulary — never a different presentation):
 *
 *   "Ran cd /tmp && timeout 60 python3 -c …"   ← a command shows its preview
 *   "Ran Read Uploaded File tool"             ← any other tool names itself
 */
export function toolSingleCallLabel(call: ToolCall): string {
  const eff = presentationToolCall(call);
  const name = eff.name ?? "";
  if (isCommandTool(name)) {
    const preview = commandPreview(eff);
    if (preview) return `Ran ${preview}`;
    return `Ran 1 command`;
  }
  return `Ran ${toolDisplayName(name)} tool`;
}

/**
 * The resting label for any run — one call reads as "Ran …", several calls
 * aggregate into counts ("Ran 2 commands"). One vocabulary across EVERY
 * tool row (single or grouped).
 */
export function toolRunRestingLabel(calls: readonly ToolCall[]): string {
  const real = calls.filter(
    (c) => c && c.name && !c.name.startsWith("pending-") && c.id,
  );
  if (real.length === 1) return toolSingleCallLabel(real[0]!);
  const group = toolGroupRestingLabel(calls);
  if (group) return group;
  return real.length > 0
    ? `Ran ${real.length} action${real.length === 1 ? "" : "s"}`
    : "";
}

/** Tools whose LONE execution still renders the ToolCallCard inside the
 * timeline fold (user directive 2026-12-19: remove the duplicated bottom
 * card for single tool calls). Content-bearing payloads — the todo plan,
 * remembered-memory chips, charts, images, downloads, Q&A transcripts,
 * python answers — plus the interactive approval card and honest failure
 * states must NEVER disappear behind the "Ran …" bar. */
const SINGLE_CALL_CARD_TOOLS = new Set([
  "show_todo",
  "manage_todo",
  "manage_todos",
  "memory_save",
  "memory_list",
  "memory_search",
  "manage_memory",
  "create_chart",
  "preview_image",
  "inspect_image",
  "send_file",
  "send_folder",
  "ask_user",
  "media_generation",
  "run_python",
]);

/** True when a single-call run keeps its detail ToolCallCard (payload
 * content, the approval gate, or an honest failure state). Multi-call
 * groups ALWAYS keep their cards — the cards are the inspection layer. */
export function toolCallNeedsCard(call: ToolCall): boolean {
  if (
    call.status === "awaiting_approval" ||
    call.status === "error" ||
    call.status === "timed_out" ||
    call.status === "cancelled"
  ) {
    return true;
  }
  const eff = presentationToolCall(call);
  return SINGLE_CALL_CARD_TOOLS.has(eff.name ?? "");
}

/**
 * One TimelineStep for a tool call, with its STABLE IDENTITY — the
 * tool_call_id (never an array index; MASTER PRD §5) — plus the verb/chip
 * pair from this registry.
 */
export function timelineStepFor(toolCall: ToolCall): TimelineStep & { id: string } {
  const eff = presentationToolCall(toolCall);
  const rule = VERB_RULES[eff.name ?? ""] ?? { verb: humanize(eff.name ?? ""), icon: Wrench };
  return {
    id: toolCall.id ?? eff.id ?? `step-${toolCall.name}`,
    verb: rule.verb,
    chip: toolChip(eff),
    icon: rule.icon,
  };
}
