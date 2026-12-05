#!/usr/bin/env python3
"""Task 43 — EXECUTION STRESS + RELIABILITY SUITE (the execution-rebuild PRD §9/§14).

Drives the REAL extracted engine — headless_runner.py + the sched daemon's
monitor_chat_execs — against a local mock gateway, with time-compressed
policies, and asserts the PRD's reliability matrix:

  1. FIFTY simultaneous executions, 10 users × 5 conversations — all complete,
     no cross-conversation leakage (every history/result is its own).
  2. DUPLICATE JOB DISPATCH — a live exec is never double-spawned by the
     monitor.
  3. WORKER CRASH — stale heartbeat + dead pid → bounded CHECKPOINT retry
     (respawn seeded from the execution's own history; nothing re-runs).
  4. DEAD-LETTER — a crashed exec past max attempts → failed with reason.
  5. STUCK / DEADLOCK — alive but no event progress → cooperative cancel,
     then forced dead-letter after the grace window.
  6. EXECUTION TIMEOUT — over the wall-clock limit → cancel, then
     dead-letter.
  7. QUEUED CONCURRENCY CAPS — 50 queued jobs spawn under the per-user +
     global caps, never above them, until all have run.
  8. PROVIDER TIMEOUT — a hanging gateway fails the run with the
     provider_timeout classification (fast LLM timeout in the patched copy).
  9. LARGE ARTIFACTS — a 2MB create_file round completes.
"""
import importlib.util
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

failures = []
def check(name, cond, detail=""):
    print(("  PASS " if cond else "  FAIL ") + name + (("  — " + str(detail)) if detail and not cond else ""))
    if not cond:
        failures.append(name)

# ── Extract the REAL engine (runner + daemon monitor) ─────────────────────
raw = open("src/lib/e2b/headless-agent.ts").read()
m = re.search(r"HEADLESS_RUNNER_PY = String\.raw`([\s\S]*?)`;\s*\n", raw)
assert m, "runner python not found"
open("/tmp/headless_runner_v8.py", "w").write(m.group(1))

raw = open("src/lib/e2b/sched-daemon.ts").read()
m = re.search(r"SCHED_DAEMON_PY = String\.raw`([\s\S]*?)`;\s*\n", raw)
assert m, "daemon python not found"
open("/tmp/sched_daemon_h.py", "w").write(m.group(1))

# Time-compressed policies — read at daemon import time.
os.environ["ONYX_EXEC_TIMEOUT_MS"] = "1500"
os.environ["ONYX_EXEC_STUCK_MS"] = "1000"
os.environ["ONYX_EXEC_MAX_ATTEMPTS"] = "2"
os.environ["ONYX_CHAT_CAP_PER_USER"] = "3"
os.environ["ONYX_CHAT_CAP_GLOBAL"] = "6"

spec = importlib.util.spec_from_file_location("sched_daemon_h", "/tmp/sched_daemon_h.py")
sd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sd)
print("engine extracted + daemon monitor loaded OK")

# ── The mock gateway (per-model reply lanes) ──────────────────────────────
class Gateway:
    def __init__(self):
        self.scripts = {}
        self.lock = threading.Lock()

    def script(self, model, replies):
        with self.lock:
            self.scripts[model] = replies

    def next_reply(self, model):
        with self.lock:
            lane = self.scripts.setdefault(model, [])
            return lane.pop(0) if lane else (200, {"content": "done"})

GW = Gateway()

def tool_call(name, args):
    cid = f"call_{name}_{os.urandom(3).hex()}"
    return {"id": cid, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}

class Handler(BaseHTTPRequestHandler):
    """The same gateway contract verify-runner-v8 uses: streaming requests
    get the SSE chunk shape; non-streaming requests get a choices-wrapped
    body. A real gateway takes ~seconds/round (the runner tolerates it)."""
    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(n) or b"{}")
        status, payload = GW.next_reply(body.get("model") or "?")
        time.sleep(0.15)
        if body.get("stream"):
            self.send_response(status)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            if status != 200:
                self.wfile.write(b"data: " + json.dumps({"error": payload}).encode() + b"\n\n")
                return
            chunks = []
            if payload.get("tool_calls"):
                tc = payload["tool_calls"][0]
                frag = {
                    "index": 0,
                    "id": tc["id"],
                    "type": "function",
                    "function": {
                        "name": tc["function"]["name"],
                        "arguments": tc["function"]["arguments"],
                    },
                }
                chunks.append({"choices": [{"delta": {"tool_calls": [frag]}}]})
                chunks.append({"choices": [{"delta": {}, "finish_reason": "tool_calls"}]})
            else:
                chunks.append({"choices": [{"delta": {"content": payload["content"]}}]})
                chunks.append({"choices": [{"delta": {}, "finish_reason": "stop"}]})
            for c in chunks:
                self.wfile.write(b"data: " + json.dumps(c).encode() + b"\n\n")
            self.wfile.write(b"data: [DONE]\n\n")
        else:
            data = json.dumps({"choices": [{"message": {
                "role": "assistant",
                "content": payload.get("content"),
                "tool_calls": payload.get("tool_calls"),
            }, "finish_reason": "tool_calls" if payload.get("tool_calls") else "stop"}]}).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    def log_message(self, *a):
        pass

srv = HTTPServer(("127.0.0.1", 0), Handler)
CHAT_URL = f"http://127.0.0.1:{srv.server_address[1]}/v1/chat/completions"
threading.Thread(target=srv.serve_forever, daemon=True).start()

def read_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return None

def read_journal(path):
    try:
        with open(path) as f:
            return [json.loads(l) for l in f if l.strip()]
    except Exception:
        return []

# ═════════════════════════════════════════════════════════════════════════
# 1+7. FIFTY SIMULTANEOUS EXECUTIONS + QUEUED CONCURRENCY CAPS
# ═════════════════════════════════════════════════════════════════════════
with tempfile.TemporaryDirectory() as home:
    runner = "/tmp/headless_runner_stress.py"
    open(runner, "w").write(
        open("/tmp/headless_runner_v8.py").read().replace('HOME = "/home/user"', f"HOME = {home!r}"))
    # Patch the daemon module at the (already-imported) globals the monitor reads.
    sd.HOME = home
    sd.EXEC_ROOT = f"{home}/.onyx/exec"
    sd.RUNNER_PATH = runner
    os.makedirs(sd.EXEC_ROOT, exist_ok=True)

    N, USERS, PER = 50, 10, 5
    procs = {}
    for i in range(N):
        uid, cid = f"u{i % USERS}", f"c{i}"
        model = f"s_{i}"
        GW.script(model, [(200, {"content": f"final-u{uid}-c{cid}"})])
        exec_id = f"x50_{i}"
        ed = f"{sd.EXEC_ROOT}/{exec_id}"
        os.makedirs(ed, exist_ok=True)
        marker = f"MARKER-U{uid}-C{cid}-I{i}"
        cfg = {
            "run_id": f"run_{exec_id}", "exec_id": exec_id, "exec_type": "background",
            "user_id": uid, "conversation_id": cid, "message_id": f"m{i}",
            "prompt": marker, "chat_url": CHAT_URL, "api_key": "k", "model": model,
            "seed_messages": [{"role": "user", "content": marker}], "max_rounds": 4,
        }
        with open(f"{ed}/run.json", "w") as f:
            json.dump(cfg, f)
        with open(f"{ed}/meta.json", "w") as f:
            json.dump({"exec_id": exec_id, "exec_type": "background", "state": "queued",
                       "stage": "queued", "user_id": uid, "conversation_id": cid,
                       "created_at": int(time.time() * 1000)}, f)

    # The queued-job spawn loop: run monitor passes until all 50 spawned;
    # nothing may ever run above the caps (evidence: live counts per pass).
    spawned, peak_global, peak_user = set(), 0, 0
    for _ in range(160):
        per_user, total = sd.chat_live_counts()
        peak_global = max(peak_global, total)
        peak_user = max(peak_user, max(per_user.values()) if per_user else 0)
        # Terminalize finished ones so caps free up (the runners finish fast).
        for i in range(N):
            ed = f"{sd.EXEC_ROOT}/x50_{i}"
            res = read_json(f"{ed}/result.json")
            meta = read_json(f"{ed}/meta.json") or {}
            if res and meta.get("state") not in ("completed", "failed", "cancelled"):
                with open(f"{ed}/meta.json", "w") as f:
                    json.dump({**meta, "state": "completed", "updated_at": int(time.time() * 1000)}, f)
        sd.monitor_chat_execs()
        for i in range(N):
            ed = f"{sd.EXEC_ROOT}/x50_{i}"
            meta = read_json(f"{ed}/meta.json") or {}
            if meta.get("state") in ("starting", "running") and meta.get("runner_pid"):
                spawned.add(i)
        if len(spawned) >= N:
            break
        time.sleep(0.3)

    # Let every spawned runner finish (fast single-round lanes).
    deadline = time.time() + 60
    while time.time() < deadline:
        done = sum(1 for i in range(N) if read_json(f"{sd.EXEC_ROOT}/x50_{i}/result.json"))
        if done >= N:
            break
        time.sleep(0.3)

    done = sum(1 for i in range(N) if read_json(f"{sd.EXEC_ROOT}/x50_{i}/result.json"))
    check("stress: all 50 executions completed", done == N, f"{done}/50")

    # CROSS-CONVERSATION LEAKAGE — every result + history is exactly its own.
    leaked, wrong_id = [], []
    for i in range(N):
        uid, cid = f"u{i % USERS}", f"c{i}"
        ed = f"{sd.EXEC_ROOT}/x50_{i}"
        res = read_json(f"{ed}/result.json") or {}
        hist = read_json(f"{ed}/history.json") or []
        blob = json.dumps(hist) + json.dumps(res)
        if res.get("exec_id") != f"x50_{i}":
            wrong_id.append(i)
        for j in range(N):
            if j == i:
                continue
            other = f"MARKER-U{ j % USERS }-C{ j }-I{ j }"
            if other in blob:
                leaked.append((i, j))
    check("stress: zero cross-conversation leakage (50×49 checks)", not leaked, leaked[:4])
    check("stress: every result carries its OWN exec id", not wrong_id, wrong_id[:4])
    check("stress: caps respected — never above the global cap", peak_global <= int(os.environ["ONYX_CHAT_CAP_GLOBAL"]), peak_global)
    check("stress: caps respected — never above the per-user cap", peak_user <= int(os.environ["ONYX_CHAT_CAP_PER_USER"]), peak_user)

# ═════════════════════════════════════════════════════════════════════════
# 2. DUPLICATE JOB DISPATCH — a live exec is never double-spawned
# ═════════════════════════════════════════════════════════════════════════
with tempfile.TemporaryDirectory() as home:
    runner = "/tmp/headless_runner_stress2.py"
    open(runner, "w").write(
        open("/tmp/headless_runner_v8.py").read().replace('HOME = "/home/user"', f"HOME = {home!r}"))
    sd.HOME = home; sd.EXEC_ROOT = f"{home}/.onyx/exec"; sd.RUNNER_PATH = runner
    os.makedirs(sd.EXEC_ROOT, exist_ok=True)
    ed = f"{sd.EXEC_ROOT}/x_dup"
    os.makedirs(ed, exist_ok=True)
    marker = "MARKER-DUP"
    with open(f"{ed}/run.json", "w") as f:
        json.dump({"run_id": "run_x_dup", "exec_id": "x_dup", "exec_type": "background",
                   "user_id": "u1", "conversation_id": "c1", "prompt": marker,
                   "chat_url": CHAT_URL, "api_key": "k", "model": "dup",
                   "seed_messages": [{"role": "user", "content": marker}], "max_rounds": 4}, f)
    GW.script("dup", [(200, {"content": "ok-dup"})])
    # A LIVE runner: fresh heartbeat + real pid (the process runs the config).
    cfg_probe = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    now = int(time.time() * 1000)
    with open(f"{ed}/meta.json", "w") as f:
        json.dump({"exec_id": "x_dup", "exec_type": "background", "state": "running",
                   "user_id": "u1", "runner_pid": cfg_probe.pid,
                   "heartbeat_at": now, "created_at": now, "last_event_seq": 1}, f)
    sd.monitor_chat_execs()
    sd.monitor_chat_execs()
    meta = read_json(f"{ed}/meta.json") or {}
    check("duplicate dispatch: monitor never respawned the live exec", meta.get("runner_pid") == cfg_probe.pid and meta.get("state") == "running", meta)
    cfg_probe.kill(); cfg_probe.wait()

# ═════════════════════════════════════════════════════════════════════════
# 3. WORKER CRASH → CHECKPOINT RECOVERY (seeded from the execution's history)
# ═════════════════════════════════════════════════════════════════════════
with tempfile.TemporaryDirectory() as home:
    runner = "/tmp/headless_runner_stress3.py"
    open(runner, "w").write(
        open("/tmp/headless_runner_v8.py").read().replace('HOME = "/home/user"', f"HOME = {home!r}"))
    sd.HOME = home; sd.EXEC_ROOT = f"{home}/.onyx/exec"; sd.RUNNER_PATH = runner
    os.makedirs(sd.EXEC_ROOT, exist_ok=True)
    ed = f"{sd.EXEC_ROOT}/x_crash"
    os.makedirs(ed, exist_ok=True)
    # A REAL completed round 1 (tool + text) as the checkpoint...
    with open(f"{ed}/run.json", "w") as f:
        json.dump({"run_id": "run_x_crash", "exec_id": "x_crash", "exec_type": "background",
                   "user_id": "u1", "conversation_id": "c1", "prompt": "MARKER-CRASH",
                   "chat_url": CHAT_URL, "api_key": "k", "model": "crash_retry",
                   "seed_messages": [{"role": "user", "content": "MARKER-CRASH"}], "max_rounds": 4}, f)
    GW.script("crash_retry", [(200, {"content": "recovered-after-crash"})])
    with open(f"{ed}/history.json", "w") as f:
        json.dump([
            {"role": "user", "content": "MARKER-CRASH"},
            {"role": "assistant", "content": "round-1-partial-done"},
            {"role": "tool", "name": "create_file", "tool_call_id": "c1",
             "content": "wrote checkpoint.txt"},
        ], f)
    # ...that "crashed": stale heartbeat (> LEASE_GRACE 5min) + dead pid + no result.
    now = int(time.time() * 1000)
    with open(f"{ed}/meta.json", "w") as f:
        json.dump({"exec_id": "x_crash", "exec_type": "background", "state": "running",
                   "user_id": "u1", "runner_pid": 999999, "attempts": 0,
                   "heartbeat_at": now - 7 * 60 * 1000, "created_at": now - 8 * 60 * 1000,
                   "last_event_seq": 3}, f)
    sd.monitor_chat_execs()
    meta = read_json(f"{ed}/meta.json") or {}
    check("crash: monitor respawned with a checkpoint retry (attempts=1)", meta.get("attempts") == 1 and meta.get("stage") == "crash_retry", meta)
    seeded = read_json(f"{ed}/run.retry.json") or {}
    seed = seeded.get("seed_messages") or []
    check("crash: the retry is SEEDED from the execution's own history",
          any("MARKER-CRASH" in str(m.get("content", "")) for m in seed)
          and any("round-1-partial-done" in str(m.get("content", "")) for m in seed), seed)
    check("crash: the pre-crash tool result survived in the seed",
          any(m.get("role") == "tool" and "checkpoint.txt" in str(m.get("content", "")) for m in seed))
    deadline = time.time() + 40
    res = None
    while time.time() < deadline:
        res = read_json(f"{ed}/result.json")
        if res:
            break
        time.sleep(0.3)
    check("crash: the checkpoint-retried execution COMPLETED",
          bool(res) and res.get("state") == "completed", res)

# ═════════════════════════════════════════════════════════════════════════
# 4. DEAD-LETTER — past max attempts, no blind restart
# ═════════════════════════════════════════════════════════════════════════
with tempfile.TemporaryDirectory() as home:
    sd.HOME = home; sd.EXEC_ROOT = f"{home}/.onyx/exec"; sd.RUNNER_PATH = "/nonexistent"
    os.makedirs(sd.EXEC_ROOT, exist_ok=True)
    ed = f"{sd.EXEC_ROOT}/x_dead"
    os.makedirs(ed, exist_ok=True)
    now = int(time.time() * 1000)
    with open(f"{ed}/run.json", "w") as f:
        json.dump({"run_id": "run_x_dead", "exec_id": "x_dead", "exec_type": "background",
                   "user_id": "u1", "chat_url": CHAT_URL, "model": "dead"}, f)
    with open(f"{ed}/meta.json", "w") as f:
        json.dump({"exec_id": "x_dead", "exec_type": "background", "state": "running",
                   "user_id": "u1", "runner_pid": 999998, "attempts": 2,
                   "heartbeat_at": now - 7 * 60 * 1000, "created_at": now - 8 * 60 * 1000}, f)
    sd.monitor_chat_execs()
    res = read_json(f"{ed}/result.json") or {}
    meta = read_json(f"{ed}/meta.json") or {}
    check("dead-letter: past-max crash → failed with reason (no blind restart)",
          res.get("error_code") == "runner_crash" and meta.get("state") == "failed", (res, meta))

# ═════════════════════════════════════════════════════════════════════════
# 5. STUCK / DEADLOCK — alive, fresh heartbeat, NO event progress
# ═════════════════════════════════════════════════════════════════════════
with tempfile.TemporaryDirectory() as home:
    sd.HOME = home; sd.EXEC_ROOT = f"{home}/.onyx/exec"; sd.RUNNER_PATH = "/nonexistent"
    os.makedirs(sd.EXEC_ROOT, exist_ok=True)
    ed = f"{sd.EXEC_ROOT}/x_stuck"
    os.makedirs(ed, exist_ok=True)
    live = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    now = int(time.time() * 1000)
    with open(f"{ed}/run.json", "w") as f:
        json.dump({"run_id": "run_x_stuck", "exec_id": "x_stuck", "exec_type": "background",
                   "user_id": "u1", "chat_url": CHAT_URL, "model": "stuck"}, f)
    def mk_meta(seq, updated_delta_ms):
        # Fresh wall-clock start (inside the execution-timeout budget) — the
        # STUCK detection must fire on progress evidence, not the timeout net.
        with open(f"{ed}/meta.json", "w") as f:
            json.dump({"exec_id": "x_stuck", "exec_type": "background", "state": "running",
                       "user_id": "u1", "runner_pid": live.pid, "last_event_seq": seq,
                       "state_ts": {"running": int(time.time() * 1000) - 800},
                       "heartbeat_at": int(time.time() * 1000),
                       "created_at": int(time.time() * 1000) - 1000,
                       "updated_at": int(time.time() * 1000) + updated_delta_ms}, f)
    # pass 1: the monitor bookmarks the seq (progress tracking)
    mk_meta(5, -2000)
    sd.monitor_chat_execs()
    m1 = read_json(f"{ed}/meta.json") or {}
    check("stuck: first pass bookmarks the event seq (no cancel yet)",
          m1.get("stuck_event_seq") == 5 and not os.path.exists(f"{ed}/cancel.flag"), m1)
    # pass 2: same seq, no progress for > STUCK window → cooperative cancel
    with open(f"{ed}/meta.json", "w") as f:
        json.dump({**m1, "updated_at": int(time.time() * 1000) - 1200}, f)
    sd.monitor_chat_execs()
    m2 = read_json(f"{ed}/meta.json") or {}
    check("stuck: wedged exec gets the cooperative cancel flag",
          os.path.exists(f"{ed}/cancel.flag") and m2.get("stage") == "stuck_cancel", m2)
    # pass 3: the cancel was ignored past the force grace → dead-letter
    with open(f"{ed}/meta.json", "w") as f:
        json.dump({**m2, "updated_at": int(time.time() * 1000) - 11 * 60 * 1000}, f)
    sd.monitor_chat_execs()
    res = read_json(f"{ed}/result.json") or {}
    m3 = read_json(f"{ed}/meta.json") or {}
    check("stuck: ignored cancel → forced dead-letter with reason",
          res.get("error_code") == "stuck" and m3.get("state") == "failed", (res, m3))
    live.kill(); live.wait()

# ═════════════════════════════════════════════════════════════════════════
# 6. EXECUTION TIMEOUT — over the wall-clock limit
# ═════════════════════════════════════════════════════════════════════════
with tempfile.TemporaryDirectory() as home:
    sd.HOME = home; sd.EXEC_ROOT = f"{home}/.onyx/exec"; sd.RUNNER_PATH = "/nonexistent"
    os.makedirs(sd.EXEC_ROOT, exist_ok=True)
    ed = f"{sd.EXEC_ROOT}/x_slow"
    os.makedirs(ed, exist_ok=True)
    live = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    now = int(time.time() * 1000)
    with open(f"{ed}/run.json", "w") as f:
        json.dump({"run_id": "run_x_slow", "exec_id": "x_slow", "exec_type": "background",
                   "user_id": "u1", "chat_url": CHAT_URL, "model": "slow"}, f)
    with open(f"{ed}/meta.json", "w") as f:
        json.dump({"exec_id": "x_slow", "exec_type": "background", "state": "running",
                   "user_id": "u1", "runner_pid": live.pid,
                   "state_ts": {"running": now - 3000}, "heartbeat_at": now,
                   "created_at": now - 3000, "updated_at": now, "last_event_seq": 2}, f)
    sd.monitor_chat_execs()
    check("timeout: over the wall-clock limit → cooperative cancel",
          os.path.exists(f"{ed}/cancel.flag"))
    m = read_json(f"{ed}/meta.json") or {}
    with open(f"{ed}/meta.json", "w") as f:
        json.dump({**m, "updated_at": int(time.time() * 1000) - 11 * 60 * 1000}, f)
    sd.monitor_chat_execs()
    res = read_json(f"{ed}/result.json") or {}
    check("timeout: ignored cancel → dead-letter with execution_timeout",
          res.get("error_code") == "execution_timeout", res)
    live.kill(); live.wait()

# ═════════════════════════════════════════════════════════════════════════
# 8. PROVIDER TIMEOUT — a hanging gateway fails with provider_timeout
# ═════════════════════════════════════════════════════════════════════════
with tempfile.TemporaryDirectory() as home:
    runner = "/tmp/headless_runner_stress8.py"
    src = open("/tmp/headless_runner_v8.py").read()
    src = src.replace('HOME = "/home/user"', f"HOME = {home!r}").replace("LLM_TIMEOUT_SECONDS = 240", "LLM_TIMEOUT_SECONDS = 2")
    open(runner, "w").write(src)
    os.makedirs(f"{home}/.onyx/exec/x_to", exist_ok=True)

    class HangHandler(BaseHTTPRequestHandler):
        def do_POST(self):
            time.sleep(10)
            self.send_response(200); self.end_headers()
        def log_message(self, *a):
            pass
    hsrv = HTTPServer(("127.0.0.1", 0), HangHandler)
    hang_url = f"http://127.0.0.1:{hsrv.server_address[1]}/v1/chat/completions"
    threading.Thread(target=hsrv.serve_forever, daemon=True).start()

    ed = f"{home}/.onyx/exec/x_to"
    with open(f"{ed}/run.json", "w") as f:
        json.dump({"run_id": "run_x_to", "exec_id": "x_to", "exec_type": "background",
                   "user_id": "u1", "conversation_id": "c1", "prompt": "MARKER-TO",
                   "chat_url": hang_url, "api_key": "k", "model": "to",
                   "seed_messages": [{"role": "user", "content": "MARKER-TO"}], "max_rounds": 2}, f)
    p = subprocess.Popen([sys.executable, runner, f"{ed}/run.json"], cwd=home,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                          start_new_session=True)
    p.wait(timeout=40)
    res = read_json(f"{ed}/result.json") or {}
    check("provider timeout: hanging gateway → failed with provider_timeout",
          res.get("error_code") == "provider_timeout", res)
    hsrv.shutdown()

# ═════════════════════════════════════════════════════════════════════════
# 9. LARGE ARTIFACTS — a 2MB create_file round completes
# ═════════════════════════════════════════════════════════════════════════
with tempfile.TemporaryDirectory() as home:
    runner = "/tmp/headless_runner_stress9.py"
    open(runner, "w").write(
        open("/tmp/headless_runner_v8.py").read().replace('HOME = "/home/user"', f"HOME = {home!r}"))
    os.makedirs(f"{home}/.onyx/exec/x_big", exist_ok=True)
    ed = f"{home}/.onyx/exec/x_big"
    GW.script("big", [
        (200, {"content": None, "tool_calls": [tool_call("create_file", {"path": "big.txt", "content": "x" * (2 * 1024 * 1024)})]}),
        (200, {"content": "big-file-written"}),
    ])
    with open(f"{ed}/run.json", "w") as f:
        json.dump({"run_id": "run_x_big", "exec_id": "x_big", "exec_type": "background",
                   "user_id": "u1", "conversation_id": "c1", "prompt": "MARKER-BIG",
                   "chat_url": CHAT_URL, "api_key": "k", "model": "big",
                   "seed_messages": [{"role": "user", "content": "MARKER-BIG"}], "max_rounds": 4}, f)
    p = subprocess.Popen([sys.executable, runner, f"{ed}/run.json"], cwd=home,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                          start_new_session=True)
    p.wait(timeout=90)
    res = read_json(f"{ed}/result.json") or {}
    big = f"{home}/big.txt"
    size = os.path.getsize(big) if os.path.exists(big) else -1
    check("large artifact: 2MB create_file round completed",
          res.get("state") == "completed" and size == 2 * 1024 * 1024, (res, size))

print()
if failures:
    print(f"{len(failures)} STRESS CHECK(S) FAILED:", failures)
    sys.exit(1)
print("ALL EXECUTION STRESS + RELIABILITY CHECKS PASSED")
