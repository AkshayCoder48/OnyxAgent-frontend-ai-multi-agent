"use client";

/**
 * SCHEDULED TASK PANEL (Task 41 — Unified Execution PRD §9) — the in-chat
 * surface of a scheduled task. A scheduled task IS a normal chat (the PRD's
 * rule — no separate task application); this panel renders ABOVE the
 * composer of the task's conversation and shows everything the PRD asks
 * for:
 *
 *   · Next scheduled execution + the schedule configuration + timezone.
 *   · Last execution (state + time) + previous errors.
 *   · Run Now / Pause / Resume / Stop / Edit controls.
 *   · The execution history (each run: time, duration, state, error —
 *     inspecting history never affects a running execution).
 *   · A live "Onyx is working…" strip with the CURRENT execution state
 *     while an occurrence runs.
 *
 * The panel is a VIEWER/controller only — the engine (the daemon inside
 * the sandbox) owns the schedule; navigating away or closing the app
 * changes nothing (the providers heartbeat re-arms + syncs on return).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CalendarClock,
  ChevronDown,
  Loader2,
  Pause,
  Play,
  Pencil,
  Square,
  Trash2,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import { scheduleService, type ScheduledTaskView } from "@/lib/scheduler/schedule-service";
import { describeSchedule } from "@/lib/scheduler/schedule-spec";
import { useAuthStore } from "@/stores";
import { useConversationStore } from "@/stores";
import { cn } from "@/lib/utils";

/** State → the short line the "working" strip shows (PRD state names). */
function stateLabel(state: string | null | undefined): string {
  switch (state) {
    case "queued":
      return "Queued";
    case "starting":
      return "Starting";
    case "running":
      return "Running";
    case "thinking":
      return "Thinking";
    case "executing_tools":
      return "Executing tools";
    case "waiting_tool":
      return "Waiting for a tool";
    case "reconnecting":
      return "Reconnecting";
    case "recovering":
      return "Recovering";
    case "completed":
      return "Completed";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    default:
      return "Working";
  }
}

function formatTime(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  return new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

interface HistoryRow {
  occurrence_id?: string;
  state?: string;
  trigger?: string;
  scheduled_for?: number;
  started_at?: number;
  duration_ms?: number;
  error?: string | null;
  tool_count?: number;
}

export function ScheduledTaskPanel() {
  const conversationId = useConversationStore((s) => s.currentConversationId);
  const userId = useAuthStore((s) => s.user?.id);
  const [task, setTask] = useState<ScheduledTaskView | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [runningExecId, setRunningExecId] = useState<string | null>(null);
  const [runningState, setRunningState] = useState<string | null>(null);
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editName, setEditName] = useState("");
  const [editInstructions, setEditInstructions] = useState("");
  const [editTimezone, setEditTimezone] = useState("");
  const historyTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  /** Latest task presence for the gated poll interval (audit fix). */
  const taskRef = useRef<ScheduledTaskView | null>(null);
  useEffect(() => {
    taskRef.current = task;
  }, [task]);

  // ── Load + poll the task for THIS conversation ────────────────────────
  // (2026-12-21 bug-hunt) REQUEST TICKET: switching from a task chat to a
  // normal chat reset the state and fired refresh for the NEW conversation,
  // but the OLDER refresh could resolve LAST and paint the old task's
  // header + Run/Pause/Delete controls over the wrong chat. Every state
  // write is now gated on the conversation still being current.
  const refreshReqIdRef = useRef(0);
  const refresh = useCallback(async () => {
    if (!userId || !conversationId) return;
    const reqId = ++refreshReqIdRef.current;
    const view = await scheduleService.taskForConversation(userId, conversationId);
    if (reqId !== refreshReqIdRef.current) return; // superseded — drop
    setTask(view);
    if (!view) return;
    // The running-occurrence strip: the queue's running row for this task
    // (its exec_id feeds the Stop control; its state feeds the label).
    try {
      const client = await (await import("@/lib/scheduler/schedule-service")).schedulerClient(userId);
      if (client) {
        const queue = await client.schedQueue();
        if (reqId !== refreshReqIdRef.current) return; // superseded — drop
        const running = (queue.rows ?? []).find(
          (r) => r.task_id === view.id && r.state === "running",
        ) as { exec_id?: string } | undefined;
        setRunningExecId(typeof running?.exec_id === "string" ? running.exec_id : null);
        if (!running) setRunningState(null);
      }
    } catch {
      // best-effort — the panel degrades to the static view
    }
  }, [userId, conversationId]);

  useEffect(() => {
    setTask(null);
    setRunningExecId(null);
    setHistory([]);
    setShowHistory(false);
    setEditing(false);
    void refresh();
    // AUDIT FIX: the interval only queries while this conversation
    // actually HAS a task — the panel mounts above the composer in every
    // chat, and a 15s Dexie query per open chat (forever, even for
    // task === null) was pure waste. taskRef tracks presence without
    // re-running this reset effect on task updates.
    const t = setInterval(() => {
      if (taskRef.current) void refresh();
    }, 15_000);
    return () => clearInterval(t);
  }, [refresh]);

  // ── History (loaded on demand, refreshed while the panel is open) ─────
  const loadHistory = useCallback(async () => {
    if (!userId || !task) return;
    const rows = (await scheduleService.history(userId, task.id, 25)) as unknown as HistoryRow[];
    setHistory(Array.isArray(rows) ? rows : []);
  }, [userId, task]);

  useEffect(() => {
    if (showHistory && task) {
      void loadHistory();
      historyTimer.current = setInterval(() => void loadHistory(), 10_000);
      return () => {
        if (historyTimer.current) clearInterval(historyTimer.current);
      };
    }
    if (historyTimer.current) clearInterval(historyTimer.current);
    return undefined;
  }, [showHistory, loadHistory, task]);

  // ── Live state of a RUNNING occurrence (meta.state via exec_get) ───────
  useEffect(() => {
    if (!userId || !runningExecId) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const client = await (await import("@/lib/scheduler/schedule-service")).schedulerClient(userId);
        if (!client) return;
        const g = (await client.execGet(runningExecId)) as {
          meta?: { state?: string } | null;
          terminal?: boolean;
        };
        if (cancelled) return;
        setRunningState(g?.meta?.state ?? "running");
        if (g?.terminal) {
          setRunningExecId(null);
          setRunningState(null);
          void loadHistory();
          void refresh();
        }
      } catch {
        // best-effort
      }
    };
    void poll();
    const t = setInterval(() => void poll(), 4_000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [userId, runningExecId, loadHistory, refresh]);

  const lastError = useMemo(() => {
    const failed = history.find((h) => h.state === "failed");
    if (failed?.error) return String(failed.error);
    return task?.lastRunState === "failed" ? "The last run failed (see history)." : null;
  }, [history, task]);

  if (!task) return null; // not a scheduled-task chat — nothing to render

  // ── Controls ───────────────────────────────────────────────────────────
  const withBusy = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    try {
      await fn();
      await refresh();
    } catch {
      toast.error("The scheduled-task action failed");
    } finally {
      setBusy(null);
    }
  };

  const runNow = () =>
    withBusy("run", async () => {
      const res = await scheduleService.runNowTask(userId!, task.id);
      if (!res.ok) {
        toast.error(res.error ?? "Failed to start the run");
        return;
      }
      toast.success("Running now — the result lands in this chat");
      setTimeout(() => void refresh(), 1500);
    });

  const pauseResume = () =>
    withBusy(task.enabled ? "pause" : "resume", async () => {
      if (task.enabled) await scheduleService.pauseTask(userId!, task.id);
      else await scheduleService.resumeTask(userId!, task.id);
    });

  const stopRunning = () =>
    withBusy("stop", async () => {
      const ok = await scheduleService.stopRunningOccurrence(userId!, task.id);
      if (ok) toast.success("Stopping — completed work is preserved");
      else toast.error("No running occurrence found");
    });

  const saveEdit = () =>
    withBusy("save", async () => {
      await scheduleService.updateTask(userId!, task.id, {
        name: editName.trim() || task.name,
        instructions: editInstructions.trim() || task.instructions,
        timezone: editTimezone.trim() || task.timezone,
      });
      setEditing(false);
    });

  const remove = () =>
    withBusy("delete", async () => {
      await scheduleService.deleteTask(userId!, task.id);
      toast.success("Scheduled task deleted (history preserved in this chat)");
    });

  return (
    <div className="pointer-events-auto mx-auto w-full max-w-3xl px-3 pb-2">
      <div className="rounded-xl border border-border/50 bg-card/70 text-xs backdrop-blur-md">
        {/* Header row: name + schedule + controls */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2">
          <CalendarClock className="h-3.5 w-3.5 shrink-0 text-primary" />
          {editing ? (
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <input
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                placeholder="Task name"
                className="w-full rounded-md border border-border/60 bg-background/60 px-2 py-1 text-xs outline-none"
              />
              <input
                value={editTimezone}
                onChange={(e) => setEditTimezone(e.target.value)}
                placeholder="Timezone (IANA, e.g. Asia/Kolkata)"
                className="w-full rounded-md border border-border/60 bg-background/60 px-2 py-1 text-xs outline-none"
              />
              <textarea
                value={editInstructions}
                onChange={(e) => setEditInstructions(e.target.value)}
                rows={3}
                placeholder="What should the agent do each run?"
                className="w-full resize-y rounded-md border border-border/60 bg-background/60 px-2 py-1 text-xs outline-none"
              />
              <div className="flex gap-2">
                <button onClick={saveEdit} className="rounded-md bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground">
                  Save
                </button>
                <button onClick={() => setEditing(false)} className="rounded-md border border-border/60 px-2.5 py-1 text-[11px]">
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <>
              <span className="min-w-0 truncate font-medium">{task.name}</span>
              <span className="text-muted-foreground">{task.scheduleLabel}</span>
              {task.enabled ? (
                <span className="text-muted-foreground">· next {formatTime(task.nextRunAt)}</span>
              ) : (
                <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400">
                  Paused
                </span>
              )}
              <div className="ml-auto flex items-center gap-1">
                {runningExecId ? (
                  <button
                    onClick={stopRunning}
                    title="Stop the running occurrence (completed work is preserved)"
                    className="rounded-md border border-border/60 p-1 hover:bg-background/60"
                  >
                    {busy === "stop" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Square className="h-3.5 w-3.5" />}
                  </button>
                ) : (
                  <button onClick={runNow} title="Run now" className="rounded-md border border-border/60 p-1 hover:bg-background/60">
                    {busy === "run" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Zap className="h-3.5 w-3.5" />}
                  </button>
                )}
                <button
                  onClick={pauseResume}
                  title={task.enabled ? "Pause (a running occurrence finishes)" : "Resume"}
                  className="rounded-md border border-border/60 p-1 hover:bg-background/60"
                >
                  {busy === "pause" || busy === "resume" ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : task.enabled ? (
                    <Pause className="h-3.5 w-3.5" />
                  ) : (
                    <Play className="h-3.5 w-3.5" />
                  )}
                </button>
                <button
                  onClick={() => {
                    setEditName(task.name);
                    setEditInstructions(task.instructions);
                    setEditTimezone(task.timezone);
                    setEditing(true);
                  }}
                  title="Edit name / instructions / timezone"
                  className="rounded-md border border-border/60 p-1 hover:bg-background/60"
                >
                  <Pencil className="h-3.5 w-3.5" />
                </button>
                <button onClick={remove} title="Delete the task (history preserved)" className="rounded-md border border-border/60 p-1 hover:bg-background/60">
                  {busy === "delete" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                </button>
              </div>
            </>
          )}
        </div>

        {/* Working strip — the PRD's "Onyx is working..." indicator with the
            current execution state. */}
        {runningExecId && (
          <div className="flex items-center gap-2 border-t border-border/40 px-3 py-1.5 text-[11px] text-muted-foreground">
            <Loader2 className="h-3 w-3 animate-spin text-primary" />
            <span>
              Onyx is working… <span className="font-medium text-foreground">{stateLabel(runningState)}</span>
            </span>
          </div>
        )}

        {/* Last run + errors */}
        {!runningExecId && (task.lastRunAt || lastError) && (
          <div className="flex items-center gap-2 border-t border-border/40 px-3 py-1.5 text-[11px] text-muted-foreground">
            <span>
              Last run {formatTime(task.lastRunAt)}
              {task.lastRunState ? ` · ${stateLabel(task.lastRunState)}` : ""}
            </span>
            {lastError && (
              <span className="min-w-0 flex-1 truncate text-red-500 dark:text-red-400" title={lastError}>
                {lastError}
              </span>
            )}
          </div>
        )}

        {/* History (collapsed by default — inspecting it never affects a
            running execution; the records are read-only). */}
        <button
          onClick={() => setShowHistory((v) => !v)}
          className="flex w-full items-center gap-1.5 border-t border-border/40 px-3 py-1.5 text-[11px] text-muted-foreground hover:bg-background/40"
        >
          <ChevronDown className={cn("h-3 w-3 transition-transform", showHistory && "rotate-180")} />
          Execution history
        </button>
        {showHistory && (
          <div className="max-h-40 overflow-y-auto border-t border-border/40">
            {history.length === 0 ? (
              <div className="px-3 py-2 text-[11px] text-muted-foreground">No runs recorded yet.</div>
            ) : (
              history.map((h, i) => (
                <div
                  key={String(h.occurrence_id ?? i)}
                  className="flex items-center gap-2 px-3 py-1.5 text-[11px] odd:bg-background/20"
                >
                  <span
                    className={cn(
                      "rounded px-1.5 py-0.5 text-[10px] font-medium",
                      h.state === "completed" && "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
                      h.state === "failed" && "bg-red-500/15 text-red-600 dark:text-red-400",
                      h.state === "cancelled" && "bg-zinc-500/15 text-zinc-500",
                      h.state === "skipped" && "bg-zinc-500/15 text-zinc-500",
                    )}
                  >
                    {stateLabel(h.state)}
                  </span>
                  <span className="text-muted-foreground">{formatTime(h.started_at ?? h.scheduled_for)}</span>
                  {typeof h.duration_ms === "number" && h.duration_ms > 0 && (
                    <span className="text-muted-foreground">· {Math.round(h.duration_ms / 1000)}s</span>
                  )}
                  {typeof h.tool_count === "number" && h.tool_count > 0 && (
                    <span className="text-muted-foreground">· {h.tool_count} tools</span>
                  )}
                  {h.state === "failed" && h.error ? (
                    <span className="min-w-0 flex-1 truncate text-red-500 dark:text-red-400" title={String(h.error)}>
                      {String(h.error)}
                    </span>
                  ) : null}
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export { describeSchedule };
