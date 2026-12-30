/**
 * TOOL DISPLAY NAMES — the UI-only plain-language labels for tool names.
 *
 * USER DIRECTIVE (2026-11-01): "replace code-ish name like manage_custom_tool,
 * edit_tool … to plain, UI only not in background where it execs, and using
 * custom tools are saying custom_tools at name looking too ugly". The
 * REGISTRY names (what the model calls, what dispatches, what persists) are
 * untouched — this module only changes what the UI RENDERS when a name
 * would otherwise leak into a human-facing surface (tool-call card titles,
 * timeline verbs, live captions, friendly sentences, the subagent sidebar).
 *
 * Two layers:
 *   1. EXACT PLAIN NAMES for the code-ish families the user called out —
 *      `custom_tools` / `manage_custom_tool` / `edit_tool` render as
 *      "Custom Tools"; every other manage_* umbrella family gets its plain
 *      noun ("Skills", "MCP Servers", "Memory" …).
 *   2. A HUMANIZING FALLBACK for everything else (user-created custom tools
 *      with snake_case names included): split on underscores, title-case the
 *      words — `my_weather_widget` → "My Weather Widget" — never a raw
 *      code identifier on screen.
 *
 * Dependency-free — safe to import anywhere in the UI.
 */

/** Exact plain-name overrides: registry name → what the UI shows. */
export const TOOL_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  // ── Custom tools (the called-out family) ──────────────────────────────
  // The umbrella (`custom_tools`), the manager (`manage_custom_tool`), and
  // the legacy granulars all render as the same plain noun; the per-call
  // nuance (create / edit / delete) already rides the argument chip.
  custom_tools: "Custom Tools",
  manage_custom_tool: "Custom Tools",
  create_custom_tool: "Custom Tools",
  create_tool: "Custom Tools",
  edit_tool: "Custom Tools",
  delete_tool: "Custom Tools",

  // ── Merged multi-function families → plain nouns ──────────────────────
  manage_skill: "Skills",
  list_skill: "Skills",
  manage_memory: "Memory",
  manage_env_var: "Environment Variables",
  manage_chats: "Past Chats",
  manage_subagent_chat: "Subagent Chats",
  manage_todo: "Todos",
  manage_todos: "Todos",
  show_todo: "Todos",

  // ── Workspace / background ────────────────────────────────────────────
  analyze_workspace: "Workspace Scan",
  security_audit: "Security Audit",
  ocr_document: "Document Reader",

  // ── Subagent orchestration ────────────────────────────────────────────
  spawn_subagent: "Subagent",
  list_subagents: "Subagents",
  set_subagent_config: "Subagent Setup",
  query_subagent: "Subagent Chat",
  poll_subagent: "Subagent Check",
  steer_subagent: "Subagent Chat",
  complete_subagent: "Subagent",
  cancel_subagent: "Subagent",

  // ── Skills / knowledge ────────────────────────────────────────────────
  load_skill: "Skill",
  list_skills: "Skills",
  read_skill: "Skill",
  search_documents: "Documents",
  project_memory: "Project Memory",
};

/**
 * The plain UI label for a tool name. Exact overrides win; anything else
 * humanizes (snake_case → Title Case words) so no raw code identifier —
 * not even a user-created custom tool's `my_cool_widget` — ever renders.
 */
export function toolDisplayName(name: string): string {
  const exact = TOOL_DISPLAY_NAMES[name];
  if (exact) return exact;
  if (!name) return name;
  const words = name
    .replace(/_(tool|tools)$/i, "")
    .split(/[\s_]+/)
    .filter(Boolean);
  if (words.length === 0) return name;
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

/**
 * TOOL DISPLAY DESCRIPTIONS — the UI-only plain-language one-liner for a
 * registry tool's raw `description` text (UI-stabilization PRD §11.3).
 *
 * Registry descriptions are written FOR THE MODEL: the umbrella specs start
 * with a human summary but then carry LLM-facing dispatch instructions
 * ("ONE tool, ONE `action` parameter — the action is the exact operation …"),
 * per-action parameter enumerations, error-recovery fix strings and other
 * developer prose that must NEVER leak onto a user-facing card. This
 * extracts the leading human sentence (up to the first hard stop: period,
 * "ONE tool", "Action:", or a parameter bullet) and appends an ellipsis
 * whenever anything was hard-capped, so nothing is silently truncated.
 */
export function toolDisplayDescription(raw: string | null | undefined, cap = 120): string {
  const text = (raw ?? "").trim();
  if (!text) return "No description";
  // Cut at the first sentence boundary or LLM-instruction marker. A minimum
  // length of 12 chars guards against degenerate boundaries inside
  // abbreviations ("e.g." / "vs.").
  const markers = [
    text.search(/\.\s|\.$/), // first sentence end
    text.search(/ONE tool|ONE `action`|Action:/i), // LLM dispatch prose
    text.search(/\n/), // first line only
  ].filter((i) => i >= 12);
  const cut = markers.length ? Math.min(...markers) : -1;
  if (cut > 0 && cut <= cap) {
    return `${text.slice(0, cut).trim()}.`;
  }
  // No early boundary: hard-cap on a word boundary with a visible ellipsis.
  if (text.length <= cap) return text;
  return `${text.slice(0, cap).replace(/\s+\S*$/, "").trim()}…`;
}
