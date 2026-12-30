"use client";

// UMBRELLA CONSOLIDATION — one action-based tool per family (user directive:
// "sort other tools into single tools for smaller and low tool counts").
//
// The model-visible surface collapses from ~64 granular definitions to 10
// umbrellas + keepers. TOOL CONSOLIDATION (2026-12-23): the schedule umbrella
// and every redundant standalone intelligence tool are REMOVED entirely —
// see tools/index.ts and the Tool-Consolidation PRD. Each umbrella takes ONE required
// `action` argument — the EXACT granular tool name — and every other
// argument passes through to that tool's own handler, which validates them
// with its own schema. The granular tools stay REGISTERED (umbrella dispatch
// + legacy calls from old conversations keep executing) but are HIDDEN from
// listTools() — the model-visible list and the system-prompt digest.
//
// UI parity is preserved by src/lib/agent/tool-umbrella.ts: renderers,
// captions, verbs, sources and file-tree views resolve umbrella calls back
// to their granular equivalents before name-matching.
//
// IMPORT ORDER: this module must be imported AFTER the granular tools
// (it hides them by name and dispatches to their handlers) — it is the LAST
// import in tools/index.ts.

import { registerTool, hideTool, getTool } from "./registry";
import { UMBRELLA_TOOLS } from "@/lib/agent/tool-umbrella";

// ---------------------------------------------------------------------------
// Per-umbrella descriptions (also mirrored in the Onyx.md tool digest).
// ---------------------------------------------------------------------------

interface UmbrellaSpec {
  category: string;
  description: string;
}

const SPECS: Record<keyof typeof UMBRELLA_TOOLS & string, UmbrellaSpec> = {
  files: {
    category: "files",
    description: `Read and manage files in the user's workspace (E2B sandbox /home/user) plus the uploads registry. ONE tool, ONE \`action\` parameter — the action is the exact operation; pass only the fields that action needs:
- "list_folder" (path) — inspect ONE SPECIFIC folder's contents (names, types, sizes). NOT a workspace-wide analysis — for project structure, architecture or dependencies call the analyze_workspace tool (direct, no umbrella).
- "read_file" (path) — full contents of a UTF-8 text file.
- "read_file_section" (path, start, end) — a 0-based line range (verify chunks, resume writes).
- "create_file" (path, content, overwrite?) — create; refuses to overwrite unless overwrite:true.
- "write_file" (path, content) — overwrite/replace the whole file.
- "edit_file" (path, find, replace, replace_all?) — targeted find-and-replace.
- "delete_file" (path) / "delete_folder" (path) — remove.
- "create_folder" (path) — mkdir -p.
- "move_file" (source, destination) — move or rename.
- "send_file" (path) — deliver a file to the chat as a download.
- "send_folder" (path) — deliver a folder as a ZIP download.
- "verify_path" (path) — pre-create/verify dirs before writing.
- "create_file_chunk" (path, content, mode: "create"|"append", chunk_index) — write big files incrementally (>200 lines). FIRST chunk: mode "create" + chunk_index 0; following chunks: mode "append" + increasing indexes.
- "list_uploaded_files" () — the uploads registry (stable file_ids, sizes).
- "read_uploaded_file" (file_id | name) — read an uploaded file (text → contents; binary → metadata + exact sandbox path + format instructions, never base64).
- "search_documents" (query) — semantic search over uploaded documents; cite as [1], [2].
- "ocr_document" (url | base64) — extract text from an image or PDF.`,
  },
  web: {
    category: "web",
    description: `Search and read the web. ONE tool, ONE \`action\` parameter:
- "search" (query, type, limit?, page?, safeSearch?, …) — THE unified search tool (Yandex primary, Miklium + DuckDuckGo automatic fallbacks; the response's \`provider\` says who answered):
  - type "web" (query) — text web search; titles, URLs, snippets. The first step for finding information.
  - type "images" (query) — pictures: image URLs, thumbnails, dimensions, source pages.
  - type "videos" (query) — videos: titles, URLs, thumbnails, durations, channels.
  - type "reverse_image" (imageUrl) — find the web pages holding one picture (needs a DIRECT, public image link).
  - type "suggestions" (query) — as-you-type autocomplete suggestions.
  Pick the type that MATCHES the ask — pictures need "images", videos need "videos": NEVER substitute web results for an image or video ask. Optional: page (web/images/videos), sortBy "best_match"|"newest_first" (web/videos), domain yandex.com|yandex.ru|yandex.com.tr (web), region (web/suggestions), language en|tr (suggestions).
- "web_fetch" (url) — read a page's full text — the DEFAULT way to READ any page (try /llms.txt for docs). For pages that need real interaction (clicks, login, JS, anti-bot) use the cloak-browser SKILL through run_python/run_terminal (read /home/user/skills/cloak-browser/SKILL.md first).

\`safeSearch\` (search): true filters adult/explicit content; false returns fully unfiltered results; omit for the deployment default (unfiltered). Set false explicitly for sensitive-topic research where filtering drops legitimate results; set true when the user asks for family-friendly/safe results. NEVER claim a search succeeded without the tool's real response, and NEVER fabricate results — cite URLs that actually came back.`,
  },
  subagents: {
    category: "orchestration",
    description: `Delegate work to subagents. ONE tool, ONE \`action\` parameter:
- "spawn_subagent" (subagent_name, description, task_type, role?, disposable?) — delegate a task.
- "list_subagents" (include_all?) — active tasks (pending/running/waiting/retrying).
- "set_subagent_config" (…) — give a subagent its own AI (provider/model).
- "query_subagent" (…) — message a subagent, FIRE-AND-FORGET (returns on delivery, never waits for the reply).
- "poll_subagent" (task_id | chat_id, tail?) — NON-BLOCKING progress check: done?, output so far, tool activity, stall warning. The poll half of the workflow.
- "steer_subagent" (…) — mid-run course correction.
- "complete_subagent" (…) — finish a task.
- "cancel_subagent" (…) — cancel a task.
- "manage_subagent_chat" (action, …) — persistent subagent chat sessions.`,
  },
  // "schedule" umbrella REMOVED (Tool-Consolidation PRD 2026-12-23) —
  // scheduled-task tools are no longer model-visible.
  integrations: {
    category: "integrations",
    description: `External integrations — MCP servers + Composio (250+ platforms). ONE tool, ONE \`action\` parameter:
- "mcp_search_tools" (query) — discover tools on the user's configured MCP servers; FIRST STEP for integration tasks.
- "mcp_call_tool" (server, tool, args) — execute a discovered MCP tool.
- "composio_search_tools" (query) — describe the use case plainly; returns matching Composio actions + platforms.
- "composio_connect_platform" (platform) — get the OAuth link for a platform (slug like "slack").
- "composio_execute_tool" (toolName, args) — execute a discovered Composio action.`,
  },
  chats: {
    category: "chats",
    description: `Recall past conversations. ONE tool, ONE \`action\` parameter:
- "manage_chats" (operation: "list"|"read", …) — list conversations ("what did we talk about?") and read transcripts.
- "read_chat" (…) — inspect any chat's CURRENT output — a subagent's live reply or a transcript.`,
  },
  memory: {
    category: "memory",
    description: `Durable memory. Pass \`action\` + \`operation\` (or shorthand \`action\` directly):
- action="manage_memory" with operation="save"|"search"|"list"|"delete" — persistent facts about the USER (preferences, decisions) that survive across conversations.
- action="project_memory" with operation="save"|"list"|"update"|"delete"|"pin" — the CURRENT project's durable facts (project chats only).
Shorthand: \`save\`, \`search\`, \`list\`, \`delete\`, \`update\`, or \`pin\` may also be passed directly as \`action\` (pass \`scope: "project"\` to target project memory for save/list/delete).`,
  },
  todos: {
    category: "planning",
    description: `Plan multi-step work. ONE tool, ONE \`action\` parameter:
- "manage_todo" (action: "create"|"update"|"delete"|"list"|"clear", …) — create returns a stable ID like todo_8f42 — quote it later. action "clear" wipes the whole list for this chat.
- "show_todo" (ids | all:true) — render the todo table for the user (after creating/updating).`,
  },
  media: {
    category: "media",
    description: `Generate and show media. ONE tool, ONE \`action\` parameter:
- "media_generation" (operation, …) — unified Pollinations AI: image/video/audio/3D/embeddings generation. Chargeable generations need explicit two-step user confirmation.
- "create_chart" (data, x_key, series, style?) — line/bar/pie/area/scatter charts from structured data; renders inline.
- "preview_image" (url | base64, alt?) — show an image inline in the chat.`,
  },
  workspace: {
    category: "system",
    description: `Workspace-level operations. ONE tool, ONE \`action\` parameter:
- "analyze_workspace" — legacy alias for the DIRECT analyze_workspace tool (which the model sees as its own definition — prefer calling it directly). Workspace-wide analysis: structure, architecture, dependencies.
- "security_audit" () — scan the workspace for vulnerabilities and risky patterns.
- "manage_env_var" (action: "list"|"get"|"add"|"set"|"edit"|"delete", …) — sandbox env vars; list shows names only.
- "push_workspace" (reason?, force?) — synchronize the COMPLETE workspace to the user's persistent cloud workspace (OnyxBase KV). Content-addressed, resumable, integrity-verified. Call after every meaningful task that modifies workspace files — automatic persistence, no user prompt needed.
- "retrieve_workspace" (mode: "restore"|"check") — restore (or just check) the persistent cloud workspace into the sandbox. Call BEFORE workspace-dependent work in a fresh environment.`,
  },
  custom_tools: {
    category: "tools",
    description: `Build reusable custom tools. ONE tool, ONE \`action\` parameter:
- "manage_custom_tool" (action: "create"|"edit"|"delete", …) — http_webhook (POSTs args as JSON) or python_snippet (runs run(**params)) tools.
- "create_custom_tool" (…) — create a specialized capability on the fly (e.g. for a subagent).`,
  },
};

// ---------------------------------------------------------------------------
// Registration + hiding.
// ---------------------------------------------------------------------------

const MEMORY_SHORTHAND_VERBS = new Set(["save", "search", "list", "delete", "update", "pin"]);

// DIRECT KEEPER ACTIONS (workspace-analysis PRD §2.1, 2026-12-23): granular
// tools that stay MODEL-VISIBLE instead of umbrella-hidden. The agent kept
// substituting files/list_folder "." for workspace analysis because
// analyze_workspace was buried as one of 16 workspace-umbrella actions —
// undiscoverable behind a generic "Workspace-level operations" description.
// The umbrella still dispatches the action (legacy calls keep working),
// but the direct tool with its full description is what the model sees.
// (Same precedent as run_python / run_terminal — Agent-Honesty PRD §8.)
const DIRECT_KEEPER_ACTIONS = new Set(["analyze_workspace"]);

for (const [umbrella, actions] of Object.entries(UMBRELLA_TOOLS)) {
  const spec = SPECS[umbrella];
  if (!spec) continue; // every umbrella must have a spec — type-enforced, runtime-guarded

  const actionChoices =
    umbrella === "memory"
      ? [...actions, ...MEMORY_SHORTHAND_VERBS]
      : [...actions];

  registerTool(
    umbrella,
    spec.description,
    {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: actionChoices,
          description: `The exact operation to run. One of: ${actionChoices.join(", ")}.`,
        },
        operation: {
          type: "string",
          description:
            "Sub-operation when the target granular tool takes its own `action` (e.g. 'save', 'search', 'list', 'delete', 'update', 'pin', 'create', 'read').",
        },
      },
      required: ["action"],
      // Granular parameters ride alongside `action` — the target tool's own
      // handler validates them (its schema is the source of truth).
      additionalProperties: true,
    },
    async (args, ctx) => {
      const rawArgs = args as Record<string, unknown>;
      const rawAction = typeof rawArgs.action === "string" ? rawArgs.action.trim() : "";
      const rawOp =
        (typeof rawArgs.operation === "string" && rawArgs.operation.trim()) ||
        (typeof rawArgs.sub_action === "string" && rawArgs.sub_action.trim()) ||
        (typeof rawArgs.subaction === "string" && rawArgs.subaction.trim()) ||
        (typeof rawArgs.op === "string" && rawArgs.op.trim()) ||
        "";

      let targetAction = rawAction;
      let forwardedSubAction = rawOp;

      if (umbrella === "memory" && MEMORY_SHORTHAND_VERBS.has(rawAction)) {
        const useProject =
          rawArgs.scope === "project" ||
          rawAction === "update" ||
          rawAction === "pin" ||
          rawArgs.memory_id !== undefined ||
          rawArgs.pinned !== undefined;
        targetAction = useProject ? "project_memory" : "manage_memory";
        forwardedSubAction = rawAction;
      }

      if (!targetAction || !actions.includes(targetAction)) {
        return {
          error: `Unknown or missing action '${rawAction}' for ${umbrella}.`,
          valid_actions: actionChoices,
          fix: `Call ${umbrella} with action set to one of: ${actionChoices.join(", ")}, passing that operation's parameters alongside.`,
        };
      }
      const target = getTool(targetAction);
      if (!target) {
        return {
          error: `Action '${targetAction}' is not available right now.`,
          fix: `It may need configuration (e.g. an MCP server or integration connection) — check with the matching discovery action, or tell the user honestly.`,
        };
      }
      // Strip wrapper routing fields FIRST — the payload below is what the handler sees.
      const {
        action: _dropAction,
        operation: _dropOp,
        sub_action: _dropSubAction,
        subaction: _dropSubaction,
        op: _dropShortOp,
        scope: _dropScope,
        ...rest
      } = rawArgs;

      // Promote `operation` (or memory shorthand verb) onto `rest.action` ONLY when
      // the target granular tool declares an `action` property in its schema.
      const targetProps =
        (target.parameters as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
      if (forwardedSubAction && "action" in targetProps) {
        rest.action = forwardedSubAction;
      }

      // REQUIRED-FIELD PRE-VALIDATION
      const schema = target.parameters as { required?: unknown } | undefined;
      const required = Array.isArray(schema?.required)
        ? (schema!.required as unknown[]).filter((f): f is string => typeof f === "string")
        : [];
      if (required.length) {
        const missing = required.filter(
          (f) => rest[f] === undefined || rest[f] === null || rest[f] === "",
        );
        if (missing.length) {
          return {
            error: `Missing required field${missing.length > 1 ? "s" : ""} for '${targetAction}': ${missing.join(", ")}.`,
            fix: `Call ${umbrella} with action '${targetAction}' and provide: ${required.join(", ")}.`,
          };
        }
      }
      // Pass the rest through — with required fields pre-validated, the
      // granular handler executes on a complete payload.
      return target.handler(rest, ctx);
    },
    false,
    spec.category,
  );

  // Hide the granular tools this umbrella absorbed (by name — covers
  // late-registering tools too, e.g. the per-turn MCP meta-tools) — EXCEPT
  // the direct keeper actions, which stay model-visible (see the comment
  // at DIRECT_KEEPER_ACTIONS above: hiding analyze_workspace is what broke
  // workspace-level tool selection in the first place).
  for (const granular of actions) {
    if (!DIRECT_KEEPER_ACTIONS.has(granular)) hideTool(granular);
  }
}
