#!/usr/bin/env python3
"""Task 41 — runner v8 behavioral harness (the REAL extracted Python).

Drives the actual headless_runner.py against a local mock LLM gateway and
asserts the Unified Execution PRD's core execution-safety matrix:

  1. PER-EXECUTION ISOLATION — two concurrent executions in one "sandbox"
     (same HOME) write to their OWN dirs; neither's events/history/meta
     ever touch the other (the shared-sandbox collision fix).
  2. COOPERATIVE CANCELLATION — a cancel flag planted after round 1 stops
     the run BEFORE round 2: terminal state "cancelled" (not failed), and
     round 1's completed tool result is preserved in history.
  3. FAILURE CLASSIFICATION — a 401 gateway produces error_code
     provider_auth (stage-tagged, never a generic "Execution failed").
  4. EVENT IDS + SEQ — every event line carries a stable id + strictly
     increasing i (the replay cursor contract).
"""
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

SRC = "src/lib/e2b/headless-agent.ts"
OUT = "/tmp/headless_runner_v8.py"

raw = open(SRC).read()
m = re.search(r"HEADLESS_RUNNER_PY = String\.raw`([\s\S]*?)`;\s*\n", raw)
assert m, "runner python not found in headless-agent.ts"
open(OUT, "w").write(m.group(1))
import py_compile
py_compile.compile(OUT, doraise=True)
print("extracted + compiled runner v8 OK")

failures = []
def check(name, cond, detail=""):
    print(("  PASS " if cond else "  FAIL ") + name + (("  — " + str(detail)) if detail and not cond else ""))
    if not cond:
        failures.append(name)

# ── The mock gateway: stateful OpenAI-shaped responses ────────────────────
class Gateway:
    """Per-MODEL reply lanes: each execution runs with its own model id, so
    concurrent runners never race the reply ladder (startup order is
    arbitrary — the model in the request body identifies the execution)."""
    def __init__(self):
        self.calls = {}           # model → call count
        self.scripts = {}         # model → list of (status, body)
        self.lock = threading.Lock()

    def script(self, model, replies):
        with self.lock:
            self.scripts[model] = replies

    def next_reply(self, model):
        with self.lock:
            n = self.calls.get(model, 0) + 1
            self.calls[model] = n
            script = self.scripts.get(model) or []
            return script[min(n - 1, len(script) - 1)] if script else (200, {"content": "ok"})

GW = Gateway()

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass
    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        body = json.loads(self.rfile.read(length) or b"{}")
        status, payload = GW.next_reply(str(body.get("model") or "default"))
        # A real gateway takes ~seconds/round: the cooperative-cancel test
        # must be able to plant the flag BETWEEN rounds. An instant mock
        # finishes the whole run inside one poll interval (0.2s).
        time.sleep(0.4)
        # streaming requests get the SSE shape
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
            data = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

server = HTTPServer(("127.0.0.1", 0), Handler)
PORT = server.server_address[1]
threading.Thread(target=server.serve_forever, daemon=True).start()
CHAT_URL = f"http://127.0.0.1:{PORT}/v1/chat/completions"
print(f"mock gateway on :{PORT}")


def tool_call(name, args):
    return {"id": f"call_{name}", "type": "function",
            "function": {"name": name, "arguments": json.dumps(args)}}


def run_exec(home, exec_id, cfg_extra=None):
    """Launch a runner for one exec dir; returns the Popen."""
    exec_dir = f"{home}/.onyx/exec/{exec_id}"
    os.makedirs(exec_dir, exist_ok=True)
    cfg = {
        "run_id": f"run_{exec_id}",
        "exec_id": exec_id,
        "exec_type": "background",
        "conversation_id": "conv_harness",
        "prompt": "do the thing",
        "chat_url": CHAT_URL,
        "api_key": "k",
        "model": "mock-model",
        "seed_messages": [{"role": "user", "content": "do the thing"}],
        "max_rounds": 10,
    }
    cfg.update(cfg_extra or {})
    cfg_path = f"{exec_dir}/run.json"
    with open(cfg_path, "w") as f:
        json.dump(cfg, f)
    runner_path = globals().get("RUNNER_PATH", "/tmp/headless_runner_v8.py")
    return subprocess.Popen(
        [sys.executable, runner_path, cfg_path],
        cwd=home, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        start_new_session=True,
    )


def read_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return None


# ═════════════════════════════════════════════════════════════════════════
# 1. PER-EXECUTION ISOLATION — two concurrent executions, one HOME
# ═════════════════════════════════════════════════════════════════════════
with tempfile.TemporaryDirectory() as home:
    os.makedirs(f"{home}/.onyx/agent", exist_ok=True)
    patched = "/tmp/headless_runner_v8.patched"
    open(patched, "w").write(
        open("/tmp/headless_runner_v8.py").read().replace('HOME = "/home/user"', f"HOME = {home!r}"))
    globals()["RUNNER_PATH"] = patched
    # The runner hardcodes HOME=/home/user for CONFIG defaults; per-exec runs
    # read argv[1] — but their EXEC_DIR is derived from HOME. Point HOME at
    # the temp dir via env (the runner uses os.environ HOME? No — it uses a
    # module constant). Instead: accept the real layout constraint and run
    # with a patched HOME via a wrapper... the runner's EXEC_DIR constant is
    # HOME = "/home/user" — a sandbox constant. For the harness we patch the
    # extracted script's HOME line into the temp dir.
    patched = "/tmp/headless_runner_v8.patched"
    src = open("/tmp/headless_runner_v8.py").read().replace('HOME = "/home/user"', f"HOME = {home!r}")
    open(patched, "w").write(src)

    GW.script("mock-A", [
        (200, {"content": None, "tool_calls": [tool_call("create_file", {"path": "a.txt", "content": "A"})]}),
        (200, {"content": "round A done"}),
    ])
    GW.script("mock-B", [
        (200, {"content": None, "tool_calls": [tool_call("create_file", {"path": "b.txt", "content": "B"})]}),
        (200, {"content": "round B done"}),
    ])
    pa = run_exec(home, "x_iso_a", {"model": "mock-A"})
    pb = run_exec(home, "x_iso_b", {"model": "mock-B"})
    ra, rb = pa.wait(timeout=60), pb.wait(timeout=60)
    da, db = f"{home}/.onyx/exec/x_iso_a", f"{home}/.onyx/exec/x_iso_b"
    meta_a, meta_b = read_json(f"{da}/meta.json"), read_json(f"{db}/meta.json")
    check("both concurrent executions completed", ra == 0 and rb == 0, f"rc={ra},{rb}")
    check("each exec has its OWN terminal meta",
          meta_a and meta_b and meta_a.get("exec_id") == "x_iso_a" and meta_b.get("exec_id") == "x_iso_b",
          f"a={meta_a and meta_a.get('state')} b={meta_b and meta_b.get('state')}")
    check("both metas report completed",
          bool(meta_a) and bool(meta_b) and meta_a.get("state") == "completed" and meta_b.get("state") == "completed",
          f"{meta_a and meta_a.get('state')}/{meta_b and meta_b.get('state')}")
    check("metas carry last_progress_at (the progress-stall marker)",
          isinstance(meta_a.get("last_progress_at"), int) and isinstance(meta_b.get("last_progress_at"), int),
          f"{meta_a.get('last_progress_at')}/{meta_b.get('last_progress_at')}")
    # The collision check: A's history must contain ONLY A's work, B's only
    # B's — the legacy lane would have truncated/overwritten both.
    ha = read_json(f"{da}/history.json") or []
    hb = read_json(f"{db}/history.json") or []
    tools_a = [m for m in ha if m.get("role") == "tool"]
    tools_b = [m for m in hb if m.get("role") == "tool"]
    check("A's history holds A's tool result only", len(tools_a) == 1 and "a.txt" in str(tools_a[0].get("content", "")), str(tools_a)[:120])
    check("B's history holds B's tool result only", len(tools_b) == 1 and "b.txt" in str(tools_b[0].get("content", "")), str(tools_b)[:120])
    finals_a = [m.get("content") for m in ha if m.get("role") == "assistant" and m.get("content")]
    finals_b = [m.get("content") for m in hb if m.get("role") == "assistant" and m.get("content")]
    check("A's final text is A's", any("round A" in c for c in finals_a), str(finals_a))
    check("B's final text is B's", any("round B" in c for c in finals_b), str(finals_b))
    # Events: separate logs, each with strictly increasing ids.
    for tag, d in (("A", da), ("B", db)):
        lines = [l for l in open(f"{d}/events.jsonl") if l.strip()]
        seqs, ids = [], []
        for l in lines:
            e = json.loads(l)
            seqs.append(e["i"]); ids.append(e["id"])
        check(f"{tag}: events strictly increasing seq", seqs == sorted(seqs) and len(set(seqs)) == len(seqs), str(seqs[:8]))
        check(f"{tag}: events carry stable ids", all(isinstance(i, str) and i.startswith("ev_") for i in ids), str(ids[:3]))

# ═════════════════════════════════════════════════════════════════════════
# 2. COOPERATIVE CANCELLATION — cancel after round 1 preserves round 1
# ═════════════════════════════════════════════════════════════════════════
with tempfile.TemporaryDirectory() as home:
    patched = "/tmp/headless_runner_v8.patched"
    open(patched, "w").write(
        open("/tmp/headless_runner_v8.py").read().replace('HOME = "/home/user"', f"HOME = {home!r}"))
    globals()["RUNNER_PATH"] = patched
    GW.script("mock-C", [
        (200, {"content": None, "tool_calls": [tool_call("create_file", {"path": "keep.txt", "content": "kept"})]}),
        (200, {"content": None, "tool_calls": [tool_call("create_file", {"path": "no.txt", "content": "no"})]}),
        (200, {"content": "should never land"}),
    ])
    p = run_exec(home, "x_cancel", {"model": "mock-C"})
    exec_dir = f"{home}/.onyx/exec/x_cancel"
    # Wait for round 1's tool result to land in history, then plant the flag.
    deadline = time.time() + 30
    planted = False
    while time.time() < deadline:
        hist = read_json(f"{exec_dir}/history.json") or []
        if any(m.get("role") == "tool" and "keep.txt" in str(m.get("content", "")) for m in hist):
            open(f"{exec_dir}/cancel", "w").write("1")
            planted = True
            break
        time.sleep(0.05)
    check("cancel flag planted after round 1's tool completed", planted)
    rc = p.wait(timeout=60)
    meta = read_json(f"{exec_dir}/meta.json")
    result = read_json(f"{exec_dir}/result.json")
    hist = read_json(f"{exec_dir}/history.json") or []
    tools = [m for m in hist if m.get("role") == "tool"]
    check("terminal state is cancelled (not failed)", meta and meta.get("state") == "cancelled", meta and meta.get("state"))
    check("exit code 130 (the cooperative-cancel return)", rc == 130, rc)
    check("result.json says cancelled + completed rounds preserved",
          result and result.get("state") == "cancelled" and result.get("rounds") == 1, result)
    check("round 1's tool result IS preserved", len(tools) == 1 and "keep.txt" in str(tools[0].get("content", "")), str(tools)[:120])
    finals = [m.get("content") for m in hist if m.get("role") == "assistant" and m.get("content")]
    check("round 2 never ran", not any("never land" in c for c in finals), str(finals))
    check("the run.cancelled event was emitted", any("run.cancelled" in l for l in open(f"{exec_dir}/events.jsonl")))

# ═════════════════════════════════════════════════════════════════════════
# 3. FAILURE CLASSIFICATION — 401 gateway → provider_auth, stage-tagged
# ═════════════════════════════════════════════════════════════════════════
with tempfile.TemporaryDirectory() as home:
    patched = "/tmp/headless_runner_v8.patched"
    open(patched, "w").write(
        open("/tmp/headless_runner_v8.py").read().replace('HOME = "/home/user"', f"HOME = {home!r}"))
    globals()["RUNNER_PATH"] = patched
    GW.script("mock-D", [(401, {"error": {"message": "Invalid API key"}})])
    p = run_exec(home, "x_auth", {"model": "mock-D"})
    rc = p.wait(timeout=60)
    meta = read_json(f"{home}/.onyx/exec/x_auth/meta.json")
    result = read_json(f"{home}/.onyx/exec/x_auth/result.json")
    check("auth failure lands state=failed", meta and meta.get("state") == "failed", meta and meta.get("state"))
    check("error_code is provider_auth (stage-tagged)",
          meta and meta.get("error_code") == "provider_auth", meta and meta.get("error_code"))
    check("result.json carries provider_auth too",
          result and result.get("error_code") == "provider_auth", result)

# ═════════════════════════════════════════════════════════════════════════
# 4. CLIENT INDEPENDENCE — the runner completes with ZERO client interaction
#    (the PRD matrix's "close browser / close mobile app / lose internet"
#    rows): nothing about the execution depends on any viewer. The client
#    NEVER polls, NEVER reads a status file, NEVER opens a stream — the
#    process exit itself is the completion evidence.
# ═════════════════════════════════════════════════════════════════════════
with tempfile.TemporaryDirectory() as home:
    patched = "/tmp/headless_runner_v8.patched"
    open(patched, "w").write(
        open("/tmp/headless_runner_v8.py").read().replace('HOME = "/home/user"', f"HOME = {home!r}"))
    globals()["RUNNER_PATH"] = patched
    GW.script("mock-E", [
        (200, {"content": None, "tool_calls": [tool_call("create_file", {"path": "solo.txt", "content": "solo"})]}),
        (200, {"content": "finished alone"}),
    ])
    p = run_exec(home, "x_solo", {"model": "mock-E"})
    rc = p.wait(timeout=60)  # the ONLY interaction: waiting for process exit
    meta = read_json(f"{home}/.onyx/exec/x_solo/meta.json")
    result = read_json(f"{home}/.onyx/exec/x_solo/result.json")
    hist = read_json(f"{home}/.onyx/exec/x_solo/history.json") or []
    check("zero-client run completed (no viewer ever connected)", rc == 0 and meta and meta.get("state") == "completed", f"rc={rc} state={meta and meta.get('state')}")
    check("zero-client run landed its work (tool + final text)",
          result and result.get("final_text") == "finished alone" and result.get("tool_count") == 1,
          result)
    check("zero-client history complete",
          any(m.get("role") == "tool" and "solo.txt" in str(m.get("content", "")) for m in hist), str(hist)[:120])

# ═════════════════════════════════════════════════════════════════════════
# 5. BOUNDED TOOL DISPATCH (V2 continuation fix) — a hung tool produces an
#    honest timeout RESULT and the loop continues to the next round; the
#    run completes (never "progress shows but never continues").
# ═════════════════════════════════════════════════════════════════════════
with tempfile.TemporaryDirectory() as home:
    patched = "/tmp/headless_runner_v8.patched"
    open(patched, "w").write(
        open("/tmp/headless_runner_v8.py").read().replace('HOME = "/home/user"', f"HOME = {home!r}"))
    globals()["RUNNER_PATH"] = patched
    GW.script("mock-F", [
        (200, {"content": None, "tool_calls": [tool_call(
            "run_terminal",
            {"command": "sleep 600", "timeout_seconds": 2})]}),
        (200, {"content": "survived the hung tool"}),
    ])
    p = run_exec(home, "x_hung_tool", {"model": "mock-F"})
    rc = p.wait(timeout=90)
    exec_dir = f"{home}/.onyx/exec/x_hung_tool"
    meta = read_json(f"{exec_dir}/meta.json")
    hist = read_json(f"{exec_dir}/history.json") or []
    tools = [m for m in hist if m.get("role") == "tool"]
    check("hung tool: the run still COMPLETES", rc == 0 and meta and meta.get("state") == "completed",
          f"rc={rc} state={meta and meta.get('state')}")
    check("hung tool: the result is an honest timeout error",
          len(tools) == 1 and "timed out" in str(tools[0].get("content", "")), str(tools)[:160])
    finals = [m.get("content") for m in hist if m.get("role") == "assistant" and m.get("content")]
    check("hung tool: the NEXT round still ran (loop continued)",
          any("survived" in c for c in finals), str(finals))

# ═════════════════════════════════════════════════════════════════════════
# 6. THE STALL WATCHDOG (V2 continuation fix) — a main thread hung inside
#    a no-deadline sleep must NEVER beat forever: the heartbeat watchdog
#    lands an honest failed(stalled) + run.failed and exits the process,
#    so the adoption lands a real error instead of polling a zombie.
# ═════════════════════════════════════════════════════════════════════════
HANG_ANCHOR_OLD = '''    "manage_todo": tool_manage_todo,
}'''
HANG_ANCHOR_NEW = '''    "manage_todo": tool_manage_todo,
}

def _hang_tool_no_deadline(args):
    # A tool that ignores every internal bound — the handler deadlocks its
    # pool worker AND the main thread waits on the pool's max deadline.
    import time as _t
    _t.sleep(100000)
TOOL_HANDLERS["hang_forever"] = _hang_tool_no_deadline'''

with tempfile.TemporaryDirectory() as home:
    patched = "/tmp/headless_runner_v8.patched"
    src = open("/tmp/headless_runner_v8.py").read()
    src = src.replace('HOME = "/home/user"', f"HOME = {home!r}")
    src = src.replace("RUN_STALL_LIMIT_SECONDS = 45 * 60", "RUN_STALL_LIMIT_SECONDS = 6")
    src = src.replace(HANG_ANCHOR_OLD, HANG_ANCHOR_NEW)
    open(patched, "w").write(src)
    globals()["RUNNER_PATH"] = patched
    GW.script("mock-G", [
        (200, {"content": None, "tool_calls": [tool_call("hang_forever", {})]}),
        (200, {"content": "never reached"}),
    ])
    started = time.time()
    p = run_exec(home, "x_stall", {"model": "mock-G"})
    rc = p.wait(timeout=90)
    elapsed = time.time() - started
    exec_dir = f"{home}/.onyx/exec/x_stall"
    meta = read_json(f"{exec_dir}/meta.json")
    result = read_json(f"{exec_dir}/result.json")
    check("stalled run: the watchdog EXITED the process (no zombie)",
          rc == 3 and elapsed < 60, f"rc={rc} elapsed={elapsed:.1f}s")
    check("stalled run: meta lands failed", meta and meta.get("state") == "failed",
          meta and meta.get("state"))
    check("stalled run: error_code is stalled (stage-tagged)",
          meta and meta.get("error_code") == "stalled", meta and meta.get("error_code"))
    check("stalled run: result.json carries the stall too",
          result and result.get("error_code") == "stalled", result)
    check("stalled run: the run.failed event was emitted",
          any("run.failed" in l for l in open(f"{exec_dir}/events.jsonl")))

print()
if failures:
    print("FAILURES:", failures)
    sys.exit(1)
print("ALL RUNNER-V8 CHECKS PASSED")
