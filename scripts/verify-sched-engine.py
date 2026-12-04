#!/usr/bin/env python3
"""Task 41 — extract sched_daemon.py from sched-daemon.ts and behaviorally
test the due-time engine + queue mechanics against a fake HOME."""
import json
import os
import re
import sys
import tempfile
from datetime import datetime, timezone

SRC = "src/lib/e2b/sched-daemon.ts"
OUT = "/tmp/sched_daemon.py"

raw = open(SRC).read()
m = re.search(r"SCHED_DAEMON_PY = String\.raw`([\s\S]*?)`;\s*\n", raw, re.S)
assert m, "daemon python not found in sched-daemon.ts"
open(OUT, "w").write(m.group(1))
import py_compile
py_compile.compile(OUT, doraise=True)
print("extracted + compiled OK")

sys.path.insert(0, "/tmp")
import importlib.util
spec = importlib.util.spec_from_file_location("sched_daemon", OUT)
sd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sd)
print("module loaded; ZoneInfo available:", sd.ZoneInfo is not None)

UTC = timezone.utc

def t(ms):
    return datetime.fromtimestamp(ms / 1000, UTC).isoformat()

def mk(schedule, tz="Asia/Kolkata", **extra):
    task = {
        "id": "t1", "name": "Test", "instructions": "do the thing",
        "schedule": schedule, "timezone": tz, "enabled": True,
        "created_at": 1767139200000,  # 2025-12-31T00:00:00Z
        "misfire_policy": "run_missed",
    }
    task.update(extra)
    return task

failures = []
def check(name, cond, detail=""):
    print(("  PASS " if cond else "  FAIL ") + name + (("  — " + detail) if detail and not cond else ""))
    if not cond:
        failures.append(name)

# ── daily, non-DST zone ────────────────────────────────────────────────
# after 2026-12-04T10:30Z, daily 09:00 Asia/Kolkata (UTC+5:30) →
# 09:00 IST on 2026-12-05 = 03:30Z
task = mk({"type": "daily", "time": "09:00"})
due, problem = sd.next_due_ms(task, int(datetime(2026, 12, 4, 10, 30, tzinfo=UTC).timestamp() * 1000))
check("daily IST next due", problem is None and due is not None and t(due) == "2026-12-05T03:30:00+00:00", f"{t(due) if due else None} problem={problem}")

# ── DST spring-forward: America/New_York 2026-03-08, 02:30 does not exist ──
task = mk({"type": "daily", "time": "02:30"}, tz="America/New_York")
# after 2026-03-07T12:00Z → next daily 02:30 local is on 03-08 where 02:30
# does not exist (jump 02:00→03:00) → the engine shifts to 03:30 local
due, problem = sd.next_due_ms(task, int(datetime(2026, 3, 7, 12, 0, tzinfo=UTC).timestamp() * 1000))
check("DST spring-forward shifts nonexistent time", problem is None and due is not None and t(due) == "2026-03-08T07:30:00+00:00", f"{t(due) if due else None} problem={problem}")

# ── DST fall-back: 2026-11-01, 01:30 ambiguous → picks the first instant ──
task = mk({"type": "daily", "time": "01:30"}, tz="America/New_York")
due, problem = sd.next_due_ms(task, int(datetime(2026, 10, 31, 12, 0, tzinfo=UTC).timestamp() * 1000))
check("DST fall-back picks the earlier instant", problem is None and due is not None and t(due) == "2026-11-01T05:30:00+00:00", f"{t(due) if due else None} problem={problem}")

# ── weekly: Mon/Wed/Fri 09:00 UTC+5:30, after Fri 2026-12-04T04:00Z → Mon ──
task = mk({"type": "weekly", "time": "09:00", "weekdays": [1, 3, 5]})
due, problem = sd.next_due_ms(task, int(datetime(2026, 12, 4, 4, 0, tzinfo=UTC).timestamp() * 1000))
# Fri 09:00 IST = 03:30Z — already passed (after=04:00Z) → next is Mon 2026-12-07
check("weekly rolls to the next wanted weekday", problem is None and t(due) == "2026-12-07T03:30:00+00:00", f"{t(due) if due else None} problem={problem}")

# ── monthly on the 31st: skips months without one ──────────────────────
task = mk({"type": "monthly", "time": "10:00", "dayOfMonth": 31}, tz="UTC")
due, problem = sd.next_due_ms(task, int(datetime(2026, 2, 1, 0, 0, tzinfo=UTC).timestamp() * 1000))
check("monthly-31 skips February", problem is None and t(due) == "2026-03-31T10:00:00+00:00", f"{t(due) if due else None} problem={problem}")

# ── cron: equivalence with the walk on a sample expression ──────────────
task = mk({"type": "cron", "expression": "30 9 * * 1-5"}, tz="America/New_York")
due, problem = sd.next_due_ms(task, int(datetime(2026, 12, 4, 10, 0, tzinfo=UTC).timestamp() * 1000))
# Fri Dec 4 2026, 10:00Z = 05:00 EST — 09:30 EST on Fri (14:30Z) already
# today? 09:30 EST = 14:30Z > 10:00Z → yes, today.
check("cron 30 9 * * 1-5 next = Fri 09:30 EST", problem is None and t(due) == "2026-12-04T14:30:00+00:00", f"{t(due) if due else None} problem={problem}")

# ── interval from last_due_at ────────────────────────────────────────────
task = mk({"type": "interval", "intervalSec": 900}, last_due_at=int(datetime(2026, 12, 4, 10, 0, tzinfo=UTC).timestamp() * 1000))
due, problem = sd.next_due_ms(task, int(datetime(2026, 12, 4, 10, 10, tzinfo=UTC).timestamp() * 1000))
check("interval steps from last_due_at", problem is None and t(due) == "2026-12-04T10:15:00+00:00", f"{t(due) if due else None} problem={problem}")

# ── once: future fires, past never again ───────────────────────────────
task = mk({"type": "once", "at": "2026-12-10T09:00:00Z"})
due, problem = sd.next_due_ms(task, 0)
check("once future", problem is None and t(due) == "2026-12-10T09:00:00+00:00", f"{t(due) if due else None} problem={problem}")
due, problem = sd.next_due_ms(task, int(datetime(2026, 12, 11, tzinfo=UTC).timestamp() * 1000))
check("once past never fires", due is None and problem is None, f"due={due} problem={problem}")

# ── bad timezone is loud, not silent ───────────────────────────────────
task = mk({"type": "daily", "time": "09:00"}, tz="Not/AZone")
due, problem = sd.next_due_ms(task, 0)
check("bad timezone reports timezone_unavailable", problem == "timezone_unavailable", f"problem={problem}")

# ── queue mechanics: dedupe + claim + terminal + misfire ────────────────
with tempfile.TemporaryDirectory() as tmp:
    # patch the module's sandbox paths onto THIS machine (HOME/cwd exist)
    sd.HOME = tmp
    sd.SCHED = tmp + "/.onyx/sched"
    sd.REGISTRY_PATH = sd.SCHED + "/registry.json"
    sd.QUEUE_PATH = sd.SCHED + "/queue.jsonl"
    sd.HISTORY_PATH = sd.SCHED + "/history.jsonl"
    sd.TASKS_DIR = sd.SCHED + "/tasks"
    sd.INBOX_DIR = sd.SCHED + "/inbox"
    sd.EXEC_ROOT = tmp + "/.onyx/exec"
    sd.RUNNER_PATH = tmp + "/headless_runner.py"
    for d in (sd.SCHED, sd.TASKS_DIR, sd.INBOX_DIR, sd.EXEC_ROOT):
        os.makedirs(d, exist_ok=True)
    # a fake runner: sleeps then writes a terminal result
    with open(sd.RUNNER_PATH, "w") as f:
        f.write(
            "import json, sys, time, os\n"
            "cfg = json.load(open(sys.argv[1]))\n"
            "d = os.path.dirname(sys.argv[1])\n"
            "json.dump({'exec_id': cfg['exec_id'], 'state': 'running', 'stage': 'thinking',"
            " 'heartbeat_at': int(time.time()*1000), 'runner_pid': os.getpid()}, open(d + '/meta.json', 'w'))\n"
            "time.sleep(0.3)\n"
            "json.dump({'exec_id': cfg['exec_id'], 'state': 'completed', 'final_text': 'done: ' + cfg['prompt'],"
            " 'tool_count': 2, 'rounds': 1, 'model': 'test-model', 'error': None, 'error_code': None},"
            " open(d + '/result.json', 'w'))\n"
        )
    task = mk({"type": "interval", "intervalSec": 60}, tz="UTC")
    registry = {"tasks": [task]}

    # enqueue_due with a missed window (last_due_at far in the past) → ONE misfire occurrence
    task["last_due_at"] = int(datetime(2026, 11, 1, 0, 0, tzinfo=UTC).timestamp() * 1000)
    fake_now = int(datetime(2026, 12, 4, 0, 0, tzinfo=UTC).timestamp() * 1000)
    sd.now_ms = lambda: fake_now
    sd.enqueue_due(registry)
    q = sd.read_journal(sd.QUEUE_PATH)
    check("misfire enqueues exactly ONE catch-up", len(q) == 1 and q[0]["trigger"] == "misfire", f"{[(r['trigger'], r['state']) for r in q]}")

    # duplicate tick: enqueue_due again → still ONE (deterministic id dedupe)
    sd.enqueue_due(registry)
    q = sd.read_journal(sd.QUEUE_PATH)
    check("duplicate scheduler trigger never double-enqueues", len(q) == 1, f"{len(q)} rows")

    # advance time + run process_pending → the real fake runner spawns
    fake_now += 60_000
    sd.process_pending(registry)
    q = sd.read_journal(sd.QUEUE_PATH)
    check("pending claimed → running", q[0]["state"] == "running", f"state={q[0]['state']}")

    # wait for the fake runner's terminal result, then process_running finalizes
    import time as _t
    _t.sleep(1.0)
    sd.process_running(registry)
    q = sd.read_journal(sd.QUEUE_PATH)
    hist = sd.read_journal(sd.HISTORY_PATH)
    check("running → completed + history recorded",
          q[0]["state"] == "completed" and len(hist) == 1
          and hist[0]["final_text"].startswith("done:"),
          f"q={q[0]['state']} hist={len(hist)}")
    check("history carries task + trigger + duration",
          hist[0]["task_id"] == "t1" and hist[0]["trigger"] == "misfire"
          and hist[0]["duration_ms"] >= 0, f"{hist[0].keys()}")

    # task chat got the occurrence + the assistant answer
    chat = sd.read_task_chat("t1")
    check("task chat grew with the occurrence pair",
          len(chat["messages"]) == 2
          and chat["messages"][0]["role"] == "user"
          and chat["messages"][1]["content"].startswith("done:"),
          f"{len(chat['messages'])} messages")

    # the registry bookkeeping advanced
    check("registry last_run_at updated", registry["tasks"][0].get("last_run_at") is not None)

    # inbox merge: a queued user message joins the chat exactly once
    sd.append_journal(sd.INBOX_DIR + "/t1.jsonl", {"client_id": "cm1", "content": "please also check X", "ts": 1})
    merged = sd.merge_inbox(registry["tasks"][0])
    merged_again = sd.merge_inbox(registry["tasks"][0])
    chat = sd.read_task_chat("t1")
    check("inbox merges once", merged == 1 and merged_again == 0 and
          any("check X" in (m.get("content") or "") for m in chat["messages"]),
          f"merged={merged} again={merged_again}")

    # pause → an occurrence queued BEFORE the pause is skipped at claim
    # time; no new occurrences are enqueued while paused
    task2 = mk({"type": "interval", "intervalSec": 60}, tz="UTC", id="t2", last_due_at=fake_now - 3600_000)
    registry["tasks"].append(task2)
    sd.enqueue_due(registry)  # enqueues a misfire catch-up for t2 (enabled)
    q2 = [r for r in sd.read_journal(sd.QUEUE_PATH) if r["task_id"] == "t2"]
    check("enabled task's due occurrence enqueues", len(q2) == 1, f"rows={len(q2)}")
    task2["enabled"] = False  # the user pauses the task
    fake_now += 120_000
    sd.enqueue_due(registry)  # while paused: nothing new is enqueued
    q2b = [r for r in sd.read_journal(sd.QUEUE_PATH) if r["task_id"] == "t2"]
    check("paused task enqueues nothing new", len(q2b) == 1, f"rows={len(q2b)}")
    sd.process_pending(registry)  # the queued occurrence is skipped, not run
    q2c = [r for r in sd.read_journal(sd.QUEUE_PATH) if r["task_id"] == "t2"]
    hist = sd.read_journal(sd.HISTORY_PATH)
    check("queued occurrence after pause is skipped at claim",
          q2c[0]["state"] == "skipped", f"state={q2c[0]['state']}")

print()
if failures:
    print("FAILURES:", failures)
    sys.exit(1)
print("ALL SCHED-ENGINE CHECKS PASSED")
