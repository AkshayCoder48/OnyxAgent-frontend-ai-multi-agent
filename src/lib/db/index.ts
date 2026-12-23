"use client";

/**
 * Dexie (IndexedDB) persistence layer — the backendless replacement for the
 * original PostgreSQL + SQLAlchemy backend.
 *
 * Tables mirror the cloned app's existing data model so the existing hooks,
 * services and components (which import types from `@/types`) keep working
 * without modification.
 *
 * NOTE: All files here are NEW. The cloned app's `src/lib/db.ts` (Prisma stub)
 * was removed in a prior task; this is the canonical client going forward.
 */

import Dexie, { type Table } from "dexie";
import type {
  User,
  Conversation,
  ConversationMessage,
  ConversationToolCall,
  MessageRating,
  ConversationShare,
  ChartSpec,
  Todo,
  Project,
  ProjectMemoryItem,
  ApprovalRequest,
  MessageSearchRow,
} from "@/types";

// ---------------------------------------------------------------------------
// Row shapes — augment the wire types with the columns the original backend
// stored but that the cloned types collapse into `unknown`/`Record<string, unknown>`.
// Every row keeps a `created_at` / `updated_at` pair so Dexie hooks can mirror
// the SQLAlchemy `TimestampMixin`.
// ---------------------------------------------------------------------------

export interface UserRow extends User {
  /** Encrypted (vault) salt + check string. Never the plaintext passphrase. */
  vault_salt: string;
  vault_check: string;
  /** First-user auto-promotion; admin UI in original app gated on this. */
  is_app_admin?: boolean;
  updated_at: string;
}

export interface ConversationRow extends Conversation {
  /** Last-message preview for sidebar — avoids a join on every list call. */
  last_message_preview?: string | null;
  last_message_at?: string | null;
  /** LEGACY chat-branches field (retired architecture): present only on
   *  rows written before the v12 migration cleared the pointers. Kept
   *  typed so the v12 upgrade can null it — application code never reads
   *  it. */
  active_leaf_id?: string | null;
}

export interface MessageRow extends Omit<ConversationMessage, "parts"> {
  /** Reasoning trace persisted alongside `content`. */
  thinking?: string | null;
  reasoning?: string | null;
  /** Ordered timeline (assistant turns). Serialized MessagePart[].
   *  Stored as `unknown[]` because the wire shape is loosely-typed JSON
   *  (the runtime parses parts lazily from the persisted JSON). */
  parts?: unknown[] | null;
  /** LEGACY chat-branches field (retired architecture): present only on
   *  rows written before the v12 migration cleared the fork links. Kept
   *  typed so the v12 upgrade can null it — application code never reads
   *  it. */
  parent_id?: string | null;
}

export interface ToolCallRow extends ConversationToolCall {
  /** Free-form error string (status="failed"). */
  error_message?: string | null;
}

export interface ChatFileRow {
  id: string;
  user_id: string;
  message_id?: string | null;
  conversation_id?: string | null;
  filename: string;
  mime_type: string;
  size: number;
  /** OPFS-relative path (e.g. `users/<userId>/files/<id>/<filename>`). */
  storage_path: string;
  file_type: string;
  /** Pre-parsed text content for ingestion into the agent's prompt context. */
  parsed_content?: string | null;
  created_at: string;
  updated_at: string;
}

export interface MessageRatingRow extends MessageRating {
  updated_at: string;
}

export type ConversationShareRow = ConversationShare;

export interface UserSlashCommandRow {
  id: string;
  user_id: string;
  name: string;
  /** null for built-in overrides; non-null for user-defined custom commands. */
  prompt: string | null;
  is_enabled: boolean;
  created_at: string;
  updated_at: string | null;
}

export interface AIProviderRow {
  id: string;
  user_id: string;
  name: string;
  base_url: string;
  /** Encrypted (vault) API key. */
  api_key_encrypted: string;
  models: string[];
  model_type: "chat" | "responses";
  tools_enabled: boolean;
  /** When true, use the base URL as-is (no /chat/completions suffix). */
  no_prefix?: boolean;
  /** When true, sends `chat_template_kwargs: {"enable_thinking": true}` in
   *  the request body (for providers like Poolside that support native
   *  thinking/reasoning tokens via this parameter). */
  thinking_enabled?: boolean;
  /** Request parameters to EXCLUDE from request bodies — for model routes
   *  that reject standard params (e.g. temperature) with HTTP 400
   *  unsupported_parameter. Managed in Settings → Config → Edit Provider. */
  disabled_params?: string[];
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface UserSettingsRow {
  id: string;
  user_id: string;
  system_prompt: string | null;
  system_prompt_enabled: boolean;
  /** Encrypted (vault) E2B sandbox key. */
  e2b_api_key_encrypted: string | null;
  /** Encrypted (vault) Tavily key. */
  tavily_api_key_encrypted: string | null;
  /** Encrypted (vault) embeddings key. */
  embeddings_api_key_encrypted: string | null;
  /** Env vars for the sandbox: `{ name: { value, is_secret_encrypted } }`. */
  env_vars: Record<string, { value: string; is_secret: boolean }>;
  /** Catch-all JSON column for future settings. */
  extra: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface MCPServerRow {
  id: string;
  user_id: string;
  name: string;
  transport: "stdio" | "sse" | "streamable_http";
  command?: string | null;
  args: string[];
  env: Record<string, string>;
  url?: string | null;
  headers: Record<string, string>;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface CustomToolRow {
  id: string;
  user_id: string;
  name: string;
  description: string;
  parameters_schema: Record<string, unknown>;
  impl_kind: "http_webhook" | "python_snippet";
  http_url?: string | null;
  http_headers: Record<string, string>;
  python_source?: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface SkillRow {
  id: string;
  user_id: string;
  name: string;
  description: string | null;
  /** OPFS-relative directory path containing SKILL.md. */
  dir_path: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
  /** Optional version string (read from SKILL.md frontmatter). */
  version?: string | null;
  /** Where the skill came from — "upload" (ZIP/SKILL.md upload),
   *  "catalog" (SkillsMP marketplace), or "restore" (OnyxBase cloud restore). */
  source?: "catalog" | "upload" | "restore" | "local" | string;
  /** Number of files in the skill directory (SKILL.md + bundled assets). */
  file_count?: number | null;
  // -- OnyxBase cloud-sync bookkeeping (PRD §8) ------------------------------
  // Sync state is a CACHE for the UI badge — the display state is always
  // re-derived by `reconcileSkillsFromCloud` (sha vs cloud manifest), so a
  // stale "syncing" from a crashed session can never permanently lie.
  /** "local" | "synced" | "syncing" | "sync_failed" (badge cache). */
  sync_state?: "local" | "synced" | "syncing" | "sync_failed" | null;
  /** ISO timestamp of the last SUCCESSFUL push of this skill. */
  synced_at?: string | null;
  /** sha256 of the pushed skill payload at the last successful push. */
  cloud_sha256?: string | null;
  /** Number of KV chunk records the pushed skill occupies. */
  sync_chunks?: number | null;
  /** Last sync error (kept for the "Sync failed" tooltip). */
  sync_error?: string | null;
}

// Charts/Maps are stored as part of a tool_call's `result` JSONB column. We
// keep a side table for the chart-tool to write structured specs to (mirrors
// the original `chart_tool.py` `ChartSpec` Pydantic model) — kept light so the
// runtime can hydrate chart messages without re-parsing tool-call results.
export interface ChartSpecRow {
  id: string;
  user_id: string;
  conversation_id: string;
  message_id: string;
  tool_call_id: string;
  spec: ChartSpec;
  created_at: string;
}

/** Per-conversation agent todos (PRD "Agent Todo System"). One row per
 *  conversation holding the full todo list — written by the manage_todo /
 *  show_todo tools, hydrated on conversation restore so todos survive
 *  page refreshes. */
export interface TodoListRow {
  /** Primary key = conversation id (one row per conversation). */
  conversation_id: string;
  todos: Todo[];
  updated_at: string;
}

// -- Projects data layer (PRD §3–§9, §14) — rows map 1:1 to the wire types
//    in `src/types/project.ts`; the v4 tables below store them directly.

// ---------------------------------------------------------------------------
// Dexie subclass — typed tables for the whole app.
// ---------------------------------------------------------------------------

/** Unified skill registry — REA_Skill manifest rows (user_id "global";
 * the bundled seed materializes here and the synchronizer refreshes it
 * from the upstream GitHub API). */
export interface SkillRegistryRow {
  id: string;
  user_id: string;
  name: string;
  description: string;
  category: string;
  /** Repo-relative SKILL.md path. */
  path: string;
  /** Git blob SHA (GitHub trees-API comparable). */
  sha: string;
  updated_at: string;
}

/** Workspace Time Machine snapshot (PRD §5) — the Dexie row; file blobs
 * live in OPFS under users/<uid>/snapshots/<id>/…, addressed by the
 * per-file sha256 manifest so integrity can be re-verified any time. */
export interface WorkspaceSnapshotRow {
  id: string;
  user_id: string;
  conversation_id: string | null;
  name: string;
  description: string;
  kind: "manual" | "auto" | "pre_change" | "post_change" | "failure_recovery" | "checkpoint" | "fusion";
  created_at: number;
  file_count: number;
  total_bytes: number;
  /** Caps (file count / total bytes) truncated the capture — flagged. */
  partial: boolean;
  partial_reason?: string;
  manifest: Array<{ path: string; size: number; sha256: string; binary: boolean }>;
  integrity: {
    status: "unverified" | "verified" | "partial" | "mismatch";
    verifiedAt: string | null;
    filesChecked: number;
    mismatches: string[];
  };
}


/** Detached sandbox-agent run (the "close and resume" architecture): the
 *  orchestration loop runs INSIDE the E2B sandbox as a nohup Python process,
 *  so it survives the browser closing. One row per started run; the row is
 *  the client's durable pointer to (sandboxId, run state, seed size) — the
 *  sync-on-return path uses it to know which history entries are NEW and
 *  which results were already written back into the conversation. */
export interface DetachedRunRow {
  id: string;
  user_id: string;
  conversation_id: string;
  sandbox_id: string;
  status: "starting" | "running" | "completed" | "failed" | "stopped" | "synced";
  prompt: string;
  /** Number of seed messages written into the run config — everything in
   *  chat_history.json at index >= seed_count is NEW output to sync. */
  seed_count: number;
  provider_model: string;
  chat_url: string;
  started_at: number;
  updated_at: number;
  finished_at?: number | null;
  error?: string | null;
  /** Dexie message id of the synced assistant result (dedupe guard). */
  result_message_id?: string | null;
  /** The FULL run config (seed messages included) — the client-side
   *  fallback bundle for exec_recover (AI Runner Stability PRD §4/§5):
   *  when the server mirror is cold (fresh serverless instance, closed
   *  tab), recovery rebuilds the bundle from this instead of failing with
   *  no_persisted_checkpoint. */
  run_config?: Record<string, unknown> | null;
  /** Set when the run was stopped because the user DELETED the messages it
   *  was rendering into (delete-from-here during generation): the landing
   *  then writes NOTHING — a late completion must never recreate deleted
   *  messages (message-simplification PRD §8). */
  cancel_reason?: "messages_deleted" | null;
  /** True when this run was started by the detached ("sandbox runs") send
   *  toggle rather than a mid-turn adoption. Only affects the honest-failure
   *  copy shown when no result was produced. */
  handoff?: boolean;
  /** Task 41 (unified execution engine): when set, the run executes inside
   *  its OWN per-execution directory (.onyx/exec/<exec_id>/ — isolated
   *  events/history/meta/result) through the unified controller instead of
   *  the legacy single-run paths. Rows without it keep the legacy lane. */
  exec_id?: string | null;
}

/** A scheduled task's CLIENT MIRROR (Task 41 — unified scheduled engine).
 *  The authoritative definition lives in the sandbox registry
 *  (.onyx/sched/registry.json — covered by the /home/user backup); this row
 *  is the UI's instant local copy + the rebuild handle if the sandbox is
 *  ever lost entirely. NEVER stores the provider api_key (secrets stay in
 *  the sandbox). */
export interface ScheduledTaskRow {
  id: string;
  user_id: string;
  /** The task's dedicated persistent chat (a real conversation — the task's
   *  occurrence results land into it, and user messages typed into it are
   *  queued to the sandbox task chat). */
  conversation_id: string;
  name: string;
  instructions: string;
  /** JSON.stringify of the ScheduleSpec (once|interval|daily|weekly|monthly|cron). */
  schedule: string;
  timezone: string;
  enabled: boolean;
  misfire_policy: "run_missed" | "skip";
  has_provider: boolean;
  provider_model: string | null;
  created_at: number;
  updated_at: number;
  /** Mirrored scheduler bookkeeping (refreshed from the daemon on sync). */
  next_run_at?: number | null;
  last_run_at?: number | null;
  last_run_state?: string | null;
  last_occurrence_id?: string | null;
  /** created_at (epoch ms) of the last user message pushed to the sandbox inbox. */
  last_inbox_at?: number;
  /** Dexie message id of the task prompt (the instructions — id-excluded
   *  from the inbox push; it already lives in the registry definition). */
  prompt_message_id?: string;
}

/** Client mirror of a per-execution record (Task 41). The authoritative
 *  meta/events/result live inside the sandbox; this row gives the UI instant
 *  state on load + a history the user can inspect without the sandbox. */
/**
 * INTERRUPTED-FOREGROUND-TURN HANDOFF (background-execution PRD §5): one
 * pending foreground turn per (user, conversation) — recorded at fg
 * dispatch, consumed exactly once by the reattach effect's sandbox
 * handoff. Never carries a decrypted provider key (rowId only).
 */
export interface InterruptedTurnProvider {
  rowId: string | null;
  baseUrl: string;
  model: string;
  modelType?: "chat" | "responses";
  toolsEnabled?: boolean;
  noPrefix?: boolean;
  thinkingEnabled?: boolean;
  disabledParams?: string[];
}

export interface InterruptedTurnRow {
  /** Deterministic: `${userId}:${conversationId}` — one pending per chat. */
  id: string;
  user_id: string;
  conversation_id: string;
  status: "pending" | "handed_off" | "failed";
  user_message: string;
  system_prompt: string;
  temperature: number | null;
  thinking_effort: "low" | "medium" | "high" | null;
  file_ids: string[];
  provider: InterruptedTurnProvider | null;
  provider_is_anonymous: boolean;
  created_at: number;
  updated_at: number;
}

export interface ExecutionRow {
  id: string;
  user_id: string;
  conversation_id: string;
  sandbox_id: string;
  exec_type: string;
  state: string;
  prompt: string;
  started_at: number;
  updated_at: number;
  finished_at?: number | null;
  error?: string | null;
  error_code?: string | null;
  result_message_id?: string | null;
}

// ---------------------------------------------------------------------------
// The database class — versions below keep the historical upgrade chain
// intact (v6 created the removed Business Mode tables; v8 drops them; v9
// drops the removed Trigger.dev background_tasks mirror).
// ---------------------------------------------------------------------------

export class AppDatabase extends Dexie {
  users!: Table<UserRow, string>;
  conversations!: Table<ConversationRow, string>;
  messages!: Table<MessageRow, string>;
  tool_calls!: Table<ToolCallRow, string>;
  chat_files!: Table<ChatFileRow, string>;
  message_ratings!: Table<MessageRatingRow, string>;
  conversation_shares!: Table<ConversationShareRow, string>;
  user_slash_commands!: Table<UserSlashCommandRow, string>;
  ai_providers!: Table<AIProviderRow, string>;
  user_settings!: Table<UserSettingsRow, string>;
  mcp_servers!: Table<MCPServerRow, string>;
  custom_tools!: Table<CustomToolRow, string>;
  skills!: Table<SkillRow, string>;
  chart_specs!: Table<ChartSpecRow, string>;
  todo_lists!: Table<TodoListRow, string>;
  projects!: Table<Project, string>;
  project_memories!: Table<ProjectMemoryItem, string>;
  approval_requests!: Table<ApprovalRequest, string>;
  message_search_index!: Table<MessageSearchRow, string>;
  detached_runs!: Table<DetachedRunRow, string>;
  executions!: Table<ExecutionRow, string>;
  scheduled_tasks!: Table<ScheduledTaskRow, string>;
  interrupted_turns!: Table<InterruptedTurnRow, string>;
  skill_registry!: Table<SkillRegistryRow, string>;
  workspace_snapshots!: Table<WorkspaceSnapshotRow, string>;

  constructor(name = "agent-chat-app") {
    super(name);
    this.version(1).stores({
      // `&` = primary key, `*` = multi-entry, plain = indexed.
      users: "&id, email, is_active, created_at",
      conversations: "&id, user_id, is_archived, is_demo, created_at, updated_at, last_message_at",
      messages: "&id, conversation_id, role, created_at",
      tool_calls: "&id, message_id, tool_call_id, status, started_at",
      chat_files: "&id, user_id, message_id, conversation_id, created_at",
      message_ratings: "&id, message_id, user_id, [message_id+user_id], created_at",
      conversation_shares: "&id, conversation_id, shared_by, shared_with, share_token, created_at",
      user_slash_commands: "&id, user_id, name, [user_id+name], is_enabled",
      ai_providers: "&id, user_id, is_active, created_at",
      user_settings: "&id, user_id",
      mcp_servers: "&id, user_id, is_active, created_at",
      custom_tools: "&id, user_id, is_active, name, created_at",
      skills: "&id, user_id, name, is_active, created_at",
      chart_specs: "&id, user_id, conversation_id, message_id, tool_call_id",
    });

    // Version 2: add [user_id+name] compound index to skills table.
    // This fixes the "KeyPath [user_id+name] on object store skills is not indexed" error.
    this.version(2).stores({
      // Keep all existing stores the same, just update skills.
      users: "&id, email, is_active, created_at",
      conversations: "&id, user_id, is_archived, is_demo, created_at, updated_at, last_message_at",
      messages: "&id, conversation_id, role, created_at",
      tool_calls: "&id, message_id, tool_call_id, status, started_at",
      chat_files: "&id, user_id, message_id, conversation_id, created_at",
      message_ratings: "&id, message_id, user_id, [message_id+user_id], created_at",
      conversation_shares: "&id, conversation_id, shared_by, shared_with, share_token, created_at",
      user_slash_commands: "&id, user_id, name, [user_id+name], is_enabled",
      ai_providers: "&id, user_id, is_active, created_at",
      user_settings: "&id, user_id",
      mcp_servers: "&id, user_id, is_active, created_at",
      custom_tools: "&id, user_id, is_active, name, created_at",
      skills: "&id, user_id, name, [user_id+name], is_active, created_at",
      chart_specs: "&id, user_id, conversation_id, message_id, tool_call_id",
    });

    // Version 3: add the todo_lists table — per-conversation agent todos
    // (stable `todo_XXXX` IDs, 4 statuses, survive page refreshes).
    this.version(3).stores({
      todo_lists: "&conversation_id, updated_at",
    });

    // Version 4: Projects data layer (PRD §3–§9, §14). Only changed/new
    // stores are listed — Dexie merges these with the previous versions'
    // schemas (unlisted stores keep their existing definition).
    //   - conversations gains a `project_id` index (project membership;
    //     absent/null = general chats).
    //   - projects / project_memories / approval_requests / message_search_index
    //     are NEW tables (row shapes in `src/types/project.ts`).
    this.version(4).stores({
      conversations:
        "&id, user_id, is_archived, is_demo, created_at, updated_at, last_message_at, project_id",
      projects: "&id, user_id, status, pinned, sort_order, updated_at, last_activity_at",
      project_memories: "&id, project_id, category, pinned, updated_at",
      approval_requests: "&id, status, conversation_id, project_id, created_at",
      message_search_index:
        "&message_id, conversation_id, project_id, [conversation_id+created_at], updated_at",
    });

    // Version 5: detached sandbox-agent runs ("close and resume"). One row
    // per headless-agent start; keyed by run id with per-conversation /
    // per-user lookups for the sync-on-return path.
    this.version(5).stores({
      detached_runs: "&id, user_id, conversation_id, status, updated_at",
    });

    // Version 6: Business Mode (REMOVED feature — kept verbatim for the
    // upgrade chain; v8 below drops these tables on every client).
    this.version(6).stores({
      businesses: "&id, owner_id, status, updated_at",
      business_agents: "&id, business_id, status, updated_at",
      business_tasks:
        "&id, business_id, assigned_agent_id, status, correlation_id, updated_at",
      business_chat_messages: "&id, business_id, created_at",
      business_drafts: "&id, business_id, task_id, status, updated_at",
      business_approvals: "&id, business_id, draft_id, created_at",
      business_memory: "&id, business_id, memory_type, updated_at",
      agent_messages: "&id, business_id, task_id, created_at",
      business_events: "&id, business_id, task_id, agent_id, event_type, created_at",
      decision_records: "&id, business_id, task_id, created_at",
    });

    // Version 7: Background Task Execution Framework (Task 3-c) — KEPT
    // VERBATIM for the upgrade chain; the Trigger.dev subsystem was removed
    // (2026-11-15) and v9 below drops the table on every client.
    this.version(7).stores({
      background_tasks: "&id, user_id, status, updated_at",
    });

    // Version 8: Business Mode removal — drop the ten v6 tables. Setting a
    // store to null in a newer version is Dexie's documented table-delete;
    // historical versions above stay untouched so every client upgrades
    // through the same chain.
    this.version(8).stores({
      businesses: null,
      business_agents: null,
      business_tasks: null,
      business_chat_messages: null,
      business_drafts: null,
      business_approvals: null,
      business_memory: null,
      agent_messages: null,
      business_events: null,
      decision_records: null,
    });

    // Version 9: Trigger.dev removal — drop the v7 background_tasks mirror.
    // Same documented table-delete pattern as v8; v7 stays verbatim above so
    // every client upgrades through the same chain.
    this.version(9).stores({
      background_tasks: null,
    });

    // Version 10 (Task 41 — unified execution + scheduled engine): client
    // mirrors. The authoritative records live INSIDE the sandbox (per-exec
    // dirs + the scheduler registry); these tables are the UI's instant
    // local copy + the reattach/rebuild handles.
    this.version(10).stores({
      executions: "&id, user_id, conversation_id, state, updated_at",
      scheduled_tasks: "&id, user_id, conversation_id, enabled, updated_at",
    });
    // INTERRUPTED-TURN HANDOFF (background-execution PRD §5): one pending
    // foreground turn per (user, conversation) — the reattach effect's
    // sandbox handoff consumes it exactly once.
    this.version(11).stores({
      interrupted_turns: "&id, user_id, conversation_id, status, updated_at",
    });

    // Version 12 — MESSAGE SIMPLIFICATION (the response-versioning removal
    // PRD): the chat-branch architecture is RETIRED. Previously regenerate
    // and edit-and-resend forked SIBLING rows (parent_id links + a
    // per-conversation active_leaf_id pointer), and hydration resolved the
    // active branch from the leaf — the root cause of the "old response
    // reappears after refresh" bug: any stale leaf, racing write or
    // hydration fallback could paint the RETIRED sibling above the fresh
    // one. The new model is one flat created_at-ordered list per
    // conversation — the DB IS the active conversation, there is no second
    // row to resurrect, and regenerate/edit/delete operate destructively
    // in place.
    //
    // This upgrade runs the branch resolution ONE FINAL TIME per
    // conversation (the old algorithm, inlined — lib/chat/branches.ts is
    // deleted) so legacy data lands on exactly what the user last saw:
    //   · every NON-ACTIVE sibling row (retired replies, old edit forks)
    //     is deleted together with its tool_calls / message_ratings /
    //     chart_specs / search-index rows;
    //   · parent_id is cleared on survivors and active_leaf_id on the
    //     conversation (dead fields — nothing reads them anymore).
    // Conversations that never branched (no parent links, no leaf pointer)
    // pass through untouched.
    this.version(12).upgrade(async (rawTx) => {
      // The upgrade transaction's tables are untyped on Dexie's base
      // Transaction — narrow them to the concrete row types this cleanup
      // walks. Everything is best-effort per conversation: one bad row set
      // must never abort the upgrade (or the DB open) for everyone.
      const tx = rawTx as unknown as {
        conversations: Table<ConversationRow, string>;
        messages: Table<MessageRow, string>;
        tool_calls: Table<ToolCallRow, string>;
        message_ratings: Table<{ message_id: string }, string>;
        chart_specs: Table<{ message_id: string }, string>;
        message_search_index: Table<{ message_id: string }, string>;
      };
      type Branchy = { id: string; parent_id?: string | null };
      const conversations = await tx.conversations.toArray();
      for (const conv of conversations) {
        try {
          const rows: Array<MessageRow & Branchy> = await tx.messages
            .where("conversation_id")
            .equals(conv.id)
            .sortBy("created_at");
          if (rows.length === 0) continue;
          const hasParents = rows.some((r) => r.parent_id != null);
          const leafId = (conv as { active_leaf_id?: string | null }).active_leaf_id;
          if (!hasParents && !leafId) continue; // already flat — nothing to prune

          const byId = new Map(rows.map((r) => [r.id, r]));
          let leaf = leafId ? byId.get(leafId) : undefined;
          if (!leaf && hasParents) {
            // No (valid) stored leaf but the tree exists → the newest
            // branch (what the user last saw) — the old fallback rule.
            leaf = rows[rows.length - 1]!;
          }
          if (!leaf) {
            // A leaf pointer with nothing to resolve — just clear it.
            await tx.conversations.update(conv.id, { active_leaf_id: null });
            continue;
          }

          // The parent-chain walk + legacy prefix (resolveActiveBranch).
          const chain: Array<MessageRow & Branchy> = [];
          const seen = new Set<string>();
          let cur: (MessageRow & Branchy) | undefined = leaf;
          let oldest: MessageRow & Branchy = leaf;
          while (cur && !seen.has(cur.id)) {
            seen.add(cur.id);
            chain.push(cur);
            oldest = cur;
            cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
          }
          const oldestIdx = rows.indexOf(oldest);
          const active = new Set(
            [
              ...(oldestIdx > 0 ? rows.slice(0, oldestIdx) : []),
              ...chain,
            ].map((r) => r.id),
          );

          const doomed = rows.filter((r) => !active.has(r.id)).map((r) => r.id);
          if (doomed.length > 0) {
            await tx.tool_calls.where("message_id").anyOf(doomed).delete();
            await tx.message_ratings.where("message_id").anyOf(doomed).delete();
            await tx.chart_specs.where("message_id").anyOf(doomed).delete();
            try {
              await tx.message_search_index.where("message_id").anyOf(doomed).delete();
            } catch {
              // index shape drift must never fail the upgrade
            }
            await tx.messages.bulkDelete(doomed);
          }

          // Strip the dead fork links from survivors.
          for (const r of rows) {
            if (active.has(r.id) && r.parent_id != null) {
              await tx.messages.update(r.id, { parent_id: null });
            }
          }
          await tx.conversations.update(conv.id, { active_leaf_id: null });
        } catch {
          // One conversation's cleanup must never abort the whole upgrade.
        }
      }
    });

    // Version 13 — LARGE-CONVERSATION WINDOWED HYDRATION: a compound
    // [conversation_id+created_at] index on `messages` so the newest-N
    // tail of a conversation can be fetched with .reverse().limit(N)
    // WITHOUT the full-table where(conversation_id).sortBy(created_at)
    // materialization. The old load path fetched and hydrated EVERY row of
    // a conversation on every open — a 5,000-message chat paid a full sort,
    // 3 × N-id joins, N conversions and a full store paint just to show the
    // screen, while the runtime itself only ever consumes the last ~80
    // messages of history. Consumers: services.getMessagesTail /
    // getMessagesBefore / getOldestMessageCreatedAt.
    this.version(13).stores({
      messages: "&id, conversation_id, created_at, [conversation_id+created_at]",
    });

    // Version 14: unified skill registry — the REA_Skill manifest rows
    // (user_id "global"). Written by the seed materializer and refreshed
    // by the synchronizer; user enable/disable state stays in localStorage
    // so syncs can never clobber local preferences.
    this.version(14).stores({
      skill_registry: "&id, user_id, category, updated_at",
    });

    // Version 15: Workspace Time Machine — persistent, verifiable snapshots
    // of the E2B workspace (PRD §5). Blobs in OPFS, manifest + integrity
    // in Dexie.
    this.version(15).stores({
      workspace_snapshots: "&id, user_id, conversation_id, kind, created_at",    });
  }
}

// ---------------------------------------------------------------------------
// Singleton + lazy accessor.
//
// `db` is created lazily on first access so SSR (where `indexedDB` is missing)
// doesn't blow up at import time. Components/Hooks should use `getDB()` so the
// creation error is thrown at call-time inside the browser, not at module-eval
// time during a server render.
// ---------------------------------------------------------------------------

let _db: AppDatabase | null = null;
let _dbError: Error | null = null;

/**
 * Lazily construct the Dexie database. Throws if IndexedDB is unavailable
 * (server-side render, private mode, etc.). Callers should catch and surface
 * a friendly "storage unavailable" message.
 */
export function getDB(): AppDatabase {
  if (_db) return _db;
  if (_dbError) throw _dbError;
  try {
    if (typeof indexedDB === "undefined") {
      throw new Error("IndexedDB is unavailable in this environment");
    }
    _db = new AppDatabase();
    return _db;
  } catch (err) {
    _dbError = err instanceof Error ? err : new Error(String(err));
    throw _dbError;
  }
}

/**
 * Convenience singleton. Returns the same instance every call after first
 * construction. Use `getDB()` if you need explicit error handling.
 */
export const db: AppDatabase = new Proxy({} as AppDatabase, {
  get(_target, prop) {
    const instance = getDB();
    // @ts-expect-error — pass through any property access on the Dexie instance
    const value = instance[prop];
    return typeof value === "function" ? value.bind(instance) : value;
  },
});

/**
 * Wipe every table. Used by the auth "logout everywhere" / factory-reset flow.
 */
export async function wipeAllData(): Promise<void> {
  const d = getDB();
  await Promise.all([
    d.users.clear(),
    d.conversations.clear(),
    d.messages.clear(),
    d.tool_calls.clear(),
    d.chat_files.clear(),
    d.message_ratings.clear(),
    d.conversation_shares.clear(),
    d.user_slash_commands.clear(),
    d.ai_providers.clear(),
    d.user_settings.clear(),
    d.mcp_servers.clear(),
    d.custom_tools.clear(),
    d.skills.clear(),
    d.chart_specs.clear(),
    d.todo_lists.clear(),
    d.projects.clear(),
    d.project_memories.clear(),
    d.approval_requests.clear(),
    d.message_search_index.clear(),
    // (2026-12-21 hacker-audit) The v13 tables were missing from the
    // factory reset — stale sandbox-run metadata, scheduled tasks and
    // interrupted-turn bookkeeping SURVIVED a "reset" and could be
    // re-adopted on the next login.
    d.detached_runs.clear(),
    d.executions.clear(),
    d.scheduled_tasks.clear(),
    d.interrupted_turns.clear(),
  ]);
}

/**
 * Wipe a single user's data — used on account deletion. Cascades through every
 * table that carries a `user_id` foreign-key-equivalent.
 */
export async function wipeUserData(userId: string): Promise<void> {
  const d = getDB();
  // Conversation IDs first (messages/tool_calls/files reference them).
  const conversationIds = (await d.conversations
    .where("user_id")
    .equals(userId)
    .primaryKeys()) as string[];
  if (conversationIds.length > 0) {
    // (2026-12-21 hacker-audit) Collect message ids BEFORE deleting the
    // messages — the old order deleted first and the primaryKeys() query
    // then always returned [], so tool_calls, message_ratings and
    // chart_specs (fetched page contents, terminal output, ratings — real
    // user data) survived an account deletion forever.
    const messageIds = (await d.messages
      .where("conversation_id")
      .anyOf(conversationIds)
      .primaryKeys()) as string[];
    await d.messages.where("conversation_id").anyOf(conversationIds).delete();
    if (messageIds.length > 0) {
      await d.tool_calls.where("message_id").anyOf(messageIds).delete();
      await d.message_ratings.where("message_id").anyOf(messageIds).delete();
      await d.chart_specs.where("message_id").anyOf(messageIds).delete();
    }
    await d.conversation_shares.where("conversation_id").anyOf(conversationIds).delete();
    // Agent todo lists are keyed by CONVERSATION (no user_id index) — they
    // ride the conversation cascade (pre-launch audit 12.3).
    await d.todo_lists.where("conversation_id").anyOf(conversationIds).delete();
    // Projects data layer (v4): search-index rows and approval requests
    // that belong to this user's conversations (covers general-chat
    // approvals whose project_id is null, and indexed messages of both
    // general and project conversations).
    await d.message_search_index.where("conversation_id").anyOf(conversationIds).delete();
    await d.approval_requests.where("conversation_id").anyOf(conversationIds).delete();
  }
  // Projects cascade: the user's projects + their memories, approvals and
  // search-index rows (keyed by project_id, not conversation_id).
  const projectIds = (await d.projects.where("user_id").equals(userId).primaryKeys()) as string[];
  if (projectIds.length > 0) {
    await d.project_memories.where("project_id").anyOf(projectIds).delete();
    await d.approval_requests.where("project_id").anyOf(projectIds).delete();
    await d.message_search_index.where("project_id").anyOf(projectIds).delete();
    await d.projects.where("user_id").equals(userId).delete();
  }
  await d.chat_files.where("user_id").equals(userId).delete();
  await d.user_slash_commands.where("user_id").equals(userId).delete();
  await d.ai_providers.where("user_id").equals(userId).delete();
  await d.user_settings.where("user_id").equals(userId).delete();
  await d.mcp_servers.where("user_id").equals(userId).delete();
  await d.custom_tools.where("user_id").equals(userId).delete();
  await d.skills.where("user_id").equals(userId).delete();
  // COMPLETE WIPE (pre-launch audit 12.3): every remaining table that
  // carries this user's data — background-run rows, scheduled tasks and
  // interrupted-turn bookkeeping. Defensive optional access: a table added
  // by a newer schema version (or absent in an old one) must never abort
  // the wipe.
  await Promise.all(
    [
      d.detached_runs.where("user_id").equals(userId).delete(),
      (d as unknown as { scheduled_tasks?: { where: (k: string) => { equals: (v: string) => { delete: () => Promise<void> } } } })
        .scheduled_tasks?.where("user_id")
        .equals(userId)
        ?.delete(),
      (d as unknown as { interrupted_turns?: { where: (k: string) => { equals: (v: string) => { delete: () => Promise<void> } } } })
        .interrupted_turns?.where("user_id")
        .equals(userId)
        ?.delete(),
    ].map((p) => p?.catch(() => undefined)),
  );
  await d.conversations.where("user_id").equals(userId).delete();
  await d.users.delete(userId);
}
