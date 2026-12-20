// ============================================================================
// SCHED DAEMON — the server-authoritative scheduled-task engine.
//
// Task 41 (Unified Execution PRD §5). The previous system was Linux cron
// inside the sandbox running BARE scripts — no agent turns, no persistence,
// no timezone handling, results invisible in the UI, and every schedule
// silently vanished at the sandbox's 24h TTL. This daemon replaces it with a
// durable scheduler that runs 24/7 INSIDE the E2B sandbox (the only always-on
// per-user compute this BYOK app has — see the worklog Task 41 diagnosis):
//
//   • REGISTRY-driven: task definitions (schedule spec + IANA timezone +
//     misfire policy + the provider snapshot the occurrence runs with) live
//     at .onyx/sched/registry.json — covered by the /home/user sandbox
//     backup and mirrored to the client (Dexie) so nothing is lost at TTL.
//   • DUE-TIME ENGINE: every tick computes due occurrences with
//     timezone-aware math (zoneinfo + explicit DST handling) — "daily 09:00"
//     means 09:00 in the task's timezone, not UTC drift.
//   • DURABLE QUEUE + ATOMIC CLAIMING: occurrences are journaled in
//     queue.jsonl with DETERMINISTIC ids (occ_<taskId>_<dueAtMs>) and claimed
//     under an flock — a restarted daemon or a duplicate tick can never
//     double-execute an occurrence (PRD: "never accidentally execute twice").
//   • LEASES + HEARTBEATS: a claimed occurrence carries a lease; the daemon
//     heartbeats; the exec's meta.json carries the runner's own heartbeat.
//     A dead runner is detected (stale heartbeat + /proc miss) and retried
//     with a bounded attempt budget — recovery, never a blind rerun.
//   • MISFIRE RECOVERY: occurrences that came due while nobody was watching
//     (paused sandbox, dead daemon, TTL rebuild) are enqueued per the task's
//     misfire policy — run_missed executes the LATEST missed occurrence (one
//     catch-up, never a flood), skip records them as skipped.
//   • UNIFIED RUNTIME: every occurrence executes through THE SAME
//     headless_runner.py (v8) as a background turn — its own exec dir, its
//     own event log, cooperative cancellation, terminal result record.
//   • TASK CHAT CONTINUITY: each task owns a persistent conversation file
//     (.onyx/sched/tasks/<taskId>/chat.json) that grows per occurrence and
//     absorbs user messages queued from the app (.onyx/sched/inbox/) — a
//     scheduled task IS a normal chat, not a disconnected mock task.
//   • WATCHDOG: a single crontab line (idempotent) restarts the daemon if it
//     dies; the existing sandbox pause/rotation guards already refuse to
//     pause sandboxes with cron entries — a scheduling sandbox stays alive.
//
// The Next API layer (src/app/api/sandbox/route.ts, sched_* actions) talks to
// this daemon's files — the app being closed changes nothing: the daemon
// keeps firing on E2B's cloud for the armed sandbox window.
// ============================================================================

/** Bump when the daemon script changes (deploy rewrites on mismatch). */
export const SCHED_DAEMON_VERSION = 1;

import type { Sandbox } from "@e2b/code-interpreter";
import { buildDetachedSpawnCommand } from "@/lib/e2b/detached-spawn";

export const SCHED_DIR = "/home/user/.onyx/sched";
export const SCHED_DAEMON_PATH = `${SCHED_DIR}/sched_daemon.py`;
export const SCHED_DAEMON_VERSION_PATH = `${SCHED_DIR}/daemon-version`;
export const SCHED_REGISTRY_PATH = `${SCHED_DIR}/registry.json`;
/** pgrep pattern for the daemon process (bracket trick). The server-side
 *  pause guard probes this alongside the runner pattern: a sandbox hosting
 *  armed schedules must keep firing while the app is closed. */
export const SCHED_PGREP_PATTERN = "[s]ched_daemon.py";

export const SCHED_QUEUE_PATH = `${SCHED_DIR}/queue.jsonl`;
export const SCHED_HISTORY_PATH = `${SCHED_DIR}/history.jsonl`;
export const SCHED_HEARTBEAT_PATH = `${SCHED_DIR}/daemon.heartbeat`;
export const SCHED_LOCK_PATH = `${SCHED_DIR}/daemon.lock`;
export const SCHED_WATCHDOG_PATH = `${SCHED_DIR}/watchdog.sh`;
export const SCHED_TASKS_DIR = `${SCHED_DIR}/tasks`;
export const SCHED_INBOX_DIR = `${SCHED_DIR}/inbox`;

/** pgrep pattern for the daemon process (bracket trick). */
export const SCHED_DAEMON_PGREP_PATTERN = "[s]ched_daemon.py";

export const SCHED_DAEMON_PY = String.raw`#!/usr/bin/env python3
# ============================================================================
# OnyxAgent scheduled-task engine — runs INSIDE the E2B sandbox as a detached
# (nohup) process, started by /api/sandbox's sched actions and revived by a
# one-line cron watchdog. STDLIB ONLY.
#
# State (all under /home/user/.onyx/sched/, all covered by the /home/user
# sandbox backup):
#   registry.json     task definitions  {tasks: [{id, name, instructions,
#                     schedule{type,...}, timezone, enabled, misfire_policy,
#                     provider{chat_url,api_key,model,fallback_models},
#                     max_attempts, last_due_at, ...}]}
#   queue.jsonl       append-only occurrence journal
#                     {occurrence_id, task_id, trigger, scheduled_for, state,
#                      claimed_at, lease_expires_at, attempts, exec_id, ...}
#   history.jsonl     append-only terminal occurrence records
#   tasks/<id>/chat.json  the task's persistent conversation
#   inbox/<id>.jsonl  user messages queued from the app
#
# LOOP (every 15s): heartbeat → enqueue due occurrences (deterministic ids,
# duplicate-proof) → claim pending under flock → spawn the unified runner →
# monitor leases (stale heartbeat + dead pid → bounded retry) → finalize
# terminals into history + the task chat.
# ============================================================================

import fcntl
import glob
import json
import os
import subprocess
import sys
import time
import traceback
from datetime import datetime, timedelta, timezone as dt_timezone

try:
    from zoneinfo import ZoneInfo
except Exception:  # pragma: no cover — extremely lean images
    ZoneInfo = None

HOME = "/home/user"
SCHED = HOME + "/.onyx/sched"
REGISTRY_PATH = SCHED + "/registry.json"
QUEUE_PATH = SCHED + "/queue.jsonl"
HISTORY_PATH = SCHED + "/history.jsonl"
HEARTBEAT_PATH = SCHED + "/daemon.heartbeat"
LOCK_PATH = SCHED + "/daemon.lock"
TASKS_DIR = SCHED + "/tasks"
INBOX_DIR = SCHED + "/inbox"
RUNNER_PATH = HOME + "/headless_runner.py"
EXEC_ROOT = HOME + "/.onyx/exec"

TICK_SECONDS = 15
LEASE_GRACE_MS = 5 * 60 * 1000        # stale heartbeat + dead pid → reclaim

# ── CHAT-EXECUTION MONITOR (the execution-queue PRD): the same daemon that
# drives scheduled occurrences also watches CHAT executions (exec_type ==
# background): crash recovery with round-checkpoint retry, execution
# timeouts, stuck detection, dead-lettering and the queued-job spawn under
# the concurrency caps. All evidence-based (heartbeat + /proc), never
# assumption-based. ──────────────────────────────────────────────────────
# NEVER AUTO-STOP AI WORK (user directive 2026-12-17: "sandbox reset can
# never auto stop ai working, even if things run in the E2B sandbox"):
# EXEC_TIMEOUT_MS 0 (default) = NO hard runtime cap — agency-scale jobs
# (renders, crawls, training) run as long as they need. Set the env to a
# positive ms value only if you explicitly want a cap. EXEC_STUCK_MS stays
# as the wedge valve (a runner whose heartbeat AND output froze while its
# pid lingers), now far more patient at 3h.
EXEC_TIMEOUT_MS = int(os.environ.get("ONYX_EXEC_TIMEOUT_MS", 0))
EXEC_STUCK_MS = int(os.environ.get("ONYX_EXEC_STUCK_MS", 3 * 60 * 60 * 1000))
EXEC_MAX_ATTEMPTS = int(os.environ.get("ONYX_EXEC_MAX_ATTEMPTS", 2))
CHAT_CAP_PER_USER = int(os.environ.get("ONYX_CHAT_CAP_PER_USER", 3))
CHAT_CAP_GLOBAL = int(os.environ.get("ONYX_CHAT_CAP_GLOBAL", 6))
RETRY_BACKOFF_S = 60                   # attempts × 60s before a retry re-arms
MAX_ATTEMPTS_DEFAULT = 2
MISFIRE_SKIP = "skip"
CHAT_TAIL_MESSAGES = 30               # context budget per occurrence
DAEMON_ID = "sd_" + os.urandom(6).hex()


def now_ms():
    return int(time.time() * 1000)


def log(msg):
    try:
        with open(SCHED + "/daemon.log", "a", encoding="utf-8") as f:
            stamp = datetime.now(dt_timezone.utc).isoformat(timespec="seconds")
            f.write("[%s] %s\n" % (stamp, msg))
    except Exception:
        pass


def read_json(path, default):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def write_json_atomic(path, obj):
    """Atomic write (tmp + rename) — a crash mid-write never corrupts the
    registry."""
    tmp = path + ".tmp"
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(json.dumps(obj, ensure_ascii=False, indent=1))
    os.replace(tmp, path)


def read_journal(path):
    """Torn-line-tolerant journal read: a crash mid-append leaves a partial
    final line — it is ignored, never advanced past."""
    rows = []
    if not os.path.exists(path):
        return rows
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except Exception:
                continue
    return rows


def append_journal(path, row):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps(row, ensure_ascii=False) + "\n")
        f.flush()


# ---------------------------------------------------------------------------
# Timezone-aware due-time computation (THE scheduler clock). "Daily 09:00"
# means 09:00 in the TASK'S timezone, including across DST transitions:
#   • non-existent local times (spring forward) shift forward an hour
#     until the wall clock exists again;
#   • ambiguous local times (fall back) resolve to the first (earlier)
#     instant — the same choice POSIX cron makes.
# A missing/unusable zoneinfo falls back with a loud task error — never a
# silent wrong-timezone run.
# ---------------------------------------------------------------------------

def tz_or_none(name):
    if not name or str(name).upper() in ("UTC", "Z", "Etc/UTC"):
        return dt_timezone.utc
    if ZoneInfo is None:
        return None
    try:
        return ZoneInfo(str(name))
    except Exception:
        return None


def local_wall(naive, tz):
    """Build an aware datetime from naive local parts; validate by
    round-trip — a non-existent local time (2:30 during spring-forward)
    round-trips to a DIFFERENT wall clock and is rejected."""
    aware = naive.replace(tzinfo=tz, fold=0)
    back = aware.astimezone(dt_timezone.utc).astimezone(tz)
    if (back.year, back.month, back.day, back.hour, back.minute) != \
       (naive.year, naive.month, naive.day, naive.hour, naive.minute):
        return None
    return aware


def parse_hhmm(value):
    try:
        parts = str(value).split(":")
        return int(parts[0]), int(parts[1])
    except Exception:
        return None


def expand_cron_field(field, lo, hi):
    """Standard cron field → the set of integers it matches. Supports *,
    lists (a,b), ranges (a-b) and steps (*/n, a-b/n)."""
    out = set()
    for part in str(field).split(","):
        step = 1
        if "/" in part:
            part, step_s = part.split("/", 1)
            try:
                step = int(step_s)
            except Exception:
                return None
            if step < 1:
                return None
        if part == "*":
            a, b = lo, hi
        elif "-" in part:
            a_s, b_s = part.split("-", 1)
            try:
                a, b = int(a_s), int(b_s)
            except Exception:
                return None
        else:
            try:
                a = b = int(part)
            except Exception:
                return None
        if a < lo or b > hi or a > b:
            return None
        out.update(range(a, b + 1, step))
    return out


def cron_next(expr, tz, after_utc):
    """Next time a 5-field cron expression fires, in the task's timezone,
    strictly after after_utc. Minute-by-minute walk (bounded to 366 days) —
    simple, and provably identical to the TS preview for the supported
    subset (*, lists, ranges, steps)."""
    fields = str(expr).split()
    if len(fields) != 5:
        return None
    minutes = expand_cron_field(fields[0], 0, 59)
    hours = expand_cron_field(fields[1], 0, 23)
    days = expand_cron_field(fields[2], 1, 31)
    months = expand_cron_field(fields[3], 1, 12)
    dows = expand_cron_field(fields[4], 0, 7)  # cron: 0=Sunday; 7 also Sunday
    if None in (minutes, hours, days, months, dows):
        return None
    dows = {d % 7 for d in dows}

    candidate = after_utc.astimezone(tz).replace(second=0, microsecond=0) \
        + timedelta(minutes=1)
    limit = candidate + timedelta(days=366)
    while candidate < limit:
        # python weekday(): Monday=0…Sunday=6 → cron dow: Sunday=0…Saturday=6
        cron_dow = (candidate.weekday() + 1) % 7
        if (candidate.minute in minutes and candidate.hour in hours
                and candidate.day in days and candidate.month in months
                and cron_dow in dows):
            return candidate
        candidate += timedelta(minutes=1)
    return None


def next_due_ms(task, after_ms):
    """(due_ms | None, problem | None) — the next occurrence of the task
    strictly after after_ms in the task's timezone; None when the schedule
    can never fire again (a past one-shot)."""
    tz = tz_or_none(task.get("timezone"))
    if tz is None:
        return None, "timezone_unavailable"
    sched = task.get("schedule") or {}
    stype = str(sched.get("type") or "")
    after = datetime.fromtimestamp(after_ms / 1000.0, dt_timezone.utc)
    try:
        if stype == "once":
            at = sched.get("at")
            if not at:
                return None, "missing_at"
            due = datetime.fromisoformat(str(at).replace("Z", "+00:00"))
            if due.tzinfo is None:
                return None, "once_needs_instant"
            due = due.astimezone(dt_timezone.utc)
            if due <= after:
                return None, None
            return int(due.timestamp() * 1000), None

        if stype == "interval":
            secs = int(sched.get("intervalSec") or 0)
            if secs < 60:
                return None, "interval_too_short"
            base = int(task.get("last_due_at") or 0)
            if base <= 0:
                created = task.get("created_at") or 0
                base = int(created) or (after_ms - secs * 1000)
            nxt = base
            while nxt <= after_ms:
                nxt += secs * 1000
            return nxt, None

        if stype == "cron":
            if not sched.get("expression"):
                return None, "missing_expression"
            nxt = cron_next(str(sched["expression"]), tz, after)
            return (int(nxt.timestamp() * 1000) if nxt else None), None

        hhmm = parse_hhmm(sched.get("time"))
        if not hhmm:
            return None, "missing_time"
        hour, minute = hhmm
        if stype == "weekly":
            wanted = {int(d) % 7 or 7 for d in (sched.get("weekdays") or [])
                      if str(d).isdigit()}
            if not wanted:
                return None, "missing_weekdays"
        elif stype == "monthly":
            dom = int(sched.get("dayOfMonth") or 0)
            if dom < 1 or dom > 31:
                return None, "bad_day_of_month"
        elif stype != "daily":
            return None, "unknown_schedule_type"

        # Walk local days forward from after until a candidate passes it.
        # (bounded — a monthly 31st skips months that lack a 31st, the
        # standard cron semantic; the walk is day-granular so a 366-day
        # bound covers every reachable case)
        local_after = after.astimezone(tz)
        for offset in range(0, 400):
            day = (local_after + timedelta(days=offset)) \
                .replace(hour=0, minute=0, second=0, microsecond=0)
            if stype == "daily":
                fits = True
            elif stype == "weekly":
                fits = day.isoweekday() in wanted
            else:  # monthly
                fits = day.day == dom
            if not fits:
                continue
            candidate = local_wall(day.replace(hour=hour, minute=minute), tz)
            if candidate is None:
                # DST spring-forward ate this wall time — try +1h, +2h (the
                # POSIX cron behavior: run at the shifted time)
                for shift in (1, 2):
                    candidate = local_wall(
                        day.replace(hour=hour, minute=minute) + timedelta(hours=shift), tz)
                    if candidate is not None:
                        break
            if candidate is None:
                continue
            if candidate.astimezone(dt_timezone.utc) > after:
                return int(candidate.timestamp() * 1000), None
        return None, None
    except Exception as exc:
        return None, "schedule_error: %s" % exc


# ---------------------------------------------------------------------------
# Task chat — a scheduled task is a normal persistent conversation.
# ---------------------------------------------------------------------------

def task_chat_path(task_id):
    return TASKS_DIR + "/" + task_id + "/chat.json"


def read_task_chat(task_id):
    chat = read_json(task_chat_path(task_id), None)
    if not isinstance(chat, dict) or not isinstance(chat.get("messages"), list):
        return {"messages": []}
    return chat


def merge_inbox(task):
    """Pull the app-queued user messages into the task chat (they become
    part of the conversation the next occurrence sees)."""
    task_id = task.get("id")
    inbox_path = INBOX_DIR + "/" + task_id + ".jsonl"
    if not os.path.exists(inbox_path):
        return 0
    rows = read_journal(inbox_path)
    if not rows:
        return 0
    chat = read_task_chat(task_id)
    seen_ids = {m.get("client_id") for m in chat["messages"] if m.get("client_id")}
    added = 0
    for row in rows:
        cid = row.get("client_id")
        if cid and cid in seen_ids:
            continue
        chat["messages"].append({
            "role": "user",
            "content": str(row.get("content") or ""),
            "client_id": cid,
            "ts": row.get("ts") or now_ms(),
        })
        added += 1
    if added:
        write_json_atomic(task_chat_path(task_id), chat)
    # The inbox is consumed (rows are client-dedup'd on merge; keeping them
    # would re-merge after a chat.json restore from an older backup).
    try:
        os.remove(inbox_path)
    except Exception:
        pass
    return added


def append_occurrence_to_chat(task, occ, result):
    """After a terminal occurrence: append the occurrence marker + the
    assistant's answer to the task's persistent chat — the app syncs this
    into the conversation the user sees."""
    chat = read_task_chat(task.get("id"))
    messages = chat["messages"]
    scheduled_for = int(occ.get("scheduled_for") or now_ms())
    messages.append({
        "role": "user",
        "content": "[scheduled run — %s]" % datetime.fromtimestamp(
            scheduled_for / 1000.0, dt_timezone.utc).isoformat(timespec="seconds"),
        "occurrence_id": occ.get("occurrence_id"),
        "ts": scheduled_for,
    })
    messages.append({
        "role": "assistant",
        "content": str(result.get("final_text") or ""),
        "reasoning": result.get("reasoning") or None,
        "occurrence_id": occ.get("occurrence_id"),
        "state": result.get("state"),
        "tool_count": result.get("tool_count") or 0,
        "ts": now_ms(),
    })
    # Bound the persisted conversation (context budget for the NEXT run).
    if len(messages) > CHAT_TAIL_MESSAGES * 2:
        messages[:] = messages[-(CHAT_TAIL_MESSAGES * 2):]
    write_json_atomic(task_chat_path(task.get("id")), chat)


def build_occurrence_config(task, occ):
    """The runner config for one occurrence — same shape as a background
    turn (the unified runtime), seeded from the TASK's persistent chat (+
    the inbox the app queued since the last run)."""
    merge_inbox(task)
    chat = read_task_chat(task.get("id"))
    seed = [{
        "role": "system",
        "content": (
            "You are Onyx — the agent behind a SCHEDULED TASK called \"%(name)s\".\n"
            "%(instructions)s\n\n"
            "This run was triggered automatically (a scheduled occurrence). Work "
            "autonomously: execute the task with your sandbox tools, verify the "
            "result, and produce a concise report a human will read later. The "
            "conversation below is this task's persistent history."
        ) % {"name": task.get("name") or task.get("id"),
             "instructions": task.get("instructions") or ""},
    }]
    for m in chat["messages"][-CHAT_TAIL_MESSAGES:]:
        seed.append({"role": m.get("role") or "user",
                     "content": str(m.get("content") or "")})
    provider = task.get("provider") or {}
    return {
        "run_id": "run_" + str(occ.get("occurrence_id")),
        "exec_id": str(occ.get("exec_id")),
        "exec_type": "scheduled",
        "conversation_id": task.get("conversation_id") or "",
        "task_id": task.get("id"),
        "occurrence_id": occ.get("occurrence_id"),
        "prompt": "Scheduled occurrence of \"%(name)s\" — run the task now." % {
            "name": task.get("name") or task.get("id")},
        "chat_url": provider.get("chat_url") or "",
        "api_key": provider.get("api_key") or "",
        "model": provider.get("model") or "",
        "fallback_models": provider.get("fallback_models") or [],
        "seed_messages": seed,
        "max_rounds": 400,
    }


# ---------------------------------------------------------------------------
# Occurrence lifecycle — the durable queue.
# ---------------------------------------------------------------------------

def occurrence_id_for(task_id, due_ms):
    return "occ_%s_%d" % (task_id, due_ms)


def known_occurrence_ids():
    seen = set()
    for row in read_journal(QUEUE_PATH):
        if row.get("occurrence_id"):
            seen.add(row["occurrence_id"])
    for row in read_journal(HISTORY_PATH):
        if row.get("occurrence_id"):
            seen.add(row["occurrence_id"])
    return seen


def enqueue_occurrence(task, due_ms, trigger):
    """Journal a pending occurrence. Idempotent by CONSTRUCTION: a
    deterministic id that is already journaled is a NO-OP — duplicate
    scheduler triggers, daemon restarts and overlapping ticks can never
    double-execute an occurrence."""
    occ_id = (occurrence_id_for(task.get("id"), due_ms) if trigger in ("schedule", "misfire")
              else "occ_%s_%s_%d" % (task.get("id"), trigger, now_ms()))
    if occ_id in known_occurrence_ids():
        return None
    exec_id = "sx_" + occ_id.replace("occ_", "", 1) + "_" + os.urandom(4).hex()
    row = {
        "occurrence_id": occ_id,
        "task_id": task.get("id"),
        "trigger": trigger,
        "scheduled_for": due_ms,
        "state": "pending",
        "attempts": 0,
        "created_at": now_ms(),
        "exec_id": exec_id,
    }
    append_journal(QUEUE_PATH, row)
    log("enqueued %s (task=%s trigger=%s)" % (occ_id, task.get("id"), trigger))
    return row


def runner_alive(exec_dir):
    """Observed liveness of an execution's runner: terminal result → False;
    fresh heartbeat in meta.json OR a live pid → True; anything else is no
    evidence (crash suspicion). Evidence, never an assumption."""
    result = read_json(exec_dir + "/result.json", None)
    if isinstance(result, dict):
        return False, result, "terminal_result"
    meta = read_json(exec_dir + "/meta.json", None)
    if isinstance(meta, dict):
        state = str(meta.get("state") or "")
        if state in ("completed", "failed", "cancelled"):
            return False, meta, "terminal_state"
        hb = meta.get("heartbeat_at") or 0
        pid = meta.get("runner_pid")
        if now_ms() - hb < LEASE_GRACE_MS:
            return True, meta, "heartbeat_fresh"
        if pid and os.path.exists("/proc/%s" % pid):
            return True, meta, "pid_alive"
        return False, meta, "stale_heartbeat_dead_pid"
    return False, meta, "no_evidence"


def spawn_occurrence_runner(task, occ):
    """Launch the unified runner for an occurrence (detached, its own exec
    dir). The config lands in the exec dir BEFORE launch (the runner reads
    argv[1]) so the spawn and the config write are race-free."""
    exec_id = occ["exec_id"]
    exec_dir = EXEC_ROOT + "/" + exec_id
    os.makedirs(exec_dir, exist_ok=True)
    config = build_occurrence_config(task, occ)
    cfg_path = exec_dir + "/run.json"
    with open(cfg_path, "w", encoding="utf-8") as f:
        f.write(json.dumps(config, ensure_ascii=False))
    os.chmod(cfg_path, 0o600)
    with open(exec_dir + "/meta.json", "w", encoding="utf-8") as f:
        f.write(json.dumps({
            "exec_id": exec_id, "state": "queued", "stage": "queued",
            "queued_at": now_ms(), "heartbeat_at": now_ms(),
            "runner_alive": False, "occurrence_id": occ["occurrence_id"],
            "task_id": task.get("id"), "exec_type": "scheduled",
        }, ensure_ascii=False))
    proc = subprocess.Popen(
        ["python3", RUNNER_PATH, cfg_path],
        cwd=HOME,
        stdin=subprocess.DEVNULL,
        stdout=open(exec_dir + "/runner.log", "w"),
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    return proc.pid


def mark_occurrence(occ_id, state, **fields):
    """Rewrite one journal row's state (read-all + atomic replace — journal
    safe: torn readers never see a half row)."""
    rows = read_journal(QUEUE_PATH)
    for row in rows:
        if row.get("occurrence_id") == occ_id:
            row["state"] = state
            row["updated_at"] = now_ms()
            for k, v in fields.items():
                if v is not None:
                    row[k] = v
            break
    tmp = QUEUE_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        for row in rows:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")
    os.replace(tmp, QUEUE_PATH)


def retry_or_fail(occ, error, code):
    """Bounded retry with backoff — recovery, never a blind rerun. The
    occurrence restarts through the SAME unified runtime, seeded from the
    task's persisted chat (occurrence results already appended stay in the
    chat + history — nothing user-visible is lost or re-executed)."""
    attempts = int(occ.get("attempts") or 0) + 1
    task_max = int(occ.get("max_attempts") or MAX_ATTEMPTS_DEFAULT)
    if attempts >= task_max:
        mark_occurrence(occ["occurrence_id"], "failed",
                        attempts=attempts, error=error, error_code=code)
        log("occurrence %s FAILED after %d attempt(s): %s"
            % (occ["occurrence_id"], attempts, error))
    else:
        mark_occurrence(occ["occurrence_id"], "pending",
                        attempts=attempts,
                        retry_not_before=now_ms() + attempts * RETRY_BACKOFF_S * 1000)
        log("occurrence %s retrying (attempt %d, backoff %ds)"
            % (occ["occurrence_id"], attempts, attempts * RETRY_BACKOFF_S))


def process_pending(registry):
    """Claim + launch pending occurrences. Only ONE daemon owns the flock
    (the watchdog may spawn a successor before the predecessor exits), and
    pending → running happens under this loop — the deterministic id makes
    double-enqueue impossible, state=running makes double-SPAWN impossible."""
    pending = [r for r in read_journal(QUEUE_PATH)
               if r.get("state") == "pending"
               and now_ms() >= int(r.get("retry_not_before") or 0)]
    if not pending:
        return
    if not os.path.exists(RUNNER_PATH):
        log("runner not deployed — cannot spawn %d pending occurrence(s)" % len(pending))
        return
    tasks_by_id = {t.get("id"): t for t in (registry.get("tasks") or [])}
    for occ in pending:
        task = tasks_by_id.get(occ.get("task_id"))
        if not task:
            mark_occurrence(occ["occurrence_id"], "failed",
                            error="task_removed", error_code="task_removed")
            continue
        if occ.get("trigger") in ("schedule", "misfire") and not task.get("enabled", True):
            mark_occurrence(occ["occurrence_id"], "skipped",
                            error="task_paused", error_code="task_paused")
            append_journal(HISTORY_PATH, {
                "occurrence_id": occ["occurrence_id"],
                "task_id": occ.get("task_id"),
                "trigger": occ.get("trigger"),
                "scheduled_for": occ.get("scheduled_for"),
                "exec_id": occ.get("exec_id"),
                "state": "skipped",
                "error_code": "task_paused",
                "error": "the task was paused before this occurrence started",
                "final_text": "",
            })
            log("occurrence %s skipped — task paused" % occ["occurrence_id"])
            continue
        try:
            pid = spawn_occurrence_runner(task, occ)
            mark_occurrence(occ["occurrence_id"], "running",
                            claimed_at=now_ms(),
                            lease_expires_at=now_ms() + LEASE_GRACE_MS,
                            runner_pid=pid)
            log("spawned runner for %s (pid=%s)" % (occ["occurrence_id"], pid))
        except Exception as exc:
            log("spawn failed for %s: %s" % (occ["occurrence_id"], exc))
            retry_or_fail(occ, "spawn_failed: %s" % exc, "spawn_failed")


def process_running(registry):
    """Monitor running occurrences: terminal → finalize into history + the
    task chat; dead runner (stale heartbeat + no pid) → bounded retry;
    alive → extend the lease."""
    running = [r for r in read_journal(QUEUE_PATH) if r.get("state") == "running"]
    if not running:
        return
    tasks_by_id = {t.get("id"): t for t in (registry.get("tasks") or [])}
    for occ in running:
        exec_dir = EXEC_ROOT + "/" + str(occ.get("exec_id") or "")
        alive, evidence_doc, evidence = runner_alive(exec_dir)
        if evidence == "terminal_result":
            result = evidence_doc
            task = tasks_by_id.get(occ.get("task_id"))
            if task:
                append_occurrence_to_chat(task, occ, result)
                task["last_run_at"] = occ.get("scheduled_for")
                task["last_run_state"] = result.get("state") or "completed"
                task["last_occurrence_id"] = occ["occurrence_id"]
                task["updated_at"] = now_ms()
                write_json_atomic(REGISTRY_PATH, registry)
            state = str(result.get("state") or "completed")
            append_journal(HISTORY_PATH, {
                "occurrence_id": occ["occurrence_id"],
                "task_id": occ.get("task_id"),
                "trigger": occ.get("trigger"),
                "scheduled_for": occ.get("scheduled_for"),
                "exec_id": occ.get("exec_id"),
                "started_at": occ.get("claimed_at"),
                "finished_at": now_ms(),
                "duration_ms": now_ms() - int(occ.get("claimed_at") or now_ms()),
                "state": state,
                "final_text": str(result.get("final_text") or "")[:8000],
                "error": result.get("error"),
                "error_code": result.get("error_code"),
                "tool_count": result.get("tool_count") or 0,
                "rounds": result.get("rounds") or 0,
                "model": result.get("model"),
                "attempts": int(occ.get("attempts") or 0) + 1,
            })
            mark_occurrence(occ["occurrence_id"], state)
            log("occurrence %s → %s" % (occ["occurrence_id"], state))
        elif alive:
            mark_occurrence(occ["occurrence_id"], "running",
                            lease_expires_at=now_ms() + LEASE_GRACE_MS)
        else:
            log("occurrence %s lost its runner (%s)" % (occ["occurrence_id"], evidence))
            retry_or_fail(occ, "runner_died (%s)" % evidence, "runner_died")


def collect_missed(task, due_first, now):
    """Occurrence times in (last_due_at, now] — BOUNDED by construction:
    interval grids collapse to their LATEST point in O(1) (a 60s interval
    over a month of downtime must not walk 40k steps — and the caller's
    misfire policy turns any flood into ≤1 catch-up run anyway); every other
    type walks one occurrence at a time with a hard guard (a year of
    missed dailies is 365 steps)."""
    sched = task.get("schedule") or {}
    stype = str(sched.get("type") or "")
    if stype == "interval":
        secs = int(sched.get("intervalSec") or 0)
        if secs < 60:
            return []
        base = int(task.get("last_due_at") or 0)
        if base <= 0:
            base = int(task.get("created_at") or 0) or (now - secs * 1000)
        k = (now - base) // (secs * 1000)
        latest = base + k * secs * 1000
        return [latest] if latest > base else []
    missed = []
    cursor = due_first
    while cursor is not None and cursor <= now:
        missed.append(cursor)
        if len(missed) > 5000:
            # absurd downtime (a weekly schedule for a century) — the
            # caller still enqueues/records exactly ONE latest catch-up; a
            # flood is impossible either way.
            break
        nxt, problem = next_due_ms(task, cursor)
        cursor = None if (problem is not None or nxt is None) else nxt
    return missed


def enqueue_due(registry):
    """Scan enabled tasks, compute due occurrences, journal them (dedupe by
    deterministic id), and apply the misfire policy to anything that came due
    while the daemon (or the sandbox) was down."""
    registry_changed = False
    for task in (registry.get("tasks") or []):
        if not task.get("enabled", True):
            continue
        after_ms = int(task.get("last_due_at") or 0)
        due_first, problem = next_due_ms(task, after_ms)
        if problem is not None:
            if problem != "timezone_unavailable":
                log("task %s cannot schedule: %s" % (task.get("id"), problem))
            task["next_run_at"] = None
            task["schedule_problem"] = problem
            registry_changed = True
            continue
        if due_first is None:
            task["next_run_at"] = None
            registry_changed = True
            continue
        now = now_ms()
        if due_first > now:
            if task.get("next_run_at") != due_first:
                task["next_run_at"] = due_first
                registry_changed = True
            continue
        # Due (or overdue — misfire territory). Collect what came due
        # while nobody was watching, then apply the task's misfire policy.
        missed = collect_missed(task, due_first, now)
        if not missed:
            # The flood guard truncated before a single complete step —
            # advance past now so the next tick cannot re-fire the same
            # window (duplicate-trigger protection).
            nxt_after_now, _ = next_due_ms(task, now)
            task["last_due_at"] = now
            task["next_run_at"] = nxt_after_now
            registry_changed = True
            continue
        task["last_due_at"] = missed[-1]
        task["next_run_at"] = None
        registry_changed = True
        if str(task.get("misfire_policy") or "run_missed") == MISFIRE_SKIP:
            for m in missed:
                occ_id = occurrence_id_for(task["id"], m)
                if occ_id not in known_occurrence_ids():
                    append_journal(HISTORY_PATH, {
                        "occurrence_id": occ_id,
                        "task_id": task["id"],
                        "trigger": "misfire",
                        "scheduled_for": m,
                        "state": "skipped",
                        "error_code": "misfire_skipped",
                        "error": "missed while the scheduler was unavailable",
                        "final_text": "",
                    })
            log("task %s: %d missed occurrence(s) skipped (policy)"
                % (task["id"], len(missed)))
        else:
            # run_missed: execute the LATEST missed occurrence once — a week
            # of downtime recovers with ONE catch-up run, never a flood.
            enqueue_occurrence(task, missed[-1], "misfire")
            log("task %s: recovered the latest of %d missed occurrence(s)"
                % (task["id"], len(missed)))
    if registry_changed:
        write_json_atomic(REGISTRY_PATH, registry)


def interruptible_sleep(seconds):
    """Sleep that wakes EARLY when poked (run-now / any sched_* action drops
    a .poke file next to the queue — a run-now reacts in ~1s instead of the
    full tick)."""
    for _ in range(int(seconds)):
        time.sleep(1)
        try:
            if os.path.exists(QUEUE_PATH + ".poke"):
                os.remove(QUEUE_PATH + ".poke")
                return
        except Exception:
            pass


def chat_exec_entries():
    """(dir, meta) for every CHAT execution on this sandbox."""
    out = []
    for path in glob.glob(EXEC_ROOT + "/*/meta.json"):
        m = read_json(path, None)
        if isinstance(m, dict) and m.get("exec_type") == "background":
            out.append((os.path.dirname(path), m))
    return out


def chat_live_counts():
    """Live chat executions per user + globally (starting/running only)."""
    per_user = {}
    total = 0
    for _, m in chat_exec_entries():
        if m.get("state") in ("starting", "running"):
            total += 1
            uid = str(m.get("user_id") or "?")
            per_user[uid] = per_user.get(uid, 0) + 1
    return per_user, total


def write_exec_meta(exec_dir, **fields):
    """Merge fields into an execution's meta (read-modify-write)."""
    meta = read_json(exec_dir + "/meta.json", {}) or {}
    meta.update(fields)
    meta["updated_at"] = now_ms()
    write_json_atomic(exec_dir + "/meta.json", meta)


def spawn_chat_exec(exec_dir, meta, checkpoint):
    """(Re)launch a chat execution's runner, detached, under its own exec
    dir. checkpoint=True → CHECKPOINT RECOVERY: the respawn seeds the
    COMPLETED rounds from the execution's own history.json (nothing
    user-visible re-runs). Returns the pid."""
    cfg = read_json(exec_dir + "/run.json", None) or {}
    argv_path = exec_dir + "/run.json"
    if checkpoint:
        hist = read_json(exec_dir + "/history.json", None)
        if isinstance(hist, list) and hist:
            cfg = dict(cfg)
            cfg["seed_messages"] = hist
            argv_path = exec_dir + "/run.retry.json"
            with open(argv_path, "w", encoding="utf-8") as f:
                f.write(json.dumps(cfg, ensure_ascii=False))
            os.chmod(argv_path, 0o600)
    proc = subprocess.Popen(
        ["python3", RUNNER_PATH, argv_path],
        cwd=HOME,
        stdin=subprocess.DEVNULL,
        stdout=open(exec_dir + "/runner.log", "a"),
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    return proc.pid


def dead_letter(exec_dir, meta, error, code):
    """Terminal failure with an accurate reason — never a silent stall."""
    write_json_atomic(exec_dir + "/result.json", {
        "exec_id": meta.get("exec_id"),
        "run_id": meta.get("run_id"),
        "state": "failed",
        "final_text": "",
        "error": error,
        "error_code": code,
        "completed_at": now_ms(),
        "duration_ms": now_ms() - int(meta.get("created_at") or now_ms()),
        "tool_count": int(meta.get("last_event_seq") or 0),
    })
    write_exec_meta(exec_dir, state="failed", stage=code, error=error,
                    error_code=code, runner_alive=False)


def monitor_chat_execs():
    """The CHAT-execution monitor — one daemon pass:
    1. QUEUED (capped at dispatch) → spawn when a slot frees.
    2. RUNNING + crash evidence (stale heartbeat + dead pid, no result) →
       bounded CHECKPOINT retry (seed from history.json), then dead-letter.
    3. RUNNING + wall-clock over EXEC_TIMEOUT_MS → cooperative cancel, then
       dead-letter if the runner never notices.
    4. RUNNING + alive but WEDGED (no event progress for EXEC_STUCK_MS) →
       cooperative cancel, escalate to force after another grace window."""
    entries = chat_exec_entries()
    if not entries:
        return
    per_user, total = chat_live_counts()

    for exec_dir, meta in entries:
        state = str(meta.get("state") or "")
        exec_id = str(meta.get("exec_id") or os.path.basename(exec_dir))

        # 1. QUEUED → spawn under the caps (never above them).
        if state == "queued":
            uid = str(meta.get("user_id") or "?")
            if (per_user.get(uid, 0) >= CHAT_CAP_PER_USER
                    or total >= CHAT_CAP_GLOBAL):
                continue
            try:
                pid = spawn_chat_exec(exec_dir, meta, checkpoint=False)
                per_user[uid] = per_user.get(uid, 0) + 1
                total += 1
                write_exec_meta(exec_dir, state="starting", stage="queued_spawn",
                                runner_pid=pid, runner_alive=True, spawned_at=now_ms())
                log("monitor: spawned queued exec %s (pid=%s)" % (exec_id, pid))
            except Exception as exc:
                log("monitor: queued spawn failed for %s: %s" % (exec_id, exc))
            continue

        if state not in ("running", "starting"):
            continue

        # 2. CRASH RECOVERY — evidence first (stale heartbeat + dead pid +
        # no result), then bounded retry from the round checkpoint.
        alive, evidence_doc, evidence = runner_alive(exec_dir)
        if evidence == "stale_heartbeat_dead_pid":
            age = now_ms() - int(meta.get("created_at") or now_ms())
            if age < LEASE_GRACE_MS:
                continue  # too young to judge — let it start
            attempts = int(meta.get("attempts") or 0) + 1
            if attempts > EXEC_MAX_ATTEMPTS:
                dead_letter(exec_dir, meta,
                            "runner crashed after %d attempt(s) (stale heartbeat, dead pid)"
                            % attempts, "runner_crash")
                log("monitor: exec %s DEAD-LETTERED (crash, %d attempts)" % (exec_id, attempts))
                continue
            try:
                pid = spawn_chat_exec(exec_dir, meta, checkpoint=True)
                write_exec_meta(exec_dir, state="running", stage="crash_retry",
                                attempts=attempts, runner_pid=pid, runner_alive=True,
                                retried_at=now_ms())
                log("monitor: exec %s CRASHED — checkpoint retry %d/%d (pid=%s)"
                    % (exec_id, attempts, EXEC_MAX_ATTEMPTS, pid))
            except Exception as exc:
                dead_letter(exec_dir, meta, "recovery spawn failed: %s" % exc,
                            "recovery_failed")
            continue

        # 3. EXECUTION TIMEOUT — running far too long for one turn.
        started = int((meta.get("state_ts") or {}).get("running")
                      or meta.get("created_at") or now_ms())
        if EXEC_TIMEOUT_MS > 0 and now_ms() - started > EXEC_TIMEOUT_MS:
            cancel_path = exec_dir + "/cancel"  # the runner watches <dir>/cancel (the old ".flag" name was invisible to it)
            if not os.path.exists(cancel_path):
                try:
                    open(cancel_path, "w").close()
                    log("monitor: exec %s over execution timeout — cooperative cancel"
                        % exec_id)
                except Exception:
                    pass
            elif now_ms() - int(meta.get("updated_at") or 0) > 10 * 60 * 1000:
                # The cancel flag has been ignored for 10 minutes — force.
                pid = meta.get("runner_pid")
                if pid:
                    try:
                        os.kill(int(pid), 9)
                    except Exception:
                        pass
                dead_letter(exec_dir, meta,
                            "execution exceeded the timeout and ignored cancellation",
                            "execution_timeout")
            continue

        # 4. STUCK / DEADLOCK — alive but making no progress for EXEC_STUCK_MS
        #    (same event seq + same round): cooperative cancel, then force.
        if alive and evidence == "heartbeat_fresh":
            last_move = int(meta.get("updated_at") or meta.get("heartbeat_at") or 0)
            seq_now = int(meta.get("last_event_seq") or 0)
            seq_seen = int(meta.get("stuck_event_seq") or -1)
            if seq_now == seq_seen:
                if now_ms() - last_move > EXEC_STUCK_MS:
                    cancel_path = exec_dir + "/cancel"  # the runner watches <dir>/cancel (the old ".flag" name was invisible to it)
                    if not os.path.exists(cancel_path):
                        try:
                            open(cancel_path, "w").close()
                            write_exec_meta(exec_dir, stage="stuck_cancel",
                                            stuck_event_seq=seq_now)
                            log("monitor: exec %s appears STUCK (no progress %.0f min) — cancel"
                                % (exec_id, EXEC_STUCK_MS / 60000.0))
                        except Exception:
                            pass
                    elif now_ms() - int(meta.get("updated_at") or 0) > 10 * 60 * 1000:
                        pid = meta.get("runner_pid")
                        if pid:
                            try:
                                os.kill(int(pid), 9)
                            except Exception:
                                pass
                        dead_letter(exec_dir, meta,
                                     "execution stopped making progress and ignored cancellation",
                                     "stuck")
            else:
                write_exec_meta(exec_dir, stuck_event_seq=seq_now)


def tick_loop():
    log("daemon %s starting (pid=%s)" % (DAEMON_ID, os.getpid()))
    while True:
        try:
            with open(HEARTBEAT_PATH, "w", encoding="utf-8") as f:
                f.write(str(now_ms()))
            registry = read_json(REGISTRY_PATH, None)
            if isinstance(registry, dict) and isinstance(registry.get("tasks"), list):
                enqueue_due(registry)
                process_pending(registry)
                process_running(registry)
            # CHAT-EXECUTION MONITOR: the same daemon pass also recovers,
            # times out, un-sticks and de-queues chat executions (the
            # execution-queue PRD) — one durable worker for both lanes.
            monitor_chat_execs()
        except Exception as exc:
            log("tick error: %s\n%s" % (exc, traceback.format_exc()))
        interruptible_sleep(TICK_SECONDS)


def main():
    os.makedirs(SCHED, exist_ok=True)
    os.makedirs(TASKS_DIR, exist_ok=True)
    os.makedirs(INBOX_DIR, exist_ok=True)
    # SINGLE INSTANCE — the watchdog may spawn a successor while a paused
    # predecessor still holds state; flock decides exactly one owner.
    lock = open(LOCK_PATH, "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        log("another daemon owns the lock — exiting")
        return 0
    tick_loop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
`;

// ============================================================================
// SERVER-SIDE DEPLOY GLUE (mirrors deployHeadlessRunner's version-stamp
// pattern — a matching stamp skips the rewrite).
// ============================================================================

/** The watchdog script the crontab line runs every minute: it revives the
 *  daemon when dead (heartbeat stale + no process). Self-contained so a
 *  plain `bash watchdog.sh` needs nothing else deployed. */
export const SCHED_WATCHDOG_SH = [
  "#!/bin/bash",
  "# OnyxAgent scheduler watchdog — revived by cron every minute. Idempotent:",
  "# flock inside the daemon decides the single owner; a live daemon exits fast.",
  `D="${SCHED_DIR}"`,
  `HEARTBEAT="$D/daemon.heartbeat"`,
  "NOW=$(date +%s%3N)",
  'STALE=1',
  `if [ -f "$HEARTBEAT" ]; then`,
  '  AGE=$(( NOW - $(cat "$HEARTBEAT" 2>/dev/null || echo 0) ))',
  '  [ "$AGE" -lt 60000 ] && STALE=0',
  "fi",
  `if [ "$STALE" = "1" ] && ! pgrep -f "[s]ched_daemon.py" >/dev/null 2>&1; then`,
  `  nohup python3 "$D/sched_daemon.py" >> "$D/daemon.log" 2>&1 &`,
  "fi",
  "exit 0",
].join("\n");

/** The crontab line (contains /home/user so the existing pause + rotation
 *  guards keep a scheduling sandbox alive — see the CRON GUARD in route.ts). */
export const SCHED_WATCHDOG_CRON_LINE = `* * * * * bash ${SCHED_WATCHDOG_PATH} >/dev/null 2>&1`;

/** Deploy the daemon (version-stamped) + the watchdog script. */
export async function deploySchedDaemon(sandbox: Sandbox): Promise<boolean> {
  let current: string | null = null;
  try {
    current = await sandbox.files.read(SCHED_DAEMON_VERSION_PATH, { format: "text" });
  } catch {
    // not deployed yet
  }
  const unchanged = current && current.trim() === String(SCHED_DAEMON_VERSION);
  try {
    await sandbox.files.makeDir(SCHED_DIR).catch(() => {});
    await sandbox.files.makeDir(SCHED_TASKS_DIR).catch(() => {});
    await sandbox.files.makeDir(SCHED_INBOX_DIR).catch(() => {});
    if (!unchanged) {
      await sandbox.files.write(SCHED_DAEMON_PATH, SCHED_DAEMON_PY);
      await sandbox.files.write(SCHED_DAEMON_VERSION_PATH, String(SCHED_DAEMON_VERSION));
      console.log(`[sandbox] deployed sched daemon v${SCHED_DAEMON_VERSION}`);
    }
    await sandbox.files.write(SCHED_WATCHDOG_PATH, SCHED_WATCHDOG_SH);
    return true;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to deploy the sched daemon: ${errMsg}`);
  }
}

/** Ensure the daemon is RUNNING (deploy + liveness probe + detached launch).
 *  This is what every sched_* action and the tick call — so any scheduler
 *  contact re-arms the engine (a resumed sandbox, a crashed daemon, or a
 *  fresh sandbox restored from backup all self-heal here). */
export async function ensureSchedDaemon(
  sandbox: Sandbox,
): Promise<{ running: boolean; started: boolean; heartbeatAgeMs: number | null; reason?: string }> {
  await deploySchedDaemon(sandbox);
  // Fresh 24h window — a scheduling sandbox must outlive the visit.
  try {
    await sandbox.setTimeout(24 * 60 * 60 * 1000);
  } catch {
    await sandbox.setTimeout(60 * 60 * 1000).catch(() => {});
  }
  // Watchdog (idempotent cron line — covers a daemon killed by OOM etc.)
  try {
    await sandbox.commands.run(
      `(crontab -l 2>/dev/null | grep -qF "${SCHED_WATCHDOG_PATH}" || ` +
        `(crontab -l 2>/dev/null; echo "${SCHED_WATCHDOG_CRON_LINE}") | crontab - ) 2>/dev/null; true`,
      { timeoutMs: 15_000 },
    );
  } catch {
    // best-effort — the daemon itself still ticks; cron only revives it
  }
  // Liveness: process + heartbeat age (evidence, not assumption).
  let procAlive = false;
  try {
    const probe = await sandbox.commands.run(
      `pgrep -f "${SCHED_DAEMON_PGREP_PATTERN}" >/dev/null 2>&1 && echo 1 || echo 0`,
      { timeoutMs: 15_000 },
    );
    procAlive = (probe.stdout ?? "").trim() === "1";
  } catch {
    // best-effort — treat as not alive, launch below
  }
  let heartbeatAgeMs: number | null = null;
  try {
    const hb = await sandbox.files.read(SCHED_HEARTBEAT_PATH, { format: "text" });
    const hbMs = Number.parseInt(String(hb).trim(), 10);
    if (Number.isFinite(hbMs)) heartbeatAgeMs = Date.now() - hbMs;
  } catch {
    // no heartbeat file yet
  }
  const healthy = procAlive && heartbeatAgeMs !== null && heartbeatAgeMs < 120_000;
  if (healthy) {
    return { running: true, started: false, heartbeatAgeMs };
  }
  // Launch (detached, the same Popen-style launcher as the agent runner).
  try {
    await sandbox.commands.run(
      buildDetachedSpawnCommand({
        cwd: "/home/user",
        argv: ["python3", SCHED_DAEMON_PATH],
        logPath: `${SCHED_DIR}/daemon.log`,
      }) + " && echo started",
      { cwd: "/home/user", timeoutMs: 15_000 },
    );
    console.log(`[sandbox] sched daemon launched (sandbox=${sandbox.sandboxId})`);
    return { running: true, started: true, heartbeatAgeMs: null };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return { running: false, started: false, heartbeatAgeMs, reason: `launch-failed: ${errMsg}` };
  }
}
