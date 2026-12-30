#!/usr/bin/env python3
"""PATCH D — runner (HEADLESS_RUNNER_PY): durable bridge results + no silent stops.

1. LATE BRIDGE RESULTS: a timed-out browser call that STILL writes its
   result later is reaped at the next round start and delivered to the
   model as an honest follow-up note — the real outcome is never lost
   (Tool Result Delivery PRD §5.5).
2. tool_bridge no longer deletes a late-arriving .res.json on timeout
   (pending registry + selective cleanup).
3. round_budget exhaustion now PERSISTS its stop reason (error_code +
   stop_reason) instead of discarding it (PRD §8.3).
4. The __main__ catch-all writes meta failed + result.json with
   UNKNOWN_EXECUTION_FAILURE — no more silent fatal exits with no reason.
5. _EXECUTION_RULES gains the claim→evidence rule (PRD §6.1).
"""
import sys

P = "src/lib/e2b/headless-agent.ts"
s = open(P).read()


def sub(old, new, label, count=1):
    global s
    if old not in s:
        print(f"MISS: {label}")
        sys.exit(1)
    s = s.replace(old, new, count)
    print(f"ok  {label}")


# ── 1. pending registry + late reap (after cleanup_stale_bridge_files) ───
sub(
    """def _bridge_token(call_id, name, scope_seq=None):""",
    """BRIDGE_PENDING_PATH = BRIDGE_DIR + "/pending.json"

def _record_pending_bridge_call(token, name, call_id, deadline):
    \"\"\"TOOL RESULT DELIVERY (PRD §5.5): a bridge call timed out, but the
    browser tab may STILL write its result later. Track the token; the next
    round's reap_late_bridge_results delivers the real outcome to the
    model instead of losing it.\"\"\"
    try:
        pending = read_json(BRIDGE_PENDING_PATH, [])
        if not isinstance(pending, list):
            pending = []
        pending.append({
            "token": token, "name": name, "call_id": call_id,
            "at": int(now() * 1000), "deadline": int(deadline * 1000),
        })
        write_json(BRIDGE_PENDING_PATH, pending)
    except Exception:
        pass

def _clear_pending_bridge_call(token):
    try:
        pending = read_json(BRIDGE_PENDING_PATH, [])
        if isinstance(pending, list):
            pending = [p for p in pending
                       if not (isinstance(p, dict) and p.get("token") == token)]
            write_json(BRIDGE_PENDING_PATH, pending)
    except Exception:
        pass

def reap_late_bridge_results(messages):
    \"\"\"Called at the START of every round: deliver any bridge result that
    arrived AFTER its deadline. The model gets the REAL outcome as an
    explicit follow-up note — never a fabricated one (PRD §5.4-5.5).\"\"\"
    try:
        pending = read_json(BRIDGE_PENDING_PATH, [])
        if not isinstance(pending, list) or not pending:
            return
        still_pending = []
        for p in pending:
            if not isinstance(p, dict):
                continue
            token = str(p.get("token") or "")
            name = str(p.get("name") or "?")
            call_id = str(p.get("call_id") or "?")
            res_path = os.path.join(BRIDGE_DIR, token + ".res.json") if token else ""
            payload = read_json(res_path, None) if res_path else None
            if isinstance(payload, dict) and isinstance(payload.get("ok"), bool):
                if payload.get("ok"):
                    result = payload.get("result")
                    body = result if isinstance(result, str) else json.dumps(result, ensure_ascii=False)
                else:
                    body = "error: " + str(payload.get("error") or "the browser tool call failed")
                emit_event("bridge.result_late", {
                    "tool": name, "call_id": call_id, "ok": bool(payload.get("ok")),
                })
                messages.append({
                    "role": "user",
                    "content": (
                        "[EXECUTION SYSTEM] A late result arrived for the earlier bridge tool '%s' (call %s) "
                        "that had timed out. The REAL outcome was: %s"
                        % (name, call_id, body[:8000])
                    ),
                })
                try:
                    os.remove(res_path)
                except OSError:
                    pass
            elif int(now() * 1000) > int(p.get("deadline") or 0) + 900_000:
                # Way past any useful window — drop the tracking entry.
                continue
            else:
                still_pending.append(p)
        write_json(BRIDGE_PENDING_PATH, still_pending)
    except Exception:
        pass

def _bridge_token(call_id, name, scope_seq=None):""",
    "pending registry + late reap",
)

# ── 2. tool_bridge: timed_out flag + selective cleanup ───────────────────
sub(
    """def tool_bridge(name, call_args, call_id):
    os.makedirs(BRIDGE_DIR, exist_ok=True)
    cleanup_stale_bridge_files(900)
    token = _bridge_token(call_id, name, EVENT_SEQ + 1)
    req_path = os.path.join(BRIDGE_DIR, token + ".req.json")
    res_path = os.path.join(BRIDGE_DIR, token + ".res.json")
    ack_path = os.path.join(BRIDGE_DIR, token + ".ack.json")
    started = now()
    deadline = started + BRIDGE_TIMEOUTS.get(name, BRIDGE_DEFAULT_TIMEOUT)
    try:""",
    """def tool_bridge(name, call_args, call_id):
    os.makedirs(BRIDGE_DIR, exist_ok=True)
    cleanup_stale_bridge_files(900)
    token = _bridge_token(call_id, name, EVENT_SEQ + 1)
    req_path = os.path.join(BRIDGE_DIR, token + ".req.json")
    res_path = os.path.join(BRIDGE_DIR, token + ".res.json")
    ack_path = os.path.join(BRIDGE_DIR, token + ".ack.json")
    started = now()
    deadline = started + BRIDGE_TIMEOUTS.get(name, BRIDGE_DEFAULT_TIMEOUT)
    # TIMED-OUT calls keep their .res.json slot open: the browser tab may
    # STILL deliver the real result after the deadline, and the next round's
    # reap_late_bridge_results delivers it to the model (the old code
    # deleted the file in `finally`, permanently destroying late results).
    timed_out = False
    try:""",
    "tool_bridge timed_out flag",
)
sub(
    """            t = now()
            if t >= deadline:
                return ((
                    "error: the browser bridge timed out after %ds after acking (the browser tab received the call but did not write a result back). Retry or continue with another approach."
                    if acked else
                    "error: the browser bridge timed out after %ds with no result — no open app session answered this call. Open the app and retry, or continue with another approach."
                ) % int(BRIDGE_TIMEOUTS.get(name, BRIDGE_DEFAULT_TIMEOUT)))""",
    """            t = now()
            if t >= deadline:
                timed_out = True
                _record_pending_bridge_call(token, name, call_id, deadline)
                return ((
                    "error: the browser bridge timed out after %ds after acking (the browser tab received the call but did not write a result back). A late result, if the browser delivers one, will be reported to you in a follow-up note. Retry or continue with another approach."
                    if acked else
                    "error: the browser bridge timed out after %ds with no result — no open app session answered this call. Open the app and retry, or continue with another approach."
                ) % int(BRIDGE_TIMEOUTS.get(name, BRIDGE_DEFAULT_TIMEOUT)))""",
    "timeout records pending + honest wording",
)
sub(
    """    finally:
        for path in (req_path, res_path, ack_path):
            try:
                os.remove(path)
            except OSError:
                pass""",
    """    finally:
        if timed_out:
            # Keep .res.json open for the late delivery; the stale-file
            # cleanup (900s) is the final safety net.
            for path in (req_path, ack_path):
                try:
                    os.remove(path)
                except OSError:
                    pass
        else:
            for path in (req_path, res_path, ack_path):
                try:
                    os.remove(path)
                except OSError:
                    pass
            _clear_pending_bridge_call(token)""",
    "selective bridge file cleanup",
)

# ── 3. round-top reap ─────────────────────────────────────────────────────
sub(
    """        emit_event("round.started", {"round": round_no, "total_rounds": total_rounds, "resumed": resumed_run})
        if round_no > 1:""",
    """        emit_event("round.started", {"round": round_no, "total_rounds": total_rounds, "resumed": resumed_run})
        # Deliver any LATE bridge results (timed-out browser calls that
        # eventually wrote their result) BEFORE this round's LLM request —
        # the model proceeds with the real outcome in context.
        reap_late_bridge_results(messages)
        if round_no > 1:""",
    "round-top late reap",
)

# ── 4. round_budget: persist the stop reason ──────────────────────────────
sub(
    """    if not final_text:
        failure_code = "round_budget"
        messages.append({
            "role": "assistant",
            "content": "I reached the background run's round budget (%d rounds) while still working. Here is everything I completed so far — re-run me to continue." % total_rounds,
        })
        final_text = messages[-1]["content"]
        write_json(HISTORY_PATH, messages)""",
    """    if not final_text:
        failure_code = "round_budget"
        messages.append({
            "role": "assistant",
            "content": "I reached the background run's round budget (%d rounds) while still working. Here is everything I completed so far — re-run me to continue." % total_rounds,
        })
        final_text = messages[-1]["content"]
        write_json(HISTORY_PATH, messages)
        # NO SILENT STOPS (PRD §8.3): the round-budget stop reason is
        # PERSISTED on the terminal record — it used to be discarded, so
        # the run looked like a clean completion mid-task.
        set_meta_state("completed", "round_budget_exhausted")
        write_meta("completed", stage="round_budget_exhausted",
                   rounds=round_no, total_rounds=total_rounds,
                   stop_reason="MAX_ITERATIONS_REACHED")""",
    "round_budget stop reason persisted",
)
sub(
    """    write_result("completed", final_text=final_text,
                 degraded=DEGRADED, model=str(cfg.get("model") or ""),
                 rounds=round_no, error_code=None, error=None,
                 tool_count=sum(1 for m in messages if m.get("role") == "tool"),
                 message_count=len(messages))""",
    """    write_result("completed", final_text=final_text,
                 degraded=DEGRADED, model=str(cfg.get("model") or ""),
                 rounds=round_no,
                 error_code=failure_code, error=None,
                 stop_reason=("MAX_ITERATIONS_REACHED" if failure_code == "round_budget" else None),
                 tool_count=sum(1 for m in messages if m.get("role") == "tool"),
                 message_count=len(messages))""",
    "write_result carries stop reason",
)

# ── 5. __main__ catch-all: no silent fatal exits ──────────────────────────
sub(
    """    except Exception as fatal:
        stop_heartbeat()
        try:
            write_status("failed", stage="error", error=str(fatal), finished=True)
        except Exception:
            pass
        log("fatal: %s" % fatal)
        sys.exit(1)""",
    """    except Exception as fatal:
        stop_heartbeat()
        # NO SILENT STOPS (PRD §8.3): a fatal exception used to write
        # status.json only — the exec meta stayed "running" forever with a
        # stale heartbeat and NO recorded reason. Write the terminal state
        # + result record with an explicit stop reason (best-effort: path
        # setup may itself have failed).
        try:
            write_status("failed", stage="error", error=str(fatal), finished=True)
        except Exception:
            pass
        try:
            write_meta("failed", stage="error", error=str(fatal),
                       error_code="UNKNOWN_EXECUTION_FAILURE",
                       stop_reason="RUNNER_CRASHED")
        except Exception:
            pass
        try:
            write_result("failed", final_text="", error=str(fatal),
                         error_code="UNKNOWN_EXECUTION_FAILURE",
                         stop_reason="RUNNER_CRASHED")
        except Exception:
            pass
        log("fatal: %s" % fatal)
        sys.exit(1)""",
    "__main__ catch-all writes terminal state",
)

# ── 6. _EXECUTION_RULES: claim→evidence rule ─────────────────────────────
sub(
    """            "15. Forbidden passive exits: 'not available' (before investigating why), 'I'll use the default' (before trying the requested method), 'cannot execute' (undiagnosed), 'package missing' (before installing), 'environment unsupported' (before checking), 'would you like me to try another approach?' (try the best safe alternative yourself), 'I don't know the payload' (capture the real requests and find out)."
        )""",
    """            "15. Forbidden passive exits: 'not available' (before investigating why), 'I'll use the default' (before trying the requested method), 'cannot execute' (undiagnosed), 'package missing' (before installing), 'environment unsupported' (before checking), 'would you like me to try another approach?' (try the best safe alternative yourself), 'I don't know the payload' (capture the real requests and find out).\\n"
            "16. Claim requires evidence: a final answer that says a file was uploaded/verified/tested/packaged/deployed/built requires the corresponding SUCCESSFUL tool result earlier in this run. If the operation was only requested, acknowledged, or timed out, say exactly that (e.g. 'the upload was acknowledged but I did not receive a verified completion') — never claim success without the tool output."
        )""",
    "claim→evidence rule 16",
)

open(P, "w").write(s)
print("PATCH D COMPLETE")
