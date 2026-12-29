"use client";

/**
 * Service layer — thin async wrappers over Dexie tables + crypto vault.
 *
 * Each service mirrors the original backend's `app/services/*.py` shape so the
 * cloned app's hooks (`use-conversations`, `use-auth`, `use-slash-commands`,
 * `use-data`, …) keep working once their `apiClient.get/post/...` calls are
 * repointed at these local services.
 *
 * Constraints:
 *   - All methods are async (even when the underlying op is sync) so the
 *     caller can swap in a server backend later without touching call sites.
 *   - Encrypted columns (api_key, e2b_key, env-var secrets) are decrypted
 *     lazily by the caller via `vaultDecrypt` — services never expose
 *     plaintext in returned rows.
 *   - IDs are generated with `nanoid` (already in the cloned app's deps).
 */

import { nanoid } from "nanoid";
import Dexie from "dexie";
import { logError, logInfo } from "@/lib/client-logger";
// The PURE leaf of the shared AI client layer — no cycle: provider-url has
// zero imports (provider-resolution, which depends on this module, re-exports
// it for the agent layer).
import { chatCompletionsUrl } from "@/lib/agent/provider-url";
import { db, getDB, wipeUserData, type AIProviderRow, type ConversationRow, type MessageRow, type ToolCallRow, type UserSettingsRow } from "@/lib/db";
import {
  createVault,
  unlockVault,
  setVault,
  isVaultUnlocked,
  vaultEncrypt,
  vaultDecrypt,
  requireVault,
} from "@/lib/crypto/vault";
import type { CloudflareDeploymentRecord } from "@/lib/cloudflare/deployment-record";
import { ONYXBASE_LEGACY_BASE_URLS, ONYXBASE_WORKSPACE_ID } from "@/lib/onyxbase/kv-client";
// SEARCH INDEX (Task 2-b) — every message/conversation persistence site in
// this service schedules the debounced, fire-and-forget search indexer so
// ALL writers (foreground, background, subagents) keep the index fresh.
import {
  removeConversationFromIndex,
  removeMessageFromIndex,
  scheduleMessageIndexing,
  scheduleSearchIndexing,
  updateConversationTitleCache,
} from "@/lib/search/indexer";
// PAYLOAD HYGIENE (P0 2026-12-12): clamp persisted payload strings at the
// write boundary so a heavy tool result can never blow up the row the
// 300-row windowed hydration later materializes. See payload-clamp.ts.
import {
  clampParts,
  clampString,
  clampValue,
} from "@/lib/services/payload-clamp";
// Lazy-load the E2B sandbox client . The class lives at
// `@/lib/e2b/client` for back-compat with the existing import paths; it
// now talks to E2B's REST API instead of the old proxy.
let _evictAllE2BClients: (() => void) | null = null;
async function evictAllE2BClients() {
  if (!_evictAllE2BClients) {
    try {
      const mod = await import("@/lib/e2b/client");
      _evictAllE2BClients = mod.evictAllE2BClients;
    } catch {
      // Sandbox client not available — no-op.
      return;
    }
  }
  _evictAllE2BClients();
}
import type {
  User,
  Conversation,
  ConversationMessage,
  ConversationShare,
  MessageRating,
} from "@/types";
import { RatingValue } from "@/types";
import type { UserSlashCommandRecord } from "@/lib/slash-commands-api";
import type { PollinationsConnectionMeta } from "@/lib/pollinations/types";

// ---------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------

function nowISO(): string {
  return new Date().toISOString();
}

/**
 * MONOTONIC nowISO (2026-12-21 hacker-audit — the regenerate/refresh
 * stacking root cause): `created_at` (ms-resolution ISO) is the ONLY
 * ordering/cursor key for messages, but two rows written back-to-back (the
 * user bubble + the assistant placeholder of a turn, or a regenerated
 * answer replacing an old one) can land in the SAME millisecond — and
 * IndexedDB breaks index ties by the random primary key, not insertion
 * order. The intermittently "answer renders above the prompt after
 * refresh" bug and the windowed-backfill boundary skip both stem from
 * this. Guarantees strictly increasing timestamps within this process:
 * if the clock returns the same ms as the previous call, nudge by +1ms
 * (sub-ms ordering precision is not worth a schema migration; a tie can
 * now only happen across separate processes, where insertion order is
 * moot anyway).
 */
let lastIssuedTs = 0;
function monotonicNowISO(): string {
  let now = Date.now();
  if (now <= lastIssuedTs) now = lastIssuedTs + 1;
  lastIssuedTs = now;
  return new Date(now).toISOString();
}

/**
 * Sidebar-preview text for a message: strips the internal upload tags
 * (`<user_uploaded_file …/>` + the legacy `<@… is uploaded …>` form) so the
 * conversation list shows the user's actual words, never protocol markup.
 */
function previewTextOf(content: string | null | undefined): string | null {
  if (!content) return null;
  const stripped = content
    .replace(/<user_uploaded_file\s+[^>]*\/>/g, "")
    .replace(/<@([^>]+? is uploaded[^>]*)>/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const collapsed = stripped.length > 0 ? collapsedPreview(stripped) : collapsedPreview(content);
  return collapsed;
}

function collapsedPreview(text: string): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > 200 ? `${t.slice(0, 200)}…` : t;
}

async function bumpConversationTimestamp(conversationId: string): Promise<void> {
  const ts = nowISO();
  await db.conversations.update(conversationId, { updated_at: ts });
}

/**
 * REFERENTIAL INTEGRITY GUARD (Global Chat State Isolation PRD §8): every
 * message write must reference an EXISTING conversation row. A write with a
 * nonexistent id (stale closure, ghost temp id, just-deleted conversation)
 * used to silently produce an ORPHAN message — the exact way "the message
 * appears under the WRONG chat after refresh" corruption reported. Throwing
 * is the correct failure surface: the throw rejects the write BEFORE anything
 * is half-persisted, the caller surfaces the honest error in the turn's UI.
 * One cheap get-by-key per write — negligible against the checkpoint cadence.
 */
async function assertConversationExists(conversationId: string): Promise<void> {
  const conv = await db.conversations.get(conversationId);
  if (!conv) {
    throw new Error(
      `Refusing to persist a message under conversation "${conversationId}" — that conversation does not exist (chat integrity guard).`,
    );
  }
}

// ---------------------------------------------------------------------------
// authService — register / login / logout / profile.
// ---------------------------------------------------------------------------

export const authService = {
  async register(
    email: string,
    fullName: string | undefined,
    passphrase: string,
  ): Promise<{ user: User; requiresUnlock: false }> {
    const d = getDB();
    email = email.trim().toLowerCase();
    if (!email) throw new Error("Email is required");
    if (!passphrase || passphrase.length < 6) {
      throw new Error("Passphrase must be at least 6 characters");
    }
    const existing = await d.users.where("email").equals(email).first();
    if (existing) {
      throw new Error("An account with this email already exists");
    }
    // First-user auto-promotion to admin (mirrors the original backend).
    const userCount = await d.users.count();
    const isFirst = userCount === 0;
    const { salt, check, key } = await createVault(passphrase);
    const id = nanoid();
    const ts = nowISO();
    const row = {
      id,
      email,
      full_name: fullName ?? null,
      is_active: true,
      role: isFirst ? "ADMIN" : "USER",
      is_app_admin: isFirst,
      created_at: ts,
      updated_at: ts,
      avatar_url: null,
      onboarding_completed_at: null,
      vault_salt: salt,
      vault_check: check,
    };
    await d.users.add(row);
    setVault(key);
    const { vault_salt: _vs, vault_check: _vc, is_app_admin: _aa, updated_at: _ua, ...user } = row;
    return { user: user as User, requiresUnlock: false };
  },

  async login(
    email: string,
    passphrase: string,
  ): Promise<User> {
    const d = getDB();
    email = email.trim().toLowerCase();
    const row = await d.users.where("email").equals(email).first();
    if (!row) throw new Error("Invalid email or passphrase");
    // unlockVault caches the derived key internally; the return value isn't
    // needed here.
    await unlockVault(passphrase, row.vault_salt, row.vault_check);
    const { vault_salt: _vs, vault_check: _vc, is_app_admin: _aa, updated_at: _ua, ...user } = row;
    return user as User;
  },

  async logout(): Promise<void> {
    setVault(null);
    void evictAllE2BClients();
  },

  async getCurrentUser(userId: string): Promise<User | null> {
    const row = await db.users.get(userId);
    if (!row) return null;
    const { vault_salt: _vs, vault_check: _vc, is_app_admin: _aa, updated_at: _ua, ...user } = row;
    return user as User;
  },

  async completeOnboarding(userId: string): Promise<User> {
    const ts = nowISO();
    await db.users.update(userId, {
      onboarding_completed_at: ts,
      updated_at: ts,
    });
    const updated = await db.users.get(userId);
    if (!updated) throw new Error("User not found");
    const { vault_salt: _vs, vault_check: _vc, is_app_admin: _aa, updated_at: _ua, ...user } = updated;
    return user as User;
  },

  async updateProfile(
    userId: string,
    patch: { full_name?: string | null; avatar_url?: string | null; email?: string | null },
  ): Promise<User> {
    const ts = nowISO();
    const update: Record<string, unknown> = { updated_at: ts };
    if (patch.full_name !== undefined) update.full_name = patch.full_name;
    if (patch.avatar_url !== undefined) update.avatar_url = patch.avatar_url;
    if (patch.email !== undefined && patch.email !== null) {
      // Normalize + dedupe to keep the column unique-by-convention.
      update.email = patch.email.trim().toLowerCase();
    }
    await db.users.update(userId, update);
    const updated = await db.users.get(userId);
    if (!updated) throw new Error("User not found");
    const { vault_salt: _vs, vault_check: _vc, is_app_admin: _aa, updated_at: _ua, ...user } = updated;
    return user as User;
  },

  async deleteAccount(userId: string): Promise<void> {
    await wipeUserData(userId);
    setVault(null);
    void evictAllE2BClients();
    // COMPLETE WIPE (pre-launch audit 12.3): account deletion must also
    // clear everything OUTSIDE Dexie — the browser's private filesystem
    // (OPFS workspaces/uploads) and every auth/session artifact in web
    // storage. Best-effort per surface; a failure in one never aborts the
    // rest of the wipe.
    try {
      if (typeof navigator !== "undefined" && navigator.storage?.getDirectory) {
        const root = await navigator.storage.getDirectory();
        // @ts-expect-error — `keys()` is part of the OPFS spec but missing from some TS lib defs.
        for await (const name of root.keys()) {
          await root.removeEntry(name, { recursive: true }).catch(() => undefined);
        }
      }
    } catch {
      // OPFS unavailable — nothing to wipe.
    }
    try {
      if (typeof window !== "undefined") {
        window.localStorage.clear();
        window.sessionStorage.clear();
      }
    } catch {
      // storage blocked — nothing to wipe.
    }
  },

  isVaultUnlocked,
  requireVault,
};

// ---------------------------------------------------------------------------
// conversationService — list / get / create / update / archive / delete +
//   message + tool-call persistence.
// ---------------------------------------------------------------------------

export interface AddMessageInput {
  role: "user" | "assistant" | "system";
  content: string;
  thinking?: string;
  reasoning?: string;
  /** Ordered timeline parts (assistant turns). Persisted as JSON in `parts`. */
  parts?: import("@/types/chat").MessagePart[];
  /** Generation summary ("Worked {time}" panel) — persisted on the message
   *  row so a reload restores the same collapse-panel timing. */
  generation?: import("@/types/chat").ChatMessage["generation"];
  /** Background-execution summary (See Raw / task preview). */
  exec_summary?: import("@/types/chat").ExecSummary | null;
  toolCalls?: Array<{
    id: string;
    name: string;
    args: Record<string, unknown>;
    result?: unknown;
    /** Full execution-state union (PRD Part E §9) — matches
     *  ToolCall["status"] in @/types/chat, HITL gate included. */
    status?: import("@/types/chat").ToolCall["status"];
  }>;
  fileIds?: string[];
  modelName?: string;
  /** CHAT BRANCHES: fork parent row id (the conversation's active leaf or
   *  an explicit fork point) — consumed by addMessage / saveAgentCheckpoint
   *  to place the row on its branch. */
  parentId?: string | null;
  /** Checkpoint flag — true while the turn is still in flight (see
   *  saveAgentCheckpoint). Omitted on the final save. */
  isStreaming?: boolean;
  tokensUsed?: number;
}


export const conversationService = {
  async list(
    userId: string,
    opts: {
      includeArchived?: boolean;
      /** Hidden Chats visibility: false by default so normal sidebars,
       *  recent activity, and suggestions NEVER expose hidden chats. */
      includeHidden?: boolean;
      /** Dedicated Hidden Chats query: returns ONLY hidden non-temporary chats. */
      onlyHidden?: boolean;
      limit?: number;
      skip?: number;
      /** Projects data layer scope: a string = that project's conversations;
       *  null = GENERAL chats only (project_id falsy); undefined = all
       *  (the pre-projects behavior every existing caller relies on). */
      projectId?: string | null;
    } = {},
  ): Promise<Conversation[]> {
    const {
      includeArchived = true,
      includeHidden = false,
      onlyHidden = false,
      limit = 50,
      skip = 0,
      projectId,
    } = opts;
    const collection = db.conversations.where("user_id").equals(userId);
    const all = await collection.toArray();
    // Temporary chats NEVER appear in regular chat history, archived history,
    // Hidden Chats, or project drawers.
    let filtered = all.filter((c) => !c.is_temporary);
    if (onlyHidden) {
      filtered = filtered.filter((c) => Boolean(c.is_hidden));
    } else {
      if (!includeHidden) {
        filtered = filtered.filter((c) => !c.is_hidden);
      }
      if (!includeArchived) {
        filtered = filtered.filter((c) => !c.is_archived);
      }
    }
    if (projectId !== undefined) {
      filtered =
        projectId === null
          ? filtered.filter((c) => !c.project_id)
          : filtered.filter((c) => c.project_id === projectId);
    }
    filtered.sort((a, b) =>
      (b.updated_at ?? "").localeCompare(a.updated_at ?? ""),
    );
    return filtered.slice(skip, skip + limit).map(toConversation);
  },

  /** Dedicated Hidden Chats list: returns all hidden non-temporary conversations
   *  for the user, ordered by most recent activity first. */
  async listHidden(
    userId: string,
    opts: { limit?: number; skip?: number } = {},
  ): Promise<Conversation[]> {
    return this.list(userId, {
      includeArchived: true,
      includeHidden: true,
      onlyHidden: true,
      limit: opts.limit ?? 200,
      skip: opts.skip ?? 0,
    });
  },

  async get(id: string, userId: string): Promise<Conversation | null> {
    const row = await db.conversations.get(id);
    if (!row || row.user_id !== userId) return null;
    return toConversation(row);
  },

  /** User-agnostic existence check. The local-first app can have transient
   *  auth identities (synchronous default user before the persisted user
   *  loads from Dexie, plus legacy default-user rows), so strict user
   *  scoping would wrongly reject valid conversations during hydration. */
  async exists(id: string): Promise<boolean> {
    const row = await db.conversations.get(id);
    return row !== undefined;
  },

  async create(
    userId: string,
    title?: string,
    mode?: "agent" | "code",
    opts: { projectId?: string; isTemporary?: boolean } = {},
  ): Promise<Conversation> {
    const id = nanoid();
    const ts = nowISO();
    const isTemporary = Boolean(opts.isTemporary);
    const row: ConversationRow = {
      id,
      user_id: userId,
      title: title ?? undefined,
      created_at: ts,
      updated_at: ts,
      is_archived: false,
      is_demo: false,
      is_hidden: false,
      hidden_at: null,
      ...(isTemporary ? { is_temporary: true } : {}),
      last_message_preview: null,
      last_message_at: null,
      // OnyxCode Code Mode chats are tagged so the sidebars can filter them.
      ...(mode === "code" ? { mode: "code" as const } : {}),
      // Projects data layer: conversations created inside a project carry
      // its id (null/absent = general chat). Temporary chats never bind to a project.
      ...(!isTemporary && opts.projectId ? { project_id: opts.projectId } : {}),
    };
    await db.conversations.add(row);
    return toConversation(row);
  },

  async update(
    id: string,
    patch: Partial<
      Pick<
        Conversation,
        "title" | "is_archived" | "is_demo" | "mode" | "is_hidden" | "hidden_at"
      >
    >,
  ): Promise<void> {
    const update: Partial<ConversationRow> = { updated_at: nowISO() };
    if (patch.title !== undefined) update.title = patch.title;
    if (patch.is_archived !== undefined) update.is_archived = patch.is_archived;
    if (patch.is_demo !== undefined) update.is_demo = patch.is_demo;
    if (patch.mode !== undefined) update.mode = patch.mode;
    if (patch.is_hidden !== undefined) update.is_hidden = patch.is_hidden;
    if (patch.hidden_at !== undefined) update.hidden_at = patch.hidden_at;
    await db.conversations.update(id, update);
    // Renames must propagate into the search index's cached titles (only for
    // visible non-temporary conversations).
    if (patch.title !== undefined) {
      try {
        const current = await db.conversations.get(id);
        if (current && !current.is_hidden && !current.is_temporary) {
          await updateConversationTitleCache(id, patch.title);
        }
      } catch {
        // Index title refresh is best-effort — never block a rename.
      }
    }
  },

  async archive(id: string, archived: boolean): Promise<void> {
    await this.update(id, { is_archived: archived });
  },

  /**
   * Hide or unhide a conversation while preserving its original ID, messages,
   * attachments, and any active execution. Hiding removes it from the normal
   * global search index; unhiding schedules re-indexing so it returns to
   * normal chat history seamlessly.
   */
  async hide(id: string, hidden: boolean): Promise<void> {
    const existing = await db.conversations.get(id);
    if (!existing || existing.is_temporary) return;
    await db.conversations.update(id, {
      is_hidden: hidden,
      hidden_at: hidden ? nowISO() : null,
    });
    if (hidden) {
      try {
        await removeConversationFromIndex(id);
      } catch {
        // Best-effort — searchChats also filters out hidden conversations.
      }
    } else {
      scheduleSearchIndexing(id);
    }
  },

  /**
   * Move an existing saved (non-temporary) conversation into a project
   * (`projectId`) or back to general chats (`null`), keeping Dexie and the
   * message search index synchronized.
   */
  async moveToProject(
    id: string,
    projectId: string | null,
  ): Promise<{ previousProjectId: string | null; conversation: Conversation } | null> {
    const existing = await db.conversations.get(id);
    if (!existing || existing.is_temporary) return null;
    const previousProjectId = existing.project_id ?? null;
    const nextProjectId = projectId?.trim() || null;
    const ts = nowISO();
    await db.conversations.update(id, {
      project_id: nextProjectId,
      updated_at: ts,
    });
    try {
      await db.message_search_index
        .where("conversation_id")
        .equals(id)
        .modify({ project_id: nextProjectId, updated_at: ts });
    } catch {
      // Index project_id propagation is best-effort.
    }
    return {
      previousProjectId,
      conversation: toConversation({
        ...existing,
        project_id: nextProjectId,
        updated_at: ts,
      }),
    };
  },

  /**
   * Discard a Temporary Chat completely: removes its conversation row,
   * messages, tool calls, ratings, charts, attachment registry rows, shares,
   * and any search index entries so it never lingers or converts to permanent.
   */
  async discardTemporary(id: string): Promise<void> {
    try {
      await db.chat_files.where("conversation_id").equals(id).delete();
    } catch {
      // Best-effort attachment record cleanup.
    }
    await this.delete(id);
  },

  /**
   * SAVE TEMP → ALL CHATS (PRD 2026-12-22): convert a Temporary Chat into a
   * NORMAL saved conversation — in place, preserving the complete
   * conversation exactly as it is (messages, tool calls + results,
   * attachments, metadata, ordering, timestamps — all already persisted in
   * Dexie under the SAME id; only the visibility flag changes, so no
   * duplicate is even possible). Derives a real title from the first user
   * message when the row still carries the generic "Temporary chat" one.
   * Idempotent: a row that is already non-temporary returns as-is.
   * On success the conversation is openable from All Chats and searchable;
   * a failure throws (the caller keeps the temporary state intact).
   */
  async saveTemporaryToAllChats(id: string): Promise<Conversation | null> {
    const row = await db.conversations.get(id);
    if (!row) return null;
    if (!row.is_temporary) {
      // Already a normal chat — nothing to convert (no duplicate row ever).
      return toConversation(row);
    }
    // Title: keep a user-given title; derive one from the first user message
    // when the row still carries the generic default.
    let title = row.title ?? undefined;
    const generic = !title || /^temporary chat$/i.test(title.trim());
    if (generic) {
      try {
        const firstUser = await db.messages
          .where("conversation_id")
          .equals(id)
          .and((m) => m.role === "user")
          .first();
        const text = (firstUser?.content ?? "").toString().replace(/\s+/g, " ").trim();
        if (text) title = text.slice(0, 60) + (text.length > 60 ? "…" : "");
      } catch {
        /* keep the generic title on any message read failure */
      }
    }
    const ts = nowISO();
    await db.conversations.update(id, {
      is_temporary: false,
      updated_at: ts,
      ...(title ? { title } : {}),
    });
    // The conversation becomes searchable (temp chats are never indexed).
    scheduleSearchIndexing(id);
    const saved = await db.conversations.get(id);
    return saved ? toConversation(saved) : null;
  },

  /**
   * Remove orphaned temporary conversations (e.g. after a page reload) whose
   * ids are NOT currently running in the ExecutionHub / detached runner.
   */
  async cleanupOrphanedTemporary(
    userId: string,
    activeExecutionIds: Set<string> = new Set(),
  ): Promise<number> {
    const rows = await db.conversations.where("user_id").equals(userId).toArray();
    const staleTemp = rows.filter((c) => c.is_temporary && !activeExecutionIds.has(c.id));
    for (const c of staleTemp) {
      await this.discardTemporary(c.id).catch(() => {});
    }
    return staleTemp.length;
  },

  /**
   * DELETE FROM HERE (message-simplification PRD §6): remove a message and
   * EVERYTHING after it — the destructive tail of the flat single-active
   * message model. Regenerate ("replace, don't fork"), edit-and-resend and
   * the user-facing Delete action all funnel through here so the deletion
   * is atomic and can never half-happen:
   *   · the message rows themselves (created_at order, `fromMessageId`
   *     inclusive by default; `{ inclusive: false }` keeps the anchor row
   *     — the edit-and-resend path deletes only the stale continuation);
   *   · their tool_calls, message_ratings, chart_specs and search-index
   *     rows (artifacts exclusively owned by the deleted chain).
   * Returns the DELETED message ids so the live store can drop the same
   * rows without a refetch. Deletion persists immediately — a refresh
   * rehydrates exactly the remaining rows.
   */
  async deleteMessagesFrom(
    conversationId: string,
    fromMessageId: string,
    opts?: { inclusive?: boolean },
  ): Promise<string[]> {
    const inclusive = opts?.inclusive !== false;
    const rows = await db.messages
      .where("conversation_id")
      .equals(conversationId)
      .sortBy("created_at");
    const at = rows.findIndex((r) => r.id === fromMessageId);
    if (at < 0) return [];
    const doomed = rows.slice(inclusive ? at : at + 1);
    const ids = doomed.map((r) => r.id);
    if (ids.length === 0) return [];
    await db
      .transaction("rw", [db.messages, db.tool_calls, db.message_ratings, db.chart_specs], async () => {
        await db.tool_calls.where("message_id").anyOf(ids).delete();
        await db.message_ratings.where("message_id").anyOf(ids).delete();
        await db.chart_specs.where("message_id").anyOf(ids).delete();
        await db.messages.bulkDelete(ids);
      });
    for (const id of ids) {
      try {
        await removeMessageFromIndex(id);
      } catch {
        // best-effort — the searcher lazily purges orphans
      }
    }
    await bumpConversationTimestamp(conversationId);
    return ids;
  },

  async delete(id: string): Promise<void> {
    // Search index first — orphan rows must never outlive the conversation.
    try {
      await removeConversationFromIndex(id);
    } catch {
      // Best-effort: the searcher lazily purges orphans as a safety net.
    }
    const messageIds = (await db.messages.where("conversation_id").equals(id).primaryKeys()) as string[];
    if (messageIds.length > 0) {
      await db.tool_calls.where("message_id").anyOf(messageIds).delete();
      await db.message_ratings.where("message_id").anyOf(messageIds).delete();
      await db.chart_specs.where("message_id").anyOf(messageIds).delete();
    }
    // Unlinked chart rows (message_id "") never matched the sweep above —
    // they'd otherwise accumulate forever in IndexedDB (2026-12-21 bug-hunt).
    await db.chart_specs
      .where("conversation_id")
      .equals(id)
      .filter((row) => !row.message_id)
      .delete();
    await db.messages.where("conversation_id").equals(id).delete();
    await db.conversation_shares.where("conversation_id").equals(id).delete();
    // (2026-12-21 hacker-audit) The delete dialog promises "messages and
    // attachments will be permanently removed" — but attachment registry
    // rows and agent todo lists were never touched: they survived the
    // delete and kept consuming OPFS quota / reappeared via the todos tool.
    try {
      await db.chat_files.where("conversation_id").equals(id).delete();
    } catch {
      // Best-effort attachment record cleanup (same as discardTemporary).
    }
    try {
      await db.todo_lists.where("conversation_id").equals(id).delete();
    } catch {
      // Best-effort: orphan todo lists are inert.
    }
    // (2026-12-21 bug-hunt) SCHEDULED TASKS: deleting a task's chat left the
    // Dexie mirror + the sandbox registry entry alive — the daemon kept
    // firing occurrences forever (burning the captured provider snapshot),
    // syncTaskChat then threw on the missing conversation and the per-
    // occurrence catch swallowed it, with NO UI left to stop it (the panel
    // lived inside the deleted chat). Route every orphaned task through
    // the full deleteTask (mirror + sandbox registry).
    try {
      const rows = (await db.scheduled_tasks.where("conversation_id").equals(id).toArray()) as Array<{
        id: string;
        user_id?: string;
      }>;
      if (rows.length > 0) {
        const { scheduleService } = await import("@/lib/scheduler/schedule-service");
        for (const row of rows) {
          await scheduleService.deleteTask(row.user_id ?? "", row.id).catch(() => false);
        }
      }
    } catch {
      // Best-effort: a dead sandbox registry entry is inert on its own.
    }
    await db.conversations.delete(id);
  },

  /** Fetch ONE message row by id (no joins) — used by the detached
   *  checkpointer's never-clobber guard: a checkpoint may only write while
   *  the row still says it is streaming; the landing owns the row after. */
  async getMessageById(messageId: string): Promise<ConversationMessage | null> {
    try {
      const row = (await db.messages.get(messageId)) as ConversationMessage | undefined;
      return row ?? null;
    } catch {
      return null;
    }
  },

  /** STRANDED-BUBBLE SWEEP (regenerate+refresh fix family, 2026-12-20):
   *  delete SETTLED assistant rows that carry NOTHING — no content, no
   *  parts, no tool calls. These are placeholders whose turn died before
   *  dispatch (a page refresh mid-regenerate / mid-send): the row was
   *  created, the run never wrote into it, and the reload's settle pass
   *  froze it as an empty "response". They serve nobody and stack up as
   *  ghost replies. LIVE (is_streaming) rows are never touched — a live
   *  placeholder legitimately starts empty. Returns the deleted ids. */
  async deleteEmptyAssistantRows(conversationId: string): Promise<string[]> {
    try {
      // BOUNDED TAIL WINDOW (2026-12-21 bug-hunt): this sweep ran on every
      // conversation open and materialized EVERY row (5,000-message chat =
      // 5,000 fat `parts` strings on the main thread — the exact jank the
      // windowed-hydration PRD eliminated). Stranded empty bubbles can only
      // be among the NEWEST rows; the newest 40 is far more than any single
      // failed turn ever leaves behind.
      const rows = (await db.messages
        .where("[conversation_id+created_at]")
        .between([conversationId, Dexie.minKey], [conversationId, Dexie.maxKey])
        .reverse()
        .limit(40)
        .toArray()) as Array<{
        id: string;
        role: string;
        content?: string | null;
        parts?: unknown[] | null;
        is_streaming?: boolean;
      }>;
      const candidates = rows.filter(
        (r) =>
          r.role === "assistant" &&
          r.is_streaming !== true &&
          !(r.content ?? "").trim() &&
          (!Array.isArray(r.parts) || r.parts.length === 0),
      );
      if (candidates.length === 0) return [];
      // An "empty" row that owns tool calls still carries work (a
      // tool-only turn with no final text) — keep those, delete the rest.
      const ids = candidates.map((r) => r.id);
      const toolOwners = new Set(
        (
          await db.tool_calls
            .where("message_id")
            .anyOf(ids)
            .toArray()
            .catch(() => [])
        ).map((tc) => (tc as { message_id: string }).message_id),
      );
      const doomed = ids.filter((id) => !toolOwners.has(id));
      if (doomed.length === 0) return [];
      await db.messages.bulkDelete(doomed);
      return doomed;
    } catch {
      return [];
    }
  },

  /** Shared row→ConversationMessage hydration: joins tool calls, ratings and
   *  file rows for the GIVEN rows only. Both the full fetch and the windowed
   *  tail fetch (getMessagesTail) come through here — one hydration code
   *  path, two fetch shapes. */
  async hydrateMessageRows(rows: MessageRow[], userId?: string): Promise<ConversationMessage[]> {
    // Load tool calls AND ratings for all these messages in one query each.
    // Rating hydration: `user_rating` (the caller's own 👍/👎, so the selected
    // thumb is restored on reload) + `rating_count` (likes/dislikes).
    const messageIds = rows.map((r) => r.id);
    const toolRows = messageIds.length > 0
      ? await db.tool_calls.where("message_id").anyOf(messageIds).toArray()
      : [];
    const toolsByMessage = new Map<string, typeof toolRows>();
    for (const tr of toolRows) {
      const arr = toolsByMessage.get(tr.message_id) ?? [];
      arr.push(tr);
      toolsByMessage.set(tr.message_id, arr);
    }
    const ratingRows = messageIds.length > 0
      ? await db.message_ratings.where("message_id").anyOf(messageIds).toArray()
      : [];
    const ratingsByMessage = new Map<string, typeof ratingRows>();
    for (const rr of ratingRows) {
      const arr = ratingsByMessage.get(rr.message_id) ?? [];
      arr.push(rr);
      ratingsByMessage.set(rr.message_id, arr);
    }
    // FILE HYDRATION (File Persistence PRD §9): the chat_files registry is
    // the canonical attachment record — message rows persist `files: []` and
    // only the fileIds→message_id link. Re-join the registry here so user
    // messages reconstruct their FileCard attachments after a refresh (the
    // message's hidden <user_uploaded_file/> tag remains the fallback path).
    const fileRows = messageIds.length > 0
      ? await db.chat_files.where("message_id").anyOf(messageIds).toArray()
      : [];
    const filesByMessage = new Map<string, typeof fileRows>();
    for (const fr of fileRows) {
      if (!fr.message_id) continue;
      const arr = filesByMessage.get(fr.message_id) ?? [];
      arr.push(fr);
      filesByMessage.set(fr.message_id, arr);
    }
    return rows.map((m) => {
      const myTools = toolsByMessage.get(m.id) ?? [];
      const myRatings = ratingsByMessage.get(m.id) ?? [];
      const myFiles = filesByMessage.get(m.id) ?? [];
      // Single-user local app: prefer the caller's row, fall back to the
      // first row. The fallback matters because the caller's id can be the
      // transient pre-auth "local-user" while the row was written with the
      // post-init id (page reloads hydrate conversations before auth init
      // resolves) — without it the selected 👍/👍 never restored on reload.
      const ownRow = myRatings.find((r) => r.user_id === userId) ?? myRatings[0];
      return {
        ...m,
        // PAYLOAD HYGIENE (hydration side): legacy fat rows written before
        // the persist-time clamp still sit in users' DBs — clamp them at
        // read time so one bad row can never freeze the hydration paint.
        content: clampString(m.content),
        thinking: clampString(m.thinking) ?? null,
        reasoning: clampString(m.reasoning) ?? null,
        parts: Array.isArray(m.parts) ? clampParts(m.parts) : m.parts, // keep persisted parts (JSON array)
        user_rating: ownRow ? ownRow.rating : null,
        rating_count: {
          likes: myRatings.filter((r) => r.rating === RatingValue.LIKE).length,
          dislikes: myRatings.filter((r) => r.rating === RatingValue.DISLIKE).length,
        },
        // Reconstructed attachments (registry join) — same shape the live
        // optimistic message carries, so fresh and restored attachments use
        // the SAME renderer.
        files: myFiles.map((f) => ({
          id: f.id,
          filename: f.filename,
          mime_type: f.mime_type,
          file_type: f.file_type,
          size: f.size,
        })),
        file_ids: myFiles.map((f) => f.id),
        tool_calls: myTools.map((t) => ({
          id: t.id,
          message_id: t.message_id,
          tool_call_id: t.tool_call_id,
          tool_name: t.tool_name,
          // PAYLOAD HYGIENE (hydration side): same 32KB clamp on the
          // legacy-row join results as the persist side.
          args: clampValue(t.args),
          result: clampString(t.result as string | null),
          status: t.status as ConversationToolCallStatus,
          started_at: t.started_at,
          completed_at: t.completed_at,
          duration_ms: t.duration_ms,
        })),
      } as ConversationMessage;
    });
  },

  async getMessages(conversationId: string, userId?: string): Promise<ConversationMessage[]> {
    const rows = await db.messages
      .where("conversation_id")
      .equals(conversationId)
      .sortBy("created_at");
    return this.hydrateMessageRows(rows, userId);
  },

  /** WINDOWED HYDRATION (large-conversation perf): fetch ONLY the newest
   *  `limit` messages of a conversation via the [conversation_id+created_at]
   *  compound index (Dexie v13), newest-first, then hydrate just those rows
   *  and return them OLDEST-first (the paint order). The full-array
   *  `getMessages` materialization was the load-path root cause of the
   *  "large chats are janky" reports: a 5,000-message conversation paid a
   *  full-table sort + N-id joins + N conversions + a full store paint on
   *  EVERY open, while the runtime itself only ever consumes the last ~80
   *  messages of history. Callers that genuinely need every row (export,
   *  search indexing, full-DB wipes) keep using getMessages. */
  async getMessagesTail(
    conversationId: string,
    limit: number,
    userId?: string,
  ): Promise<ConversationMessage[]> {
    if (limit <= 0) return [];
    const newestFirst = await db.messages
      .where("[conversation_id+created_at]")
      .between([conversationId, Dexie.minKey], [conversationId, Dexie.maxKey])
      .reverse()
      .limit(limit)
      .toArray();
    const rows = newestFirst.slice().reverse(); // oldest-first paint order
    return this.hydrateMessageRows(rows, userId);
  },

  /** Oldest message row of a conversation (null when empty) — used by the
   *  "load earlier messages" backfill UI to detect whether older history
   *  exists beyond the hydrated window, WITHOUT fetching any of it. */
  async getOldestMessageCreatedAt(conversationId: string): Promise<string | null> {
    const first = await db.messages
      .where("[conversation_id+created_at]")
      .between([conversationId, Dexie.minKey], [conversationId, Dexie.maxKey])
      .first();
    return (first as { created_at?: string } | undefined)?.created_at ?? null;
  },

  /** WINDOWED BACKFILL: the `limit` rows STRICTLY OLDER than `beforeCreatedAt`
   *  (the current window's oldest boundary), oldest-first paint order. Used
   *  by the "Load earlier messages" button to extend the hydrated window
   *  upward. The returned rows are the NEWEST slice of the older range (the
   *  rows immediately below the boundary), so consecutive backfills walk
   *  downward through history contiguously. */
  async getMessagesBefore(
    conversationId: string,
    beforeCreatedAt: string,
    limit: number,
    userId?: string,
  ): Promise<ConversationMessage[]> {
    if (limit <= 0) return [];
    // Reverse range scan (newest-first) bounded by the boundary…
    const newestFirst = await db.messages
      .where("[conversation_id+created_at]")
      .between([conversationId, Dexie.minKey], [conversationId, beforeCreatedAt], true, false)
      .reverse()
      .limit(limit)
      .toArray();
    // …then restore oldest-first paint order.
    const rows = newestFirst.slice().reverse();
    return this.hydrateMessageRows(rows, userId);
  },

  async addMessage(
    conversationId: string,
    userId: string,
    input: AddMessageInput,
  ): Promise<ConversationMessage> {
    // Integrity guard FIRST — nothing is half-persisted when the target
    // conversation does not exist (see assertConversationExists).
    await assertConversationExists(conversationId);
    const id = nanoid();
    // MONOTONIC (see monotonicNowISO): consecutive addMessage calls (user
    // bubble + assistant placeholder) must never share a millisecond.
    const ts = monotonicNowISO();
    // Persist message row. (Clamped fields are cast to the row's declared
    // types — the clamp returns the same shape for in-bound values.)
    const messageRow = {
      id,
      conversation_id: conversationId,
      role: input.role,
      // PAYLOAD HYGIENE: clamp the fat fields at the write boundary.
      content: clampString(input.content),
      created_at: ts,
      model_name: input.modelName,
      tokens_used: input.tokensUsed,
      tool_calls: [],
      files: [],
      thinking: clampString(input.thinking) ?? null,
      reasoning: clampString(input.reasoning) ?? null,
      parts: input.parts ? clampParts(input.parts) : null,
      generation: input.generation ?? null,
      // CHAT BRANCHES fork linkage (absent on legacy rows).

    } as unknown as MessageRow;
    await db.messages.add(messageRow);
    await bumpConversationTimestamp(conversationId);
    // Update last-message preview on the conversation. Upload tags are
    // internal — the sidebar preview must show the user's actual text.
    await db.conversations.update(conversationId, {
      last_message_preview: previewTextOf(input.content),
      last_message_at: ts,
    });
    // Persist tool calls if any.
    if (input.toolCalls && input.toolCalls.length > 0) {
      const toolRows: ToolCallRow[] = input.toolCalls.map((tc): ToolCallRow => ({
        id: nanoid(),
        message_id: id,
        tool_call_id: tc.id,
        tool_name: tc.name,
        // PAYLOAD HYGIENE: args + result clamped at 32KB each.
        args: clampValue(tc.args) as Record<string, unknown>,
        result: clampString(
          typeof tc.result === "string" ? tc.result : JSON.stringify(tc.result ?? null),
        ) as string,
        status: (tc.status ?? "completed") === "error" ? "failed" : "completed",
        started_at: ts,
        completed_at: ts,
        duration_ms: 0,
      }));
      await db.tool_calls.bulkAdd(toolRows);
      // Attach to the returned message shape.
      (messageRow as ConversationMessage).tool_calls = toolRows.map((t) => ({
        id: t.id,
        message_id: t.message_id,
        tool_call_id: t.tool_call_id,
        tool_name: t.tool_name,
        args: t.args,
        result: t.result,
        status: t.status as ConversationToolCallStatus,
        started_at: t.started_at,
        completed_at: t.completed_at,
        duration_ms: t.duration_ms,
      }));
    }
    // Link attached file IDs.
    if (input.fileIds && input.fileIds.length > 0) {
      await db.chat_files
        .where("id")
        .anyOf(input.fileIds)
        .modify({ message_id: id, conversation_id: conversationId });
    }
    // Search index: debounced fire-and-forget re-index of this conversation
    // (hidden and temporary conversations are excluded from regular search).
    const parentConv = await db.conversations.get(conversationId).catch(() => undefined);
    if (parentConv && !parentConv.is_hidden && !parentConv.is_temporary) {
      scheduleSearchIndexing(conversationId);
    }
    // Return message — keep thinking/reasoning/parts now that
    // ConversationMessage exposes them.
    return messageRow as unknown as ConversationMessage;
  },

  /** Patch ONE message row in place (content / parts / is_streaming …) —
   *  the in-bubble background-run landing path (use-chat) rewrites the
   *  interrupted assistant row into a live status bubble and finally the
   *  finished answer. Extra columns (is_streaming) ride the row like
   *  settleInterruptedMessages does. */
  async updateMessage(
    messageId: string,
    patch: Record<string, unknown>,
  ): Promise<void> {
    try {
      const existing = await db.messages.get(messageId);
      if (!existing) return;
      // PAYLOAD HYGIENE: clamp any fat fields riding a raw patch (the
      // streaming landing path patches content/parts wholesale).
      const safePatch: Record<string, unknown> = { ...patch };
      if (typeof safePatch.content === "string") {
        safePatch.content = clampString(safePatch.content as string);
      }
      if (typeof safePatch.thinking === "string") {
        safePatch.thinking = clampString(safePatch.thinking as string);
      }
      if (typeof safePatch.reasoning === "string") {
        safePatch.reasoning = clampString(safePatch.reasoning as string);
      }
      if (Array.isArray(safePatch.parts)) {
        safePatch.parts = clampParts(safePatch.parts as unknown[]);
      }
      const row = { ...existing, ...safePatch } as typeof existing;
      await db.messages.put(row);
      const conversationId = (existing as { conversation_id?: string }).conversation_id;
      if (conversationId) {
        await db.conversations.update(conversationId, {
          last_message_preview: previewTextOf(
            typeof patch.content === "string" ? patch.content : (existing as { content?: string }).content ?? "",
          ),
          last_message_at: nowISO(),
        });
      }
    } catch {
      // best-effort — the caller polls and rewrites on the next pass
    }
  },

  /**
   * AGENT CHECKPOINT (PRD §6/§32 — background execution resilience):
   * upsert an IN-PROGRESS assistant message with a STABLE id so a page
   * refresh / tab close mid-turn preserves everything accumulated so far
   * (rounds, reasoning, tool calls + results). The final end-of-turn save
   * writes the SAME id, so one turn can never produce duplicate assistant
   * rows. Tool-call rows for the message are replaced wholesale each save.
   */
  async saveAgentCheckpoint(
    conversationId: string,
    userId: string,
    messageId: string,
    input: Omit<AddMessageInput, "role"> & { role?: "assistant" },
  ): Promise<ConversationMessage> {
    // Integrity guard FIRST — a checkpoint for a nonexistent conversation is
    // an orphan write (see assertConversationExists).
    await assertConversationExists(conversationId);
    const existing = await db.messages.get(messageId);
    // NO-DOWNGRADE GUARD (the late-checkpoint race): a throttled streaming
    // checkpoint that was still queued when the run LANDED must never
    // resurrect the settled row (is_streaming flipped back to true and the
    // landed final content/tool rows replaced by the partial state). Once a
    // row is settled (is_streaming === false), streaming checkpoints are
    // no-ops — only the landing / final save owns the terminal write.
    if (
      existing &&
      (existing as { is_streaming?: boolean }).is_streaming === false &&
      input.isStreaming === true
    ) {
      return existing as unknown as ConversationMessage;
    }
    const ts = monotonicNowISO();
    const row = {
      id: messageId,
      conversation_id: conversationId,
      role: "assistant" as const,
      // PAYLOAD HYGIENE: clamp fat fields — checkpoints run every 2.5s, so
      // an unclamped 256KB tool result inside parts would rewrite a giant
      // row (plus its tool_calls) over and over during a single stream.
      content: clampString(input.content),
      created_at: existing?.created_at ?? ts,
      model_name: input.modelName,
      tokens_used: input.tokensUsed,
      tool_calls: [],
      files: [],
      thinking: clampString(input.thinking) ?? null,
      reasoning: clampString(input.reasoning) ?? null,
      parts: input.parts ? clampParts(input.parts) : null,
      /** "Worked {time}" panel summary — persists with the settled row. */
      generation: input.generation ?? null,
      /** Extra (non-indexed) property — marks an interrupted turn after a
       *  refresh. The final save omits it. */
      is_streaming: input.isStreaming ?? true,
    } as unknown as MessageRow;
    await db.messages.put(row);
    await bumpConversationTimestamp(conversationId);
    // Search index: O(1) SINGLE-MESSAGE upsert for the checkpointed row.
    // (Root cause #2 of the long-conversation lag, 2026-12-09: this used
    // to fire the FULL-CONVERSATION re-index on every 2.5s streaming
    // checkpoint — at 5,000 messages that materialized ~300 MB of rows +
    // stripMarkdown × 5000 on the main thread, every 2.5s, permanently
    // saturating it while a turn streamed. The turn-end hook still runs
    // the full re-index, so deletions/edits/title changes stay covered.)
    scheduleMessageIndexing(messageId);
    // Replace tool-call rows wholesale (checkpoints rewrite the full set).
    await db.tool_calls.where("message_id").equals(messageId).delete();
    if (input.toolCalls && input.toolCalls.length > 0) {
      const toolRows: ToolCallRow[] = input.toolCalls.map((tc): ToolCallRow => ({
        id: `${messageId}:${tc.id}`,
        message_id: messageId,
        tool_call_id: tc.id,
        tool_name: tc.name,
        // PAYLOAD HYGIENE: clamped at the write boundary (see addMessage).
        args: clampValue(tc.args) as Record<string, unknown>,
        result: clampString(
          typeof tc.result === "string" ? tc.result : JSON.stringify(tc.result ?? null),
        ) as string,
        // (2026-12-21 hacker-audit) Checkpoints used to coerce EVERY live
        // status to completed/failed — a refresh mid-run showed still-
        // running tools as completed with 0ms duration, contradicting the
        // live parts timeline. Pass live statuses through; only default
        // MISSING statuses to completed.
        status: (tc.status ?? "completed") as ConversationToolCallStatus,
        started_at: ts,
        completed_at: tc.status === "running" || tc.status === "pending" ? undefined : ts,
        duration_ms: 0,
      }));
      await db.tool_calls.bulkAdd(toolRows);
      (row as unknown as ConversationMessage).tool_calls = toolRows.map((t) => ({
        id: t.id,
        message_id: t.message_id,
        tool_call_id: t.tool_call_id,
        tool_name: t.tool_name,
        args: t.args,
        result: t.result,
        status: t.status as ConversationToolCallStatus,
        started_at: t.started_at,
        completed_at: t.completed_at,
        duration_ms: t.duration_ms,
      }));
    }
    if (!existing) {
      // First checkpoint ≈ message creation — link attached files like
      // addMessage does.
      if (input.fileIds && input.fileIds.length > 0) {
        await db.chat_files
          .where("id")
          .anyOf(input.fileIds)
          .modify({ message_id: messageId, conversation_id: conversationId });
      }
      void userId; // reserved for future scoping
    }
    await db.conversations.update(conversationId, {
      last_message_preview: previewTextOf(input.content),
      last_message_at: ts,
    });
    return row as unknown as ConversationMessage;
  },

  /** SETTLE ORPHANED STREAMING MESSAGES: a browser refresh kills an
   *  in-flight turn mid-stream — its Dexie row keeps is_streaming=true and
   *  the conversation would render that frozen partial state FOREVER.
   *  This pass finds every still-streaming assistant row in a conversation
   *  and marks it settled (is_streaming=false) SILENTLY — the completed
   *  partial work stays visible and the user can simply continue with a
   *  new message. (User directive 2026-11-14: the old appended note
   *  "This task was interrupted…" was removed from the product — a UI cut
   *  no longer produces commentary in the chat.) Idempotent — settled
   *  rows are skipped. Returns the ids that were settled. */
  async settleInterruptedMessages(conversationId: string): Promise<string[]> {
    try {
      // BOUNDED TAIL WINDOW (see deleteEmptyAssistantRows) — a refresh-killed
      // stream can only be the NEWEST assistant row(s); the newest 40 is
      // far more than any single interrupted turn ever leaves behind, and
      // the sweep no longer materializes the whole conversation.
      const rows = (await db.messages
        .where("[conversation_id+created_at]")
        .between([conversationId, Dexie.minKey], [conversationId, Dexie.maxKey])
        .reverse()
        .limit(40)
        .toArray()) as Array<{
        id: string;
        role: string;
        is_streaming?: boolean;
      }>;
      const settled: string[] = [];
      const isLiveToolStatus = (s: string | undefined) =>
        s === "pending" || s === "running" || s === "awaiting_approval";
      for (const row of rows) {
        if (row.role !== "assistant" || row.is_streaming !== true) continue;
        const existing = await db.messages.get(row.id);
        if (!existing) continue;
        const createdMs = Date.parse(existing.created_at);
        const rawParts = (existing as { parts?: unknown[] | null }).parts;
        let maxPartTs = Number.isFinite(createdMs) && createdMs > 0 ? createdMs : Date.now();
        if (Array.isArray(rawParts)) {
          for (const p of rawParts) {
            const pr = p as {
              roundStartedAt?: number;
              reasoningEndedAt?: number;
              toolCall?: { startedAt?: number; endedAt?: number };
            } | null;
            if (!pr) continue;
            for (const cand of [pr.roundStartedAt, pr.reasoningEndedAt, pr.toolCall?.startedAt, pr.toolCall?.endedAt]) {
              if (typeof cand === "number" && Number.isFinite(cand) && cand > maxPartTs) {
                maxPartTs = cand;
              }
            }
          }
        }
        const settledParts = Array.isArray(rawParts)
          ? rawParts.map((p) => {
              if (!p || typeof p !== "object") return p;
              const part = p as {
                type?: string;
                roundStartedAt?: number;
                reasoningEndedAt?: number;
                toolCall?: {
                  status?: string;
                  result?: unknown;
                  startedAt?: number;
                  endedAt?: number;
                };
              };
              if (
                (part.type === "thinking" || part.type === "reasoning") &&
                part.reasoningEndedAt === undefined
              ) {
                const start = part.roundStartedAt ?? maxPartTs;
                return { ...part, reasoningEndedAt: Math.max(start, maxPartTs) };
              }
              if (part.type === "tool" && part.toolCall && isLiveToolStatus(part.toolCall.status)) {
                return {
                  ...part,
                  toolCall: {
                    ...part.toolCall,
                    status: part.toolCall.result !== undefined ? "completed" : "error",
                    result:
                      part.toolCall.result !== undefined
                        ? part.toolCall.result
                        : "Interrupted before result",
                    endedAt: part.toolCall.endedAt ?? part.toolCall.startedAt ?? maxPartTs,
                  },
                };
              }
              return p;
            })
          : rawParts;
        // MessageRow doesn't DECLARE the non-indexed is_streaming column
        // (it rides the row like saveAgentCheckpoint's put) — the full-row
        // put through a variable skips the excess-property check.
        const flagOnly = {
          ...existing,
          is_streaming: false,
          ...(Array.isArray(settledParts) ? { parts: settledParts } : {}),
        };
        await db.messages.put(flagOnly);
        // Settle any orphaned pending/running tool_calls rows for this message
        const toolRows = await db.tool_calls.where("message_id").equals(row.id).toArray();
        for (const tr of toolRows) {
          if (isLiveToolStatus(tr.status)) {
            await db.tool_calls.update(tr.id, {
              status: tr.result ? "completed" : "failed",
              completed_at: new Date(maxPartTs).toISOString(),
            });
          }
        }
        settled.push(row.id);
      }
      return settled;
    } catch {
      return [];
    }
  },

  async deleteMessage(conversationId: string, messageId: string): Promise<void> {
    try {
      await removeMessageFromIndex(messageId);
    } catch {
      // Best-effort — lazy orphan purge covers rare failures.
    }
    await db.tool_calls.where("message_id").equals(messageId).delete();
    await db.message_ratings.where("message_id").equals(messageId).delete();
    await db.messages.delete(messageId);
    await bumpConversationTimestamp(conversationId);
  },

  /**
   * Delete ALL messages (and their tool calls + ratings) for a conversation.
   * Used by the `/clear` slash command to wipe the chat history from Dexie
   * so messages don't reappear after navigation/refresh (PRD §29, §31).
   */
  async deleteMessagesByConversation(conversationId: string): Promise<void> {
    // Collect all message IDs for this conversation
    const messages = await db.messages
      .where("conversation_id")
      .equals(conversationId)
      .toArray();
    const messageIds = messages.map((m) => m.id);

    if (messageIds.length === 0) return;

    // Delete tool_calls for all messages
    await db.tool_calls
      .where("message_id")
      .anyOf(messageIds)
      .delete();

    // Delete message_ratings for all messages
    await db.message_ratings
      .where("message_id")
      .anyOf(messageIds)
      .delete();

    // (2026-12-21 hacker-audit) /clear was leaving chart_specs rows
    // behind (deleteMessagesFrom deletes them — this sibling didn't).
    // Orphaned charts accumulated after every /clear.
    // (2026-12-21 bug-hunt) The chart tool also writes rows with
    // message_id "" (a re-hydration link the runtime never fills in) —
    // a message_id sweep alone never matches those, so ALSO sweep by
    // conversation_id: chart rows carry it and no reader exists.
    await db.chart_specs
      .where("message_id")
      .anyOf(messageIds)
      .delete();
    await db.chart_specs
      .where("conversation_id")
      .equals(conversationId)
      .filter((row) => !row.message_id)
      .delete();

    // Delete the messages themselves
    await db.messages
      .where("conversation_id")
      .equals(conversationId)
      .delete();

    // Search index: the cleared messages' index rows must go too.
    try {
      await removeConversationFromIndex(conversationId);
    } catch {
      // Best-effort — lazy orphan purge covers rare failures.
    }

    await bumpConversationTimestamp(conversationId);
  },
};

type ConversationToolCallStatus = "pending" | "running" | "completed" | "failed";

function toConversation(row: {
  id: string;
  user_id?: string;
  title?: string | null;
  created_at: string;
  updated_at: string;
  is_archived: boolean;
  is_demo: boolean;
  last_message_preview?: string | null;
  last_message_at?: string | null;
  mode?: "agent" | "code";
  project_id?: string | null;
  is_hidden?: boolean;
  hidden_at?: string | null;
  is_temporary?: boolean;
}): Conversation {
  const {
    id,
    user_id,
    title,
    created_at,
    updated_at,
    is_archived,
    is_demo,
    mode,
    project_id,
    is_hidden,
    hidden_at,
    is_temporary,
  } = row;
  return {
    id,
    user_id,
    title: title ?? undefined,
    created_at,
    updated_at,
    is_archived,
    is_demo,
    ...(mode ? { mode } : {}),
    ...(project_id !== undefined && project_id !== null ? { project_id } : {}),
    ...(is_hidden ? { is_hidden: true } : {}),
    ...(hidden_at ? { hidden_at } : {}),
    ...(is_temporary ? { is_temporary: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// ratingService — message likes/dislikes.
// ---------------------------------------------------------------------------

export const ratingService = {
  async rate(
    messageId: string,
    userId: string,
    rating: RatingValue,
    comment?: string,
  ): Promise<MessageRating> {
    const existing = await db.message_ratings
      .where("[message_id+user_id]")
      .equals([messageId, userId])
      .first();
    const ts = nowISO();
    if (existing) {
      await db.message_ratings.update(existing.id, {
        rating,
        comment: comment ?? null,
        updated_at: ts,
      });
      const updated = await db.message_ratings.get(existing.id);
      return updated as MessageRating;
    }
    const id = nanoid();
    const row: MessageRating = {
      id,
      message_id: messageId,
      user_id: userId,
      rating,
      comment: comment ?? null,
      created_at: ts,
      updated_at: ts,
    };
    await db.message_ratings.add({ ...row, updated_at: ts });
    return row;
  },

  async remove(messageId: string, userId: string): Promise<void> {
    const existing = await db.message_ratings
      .where("[message_id+user_id]")
      .equals([messageId, userId])
      .first();
    if (existing) await db.message_ratings.delete(existing.id);
  },

  async getMessageRatings(
    messageId: string,
    userId?: string,
  ): Promise<{
    likes: number;
    dislikes: number;
    user_rating: RatingValue | null;
  }> {
    const rows = await db.message_ratings.where("message_id").equals(messageId).toArray();
    // Same single-user semantics as getMessages: prefer the caller's row,
    // otherwise the first row (the caller's id may be the transient
    // pre-auth "local-user" while rows carry the post-init id).
    const ownRow = rows.find((r) => r.user_id === userId) ?? rows[0];
    return {
      likes: rows.filter((r) => r.rating === RatingValue.LIKE).length,
      dislikes: rows.filter((r) => r.rating === RatingValue.DISLIKE).length,
      user_rating: ownRow ? ownRow.rating : null,
    };
  },
};

// ---------------------------------------------------------------------------
// shareService — conversation sharing (local + lz-string URL hash).
// ---------------------------------------------------------------------------

export const shareService = {
  async share(
    conversationId: string,
    sharedBy: string,
    opts: { sharedWith?: string; permission?: "view" | "edit" } = {},
  ): Promise<ConversationShare> {
    const id = nanoid();
    const ts = nowISO();
    const row: ConversationShare = {
      id,
      conversation_id: conversationId,
      shared_by: sharedBy,
      shared_with: opts.sharedWith,
      share_token: opts.sharedWith ? undefined : nanoid(32),
      permission: opts.permission ?? "view",
      created_at: ts,
    };
    await db.conversation_shares.add(row);
    return row;
  },

  async listForConversation(conversationId: string, ownerId: string): Promise<ConversationShare[]> {
    const conv = await db.conversations.get(conversationId);
    if (!conv || conv.user_id !== ownerId) return [];
    return db.conversation_shares.where("conversation_id").equals(conversationId).toArray();
  },

  async revoke(shareId: string, ownerId: string): Promise<void> {
    const share = await db.conversation_shares.get(shareId);
    if (!share) return;
    const conv = await db.conversations.get(share.conversation_id);
    if (!conv || conv.user_id !== ownerId) return;
    await db.conversation_shares.delete(shareId);
  },

  async listSharedWithMe(userId: string): Promise<ConversationShare[]> {
    return db.conversation_shares.where("shared_with").equals(userId).toArray();
  },

  async getByToken(token: string): Promise<ConversationShare | null> {
    const share = await db.conversation_shares.where("share_token").equals(token).first();
    return share ?? null;
  },
};

// ---------------------------------------------------------------------------
// slashCommandService — list / createCustom / update / toggleBuiltin / delete
//   + seedBuiltinSlashCommands (summarize, translate, explain, improve, debug).
// ---------------------------------------------------------------------------

const BUILTIN_SLASH_COMMANDS = [
  { name: "summarize", prompt: "Please give me a concise summary of our conversation so far — key topics, decisions, and any open questions." },
  { name: "translate", prompt: "Translate the following text into the language I specify. If I don't specify a language, ask me which one I want." },
  { name: "explain", prompt: "Explain your last response again, in simpler terms — assume I don't have technical background." },
  { name: "improve", prompt: "Improve the writing of the following text — fix grammar, tighten prose, and keep the original meaning." },
  { name: "debug", prompt: "Help me debug the following code or error. Walk through what's likely wrong and propose a fix." },
];

export const slashCommandService = {
  async list(userId: string): Promise<UserSlashCommandRecord[]> {
    const rows = await db.user_slash_commands.where("user_id").equals(userId).toArray();
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      prompt: r.prompt,
      is_enabled: r.is_enabled,
      created_at: r.created_at,
      updated_at: r.updated_at,
    }));
  },

  async createCustom(
    userId: string,
    input: { name: string; prompt: string; is_enabled?: boolean },
  ): Promise<UserSlashCommandRecord> {
    const name = input.name.trim().replace(/^\/+/, "");
    if (!name) throw new Error("Command name is required");
    const existing = await db.user_slash_commands
      .where("[user_id+name]")
      .equals([userId, name])
      .first();
    if (existing) throw new Error(`Command /${name} already exists`);
    const id = nanoid();
    const ts = nowISO();
    const row = {
      id,
      user_id: userId,
      name,
      prompt: input.prompt,
      is_enabled: input.is_enabled ?? true,
      created_at: ts,
      updated_at: ts,
    };
    await db.user_slash_commands.add(row);
    return row;
  },

  async update(
    id: string,
    patch: { name?: string; prompt?: string; is_enabled?: boolean },
  ): Promise<UserSlashCommandRecord> {
    const existing = await db.user_slash_commands.get(id);
    if (!existing) throw new Error("Slash command not found");
    const update: Record<string, unknown> = { updated_at: nowISO() };
    if (patch.name !== undefined) update.name = patch.name.trim().replace(/^\/+/, "");
    if (patch.is_enabled !== undefined) update.is_enabled = patch.is_enabled;
    // Built-in overrides can't have their prompt updated.
    if (patch.prompt !== undefined && existing.prompt !== null) {
      update.prompt = patch.prompt;
    }
    await db.user_slash_commands.update(id, update);
    const updated = await db.user_slash_commands.get(id);
    return updated as UserSlashCommandRecord;
  },

  async toggleBuiltin(
    userId: string,
    name: string,
    isEnabled: boolean,
  ): Promise<UserSlashCommandRecord> {
    const existing = await db.user_slash_commands
      .where("[user_id+name]")
      .equals([userId, name])
      .first();
    if (existing) {
      await db.user_slash_commands.update(existing.id, {
        is_enabled: isEnabled,
        updated_at: nowISO(),
      });
      return (await db.user_slash_commands.get(existing.id)) as UserSlashCommandRecord;
    }
    const id = nanoid();
    const ts = nowISO();
    const row = {
      id,
      user_id: userId,
      name,
      prompt: null,
      is_enabled: isEnabled,
      created_at: ts,
      updated_at: ts,
    };
    await db.user_slash_commands.add(row);
    return row;
  },

  async delete(id: string): Promise<void> {
    await db.user_slash_commands.delete(id);
  },

  /**
   * Seed the five built-in slash commands as `is_enabled: true` overrides so
   * they show up in `mergeWithUserCommands` even before the user toggles
   * anything. Idempotent — skips rows that already exist for this user.
   */
  async seedBuiltinSlashCommands(userId: string): Promise<void> {
    for (const cmd of BUILTIN_SLASH_COMMANDS) {
      const existing = await db.user_slash_commands
        .where("[user_id+name]")
        .equals([userId, cmd.name])
        .first();
      if (existing) continue;
      const id = nanoid();
      const ts = nowISO();
      await db.user_slash_commands.add({
        id,
        user_id: userId,
        name: cmd.name,
        prompt: cmd.prompt,
        is_enabled: true,
        created_at: ts,
        updated_at: ts,
      });
    }
  },
};

// ---------------------------------------------------------------------------
// aiProviderService — list / create / update / delete / test.
// ---------------------------------------------------------------------------

export interface AIProviderInput {
  name: string;
  base_url: string;
  api_key: string;
  models: string[];
  model_type?: "chat" | "responses";
  tools_enabled?: boolean;
  no_prefix?: boolean;
  thinking_enabled?: boolean;
  disabled_params?: string[];
  is_active?: boolean;
}

export const aiProviderService = {
  async list(userId: string, activeOnly = false): Promise<AIProviderRow[]> {
    const collection = db.ai_providers.where("user_id").equals(userId);
    const rows = await collection.toArray();
    return activeOnly ? rows.filter((r) => r.is_active) : rows;
  },

  async create(userId: string, input: AIProviderInput): Promise<AIProviderRow> {
    const encryptedKey = input.api_key ? await vaultEncrypt(input.api_key) : "";
    const id = nanoid();
    const ts = nowISO();
    const row: AIProviderRow = {
      id,
      user_id: userId,
      name: input.name,
      base_url: input.base_url,
      api_key_encrypted: encryptedKey,
      models: input.models,
      model_type: input.model_type ?? "chat",
      tools_enabled: input.tools_enabled ?? true,
      no_prefix: input.no_prefix ?? false,
      thinking_enabled: input.thinking_enabled ?? false,
      disabled_params: input.disabled_params ?? [],
      is_active: input.is_active ?? true,
      created_at: ts,
      updated_at: ts,
    };
    await db.ai_providers.add(row);
    return row;
  },

  async update(id: string, patch: Partial<AIProviderInput>): Promise<AIProviderRow> {
    const existing = await db.ai_providers.get(id);
    if (!existing) throw new Error("Provider not found");
    const update: Partial<AIProviderRow> = { updated_at: nowISO() };
    if (patch.name !== undefined) update.name = patch.name;
    if (patch.base_url !== undefined) update.base_url = patch.base_url;
    if (patch.models !== undefined) update.models = patch.models;
    if (patch.model_type !== undefined) update.model_type = patch.model_type;
    if (patch.tools_enabled !== undefined) update.tools_enabled = patch.tools_enabled;
    if (patch.no_prefix !== undefined) update.no_prefix = patch.no_prefix;
    if (patch.thinking_enabled !== undefined) update.thinking_enabled = patch.thinking_enabled;
    if (patch.disabled_params !== undefined) update.disabled_params = patch.disabled_params;
    if (patch.is_active !== undefined) update.is_active = patch.is_active;
    // api_key: empty string clears, non-empty rotates.
    if (patch.api_key !== undefined) {
      if (patch.api_key === "") {
        update.api_key_encrypted = "";
      } else {
        update.api_key_encrypted = await vaultEncrypt(patch.api_key);
      }
    }
    await db.ai_providers.update(id, update);
    return (await db.ai_providers.get(id)) as AIProviderRow;
  },

  async delete(id: string): Promise<void> {
    await db.ai_providers.delete(id);
  },

  async getDecryptedApiKey(id: string): Promise<string> {
    const row = await db.ai_providers.get(id);
    if (!row) throw new Error("Provider not found");
    if (!row.api_key_encrypted) return "";
    try {
      return await vaultDecrypt(row.api_key_encrypted);
    } catch (err) {
      // HONEST KEY-DECRYPT FAILURE (the OperationError fix): a raw WebCrypto
      // "OperationError" used to escape here — the caller's turn then died
      // with an unhandled rejection while the UI kept spinning "Thinking"
      // (user report 2026-10-21, OperationError at getDecryptedApiKey in the
      // global error log). The ciphertext is undecryptable when the vault key
      // changed (re-registered account / cleared storage re-keyed the vault)
      // — no amount of retrying helps. Surface an actionable message naming
      // the provider so the user knows exactly what to re-enter, and never
      // let the raw DOMException leak.
      if (err instanceof Error && /vault is locked/i.test(err.message)) {
        throw new Error(
          `The key vault is locked — unlock with your passphrase, then send the message again.`,
        );
      }
      throw new Error(
        `The saved API key for "${row.name}" could not be decrypted (your vault key changed after this key was saved). ` +
          `Re-enter the key for this provider in Settings → AI Providers, then try again.`,
      );
    }
  },

  /**
   * Everything the provider-diagnostics runner (PRD §21) needs to exercise
   * a provider: decrypted key + the request-shaping flags from the row.
   * Read-only — diagnostics never mutates provider state.
   */
  async diagnosticContext(
    id: string,
  ): Promise<{
    name: string;
    baseUrl: string;
    apiKey: string;
    models: string[];
    noPrefix: boolean;
    disabledParams: string[];
    toolsEnabled: boolean;
  }> {
    const row = await db.ai_providers.get(id);
    if (!row) throw new Error("Provider not found");
    return {
      name: row.name,
      baseUrl: row.base_url,
      apiKey: row.api_key_encrypted ? await vaultDecrypt(row.api_key_encrypted) : "",
      models: row.models ?? [],
      noPrefix: !!row.no_prefix,
      disabledParams: row.disabled_params ?? [],
      toolsEnabled: row.tools_enabled !== false,
    };
  },

  /**
   * Probe a provider with a 16-token "Reply pong" Chat Completions request.
   * Routes through `/api/chat-proxy` for CORS. Returns `{ ok, status_code,
   * detail, sample_response }` — same shape as the original backend's
   * `AIProviderTestResult`.
   */
  async test(
    id: string,
    model?: string,
  ): Promise<{
    ok: boolean;
    status_code: number;
    detail: string;
    sample_response: string;
  }> {
    const provider = await db.ai_providers.get(id);
    if (!provider) throw new Error("Provider not found");
    const apiKey = provider.api_key_encrypted
      ? await vaultDecrypt(provider.api_key_encrypted)
      : "";
    // NO hardcoded fallback model (endpoint-migration PRD §4): probing with
    // an unrelated model id would 404 on the provider and lie about its
    // health. A model-less provider is an honest failure.
    const targetModel = model ?? provider.models?.[0];
    if (!targetModel) {
      return {
        ok: false,
        status_code: 0,
        detail: `The provider "${provider.name}" has no models configured — add at least one model in Settings → Config before testing.`,
        sample_response: "",
      };
    }
    const base = provider.base_url.replace(/\/$/, "");
    // The ONE shared URL construction (lib/agent/provider-url — imported via
    // the leaf so the service layer never cycles through the agent layer):
    // identical to what the runtime, subagents and the
    // background lanes call.
    const targetUrl = chatCompletionsUrl(base, provider.no_prefix);
    try {
      const res = await fetch(`/api/chat-proxy?url=${encodeURIComponent(targetUrl)}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-target-url": targetUrl,
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: targetModel,
          messages: [{ role: "user", content: "Reply pong" }],
          max_tokens: 16,
          stream: false,
        }),
        // BOUNDED TEST: a non-streaming probe against a silent-but-connected
        // provider used to spin the Test button forever (no signal anywhere
        // in the chain). 45s covers slow gateways; a dead one fails visibly.
        signal: AbortSignal.timeout(45_000),
      });
      const text = await res.text();
      let sample = "";
      try {
        const obj = JSON.parse(text);
        sample = obj.choices?.[0]?.message?.content ?? text.slice(0, 200);
      } catch {
        sample = text.slice(0, 200);
      }
      // IN-APP ERROR LOG: the Settings "Test" button result lands in the
      // Logs panel with the full provider response body.
      if (res.ok) {
        logInfo("provider-test", `Provider test OK (${provider.name ?? "provider"})`, {
          context: { model: targetModel, status: res.status },
        });
      } else {
        logError("provider-test", `Provider test failed (HTTP ${res.status}): ${provider.name ?? "provider"}`, {
          detail: text,
          context: { model: targetModel, status: res.status, endpoint: targetUrl },
        });
      }
      return {
        ok: res.ok,
        status_code: res.status,
        detail: res.ok ? "OK" : `HTTP ${res.status}`,
        sample_response: sample,
      };
    } catch (err) {
      logError("provider-test", `Provider test crashed: ${err instanceof Error ? err.message : String(err)}`, {
        context: { model: targetModel, endpoint: targetUrl },
      });
      return {
        ok: false,
        status_code: 0,
        detail: err instanceof Error ? err.message : String(err),
        sample_response: "",
      };
    }
  },
};

// ---------------------------------------------------------------------------
// settingsService — system prompt + env vars + E2B sandbox key.
//
// The DB column is still called `e2b_api_key_encrypted` for back-compat
// (renaming it would require a migration). All public methods have both a
// `*`*E2BKey` legacy name AND a `*SandboxKey` alias so call sites can use
// either.
// ---------------------------------------------------------------------------

export interface UserSettings {
  system_prompt: string | null;
  system_prompt_enabled: boolean;
  /** Present-mapped alias for `sandbox_api_key_present`. Both fields are
   *  always equal — kept for back-compat with code that reads the legacy
   *  `e2b_api_key_present` name. */
  e2b_api_key_present: boolean;
  /** Whether an E2B sandbox API key is stored (encrypted). */
  sandbox_api_key_present: boolean;
  tavily_api_key_present: boolean;
  embeddings_api_key_present: boolean;
  /** Whether a SkillsMP marketplace API key is stored (encrypted in
   *  `extra.skillsmp_api_key_encrypted`). Optional — anonymous access works
   *  for basic search (50 req/day), an API key raises the limit to 500/day. */
  skillsmp_api_key_present: boolean;
  /** Whether a LangSearch web-search API key is stored (encrypted in
   *  `extra.langsearch_api_key_encrypted`). When present, the `web_search`
   *  tool routes through LangSearch's hybrid search API
   *  (https://api.langsearch.com/v1/web-search) instead of the default
   *  keyless DuckDuckGo search — yielding richer summaries and better recall.
   *  When absent, the tool uses the keyless DuckDuckGo search instead. */
  langsearch_api_key_present: boolean;
  cloakbrowser_api_key_present: boolean;
  /** BYOK workspace persistence (Settings → API Keys → Hugging Face):
   *  token stored encrypted at extra.hf_backup_token_encrypted; the repo
   *  name is not secret and lives at extra.hf_backup_repo. */
  hf_backup_token_present: boolean;
  hf_backup_repo: string | null;
  /** Env vars — read shape is the metadata array; the update patch accepts
   *  a `Record<string, string>` (the service converts to the DB shape). */
  env_vars:
    | Array<{ name: string; is_secret: boolean; value_present: boolean }>
    | Record<string, string>;
  /** "auto" (default — uses E2B sandbox if key set, else local), "local"
   *  (always local), "hopx" (legacy alias for E2B sandbox — errors if no key).
   *  Stored under `extra.file_system_mode`. */
  file_system_mode?: "auto" | "local" | "hopx";
  /** Sandbox allocation strategy: "shared" (default — one sandbox per
   *  API key, reused across all conversations) or "separate" (one
   *  sandbox per conversation — isolation at the cost of more sandboxes).
   *  Stored under `extra.sandbox_mode`. */
  sandbox_mode?: "shared" | "separate";
  /** Auto workspace persistence (default true): when false, the app
   *  NEVER auto-commits the workspace to the Hugging Face snapshot repo
   *  after a task — only an explicit push_workspace saves. Stored under
   *  `extra.auto_workspace_persist`. */
  auto_workspace_persist?: boolean;
  /** Auto workspace RETRIEVAL on app start (default true, Autonomous Cloud
   *  Agent PRD §8): when enabled, the app restores the latest valid
   *  snapshot into the shared sandbox after boot (only when the sandbox is
   *  empty/default — never overwriting newer local work). Stored under
   *  `extra.auto_workspace_retrieve`. */
  auto_workspace_retrieve?: boolean;
  /** E2B status hints (2026-12-24 follow-up PRD — the API Keys row's
   *  "sandbox availability" + "last successful connection" display).
   *  Written by the E2B row's Test button; cleared when the key is
   *  cleared. Stored under `extra`. */
  e2b_last_ok_at?: string | null;
  e2b_sandbox_count?: number | null;
  /** @deprecated Framework selection was removed — the app ALWAYS uses
   *  Onyx AI (OnyxAgent's native agent framework). Legacy field kept only
   *  so stored values ("onyx_ai", or "pydantic_ai"/"langchain"/… from
   *  older installs) normalize to "onyx_ai" on read.
   *  Stored under `extra.ai_framework`. */
  ai_framework?: string;
  /** Default model name (e.g. "gpt-4o-mini") — stored under `extra`. */
  default_model?: string | null;
  /** Default sampling temperature — stored under `extra`. */
  default_temperature?: number | null;
  /** Whether extended-thinking is enabled by default — stored under `extra`. */
  default_thinking_enabled?: boolean;
  /** Default thinking effort ("low" | "medium" | "high") — stored under `extra`. */
  default_thinking_effort?: "low" | "medium" | "high" | string | null;
  /** Whether an OnyxBase API key is stored (encrypted under
   *  `extra.onyxbase_api_key_encrypted`). Powers the OnyxBase cloud
   *  features: skills cloud backup and durable workspace snapshots. */
  onyxbase_api_key_present?: boolean;
  /** OnyxBase instance base URL (default https://onyxbase-chi.vercel.app),
   *  stored under `extra.onyxbase_base_url`. Values equal to a RETIRED
   *  default (ONYXBASE_LEGACY_BASE_URLS) read back as undefined so the
   *  current default applies transparently. */
  onyxbase_base_url?: string;
  /** Fixed workspace identifier — `workspace_default`. NOT a secret; the
   *  model may know it (PRD §4). */
  onyxbase_workspace_id?: string;
  /** ISO timestamp of the last successful workspace sync — stored under
   *  `extra.onyxbase_last_synced`. Legacy: stamped by the removed
   *  agent-side sync tools; nothing updates this field anymore. */
  onyxbase_last_synced?: string | null;
  /** Whether a Hugging Face token is stored (encrypted under
   *  `extra.hf_token_encrypted`). Powers the durable filesystem snapshots
   *  (Workspace Persistence PRD §5 — HF is the ONLY filesystem backend). */
  hf_token_present?: boolean;
  /** Dataset repo id for workspace snapshots (e.g. "user/onyxagent-workspace"),
   *  stored plain under `extra.hf_repo` (not a secret). Empty = default
   *  `<username>/onyxagent-workspace`, created private on first use. */
  hf_repo?: string;
  /** ISO timestamp of the last successful workspace snapshot push — stored
   *  under `extra.hf_last_pushed` (stamped by the auto-persist lifecycle). */
  hf_last_pushed?: string | null;
  /** Whether a Composio API key is stored (encrypted under
   *  `extra.composio_api_key_encrypted`). Powers the external-app
   *  integrations (platform catalog, OAuth connections, agent tools). */
  composio_api_key_present?: boolean;
  /** Composio tool-router session id (`trs_…`) — stored PLAIN under
   *  `extra.composio_session_id` (not a secret; it authorizes nothing
   *  without the vault-encrypted API key). Reused across prompts so we never
   *  create a session per turn. */
  composio_session_id?: string | null;
  /** Whether a Pollinations BYOP key is stored (vault-encrypted under
   *  `extra.pollinations_api_key_encrypted`; metadata in
   *  `extra.pollinations_meta`). Powers the media_generation tool + the
   *  Settings → Pollinations AI section. */
  pollinations_connected?: boolean;
  /** How the Pollinations key was obtained: "oauth" (official BYOP flow) or
   *  "manual" (user pasted their own key). */
  pollinations_method?: "oauth" | "manual";
  /** ISO expiry of the connected Pollinations key (OAuth keys are time-boxed;
   *  manual keys have no expiry). */
  pollinations_expires_at?: string | null;
  /** Granted scopes of the connected Pollinations key. */
  pollinations_scope?: string | null;
}

/** Normalize a stored/provided OnyxBase base URL for comparison only —
 *  same rules as the KV client's normalizeBaseUrl (scheme added when
 *  missing, trailing slashes stripped), so a stored legacy default is
 *  recognized regardless of how the user's browser saved it. */
function normalizeOnyxBaseUrlForCompare(raw: string): string {
  let url = raw.trim();
  if (!url) return "";
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  return url.replace(/\/+$/, "");
}

export const settingsService = {
  async get(userId: string): Promise<UserSettings> {
    let row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) {
      // Lazy-create the row on first access.
      const id = nanoid();
      const ts = nowISO();
      row = {
        id,
        user_id: userId,
        system_prompt: null,
        system_prompt_enabled: false,
        e2b_api_key_encrypted: null,
        tavily_api_key_encrypted: null,
        embeddings_api_key_encrypted: null,
        env_vars: {},
        extra: {},
        created_at: ts,
        updated_at: ts,
      };
      await db.user_settings.add(row);
    }
    return {
      system_prompt: row.system_prompt,
      system_prompt_enabled: row.system_prompt_enabled,
      e2b_api_key_present: !!row.e2b_api_key_encrypted,
      sandbox_api_key_present: !!row.e2b_api_key_encrypted,
      tavily_api_key_present: !!row.tavily_api_key_encrypted,
      embeddings_api_key_present: !!row.embeddings_api_key_encrypted,
      skillsmp_api_key_present: !!row.extra?.skillsmp_api_key_encrypted,
      cloakbrowser_api_key_present: !!row.extra?.cloakbrowser_api_key_encrypted,
      langsearch_api_key_present: !!row.extra?.langsearch_api_key_encrypted,
      hf_backup_token_present: !!row.extra?.hf_backup_token_encrypted,
      hf_backup_repo: (row.extra?.hf_backup_repo as string | undefined) ?? null,
      env_vars: Object.entries(row.env_vars ?? {}).map(([name, v]) => ({
        name,
        is_secret: v.is_secret,
        value_present: !!v.value,
      })),
      file_system_mode: (row.extra?.file_system_mode as "auto" | "local" | "hopx") ?? "auto",
      sandbox_mode: (row.extra?.sandbox_mode as "shared" | "separate") ?? "shared",
      // Default ON (undefined → true): auto Git commits after each task;
      // the user opted out explicitly when false.
      auto_workspace_persist: row.extra?.auto_workspace_persist !== false,
      e2b_last_ok_at: (row.extra?.e2b_last_ok_at as string | null | undefined) ?? null,
      e2b_sandbox_count: (row.extra?.e2b_sandbox_count as number | null | undefined) ?? null,
      // Default ON (undefined → true): restore the latest snapshot into
      // the shared sandbox on app start (skipped when the sandbox already
      // holds work — never clobbers newer local changes).
      auto_workspace_retrieve: row.extra?.auto_workspace_retrieve !== false,
      // Framework selection removed — the app always uses Onyx AI. Legacy
      // stored values ("pydantic_ai", "langchain", …) normalize to "onyx_ai".
      ai_framework: "onyx_ai",
      onyxbase_api_key_present: !!row.extra?.onyxbase_api_key_encrypted,
      // Migration: a stored base URL that (normalized) equals a RETIRED
      // default was never a real customization — return undefined so the
      // CURRENT default (ONYXBASE_DEFAULT_BASE_URL) applies transparently.
      onyxbase_base_url: (() => {
        const stored = row.extra?.onyxbase_base_url;
        if (typeof stored !== "string" || !stored.trim()) return undefined;
        return ONYXBASE_LEGACY_BASE_URLS.includes(normalizeOnyxBaseUrlForCompare(stored))
          ? undefined
          : stored;
      })(),
      onyxbase_workspace_id: ONYXBASE_WORKSPACE_ID,
      onyxbase_last_synced: (row.extra?.onyxbase_last_synced as string | null | undefined) ?? null,
      // Hugging Face workspace snapshots (BYOK).
      hf_token_present: !!row.extra?.hf_token_encrypted,
      hf_repo: (row.extra?.hf_repo as string | undefined) ?? "",
      hf_last_pushed: (row.extra?.hf_last_pushed as string | null | undefined) ?? null,
      composio_api_key_present: !!row.extra?.composio_api_key_encrypted,
      composio_session_id: (row.extra?.composio_session_id as string | null | undefined) ?? null,
      pollinations_connected: !!row.extra?.pollinations_api_key_encrypted,
      pollinations_method: (row.extra?.pollinations_meta as PollinationsConnectionMeta | undefined)?.method,
      pollinations_expires_at:
        (row.extra?.pollinations_meta as PollinationsConnectionMeta | undefined)?.expiresAt ?? null,
      pollinations_scope:
        (row.extra?.pollinations_meta as PollinationsConnectionMeta | undefined)?.scope ?? null,
    };
  },

  async update(userId: string, patch: Partial<UserSettings>): Promise<UserSettings> {
    let row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) {
      // Create on first update.
      await this.get(userId);
      row = await db.user_settings.where("user_id").equals(userId).first();
      if (!row) throw new Error("Could not initialize user settings");
    }
    const update: Partial<UserSettingsRow> = { updated_at: nowISO() };
    if (patch.system_prompt !== undefined) update.system_prompt = patch.system_prompt;
    if (patch.system_prompt_enabled !== undefined) {
      update.system_prompt_enabled = patch.system_prompt_enabled;
    }
    if (patch.default_model !== undefined) {
      update.extra = { ...(row.extra ?? {}), default_model: patch.default_model };
    }
    if (patch.default_temperature !== undefined) {
      update.extra = { ...(update.extra ?? row.extra ?? {}), default_temperature: patch.default_temperature };
    }
    if (patch.default_thinking_enabled !== undefined) {
      update.extra = { ...(update.extra ?? row.extra ?? {}), default_thinking_enabled: patch.default_thinking_enabled };
    }
    if (patch.default_thinking_effort !== undefined) {
      update.extra = { ...(update.extra ?? row.extra ?? {}), default_thinking_effort: patch.default_thinking_effort };
    }
    // OnyxBase cloud-workspace config (base URL + last-synced stamp; the
    // API key itself goes through setOnyxBaseApiKey for vault encryption).
    if (patch.onyxbase_base_url !== undefined) {
      update.extra = { ...(update.extra ?? row.extra ?? {}), onyxbase_base_url: patch.onyxbase_base_url };
    }
    if (patch.onyxbase_last_synced !== undefined) {
      update.extra = { ...(update.extra ?? row.extra ?? {}), onyxbase_last_synced: patch.onyxbase_last_synced };
    }
    // Hugging Face workspace snapshot config (repo id + last-pushed stamp;
    // the token itself goes through setHfToken for vault encryption).
    if (patch.hf_repo !== undefined) {
      update.extra = { ...(update.extra ?? row.extra ?? {}), hf_repo: patch.hf_repo };
    }
    if (patch.hf_last_pushed !== undefined) {
      update.extra = { ...(update.extra ?? row.extra ?? {}), hf_last_pushed: patch.hf_last_pushed };
    }
    // Auto workspace persistence toggle (user directive 2026-12-20: "add
    // option to turn off auto Git commit") — gates the post-task
    // auto-snapshot push; manual push_workspace is unaffected.
    if (patch.auto_workspace_persist !== undefined) {
      update.extra = { ...(update.extra ?? row.extra ?? {}), auto_workspace_persist: patch.auto_workspace_persist };
    }
    // Auto workspace retrieval on app start (Autonomous Cloud Agent PRD
    // §8) — restores the latest valid snapshot into the shared sandbox at
    // boot when enabled.
    if (patch.auto_workspace_retrieve !== undefined) {
      update.extra = { ...(update.extra ?? row.extra ?? {}), auto_workspace_retrieve: patch.auto_workspace_retrieve };
    }
    // E2B status hints (2026-12-24 follow-up PRD): last successful key
    // validation + running sandbox count — the API Keys E2B row badge.
    if (patch.e2b_last_ok_at !== undefined) {
      update.extra = { ...(update.extra ?? row.extra ?? {}), e2b_last_ok_at: patch.e2b_last_ok_at };
    }
    if (patch.e2b_sandbox_count !== undefined) {
      update.extra = { ...(update.extra ?? row.extra ?? {}), e2b_sandbox_count: patch.e2b_sandbox_count };
    }
    // Composio session id (plain, not a secret — authorizes nothing without
    // the vault-encrypted API key).
    if (patch.composio_session_id !== undefined) {
      update.extra = { ...(update.extra ?? row.extra ?? {}), composio_session_id: patch.composio_session_id };
    }
    // Handle env_vars — the settings page sends Record<string, string>,
    // but the DB stores Record<string, { value, is_secret }> (secrets
    // ENCRYPTED). PRD §14 fix: this path previously hardcoded
    // `is_secret: false` and skipped encryption, silently downgrading
    // encrypted secrets to plaintext whenever the settings page saved.
    // Now: preserve the existing flag (heuristic for new names), and
    // encrypt secret values exactly like `setEnvVars` does.
    if (patch.env_vars !== undefined) {
      const existing = row.env_vars ?? {};
      const envVarsRecord: Record<string, { value: string; is_secret: boolean }> = {};
      for (const [name, value] of Object.entries(patch.env_vars)) {
        const prev = existing[name];
        const isSecret =
          prev?.is_secret ??
          /key|token|secret|password|passphrase|credential|auth/i.test(name);
        const val = String(value);
        if (isSecret && val) {
          envVarsRecord[name] = { value: await vaultEncrypt(val), is_secret: true };
        } else {
          envVarsRecord[name] = { value: val, is_secret: isSecret };
        }
      }
      update.env_vars = envVarsRecord;
    }
    await db.user_settings.update(row.id, update);
    return this.get(userId);
  },

  async setSystemPrompt(userId: string, prompt: string | null, enabled: boolean): Promise<void> {
    let row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) {
      await this.get(userId);
      row = await db.user_settings.where("user_id").equals(userId).first();
    }
    await db.user_settings.update(row!.id, {
      system_prompt: prompt,
      system_prompt_enabled: enabled,
      updated_at: nowISO(),
    });
  },

  async setEnvVars(
    userId: string,
    envVars: Record<string, { value: string; is_secret: boolean }>,
  ): Promise<void> {
    let row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) {
      await this.get(userId);
      row = await db.user_settings.where("user_id").equals(userId).first();
    }
    // Encrypt secret values.
    const encrypted: Record<string, { value: string; is_secret: boolean }> = {};
    for (const [name, v] of Object.entries(envVars)) {
      if (v.is_secret && v.value) {
        encrypted[name] = { value: await vaultEncrypt(v.value), is_secret: true };
      } else {
        encrypted[name] = { value: v.value, is_secret: v.is_secret };
      }
    }
    await db.user_settings.update(row!.id, {
      env_vars: encrypted,
      updated_at: nowISO(),
    });
  },

  /** Returns the decrypted env-var dict (for the agent runtime). */
  async getDecryptedEnvVars(userId: string): Promise<Record<string, string>> {
    const row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) return {};
    const out: Record<string, string> = {};
    for (const [name, v] of Object.entries(row.env_vars ?? {})) {
      if (!v.value) continue;
      if (v.is_secret) {
        try {
          out[name] = await vaultDecrypt(v.value);
        } catch {
          // skip — vault locked or corrupted.
        }
      } else {
        out[name] = v.value;
      }
    }
    return out;
  },

  /** Store (or clear, when key is null) the E2B sandbox API key, encrypted
   *  with the user's vault key. The legacy name `set`*E2BKey` is kept as an
   *  alias — both write the same DB column (`e2b_api_key_encrypted`). */
  async setSandboxKey(userId: string, key: string | null): Promise<void> {
    let row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) {
      await this.get(userId);
      row = await db.user_settings.where("user_id").equals(userId).first();
    }
    const encrypted = key ? await vaultEncrypt(key) : null;
    await db.user_settings.update(row!.id, {
      e2b_api_key_encrypted: encrypted,
      updated_at: nowISO(),
    });
  },

  /** Legacy alias — same as `setSandboxKey`. */
  async setE2BKey(userId: string, key: string | null): Promise<void> {
    return this.setSandboxKey(userId, key);
  },

  /** Decrypt + return the E2B sandbox API key, or null if none is stored.
   *  Tries to restore the vault from session before decrypting. Falls back
   *  to the legacy localStorage copy (kept in sync by the API-keys settings
   *  page) when the vault is unavailable — without this, a locked vault
   *  silently disabled the "Continue in background" feature. */
  async getDecryptedSandboxKey(userId: string): Promise<string | null> {
    const legacyLocal =
      typeof window !== "undefined" ? window.localStorage.getItem("e2b_api_key") : null;
    const row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row || !row.e2b_api_key_encrypted) {
      return legacyLocal ?? null;
    }
    try {
      // Try to restore vault from session if not already unlocked.
      if (!isVaultUnlocked()) {
        const { restoreVaultFromSession } = await import("@/lib/crypto/vault");
        await restoreVaultFromSession();
      }
      return await vaultDecrypt(row.e2b_api_key_encrypted);
    } catch {
      return legacyLocal ?? null;
    }
  },

  /** Legacy alias — same as `getDecryptedSandboxKey`. */
  async getDecryptedE2BKey(userId: string): Promise<string | null> {
    return this.getDecryptedSandboxKey(userId);
  },

  // -------------------------------------------------------------------------
  // Pollinations AI (BYOP — the user's OWN scoped key, vault-encrypted).
  // -------------------------------------------------------------------------

  /** Non-secret connection metadata (method, expiry, scope, profile) kept in
   *  `extra.pollinations_meta` alongside the vault-encrypted key. */
  async getPollinationsConnection(
    userId: string,
  ): Promise<{ token: string | null; meta: PollinationsConnectionMeta | null }> {
    const row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) return { token: null, meta: null };
    const enc = row.extra?.pollinations_api_key_encrypted as string | null | undefined;
    if (!enc) return { token: null, meta: null };
    try {
      if (!isVaultUnlocked()) {
        const { restoreVaultFromSession } = await import("@/lib/crypto/vault");
        await restoreVaultFromSession();
      }
      const token = await vaultDecrypt(enc);
      if (!token) return { token: null, meta: null };
      const meta = (row.extra?.pollinations_meta as PollinationsConnectionMeta | undefined) ?? null;
      return { token, meta };
    } catch {
      return { token: null, meta: null };
    }
  },

  async setPollinationsConnection(
    userId: string,
    token: string,
    meta: PollinationsConnectionMeta,
  ): Promise<void> {
    let row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) {
      await this.get(userId);
      row = await db.user_settings.where("user_id").equals(userId).first();
    }
    const encrypted = await vaultEncrypt(token);
    await db.user_settings.update(row!.id, {
      extra: { ...(row!.extra ?? {}), pollinations_api_key_encrypted: encrypted, pollinations_meta: meta },
      updated_at: nowISO(),
    });
  },

  async clearPollinationsConnection(userId: string): Promise<void> {
    const row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) return;
    const extra = { ...(row.extra ?? {}) };
    delete extra.pollinations_api_key_encrypted;
    delete extra.pollinations_meta;
    await db.user_settings.update(row.id, { extra, updated_at: nowISO() });
  },

  // -------------------------------------------------------------------------
  // Cloudflare Workers & Queues — the deployment record (worker names, URLs,
  // resource ids + signing secrets) lives HERE in the browser vault, exactly
  // like the E2B / HF keys. The app server is STATELESS for Cloudflare: it
  // runs on BYOK deployments without DATABASE_URL, so every /api/cloudflare
  // route receives this record with each request instead of reading a DB.
  // -------------------------------------------------------------------------

  /** The user's Cloudflare deployment record, or null when not provisioned.
   *  Secrets are vault-encrypted at rest and returned decrypted. */
  async getCloudflareDeployment(userId: string): Promise<CloudflareDeploymentRecord | null> {
    const row = await db.user_settings.where("user_id").equals(userId).first();
    const stored = row?.extra?.cloudflare_deployment as
      | {
          accountId: string;
          workerName: string;
          workerUrl: string;
          kvNamespaceId: string;
          queueName: string;
          dlqName: string;
          hfRepo: string;
          deploymentVersion: string;
          buildId: string;
          deploymentStatus: string;
          healthStatus: string;
          lastError: string;
          lastDeployedAt: string | null;
          lastHealthCheckAt: string | null;
          lastSuccessfulJobAt: string | null;
          apiTokenEnc?: string;
          workerSecretEnc?: string;
          hfTokenEnc?: string;
        }
      | undefined;
    if (!stored || !stored.workerUrl || !stored.apiTokenEnc) return null;
    try {
      // Try to restore vault from session if not already unlocked.
      if (!isVaultUnlocked()) {
        const { restoreVaultFromSession } = await import("@/lib/crypto/vault");
        await restoreVaultFromSession();
      }
      return {
        accountId: stored.accountId,
        apiToken: await vaultDecrypt(stored.apiTokenEnc),
        workerAuthSecret: stored.workerSecretEnc ? await vaultDecrypt(stored.workerSecretEnc) : "",
        workerName: stored.workerName,
        workerUrl: stored.workerUrl,
        kvNamespaceId: stored.kvNamespaceId,
        queueName: stored.queueName,
        dlqName: stored.dlqName,
        hfToken: stored.hfTokenEnc ? await vaultDecrypt(stored.hfTokenEnc) : "",
        hfRepo: stored.hfRepo,
        deploymentVersion: stored.deploymentVersion,
        buildId: stored.buildId,
        deploymentStatus: stored.deploymentStatus,
        healthStatus: stored.healthStatus,
        lastError: stored.lastError,
        lastDeployedAt: stored.lastDeployedAt,
        lastHealthCheckAt: stored.lastHealthCheckAt,
        lastSuccessfulJobAt: stored.lastSuccessfulJobAt,
      };
    } catch {
      return null;
    }
  },

  /** Persist the deployment record with vault-encrypted secrets. */
  async saveCloudflareDeployment(userId: string, rec: CloudflareDeploymentRecord): Promise<void> {
    let row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) {
      await this.get(userId);
      row = await db.user_settings.where("user_id").equals(userId).first();
    }
    const [apiTokenEnc, workerSecretEnc, hfTokenEnc] = await Promise.all([
      vaultEncrypt(rec.apiToken),
      vaultEncrypt(rec.workerAuthSecret),
      rec.hfToken ? vaultEncrypt(rec.hfToken) : Promise.resolve(""),
    ]);
    await db.user_settings.update(row!.id, {
      extra: {
        ...(row!.extra ?? {}),
        cloudflare_deployment: {
          accountId: rec.accountId,
          workerName: rec.workerName,
          workerUrl: rec.workerUrl,
          kvNamespaceId: rec.kvNamespaceId,
          queueName: rec.queueName,
          dlqName: rec.dlqName,
          hfRepo: rec.hfRepo,
          deploymentVersion: rec.deploymentVersion,
          buildId: rec.buildId,
          deploymentStatus: rec.deploymentStatus,
          healthStatus: rec.healthStatus,
          lastError: rec.lastError,
          lastDeployedAt: rec.lastDeployedAt,
          lastHealthCheckAt: rec.lastHealthCheckAt,
          lastSuccessfulJobAt: rec.lastSuccessfulJobAt,
          apiTokenEnc,
          workerSecretEnc,
          hfTokenEnc,
        },
      },
      updated_at: nowISO(),
    });
  },

  /** Clear the deployment record (after Disconnect). */
  async clearCloudflareDeployment(userId: string): Promise<void> {
    const row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) return;
    const extra = { ...(row.extra ?? {}) };
    delete extra.cloudflare_deployment;
    await db.user_settings.update(row.id, { extra, updated_at: nowISO() });
  },

  /** Model defaults + generation prefs + activity log (all non-secret, in
   *  `extra.pollinations_*`). */
  async getPollinationsConfig(userId: string): Promise<{
    defaults: Record<string, string>;
    prefs: Record<string, unknown>;
    activityLog: unknown[];
    /** True once the one-time "Pollinations" text-provider backfill ran —
     * gates auto-recreation so a user who deletes the row keeps it deleted. */
    textProviderBackfilled: boolean;
  }> {
    const row = await db.user_settings.where("user_id").equals(userId).first();
    const extra = (row?.extra ?? {}) as Record<string, unknown>;
    return {
      defaults:
        extra.pollinations_defaults && typeof extra.pollinations_defaults === "object"
          ? (extra.pollinations_defaults as Record<string, string>)
          : {},
      prefs:
        extra.pollinations_prefs && typeof extra.pollinations_prefs === "object"
          ? (extra.pollinations_prefs as Record<string, unknown>)
          : {},
      activityLog: Array.isArray(extra.pollinations_activity_log) ? (extra.pollinations_activity_log as unknown[]) : [],
      textProviderBackfilled: extra.pollinations_text_provider_backfilled === true,
    };
  },

  async setPollinationsValue(userId: string, key: string, value: unknown): Promise<void> {
    let row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) {
      await this.get(userId);
      row = await db.user_settings.where("user_id").equals(userId).first();
    }
    await db.user_settings.update(row!.id, {
      extra: { ...(row!.extra ?? {}), [key]: value },
      updated_at: nowISO(),
    });
  },

  async setTavilyKey(userId: string, key: string | null): Promise<void> {
    let row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) {
      await this.get(userId);
      row = await db.user_settings.where("user_id").equals(userId).first();
    }
    const encrypted = key ? await vaultEncrypt(key) : null;
    await db.user_settings.update(row!.id, {
      tavily_api_key_encrypted: encrypted,
      updated_at: nowISO(),
    });
  },

  async setEmbeddingsKey(userId: string, key: string | null): Promise<void> {
    let row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) {
      await this.get(userId);
      row = await db.user_settings.where("user_id").equals(userId).first();
    }
    const encrypted = key ? await vaultEncrypt(key) : null;
    await db.user_settings.update(row!.id, {
      embeddings_api_key_encrypted: encrypted,
      updated_at: nowISO(),
    });
  },

  /** Store (or clear, when key is null) the SkillsMP marketplace API key,
   *  encrypted with the user's vault key. Stored under
   *  `extra.skillsmp_api_key_encrypted` so we don't need a schema migration.
   *  Anonymous access works for basic search (50 req/day); a key raises the
   *  limit to 500 req/day and unlocks authenticated-only endpoints. */
  async setSkillsMPApiKey(userId: string, key: string | null): Promise<void> {
    let row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) {
      await this.get(userId);
      row = await db.user_settings.where("user_id").equals(userId).first();
    }
    if (!row) throw new Error("Could not initialize user settings");
    const encrypted = key ? await vaultEncrypt(key) : null;
    const extra = { ...(row.extra ?? {}), skillsmp_api_key_encrypted: encrypted };
    await db.user_settings.update(row.id, {
      extra,
      updated_at: nowISO(),
    });
  },

  /** Decrypt + return the SkillsMP API key, or null if none is stored. */
  async getDecryptedSkillsMPApiKey(userId: string): Promise<string | null> {
    const row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) return null;
    const encrypted = row.extra?.skillsmp_api_key_encrypted;
    if (typeof encrypted !== "string" || !encrypted) return null;
    try {
      return await vaultDecrypt(encrypted);
    } catch {
      return null;
    }
  },

  /** Store (or clear, when key is null) the OnyxBase API key, encrypted with
   *  the user's vault key. Stored under `extra.onyxbase_api_key_encrypted`
   *  (no schema migration needed — same pattern as SkillsMP).
   *
   *  SECURITY (PRD §5): the key is ONLY ever decrypted transiently to build
   *  the OnyxBase KV client (skills cloud sync) or to run the connection
   *  test in Settings → Cloud. It never
   *  enters system prompts, tool arguments, E2B, or results. */
  async setOnyxBaseApiKey(userId: string, key: string | null): Promise<void> {
    let row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) {
      await this.get(userId);
      row = await db.user_settings.where("user_id").equals(userId).first();
    }
    if (!row) throw new Error("Could not initialize user settings");
    // Restore the vault from the session JWK when the page was reloaded —
    // otherwise saving after a refresh would fail with "vault is locked"
    // even though the key material is available (same pattern as the
    // decrypt path).
    if (key && !isVaultUnlocked()) {
      const { restoreVaultFromSession } = await import("@/lib/crypto/vault");
      await restoreVaultFromSession();
    }
    const encrypted = key ? await vaultEncrypt(key) : null;
    const extra = { ...(row.extra ?? {}), onyxbase_api_key_encrypted: encrypted };
    await db.user_settings.update(row.id, { extra, updated_at: nowISO() });
  },

  /** Decrypt + return the OnyxBase API key, or null when unconfigured.
   *  Mirrors the E2B key flow: tries to restore the vault from session
   *  before decrypting. */
  async getDecryptedOnyxBaseApiKey(userId: string): Promise<string | null> {
    const row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) return null;
    const encrypted = row.extra?.onyxbase_api_key_encrypted;
    if (typeof encrypted !== "string" || !encrypted) return null;
    try {
      if (!isVaultUnlocked()) {
        const { restoreVaultFromSession } = await import("@/lib/crypto/vault");
        await restoreVaultFromSession();
      }
      return await vaultDecrypt(encrypted);
    } catch {
      return null;
    }
  },

  /** Store (or clear, when key is null) the Hugging Face token, encrypted
   *  with the user's vault key. Stored under `extra.hf_token_encrypted`
   *  (same pattern as the OnyxBase key). */
  async setHfToken(userId: string, token: string | null): Promise<void> {
    let row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) {
      await this.get(userId);
      row = await db.user_settings.where("user_id").equals(userId).first();
    }
    if (!row) throw new Error("Could not initialize user settings");
    if (token && !isVaultUnlocked()) {
      const { restoreVaultFromSession } = await import("@/lib/crypto/vault");
      await restoreVaultFromSession();
    }
    const encrypted = token ? await vaultEncrypt(token) : null;
    const extra = { ...(row.extra ?? {}), hf_token_encrypted: encrypted };
    await db.user_settings.update(row.id, { extra, updated_at: nowISO() });
  },

  /** Decrypt + return the Hugging Face token, or null when unconfigured. */
  async getDecryptedHfToken(userId: string): Promise<string | null> {
    const row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) return null;
    const encrypted = row.extra?.hf_token_encrypted;
    if (typeof encrypted !== "string" || !encrypted) return null;
    try {
      if (!isVaultUnlocked()) {
        const { restoreVaultFromSession } = await import("@/lib/crypto/vault");
        await restoreVaultFromSession();
      }
      return await vaultDecrypt(encrypted);
    } catch {
      return null;
    }
  },

  /** Store (or clear, when key is null) the LangSearch web-search API key,
   *  encrypted with the user's vault key. Stored under
   *  `extra.langsearch_api_key_encrypted` so we don't need a schema migration.
   *  When set, `web_search` routes through LangSearch's hybrid
   *  API; when unset, it falls back to the keyless DuckDuckGo search. */
  async setLangSearchKey(userId: string, key: string | null): Promise<void> {
    let row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) {
      await this.get(userId);
      row = await db.user_settings.where("user_id").equals(userId).first();
    }
    if (!row) throw new Error("Could not initialize user settings");
    const encrypted = key ? await vaultEncrypt(key) : null;
    const extra = { ...(row.extra ?? {}), langsearch_api_key_encrypted: encrypted };
    await db.user_settings.update(row.id, {
      extra,
      updated_at: nowISO(),
    });
  },

  /** Store (or clear, when key is null) the CloakBrowser license key,
   *  encrypted with the user's vault key. Stored under
   *  `extra.cloakbrowser_api_key_encrypted` (same pattern as LangSearch —
   *  no schema migration). OPTIONAL (Task 60): when set, the sandbox
   *  browser's cloak rung uses the LATEST Pro stealth binary (v155);
   *  when unset, the KEYLESS free binary (v146) is used — the browser
   *  works fully without any key. */
  async setCloakBrowserApiKey(userId: string, key: string | null): Promise<void> {
    let row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) {
      await this.get(userId);
      row = await db.user_settings.where("user_id").equals(userId).first();
    }
    if (!row) throw new Error("Could not initialize user settings");
    const encrypted = key ? await vaultEncrypt(key) : null;
    const extra = { ...(row.extra ?? {}), cloakbrowser_api_key_encrypted: encrypted };
    await db.user_settings.update(row.id, {
      extra,
      updated_at: nowISO(),
    });
  },

  /** Store (or clear, when both null) the BYOK workspace-persistence
   *  credentials: HF token (encrypted in the vault at
   *  extra.hf_backup_token_encrypted) + dataset repo id (not secret —
   *  extra.hf_backup_repo). Every /api/sandbox request carries these and
   *  the server prefers them over its env vars for workspace snapshots. */
  async setHfBackupCreds(
    userId: string,
    creds: { token: string | null; repo: string | null },
  ): Promise<void> {
    let row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) {
      await this.get(userId);
      row = await db.user_settings.where("user_id").equals(userId).first();
    }
    if (!row) throw new Error("Could not initialize user settings");
    const encrypted = creds.token ? await vaultEncrypt(creds.token) : null;
    const extra = {
      ...(row.extra ?? {}),
      hf_backup_token_encrypted: encrypted,
      hf_backup_repo: creds.repo ?? null,
    };
    await db.user_settings.update(row.id, { extra, updated_at: nowISO() });
    // The next /api/sandbox request must pick the new values up.
    void import("@/lib/e2b/backup-creds").then((m) => m.bustBackupCredsCache());
  },

  /** Decrypt + return the BYOK HF backup token, or null when unconfigured. */
  async getDecryptedHfBackupToken(userId: string): Promise<string | null> {
    const row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) return null;
    const encrypted = row.extra?.hf_backup_token_encrypted;
    if (typeof encrypted !== "string" || !encrypted) return null;
    try {
      if (!isVaultUnlocked()) {
        const { restoreVaultFromSession } = await import("@/lib/crypto/vault");
        await restoreVaultFromSession();
      }
      return await vaultDecrypt(encrypted);
    } catch {
      return null;
    }
  },

  /** The BYOK backup dataset repo id (owner/name), or null. Not secret. */
  async getHfBackupRepo(userId: string): Promise<string | null> {
    const row = await db.user_settings.where("user_id").equals(userId).first();
    const repo = row?.extra?.hf_backup_repo;
    return typeof repo === "string" && repo.trim() ? repo.trim() : null;
  },

  /** Decrypt + return the CloakBrowser license key, or null if none is
   *  stored. Tries to restore the vault from session before decrypting. */
  async getDecryptedCloakBrowserApiKey(userId: string): Promise<string | null> {
    const row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) return null;
    const encrypted = row.extra?.cloakbrowser_api_key_encrypted;
    if (typeof encrypted !== "string" || !encrypted) return null;
    try {
      if (!isVaultUnlocked()) {
        const { restoreVaultFromSession } = await import("@/lib/crypto/vault");
        await restoreVaultFromSession();
      }
      return await vaultDecrypt(encrypted);
    } catch {
      return null;
    }
  },

  /** Decrypt + return the LangSearch API key, or null if none is stored.
   *  Tries to restore the vault from session before decrypting. */
  async getDecryptedLangSearchApiKey(userId: string): Promise<string | null> {
    const row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) return null;
    const encrypted = row.extra?.langsearch_api_key_encrypted;
    if (typeof encrypted !== "string" || !encrypted) return null;
    try {
      // Try to restore vault from session if not already unlocked.
      if (!isVaultUnlocked()) {
        const { restoreVaultFromSession } = await import("@/lib/crypto/vault");
        await restoreVaultFromSession();
      }
      return await vaultDecrypt(encrypted);
    } catch {
      return null;
    }
  },

  /** Store (or clear, when key is null) the Composio API key, encrypted with
   *  the user's vault key. Stored under `extra.composio_api_key_encrypted`
   *  (same pattern as OnyxBase/SkillsMP — no schema migration).
   *
   *  SECURITY: the key is only decrypted transiently in the browser to build
   *  the `x-composio-key` request header for our /api/composio/* proxy
   *  routes. It never enters system prompts, tool arguments, E2B, or logs. */
  async setComposioApiKey(userId: string, key: string | null): Promise<void> {
    let row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) {
      await this.get(userId);
      row = await db.user_settings.where("user_id").equals(userId).first();
    }
    if (!row) throw new Error("Could not initialize user settings");
    // Restore the vault from the session JWK when the page was reloaded —
    // otherwise saving after a refresh would fail with "vault is locked".
    if (key && !isVaultUnlocked()) {
      const { restoreVaultFromSession } = await import("@/lib/crypto/vault");
      await restoreVaultFromSession();
    }
    const encrypted = key ? await vaultEncrypt(key) : null;
    const extra = { ...(row.extra ?? {}), composio_api_key_encrypted: encrypted };
    await db.user_settings.update(row.id, { extra, updated_at: nowISO() });
  },

  /** Decrypt + return the Composio API key, or null when unconfigured.
   *  Mirrors the OnyxBase key flow: tries to restore the vault from session
   *  before decrypting. */
  async getDecryptedComposioApiKey(userId: string): Promise<string | null> {
    const row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) return null;
    const encrypted = row.extra?.composio_api_key_encrypted;
    if (typeof encrypted !== "string" || !encrypted) return null;
    try {
      if (!isVaultUnlocked()) {
        const { restoreVaultFromSession } = await import("@/lib/crypto/vault");
        await restoreVaultFromSession();
      }
      return await vaultDecrypt(encrypted);
    } catch {
      return null;
    }
  },

  /** Store (or clear, when null) the Composio tool-router session id. NOT a
   *  secret — kept plain so the agent tools and the settings UI can restore
   *  the same session across prompts and refreshes. */
  async setComposioSessionId(userId: string, sessionId: string | null): Promise<void> {
    await this.update(userId, { composio_session_id: sessionId });
  },

  /** Set the file system mode: "auto", "local", or "hopx" (legacy alias for
   *  the E2B sandbox). */
  async setFileSystemMode(userId: string, mode: "auto" | "local" | "hopx"): Promise<void> {
    let row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) {
      await this.get(userId);
      row = await db.user_settings.where("user_id").equals(userId).first();
    }
    if (!row) throw new Error("Could not initialize user settings");
    const extra = { ...(row.extra ?? {}), file_system_mode: mode };
    await db.user_settings.update(row.id, {
      extra,
      updated_at: nowISO(),
    });
  },

  /** Get the file system mode. Returns "auto" by default. */
  async getFileSystemMode(userId: string): Promise<"auto" | "local" | "hopx"> {
    const settings = await this.get(userId);
    return settings.file_system_mode ?? "auto";
  },

  /** Set the sandbox allocation mode: "shared" (one sandbox for all
   *  conversations) or "separate" (one sandbox per conversation). */
  async setSandboxMode(userId: string, mode: "shared" | "separate"): Promise<void> {
    let row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) {
      await this.get(userId);
      row = await db.user_settings.where("user_id").equals(userId).first();
    }
    if (!row) throw new Error("Could not initialize user settings");
    const extra = { ...(row.extra ?? {}), sandbox_mode: mode };
    await db.user_settings.update(row.id, {
      extra,
      updated_at: nowISO(),
    });
  },

  /** Get the sandbox allocation mode. Returns "shared" by default. */
  async getSandboxMode(userId: string): Promise<"shared" | "separate"> {
    const settings = await this.get(userId);
    return settings.sandbox_mode ?? "shared";
  },

  // ── EXECUTION ARCHITECTURE (OAR — Onyx Agent Runtime PRD §3/§16) ──────
  // Optional second execution lane. The default is "existing" and NO
  // existing code path changes behavior — a mode switch only affects
  // newly created jobs, never running ones.

  /** The selected execution architecture: "existing" (default) | "oar"
   *  | "e2b" (the E2B Cloud Runner — the agent loop executes inside the
   *  E2B sandbox itself).
   *
   *  PERSISTENCE FIX (the E2B Cloud Runner PRD): this used to read the
   *  PROJECTED get() shape, which never carried execution_mode — every
   *  fresh read silently returned "existing", so a saved runner selection
   *  never survived a page reload (the selector only APPEARED to stick
   *  via its in-memory state). Read the raw row's extra bag, exactly like
   *  getOarConnection below. */
  async getExecutionMode(userId: string): Promise<"existing" | "oar" | "e2b"> {
    const row = await db.user_settings.where("user_id").equals(userId).first();
    const mode = (
      (row?.extra ?? {}) as { execution_mode?: "existing" | "oar" | "e2b" }
    ).execution_mode;
    return mode === "oar" || mode === "e2b" ? mode : "existing";
  },

  /** Select the execution architecture. Purely a preference for NEW jobs —
   * running jobs stay on whatever lane started them (no silent migration). */
  async setExecutionMode(
    userId: string,
    mode: "existing" | "oar" | "e2b",
  ): Promise<void> {
    let row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) {
      await this.get(userId);
      row = await db.user_settings.where("user_id").equals(userId).first();
    }
    if (!row) throw new Error("Could not initialize user settings");
    const extra = { ...(row.extra ?? {}), execution_mode: mode };
    await db.user_settings.update(row.id, { extra, updated_at: nowISO() });
  },

  /** The user's OAR server URL + bearer token (the token vault-encrypted,
   * like every other secret in the settings bag). */
  async getOarConnection(
    userId: string,
  ): Promise<{ serverUrl: string; token: string | null }> {
    const row = await db.user_settings.where("user_id").equals(userId).first();
    const extra = (row?.extra ?? {}) as {
      oar_server_url?: string;
      oar_token_encrypted?: string;
    };
    let token: string | null = null;
    if (extra.oar_token_encrypted) {
      try {
        if (!isVaultUnlocked()) {
          const { restoreVaultFromSession } = await import("@/lib/crypto/vault");
          await restoreVaultFromSession();
        }
        token = await vaultDecrypt(extra.oar_token_encrypted);
      } catch {
        token = null;
      }
    }
    return { serverUrl: extra.oar_server_url ?? "", token };
  },

  /** Store (or clear, when values are empty) the OAR connection settings. */
  async setOarConnection(userId: string, conn: { serverUrl: string; token: string }): Promise<void> {
    let row = await db.user_settings.where("user_id").equals(userId).first();
    if (!row) {
      await this.get(userId);
      row = await db.user_settings.where("user_id").equals(userId).first();
    }
    if (!row) throw new Error("Could not initialize user settings");
    const prev = (row.extra ?? {}) as { oar_token_encrypted?: string };
    const extra: Record<string, unknown> = {
      ...(row.extra ?? {}),
      oar_server_url: conn.serverUrl.trim(),
    };
    if (conn.token.trim()) {
      extra.oar_token_encrypted = await vaultEncrypt(conn.token.trim());
    } else {
      extra.oar_token_encrypted = prev.oar_token_encrypted ?? null;
    }
    await db.user_settings.update(row.id, { extra, updated_at: nowISO() });
  },

  /** Whether an OAR token is present (for the settings card's status). */
  async hasOarToken(userId: string): Promise<boolean> {
    const row = await db.user_settings.where("user_id").equals(userId).first();
    return Boolean(
      ((row?.extra ?? {}) as { oar_token_encrypted?: string }).oar_token_encrypted,
    );
  },

  /**
   * @deprecated Framework selection removed — the app always uses Onyx AI.
   * Kept only so legacy stored values normalize to onyx_ai; this is now a
   * no-op that resolves without writing (any missed caller can't break).
   */
  async setAIFramework(_userId: string, _framework: string): Promise<void> {
    // No-op: Onyx AI is the only framework — nothing to select or persist.
    // Legacy note: "pydantic_ai" was renamed to "onyx_ai" (Onyx AI) before
    // framework selection was removed entirely.
    return;
  },

  /**
   * @deprecated Framework selection removed — the app always uses Onyx AI.
   * Kept only so legacy stored values normalize to onyx_ai; this now always
   * returns "onyx_ai" (any missed caller can't break).
   */
  async getAIFramework(_userId: string): Promise<string> {
    // Legacy normalization: "pydantic_ai" was renamed to "onyx_ai" (Onyx AI)
    // before framework selection was removed — everything is Onyx AI now.
    return "onyx_ai";
  },
};

// ---------------------------------------------------------------------------
// mcpService — basic CRUD for MCP server configs.
//   (stdio servers can't actually run in-browser; this stores the config so
//   the settings UI works and future sse/streamable_http transports can use it.)
// ---------------------------------------------------------------------------

export const mcpService = {
  async list(userId: string, activeOnly = false) {
    const rows = await db.mcp_servers.where("user_id").equals(userId).toArray();
    return activeOnly ? rows.filter((r) => r.is_active) : rows;
  },

  async create(
    userId: string,
    input: {
      name: string;
      transport: "stdio" | "sse" | "streamable_http";
      command?: string;
      args?: string[];
      env?: Record<string, string>;
      url?: string;
      headers?: Record<string, string>;
      is_active?: boolean;
    },
  ) {
    const id = nanoid();
    const ts = nowISO();
    const row = {
      id,
      user_id: userId,
      name: input.name,
      transport: input.transport,
      command: input.command ?? null,
      args: input.args ?? [],
      env: input.env ?? {},
      url: input.url ?? null,
      headers: input.headers ?? {},
      is_active: input.is_active ?? true,
      created_at: ts,
      updated_at: ts,
    };
    await db.mcp_servers.add(row);
    return row;
  },

  async update(id: string, patch: Record<string, unknown>) {
    const update = { ...patch, updated_at: nowISO() };
    await db.mcp_servers.update(id, update);
    return db.mcp_servers.get(id);
  },

  async delete(id: string) {
    await db.mcp_servers.delete(id);
  },
};

export const customToolService = {
  async list(userId: string, activeOnly = false) {
    const rows = await db.custom_tools.where("user_id").equals(userId).toArray();
    return activeOnly ? rows.filter((r) => r.is_active) : rows;
  },

  async create(
    userId: string,
    input: {
      name: string;
      description: string;
      parameters_schema: Record<string, unknown>;
      impl_kind: "http_webhook" | "python_snippet";
      http_url?: string;
      http_headers?: Record<string, string>;
      python_source?: string;
      is_active?: boolean;
    },
  ) {
    const id = nanoid();
    const ts = nowISO();
    const row = {
      id,
      user_id: userId,
      name: input.name,
      description: input.description,
      parameters_schema: input.parameters_schema,
      impl_kind: input.impl_kind,
      http_url: input.http_url ?? null,
      http_headers: input.http_headers ?? {},
      python_source: input.python_source ?? null,
      is_active: input.is_active ?? true,
      created_at: ts,
      updated_at: ts,
    };
    await db.custom_tools.add(row);
    return row;
  },

  async update(id: string, patch: Record<string, unknown>) {
    const update = { ...patch, updated_at: nowISO() };
    await db.custom_tools.update(id, update);
    return db.custom_tools.get(id);
  },

  async delete(id: string) {
    await db.custom_tools.delete(id);
  },
};

// ---------------------------------------------------------------------------
// skillService — installed skill catalog (OPFS-backed).
// ---------------------------------------------------------------------------

export const skillService = {
  async listInstalled(userId: string) {
    return db.skills.where("user_id").equals(userId).toArray();
  },

  /** Alias for `listInstalled` — matches the naming convention used by the other CRUD services. */
  async list(userId: string) {
    return db.skills.where("user_id").equals(userId).toArray();
  },

  async install(
    userId: string,
    name: string,
    description: string | null,
    dirPath: string,
    meta: { source?: string; fileCount?: number; resetSync?: boolean } = {},
  ) {
    const existing = await db.skills
      .where("[user_id+name]")
      .equals([userId, name])
      .first();
    if (existing) {
      // Update the description + dir_path in case the user is re-installing
      // an updated version of the same skill. A re-install is a NEW local
      // version of the skill → the previous sync bookkeeping no longer
      // matches the on-disk content, so the badge resets to "local" unless
      // the caller (cloud restore) says otherwise.
      const updated = {
        ...existing,
        description: description ?? existing.description,
        dir_path: dirPath,
        is_active: true,
        file_count: meta.fileCount ?? existing.file_count ?? null,
        ...(meta.source ? { source: meta.source } : {}),
        ...(meta.resetSync === false
          ? {}
          : {
              sync_state: "local" as const,
              synced_at: null,
              cloud_sha256: null,
              sync_chunks: null,
              sync_error: null,
            }),
        updated_at: nowISO(),
      };
      await db.skills.put(updated);
      return updated;
    }
    const id = nanoid();
    const ts = nowISO();
    const row = {
      id,
      user_id: userId,
      name,
      description,
      dir_path: dirPath,
      is_active: true,
      created_at: ts,
      updated_at: ts,
      ...(meta.source ? { source: meta.source } : {}),
      file_count: meta.fileCount ?? null,
      sync_state: "local" as const,
    };
    await db.skills.add(row);
    return row;
  },

  async uninstall(userId: string, name: string) {
    const existing = await db.skills
      .where("[user_id+name]")
      .equals([userId, name])
      .first();
    if (existing) await db.skills.delete(existing.id);
  },

  /** Delete an installed skill row by id (alternative to `uninstall(userId, name)`). */
  async delete(id: string) {
    await db.skills.delete(id);
  },

  /** Toggle the `is_active` flag for a skill (used by the catalog UI). */
  async setActive(id: string, isActive: boolean) {
    await db.skills.update(id, { is_active: isActive, updated_at: nowISO() });
    return db.skills.get(id);
  },

  /** Update skill metadata (description, dir_path, is_active, sync bookkeeping, …). */
  async update(
    id: string,
    patch: Partial<{
      description: string | null;
      dir_path: string;
      is_active: boolean;
      source: string;
      file_count: number | null;
      sync_state: "local" | "synced" | "syncing" | "sync_failed" | null;
      synced_at: string | null;
      cloud_sha256: string | null;
      sync_chunks: number | null;
      sync_error: string | null;
    }>,
  ) {
    await db.skills.update(id, { ...patch, updated_at: nowISO() });
    return db.skills.get(id);
  },

  /** Look up an installed skill by name (case-sensitive). Returns null if missing. */
  async getByName(userId: string, name: string) {
    const row = await db.skills
      .where("[user_id+name]")
      .equals([userId, name])
      .first();
    return row ?? null;
  },
};

// ---------------------------------------------------------------------------
// fileService — chat attachment metadata + OPFS storage coordination.
// ---------------------------------------------------------------------------

export const fileService = {
  /**
   * Insert a chat-attachment metadata row. Callers MAY pass `id` to keep the
   * Dexie row id in sync with an OPFS path / blob URL cache key generated
   * upstream (e.g. `uploadFile` in `file-api.ts` mints the id up-front so the
   * OPFS path matches). When omitted, a fresh `nanoid()` is generated —
   * matching the historical behavior.
   */
  async create(
    userId: string,
    input: {
      id?: string;
      filename: string;
      mime_type: string;
      size: number;
      storage_path: string;
      file_type: string;
      parsed_content?: string | null;
    },
  ) {
    const id = input.id ?? nanoid();
    const ts = nowISO();
    const row = {
      id,
      user_id: userId,
      message_id: null,
      conversation_id: null,
      filename: input.filename,
      mime_type: input.mime_type,
      size: input.size,
      storage_path: input.storage_path,
      file_type: input.file_type,
      parsed_content: input.parsed_content ?? null,
      created_at: ts,
      updated_at: ts,
    };
    await db.chat_files.add(row);
    return row;
  },

  async get(id: string, userId: string) {
    const row = await db.chat_files.get(id);
    if (!row || row.user_id !== userId) return null;
    return row;
  },

  async delete(id: string, userId: string) {
    const row = await db.chat_files.get(id);
    if (!row || row.user_id !== userId) return;
    await db.chat_files.delete(id);
  },

  async linkToMessage(messageId: string, fileIds: string[]) {
    await db.chat_files
      .where("id")
      .anyOf(fileIds)
      .modify({ message_id: messageId });
  },
};

// ---------------------------------------------------------------------------
// Barrel.
// ---------------------------------------------------------------------------

export const services = {
  auth: authService,
  conversation: conversationService,
  rating: ratingService,
  share: shareService,
  slashCommand: slashCommandService,
  aiProvider: aiProviderService,
  settings: settingsService,
  mcp: mcpService,
  customTool: customToolService,
  skill: skillService,
  file: fileService,
};

export type Services = typeof services;
