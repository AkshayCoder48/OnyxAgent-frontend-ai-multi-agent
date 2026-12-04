"use client";

/**
 * SCHEDULED AGENT TASKS (Task 41 — Unified Execution PRD §5) — the chat-tool
 * surface of the unified scheduled-task engine.
 *
 * The OLD system (cron inside the sandbox running bare scripts) was removed:
 * schedules lived only in the sandbox's crontab spool (not backed up, not in
 * any DB, no timezone handling), results went to a log file nothing read,
 * and every schedule silently vanished at the sandbox's 24h TTL.
 *
 * The NEW system (src/lib/e2b/sched-daemon.ts + src/lib/scheduler/):
 *   · schedule_agent_task registers a REAL agent task — a dedicated
 *     persistent chat + the schedule definition (IANA timezone, misfire
 *     policy, provider snapshot) in the durable sandbox registry;
 *   · the daemon inside the sandbox fires occurrences while the app is
 *     closed — full agent turns through the SAME unified runner as
 *     background chats (tools, workspace, reasoning), not bare scripts;
 *   · results land back into the task's chat (idempotent per occurrence);
 *   · list_scheduled_tasks shows schedule, timezone, next run + last state;
 *   · control_scheduled_task pauses/resumes/runs-now/deletes;
 *   · remove_scheduled_task is kept as a delete alias for compatibility.
 */

import { registerTool } from "./registry";
import { scheduleService } from "@/lib/scheduler/schedule-service";
import type { ScheduleSpec } from "@/lib/scheduler/schedule-spec";
import { validateSchedule, computeNextRun, describeSchedule } from "@/lib/scheduler/schedule-spec";

const NO_KEY_ERROR =
  "No E2B sandbox key configured. Add one in Settings → API Keys (or set E2B_API_KEY on the server) to use scheduled tasks.";

/** Well-known IANA timezones for the tool schema (the engine accepts ANY
 *  valid zone; these are the suggestions a model can pick from). */
const TZ_HINT =
  "IANA timezone, e.g. Asia/Kolkata, America/New_York, Europe/London, UTC. The schedule fires at the LOCAL time in this zone (DST handled).";

/** Parse the tool args into a ScheduleSpec (validateSchedule-checked by
 *  scheduleService.createTask; this gives the model a precise error). */
function parseScheduleArgs(args: Record<string, unknown>): {
  ok: boolean;
  schedule?: ScheduleSpec;
  error?: string;
} {
  const type = String(args.schedule_type ?? (args.cron_expression ? "cron" : "")).trim();
  const time = String(args.time ?? "").trim();
  switch (type) {
    case "daily":
      return { ok: true, schedule: { type: "daily", time } };
    case "weekly": {
      const weekdays = Array.isArray(args.weekdays)
        ? (args.weekdays as unknown[]).map((d) => Number(d)).filter((d) => d >= 1 && d <= 7)
        : [];
      if (!weekdays.length) {
        return { ok: false, error: "weekly schedules need weekdays (1=Mon … 7=Sun), e.g. [1, 3, 5]." };
      }
      return { ok: true, schedule: { type: "weekly", time, weekdays } };
    }
    case "monthly": {
      const dom = Number(args.day_of_month);
      if (!Number.isInteger(dom) || dom < 1 || dom > 31) {
        return { ok: false, error: "monthly schedules need day_of_month (1-31)." };
      }
      return { ok: true, schedule: { type: "monthly", time, dayOfMonth: dom } };
    }
    case "interval": {
      const minutes = Number(args.interval_minutes);
      if (!Number.isFinite(minutes) || minutes < 1) {
        return { ok: false, error: "interval schedules need interval_minutes (>= 1; minimum 1 minute)." };
      }
      return { ok: true, schedule: { type: "interval", intervalSec: Math.max(60, Math.round(minutes * 60)) } };
    }
    case "once": {
      const at = String(args.at ?? "").trim();
      if (!at) return { ok: false, error: "one-time schedules need at (ISO-8601 instant, e.g. 2026-12-25T09:00:00+05:30)." };
      return { ok: true, schedule: { type: "once", at } };
    }
    case "cron": {
      const expression = String(args.cron_expression ?? "").trim();
      return { ok: true, schedule: { type: "cron", expression } };
    }
    default:
      return {
        ok: false,
        error:
          "Choose schedule_type: daily | weekly | monthly | interval | once | cron (with the matching fields: time HH:MM, weekdays, day_of_month, interval_minutes, at, or cron_expression).",
      };
  }
}

function formatNextRun(ms: number | null | undefined): string {
  if (typeof ms !== "number") return "never";
  return new Date(ms).toLocaleString();
}

// ---------------------------------------------------------------------------
// Tool registrations
// ---------------------------------------------------------------------------

registerTool(
  "schedule_agent_task",
  `Schedule a REAL agent task — a dedicated persistent chat that runs as a full Onyx agent turn (with the sandbox tools, workspace and reasoning) on a schedule, even while the app is closed. Prefer the typed schedule forms over raw cron: daily (time), weekly (time + weekdays), monthly (time + day_of_month), interval (interval_minutes), once (at), or a 5-field cron_expression. All times fire in the task's IANA timezone (DST handled). Results land back in the task's chat with an execution-history record; the user can pause/resume/run-now/stop/edit it there.`,
  {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: 'Short human name, e.g. "Nightly site audit".',
      },
      instructions: {
        type: "string",
        description:
          "What the agent should DO each run — the task prompt. Be specific: what to check or produce, with which tools, and what the report should contain.",
      },
      schedule_type: {
        type: "string",
        enum: ["daily", "weekly", "monthly", "interval", "once", "cron"],
        description: "The schedule form. daily/weekly/monthly need time (HH:MM); weekly needs weekdays; monthly needs day_of_month; interval needs interval_minutes; once needs at; cron needs cron_expression.",
      },
      time: { type: "string", description: 'Local run time HH:MM, e.g. "09:00" (daily/weekly/monthly).' },
      weekdays: {
        type: "array",
        items: { type: "integer", minimum: 1, maximum: 7 },
        description: "ISO weekdays 1=Mon … 7=Sun, e.g. [1,3,5] (weekly).",
      },
      day_of_month: { type: "integer", minimum: 1, maximum: 31, description: "Day of month (monthly; 31 skips short months)." },
      interval_minutes: { type: "integer", minimum: 1, description: "Repeat every N minutes (interval)." },
      at: { type: "string", description: "ISO-8601 instant for a one-time run (once)." },
      cron_expression: { type: "string", description: 'Standard 5-field cron (fallback), e.g. "*/15 * * * *".' },
      timezone: { type: "string", description: TZ_HINT },
      misfire_policy: {
        type: "string",
        enum: ["run_missed", "skip"],
        description: "What happens to runs missed while the sandbox was rebuilding: run_missed (default) executes ONE catch-up run of the latest missed occurrence; skip records them as skipped.",
      },
    },
    required: ["name", "instructions", "schedule_type"],
    additionalProperties: false,
  },
  async (args, ctx) => {
    if (!ctx.userId) return { error: "No user session for scheduled tasks." };
    const name = String(args.name ?? "").trim();
    const instructions = String(args.instructions ?? "").trim();
    if (!name) return { error: "A task name is required." };
    if (!instructions) return { error: "Task instructions are required — what should the agent do each run?" };
    const parsed = parseScheduleArgs(args);
    if (!parsed.ok || !parsed.schedule) return { error: parsed.error ?? "Invalid schedule." };
    const scheduleCheck = validateSchedule(parsed.schedule);
    if (!scheduleCheck.ok) {
      return { error: `Invalid schedule (${scheduleCheck.problem}).` };
    }
    const timezone = String(args.timezone ?? "UTC").trim() || "UTC";
    const misfirePolicy = args.misfire_policy === "skip" ? "skip" : "run_missed";

    const created = await scheduleService.createTask({
      userId: ctx.userId,
      name,
      instructions,
      schedule: parsed.schedule,
      timezone,
      misfirePolicy,
    });
    if (!created.ok) return { error: created.error };

    const next = formatNextRun(created.task.nextRunAt);
    return {
      ok: true,
      task_id: created.task.id,
      conversation_id: created.conversationId,
      schedule: describeSchedule(parsed.schedule, timezone),
      timezone,
      misfire_policy: misfirePolicy,
      next_run: next,
      note:
        "The scheduled task is live. Each run is a full agent turn that keeps working while the app is closed; results land in the task's chat with an execution-history record. The user can pause/resume/run-now/stop or edit it from the Scheduled panel in that chat.",
    };
  },
  true,
  "automation",
);

registerTool(
  "list_scheduled_tasks",
  "List the user's scheduled agent tasks with their schedule, timezone, next run, last run state, and pause status.",
  {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  async (_args, ctx) => {
    if (!ctx.userId) return { error: "No user session." };
    const tasks = await scheduleService.listTasks(ctx.userId);
    if (tasks.length === 0) {
      return { ok: true, tasks: [], note: "No scheduled tasks yet — create one with schedule_agent_task." };
    }
    return {
      ok: true,
      tasks: tasks.map((t) => ({
        id: t.id,
        name: t.name,
        schedule: t.scheduleLabel,
        timezone: t.timezone,
        enabled: t.enabled,
        next_run: formatNextRun(t.nextRunAt),
        last_run: t.lastRunAt ? formatNextRun(t.lastRunAt) : null,
        last_run_state: t.lastRunState,
        chat_id: t.conversationId,
        instructions_preview: t.instructions.slice(0, 200),
      })),
    };
  },
  false,
  "automation",
);

registerTool(
  "control_scheduled_task",
  "Control a scheduled agent task: pause (no new occurrences; a running one finishes), resume, run_now (an immediate occurrence through the same engine), or delete (history preserved).",
  {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["pause", "resume", "run_now", "delete"],
        description: "The control action.",
      },
      task_id: { type: "string", description: "The task id from schedule_agent_task / list_scheduled_tasks." },
    },
    required: ["action", "task_id"],
    additionalProperties: false,
  },
  async (args, ctx) => {
    if (!ctx.userId) return { error: "No user session." };
    const action = String(args.action ?? "");
    const taskId = String(args.task_id ?? "").trim();
    if (!taskId) return { error: "task_id is required." };
    switch (action) {
      case "pause": {
        const t = await scheduleService.pauseTask(ctx.userId, taskId);
        return t
          ? { ok: true, task_id: taskId, enabled: false, note: "Paused — no new occurrences will start; a running one finishes." }
          : { error: "Task not found." };
      }
      case "resume": {
        const t = await scheduleService.resumeTask(ctx.userId, taskId);
        return t
          ? { ok: true, task_id: taskId, enabled: true, next_run: formatNextRun(t?.nextRunAt) }
          : { error: "Task not found." };
      }
      case "run_now": {
        const r = await scheduleService.runNowTask(ctx.userId, taskId);
        return r.ok
          ? { ok: true, task_id: taskId, occurrence_id: r.occurrenceId, note: "Running now — the result lands in the task's chat." }
          : { error: r.error ?? "Failed to start the run." };
      }
      case "delete": {
        const ok = await scheduleService.deleteTask(ctx.userId, taskId);
        return ok
          ? { ok: true, task_id: taskId, note: "Deleted (execution history preserved)." }
          : { error: "Task not found." };
      }
      default:
        return { error: "action must be pause | resume | run_now | delete." };
    }
  },
  true,
  "automation",
);

// Compat alias: remove_scheduled_task = control(delete). The old cron-based
// implementation is retired; the name stays so existing prompts + habits work.
registerTool(
  "remove_scheduled_task",
  "Delete a scheduled agent task (the task's chat and execution history are preserved).",
  {
    type: "object",
    properties: {
      task_id: { type: "string", description: "The task id to delete." },
    },
    required: ["task_id"],
    additionalProperties: false,
  },
  async (args, ctx) => {
    if (!ctx.userId) return { error: "No user session." };
    const taskId = String(args.task_id ?? "").trim();
    if (!taskId) return { error: "task_id is required." };
    const ok = await scheduleService.deleteTask(ctx.userId, taskId);
    return ok ? { ok: true, task_id: taskId } : { error: "Task not found (list_scheduled_tasks shows the live ids)." };
  },
  true,
  "automation",
);

// Kept for the old import surface (tests + any external references): the
// schedule preview helper the UI panel shares with the engine.
export { computeNextRun, describeSchedule, validateSchedule };
