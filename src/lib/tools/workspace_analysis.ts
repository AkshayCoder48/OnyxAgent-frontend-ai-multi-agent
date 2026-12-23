"use client";

/**
 * Pre-Execution Workspace Analysis tool (`analyze_workspace`).
 *
 * Before starting ANY task, the orchestrator calls this tool to build a
 * compact picture of the workspace — structure, key project metadata,
 * configured integrations, available tools, env vars, existing subagents,
 * and stored memories. The output drives the Intelligent Planning
 * Pipeline (see `runtime.ts` system prompt) — complexity detection, role
 * assignment, and disposable-agent decisions.
 *
 * PRD §3 (2026-12-17) — COMPACT + SKILL DISCOVERY DELEGATED:
 *   · The output ALWAYS begins with two mandatory notes (see NOTES below)
 *     — they are their own `notes` field AND the head of `summary`, so no
 *     consumer can miss them and no truncation can push them below the
 *     workspace information.
 *   · The tool does NOT list skills directly (no skill arrays, no skill
 *     descriptions, no library dumps) — NOTE 1 points the agent at the
 *     `list_skill` tool instead. Skill discovery is list_skill's job.
 *   · Everything is summarized: tool names without descriptions, counts +
 *     pointers for the marketplaces, slim subagent/memory rows, a tighter
 *     default file budget.
 *
 * Registered in the "orchestration" category with NO approval gate so the
 * agent can run it freely on every turn without HITL friction.
 *
 * PERF (PRD §22): all heavy lifting lives in `workspace-snapshot.ts` —
 * ONE exec round trip for the whole tree, ONE batched round trip for key
 * files, local scans in parallel, a 60s TTL cache + tree-digest reuse,
 * and NO sandbox rotation trigger.
 *
 * All sub-queries are wrapped in try/catch and the tool ALWAYS returns a
 * result object — partial failures are surfaced in `errors` so the agent
 * still gets whatever data is available.
 */

import { registerTool, listTools, type ToolContext } from "./registry";
import {
  getWorkspaceSnapshot,
  type EnvVarInfo,
  type KeyFiles,
  type LocalScanResult,
  type WorkspaceFile,
} from "./workspace-snapshot";
import { summarizeMcpMarket, summarizeSkillMarketplace } from "@/lib/skills/catalog-registry";
import {
  MASTER_SKILLS_COUNT,
  MASTER_SKILLS_VERSION,
  MASTER_INDEX_PATH,
  MASTER_LIBRARY_PATH,
} from "@/lib/agent/master-skills";

// ---------------------------------------------------------------------------
// The two mandatory notes (PRD §3.2 — exact order, always first).
// ---------------------------------------------------------------------------

export const WORKSPACE_NOTES = [
  'NOTE 1: Always discover and list available skills using the "list_skill" tool. If the tool is unavailable, add or restore it before proceeding.',
  'NOTE 2: Read only ".md" files when inspecting skill documentation. Do not automatically read unrelated files or other file formats.',
] as const;

// ---------------------------------------------------------------------------
// Types (output shape — PRD §3: compact, no direct skill listings).
// ---------------------------------------------------------------------------

/** Slim subagent row — name/role/status only (no full config dumps). */
interface SubagentRow {
  name: string;
  role?: string;
  enabled?: boolean;
  lifecycle_status?: string;
}

interface WorkspaceSummary {
  /** The two mandatory PRD notes — ALWAYS the first field, ALWAYS rendered
   *  at the head of `summary`. Non-negotiable contract. */
  notes: string[];
  files: WorkspaceFile[];
  file_count: number;
  total_size_bytes: number;
  key_files: KeyFiles;
  /** COUNTS ONLY for the skill surfaces — discovery is list_skill's job
   *  (PRD §3.3: analyze_workspace must never list skills directly). */
  skills: { user_installed: number; master_library_count: number; discover_via: string };
  mcp_servers: Array<{ name: string }>;
  /** Tool names + categories only — descriptions were the biggest bloat. */
  available_tools: Array<{ name: string; category?: string }>;
  env_vars: EnvVarInfo[];
  existing_subagents: SubagentRow[];
  /** Slim memory rows — name + created (no content bodies). */
  memories: Array<{ name: string; created_at?: string }>;
  /** Master skill library pointer (metadata only — NO skill listing). */
  master_skill_library: {
    version: string;
    count: number;
    path: string;
    index_path: string;
    list_via: string;
  };
  /** LIVE skill directory pointer (metadata only — browse via manage_skill). */
  skill_marketplace: { url: string; browse_via: string };
  /** MCP Market pointer (count only — details via manage_mcp "market"). */
  mcp_market: { count: number; list_via: string };
  summary: string;
  errors: string[];
  /** Superset telemetry — never consumed by logic, safe to ignore. */
  meta?: { cached: boolean; scan_ms: number; tree_digest: string };
}

const EMPTY_LOCAL: LocalScanResult = {
  skills: [],
  mcp_servers: [],
  env_vars: [],
  existing_subagents: [],
  memories: [],
  mcp_market: summarizeMcpMarket() as unknown as Array<Record<string, unknown>>,
  errors: [],
};

// ---------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------

function basename(p: string): string {
  const parts = p.split("/");
  return parts[parts.length - 1] ?? p;
}

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** Slim a raw subagent row to name/role/status (unknown shapes tolerated). */
function slimSubagent(raw: Record<string, unknown>): SubagentRow {
  return {
    name: typeof raw.name === "string" ? raw.name : String(raw.id ?? "unnamed"),
    role: typeof raw.role === "string" ? raw.role : undefined,
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : undefined,
    lifecycle_status: typeof raw.lifecycle_status === "string" ? raw.lifecycle_status : undefined,
  };
}

/** Slim a raw memory row to name + created. */
function slimMemory(raw: Record<string, unknown>): { name: string; created_at?: string } {
  return {
    name: typeof raw.name === "string" ? raw.name : String(raw.title ?? raw.id ?? "unnamed"),
    created_at: typeof raw.created_at === "string" ? raw.created_at : undefined,
  };
}

// ---------------------------------------------------------------------------
// Tool: analyze_workspace
// ---------------------------------------------------------------------------

registerTool(
  "analyze_workspace",
  `THE workspace-wide analysis tool — build a real understanding of the project AS A WHOLE: structure and architecture, important files and directories, technologies and dependencies, relationships between components, and potential issues or inconsistencies. Use it whenever the task needs WORKSPACE-LEVEL understanding: "understand this project", "analyse the architecture", "what does this codebase do", or BEFORE planning any non-trivial work. Returns a compact picture: file tree + key project files (README, package.json, configs), detected technologies, tool/skill/MCP pointers, env vars, subagents, and memories — always led by two mandatory notes (skill discovery via the "list_skill" tool; read only ".md" skill docs).
ROUTING — do NOT substitute: one SPECIFIC folder → files (action "list_folder"); one SPECIFIC file → files (action "read_file"); exact filename/content lookup → files (action "search_documents"). A folder listing — especially list_folder "." — is NEVER a workspace analysis: call THIS tool for workspace-level understanding.
CRITICAL: Call this BEFORE modifying files or spawning subagents. Use the output to: detect project type and languages, pick specialist roles, decide disposable vs persistent agents, avoid duplicating subagents, and match observed coding style.`,
  {
    type: "object",
    properties: {
      max_files: {
        type: "number",
        description: "Maximum number of files to enumerate (default 200). Caps result size.",
        default: 200,
      },
      read_key_files: {
        type: "boolean",
        description: "Whether to read the contents of README, package.json, configs, .env files (default true).",
        default: true,
      },
    },
    additionalProperties: false,
  },
  async (args, ctx: ToolContext): Promise<WorkspaceSummary> => {
    const startedAt = Date.now();
    const maxFiles = Math.max(1, Math.floor((args.max_files as number) ?? 200));
    const readKeyFiles = (args.read_key_files as boolean) ?? true;

    // ── Snapshot: cached fast path or 1–2 round trips (see workspace-snapshot) ──
    const snap = await getWorkspaceSnapshot(ctx, { readKeyFiles });

    const errors: string[] = [...snap.errors];

    // Slice the cached full tree down to the per-call budget.
    const files: WorkspaceFile[] = snap.files.slice(0, maxFiles);
    const truncated = snap.treeTruncated || snap.files.length > files.length;
    if (truncated) {
      errors.push(`File list truncated at ${maxFiles} entries — increase max_files for full listing.`);
    }

    const key_files: KeyFiles = snap.keyFiles ?? {};
    const local = snap.localScan ?? EMPTY_LOCAL;
    const { skills, mcp_servers, env_vars, existing_subagents, memories } = local;

    // ---- Available tools (names + categories only — no descriptions) ------
    let available_tools: Array<{ name: string; category?: string }> = [];
    try {
      available_tools = listTools(ctx).map((t) => ({ name: t.name, category: t.category }));
    } catch (err) {
      errors.push(`Failed to list tools: ${err instanceof Error ? err.message : String(err)}`);
    }

    // ---- Summary ------------------------------------------------------------
    const total_size_bytes = files.reduce((sum, f) => sum + (f.size || 0), 0);
    const file_count = files.filter((f) => f.type === "file").length;
    const dir_count = files.filter((f) => f.type === "directory").length;

    // Detect project type from file extensions + key files.
    const exts = new Set<string>();
    for (const f of files) {
      if (f.type !== "file") continue;
      const base = basename(f.path);
      const dot = base.lastIndexOf(".");
      if (dot > 0) exts.add(base.slice(dot + 1).toLowerCase());
    }

    const project_signals: string[] = [];
    if (key_files.package_json) project_signals.push("Node.js");
    if (exts.has("tsx") || exts.has("jsx")) project_signals.push("React/Next.js");
    if (exts.has("ts") || exts.has("js")) project_signals.push("TypeScript/JavaScript");
    if (exts.has("py")) project_signals.push("Python");
    if (exts.has("go")) project_signals.push("Go");
    if (exts.has("rs")) project_signals.push("Rust");
    if (exts.has("java")) project_signals.push("Java");
    if (exts.has("rb")) project_signals.push("Ruby");
    if (key_files.dockerfile) project_signals.push("Docker");
    if (exts.has("prisma")) project_signals.push("Prisma");

    // The two mandatory notes LEAD the summary (PRD §3.2) and the workspace
    // picture follows — counts + pointers, never skill dumps.
    const summary = [
      ...WORKSPACE_NOTES,
      `Workspace: ${file_count} files (${dir_count} directories, ${humanSize(total_size_bytes)}${truncated ? " — TRUNCATED" : ""}).`,
      project_signals.length > 0
        ? `Technologies: ${project_signals.join(", ")}.`
        : `No specific technologies detected from file extensions.`,
      `Key files read: ${Object.keys(key_files).filter((k) => (key_files as Record<string, unknown>)[k]).length}.`,
      `Skills: ${skills.length} user-installed + ${MASTER_SKILLS_COUNT} master-library — discover them with the list_skill tool (never listed here).`,
      `Tools available: ${available_tools.length}. MCP servers: ${mcp_servers.length}.`,
      `Subagents: ${existing_subagents.length} (active: ${existing_subagents.filter((s) => (s as Record<string, unknown>).enabled !== false && (s as Record<string, unknown>).lifecycle_status !== "disposed").length}). Memories: ${memories.length}.`,
      `Env vars configured: ${env_vars.length}.`,
      errors.length > 0 ? `Warnings: ${errors.length} (see errors[]).` : `No warnings.`,
    ].join(" ");

    return {
      // ALWAYS first (PRD §3.2): the two mandatory notes.
      notes: [...WORKSPACE_NOTES],
      files,
      file_count,
      total_size_bytes,
      key_files,
      skills: {
        user_installed: skills.length,
        master_library_count: MASTER_SKILLS_COUNT,
        discover_via: 'the "list_skill" tool (if unavailable, add or restore it before proceeding)',
      },
      mcp_servers: mcp_servers
        .map((m) => ({ name: String((m as Record<string, unknown>).name ?? (m as Record<string, unknown>).id ?? "unnamed") }))
        .slice(0, 20),
      available_tools,
      env_vars,
      existing_subagents: existing_subagents.slice(0, 30).map((s) => slimSubagent(s as Record<string, unknown>)),
      memories: memories.slice(0, 30).map((m) => slimMemory(m as Record<string, unknown>)),
      master_skill_library: {
        version: MASTER_SKILLS_VERSION,
        count: MASTER_SKILLS_COUNT,
        path: MASTER_LIBRARY_PATH,
        index_path: MASTER_INDEX_PATH,
        list_via: 'the "list_skill" tool',
      },
      skill_marketplace: {
        url: summarizeSkillMarketplace().url as string,
        browse_via: 'manage_skill action "search_marketplace"',
      },
      mcp_market: {
        count: (local.mcp_market?.length ?? (summarizeMcpMarket() as unknown as Array<Record<string, unknown>>).length),
        list_via: 'manage_mcp action "market"',
      },
      summary,
      errors,
      meta: {
        cached: snap.fromCache,
        scan_ms: Date.now() - startedAt,
        tree_digest: snap.treeDigest,
      },
    };
  },
  false,
  "orchestration",
);
