"use client";

/**
 * SCHEDULE SERVICE (Task 41 — Unified Execution PRD §5 + §9) — the client
 * side of the unified scheduled-task engine.
 *
 * A scheduled task IS a normal persistent chat (the PRD's explicit rule —
 * not a disconnected mock task system):
 *
 *   · createTask creates a REAL conversation whose id is registered in the
 *     sandbox scheduler registry (.onyx/sched/registry.json — the
 *     authoritative definition, covered by the /home/user sandbox backup);
 *   · the daemon inside the sandbox fires occurrences while the app is
 *     CLOSED and appends results to the task's own sandbox-side chat;
 *   · user messages typed into the task's chat are queued to the sandbox
 *     inbox (pushInbox) and merged into the task's context by the daemon
 *     before the next occurrence — chatting INTO a scheduled task works;
 *   · syncTaskChats lands finished occurrences into the Dexie conversation
 *     as idempotent assistant messages (the occurrence_id ride-along on the
 *     message row is the dedupe key — a repeated sync can never duplicate);
 *   · the Dexie `scheduled_tasks` mirror is the UI's instant local copy +
 *     the rebuild handle if the sandbox is ever lost entirely.
 *
 * The provider snapshot (chat_url + api_key + model) the occurrences run
 * with is captured at CREATE time into the sandbox registry — the same
 * trust model as a background run config (the key lives inside the user's
 * own sandbox, chmod 600, never in Dexie, never returned by reads).
 */

import { nanoid } from "nanoid";
import { getDB, type ScheduledTaskRow } from "@/lib/db";
import { markSchedActive, clearSchedActive, schedActiveIds } from "@/lib/agent/detached-active";
import { getE2BClient } from "@/lib/workspace/client";
import { getEffectiveE2BKey } from "@/lib/workspace/env-key";
import { listUsableProviders, chatCompletionsUrl } from "@/lib/agent/provider-resolution";
import { kiloAnonProvider } from "@/lib/agent/kilo-anon";
import { computeNextRun, validateSchedule, describeSchedule, type ScheduleSpec } from "@/lib/scheduler/schedule-spec";

export interface ScheduledTaskView {
  id: string;
  conversationId: string;
  name: string;
  instructions: string;
  schedule: ScheduleSpec;
  scheduleLabel: string;
  timezone: string;
  enabled: boolean;
  misfirePolicy: "run_missed" | "skip";
  hasProvider: boolean;
  providerModel: string | null;
  createdAt: number;
  updatedAt: number;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastRunState: string | null;
}

export interface CreateScheduledTaskInput {
  userId: string;
  name: string;
  instructions: string;
  schedule: ScheduleSpec;
  timezone: string;
  misfirePolicy?: "run_missed" | "skip";
  provider?: {
    chatUrl: string;
    apiKey: string;
    model: string;
    fallbackModels?: string[];
  };
}

function rowToView(row: ScheduledTaskRow): ScheduledTaskView {
  let schedule: ScheduleSpec = { type: "once", at: new Date().toISOString() };
  try {
    schedule = JSON.parse(row.schedule) as ScheduleSpec;
  } catch {
    // a corrupt mirror row still renders (the sandbox registry is the truth)
  }
  return {
    id: row.id,
    conversationId: row.conversation_id,
    name: row.name,
    instructions: row.instructions,
    schedule,
    scheduleLabel: describeSchedule(schedule, row.timezone),
    timezone: row.timezone,
    enabled: row.enabled,
    misfirePolicy: row.misfire_policy,
    hasProvider: row.has_provider,
    providerModel: row.provider_model,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    nextRunAt: row.next_run_at ?? null,
    lastRunAt: row.last_run_at ?? null,
    lastRunState: row.last_run_state ?? null,
  };
}

/** Resolve the E2B client for the scheduler (the SHARED sandbox — the
 *  scheduler + the background runs + the chat tools all share one sandbox
 *  per API key, matching the background lane's mode). */
export async function schedulerClient(userId: string) {
  const key = await getEffectiveE2BKey(userId);
  if (!key) return null;
  return getE2BClient(key, undefined, "shared");
}

/**
 * Resolve the PROVIDER SNAPSHOT a new task's occurrences will run with —
 * the user's first usable BYOK provider, else the built-in anonymous Kilo
 * gateway (the same fallback the background lane dispatches with). The
 * snapshot is stored in the sandbox registry; the API key NEVER reaches
 * Dexie or any read path.
 */
export async function resolveProviderSnapshot(userId: string): Promise<{
  chatUrl: string;
  apiKey: string;
  model: string;
  fallbackModels: string[];
  label: string;
}> {
  try {
    const providers = await listUsableProviders(userId);
    const row = providers.find((p) => (p.api_key_encrypted ?? "").trim() !== "" && p.base_url?.trim());
    if (row?.base_url?.trim()) {
      // Decrypt the vault key — the snapshot needs the PLAIN key (it runs
      // from inside the sandbox, where no vault exists). Same trust model
      // as a background run config: it lives in the user's own sandbox.
      let apiKey = "";
      try {
        const { aiProviderService } = await import("@/lib/services");
        apiKey = await aiProviderService.getDecryptedApiKey(row.id);
      } catch {
        apiKey = ""; // locked vault / undecryptable — the anonymous fallback
      }
      const model = row.models?.[0] ?? "";
      if (apiKey && model) {
        return {
          chatUrl: chatCompletionsUrl(row.base_url, row.no_prefix),
          apiKey,
          model,
          fallbackModels: [],
          label: row.name,
        };
      }
    }
  } catch {
    // fall through to the anonymous gateway
  }
  const kilo = kiloAnonProvider();
  return {
    chatUrl: chatCompletionsUrl(kilo.baseUrl),
    apiKey: kilo.apiKey,
    model: kilo.model,
    fallbackModels: [...kilo.fallbackModels],
    label: "Kilo (free anonymous)",
  };
}

async function saveMirrorRow(row: ScheduledTaskRow): Promise<void> {
  try {
    const db = getDB();
    await db.scheduled_tasks.put(row);
  } catch (err) {
    console.warn("[sched] failed to persist task mirror:", err);
  }
}

export const scheduleService = {
  /** The scheduled task view for a conversation (null = not a task chat). */
  async taskForConversation(userId: string, conversationId: string): Promise<ScheduledTaskView | null> {
    try {
      const db = getDB();
      // Conversation ids are nanoid-unique — a conversation-scoped match is
      // provably this user's task (the same user-id-drift reasoning as the
      // detached-run row lookup).
      const rows = await db.scheduled_tasks
        .where("conversation_id")
        .equals(conversationId)
        .toArray();
      const row = rows[0];
      return row ? rowToView(row) : null;
    } catch {
      return null;
    }
  },

  async listTasks(userId: string): Promise<ScheduledTaskView[]> {
    try {
      const db = getDB();
      const rows = await db.scheduled_tasks
        .where("user_id")
        .equals(userId)
        .toArray();
      rows.sort((a, b) => b.updated_at - a.updated_at);
      return rows.map(rowToView);
    } catch {
      return [];
    }
  },

  /**
   * CREATE — a scheduled task with a REAL dedicated chat: the conversation
   * (+ the task prompt as its first user message) is created first, then the
   * definition (with the provider snapshot) is registered into the sandbox
   * registry and armed (the sched action ensures the daemon + watchdog +
   * the 24h window server-side). Returns the task view + conversation id.
   */
  async createTask(
    input: CreateScheduledTaskInput,
  ): Promise<{ ok: true; task: ScheduledTaskView; conversationId: string } | { ok: false; error: string }> {
    const validation = validateSchedule(input.schedule);
    if (!validation.ok) {
      return { ok: false, error: `Invalid schedule (${validation.problem}).` };
    }
    const client = await schedulerClient(input.userId);
    if (!client) {
      return {
        ok: false,
        error: "No E2B sandbox key configured. Add one in Settings → API Keys to use scheduled tasks.",
      };
    }
    const provider = input.provider ?? (await resolveProviderSnapshot(input.userId));
    if (!provider.chatUrl || !provider.model) {
      return { ok: false, error: "No AI provider configured for the scheduled runs." };
    }
    // 1. The task's dedicated persistent chat.
    const { conversationService } = await import("@/lib/services");
    const conversation = await conversationService.create(input.userId, input.name || "Scheduled task");
    const prompt =
      input.instructions.trim() ||
      "Run the scheduled task and report the result concisely.";
    const promptMessage = await conversationService.addMessage(conversation.id, input.userId, {
      role: "user",
      content: prompt,
    });
    // 2. Register into the sandbox registry (the daemon + watchdog arm
    //    server-side; the definition survives app close + sandbox pause).
    const taskId = `t_${nanoid(12)}`;
    const registered = await client.schedRegister({
      id: taskId,
      name: input.name || "Scheduled task",
      instructions: prompt,
      schedule: input.schedule,
      timezone: input.timezone || "UTC",
      enabled: true,
      misfire_policy: input.misfirePolicy ?? "run_missed",
      conversation_id: conversation.id,
      created_at: Date.now(),
      provider: {
        chat_url: provider.chatUrl,
        api_key: provider.apiKey,
        model: provider.model,
        fallback_models: provider.fallbackModels,
      },
    });
    const task = (registered as { task?: Record<string, unknown> }).task ?? {};
    const now = Date.now();
    const row: ScheduledTaskRow = {
      id: taskId,
      user_id: input.userId,
      conversation_id: conversation.id,
      name: input.name || "Scheduled task",
      instructions: prompt,
      schedule: JSON.stringify(input.schedule),
      timezone: input.timezone || "UTC",
      enabled: true,
      misfire_policy: input.misfirePolicy ?? "run_missed",
      has_provider: true,
      provider_model: provider.model,
      created_at: now,
      updated_at: now,
      // The task prompt is ALREADY the instructions in the registry — the
      // inbox push below must never re-send it (id-excluded, timestamp-proof).
      prompt_message_id: promptMessage.id,
      next_run_at: computeNextRun(input.schedule, input.timezone || "UTC", now),
    };
    await saveMirrorRow(row);
    void task;
    return { ok: true, task: rowToView(row), conversationId: conversation.id };
  },

  /** Update editable fields (schedule changes reset the due cursor
   *  server-side; the mirror follows). */
  async updateTask(
    userId: string,
    taskId: string,
    fields: Partial<Pick<CreateScheduledTaskInput, "name" | "instructions" | "schedule" | "timezone" | "misfirePolicy">>,
  ): Promise<ScheduledTaskView | null> {
    const db = getDB();
    const row = await db.scheduled_tasks.get(taskId);
    if (!row || row.user_id !== userId) return null;
    if (fields.schedule) {
      const validation = validateSchedule(fields.schedule);
      if (!validation.ok) return null;
    }
    const client = await schedulerClient(userId);
    if (client) {
      await client.schedUpdate(taskId, {
        ...(fields.name !== undefined ? { name: fields.name } : {}),
        ...(fields.instructions !== undefined ? { instructions: fields.instructions } : {}),
        ...(fields.schedule !== undefined ? { schedule: fields.schedule } : {}),
        ...(fields.timezone !== undefined ? { timezone: fields.timezone } : {}),
        ...(fields.misfirePolicy !== undefined ? { misfire_policy: fields.misfirePolicy } : {}),
      });
    }
    const now = Date.now();
    const updated: ScheduledTaskRow = {
      ...row,
      ...(fields.name !== undefined ? { name: fields.name } : {}),
      ...(fields.instructions !== undefined ? { instructions: fields.instructions } : {}),
      ...(fields.schedule !== undefined ? { schedule: JSON.stringify(fields.schedule) } : {}),
      ...(fields.timezone !== undefined ? { timezone: fields.timezone } : {}),
      ...(fields.misfirePolicy !== undefined ? { misfire_policy: fields.misfirePolicy } : {}),
      updated_at: now,
      next_run_at: fields.schedule
        ? computeNextRun(fields.schedule, fields.timezone ?? row.timezone, now)
        : row.next_run_at,
    };
    await saveMirrorRow(updated);
    return rowToView(updated);
  },

  async pauseTask(userId: string, taskId: string): Promise<ScheduledTaskView | null> {
    const db = getDB();
    const row = await db.scheduled_tasks.get(taskId);
    if (!row || row.user_id !== userId) return null;
    const client = await schedulerClient(userId);
    if (client) await client.schedPause(taskId);
    const updated = { ...row, enabled: false, updated_at: Date.now(), next_run_at: null };
    await saveMirrorRow(updated);
    return rowToView(updated);
  },

  /** Resume re-arms the task; the daemon's misfire policy decides what
   *  happens to anything that came due while paused. */
  async resumeTask(userId: string, taskId: string): Promise<ScheduledTaskView | null> {
    const db = getDB();
    const row = await db.scheduled_tasks.get(taskId);
    if (!row || row.user_id !== userId) return null;
    const client = await schedulerClient(userId);
    if (client) await client.schedResume(taskId);
    let schedule: ScheduleSpec = { type: "once", at: new Date().toISOString() };
    try {
      schedule = JSON.parse(row.schedule) as ScheduleSpec;
    } catch {
      // mirror corrupt — the registry is the truth; the next refresh heals it
    }
    const updated = {
      ...row,
      enabled: true,
      updated_at: Date.now(),
      next_run_at: computeNextRun(schedule, row.timezone, Date.now()),
    };
    await saveMirrorRow(updated);
    return rowToView(updated);
  },

  /** Run NOW: enqueues an immediate occurrence; the daemon reacts in ~1s
   *  (the poke file) and runs it through the SAME unified runtime. */
  async runNowTask(
    userId: string,
    taskId: string,
  ): Promise<{ ok: boolean; occurrenceId?: string; error?: string }> {
    const client = await schedulerClient(userId);
    if (!client) return { ok: false, error: "No E2B sandbox key configured." };
    const res = (await client.schedRunNow(taskId)) as {
      ok?: boolean;
      occurrenceId?: string;
      error?: string;
    };
    return res?.ok
      ? { ok: true, occurrenceId: res.occurrenceId }
      : { ok: false, error: res?.error ?? "Failed to enqueue the run." };
  },

  /** STOP a running occurrence (the PRD's Stop control): cooperative cancel
   *  through the unified controller — completed rounds are preserved and the
   *  occurrence lands as cancelled, never "failed". Pause (a task-level
   *  control) deliberately does NOT do this — paused tasks let running
   *  occurrences finish. */
  async stopRunningOccurrence(userId: string, taskId: string): Promise<boolean> {
    const client = await schedulerClient(userId);
    if (!client) return false;
    try {
      const res = await client.schedList();
      const tasks = res.tasks ?? [];
      void tasks;
      // The queue (includeQueue) carries the running occurrence's exec_id —
      // cancel it cooperatively through the unified controller: completed
      // rounds are preserved and the occurrence lands as cancelled.
      const queue = await client.schedQueue();
      const running = (queue.rows ?? []).find(
        (r) => r.task_id === taskId && r.state === "running" && typeof r.exec_id === "string",
      );
      const execId = typeof running?.exec_id === "string" ? running.exec_id : null;
      if (!execId) return false;
      await client.execCancel(execId);
      return true;
    } catch {
      return false;
    }
  },

  async deleteTask(userId: string, taskId: string): Promise<boolean> {
    const db = getDB();
    const row = await db.scheduled_tasks.get(taskId);
    if (!row || row.user_id !== userId) return false;
    const client = await schedulerClient(userId);
    if (client) await client.schedDelete(taskId);
    await db.scheduled_tasks.delete(taskId);
    return true;
  },

  /** Occurrence history (newest first) — the per-run records the PRD's
   *  execution-history requirement asks for (time, duration, state, error). */
  async history(
    userId: string,
    taskId: string,
    limit = 25,
  ): Promise<Array<Record<string, unknown>>> {
    const client = await schedulerClient(userId);
    if (!client) return [];
    try {
      const res = (await client.schedHistory(taskId, limit)) as { runs?: Array<Record<string, unknown>> };
      return res.runs ?? [];
    } catch {
      return [];
    }
  },

  /** THE TICK — the app-side scheduler heartbeat: re-arms the daemon (+
   *  watchdog + 24h window) and reports engine status. Called on app open
   *  and periodically while open; external crons drive the same endpoint
   *  when the app is closed. Idempotent + duplicate-proof by construction.
   *  Also refreshes the frontend no-touch flag: while the daemon has
   *  tasks, the pagehide auto-pause must NEVER freeze this sandbox (PRD:
   *  scheduled executions never depend on the frontend). */
  async tick(userId: string): Promise<Record<string, unknown> | null> {
    const client = await schedulerClient(userId);
    if (!client) return null;
    try {
      const result = await client.schedTick();
      await this.syncSchedActiveFlag(userId);
      return result;
    } catch {
      return null;
    }
  },

  /** Keep the unload-safe "scheduler armed" flag in step with reality: set
   *  while tasks exist (the pagehide pause skips the sandbox), cleared
   *  when none remain (idle sandboxes pause normally — state preserved). */
  async syncSchedActiveFlag(userId: string): Promise<void> {
    try {
      const tasks = await this.listTasks(userId);
      if (tasks.length > 0) {
        const client = await schedulerClient(userId);
        if (client) {
          const sandboxId = await client.getSandboxId();
          if (sandboxId) markSchedActive(sandboxId);
        }
      } else {
        for (const id of schedActiveIds()) clearSchedActive(id);
      }
    } catch {
      // best-effort — the server-side pause guard still protects
    }
  },

  /**
   * Refresh the mirrors from the sandbox registry (the authority): heals
   * drifted mirrors, updates next/last-run bookkeeping, and — when the
   * sandbox was lost and rebuilt — re-registers mirrored tasks so nothing
   * is silently dropped (registryLost recovery).
   */
  async refreshFromServer(userId: string): Promise<ScheduledTaskView[]> {
    const client = await schedulerClient(userId);
    if (!client) return [];
    try {
      const res = await client.schedList();
      const serverTasks = (res.tasks ?? []) as Array<Record<string, unknown>>;
      const db = getDB();
      const now = Date.now();
      const seen = new Set<string>();
      for (const t of serverTasks) {
        const id = String(t.id ?? "");
        if (!id) continue;
        seen.add(id);
        const existing = await db.scheduled_tasks.get(id);
        const scheduleRaw = t.schedule;
        const schedule =
          typeof scheduleRaw === "object" && scheduleRaw !== null
            ? JSON.stringify(scheduleRaw)
            : String(scheduleRaw ?? "{}");
        const row: ScheduledTaskRow = {
          id,
          user_id: userId,
          conversation_id: String(t.conversation_id ?? existing?.conversation_id ?? ""),
          name: String(t.name ?? existing?.name ?? "Scheduled task"),
          instructions: String(t.instructions ?? existing?.instructions ?? ""),
          schedule,
          timezone: String(t.timezone ?? existing?.timezone ?? "UTC"),
          enabled: t.enabled === true,
          misfire_policy: t.misfire_policy === "skip" ? "skip" : "run_missed",
          has_provider: t.has_provider === true,
          provider_model: (t.provider_model as string | null) ?? null,
          created_at: existing?.created_at ?? now,
          updated_at: now,
          next_run_at: typeof t.next_run_at === "number" ? t.next_run_at : null,
          last_run_at: typeof t.last_run_at === "number" ? t.last_run_at : null,
          last_run_state: typeof t.last_run_state === "string" ? t.last_run_state : null,
          last_occurrence_id:
            typeof t.last_occurrence_id === "string" ? t.last_occurrence_id : null,
          last_inbox_at: existing?.last_inbox_at,
        };
        await saveMirrorRow(row);
      }
      // Re-register mirrors the sandbox no longer knows (a rebuilt sandbox):
      // the definitions live on in Dexie — the PRD's lost-sandbox recovery.
      const mirrors = await db.scheduled_tasks.where("user_id").equals(userId).toArray();
      for (const m of mirrors) {
        if (seen.has(m.id)) continue;
        let schedule: Record<string, unknown> = {};
        try {
          schedule = JSON.parse(m.schedule) as Record<string, unknown>;
        } catch {
          continue;
        }
        try {
          await client.schedRegister({
            id: m.id,
            name: m.name,
            instructions: m.instructions,
            schedule,
            timezone: m.timezone,
            enabled: m.enabled,
            misfire_policy: m.misfire_policy,
            conversation_id: m.conversation_id,
            created_at: m.created_at,
          });
          await saveMirrorRow({ ...m, updated_at: now });
        } catch {
          // best-effort — the next refresh retries
        }
      }
      return this.listTasks(userId);
    } catch {
      return [];
    }
  },

  /**
   * SYNC ONE TASK'S CHAT — the two-way bridge between the conversation the
   * user sees and the task's persistent sandbox chat:
   *   · PUSH: user messages typed into the task chat since the last sync
   *     are queued to the sandbox inbox (merged into the task's context by
   *     the daemon before the next occurrence);
   *   · PULL: finished occurrences land as idempotent assistant messages
   *     (occurrence_id ride-along = dedupe key — repeated syncs never
   *     duplicate).
   */
  async syncTaskChat(userId: string, taskId: string): Promise<number> {
    const db = getDB();
    const row = await db.scheduled_tasks.get(taskId);
    if (!row || !row.conversation_id) return 0;
    const client = await schedulerClient(userId);
    if (!client) return 0;
    let landed = 0;
    try {
      // ── PUSH the inbox ──────────────────────────────────────────────────
      const { conversationService } = await import("@/lib/services");
      const messages = await conversationService.getMessages(row.conversation_id, userId);
      const since = row.last_inbox_at ?? 0;
      const unsent = messages.filter((m) => {
        if (m.role !== "user") return false;
        // The task prompt is the instructions themselves — never re-pushed
        // (id-exclusion: timestamp equality is not a reliable boundary).
        if (m.id === row.prompt_message_id) return false;
        const ts = Date.parse(String(m.created_at));
        return Number.isFinite(ts) && ts > since;
      });
      if (unsent.length > 0) {
        const latest = Date.parse(String(unsent[unsent.length - 1]!.created_at));
        await client.schedInbox(
          taskId,
          unsent.map((m) => ({
            client_id: m.id,
            content: m.content,
            ts: Date.parse(String(m.created_at)),
          })),
        );
        await saveMirrorRow({ ...row, last_inbox_at: latest, updated_at: Date.now() });
      }
      // ── PULL the finished occurrences ──────────────────────────────────
      const history = (await client.schedHistory(taskId, 50)).runs ?? [];
      const known = new Set<string>();
      const existing = await db.messages
        .where("conversation_id")
        .equals(row.conversation_id)
        .toArray();
      for (const m of existing) {
        const occ = (m as { occurrence_id?: string | null }).occurrence_id;
        if (occ) known.add(occ);
      }
      const terminalStates = new Set(["completed", "failed", "cancelled"]);
      const fresh = history.filter(
        (h) =>
          typeof h.occurrence_id === "string" &&
          !known.has(h.occurrence_id as string) &&
          terminalStates.has(String(h.state)) &&
          (h.trigger === "schedule" || h.trigger === "misfire" || h.trigger === "run_now"),
      );
      fresh.sort((a, b) => Number(a.scheduled_for ?? 0) - Number(b.scheduled_for ?? 0));
      for (const h of fresh) {
        const occId = String(h.occurrence_id);
        const state = String(h.state ?? "completed");
        const failed = state === "failed";
        const content =
          String(h.final_text ?? "").trim() ||
          (failed
            ? `The scheduled run failed: ${String(h.error ?? "no error was recorded")}`
            : state === "cancelled"
              ? "The scheduled run was cancelled (completed steps are preserved)."
              : "(the scheduled run finished without a final message)");
        try {
          const saved = await conversationService.addMessage(row.conversation_id, userId, {
            role: "assistant",
            content,
            generation: {
              startedAt: Number(h.started_at ?? h.scheduled_for ?? Date.now()),
              completedAt: Number(h.finished_at ?? Date.now()),
              durationMs: Number(h.duration_ms ?? 0),
              failed,
            },
          });
          // The dedupe key rides along on the row (Dexie stores it even
          // though addMessage does not know about it).
          await db.messages.update(saved.id, {
            occurrence_id: occId,
            scheduled: {
              occurrence_id: occId,
              task_id: taskId,
              task_name: row.name,
              trigger: String(h.trigger ?? "schedule"),
              scheduled_for: Number(h.scheduled_for ?? 0),
              state,
              tool_count: Number(h.tool_count ?? 0),
            },
          } as never);
          landed++;
        } catch {
          // best-effort — the next sync retries this occurrence
        }
      }
      if (landed > 0) {
        const { notifyConversationsChanged } = await import("@/lib/chat-events");
        notifyConversationsChanged();
      }
    } catch {
      // best-effort
    }
    return landed;
  },

  /** Sync every task (the providers heartbeat's worker). */
  async syncTaskChats(userId: string): Promise<number> {
    let landed = 0;
    const tasks = await this.listTasks(userId);
    for (const t of tasks) {
      landed += await this.syncTaskChat(userId, t.id);
    }
    return landed;
  },
};
