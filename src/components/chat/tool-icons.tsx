"use client";

import React from "react";
import { cn } from "@/lib/utils";
import { effectiveToolName } from "@/lib/agent/tool-umbrella";

/**
 * TOOL ICONS — the premium custom SVG icon collection (PRD Part D).
 *
 * One icon per tool CATEGORY, hand-drawn on a shared system:
 *   - 20×20 viewBox, optically balanced around the 10,10 center,
 *   - consistent 1.5px stroke weight, round caps/joins,
 *   - currentColor throughout → light AND dark themes work with zero
 *     per-theme assets; transparent backgrounds everywhere,
 *   - small-size legibility: geometry stays ≥ 3px from the box edge,
 *   - an optional RUNNING state animates a single accent element (a
 *     gentle pulse) — ONLY while the corresponding execution runs;
 *     completed/failed/cancelled icons are completely static (§8).
 *
 * A category resolver maps registry tool names (umbrella-resolved) onto
 * the icon set, with a composed generic fallback for unknown tools —
 * no tool renders a bare wrench/terminal glyph for everything.
 */

// ── category vocabulary ─────────────────────────────────────────────────────

export type ToolIconCategory =
  | "code_exec" // Code Execution — brackets + execution indicator
  | "terminal" // Terminal — minimal command prompt
  | "python" // Python — the official two-snake Python logo mark
  | "file_read" // File Read — document + reading indicator
  | "file_edit" // File Write/Edit — document + editing indicator
  | "file_create" // File Creation — document + creation sparkle
  | "file_delete" // File deletion
  | "file_move" // File move/rename
  | "file_search" // File Search — document + search lens
  | "folder" // Folder list/scan/create
  | "browser" // Browser — window + navigation indicator
  | "web_search" // Web Search — lens with web nodes
  | "web_fetch" // Read a web page
  | "screenshot" // Framed image + capture indicator
  | "image_gen" // Creative image canvas
  | "image_analyze" // Image frame + inspection indicator
  | "video" // Cinematic frame
  | "ocr" // Text recognition frame
  | "workspace_push" // Cloud sync upward
  | "workspace_retrieve" // Cloud sync downward
  | "subagent" // Connected agent nodes
  | "task_plan" // Structured branching workflow
  | "api_request" // Connected endpoint nodes
  | "checkpoint" // Layered snapshot
  | "upload" // File transfer upward
  | "download" // File transfer downward
  | "chart" // Chart creation
  | "map" // Map creation
  | "todo" // Todo list
  | "memory" // Memory
  | "skill" // Skills
  | "mcp" // MCP servers / integrations
  | "composio" // External app integrations
  | "clock" // Date & time
  | "question" // Ask the user
  | "security" // Security audit
  | "database" // Database
  | "media" // Media generation (Pollinations)
  | "search_docs" // Document/RAG search
  | "chats" // Past chats
  | "env" // Environment variables
  | "kv" // KV entries
  | "custom"; // User-created custom tools — composed fallback

/**
 * Registry tool name → icon category. Umbrella calls are resolved through
 * effectiveToolName first, so `files {action:"read_file"}` maps like a
 * granular `read_file`. Keep alphabetical within groups for maintenance.
 */
export function resolveToolIconCategory(
  name: string,
  args?: Record<string, unknown> | null,
): ToolIconCategory {
  const eff = effectiveToolName(name || "", args);
  switch (eff) {
    // ── Code execution ────────────────────────────────────────────────
    case "run_python":
      return "python";
    case "run_terminal":
    case "webcmd":
      return "terminal";
    case "run_build":
    case "run_tests":
    case "run_lint":
    case "run_typecheck":
    case "run_diagnostics":
    case "code_diagnostics":
      return "code_exec";

    // ── Files ──────────────────────────────────────────────────────────
    case "read_file":
    case "read_file_section":
    case "read_uploaded_file":
    case "list_uploaded_files":
      return "file_read";
    case "edit_file":
      return "file_edit";
    case "create_file":
    case "write_file":
    case "create_file_chunk":
      return "file_create";
    case "delete_file":
    case "delete_folder":
      return "file_delete";
    case "move_file":
    case "rename_file":
      return "file_move";
    case "list_folder":
    case "list_files":
    case "list_workspace_files":
    case "create_folder":
    case "verify_path":
      return "folder";
    case "search_workspace":
    case "grep":
    case "glob":
      return "file_search";

    // ── Web ─────────────────────────────────────────────────────────────
    case "web_search":
    case "web_search_tool":
    case "search_web":
      return "web_search";
    case "image_search":
      return "web_search";
    case "video_search":
      return "video";
    case "web_fetch":
    case "fetch_url":
      return "web_fetch";
    case "use_browser":
    case "browser_navigate":
    case "code_web_session":
    case "inspect_elements":
      return "browser";
    case "take_screenshot":
    case "screenshot":
      return "screenshot";

    // ── Vision / media ─────────────────────────────────────────────────
    case "generate_image":
    case "image_generation":
      return "image_gen";
    case "inspect_image":
    case "preview_image":
      return "image_analyze";
    case "media_generation":
      return "media";
    case "ocr_document":
      return "ocr";

    // ── Workspace persistence ─────────────────────────────────────────
    case "push_workspace":
    case "git_commit":
      return "workspace_push";
    case "retrieve_workspace":
    case "git_pull":
      return "workspace_retrieve";
    case "analyze_workspace":
      return "checkpoint";
    case "send_file":
    case "send_folder":
      return "download";

    // ── Orchestration ─────────────────────────────────────────────────
    case "spawn_subagent":
    case "list_subagents":
    case "query_subagent":
    case "poll_subagent":
    case "steer_subagent":
    case "complete_subagent":
    case "cancel_subagent":
    case "set_subagent_config":
    case "manage_subagent_chat":
      return "subagent";
    case "manage_todo":
    case "manage_todos":
    case "show_todo":
      return "task_plan";
    case "mcp_call_tool":
    case "mcp_search_tools":
      return "mcp";
    case "composio_search_tools":
    case "composio_connect_platform":
    case "composio_execute_tool":
      return "composio";
    case "http_request":
    case "api_request":
      return "api_request";
    case "upload":
      return "upload";
    case "download":
      return "download";

    // ── Knowledge & data ──────────────────────────────────────────────
    case "search_documents":
    case "e2b_rag":
    case "knowledge_base":
      return "search_docs";
    case "create_chart":
    case "create_chart_tool":
      return "chart";
    case "create_map_tool":
      return "map";
    case "manage_memory":
    case "memory_save":
    case "memory_list":
    case "memory_search":
    case "project_memory":
      return "memory";
    case "manage_skill":
    case "list_skill":
    case "load_skill":
    case "list_skills":
    case "read_skill":
      return "skill";
    case "read_chat":
    case "chat_inspect":
    case "manage_chats":
      return "chats";
    case "manage_env_var":
    case "env_get":
    case "env_set":
    case "env_list":
    case "env_delete":
      return "env";
    case "kv_get":
    case "kv_set":
    case "kv_list":
    case "kv_delete":
      return "kv";
    case "inspect_database":
    case "manage_database":
    case "schema_upsert":
    case "code_database":
      return "database";
    case "security_audit":
      return "security";
    case "get_current_datetime":
    case "current_datetime":
      return "clock";
    case "ask_user":
      return "question";
    case "create_app":
    case "code_preview":
    case "start_preview":
    case "manage_preview":
      return "code_exec";
    default:
      return "custom";
  }
}

// ── the drawing primitives ──────────────────────────────────────────────────

interface IconSystemProps {
  /** Pixel size (default 16 — the chat rows' glyph scale). */
  size?: number;
  className?: string;
  /** Animate the execution indicator — ONLY while the tool runs (§8). */
  running?: boolean;
  /** Accessible label (PRD §8 — accessible labels). */
  "aria-label"?: string;
}

const STROKE = 1.5;

/**
 * INK NORMALIZATION (2026-12-30 dual-UI alignment fix): the category
 * drawings live on a 20×20 stage with ~3 units of internal whitespace on
 * every side (ink ≈ [3,17] of 20 = 70% fill). The Lucide glyphs beside
 * them (Brain/Check/Chevron) span ≈ [2,22] of 24 = 83% fill — so at the
 * SAME rendered box (14px) the tool icons read visibly smaller and the
 * timeline rows looked misaligned. The wrapper group below scales every
 * drawing 1.08× about the stage center: ink becomes [1.4,18.6] ≈ 86%
 * fill — 12.0px ink in a 14px box vs Lucide's 11.67px (a 3% optical
 * difference, imperceptible). Safety: the widest ink (including the
 * 1.5px stroke's outer edge at 2.25 → 17.75) maps to [1.83,18.17], still
 * inside the 20×20 stage — nothing clips.
 */
const INK_SCALE_TRANSFORM = "translate(10 10) scale(1.08) translate(-10 -10)";

/** Shared svg chrome: viewBox 20, currentColor, round caps. */
function Svg({
  size = 16,
  className,
  children,
  label,
}: IconSystemProps & { children: React.ReactNode; label: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={STROKE}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn("shrink-0", className)}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      role="img"
    >
      <g transform={INK_SCALE_TRANSFORM}>{children}</g>
    </svg>
  );
}

/** The running indicator: a small pulsing dot at the icon's accent
 *  position. Animates ONLY when `running` — static geometry otherwise. */
function RunningDot({ cx, cy, running }: { cx: number; cy: number; running: boolean }) {
  return (
    <circle
      cx={cx}
      cy={cy}
      r={1.7}
      fill="currentColor"
      stroke="none"
      className={running ? "animate-pulse" : undefined}
    />
  );
}

// ── the category drawings (each ≤ ~4 primitives, 20×20) ─────────────────────

const CATEGORY_DRAWINGS: Record<
  ToolIconCategory,
  (running: boolean) => React.ReactNode
> = {
  // Code Execution — geometric brackets with execution indicator (▸ between)
  code_exec: (r) => (
    <>
      {/* SIZE NORMALIZATION (user PRD 2026-12-20 §7): brackets span the
          full 3→17 box height — the old 9-unit band read visibly smaller
          than the thinking glyph. */}
      <path d="M7 4 3 10l4 6" />
      <path d="M13 4l4 6-4 6" />
      <path d="M9 10h2" />
      <RunningDot cx={12} cy={10} running={r} />
    </>
  ),
  // Terminal — minimal command prompt (chevron + underscore)
  terminal: (r) => (
    <>
      <rect x="3" y="4" width="14" height="12" rx="2.5" />
      <path d="M6.5 8.5l2.5 2-2.5 2" />
      <path d="M10.5 12.5H14" />
      <RunningDot cx={14} cy={8.5} running={r} />
    </>
  ),
  // Python — the actual Python logo mark: two interlocked snakes (180°
  // rotationally symmetric L-shapes: top bar + left tail / bottom bar +
  // right tail), each with its eye dot. Recognizable at 16px.
  python: (r) => (
    <>
      {/* Top snake: full-width top bar + tail down the left column. */}
      {/* OPTICAL CENTERING: the two-snake ink sits ~0.7u above center. */}
      <g transform="translate(0 0.7)">
        <path d="M6.6 3H13.4A2.2 2.2 0 0 1 15.6 5.2V5.5A2.2 2.2 0 0 1 13.4 7.7H9.2V10A2.4 2.4 0 0 1 4.4 10V5.2A2.2 2.2 0 0 1 6.6 3Z" />
        {/* Bottom snake: exact 180° rotation of the top snake about (10,10). */}
        <path d="M6.6 3H13.4A2.2 2.2 0 0 1 15.6 5.2V5.5A2.2 2.2 0 0 1 13.4 7.7H9.2V10A2.4 2.4 0 0 1 4.4 10V5.2A2.2 2.2 0 0 1 6.6 3Z" transform="rotate(180 10 10)" />
        {/* Eyes — filled dots, one per snake head (diagonal placement). */}
        <circle cx={13} cy={5.35} r={0.95} fill="currentColor" stroke="none" />
        <circle cx={7} cy={14.65} r={0.95} fill="currentColor" stroke="none" />
      </g>
      <RunningDot cx={13} cy={5.35} running={r} />
    </>
  ),
  // File Read — document with reading indicator (dot sweeping the lines)
  file_read: (r) => (
    <>
      <path d="M11.5 3.5H6.5A1.5 1.5 0 0 0 5 5v10a1.5 1.5 0 0 0 1.5 1.5h7A1.5 1.5 0 0 0 15 15V7l-3.5-3.5Z" />
      <path d="M11.5 3.5V7H15" />
      <path d="M7.5 10h5" />
      <path d="M7.5 12.5h3" />
      <RunningDot cx={13.2} cy={12.5} running={r} />
    </>
  ),
  // File Write/Edit — document with editing indicator (pencil slash)
  file_edit: (r) => (
    <>
      <path d="M11.5 3.5H6.5A1.5 1.5 0 0 0 5 5v10a1.5 1.5 0 0 0 1.5 1.5h7A1.5 1.5 0 0 0 15 15V7l-3.5-3.5Z" />
      <path d="M11.5 3.5V7H15" />
      <path d="M7.5 12.6l4.6-4.6 1.9 1.9-4.6 4.6-2.3.4.4-1.9Z" />
      <RunningDot cx={7.7} cy={14.8} running={r} />
    </>
  ),
  // File Creation — document with creation sparkle
  file_create: (r) => (
    <>
      <path d="M10.5 3.5H6.5A1.5 1.5 0 0 0 5 5v10a1.5 1.5 0 0 0 1.5 1.5h7A1.5 1.5 0 0 0 15 15V8l-4.5-4.5Z" />
      <path d="M10.5 3.5V8H15" />
      <path d="M9 11.8l.6 1.5 1.5.6-1.5.6-.6 1.5-.6-1.5-1.5-.6 1.5-.6.6-1.5Z" fill="currentColor" stroke="none" className={r ? "animate-pulse" : undefined} />
    </>
  ),
  // File deletion
  file_delete: (r) => (
    <>
      <path d="M11.5 3.5H6.5A1.5 1.5 0 0 0 5 5v10a1.5 1.5 0 0 0 1.5 1.5h7A1.5 1.5 0 0 0 15 15V7l-3.5-3.5Z" />
      <path d="M11.5 3.5V7H15" />
      <path d="M7.8 10.2l4.4 4.4M12.2 10.2l-4.4 4.4" />
      <RunningDot cx={10} cy={12.4} running={r} />
    </>
  ),
  // File move
  file_move: (r) => (
    <>
      <path d="M11.5 3.5H6.5A1.5 1.5 0 0 0 5 5v10a1.5 1.5 0 0 0 1.5 1.5h7A1.5 1.5 0 0 0 15 15V7l-3.5-3.5Z" />
      <path d="M11.5 3.5V7H15" />
      <path d="M7.5 11h4M10.5 9.5 12 11l-1.5 1.5" />
      <RunningDot cx={7.5} cy={11} running={r} />
    </>
  ),
  // File Search — document with search lens
  file_search: (r) => (
    <>
      <path d="M11.5 3.5H6.5A1.5 1.5 0 0 0 5 5v10a1.5 1.5 0 0 0 1.5 1.5h7A1.5 1.5 0 0 0 15 15V7l-3.5-3.5Z" />
      <path d="M11.5 3.5V7H15" />
      <circle cx="9.5" cy="11" r="2" />
      <path d="m11 12.5 1.6 1.6" />
      <RunningDot cx={9.5} cy={11} running={r} />
    </>
  ),
  // Folder — list/scan/create folders
  folder: (r) => (
    <>
      <path d="M3.5 5.5A1.5 1.5 0 0 1 5 4h3l1.5 2H15a1.5 1.5 0 0 1 1.5 1.5V15a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 15V5.5Z" />
      <path d="M7 11h6" />
      <RunningDot cx={14.6} cy={11} running={r} />
    </>
  ),
  // Browser — window with navigation indicator (address dot + arrow)
  browser: (r) => (
    <>
      <rect x="3" y="4" width="14" height="12" rx="2.5" />
      <path d="M3 7.5h14" />
      <circle cx="5.4" cy="5.8" r={0.9} fill="currentColor" stroke="none" />
      <circle cx="7.6" cy="5.8" r={0.9} fill="currentColor" stroke="none" />
      <path d="M11 12h2.5m0 0-1.2-1.2m1.2 1.2-1.2 1.2" />
      <RunningDot cx={11} cy={10.2} running={r} />
    </>
  ),
  // Web Search — lens with web nodes (globe nodes around the lens)
  web_search: (r) => (
    <>
      {/* SIZE NORMALIZATION (§7): the lens is a full 11-unit circle with a
          longer handle — the old 9-unit circle read small next to the
          thinking glyph. */}
      <circle cx="8.5" cy="8.5" r="5.5" />
      <path d="M5.2 5.2c2 1.2 4.6 1.2 6.6 0M5.2 11.8c2-1.2 4.6-1.2 6.6 0M8.5 3v11" />
      <path d="m12.6 12.6 4.4 4.4" />
      <RunningDot cx={15.4} cy={14.4} running={r} />
    </>
  ),
  // Web fetch — page + download-into-doc arrow
  web_fetch: (r) => (
    <>
      <path d="M11.5 3.5H6.5A1.5 1.5 0 0 0 5 5v10a1.5 1.5 0 0 0 1.5 1.5h7A1.5 1.5 0 0 0 15 15V7l-3.5-3.5Z" />
      <path d="M11.5 3.5V7H15" />
      <path d="M10 9.5v4m0 0-1.5-1.5m1.5 1.5 1.5-1.5" />
      <RunningDot cx={10} cy={9.5} running={r} />
    </>
  ),
  // Screenshot — framed image with capture indicator (corner brackets)
  screenshot: (r) => (
    <>
      <path d="M3.5 7V5A1.5 1.5 0 0 1 5 3.5h2M13 3.5h2A1.5 1.5 0 0 1 16.5 5v2M16.5 13v2a1.5 1.5 0 0 1-1.5 1.5h-2M7 16.5H5A1.5 1.5 0 0 1 3.5 15v-2" />
      <circle cx="10" cy="10" r="2.2" />
      <RunningDot cx={10} cy={10} running={r} />
    </>
  ),
  // Image Generation — creative canvas (frame + sparkle)
  image_gen: (r) => (
    <>
      <rect x="3.5" y="4.5" width="13" height="11" rx="2" />
      <path d="M6 13.5l2.6-3 2 2.2 1.7-1.9 2.2 2.7" />
      <path d="M14.2 5.6l.4 1.1 1.1.4-1.1.4-.4 1.1-.4-1.1-1.1-.4 1.1-.4.4-1.1Z" fill="currentColor" stroke="none" className={r ? "animate-pulse" : undefined} />
    </>
  ),
  // Image Analysis — image frame with inspection indicator (scan line + lens)
  image_analyze: (r) => (
    <>
      <rect x="3.5" y="4.5" width="13" height="11" rx="2" />
      <path d="M5.5 12.8l2.4-2.6 1.9 2" />
      <circle cx="12.6" cy="11.4" r="1.8" />
      <path d="m13.9 12.7 1.3 1.3" />
      <RunningDot cx={12.6} cy={11.4} running={r} />
    </>
  ),
  // Video Processing — cinematic frame (clapper + play)
  video: (r) => (
    <>
      <rect x="3.5" y="4.5" width="13" height="11" rx="2" />
      <path d="M3.5 8h13" strokeDasharray="1.8 1.6" />
      <path d="M8.6 10.4l2.8 1.6-2.8 1.6v-3.2Z" fill="currentColor" stroke="none" className={r ? "animate-pulse" : undefined} />
    </>
  ),
  // OCR — text recognition frame (frame + scan line over text)
  ocr: (r) => (
    <>
      {/* SIZE NORMALIZATION (§7): full 14×12 scan surface. */}
      <rect x="3" y="4" width="14" height="12" rx="2" />
      <path d="M6 7.5h5.5M6 10h8M6 12.5h3.5" />
      <path d="M4 6.5h12" className={r ? "animate-pulse" : undefined} opacity={r ? 0.9 : 0.35} />
    </>
  ),
  // Workspace Push — cloud synchronization upward
  workspace_push: (r) => (
    <>
      <path d="M6 13.5a3 3 0 0 1-.4-5.97A4 4 0 0 1 13.3 7.1 3.3 3.3 0 0 1 14 13.5H6Z" />
      <path d="M10 16v-4.4m0 0-1.6 1.6m1.6-1.6 1.6 1.6" />
      <RunningDot cx={10} cy={16} running={r} />
    </>
  ),
  // Workspace Retrieve — cloud synchronization downward
  workspace_retrieve: (r) => (
    <>
      <path d="M6 13.5a3 3 0 0 1-.4-5.97A4 4 0 0 1 13.3 7.1 3.3 3.3 0 0 1 14 13.5H6Z" />
      <path d="M10 11.6V16m0 0-1.6-1.6m1.6 1.6 1.6-1.6" />
      <RunningDot cx={10} cy={11.6} running={r} />
    </>
  ),
  // Subagent — connected agent nodes
  subagent: (r) => (
    <>
      <circle cx="10" cy="5" r="1.9" />
      <circle cx="5.5" cy="14.5" r="1.9" />
      <circle cx="14.5" cy="14.5" r="1.9" />
      <path d="M9 6.7 6.4 12.8M11 6.7l2.6 6.1M7.4 14.5h5.2" />
      <RunningDot cx={10} cy={10.2} running={r} />
    </>
  ),
  // Task Planning — structured branching workflow
  task_plan: (r) => (
    <>
      <rect x="7.8" y="3.2" width="4.4" height="3.6" rx="1.2" />
      <path d="M10 6.8v2.2m0 0H5.8v2.4m4.2-2.4h4.2v2.4" />
      <circle cx="5.8" cy="14.6" r="1.7" fill="none" />
      <circle cx="14.2" cy="14.6" r="1.7" fill="none" />
      <RunningDot cx={10} cy={9} running={r} />
    </>
  ),
  // API Request — connected endpoint nodes
  api_request: (r) => (
    <>
      <circle cx="4.6" cy="10" r="2" />
      <circle cx="15.4" cy="5.4" r="2" />
      <circle cx="15.4" cy="14.6" r="2" />
      <path d="M6.4 9.1 13.6 6.2M6.4 10.9l7.2 2.9" />
      <RunningDot cx={10} cy={10} running={r} />
    </>
  ),
  // Checkpoint — layered snapshot
  checkpoint: (r) => (
    <>
      <path d="M10 3.5 16 6.4 10 9.3 4 6.4l6-2.9Z" />
      <path d="M4 10l6 2.9 6-2.9" />
      <path d="M4 13.6l6 2.9 6-2.9" />
      <RunningDot cx={16} cy={6.4} running={r} />
    </>
  ),
  // Upload — file transfer upward
  upload: (r) => (
    <>
      {/* SIZE NORMALIZATION (§7): full-height arrow + wider tray. */}
      {/* OPTICAL CENTERING: the arrow+tray ink sat low in the 20×20 box. */}
      <g transform="translate(0 -0.7)">
        <path d="M10 14V4.2m0 0L6.2 8M10 4.2 13.8 8" />
        <path d="M3.5 14v1.6A1.6 1.6 0 0 0 5.1 17.2h9.8a1.6 1.6 0 0 0 1.6-1.6V14" />
      </g>
      <RunningDot cx={10} cy={15.6} running={r} />
    </>
  ),
  // Download — file transfer downward
  download: (r) => (
    <>
      {/* OPTICAL CENTERING: the arrow+tray ink sat low in the 20×20 box. */}
      <g transform="translate(0 -0.8)">
        <path d="M10 4.6V12m0 0 3.2-3.2M10 12 6.8 8.8" />
        <path d="M4 14v1.5A1.5 1.5 0 0 0 5.5 17h9a1.5 1.5 0 0 0 1.5-1.5V14" />
      </g>
      <RunningDot cx={10} cy={15.5} running={r} />
    </>
  ),
  // Chart
  chart: (r) => (
    <>
      {/* OPTICAL CENTERING: the bar ink sat low in the 20×20 box. */}
      <g transform="translate(0 -1.25)">
        <path d="M3.5 16.5h13" />
        <path d="M6 13.5v-4M9.6 13.5V6M13.2 13.5v-6.6" />
        <path d="M14.4 4.6h3.2M16 3v3.2" opacity={r ? 1 : 0} />
      </g>
      <RunningDot cx={16} cy={5.4} running={r} />
    </>
  ),
  // Map
  map: (r) => (
    <>
      <path d="M3.5 5.5 7 4l6 1.5 3.5-1.5v11L13 16.5 7 15l-3.5 1.5v-11Z" />
      <path d="M7 4v11M13 5.5v11" />
      <RunningDot cx={10} cy={10} running={r} />
    </>
  ),
  // Todo
  todo: (r) => (
    <>
      <rect x="3.5" y="4" width="13" height="12.5" rx="2" />
      <path d="m6 7.5 1.2 1.2 2-2" />
      <path d="M11 8h2.5" />
      <path d="M11 12h2.5" />
      <circle cx="7" cy="11.9" r={0.01} />
      <path d="M6 12.6l1 1 1.6-1.6" opacity={0.9} />
      <RunningDot cx={7.6} cy={12.6} running={r} />
    </>
  ),
  // Memory
  memory: (r) => (
    <>
      <path d="M10 3.5c2.5 0 4 1.6 4 3.4 0 1.2-.6 2-1.4 2.6L11.2 10.6l1.4 1.1c.8.6 1.4 1.4 1.4 2.6 0 1.8-1.5 3.2-4 3.2s-4-1.4-4-3.2c0-1.2.6-2 1.4-2.6L8.8 10.6 7.4 9.5C6.6 8.9 6 8.1 6 6.9 6 5.1 7.5 3.5 10 3.5Z" />
      <RunningDot cx={10} cy={7} running={r} />
    </>
  ),
  // Skill
  skill: (r) => (
    <>
      {/* OPTICAL CENTERING: the spark ink sat high in the 20×20 box. */}
      <g transform="translate(0 0.6)">
        <path d="M10 3 8.2 7.6 3.5 9.4l4.7 1.8L10 15.8l1.8-4.6 4.7-1.8-4.7-1.8L10 3Z" />
      </g>
      <RunningDot cx={14.4} cy={14.4} running={r} />
    </>
  ),
  // MCP servers
  mcp: (r) => (
    <>
      <rect x="7.4" y="3.2" width="5.2" height="5.2" rx="1.4" />
      <rect x="3.2" y="12" width="5.2" height="5.2" rx="1.4" />
      <rect x="11.6" y="12" width="5.2" height="5.2" rx="1.4" />
      <path d="M10 8.4v2.4m0 0H5.8v1.2m4.2-1.2h4.2v1.2" />
      <RunningDot cx={10} cy={10.8} running={r} />
    </>
  ),
  // Composio — external app integrations (linked nodes + bolt)
  composio: (r) => (
    <>
      <path d="M8.6 11.4 5.2 8a2.3 2.3 0 0 1 3.2-3.2l3.4 3.4a2.3 2.3 0 0 1-3.2 3.2Z" />
      <path d="M11.4 8.6 14.8 12a2.3 2.3 0 0 1-3.2 3.2l-3.4-3.4a2.3 2.3 0 0 1 3.2-3.2Z" />
      <RunningDot cx={10} cy={10} running={r} />
    </>
  ),
  // Clock — date & time
  clock: (r) => (
    <>
      <circle cx="10" cy="10" r="6.5" />
      <path d="M10 6.4V10l2.8 1.8" />
      <RunningDot cx={10} cy={10} running={r} />
    </>
  ),
  // Question — ask the user
  question: (r) => (
    <>
      {/* SIZE NORMALIZATION (§7): a full-height question mark — the old
          4-unit-wide mark read far smaller than the thinking glyph. */}
      {/* OPTICAL CENTERING: the mark ink sat low-left in the 20×20 box. */}
      <g transform="translate(0.02 0.61)">
        <path d="M5.8 6.8a4.2 4.2 0 1 1 6.1 3.3c-1.4.8-2 1.6-2 2.9" />
        <circle cx={10} cy={15.6} r={1} fill="currentColor" stroke="none" />
      </g>
      <RunningDot cx={14.6} cy={5} running={r} />
    </>
  ),
  // Security audit
  security: (r) => (
    <>
      <path d="M10 3 4.5 5v4.4c0 3.6 2.3 6.4 5.5 7.6 3.2-1.2 5.5-4 5.5-7.6V5L10 3Z" />
      <path d="m7.8 10 1.6 1.6 3-3" />
      <RunningDot cx={13.4} cy={8} running={r} />
    </>
  ),
  // Database
  database: (r) => (
    <>
      {/* SIZE NORMALIZATION (§7): the cylinder spans the full 12-unit
          width — the old 11-unit body read slightly small. */}
      <ellipse cx="10" cy="5.4" rx="6.2" ry="2.2" />
      <path d="M3.8 5.4v9.2c0 1.3 2.8 2.2 6.2 2.2s6.2-.9 6.2-2.2V5.4" />
      <path d="M3.8 10c0 1.3 2.8 2.2 6.2 2.2s6.2-.9 6.2-2.2" />
      <RunningDot cx={15.6} cy={7.6} running={r} />
    </>
  ),
  // Media generation (Pollinations) — creative canvas + orbit
  media: (r) => (
    <>
      <circle cx="10" cy="10" r="6.5" />
      <path d="M10 6.8c1.8 1 1.8 5.4 0 6.4-1.8-1-1.8-5.4 0-6.4Z" />
      <path d="M3.5 10h13" opacity={0.55} />
      <RunningDot cx={16} cy={4.6} running={r} />
    </>
  ),
  // Document/RAG search — layered docs + lens
  search_docs: (r) => (
    <>
      <path d="M6.5 4.5h4.2L13 6.8v6.7a1.5 1.5 0 0 1-1.5 1.5H6.5A1.5 1.5 0 0 1 5 13.5v-7.5a1.5 1.5 0 0 1 1.5-1.5Z" />
      <path d="M10.7 4.5v2.3H13" />
      <path d="M12.8 12.8l2.6 2.6" />
      <circle cx="10.4" cy="10.6" r="2" />
      <RunningDot cx={10.4} cy={10.6} running={r} />
    </>
  ),
  // Past chats
  chats: (r) => (
    <>
      <path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h9A1.5 1.5 0 0 1 16 5.5v6a1.5 1.5 0 0 1-1.5 1.5H8.5L5.5 16v-3H5.5A1.5 1.5 0 0 1 4 11.5v-6Z" />
      <path d="M7 7.5h6M7 10h4" />
      <RunningDot cx={13.4} cy={10} running={r} />
    </>
  ),
  // Environment variables
  env: (r) => (
    <>
      {/* SIZE NORMALIZATION (§7): full-height brackets (was a 11-unit band). */}
      <path d="M7 3.5 3 10l4 6.5" />
      <path d="M13 3.5 17 10l-4 6.5" />
      <path d="M11.2 6.8 8.8 13.2" />
      <RunningDot cx={10} cy={10} running={r} />
    </>
  ),
  // KV entries — key/value store (key shape + row)
  kv: (r) => (
    <>
      {/* SIZE NORMALIZATION (§7): a full-size key + value row — the old
          2.6-unit key head read tiny next to the thinking glyph. */}
      {/* OPTICAL CENTERING: the key+row ink sat high-left in the 20×20 box. */}
      <g transform="translate(0.5 0.5)">
        <circle cx="6" cy="7.5" r="3" />
        <path d="M9 7.5h7M13.2 7.5V14.5" />
        <path d="M10.8 14.5h4.8" />
      </g>
      <RunningDot cx={14.4} cy={7.5} running={r} />
    </>
  ),
  // Custom tools — composed fallback (sun-burst gear, NEVER a bare wrench)
  custom: (r) => (
    <>
      <circle cx="10" cy="10" r="2.6" />
      <path d="M10 3.4v1.9M10 14.7v1.9M3.4 10h1.9M14.7 10h1.9M5.3 5.3l1.4 1.4M13.3 13.3l1.4 1.4M14.7 5.3l-1.4 1.4M6.7 13.3l-1.4 1.4" />
      <RunningDot cx={10} cy={10} running={r} />
    </>
  ),
};

// ── the public component ────────────────────────────────────────────────────

export interface ToolIconProps {
  /** Registry tool name (umbrella names resolve automatically). */
  name: string;
  args?: Record<string, unknown> | null;
  size?: number;
  className?: string;
  /** True ONLY while this execution is running (§8 animation rule). */
  running?: boolean;
  /** Accessible label — defaults to the resolved category label. */
  "aria-label"?: string;
}

/** Accessible labels per category (PRD §8). */
const CATEGORY_LABELS: Record<ToolIconCategory, string> = {
  code_exec: "Code execution",
  terminal: "Terminal",
  python: "Python execution",
  file_read: "File read",
  file_edit: "File edit",
  file_create: "File creation",
  file_delete: "File deletion",
  file_move: "File move",
  file_search: "File search",
  folder: "Folder",
  browser: "Browser",
  web_search: "Web search",
  web_fetch: "Web fetch",
  screenshot: "Screenshot",
  image_gen: "Image generation",
  image_analyze: "Image analysis",
  video: "Video processing",
  ocr: "Text recognition",
  workspace_push: "Workspace push",
  workspace_retrieve: "Workspace retrieve",
  subagent: "Subagent",
  task_plan: "Task planning",
  api_request: "API request",
  checkpoint: "Checkpoint",
  upload: "Upload",
  download: "Download",
  chart: "Chart",
  map: "Map",
  todo: "Todos",
  memory: "Memory",
  skill: "Skills",
  mcp: "MCP servers",
  composio: "App integrations",
  clock: "Date and time",
  question: "Question",
  security: "Security audit",
  database: "Database",
  media: "Media generation",
  search_docs: "Document search",
  chats: "Past chats",
  env: "Environment variables",
  kv: "Key-value store",
  custom: "Custom tool",
};

/**
 * ToolIcon — one premium SVG icon for a tool call. Resolution order:
 * effective (umbrella-resolved) name → category → drawing. Unknown tools
 * compose a distinctive gear fallback (never a generic wrench).
 */
export const ToolIcon: React.FC<ToolIconProps> = React.memo(function ToolIcon({
  name,
  args,
  size = 16,
  className,
  running = false,
  "aria-label": ariaLabel,
}) {
  const category = resolveToolIconCategory(name, args);
  const draw = CATEGORY_DRAWINGS[category];
  return (
    <Svg
      size={size}
      className={className}
      label={ariaLabel ?? CATEGORY_LABELS[category]}
    >
      {draw(running)}
    </Svg>
  );
});

/** The accessible label for a tool (used by icon-only buttons). */
export function toolIconLabel(name: string, args?: Record<string, unknown> | null): string {
  return CATEGORY_LABELS[resolveToolIconCategory(name, args)];
}
