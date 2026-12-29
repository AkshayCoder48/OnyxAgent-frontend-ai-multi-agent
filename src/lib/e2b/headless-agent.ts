// ============================================================================
// HEADLESS SANDBOX AGENT — the "close and resume" orchestration loop.
//
// This module is the SERVER-side source of truth for the sandbox-resident
// agent: the Python runner script (written to /home/user/headless_runner.py
// and launched detached via `nohup python3 … &`), its protocol file paths,
// and the deploy version stamp (the same version-stamp pattern the sandbox
// detached-spawn launcher uses — see src/lib/e2b/detached-spawn.ts).
//
// WHY INSIDE THE SANDBOX: OnyxAgent's foreground loop lives in the browser
// tab, so closing the app kills it. Moving the loop into the sandbox means
// the user can press send, close the browser, switch off the computer (the
// sandbox keeps running on E2B's cloud for up to 24h), and return to the
// completed tool outputs + reasoning steps persisted in
// /home/user/chat_history.json.
//
// PROTOCOL (files inside the sandbox):
//   /home/user/.onyx/agent/run.json        — run config (prompt, LLM
//                                            endpoint/key/model, seed
//                                            messages, limits) — chmod 600
//   /home/user/.onyx/agent/runner-version  — deploy stamp (skip rewrites)
//   /home/user/headless_runner.py          — this script (version-stamped)
//   /home/user/chat_history.json           — full message history (seed +
//                                            the run's assistant/tool
//                                            turns), persisted EVERY round
//   /home/user/agent_status.json           — live status for UI polling
//   /home/user/background.log              — nohup stdout/stderr
//   /home/user/todos.json                  — runner + cron-script todos
//   /home/user/cron_output.log             — scheduled-task output (cron)
// ============================================================================

import type { Sandbox } from "@e2b/code-interpreter";

/** Bump when the runner script below changes — the deploy path rewrites the
 *  file into the sandbox whenever the stamp mismatches. v2: FR-1.3 api_key_pool
 *  rotation (429/401 → advance to the next key in the pool, up to 3 rotations).
 *  v3: native use_browser bridge (RETIRED in Task 65 — browser automation
 *  now runs through the cloak-browser skill via run_python/run_terminal).
 *  v7: EXECUTION-PROOF TELEMETRY (PRD §3/§7/§8) — every provider request
 *  emits observed lifecycle events (provider.request_started /
 *  stream_connected / first_token / response_received / request_failed /
 *  request_retry / model_fallback / degraded), every tool dispatch carries a
 *  stable idempotency key (tool_execution_id) + dispatch confirmation +
 *  measured duration, and a daemon heartbeat thread rewrites agent_status
 *  every 10s with live proof fields (runner_pid, last_event_id, provider
 *  stream state, first/last-token timestamps) — so "is the sandbox actually
 *  executing?" is answerable from OUTSIDE with observed facts, and the
 *  watchdog can distinguish a live long tool (fresh heartbeat) from a dead
 *  runner (stale status + pgrep miss). All event types/fields are ADDITIVE —
 *  byte-compatible with the v6 vocabulary the frontend already maps.
 *  v8 (Task 41 — Unified Execution PRD): PER-EXECUTION DIRECTORIES — a run
 *  that carries an exec_id executes inside /home/user/.onyx/exec/<exec_id>/
 *  (meta.json execution record + events.jsonl + history.json + result.json),
 *  so MANY executions can share one sandbox without overwriting each other
 *  (the shared-sandbox collision that destroyed chat A's run when chat B
 *  started one). Adds: the PRD execution state machine (queued/starting/
 *  running|thinking/executing_tools → completed/failed/cancelled, written to
 *  meta.json with per-state timestamps), a COOPERATIVE CANCEL FLAG (checked
 *  before every round, before every tool dispatch, on every heartbeat, and
 *  between stream chunks — cancellation no longer requires pkill, completed
 *  rounds are preserved), event `id`s (ev_<seq> alongside `i`), a terminal
 *  result.json, and failure CLASSIFICATION (provider_timeout /
 *  provider_auth / gateway_rejected / network_error / round_budget /
 *  cancelled — the stage-tagged errors the PRD demands instead of generic
 *  "Execution failed"). Runs WITHOUT exec_id keep the legacy paths —
 *  byte-compatible with old clients and the existing landing paths. */
export const HEADLESS_RUNNER_VERSION = 25; // 25: DeltaBatcher first-token flush (PRD §7 real-time streaming); 24: universal ask_user field + runner-side confirm gate (PRD-A); 23: unified `search` (Yandex-local-first chain) replaces the ddg-search proxy legs

export const RUNNER_PATH = "/home/user/headless_runner.py";
export const AGENT_DIR = "/home/user/.onyx/agent";
export const RUN_CONFIG_PATH = `${AGENT_DIR}/run.json`;
export const RUNNER_VERSION_PATH = `${AGENT_DIR}/runner-version`;
export const CHAT_HISTORY_PATH = "/home/user/chat_history.json";
export const AGENT_STATUS_PATH = "/home/user/agent_status.json";
export const AGENT_EVENTS_PATH = "/home/user/agent_events.jsonl";
export const BACKGROUND_LOG_PATH = "/home/user/background.log";
export const SANDBOX_TODOS_PATH = "/home/user/todos.json";
export const CRON_LOG_PATH = "/home/user/cron_output.log";

/**
 * The runner's NATIVE tool surface — the single source of parity between
 * this runner script and the app's dispatch (collectBridgeableTools
 * excludes exactly these names so a tool is never BOTH native and
 * bridged, and a native tool is never duplicated through the bridge).
 * web_search + web_fetch run NATIVELY inside the sandbox (the search leg
 * is server-proxied through app_url's /api/search; the fetch leg is
 * the sandbox's own egress) so research works with NO browser connected.
 * image_search + video_search are native too (v20 — the "no connected app
 * session answered within 40s" fix): the DDG i.js/v.js handshake runs
 * directly from the sandbox's own IP (the one egress DDG's WAF serves),
 * with the app's /api/search proxy as the rescue leg. v23: the LOCAL
 * yandex-scraper server (127.0.0.1:8000, warmed per-sandbox by the app)
 * is the PRIMARY engine for every search type — web/images/videos/
 * reverse_image/suggestions — with the app proxy, DDG and Miklium as
 * fallbacks behind it. push_workspace
 * / retrieve_workspace / git_commit / git_pull ALSO become native when the
 * run config carries an HF token (see register_native_hf_tools) — commit
 * to Hugging Face works headless, with the browser bridge as the fallback
 * for runs without credentials.
 */
export const RUNNER_NATIVE_TOOL_NAMES = [
  "run_terminal",
  "create_file",
  "write_file",
  "read_file",
  "edit_file",
  "list_folder",
  "manage_todo",
  "web_search",
  "web_fetch",
  "image_search",
  "video_search",
  "preview_image",
] as const;

/**
 * OBSOLETE — kept for reference only. The dispatch now bridges the FULL
 * registry (user directive: "give access to full registry of tool to ai"),
 * excluding nothing but the runner's native names themselves (RUNNER_NATIVE_TOOL_NAMES):
 * a tool executes in exactly one environment and native always wins. The
 * umbrellas (files/web/code_exec/todos) DO ship — the model gets both the
 * always-available native granular ops and the richer bridged umbrella
 * actions (ocr_document, send_file, image_search…).
 */

/** pgrep pattern for the runner process (bracket trick: the pattern never
 *  matches the probing shell's own cmdline). */
export const RUNNER_PGREP_PATTERN = "[h]eadless_runner.py";

/**
 * Deploy the headless-agent runner into a sandbox (version-stamped — a
 * matching stamp skips the rewrite). Lives here (not in the route) since
 * Task 41: the exec controller + the sched daemon deploy it too.
 */
export async function deployHeadlessRunner(sandbox: Pick<Sandbox, "files">): Promise<boolean> {
  try {
    let current: string | null = null;
    try {
      current = await sandbox.files.read(RUNNER_VERSION_PATH, { format: "text" });
    } catch {
      // not deployed yet
    }
    if (current && current.trim() === String(HEADLESS_RUNNER_VERSION)) {
      return false;
    }
    await sandbox.files.makeDir(AGENT_DIR).catch(() => {});
    await sandbox.files.write(RUNNER_PATH, HEADLESS_RUNNER_PY);
    await sandbox.files.write(RUNNER_VERSION_PATH, String(HEADLESS_RUNNER_VERSION));
    console.log(`[sandbox] deployed headless runner v${HEADLESS_RUNNER_VERSION} to ${RUNNER_PATH}`);
    return true;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to deploy the headless agent runner: ${errMsg}`);
  }
}

export const HEADLESS_RUNNER_PY = String.raw`#!/usr/bin/env python3
# ============================================================================
# OnyxAgent headless orchestrator — runs INSIDE the E2B sandbox as a detached
# (nohup) process. Reads .onyx/agent/run.json, runs the LLM tool-loop against
# the configured chat-completions endpoint, executes sandbox-native tools,
# and persists progress to chat_history.json + agent_status.json so the app
# UI can sync whenever the user returns — even hours later.
#
# STDLIB ONLY (json/os/subprocess/time/urllib) — no pip install, boots in
# well under a second.
# ============================================================================

import base64
import concurrent.futures
import gzip
import hashlib
import json
import os
import re as _re
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

HOME = os.environ.get("ONYX_HOME") or "/home/user"
CONFIG_PATH = HOME + "/.onyx/agent/run.json"
HISTORY_PATH = HOME + "/chat_history.json"
STATUS_PATH = HOME + "/agent_status.json"
TODOS_PATH = HOME + "/todos.json"
EVENTS_PATH = HOME + "/agent_events.jsonl"
META_PATH = None        # per-execution record (v8; None = legacy run)
RESULT_PATH = None      # per-execution terminal result (v8)
CANCEL_PATH = None      # per-execution cooperative-cancel flag (v8)
CHECKPOINT_PATH = HOME + "/.onyx/agent/checkpoint.json"
CHECKPOINT_PREV_PATH = HOME + "/.onyx/agent/checkpoint.prev.json"
TOOL_LEDGER_PATH = HOME + "/.onyx/agent/tool_ledger.json"
CHECKPOINT_SEQ = 0
TOOL_LEDGER = {}
EXEC_ID = ""            # "" = legacy single-run mode (old paths)
EXEC_DIR = ""           # /home/user/.onyx/exec/<exec_id> when set
CONVERSATION_ID = ""
SANDBOX_ID = ""


def configure_paths(cfg):
    """v8/v14/v17: route a run that carries exec_id into its OWN directory under
    .onyx/exec/ — every state/event/history/checkpoint/ledger/result write lands
    inside it, so concurrent executions in one sandbox are fully isolated."""
    global EXEC_ID, EXEC_DIR, HISTORY_PATH, STATUS_PATH, EVENTS_PATH
    global META_PATH, RESULT_PATH, CANCEL_PATH, CONFIG_PATH
    global CHECKPOINT_PATH, CHECKPOINT_PREV_PATH, TOOL_LEDGER_PATH
    global CONVERSATION_ID, SANDBOX_ID
    CONVERSATION_ID = str(cfg.get("conversation_id") or "")
    SANDBOX_ID = str(cfg.get("sandbox_id") or os.environ.get("E2B_SANDBOX_ID") or "")
    exec_id = str(cfg.get("exec_id") or "").strip()
    if not exec_id:
        return False
    EXEC_ID = exec_id
    EXEC_DIR = HOME + "/.onyx/exec/" + exec_id
    CONFIG_PATH = EXEC_DIR + "/run.json"  # concurrent runs never share a config
    HISTORY_PATH = EXEC_DIR + "/history.json"
    STATUS_PATH = EXEC_DIR + "/status.json"
    EVENTS_PATH = EXEC_DIR + "/events.jsonl"
    META_PATH = EXEC_DIR + "/meta.json"
    RESULT_PATH = EXEC_DIR + "/result.json"
    CANCEL_PATH = EXEC_DIR + "/cancel"
    CHECKPOINT_PATH = EXEC_DIR + "/checkpoint.json"
    CHECKPOINT_PREV_PATH = EXEC_DIR + "/checkpoint.prev.json"
    TOOL_LEDGER_PATH = EXEC_DIR + "/tool_ledger.json"
    try:
        os.makedirs(EXEC_DIR, exist_ok=True)
    except Exception:
        pass
    return True

RUNNER_VERSION = 25
# USER DIRECTIVE: "remove the limit of 24 rounds" — the round budget is now
# effectively unlimited; the real bound is the wall-clock execution window.
MAX_ROUNDS_DEFAULT = 400
TOOL_TIMEOUT_DEFAULT = 300
TOOL_TIMEOUT_MAX = 900
LLM_TIMEOUT_SECONDS = 240
# RETRY POLICY (user directive: "retry 5 times, detect the type of error"):
# 6 total attempts = the initial try + up to 5 retries. Only TRANSIENT
# classes retry (see _classify_llm_error): rate limits honor the
# provider's Retry-After; 5xx/network/timeout failures back off
# exponentially; structural failures (auth, bad request, not-found) and a
# stream that already delivered content fail on the FIRST attempt.
LLM_RETRIES = 6
# STALL LIMIT (V2 continuation fix): the worst LEGITIMATE silent stretch in
# one round is a 900s tool + 6x240s provider attempts + retry backoffs
# (~50 min). Past 45 minutes with ZERO progress (no event, token, round or
# tool result) the run is a zombie — a hung main thread whose heartbeat
# thread still beats. The heartbeat watchdog below lands an honest failure
# at that point; the client's sustained-stall landing is the second line.
# NEVER AUTO-STOP AI WORK (user directive 2026-12-17): mark_progress() only
# fires on events/tool boundaries, so ONE long silent tool (a multi-hour
# ffmpeg render, a big crawl, training) used to trip the 45-minute stall
# watchdog and kill the whole run. 4h default (env-overridable) keeps the
# valve for genuinely hung main threads while leaving real long work alone.
RUN_STALL_LIMIT_SECONDS = int(os.environ.get("ONYX_RUN_STALL_LIMIT_SECONDS", 4 * 3600))
TOOL_RESULT_MAX_CHARS = 60000
READ_CHUNK_CHARS = 24000

# ---------------------------------------------------------------------------
# Tool schemas (OpenAI function format) — the sandbox-native surface. These
# are ALL sandbox-confined operations (terminal + filesystem inside the
# sandbox + the todos manifest + the sandbox-resident browser driver
# via its file protocol), which is what makes an UNATTENDED loop safe: there
# is no host access from in here.
# ---------------------------------------------------------------------------
TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "preview_image",
            "description": "Display an image inline in the chat for the user. Display-only: nothing is analyzed. Pass url (http/https), base64 (data URI), or path (a workspace file — it is read and embedded automatically).",
            "parameters": {
                "type": "object",
                "properties": {
                    "url": {"type": "string", "description": "HTTP/HTTPS image URL to show (or a workspace path — same as path)."},
                    "base64": {"type": "string", "description": "Base64 data URI of the image (data:image/...;base64,...)."},
                    "path": {"type": "string", "description": "Workspace image file to show (e.g. 'uploads/photo.jpg'). Read and embedded automatically."},
                    "alt": {"type": "string", "description": "Optional caption shown under the image."},
                },
                "required": [],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "run_terminal",
            "description": "Run a shell command in the sandbox workspace (/home/user). Supports pipes, &&, redirection. Use for git, npm, pip, grep, system queries, installing packages, running scripts.",
            "parameters": {
                "type": "object",
                "properties": {
                    "command": {"type": "string", "description": "The shell command to execute."},
                    "timeout_seconds": {"type": "integer", "description": "Optional timeout in seconds (default 300, max 900)."},
                },
                "required": ["command"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "create_file",
            "description": "Create (or fully overwrite) a file in the sandbox workspace with the given content. Parent folders are created automatically.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "Workspace-relative path, e.g. 'projects/app/main.py'."},
                    "content": {"type": "string", "description": "The full file content to write."},
                },
                "required": ["path", "content"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "read_file",
            "description": "Read a text file from the sandbox workspace. Large files are truncated.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "Workspace-relative path."},
                },
                "required": ["path"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "edit_file",
            "description": "Replace text inside a workspace file. Supports find/replace (with replace_all, default true) or old_text/new_text (first occurrence). Errors when target text is not found.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "Workspace-relative path."},
                    "old_text": {"type": "string", "description": "Exact text to find (legacy alias for find)."},
                    "new_text": {"type": "string", "description": "Replacement text (legacy alias for replace)."},
                    "find": {"type": "string", "description": "Exact substring to find."},
                    "replace": {"type": "string", "description": "Replacement text."},
                    "replace_all": {"type": "boolean", "description": "Replace all occurrences when using find/replace (default true)."},
                },
                "required": ["path"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "list_folder",
            "description": "List a folder in the sandbox workspace with file sizes.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "Workspace-relative path (default '.')."},
                },
                "required": [],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "manage_todo",
            "description": "Manage the run's todo list (persisted to /home/user/todos.json and synced live to the UI). Action is optional and inferred when omitted: {title} creates a todo, {id, status} updates status, {id} removes, {} lists, {action: 'clear'} clears all. Status: not_planned | in_progress | done | not_done.",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["list", "add", "create", "update", "remove", "delete", "clear"]},
                    "operation": {"type": "string", "description": "Alias for action."},
                    "id": {"type": "string", "description": "Todo id (for update/remove)."},
                    "todo_id": {"type": "string", "description": "Alias for id."},
                    "todoId": {"type": "string", "description": "Alias for id."},
                    "title": {"type": "string", "description": "Title (for add/create/update)."},
                    "content": {"type": "string", "description": "Alias for title."},
                    "description": {"type": "string", "description": "Optional details."},
                    "status": {"type": "string", "description": "Status: not_planned | in_progress | done | not_done (common aliases like pending/completed accepted)."},
                },
                "required": [],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "web_search",
            "description": "Search the web for current information — news, docs, prices, library APIs, anything you cannot verify from context. Runs through the app's server-side search proxy (LangSearch/Miklium/DuckDuckGo fallbacks). ALWAYS prefer this over answering from stale training data; time-sensitive or unverifiable claims REQUIRE it.",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "The search query (keywords work better than sentences)."},
                },
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "image_search",
            "description": "Search for images. Returns image URLs, thumbnails, dimensions, and source pages. Runs NATIVELY from the sandbox (DuckDuckGo, the same engine the in-app tool uses) — works with no browser connected. Use when the user wants pictures, photos, diagrams, or visual content.",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "Image search query"},
                    "limit": {"type": "number", "description": "Max results (default 10, max 50)"},
                    "safeSearch": {"type": "boolean", "description": "true filters adult/explicit content; false returns fully unfiltered results. Omit for the deployment default."},
                },
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "video_search",
            "description": "Search for videos. Returns video titles, URLs, thumbnails, durations, and channel info. Runs NATIVELY from the sandbox (DuckDuckGo, the same engine the in-app tool uses) — works with no browser connected. Use when the user wants videos, tutorials, or multimedia content.",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "Video search query"},
                    "limit": {"type": "number", "description": "Max results (default 10, max 50)"},
                    "safeSearch": {"type": "boolean", "description": "true filters adult/explicit content; false returns fully unfiltered results. Omit for the deployment default."},
                },
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "web_fetch",
            "description": "Fetch a web page and return its readable text (HTML is stripped). The DEFAULT for reading articles, documentation pages and JSON/XML APIs. Use it for any URL before falling back to run_terminal curl (which is only for cases this tool cannot handle: downloads, custom headers, non-http protocols).",
            "parameters": {
                "type": "object",
                "properties": {
                    "url": {"type": "string", "description": "The absolute http(s) URL to fetch."},
                    "max_chars": {"type": "integer", "description": "Optional cap on returned text (default 12000)."},
                },
                "required": ["url"],
            },
        },
    },

]

# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------

def now():
    return time.time()

def read_json(path, default):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default

def write_json(path, data):
    """Atomic-ish write: temp file + rename, so a poller never sees a
    half-written file even if we crash mid-flush."""
    tmp = path + ".tmp"
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2, ensure_ascii=False)
        os.replace(tmp, path)
    except Exception as exc:
        log("write_json failed for %s: %s" % (path, exc))

def log(message):
    try:
        print("[onyx-runner] %s" % message, flush=True)
    except Exception:
        pass

# ---------------------------------------------------------------------------
# Tool-Execution PRD (2026-11-28): argument validation + retry budget.
#
# The TS runtime (runtime.ts) enforces these gates for FOREGROUND turns;
# the detached runner is a SEPARATE execution environment with its own
# dispatch loop, so it needs the same two gates inline. Both are
# deliberately tiny: schema-lite validation (the keywords our TOOLS array
# actually uses) and a literal-repetition budget. They share the same
# structured error shapes as the TS side so the MODEL sees one contract.
# ---------------------------------------------------------------------------

_TOOL_SCHEMAS = {
    t["function"]["name"]: t["function"].get("parameters") or {}
    for t in TOOLS
    if isinstance(t, dict) and isinstance(t.get("function"), dict)
}

def _validate_tool_args(name, args):
    """Schema-lite pre-dispatch validation (PRD Issue 4 / Test A).
    Returns (ok, issue) — issue is a dict with code/field/message when
    invalid. NEVER raises: an unreadable schema validates True."""
    schema = _TOOL_SCHEMAS.get(name) or {}
    if not isinstance(args, dict):
        return False, {"code": "MISSING_REQUIRED_FIELD", "field": "arguments",
                       "message": "Tool arguments must be a JSON object."}
    required = schema.get("required") or []
    props = schema.get("properties") or {}
    for r in required:
        v = args.get(r)
        if v is None or v == "" or (isinstance(v, str) and not v.strip()):
            return False, {"code": "MISSING_REQUIRED_FIELD", "field": str(r),
                           "message": "The %s argument is required%s." % (
                               r, " (it was sent as an empty string)" if v == "" else "")}
    for k, v in args.items():
        ps = props.get(k)
        if not isinstance(ps, dict) or v is None:
            continue
        t = ps.get("type")
        if isinstance(t, str) and not _type_matches(v, t):
            return False, {"code": "INVALID_TYPE", "field": str(k),
                           "message": "Field '%s' must be of type %s." % (k, t)}
        enum = ps.get("enum")
        if isinstance(enum, list) and enum and v not in enum:
            return False, {"code": "INVALID_VALUE", "field": str(k),
                           "message": "Field '%s' must be one of: %s." % (k, ", ".join(str(x) for x in enum))}
    return True, None

def _type_matches(value, declared):
    if declared == "string":
        return isinstance(value, str)
    if declared == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    if declared == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if declared == "boolean":
        return isinstance(value, bool)
    if declared == "array":
        return isinstance(value, list)
    if declared == "object":
        return isinstance(value, dict)
    return True  # unknown type keyword — not enforced

def _canonical_json(value):
    """Order-insensitive serialization for the repetition key."""
    if isinstance(value, dict):
        return "{" + ",".join(
            "%s:%s" % (json.dumps(k, sort_keys=True), _canonical_json(value[k]))
            for k in sorted(value.keys())) + "}"
    if isinstance(value, list):
        return "[" + ",".join(_canonical_json(x) for x in value) + "]"
    return json.dumps(value, sort_keys=True)

MAX_IDENTICAL_FAILURES = 3
MAX_RUN_FAILURES = 25

class RetryBudget:
    """Literal-repetition budget (PRD Issue 3 / Test C) — the runner-side
    twin of the TS RetryBudget. 1st failure advises, 2nd demands a
    strategy change, 3rd+ is refused before dispatch."""

    def __init__(self):
        self.failures = {}
        self.total = 0

    @staticmethod
    def key(name, args):
        return name + "#" + _canonical_json(args)

    def check(self, name, args):
        """('allow', None) | ('advise', tier_msg) | ('block', message)."""
        if self.total >= MAX_RUN_FAILURES:
            return "block", (
                "This run has already recorded %d failed tool dispatches — the attempt budget is "
                "exhausted. Summarize what was attempted and why it failed, and report the task "
                "as BLOCKED with the specific blocker." % self.total)
        n = self.failures.get(self.key(name, args), 0)
        if n == 0:
            return "allow", None
        if n == 1:
            return "advise", (
                "[RECOVERY NOTICE] An identical %s call already failed once. READ the error, "
                "identify the failure category, and fix the cause before retrying." % name)
        if n == 2:
            return "advise", (
                "[RECOVERY NOTICE — STRATEGY CHANGE REQUIRED] The identical %s call has now "
                "failed twice. Retrying it unchanged will be BLOCKED. Change the arguments, "
                "use a different tool, or report the task as BLOCKED." % name)
        return "block", (
            "This EXACT call (%s with identical arguments) has already failed %d times and was "
            "NOT dispatched again. Choose a different approach or report the task as BLOCKED "
            "with this failure as the blocker." % (name, n))

    def record_failure(self, name, args):
        k = self.key(name, args)
        self.failures[k] = self.failures.get(k, 0) + 1
        self.total += 1

    def record_success(self, name, args):
        self.failures.pop(self.key(name, args), None)


# ---------------------------------------------------------------------------
# APPROACH-LOOP CONTROLLER (Anti-Repetition Inference PRD, 2026-12-29).
#
# The user-reported failure: the model generated dozens of NEARLY identical
# sentences ("Let me try fetching the generator page through a different
# approach / a different proxy / different headers…") — the literal
# RetryBudget never tripped because the SECONDARY arguments differ each
# time, and the TS-side exact-signature guard never fired because the
# narration is re-worded every round. This controller watches the loop at
# the APPROACH level:
#
#   · an APPROACH = (tool, primary target) — the URL host+path for web
#     tools, the file path for file tools, the command head for terminals.
#     Secondary variations (proxy, headers, method, retries) are the SAME
#     approach: "fetch X through another proxy" is re-attempting X.
#   · near-duplicate narration: Jaccard token-set similarity over the last
#     rounds' narrations (stopwords stripped) — re-worded "Let me try…"
#     variants score >= 0.6 against each other.
#   · no-new-evidence rounds: narration near-duplicate + every approach
#     this round already attempted before (or no tool call at all).
#
# Escalation (mirrors the TS guard's contract):
#   first pattern  → inject the ATTEMPTED-APPROACHES memory (PRD §9 —
#                    compact task-state: what was tried, what came back)
#                    and demand a genuinely different action or an honest
#                    BLOCKED report;
#   pattern again  → STOP the turn with an honest limitation notice
#                    listing the attempted approaches and their outcomes.
#                    Never fabricated progress; the real history survives.
#
# Legitimate retries stay allowed: a genuinely different target, or a
# successful different action in between, resets the counters.

# Words that re-wording machines swap between — stripping them makes
# "try fetching through a different proxy" and "attempt to fetch with
# different headers" compare as (almost) the same token set.
_APPROACH_STOPWORDS = frozenset((
    "a", "an", "the", "this", "that", "these", "those", "it", "its",
    "i", "ill", "will", "we", "you", "me", "my", "our", "let", "lets",
    "try", "trying", "tried", "attempt", "attempting", "attempted",
    "different", "another", "alternative", "other", "again", "now",
    "next", "then", "also", "just", "simply", "please", "maybe",
    "look", "looking", "check", "checking", "see", "seeing",
    "fetch", "fetching", "get", "getting", "grab", "grabbing",
    "examine", "examining", "inspect", "inspecting", "read", "reading",
    "find", "finding", "search", "searching", "through", "via", "using",
    "use", "using", "with", "without", "for", "to", "of", "on", "in",
    "at", "by", "from", "and", "or", "but", "so", "if", "when", "while",
    "approach", "method", "way", "strategy", "page", "site", "website",
    "source", "code", "token", "first", "more", "carefully", "one",
    # the route-variation words the re-wording machine swaps between
    "proxy", "proxies", "header", "headers", "setting", "settings",
    "route", "option", "variant", "once", "time", "new", "few", "moment",
))

def _narration_tokens(text):
    """Stopword-stripped, lowercase content token set of a narration."""
    words = _re.findall(r"[a-z0-9_]+", str(text or "").lower())
    return frozenset(w for w in words if w not in _APPROACH_STOPWORDS and len(w) > 2)

def _near_duplicate(a, b):
    """Containment similarity: |A n B| / min(|A|, |B|). A narration whose
    core tokens are a SUBSET of a previous round's (or vice versa) is the
    same intent with extra variation words -- exactly the 'Let me try...
    through a different proxy / with different headers' class. Jaccard
    would score it 0.5 and miss it; containment scores it 1.0."""
    if not a or not b:
        return False
    inter = len(a & b)
    return inter / float(min(len(a), len(b))) >= NARRATION_SIMILARITY_THRESHOLD

# Primary-target extractors: normalize the target so secondary-arg
# variations collapse onto ONE approach key.
def _primary_target(name, args):
    a = args if isinstance(args, dict) else {}
    for k in ("url", "link", "page", "address", "endpoint"):
        v = a.get(k)
        if isinstance(v, str) and v.strip():
            m = _re.match(r"^https?://([^/?#]+)([^?#]*)", v.strip().lower())
            if m:
                host = m.group(1)
                host = host[4:] if host.startswith("www.") else host
                path = m.group(2).rstrip("/")
                return host + path
            return v.strip().lower().rstrip("/")
    for k in ("path", "file_path", "file", "target", "name"):
        v = a.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip().lstrip("./").lower()
    for k in ("command", "cmd", "script", "code"):
        v = a.get(k)
        if isinstance(v, str) and v.strip():
            head = " ".join(v.split()[:4]).lower()
            return head
    v = a.get("query") or a.get("q")
    if isinstance(v, str) and v.strip():
        return " ".join(v.split()[:8]).lower()
    return _canonical_json(a)[:120]

NARRATION_SIMILARITY_THRESHOLD = 0.6   # containment - same core tokens
NEAR_DUP_WINDOW = 8                    # compare against the recent rounds
MAX_APPROACH_ATTEMPTS = 3              # same (tool, target) re-attempts
                                         # (matches RetryBudget: 2 advisories, then block)
MAX_NO_EVIDENCE_ROUNDS = 3             # near-dup narration w/o new evidence

class ApproachLoopController:
    """Approach-level repetition detection (PRD §3/§5) — the narration and
    retry layers above stay untouched; this one catches the NEAR-duplicate
    class both of them miss."""

    def __init__(self):
        self.approaches = {}     # key -> {"attempts": int, "last_ok": bool}
        self.recent_narrations = []  # list of frozenset tokens
        self.no_evidence_streak = 0
        self.nudged = False

    def approach_key(self, name, args):
        return str(name or "") + "|" + _primary_target(name, args)

    def summarize_attempts(self, limit=10):
        """The PRD §9 investigation memory — a compact, accurate list of
        what was tried and what came back (never the whole history)."""
        rows = []
        for k, info in self.approaches.items():
            if info["attempts"] < 1:
                continue
            tool, target = k.split("|", 1)
            outcome = "ok" if info.get("last_ok") else "failed/unchanged"
            rows.append((info["attempts"], tool, target, outcome))
        rows.sort(key=lambda r: -r[0])
        if not rows:
            return "  (no tool approaches recorded this run)"
        lines = []
        for attempts, tool, target, outcome in rows[:limit]:
            target = (target[:70] + "...") if len(target) > 70 else target
            lines.append("  - %s -> %s (%d attempt(s), last outcome: %s)"
                         % (tool, target, attempts, outcome))
        return "\n".join(lines)

    def record_round(self, narration, tool_calls, tool_results_ok):
        """Call once per completed round with the round's narration and
        the (name, args) calls it made plus which of them succeeded."""
        calls = []
        for tc in (tool_calls or []):
            fn = tc.get("function") if isinstance(tc, dict) else None
            if not isinstance(fn, dict):
                continue
            raw = fn.get("arguments")
            if isinstance(raw, str):
                try:
                    raw = json.loads(raw)
                except Exception:
                    raw = {}
            calls.append((fn.get("name") or "", raw or {}))
        # Narration near-duplicate detection.
        tokens = _narration_tokens(narration)
        near_dup = False
        if tokens:
            for prev in self.recent_narrations[-NEAR_DUP_WINDOW:]:
                if _near_duplicate(tokens, prev):
                    near_dup = True
                    break
            self.recent_narrations.append(tokens)
            if len(self.recent_narrations) > NEAR_DUP_WINDOW * 2:
                self.recent_narrations = self.recent_narrations[-NEAR_DUP_WINDOW * 2:]
        # Approach bookkeeping.
        any_new_ok = False
        any_new_target = False
        for name, args in calls:
            k = self.approach_key(name, args)
            info = self.approaches.get(k)
            if info is None:
                any_new_target = True
                info = {"attempts": 0, "last_ok": False}
                self.approaches[k] = info
            info["attempts"] += 1
        for i, (name, args) in enumerate(calls):
            k = self.approach_key(name, args)
            ok = bool(tool_results_ok[i]) if i < len(tool_results_ok) else False
            self.approaches[k]["last_ok"] = ok
            if ok:
                any_new_ok = True
        # The streak: near-duplicate narration AND (no call at all, or no
        # first-time approach, or nothing succeeded). Genuinely new work
        # (a new target or a success) resets it.
        repeated_only = (not calls) or (not any_new_target and not any_new_ok)
        if near_dup and repeated_only:
            self.no_evidence_streak += 1
        else:
            self.no_evidence_streak = 0

    def evaluate(self):
        """('allow', None) | ('nudge', message) | ('stop', message)."""
        # Hard approach cap first: the same (tool, target) hammered even
        # with narration changes is the reported failure class.
        hot = [(k, v) for k, v in self.approaches.items() if v["attempts"] >= MAX_APPROACH_ATTEMPTS and not v.get("last_ok")]
        if hot and not self.nudged:
            self.nudged = True
            return "nudge", self._nudge_message(hot)
        if self.no_evidence_streak >= MAX_NO_EVIDENCE_ROUNDS and not self.nudged:
            self.nudged = True
            return "nudge", self._nudge_message(hot)
        if ((hot and len(hot) >= 1 and self.no_evidence_streak >= 1)
                or self.no_evidence_streak >= MAX_NO_EVIDENCE_ROUNDS + 2):
            return "stop", self._stop_message(hot)
        return "allow", None

    def _nudge_message(self, hot):
        lines = [
            "[PROGRESS AUDIT — REPETITION DETECTED] The last rounds re-attempted "
            "the same operation with different wording or minor argument changes, "
            "without new successful results. Approaches already tried THIS RUN:",
            self.summarize_attempts(),
            "DO NOT attempt any of the above again unless you have NEW information "
            "that changes the situation. Either (a) take a genuinely DIFFERENT "
            "action — a different tool, a different TARGET, or a different strategy "
            "for the obstacle — or (b) if every viable approach is exhausted, STOP "
            "and give the final answer reporting the task as BLOCKED, listing what "
            "you tried and the exact errors returned. Repeating a listed approach "
            "again will end this run automatically.",
        ]
        return "\n".join(lines)

    def _stop_message(self, hot):
        rows = []
        for k, v in sorted(hot, key=lambda kv: -kv[1]["attempts"])[:6]:
            tool, target = k.split("|", 1)
            target = (target[:70] + "...") if len(target) > 70 else target
            rows.append("%s -> %s (%d attempts, no success)" % (tool, target, v["attempts"]))
        detail = "; ".join(rows) if rows else "the same steps with no new evidence"
        return ("Attempted approaches: " + detail
                + ". The loop was stopped automatically to prevent endless "
                  "repetition; nothing was lost — all completed work is above.")


def _result_is_error(result):
    """True when a handler's result indicates failure: the runner's string
    convention ('error: …') or a structured {success: false} / {error: …}
    envelope (use_browser, …). Used only for budget bookkeeping."""
    if isinstance(result, str):
        return result.startswith("error:")
    if isinstance(result, dict):
        if result.get("success") is False:
            return True
        err = result.get("error")
        if isinstance(err, dict) and err.get("type"):
            return True
    return False

# ---------------------------------------------------------------------------
# Live event log (agent_events.jsonl) — the run's REPLAY STREAM.
#
# The app's SSE bridge tails this file and forwards events to the browser in
# real time (PRD "Real-Time Sandbox-to-UI Streaming"); "i" is the 1-based
# event id used as the SSE Last-Event-ID so a reconnect replays exactly the
# missing tail (refresh mid-run loses nothing). One JSON object per line,
# append-only within a run; a NEW run truncates the file. Event types mirror
# the app's AgentEvent vocabulary so the client maps them 1:1.
# ---------------------------------------------------------------------------

EVENT_SEQ = 0
LAST_PROGRESS_AT = None   # wall clock of the last REAL execution activity

def _progress_ms():
    """The progress marker in the SAME ms-int convention every other
    timestamp in status/meta uses (LAST_PROGRESS_AT itself is a seconds
    float — internal comparisons only)."""
    return int(LAST_PROGRESS_AT * 1000) if LAST_PROGRESS_AT is not None else None

def mark_progress():
    """Stamp real progress (an event, a round, a tool result, a token).
    The heartbeat mirrors this into meta so the outside world can tell a
    PROGRESSING run from a hung one whose heartbeat still beats."""
    global LAST_PROGRESS_AT
    LAST_PROGRESS_AT = now()

def emit_event(etype, data=None):
    global EVENT_SEQ
    EVENT_SEQ += 1
    mark_progress()
    entry = {
        "i": EVENT_SEQ,
        "id": "ev_%d" % EVENT_SEQ,  # v8: stable event id alongside the seq
        "type": etype,
        "ts": int(now() * 1000),
    }
    if EXEC_ID:
        entry["exec_id"] = EXEC_ID
    if RUN_ID:
        entry["run_id"] = RUN_ID
    if data is not None:
        entry["data"] = data
    try:
        with open(EVENTS_PATH, "a", encoding="utf-8") as f:
            f.write(json.dumps(entry, ensure_ascii=False) + "\n")
    except Exception:
        pass  # the event log is a live-view convenience — never fatal

def reset_events():
    """Fresh stream per run (the previous run's events are already landed in
    chat_history.json — the authoritative source of truth)."""
    global EVENT_SEQ
    EVENT_SEQ = 0
    try:
        with open(EVENTS_PATH, "w", encoding="utf-8") as f:
            f.write("")
    except Exception:
        pass

# ---------------------------------------------------------------------------
# EXECUTION-PROOF TELEMETRY (v7, PRD §3/§7/§8). PROOF is the runner's live
# observed state — every field is stamped by an ACTUAL event (a connected
# socket, an arrived token, a dispatched handler), never an assumption. It
# rides agent_status.json so the outside world can answer "is the sandbox
# really executing?" with facts: runner pid, provider stream state, first /
# last token timestamps, the in-flight tool's idempotency key.
# ---------------------------------------------------------------------------

PROOF = {
    "request_id": None,        # id of the CURRENT (or last) provider request
    "stream_state": "idle",    # idle | connecting | streaming | non_stream | failed
    "first_token_at": None,    # ms — first arrived token/reasoning/tool_call fragment
    "last_token_at": None,     # ms — most recent arrived fragment (staleness = stalled)
    "tool_execution_id": None, # texec_<call_id> of the in-flight (or last) tool
    "tool_name": None,
    "round": 0,
}
LAST_STATUS = None            # last status payload write_status produced
HEARTBEAT_STOP = threading.Event()

def new_request_id():
    return "req_" + os.urandom(6).hex()

def proof_status_fields():
    return {
        "runner_pid": os.getpid(),
        "last_event_id": EVENT_SEQ,
        "provider_request_id": PROOF["request_id"],
        "provider_stream": PROOF["stream_state"],
        "first_token_at": PROOF["first_token_at"],
        "last_token_at": PROOF["last_token_at"],
        "current_tool_execution_id": PROOF["tool_execution_id"],
        "last_progress_at": _progress_ms(),
    }

def _heartbeat_loop():
    """Daemon heartbeat (v7): rewrite agent_status.json every 10s while the
    run is active. Without it last_update FROZE for the whole duration of a
    long tool call (status only changed on stage transitions), so an outside
    watcher could not tell a live 5-minute terminal run from a dead runner.
    The heartbeat carries the proof fields, so token staleness (provider
    quiet) is observable separately from process liveness."""
    while not HEARTBEAT_STOP.wait(10.0):
        snapshot = LAST_STATUS
        if not snapshot or snapshot.get("status") not in ("running", "starting"):
            return
        # STALL WATCHDOG (V2 continuation fix): heartbeat freshness proves
        # the PROCESS is alive, not that the RUN is progressing. A hung
        # main thread (a socket that died when the sandbox was paused
        # mid-run, a tool that ignored its bounds) leaves this heartbeat
        # beating forever — the outside world would watch a "running" run
        # that never produces another event. Land an honest failure at the
        # stall limit and exit hard (the main thread is the hang; killing
        # the process is the only way out). The adoption then lands a real
        # error instead of polling a zombie (PRD: never display a fake
        # working state for a dead worker).
        try:
            if (LAST_PROGRESS_AT is not None
                    and META_STATE in ("running", "thinking", "executing_tools",
                                       "waiting_tool")
                    and now() - LAST_PROGRESS_AT > RUN_STALL_LIMIT_SECONDS):
                stalled_for = int(now() - LAST_PROGRESS_AT)
                stall_error = ("The run stalled — no progress for %d seconds "
                               "(a dead connection or a hung tool)." % stalled_for)
                write_result("failed", error=stall_error, error_code="stalled")
                write_meta("failed", stage="stalled",
                           error=stall_error, error_code="stalled",
                           note="stall watchdog — heartbeat kept beating but the run made no progress")
                emit_event("run.failed", {
                    "error": "stalled: no progress for %ds" % stalled_for,
                    "stalled_for_seconds": stalled_for,
                })
                stop_heartbeat()
                os._exit(3)
        except Exception:
            pass  # the watchdog itself must never break the heartbeat
        try:
            payload = dict(snapshot)
            payload["last_update"] = int(now() * 1000)
            payload.update(proof_status_fields())
            write_json(STATUS_PATH, payload)
            # v8: the meta record heartbeats alongside the status file — an
            # outside watcher reads ONE document with state + liveness +
            # the cancel flag (checked here too, so even a long silent tool
            # loop notices cancellation within one heartbeat period).
            if cancel_requested():
                write_meta("cancelled", stage="cancelling",
                           note="cancel flag noticed by the heartbeat")
            else:
                write_meta(META_STATE, stage=META_STAGE)
        except Exception:
            pass  # the heartbeat is diagnostic — never fatal

def start_heartbeat():
    HEARTBEAT_STOP.clear()
    threading.Thread(target=_heartbeat_loop, daemon=True).start()

def stop_heartbeat():
    HEARTBEAT_STOP.set()

# ---------------------------------------------------------------------------
# v8 (Task 41 — Unified Execution PRD): the per-execution META record + the
# COOPERATIVE CANCEL FLAG.
#
# meta.json is the EXECUTION RECORD the controller reads: PRD states
# (queued → starting → running{thinking|executing_tools} →
# completed|failed|cancelled, plus transient reconnecting/recovering set by
# the controller), each with its own timestamp, attempt counts, tool counts,
# and the failure CLASS (stage-tagged, never a generic "Execution failed").
#
# The cancel flag is cooperative: the controller writes <exec>/cancel, the
# runner notices it before every round, before every tool dispatch, on every
# heartbeat, and between stream chunks — then stops cleanly, PRESERVING all
# completed rounds (the PRD's "never blindly rerun / preserve completed
# operations" rule). pkill remains only as the controller's last-resort
# fallback after the cooperative grace expires.
# ---------------------------------------------------------------------------

STATE_TS = {}
CANCEL_NOTICED = False
META_STATE = "running"   # the PRD state the heartbeat mirrors into meta.json
META_STAGE = None


def set_meta_state(state, stage=None):
    """Record the current PRD execution state + stage (mirrored into meta.json
    by the heartbeat and at every transition below)."""
    global META_STATE, META_STAGE
    META_STATE = state
    META_STAGE = stage

VALID_META_STATES = (
    "queued", "starting", "running", "thinking", "executing_tools",
    "waiting_tool", "reconnecting", "recovering",
    "completed", "failed", "cancelled",
)

def write_meta(state, stage=None, **extra):
    """Write the per-execution record (legacy runs: no-op — status.json keeps
    serving them exactly as before)."""
    if not META_PATH:
        return
    ts = int(now() * 1000)
    if state not in STATE_TS:
        STATE_TS[state] = ts
    try:
        meta = read_json(META_PATH, {}) or {}
        if not isinstance(meta, dict):
            meta = {}
        meta.update({
            "exec_id": EXEC_ID,
            "run_id": RUN_ID,
            "state": state,
            "stage": stage,
            "state_ts": dict(STATE_TS),
            "updated_at": ts,
            "heartbeat_at": ts,
            "last_progress_at": _progress_ms(),
            "runner_pid": os.getpid(),
            "runner_alive": True,
            "cancel_requested": CANCEL_NOTICED,
            "last_event_seq": EVENT_SEQ,
            "checkpoint_seq": CHECKPOINT_SEQ,
            "completed_tools_count": len(TOOL_LEDGER),
        })
        meta.update(extra)
        write_json(META_PATH, meta)
    except Exception:
        pass  # the meta record is diagnostic — never fatal

def _sha256_json(obj):
    raw = json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()

def load_tool_ledger():
    """v14: load persisted tool idempotency ledger so resumed runs never
    re-execute already-completed tool calls."""
    global TOOL_LEDGER
    TOOL_LEDGER = {}
    try:
        if TOOL_LEDGER_PATH and os.path.exists(TOOL_LEDGER_PATH):
            with open(TOOL_LEDGER_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                TOOL_LEDGER = data
    except Exception:
        TOOL_LEDGER = {}

def record_tool_ledger(call_id, tool_execution_id, name, result, ok, duration_ms):
    """v14: atomically record a completed tool result in the idempotency ledger."""
    if not call_id or not TOOL_LEDGER_PATH:
        return
    try:
        TOOL_LEDGER[call_id] = {
            "call_id": call_id,
            "tool_execution_id": tool_execution_id,
            "name": name,
            "ok": bool(ok),
            "duration_ms": int(duration_ms or 0),
            "result": str(result or ""),
            "completed_at": int(now() * 1000),
        }
        write_json(TOOL_LEDGER_PATH, TOOL_LEDGER)
    except Exception:
        pass

def load_existing_event_seq():
    """v17: scan existing events.jsonl on checkpoint resume so EVENT_SEQ continues
    monotonically without wiping or duplicating prior event IDs."""
    global EVENT_SEQ
    max_seq = 0
    try:
        if EVENTS_PATH and os.path.exists(EVENTS_PATH):
            with open(EVENTS_PATH, "r", encoding="utf-8") as f:
                for line in f:
                    t = line.strip()
                    if not t:
                        continue
                    try:
                        obj = json.loads(t)
                        seq = int(obj.get("i") or 0)
                        if seq > max_seq:
                            max_seq = seq
                    except Exception:
                        continue
    except Exception:
        pass
    EVENT_SEQ = max_seq
    return max_seq


def _read_verified_checkpoint_file(path):
    """Verify SHA-256 integrity of a checkpoint envelope and return its payload."""
    if not path or not os.path.exists(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as f:
            parsed = json.load(f)
        if not isinstance(parsed, dict):
            return None
        payload = parsed.get("payload")
        sha = parsed.get("sha256")
        if isinstance(payload, dict) and isinstance(sha, str):
            if _sha256_json(payload) == sha:
                return payload
            return None
        # Legacy unwrapped checkpoint dict fallback
        if "exec_id" in parsed or "execution_id" in parsed:
            return parsed
    except Exception:
        return None
    return None


def load_valid_checkpoint():
    """v17: load latest verified checkpoint (falling back to checkpoint.prev.json
    if the primary slot was torn during a sandbox crash)."""
    global CHECKPOINT_SEQ
    payload = _read_verified_checkpoint_file(CHECKPOINT_PATH)
    if payload is None:
        payload = _read_verified_checkpoint_file(CHECKPOINT_PREV_PATH)
    if isinstance(payload, dict):
        try:
            CHECKPOINT_SEQ = max(CHECKPOINT_SEQ, int(payload.get("seq") or 0))
        except Exception:
            pass
    return payload


_READ_ONLY_TOOLS = {
    "read_file", "list_files", "search_files", "verify_path", "find_files",
    "grep_files", "stat_file", "web_fetch", "web_search", "read_todos",
    "list_skills", "read_skill", "list_directory",
}
_READ_ONLY_FILES_ACTIONS = {"read", "read_file", "list", "list_files", "search", "search_files", "verify_path", "stat"}
_READ_ONLY_TERMINAL_PREFIX_RE = _re.compile(
    r"^\s*(?:ls|cat|head|tail|pwd|whoami|uname|which|find|grep|rg|wc|stat|file|env|printenv|echo|git\s+(?:status|log|diff|branch|show)|python3?\s+--version|node\s+--version)\b"
)
_MUTATING_SHELL_TOKENS_RE = _re.compile(r"(?:>|>>|\brm\b|\bmv\b|\bcp\b|\bchmod\b|\bchown\b|\btee\b|\bsed\s+-i|\bmkdir\b|\btouch\b|\bnpm\s+install|\bpip\s+install|\bcurl\b.*-X\s*(?:POST|PUT|DELETE|PATCH))")


def _is_idempotent_tool(name, call_args):
    """v17: classify whether a tool invocation is read-only / idempotently safe to
    retry after a sandbox reset without risking duplicate side effects."""
    nm = str(name or "").strip().lower()
    if nm in _READ_ONLY_TOOLS:
        return True
    if nm == "files" and isinstance(call_args, dict):
        return str(call_args.get("action") or "").strip().lower() in _READ_ONLY_FILES_ACTIONS
    if nm == "web" and isinstance(call_args, dict):
        return str(call_args.get("action") or "").strip().lower() in {"web_fetch", "web_search"}
    if nm in {"run_terminal", "code_exec"} and isinstance(call_args, dict):
        cmd = str(call_args.get("command") or "")
        if cmd and _READ_ONLY_TERMINAL_PREFIX_RE.search(cmd) and not _MUTATING_SHELL_TOKENS_RE.search(cmd):
            return True
    return False


def _serialize_completed_tools():
    out = []
    for cid, rec in TOOL_LEDGER.items():
        if not isinstance(rec, dict):
            continue
        out.append({
            "call_id": str(rec.get("call_id") or cid),
            "name": str(rec.get("name") or ""),
            "ok": bool(rec.get("ok", True)),
            "duration_ms": int(rec.get("duration_ms") or 0),
            "completed_at": int(rec.get("completed_at") or 0),
        })
    return out


def write_checkpoint(
    round_no,
    stage,
    messages,
    status="running",
    model_request_id=None,
    pending_tool_calls=None,
    active_tool_call=None,
):
    """v17 (E2B Recovery PRD): atomic dual-slot structured checkpoint with SHA-256
    checksum at all 7 execution boundaries:
      1. model_request_started
      2. model_response_saved
      3. tool_dispatched
      4. tool_executed
      5. tool_result_saved
      6. model_continuation_ready
      7. iteration_completed
    Rotates the previous valid checkpoint into checkpoint.prev.json before
    atomically replacing checkpoint.json via temp+os.replace."""
    global CHECKPOINT_SEQ
    if not CHECKPOINT_PATH:
        return
    try:
        CHECKPOINT_SEQ += 1
        now_ms = int(now() * 1000)
        ckpt_id = "ckpt_%d_%s" % (CHECKPOINT_SEQ, EXEC_ID or RUN_ID or "run")
        pending_list = []
        for item in (pending_tool_calls or []):
            if isinstance(item, dict):
                pending_list.append({
                    "call_id": str(item.get("call_id") or ""),
                    "name": str(item.get("name") or ""),
                    "idempotent": bool(item.get("idempotent", False)),
                })
        req_id = model_request_id if model_request_id is not None else PROOF.get("request_id")
        body = {
            "version": 2,
            "checkpoint_id": ckpt_id,
            "seq": CHECKPOINT_SEQ,
            "execution_id": EXEC_ID or RUN_ID,
            "exec_id": EXEC_ID,
            "run_id": RUN_ID,
            "conversation_id": CONVERSATION_ID,
            "sandbox_id": SANDBOX_ID,
            "status": str(status or "running"),
            "agent_iteration": int(round_no or 0),
            "round": int(round_no or 0),
            "stage": str(stage or "running"),
            "last_completed_step": str(stage or "running"),
            "model_request_id": str(req_id) if req_id else None,
            "pending_tool_calls": pending_list,
            "active_tool_call": active_tool_call if isinstance(active_tool_call, dict) else None,
            "completed_tool_calls": _serialize_completed_tools(),
            "completed_tool_ids": list(TOOL_LEDGER.keys()),
            "last_event_seq": EVENT_SEQ,
            "message_count": len(messages or []),
            "updated_at": now_ms,
            "saved_at": now_ms,
        }
        envelope = {"payload": body, "sha256": _sha256_json(body)}
        os.makedirs(os.path.dirname(CHECKPOINT_PATH), exist_ok=True)
        # Preserve previous valid checkpoint before replacing current
        if os.path.exists(CHECKPOINT_PATH) and CHECKPOINT_PREV_PATH:
            try:
                with open(CHECKPOINT_PATH, "r", encoding="utf-8") as cur_f:
                    cur_raw = cur_f.read()
                parsed = json.loads(cur_raw)
                if isinstance(parsed, dict) and isinstance(parsed.get("payload"), dict):
                    if _sha256_json(parsed["payload"]) == parsed.get("sha256"):
                        prev_tmp = CHECKPOINT_PREV_PATH + ".tmp"
                        with open(prev_tmp, "w", encoding="utf-8") as pf:
                            pf.write(cur_raw)
                        os.replace(prev_tmp, CHECKPOINT_PREV_PATH)
            except Exception:
                pass
        tmp = CHECKPOINT_PATH + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(envelope, f, ensure_ascii=False)
        os.replace(tmp, CHECKPOINT_PATH)
        emit_event("checkpoint.saved", {
            "checkpoint_id": ckpt_id,
            "seq": CHECKPOINT_SEQ,
            "round": int(round_no or 0),
            "agent_iteration": int(round_no or 0),
            "stage": str(stage or "running"),
            "last_completed_step": str(stage or "running"),
            "model_request_id": str(req_id) if req_id else None,
            "pending_tools": len(pending_list),
            "completed_tools": len(TOOL_LEDGER),
            "sha256": envelope["sha256"][:16],
        })
    except Exception:
        pass

def cancel_requested():
    """True once the controller's cancel flag exists (checked cooperatively;
    a missing/unreadable flag never blocks execution)."""
    global CANCEL_NOTICED
    if not CANCEL_PATH:
        return False
    try:
        if os.path.exists(CANCEL_PATH):
            CANCEL_NOTICED = True
            return True
    except Exception:
        pass
    return False

def write_result(state, final_text="", error=None, error_code=None, **extra):
    """Terminal result record — the controller lands from this on reconnect
    (never from 'the SSE stream ended' — the PRD's completed≠stream-ended
    rule)."""
    if not RESULT_PATH:
        return
    try:
        payload = {
            "exec_id": EXEC_ID,
            "run_id": RUN_ID,
            "state": state,
            "final_text": final_text or "",
            "error": error,
            "error_code": error_code,
            "completed_at": int(now() * 1000),
        }
        payload.update(extra)
        write_json(RESULT_PATH, payload)
    except Exception:
        pass

class CancelledError(Exception):
    """Cooperative cancellation — completed rounds are already persisted in
    history.json; the runner stops cleanly between operations."""

# True once the CURRENT llm_chat attempt flushed any content/reasoning
# delta to the event log (set by DeltaBatcher.flush, reset at each attempt
# start). A failure after that point is a MID-STREAM failure: the partial
# answer is already durable, so llm_chat_with_retries must NOT re-send the
# request — the regenerated copy would duplicate the streamed text.
CONTENT_EMITTED = [False]

# NO SILENT STOPS (stream recovery): raw fragments of the CURRENT llm_chat
# attempt — content and reasoning, in arrival order. When a provider stream
# dies mid-generation after emitting partial text, these fragments let the
# runner SALVAGE the partial assistant turn into history and CONTINUE with a
# continuation directive instead of failing the entire run (one flaky
# gateway hiccup used to kill multi-hour work).
STREAM_PARTIAL = {"content": [], "reasoning": []}

def _reset_stream_partial():
    STREAM_PARTIAL["content"] = []
    STREAM_PARTIAL["reasoning"] = []

def _partial_stream_content():
    return "".join(STREAM_PARTIAL["content"]).strip()

def _mark_content_emitted():
    CONTENT_EMITTED[0] = True

def _llm_attempt_emitted():
    return CONTENT_EMITTED[0]

class DeltaBatcher:
    """Batch token deltas before writing an event line — one JSONL entry per
    ~0.35s (or 160 chars) instead of one per token, so the SSE tailer and the
    event file stay lightweight on long generations.

    etype separates content batches (response.delta) from reasoning batches
    (reasoning.delta) — thinking models stream their chain-of-thought in
    delta.reasoning_content / delta.reasoning / delta.thinking, which used to
    be silently DROPPED (the live view showed nothing while the model
    thought, and thinking never landed in history)."""

    def __init__(self, etype="response.delta"):
        self.etype = etype
        self.buf = []
        self.size = 0
        # FIRST-TOKEN FLUSH (PRD §7 — real-time streaming): the opening
        # fragment of a round emits IMMEDIATELY — perceived latency is
        # dominated by time-to-first-token; never hold the first fragment
        # hostage to the size/time thresholds.
        self.first = True
        # Initialize to NOW: a zero epoch made "now() - last_flush >= 0.35"
        # always true, so the FIRST token flushed alone as its own event (the
        # reported "only one word of thinking" artifact).
        self.last_flush = now()

    def add(self, text):
        self.buf.append(text)
        self.size += len(text)
        if self.first or self.size >= 16 or (now() - self.last_flush) >= 0.04:
            self.flush()

    def flush(self):
        if not self.buf:
            return
        self.first = False
        text = "".join(self.buf)
        self.buf = []
        self.size = 0
        self.last_flush = now()
        # MID-STREAM RETRY GUARD: once ANY content/reasoning delta reached
        # the durable event log, this attempt is no longer safely
        # retryable — a re-send would append a REGENERATED copy after the
        # partial one (duplicated text). _llm_attempt_emitted() tracks this.
        _mark_content_emitted()
        emit_event(self.etype, {"text": text})

def safe_path(raw):
    """Confine every filesystem tool to /home/user (realpath-resolved)."""
    p = str(raw or "").strip()
    if not p:
        return HOME
    if not p.startswith("/"):
        p = os.path.join(HOME, p)
    real = os.path.realpath(p)
    if real != HOME and not real.startswith(HOME + "/"):
        raise ValueError("path escapes the workspace: " + str(raw))
    return real

def truncate(text, limit):
    if text is None:
        return ""
    if len(text) <= limit:
        return text
    return text[:limit] + "\n...[truncated, %d chars total]" % len(text)

# ---------------------------------------------------------------------------
# Tool implementations
# ---------------------------------------------------------------------------

def tool_run_terminal(args):
    command = str(args.get("command") or "")
    if not command.strip():
        return "error: empty command"
    try:
        timeout = int(args.get("timeout_seconds") or TOOL_TIMEOUT_DEFAULT)
    except (TypeError, ValueError):
        timeout = TOOL_TIMEOUT_DEFAULT
    timeout = max(5, min(timeout, TOOL_TIMEOUT_MAX))
    try:
        proc = subprocess.run(
            command,
            shell=True,
            cwd=HOME,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        out = []
        if proc.stdout:
            out.append(proc.stdout)
        if proc.stderr:
            out.append("[stderr]\n" + proc.stderr)
        out.append("[exit_code=%d]" % proc.returncode)
        return truncate("\n".join(out), TOOL_RESULT_MAX_CHARS)
    except subprocess.TimeoutExpired:
        return "error: command timed out after %ds" % timeout
    except Exception as exc:
        return "error: " + str(exc)

def tool_create_file(args):
    path = safe_path(args.get("path"))
    content = args.get("content")
    if content is None:
        content = ""
    overwrite = args.get("overwrite")
    if overwrite is False and os.path.isfile(path):
        try:
            if os.path.getsize(path) > 0:
                return "error: file already exists: %s. Use write_file or set overwrite=true." % os.path.relpath(path, HOME)
        except OSError:
            pass
    os.makedirs(os.path.dirname(path) or HOME, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(str(content))
    return "wrote %d bytes to %s" % (len(str(content)), os.path.relpath(path, HOME))

def tool_read_file(args):
    path = safe_path(args.get("path"))
    if not os.path.isfile(path):
        return "error: file not found: " + os.path.relpath(path, HOME)
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        return truncate(f.read(READ_CHUNK_CHARS + 10), READ_CHUNK_CHARS)

def tool_edit_file(args):
    path = safe_path(args.get("path"))
    if not os.path.isfile(path):
        return "error: file not found: " + os.path.relpath(path, HOME)
    uses_find = "find" in args and args.get("find") is not None
    needle = str(args.get("find") if uses_find else (args.get("old_text") or ""))
    replacement = str(args.get("replace") if ("replace" in args and args.get("replace") is not None) else (args.get("new_text") or ""))
    if not needle:
        return "error: find/old_text is empty"
    replace_all = args.get("replace_all")
    if replace_all is None:
        replace_all = bool(uses_find)
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        content = f.read()
    if replace_all:
        count = content.count(needle)
        if count == 0:
            return "error: substring not found in " + os.path.relpath(path, HOME)
        content = content.replace(needle, replacement)
    else:
        idx = content.find(needle)
        if idx < 0:
            return "error: old_text not found in " + os.path.relpath(path, HOME)
        content = content[:idx] + replacement + content[idx + len(needle):]
        count = 1
    with open(path, "w", encoding="utf-8") as f:
        f.write(content)
    return "edited %s (%d replacement(s))" % (os.path.relpath(path, HOME), count)

def tool_list_folder(args):
    path = safe_path(args.get("path") or ".")
    if not os.path.isdir(path):
        return "error: folder not found: " + os.path.relpath(path, HOME)
    entries = []
    try:
        for name in sorted(os.listdir(path)):
            full = os.path.join(path, name)
            if os.path.isdir(full):
                entries.append(name + "/")
            else:
                try:
                    size = os.path.getsize(full)
                except OSError:
                    size = 0
                entries.append("%s (%d bytes)" % (name, size))
    except Exception as exc:
        return "error: " + str(exc)
    if not entries:
        return "(empty folder)"
    return truncate("\n".join(entries), TOOL_RESULT_MAX_CHARS)

def tool_read_file_section(args):
    raw_path = str(args.get("path") or "").strip()
    if not raw_path:
        return "error: path is required for read_file_section"
    path = safe_path(raw_path)
    if not os.path.isfile(path):
        return "error: file not found: " + os.path.relpath(path, HOME)
    try:
        start_line = int(args.get("start_line") if args.get("start_line") is not None else (args.get("start") or 0))
    except (TypeError, ValueError):
        start_line = 0
    start_line = max(0, start_line)
    end_raw = args.get("end_line") if args.get("end_line") is not None else args.get("end")
    end_line = None
    if end_raw is not None:
        try:
            end_line = int(end_raw)
        except (TypeError, ValueError):
            end_line = None
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        lines = f.read().split("\n")
    total_lines = len(lines)
    clamped_start = min(start_line, total_lines)
    clamped_end = total_lines if end_line is None else min(max(end_line, clamped_start), total_lines)
    section = truncate("\n".join(lines[clamped_start:clamped_end]), READ_CHUNK_CHARS)
    return json.dumps({
        "content": section,
        "start_line": clamped_start,
        "end_line": clamped_end,
        "total_lines": total_lines,
        "has_more": clamped_end < total_lines,
        "path": os.path.relpath(path, HOME),
    }, ensure_ascii=False)

def tool_delete_file(args):
    raw_path = str(args.get("path") or "").strip()
    if not raw_path:
        return "error: path is required for delete_file"
    path = safe_path(raw_path)
    if path == HOME:
        return "error: refusing to delete workspace root"
    if not os.path.exists(path):
        return "error: path not found: " + os.path.relpath(path, HOME)
    if os.path.isdir(path):
        if args.get("recursive"):
            shutil.rmtree(path)
        else:
            return "error: path is a directory (pass recursive=true or use delete_folder): " + os.path.relpath(path, HOME)
    else:
        os.remove(path)
    return json.dumps({"deleted": True, "path": os.path.relpath(path, HOME)}, ensure_ascii=False)

def tool_create_folder(args):
    raw_path = str(args.get("path") or "").strip()
    if not raw_path:
        return "error: path is required for create_folder"
    path = safe_path(raw_path)
    os.makedirs(path, exist_ok=True)
    return json.dumps({"created": True, "path": os.path.relpath(path, HOME)}, ensure_ascii=False)

def tool_delete_folder(args):
    raw_path = str(args.get("path") or "").strip()
    if not raw_path:
        return "error: path is required for delete_folder"
    path = safe_path(raw_path)
    if path == HOME:
        return "error: refusing to delete workspace root"
    if not os.path.exists(path):
        return "error: folder not found: " + os.path.relpath(path, HOME)
    if not os.path.isdir(path):
        os.remove(path)
    else:
        shutil.rmtree(path)
    return json.dumps({"deleted": True, "path": os.path.relpath(path, HOME)}, ensure_ascii=False)

def tool_move_file(args):
    raw_src = str(args.get("source") or args.get("path") or "").strip()
    raw_dst = str(args.get("destination") or args.get("dest") or args.get("new_path") or "").strip()
    if not raw_src or not raw_dst:
        return "error: source and destination are required for move_file"
    src = safe_path(raw_src)
    dst = safe_path(raw_dst)
    if not os.path.exists(src):
        return "error: source not found: " + os.path.relpath(src, HOME)
    if src != dst:
        os.makedirs(os.path.dirname(dst) or HOME, exist_ok=True)
        shutil.move(src, dst)
    return json.dumps({
        "moved": True,
        "source": os.path.relpath(src, HOME),
        "destination": os.path.relpath(dst, HOME),
    }, ensure_ascii=False)

def tool_rename_file(args):
    raw_src = str(args.get("source") or args.get("path") or "").strip()
    new_name = str(args.get("new_name") or args.get("destination") or "").strip()
    if not raw_src or not new_name:
        return "error: path and new_name/destination are required for rename_file"
    if "/" not in new_name and not args.get("destination"):
        src_rel = os.path.relpath(safe_path(raw_src), HOME)
        parent = os.path.dirname(src_rel)
        dest = (parent + "/" + new_name) if parent else new_name
    else:
        dest = new_name
    return tool_move_file({"source": raw_src, "destination": dest})

def tool_verify_path(args):
    raw_path = str(args.get("path") or "").strip()
    if not raw_path:
        return "error: verify_path requires 'path'"
    create_dirs = True if args.get("create_dirs") is None else bool(args.get("create_dirs"))
    path = safe_path(raw_path)
    rel = "." if path == HOME else os.path.relpath(path, HOME)
    if os.path.isdir(path):
        return json.dumps({"exists": True, "type": "directory", "created_dirs": [], "path": rel}, ensure_ascii=False)
    if os.path.isfile(path):
        return json.dumps({"exists": True, "type": "file", "created_dirs": [], "path": rel}, ensure_ascii=False)
    last_seg = os.path.basename(rel.rstrip("/"))
    want_dir = raw_path.endswith("/") or "." not in last_seg
    created_dirs = []
    if want_dir:
        if not create_dirs:
            return json.dumps({"exists": False, "type": "directory", "created_dirs": [], "path": rel,
                               "error": "Directory does not exist and create_dirs is false: " + rel}, ensure_ascii=False)
        os.makedirs(path, exist_ok=True)
        created_dirs.append(rel)
        return json.dumps({"exists": True, "type": "directory", "created_dirs": created_dirs, "path": rel}, ensure_ascii=False)
    parent = os.path.dirname(path)
    if parent and not os.path.isdir(parent):
        if not create_dirs:
            return json.dumps({"exists": False, "type": "file", "created_dirs": [], "path": rel,
                               "error": "File does not exist and create_dirs is false: " + rel}, ensure_ascii=False)
        os.makedirs(parent, exist_ok=True)
        created_dirs.append(os.path.relpath(parent, HOME))
    if not create_dirs:
        return json.dumps({"exists": False, "type": "file", "created_dirs": [], "path": rel,
                           "error": "File does not exist and create_dirs is false: " + rel}, ensure_ascii=False)
    with open(path, "a", encoding="utf-8"):
        pass
    return json.dumps({"exists": True, "type": "file", "created_dirs": created_dirs, "path": rel}, ensure_ascii=False)

def tool_create_file_chunk(args):
    raw_path = str(args.get("path") or "").strip()
    if not raw_path:
        return "error: create_file_chunk requires 'path'"
    path = safe_path(raw_path)
    rel = os.path.relpath(path, HOME)
    if path == HOME or os.path.isdir(path) or raw_path.endswith("/"):
        return "error: create_file_chunk target is a directory: " + rel
    content = args.get("content")
    if content is None and isinstance(args.get("chunk"), str):
        content = args.get("chunk")
    content = "" if content is None else str(content)
    mode_raw = str(args.get("mode") or "append").strip().lower()
    mode = "create" if mode_raw in ("create", "overwrite", "write", "new") else "append"
    try:
        chunk_index = int(args.get("chunk_index") or 0)
    except (TypeError, ValueError):
        chunk_index = 0
    if not content and not (mode == "create" and chunk_index == 0):
        return "error: create_file_chunk requires non-empty 'content'"
    parent = os.path.dirname(path)
    created_dirs = []
    if parent and not os.path.isdir(parent):
        os.makedirs(parent, exist_ok=True)
        created_dirs.append(os.path.relpath(parent, HOME))
    should_overwrite = (mode == "create" and chunk_index == 0)
    with open(path, "w" if should_overwrite else "a", encoding="utf-8") as f:
        f.write(content)
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        after = f.read()
    verified = (after == content) if should_overwrite else after.endswith(content)
    return json.dumps({
        "path": rel,
        "chunk_index": chunk_index,
        "total_chunks": args.get("total_chunks"),
        "bytes_written": len(content.encode("utf-8")),
        "file_size": len(after.encode("utf-8")),
        "created_dirs": created_dirs,
        "verified": verified,
    }, ensure_ascii=False)

def load_todos():
    data = read_json(TODOS_PATH, None)
    if isinstance(data, list):
        return data
    return []

def save_todos(todos):
    write_json(TODOS_PATH, todos)

TODO_STATUSES = ("not_planned", "in_progress", "done", "not_done")
_TODO_LOCK = threading.Lock()

_TODO_ACTION_ALIASES = {
    "add": "create",
    "new": "create",
    "make": "create",
    "insert": "create",
    "set": "update",
    "set_status": "update",
    "mark": "update",
    "rename": "update",
    "change": "update",
    "edit": "update",
    "complete": "update",
    "remove": "delete",
    "destroy": "delete",
    "get": "list",
    "show": "list",
    "read": "list",
    "all": "list",
    "reset": "clear",
    "clear_all": "clear",
    "delete_all": "clear",
    "wipe": "clear",
}

def _normalize_todo_status(raw):
    if not isinstance(raw, str):
        return None
    s = raw.strip().lower().replace("-", "_").replace(" ", "_")
    if s in TODO_STATUSES:
        return s
    if s in ("pending", "planned", "todo"):
        return "not_planned"
    if s in ("active", "working", "doing"):
        return "in_progress"
    if s in ("completed", "complete", "finished"):
        return "done"
    if s in ("failed", "incomplete", "cancelled", "canceled"):
        return "not_done"
    return None

def _infer_todo_action(args):
    explicit = str(args.get("action") or args.get("operation") or args.get("op") or args.get("mode") or "").strip().lower().replace("-", "_").replace(" ", "_")
    if explicit:
        return _TODO_ACTION_ALIASES.get(explicit, explicit)
    has_id = bool(str(args.get("todo_id") or args.get("todoId") or args.get("id") or "").strip())
    has_title = bool(str(args.get("title") or args.get("content") or "").strip())
    has_desc = args.get("description") is not None
    if has_id and (args.get("status") is not None or has_title or has_desc):
        return "update"
    if has_id:
        return "delete"
    if has_title and args.get("status") is not None:
        return "update"
    if has_title:
        return "create"
    return "list"

def _todo_wire(t):
    """A sandbox todo in the todo_event wire shape — matches the TypeScript
    Todo contract (id, title, status, createdAt, updatedAt) plus legacy keys."""
    title = str(t.get("title") or t.get("content") or "")
    raw_c = t.get("createdAt") or t.get("created_at")
    raw_u = t.get("updatedAt") or t.get("updated_at")
    now_ms = int(now() * 1000)
    created_ms = int(raw_c * 1000) if isinstance(raw_c, (int, float)) and raw_c < 10_000_000_000 else (int(raw_c) if isinstance(raw_c, (int, float)) else now_ms)
    updated_ms = int(raw_u * 1000) if isinstance(raw_u, (int, float)) and raw_u < 10_000_000_000 else (int(raw_u) if isinstance(raw_u, (int, float)) else now_ms)
    out = {
        "id": str(t.get("id") or ""),
        "title": title,
        "content": title,
        "status": _normalize_todo_status(t.get("status")) or "not_planned",
        "createdAt": created_ms,
        "updatedAt": updated_ms,
        "active_form": title,
        "parent_id": None,
        "depends_on": [],
    }
    if t.get("description") is not None:
        out["description"] = str(t.get("description"))
    return out

def _emit_todo_event(event_type, todos=None):
    """Push the CURRENT todo list to the app's live todo panel."""
    try:
        snapshot = todos if todos is not None else load_todos()
        emit_event("todo_event", {
            "event_type": event_type,
            "todo": None,
            "all_todos": [_todo_wire(t) for t in snapshot],
        })
    except Exception:
        pass

def tool_manage_todo(args):
    args = args if isinstance(args, dict) else {}
    action = _infer_todo_action(args)
    def tid():
        return str(args.get("todo_id") or args.get("todoId") or args.get("id") or "").strip()
    with _TODO_LOCK:
        todos = load_todos()
        if action == "list":
            wired = [_todo_wire(t) for t in todos]
            return json.dumps({"success": True, "output": {"todos": wired}}, ensure_ascii=False)
        if action == "create":
            title = str(args.get("title") or args.get("content") or "").strip()
            if not title:
                return "error: title is required for create"
            init_status = _normalize_todo_status(args.get("status")) or "not_planned"
            ts_ms = int(now() * 1000)
            todo = {
                "id": "todo_%04x" % ((int(now() * 1000000) + len(todos)) & 0xFFFF),
                "title": title,
                "description": str(args.get("description")) if args.get("description") is not None else None,
                "status": init_status,
                "createdAt": ts_ms,
                "updatedAt": ts_ms,
            }
            todos.append(todo)
            save_todos(todos)
            _emit_todo_event("created", todos)
            wired = [_todo_wire(t) for t in todos]
            return json.dumps({"success": True, "output": {"todo": _todo_wire(todo), "total": len(todos), "todos": wired}}, ensure_ascii=False)
        if action == "update":
            target = tid()
            matched = None
            for todo in todos:
                if target and todo.get("id") == target:
                    matched = todo
                    break
            if matched is None:
                by_title = str(args.get("title") or args.get("content") or "").strip().lower()
                if by_title:
                    matches = [t for t in todos if str(t.get("title") or "").strip().lower() == by_title]
                    if len(matches) == 1:
                        matched = matches[0]
            if matched is None:
                return "error: todo not found: " + (target or "(missing id)")
            new_title = str(args.get("title") or args.get("content") or "").strip()
            if new_title:
                matched["title"] = new_title
            if args.get("description") is not None:
                matched["description"] = str(args.get("description"))
            if args.get("status") is not None:
                norm = _normalize_todo_status(args.get("status"))
                if not norm:
                    return "error: invalid status: " + str(args.get("status"))
                matched["status"] = norm
            matched["updatedAt"] = int(now() * 1000)
            save_todos(todos)
            _emit_todo_event("status_changed", todos)
            wired = [_todo_wire(t) for t in todos]
            return json.dumps({"success": True, "output": {"todo": _todo_wire(matched), "todos": wired}}, ensure_ascii=False)
        if action == "delete":
            target = tid()
            remaining = [t for t in todos if t.get("id") != target]
            if len(remaining) == len(todos):
                return "error: todo not found: " + target
            save_todos(remaining)
            _emit_todo_event("deleted", remaining)
            wired = [_todo_wire(t) for t in remaining]
            return json.dumps({"success": True, "output": {"deleted": target, "todos": wired}}, ensure_ascii=False)
        if action == "clear":
            save_todos([])
            _emit_todo_event("cleared", [])
            return json.dumps({"success": True, "output": {"cleared": True, "todos": []}}, ensure_ascii=False)
        return "error: unknown action: " + action

# ---------------------------------------------------------------------------
# NATIVE WEB TOOLS — run INSIDE the sandbox with NO browser connected.
# web_search goes through the app's server-side /api/ddg-search proxy
# (LangSearch/Miklium/DuckDuckGo fallbacks, the same engine the in-app
# tool uses); web_fetch is the sandbox's own egress with HTML stripped to
# readable text. These close the "my toolset doesn't expose web_search"
# gap: the model gets REAL research tools that survive the app closing.
# ---------------------------------------------------------------------------

def _get_json(url, timeout=45):
    # GET is the route's ONLY method (a POST gets HTTP 405 Method Not
    # Allowed — the exact failure the runner shipped with). Params ride
    # the querystring exactly like the in-app tool's fetch.
    # Origin: the runner IS the app's own agent — identifying itself as
    # the deployment's origin keeps the app's server-key gate (see
    # server-key-gate.ts) serving these sandbox-originated calls.
    origin = "/".join(str(url).split("/")[:3])
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "onyx-runner/10", "Origin": origin},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", "replace") or "{}")

def _ddg_web_serp(query, limit, safe_flag):
    """KEYLESS DDG HTML SERP (the ddg-web.ts engine ported to the runner):
    POST https://html.duckduckgo.com/html/ — no vqd token needed. Returns
    (rows, None) or (None, error). Used as web_search's SANDBOX-EGRESS
    fallback when the app proxy (app_url) is unreachable — a localhost
    dev server, a private deployment, or the route being down must never
    leave the agent without web research."""
    body = urllib.parse.urlencode({"q": query, "p": safe_flag if safe_flag == "1" else ""}).encode("utf-8")
    req = urllib.request.Request(
        "https://html.duckduckgo.com/html/",
        data=body,
        headers=dict({"User-Agent": _DDG_UA}, **{
            "Content-Type": "application/x-www-form-urlencoded",
            "Accept": "text/html,application/xhtml+xml",
            "Accept-Language": "en-US,en;q=0.9",
        }))
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            status = r.status
            raw = r.read()
            if "gzip" in (r.headers.get("Content-Encoding") or "").lower():
                try:
                    raw = gzip.decompress(raw)
                except Exception:
                    pass
            html = raw.decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return None, "ddg-html-http-%s" % e.code
    except Exception as e:
        return None, "ddg-html-" + repr(e)[:60]
    low = html[:2000].lower()
    if status == 202 or "anomaly" in low or "ratelimit" in low or "rate limit" in low:
        return None, "ddg-html-blocked"
    rows = []
    seen = set()
    # Every result anchor, in SERP order (class result__a).
    for m in _re.finditer(
            r'<a[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)</a>',
            html, _re.IGNORECASE):
        href, inner = m.group(1), m.group(2)
        if "duckduckgo.com/y.js" in href.lower():
            continue  # ad rows
        # DDG wraps clicks in //duckduckgo.com/l/?uddg=<urlencoded> — unwrap.
        target = href
        um = _re.search(r"[?&]uddg=([^&\"']+)", href)
        if um:
            try:
                target = urllib.parse.unquote(um.group(1))
            except Exception:
                pass
        if target.startswith("//"):
            target = "https:" + target
        if not target.lower().startswith(("http://", "https://")):
            continue
        if target in seen:
            continue
        seen.add(target)
        title = _re.sub(r"<[^>]+>", " ", inner)
        title = _ws_entity(title).strip()
        if not title:
            continue
        domain = _norm_domain(target)
        rows.append({
            "title": title[:300],
            "url": target,
            "domain": domain,
            "description": "",
            "source": domain,
            "provider": "ddg",
        })
        if len(rows) >= limit:
            break
    # Snippets pair by order (class result__snippet).
    snippets = _re.findall(
        r'<a[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)</a>',
        html, _re.IGNORECASE)
    for i, row in enumerate(rows):
        if i < len(snippets):
            text = _ws_entity(_re.sub(r"<[^>]+>", " ", snippets[i])).strip()
            if text:
                row["description"] = text[:500]
    return rows, None

_WS_ENTITIES = {
    "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"',
    "&#39;": "'", "&nbsp;": " ", "&#x27;": "'", "&#x2F;": "/",
}

def _ws_entity(text):
    out = text
    for k, v in _WS_ENTITIES.items():
        out = out.replace(k, v)
    out = _re.sub(r"&#x([0-9a-fA-F]+);", lambda m: chr(int(m.group(1), 16)), out)
    out = _re.sub(r"&#(\d+);", lambda m: chr(int(m.group(1))), out)
    return _re.sub(r"\s+", " ", out)

def _web_rows_to_text(rows):
    lines = []
    for k, r in enumerate(rows[:10], 1):
        title = str(r.get("title") or r.get("name") or "(untitled)").replace("\n", " ")
        url = str(r.get("url") or r.get("link") or "").strip()
        snip = str(r.get("snippet") or r.get("description") or r.get("content") or "").replace("\n", " ")
        lines.append("%d. %s\n   %s\n   %s" % (k, title, snip, url))
    return truncate("\n".join(lines), TOOL_RESULT_MAX_CHARS)

# preview_image is DISPLAY-ONLY: the UI renders the image card straight
# from this tool call's result envelope — no model round-trip, no browser
# bridge needed (v21: the granular name used to answer "unknown tool"
# because the media umbrella hid it from the bridge list while the model
# still called it directly).
_PREVIEW_MIME_BY_EXT = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
    ".svg": "image/svg+xml", ".ico": "image/x-icon",
}

def tool_preview_image(args):
    url = str(args.get("url") or "").strip()
    b64 = str(args.get("base64") or "").strip()
    path = str(args.get("path") or "").strip()
    alt = str(args.get("alt") or "").strip()
    # base64 wins; then http(s) URLs; a workspace path is read + embedded
    # as a data URL so it renders without any network round-trip.
    if b64.startswith("data:image/"):
        return json.dumps({"success": True, "output": {"url": b64, "alt": alt}})
    if not url and path:
        url = path
    if url.startswith(("http://", "https://", "data:image/")):
        return json.dumps({"success": True, "output": {"url": url, "alt": alt}})
    if url:
        # Workspace path: read the bytes, embed as a data URL (cap ~2.5MB).
        target = os.path.join("/home/user", url.lstrip("/")) if not os.path.isabs(url) else url
        try:
            with open(target, "rb") as f:
                data = f.read(2_500_000)
            if len(data) >= 2_500_000:
                return json.dumps({"success": False, "output": {"error": "Image file is too large to embed (>2.5MB)."}})
            mime = _PREVIEW_MIME_BY_EXT.get(os.path.splitext(target)[1].lower(), "image/png")
            encoded = base64.b64encode(data).decode("ascii")
            return json.dumps({"success": True, "output": {"url": "data:%s;base64,%s" % (mime, encoded), "alt": alt}})
        except Exception as exc:
            return json.dumps({"success": False, "output": {"error": "Could not read workspace image '%s' (%s)." % (url, type(exc).__name__)}})
    return json.dumps({"success": False, "output": {"error": "Provide url, base64, or path for the image to display."}})

def tool_web_search(args):
    query = str(args.get("query") or args.get("q") or "").strip()
    if not query:
        return "error: query is required"
    safe = args.get("safeSearch")
    safe_flag = "1" if safe is True else "-1"
    # PRIMARY (v23): the LOCAL yandex-scraper server this sandbox runs
    # (127.0.0.1:8000 — warmed by the app at sandbox start). Same machine,
    # no egress at all, and the sandbox's IP is exactly the one Yandex
    # serves (datacenter IPs get the challenge page on images/videos).
    try:
        rows = _yandex_local_search(query, "web", 10, safe_flag)
        if rows:
            return _web_rows_to_text(rows)
        log("web_search local yandex leg returned no rows")
    except Exception as exc:
        log("web_search local yandex leg failed: %r" % (exc,))
    # SECONDARY: the app's server-side proxy (Yandex/Miklium/DDG chain —
    # the same engine the in-app tool uses).
    app_url = str((RUN_CONFIG or {}).get("app_url") or "").rstrip("/")
    if app_url:
        qs = urllib.parse.urlencode({"q": query, "type": "web", "limit": "10"})
        last_err = None
        for _attempt in range(2):
            try:
                payload = _get_json(app_url + "/api/search?" + qs)
                rows = payload.get("results") if isinstance(payload, dict) else None
                if not isinstance(rows, list):
                    return "error: web_search proxy returned an unexpected response shape"
                rows = [r for r in rows if isinstance(r, dict)]
                if rows:
                    return _web_rows_to_text(rows)
                note = payload.get("note") if isinstance(payload, dict) else None
                if isinstance(note, str) and note:
                    return "No results found for: " + query
                last_err = "empty response"
            except Exception as exc:
                last_err = str(exc)
                time.sleep(1.2)
        log("web_search app proxy failed (%s) - falling back to the sandbox's own DDG egress" % truncate(last_err or "unknown", 120))
    # FALLBACK (v20 — the sandbox's own keyless DDG HTML SERP): covers
    # local dev servers (localhost is unreachable FROM the sandbox),
    # private deployments and a downed proxy. The agent is never left
    # without web research.
    try:
        rows, err = _ddg_web_serp(query, 10, safe_flag)
        if err is None and rows:
            return _web_rows_to_text(rows)
        if err:
            log("web_search DDG HTML fallback failed: %s" % err)
    except Exception as exc:
        log("web_search DDG HTML fallback crashed: %r" % (exc,))
    # RESCUE (v21 — the Miklium web engine, the SAME last leg the app's
    # /api/ddg-search chain uses): DDG's WAF blocks most datacenter egress
    # IPs, so when BOTH the app proxy is unreachable (localhost / private
    # deployments) AND the sandbox's own DDG egress is challenged, the
    # keyless Miklium engine (Yahoo-powered) still answers web queries.
    # Verified contract: POST /api/search {search:[q], type:"default",
    # maxSmallSnippets:N, maxLargeSnippets:0} → {results:[{url,snippet}]};
    # 404 + no-results body = EMPTY, not an error.
    try:
        rows = _miklium_web(query, 10)
        if rows:
            return _web_rows_to_text(rows)
        log("web_search Miklium rescue returned no rows")
    except Exception as exc:
        log("web_search Miklium rescue failed: %r" % (exc,))
    if not app_url:
        return ("error: web_search is not configured on this deployment (no app"
                " origin in the run config) and every direct fallback (DuckDuckGo,"
                " Miklium) failed. Try again later, or use run_terminal with curl.")
    return ("error: web_search failed: the app proxy and every direct fallback"
            " (DuckDuckGo, Miklium) failed. Use the bridged 'web' tool, or"
            " run_terminal with curl.")

def _miklium_web(query, limit):
    """Keyless Miklium WEB rescue (the app route's last engine, ported to
    the runner): Yahoo-powered, serves datacenter IPs DDG blocks. Returns
    normalized rows (domain stands in for the missing title) or [] — raises
    only on hard transport/HTTP failure (an empty cascade is NOT an error)."""
    body = json.dumps({
        "search": [query],
        "type": "default",
        "maxSmallSnippets": max(1, min(int(limit or 10), 10)),
        "maxLargeSnippets": 0,
    }).encode("utf-8")
    req = urllib.request.Request(
        "https://miklium.vercel.app/api/search",
        data=body,
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "Mozilla/5.0 (compatible; OnyxAgent/21)",
        })
    with urllib.request.urlopen(req, timeout=12) as r:
        raw = r.read().decode("utf-8", "replace")
    try:
        data = json.loads(raw or "{}")
    except Exception:
        raise RuntimeError("miklium-invalid-json")
    results = data.get("results")
    if not isinstance(results, list):
        return []
    by_url = {}
    for item in results:
        if not isinstance(item, dict):
            continue
        url = str(item.get("url") or "").strip()
        if not url or url in by_url:
            continue
        domain = _norm_domain(url)
        by_url[url] = {
            "title": domain or url,
            "url": url,
            "domain": domain,
            "description": str(item.get("snippet") or ""),
            "source": domain or "Miklium",
            "provider": "miklium",
        }
    return list(by_url.values())[: (limit or 10)]

def _html_to_text(html):
    txt = _re.sub(r"(?is)<(script|style|noscript|svg|head)[^>]*>.*?</\1\s*>", " ", html)
    txt = _re.sub(r"(?is)<!--.*?-->", " ", txt)
    txt = _re.sub(r"(?i)<(br|/p|/div|/li|/tr|/h[1-6])[^>]*>", "\n", txt)
    txt = _re.sub(r"(?s)<[^>]+>", " ", txt)
    for entity, plain in (("&nbsp;", " "), ("&amp;", "&"), ("&lt;", "<"),
                          ("&gt;", ">"), ("&quot;", '"'), ("&#39;", "'")):
        txt = txt.replace(entity, plain)
    txt = _re.sub(r"[ \t]+", " ", txt)
    txt = _re.sub(r"\n\s*\n\s*", "\n\n", txt)
    return txt.strip()

def tool_web_fetch(args):
    url = str(args.get("url") or "").strip()
    if not url.lower().startswith(("http://", "https://")):
        return "error: url must be an absolute http(s) URL"
    try:
        max_chars = int(args.get("max_chars") or 12000)
    except Exception:
        max_chars = 12000
    max_chars = max(500, min(max_chars, TOOL_RESULT_MAX_CHARS))
    req = urllib.request.Request(url, headers={
        "User-Agent": "Mozilla/5.0 (compatible; OnyxAgent/9.0)",
        "Accept": "text/html,application/xhtml+xml,application/json,text/plain,*/*"})
    try:
        with urllib.request.urlopen(req, timeout=45) as resp:
            ctype = (resp.headers.get("Content-Type") or "").lower()
            raw = resp.read(700 * 1024)
            charset = resp.headers.get_content_charset() or "utf-8"
    except urllib.error.HTTPError as exc:
        return "error: HTTP %s fetching %s" % (exc.code, url)
    except Exception as exc:
        return "error: " + str(exc)
    text = raw.decode(charset, "replace")
    if "html" in ctype:
        text = _html_to_text(text)
    elif not any(x in ctype for x in ("json", "javascript", "text/plain", "xml", "text/")):
        return ("error: unsupported content type for reading: " + (ctype or "unknown")
                + " — use run_terminal to download and inspect it instead")
    if not text.strip():
        return "error: the page returned no readable text (" + (ctype or "unknown") + ")"
    return truncate(text, max_chars)

# ---------------------------------------------------------------------------
# NATIVE IMAGE / VIDEO SEARCH (v20 — the "no connected app session answered
# within 40s" fix, user report 2026-12-20: "commit to hf, image video web
# search and all tools" all failed when no browser tab answered the
# bridge). The DuckDuckGo i.js/v.js handshake runs DIRECTLY from this
# sandbox — its cloud-VM IP is exactly the egress DDG's WAF serves (the
# same discovery /api/ddg-search's E2B leg is built on), so image/video
# search works with ZERO browser connected. The app's server proxy
# (app_url /api/ddg-search — which itself rescues to Miklium) is the
# fallback when DDG itself fails or blocks. The result envelope matches
# the in-app tool byte-for-byte so the chat cards render identically.
# ---------------------------------------------------------------------------

_DDG_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
           "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36")
_DDG_HTML_HEADERS = {
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "sec-fetch-dest": "document",
    "sec-fetch-mode": "navigate",
    "sec-fetch-site": "none",
    "sec-fetch-user": "?1",
    "upgrade-insecure-requests": "1",
}
_DDG_XHR_HEADERS = {
    "Accept": "application/json, text/javascript, */*; q=0.01",
    "Accept-Language": "en-US,en;q=0.9",
    "Referer": "https://duckduckgo.com/",
    "X-Requested-With": "XMLHttpRequest",
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "cors",
    "sec-fetch-site": "same-origin",
}

def _ddg_fetch(url, extra, timeout=8):
    req = urllib.request.Request(url, headers=dict({"User-Agent": _DDG_UA}, **extra))
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            if "gzip" in (r.headers.get("Content-Encoding") or "").lower():
                try:
                    raw = gzip.decompress(raw)
                except Exception:
                    pass
            return r.status, raw.decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        try:
            raw = e.read() or b""
            if "gzip" in (e.headers.get("Content-Encoding") or "").lower():
                try:
                    raw = gzip.decompress(raw)
                except Exception:
                    pass
            return e.code, raw.decode("utf-8", "replace")
        except Exception:
            return e.code, ""
    except Exception as e:
        return 0, "error: " + repr(e)

def _ddg_vqd(query, tab):
    """The per-query session token (vqd) — browser-grade headers, regex both
    quoted and unquoted forms (the same client discipline ddg-vqd.ts uses)."""
    status, html = _ddg_fetch(
        "https://duckduckgo.com/?q=" + urllib.parse.quote_plus(query)
        + "&iax=" + tab + "&ia=" + tab,
        _DDG_HTML_HEADERS)
    if status != 200 or not html:
        return None
    m = _re.search(r"vqd\s*=\s*[\"']?([0-9-]+)", html)
    return m.group(1) if m else None

def _ddg_media_rows(query, kind, fetch_limit, safe_flag):
    """vqd → i.js/v.js handshake with 'next'-cursor paging (up to 3 pages,
    the same budget every DDG client here uses). Returns (rows, None) or
    (None, error)."""
    tab = "videos" if kind == "video" else "images"
    vqd = _ddg_vqd(query, tab)
    if not vqd:
        # One fresh retry — a cold token page is usually transient.
        time.sleep(0.6)
        vqd = _ddg_vqd(query, tab)
    if not vqd:
        return None, "ddg-token"
    endpoint = "v.js" if kind == "video" else "i.js"
    rows = []
    start = 0
    pages = 0
    while pages < 3:
        qs = urllib.parse.urlencode({
            "o": "json", "q": query, "l": "us-en", "vqd": vqd,
            "f": ",,,,", "p": safe_flag, "s": start})
        status, body = _ddg_fetch("https://duckduckgo.com/" + endpoint + "?" + qs,
                                  _DDG_XHR_HEADERS)
        if status != 200:
            return None, "ddg-blocked-%s" % status
        low = (body or "")[:2000].lower()
        if "anomaly" in low or "ratelimit" in low or "rate limit" in low or "challenge" in low:
            return None, "ddg-blocked"
        try:
            data = json.loads(body)
        except Exception:
            return None, "ddg-bad-json"
        got = data.get("results") or []
        if isinstance(got, list):
            rows.extend(got)
        nxt = data.get("next") or ""
        if not nxt or len(rows) >= fetch_limit:
            break
        mm = _re.search(r"[?&]s=(\d+)", nxt)
        start = int(mm.group(1)) if mm else start + 100
        pages += 1
    return rows, None

def _norm_domain(url):
    try:
        host = urllib.parse.urlparse(url).hostname or ""
        return host[4:] if host.startswith("www.") else host
    except Exception:
        return ""

def _norm_ddg_images(raw, limit):
    """normalizeDDGImages (ddg-images.ts) — dedupe by binary image URL,
    drop rows without a usable image, cap at limit."""
    seen = set()
    out = []
    for img in raw:
        if not isinstance(img, dict):
            continue
        image = img.get("image")
        if not isinstance(image, str) or not image or image in seen:
            continue
        seen.add(image)
        ref = img.get("url") if isinstance(img.get("url"), str) and img.get("url") else image
        domain = _norm_domain(ref)
        try:
            w = int(img.get("width") or 0) or None
            h = int(img.get("height") or 0) or None
        except Exception:
            w = h = None
        thumb = img.get("thumbnail") if isinstance(img.get("thumbnail"), str) and img.get("thumbnail") else image
        out.append({
            "title": img.get("title") if isinstance(img.get("title"), str) else "",
            "url": ref,
            "domain": domain,
            "imageUrl": image,
            "thumbnail": thumb,
            "width": w,
            "height": h,
            "source": domain or (img.get("source") if isinstance(img.get("source"), str) else ""),
            "provider": "ddg",
        })
        if len(out) >= limit:
            break
    return out

_YT_RE = _re.compile(r"(?:youtube\.com/(?:watch\?[^\s#]*v=|shorts/|embed/)|youtu\.be/)([A-Za-z0-9_-]{6,})")

def _yt_thumb(url):
    m = _YT_RE.search(url or "")
    return "https://i.ytimg.com/vi/%s/hqdefault.jpg" % m.group(1) if m else ""

def _thumb_from_images(images):
    if not isinstance(images, dict):
        return ""
    for k in ("large", "medium", "small", "motion"):
        v = images.get(k)
        if isinstance(v, str) and v.startswith("http"):
            return v
    return ""

def _fmt_duration(raw):
    """formatDDGDuration — 'h:mm:ss'/'m:ss' strings, or seconds as number."""
    if raw is None or raw == "":
        return ""
    if isinstance(raw, (int, float)):
        s = int(raw)
        h, rem = divmod(s, 3600)
        m, sec = divmod(rem, 60)
        return ("%d:%02d:%02d" % (h, m, sec)) if h else ("%d:%02d" % (m, sec))
    return str(raw)

def _norm_ddg_videos(raw, limit):
    """normalizeDDGVideos (ddg-videos.ts) — v.js puts the page URL in
    'content'; dedupe by videoUrl; thumbnail from images/derived-YouTube."""
    seen = set()
    out = []
    for v in raw:
        if not isinstance(v, dict):
            continue
        video_url = ""
        c = v.get("content")
        if isinstance(c, str) and c.startswith("http"):
            video_url = c
        elif isinstance(v.get("url"), str) and v.get("url").startswith("http"):
            video_url = v["url"]
        if not video_url or video_url in seen:
            continue
        seen.add(video_url)
        thumb = _thumb_from_images(v.get("images")) or _yt_thumb(video_url)
        domain = _norm_domain(video_url)
        channel = (v.get("uploader") if isinstance(v.get("uploader"), str) and v.get("uploader")
                  else (v.get("publisher") or ""))
        row = {
            "title": v.get("title") if isinstance(v.get("title"), str) else "",
            "url": video_url,
            "domain": domain,
            "description": v.get("description") if isinstance(v.get("description"), str) else "",
            "videoUrl": video_url,
            "source": channel or domain,
            "provider": "ddg",
        }
        if thumb:
            row["imageUrl"] = thumb
            row["thumbnail"] = thumb
            row["thumbUrl"] = thumb
        dur = _fmt_duration(v.get("duration"))
        if dur:
            row["duration"] = dur
        if channel:
            row["channelTitle"] = channel
        stats = v.get("statistics") if isinstance(v.get("statistics"), dict) else {}
        for src, dst in (("viewCount", "viewCount"), ("likeCount", "likeCount")):
            val = stats.get(src)
            if val is not None and str(val) != "":
                row[dst] = str(val)
        out.append(row)
        if len(out) >= limit:
            break
    return out

def _search_envelope(query, kind, results, provider, note=None):
    out = {"query": query, "type": kind, "results": results,
           "count": len(results), "provider": provider}
    if note and not results:
        out["message"] = note
    return json.dumps({"success": True, "output": out}, ensure_ascii=False)

def _yandex_local_search(query, stype, limit, safe_flag, image_url=None):
    """v23 PRIMARY SEARCH ENGINE: the LOCAL yandex-scraper server this
    sandbox runs (127.0.0.1:8000 — the app warms it at sandbox start;
    server + deps live in /tmp, outside the workspace). Returns NORMALIZED
    rows (the unified schema) or [] — raises only on transport failure.
    The sandbox's own IP is the one egress Yandex serves (verified live
    2026-12-22: images/videos answered 200 with 30 images / 17 videos from
    a sandbox IP while a datacenter IP got the WAF challenge page)."""
    base = "http://127.0.0.1:8000"
    params = {"query": query}
    ep = {"web": "/search", "images": "/images/search",
          "videos": "/videos/search", "suggestions": "/search/suggestions",
          "reverse_image": "/images/reverse-search"}.get(stype)
    if ep is None:
        return []
    if stype == "web" and safe_flag == "1":
        params["safe_search"] = "true"
    if image_url:
        params = {"image": image_url}
    qs = urllib.parse.urlencode(params)
    req = urllib.request.Request(base + ep + "?" + qs,
                                 headers={"Accept": "application/json",
                                          "User-Agent": "onyx-runner/23"})
    with urllib.request.urlopen(req, timeout=45) as r:
        raw = r.read().decode("utf-8", "replace")
    data = json.loads(raw or "{}")
    if not isinstance(data, dict):
        return []
    if stype == "web":
        rows = []
        for it in (data.get("results") or []):
            if not isinstance(it, dict):
                continue
            link = str(it.get("link") or "").strip()
            title = str(it.get("title") or "").strip()
            if link and title:
                rows.append({"title": title, "url": link,
                             "domain": _norm_domain(link),
                             "description": str(it.get("description") or ""),
                             "source": str(it.get("domain") or _norm_domain(link)),
                             "provider": "yandex"})
        return rows[:limit]
    if stype == "images":
        rows = []
        for it in (data.get("images") or []):
            if not isinstance(it, dict):
                continue
            link = str(it.get("image") or "").strip()
            if link:
                rows.append({"title": str(it.get("title") or ""),
                             "imageUrl": link,
                             "thumbnail": str(it.get("thumbnail") or link),
                             "url": str((it.get("source") or {}).get("link") or "")
                                  if isinstance(it.get("source"), dict) else "",
                             "width": it.get("width"),
                             "height": it.get("height"),
                             "source": str((it.get("source") or {}).get("domain") or "")
                                  if isinstance(it.get("source"), dict) else "",
                             "provider": "yandex"})
        return rows[:limit]
    if stype == "videos":
        rows = []
        for it in (data.get("videos") or []):
            if not isinstance(it, dict):
                continue
            link = str(it.get("link") or "").strip()
            if link:
                dur = it.get("duration_seconds")
                rows.append({"title": str(it.get("title") or ""),
                             "url": link,
                             "videoUrl": link,
                             "thumbUrl": str(it.get("thumbnail") or ""),
                             "duration": (("%d:%02d" % (dur // 60, dur % 60))
                                          if isinstance(dur, int) and dur > 0 else ""),
                             "channelTitle": (str((it.get("channel") or {}).get("name"))
                                              if isinstance(it.get("channel"), dict) else ""),
                             "viewCount": (str(it.get("views"))
                                           if isinstance(it.get("views"), int) else ""),
                             "provider": "yandex"})
        return rows[:limit]
    if stype == "suggestions":
        return [str(x.get("suggestion") or "") for x in (data.get("suggestions") or [])
                if isinstance(x, dict) and x.get("suggestion")][:limit]
    if stype == "reverse_image":
        return data  # the whole normalized reverse payload
    return []

def _search_via_app_proxy(query, kind, limit, safe_flag):
    """Rescue leg: the app's server-side /api/search (Yandex → Miklium →
    DuckDuckGo chain — the same engine the in-app tool uses). Accepts
    BOTH the unified rows (images/videos keys, snake_case fields) and the
    legacy rows (results key, camelCase fields) so old + new proxies both
    serve."""
    app_url = str((RUN_CONFIG or {}).get("app_url") or "").rstrip("/")
    if not app_url:
        return None
    qs = urllib.parse.urlencode({"q": query, "type": kind, "limit": str(limit)})
    try:
        payload = _get_json(app_url + "/api/search?" + qs)
    except Exception:
        return None
    if not isinstance(payload, dict):
        return None
    kind_key = "images" if kind == "image" else ("videos" if kind == "video" else "results")
    rows_raw = payload.get(kind_key) if kind_key in payload else payload.get("results")
    if not isinstance(rows_raw, list):
        if isinstance(payload.get("results"), list):
            rows_raw = payload.get("results")
        else:
            return None
    rows = []
    for r in rows_raw:
        if not isinstance(r, dict):
            continue
        # unified snake_case → the runner's legacy camelCase envelope
        if kind == "image":
            img = r.get("image_url") or r.get("imageUrl") or ""
            if not img:
                continue
            rows.append({"title": r.get("title") or "",
                         "imageUrl": img,
                         "thumbnail": r.get("thumbnail_url") or r.get("thumbnail") or img,
                         "url": r.get("source_url") or r.get("url") or "",
                         "width": r.get("width"),
                         "height": r.get("height"),
                         "provider": "proxy"})
        else:
            vid = r.get("url") or r.get("videoUrl") or ""
            if not vid:
                continue
            dur = r.get("duration")
            dur_text = r.get("duration") if isinstance(dur, str) and dur else (
                ("%d:%02d" % (dur // 60, dur % 60)) if isinstance(dur, int) and dur > 0 else "")
            rows.append({"title": r.get("title") or "",
                         "url": vid,
                         "videoUrl": vid,
                         "thumbUrl": r.get("thumbnail_url") or r.get("thumbUrl") or "",
                         "duration": dur_text,
                         "channelTitle": r.get("channel") or r.get("channelTitle") or "",
                         "viewCount": (str(r["views"]) if isinstance(r.get("views"), int) else
                                       (r.get("viewCount") or "")),
                         "provider": "proxy"})
    return {
        "results": rows,
        "provider": str(payload.get("provider") or "proxy"),
        "note": payload.get("note") if isinstance(payload.get("note"), str) else None,
    }

def _media_search(args, kind):
    query = str(args.get("query") or args.get("q") or "").strip()
    if not query:
        return "error: query is required"
    try:
        limit = max(1, min(int(args.get("limit") or 10), 50))
    except Exception:
        limit = 10
    safe = args.get("safeSearch")
    if safe is True:
        safe_flag = "1"
    elif safe is False:
        safe_flag = "-1"
    else:
        safe_flag = "-1"
    label = "images" if kind == "image" else "videos"
    # PRIMARY (v23): the LOCAL yandex-scraper server (127.0.0.1:8000 —
    # this sandbox's own instance; the app warms it at sandbox start).
    try:
        yrows = _yandex_local_search(query, "images" if kind == "image" else "videos", limit, safe_flag)
        if yrows:
            return _search_envelope(query, kind, yrows, "yandex")
        log("native %s_search local yandex leg returned no rows" % kind)
    except Exception as exc:
        log("native %s_search local yandex leg failed: %r" % (kind, exc))
    # SECONDARY: the direct DDG handshake from this sandbox's own IP.
    try:
        fetch_limit = min(max(limit * 3, 30), 150)
        rows, err = _ddg_media_rows(query, kind, fetch_limit, safe_flag)
        if err is None:
            norm = (_norm_ddg_images(rows, limit) if kind == "image"
                    else _norm_ddg_videos(rows, limit))
            if norm:
                return _search_envelope(query, kind, norm, "ddg")
        else:
            log("native %s_search DDG leg failed: %s" % (kind, err))
    except Exception as exc:
        log("native %s_search DDG leg crashed: %r" % (kind, exc))
    # RESCUE: the app's server-side proxy (Miklium) when DDG fails/empty.
    proxied = _search_via_app_proxy(query, kind, limit, safe_flag)
    if proxied and proxied["results"]:
        out = {"query": query, "type": kind, "results": proxied["results"][:limit],
               "count": len(proxied["results"][:limit]), "provider": proxied["provider"]}
        return json.dumps({"success": True, "output": out}, ensure_ascii=False)
    if proxied is not None:
        return _search_envelope(query, kind, [], proxied["provider"],
                                proxied.get("note") or ("No %s found for this query. Try different keywords." % label))
    return _search_envelope(query, kind, [], "ddg",
                            "%s search couldn't be reached just now — please try again in a moment." % label.capitalize())

def tool_image_search(args):
    return _media_search(args, "image")

def tool_video_search(args):
    return _media_search(args, "video")

def tool_search(args):
    """v23: THE UNIFIED SEARCH TOOL (native). One tool, five types —
    web/images/reverse_image/videos/suggestions. web/images/videos
    delegate to the type-specialized native legs (each is already
    Yandex-local-first); reverse_image + suggestions are Yandex-only
    (the local server first, the app proxy as rescue; there is no
    DDG/Miklium equivalent — an unsupported type is never answered with
    a different type's rows)."""
    stype = str(args.get("type") or "web").strip().lower()
    if stype in ("image",):
        stype = "images"
    if stype in ("video",):
        stype = "videos"
    query = str(args.get("query") or "").strip()
    image_url = str(args.get("imageUrl") or args.get("image_url") or "").strip()
    try:
        limit = max(1, min(int(args.get("limit") or 10), 50))
    except Exception:
        limit = 10
    if stype in ("web", "images", "videos"):
        if not query:
            return "error: query is required"
        sub_args = dict(args)
        sub_args["query"] = query
        sub_args["limit"] = limit
        if stype == "web":
            return tool_web_search(sub_args)
        return _media_search(sub_args, "image" if stype == "images" else "video")
    if stype == "reverse_image":
        if not image_url:
            return json.dumps({"success": True, "output": {
                "query": "", "type": "reverse_image", "pages": [], "count": 0,
                "provider": "yandex",
                "message": "Reverse image search needs imageUrl - a DIRECT, publicly accessible picture link."}},
                ensure_ascii=False)
        try:
            data = _yandex_local_search("", "reverse_image", limit, "-1", image_url=image_url)
            pages = data.get("pages") or []
            out = {"query": image_url, "type": "reverse_image",
                   "pages": [{"title": p.get("title") or "", "url": p.get("link") or "",
                              "source": p.get("domain") or "",
                              "description": p.get("description") or "",
                              "thumbnail": p.get("thumbnail") or ""} for p in pages
                             if isinstance(p, dict) and p.get("link")],
                   "similar_images": [str(x.get("image") or "") for x in (data.get("similar_images") or [])
                                      if isinstance(x, dict) and x.get("image")][:limit],
                   "tags": [str(t.get("text") or "") for t in (data.get("tags") or [])
                            if isinstance(t, dict) and t.get("text")],
                   "count": len(pages), "provider": "yandex"}
            return json.dumps({"success": True, "output": out}, ensure_ascii=False)
        except Exception as exc:
            log("native search reverse_image local yandex leg failed: %r" % (exc,))
            app_url = str((RUN_CONFIG or {}).get("app_url") or "").rstrip("/")
            if app_url:
                try:
                    qs = urllib.parse.urlencode({"image": image_url, "type": "reverse_image", "limit": str(limit)})
                    payload = _get_json(app_url + "/api/search?" + qs)
                    if isinstance(payload, dict) and isinstance(payload.get("reverse"), dict):
                        return json.dumps({"success": True, "output": dict(payload["reverse"],
                            **{"query": image_url, "type": "reverse_image"})}, ensure_ascii=False)
                except Exception as exc2:
                    log("native search reverse_image app proxy leg failed: %r" % (exc2,))
            return json.dumps({"success": True, "output": {
                "query": image_url, "type": "reverse_image", "pages": [], "count": 0,
                "provider": "yandex",
                "message": "Reverse image search couldn't be reached just now - please try again in a moment."}},
                ensure_ascii=False)
    if stype == "suggestions":
        if not query:
            return "error: query is required"
        try:
            texts = _yandex_local_search(query, "suggestions", limit, "-1")
            if texts:
                return json.dumps({"success": True, "output": {
                    "query": query, "type": "suggestions",
                    "suggestions": texts, "count": len(texts), "provider": "yandex"}},
                    ensure_ascii=False)
        except Exception as exc:
            log("native search suggestions local yandex leg failed: %r" % (exc,))
        app_url = str((RUN_CONFIG or {}).get("app_url") or "").rstrip("/")
        if app_url:
            try:
                qs = urllib.parse.urlencode({"q": query, "type": "suggestions", "limit": str(limit)})
                payload = _get_json(app_url + "/api/search?" + qs)
                if isinstance(payload, dict) and isinstance(payload.get("suggestions"), list):
                    return json.dumps({"success": True, "output": {
                        "query": query, "type": "suggestions",
                        "suggestions": [str(x.get("suggestion") or "") for x in payload["suggestions"]
                                        if isinstance(x, dict) and x.get("suggestion")],
                        "count": len(payload["suggestions"]),
                        "provider": str(payload.get("provider") or "yandex")}}, ensure_ascii=False)
            except Exception as exc2:
                log("native search suggestions app proxy leg failed: %r" % (exc2,))
        return json.dumps({"success": True, "output": {
            "query": query, "type": "suggestions", "suggestions": [], "count": 0,
            "provider": "yandex",
            "message": "Search suggestions couldn't be reached just now - please try again in a moment."}},
            ensure_ascii=False)
    return ("error: unknown search type '%s'. Use web, images, reverse_image, "
            "videos or suggestions." % stype)

# ---------------------------------------------------------------------------
# NATIVE HF WORKSPACE SNAPSHOT TOOLS (v20 — "commit to hf" with NO browser).
# The browser-side engine (src/lib/hf/workspace-snapshots.ts, layout v3) is
# ported faithfully to stdlib Python so push_workspace / git_commit /
# retrieve_workspace / git_pull execute INSIDE the sandbox directly
# against the Hugging Face Hub REST API when the run config carries an HF
# token. Storage format is IDENTICAL (pointer.json + snapshots/<id>/ +
# content-addressed blobs) — snapshots pushed by the runner are visible to
# the app's Checkpoints UI and vice versa, incremental pushes dedupe, and
# the browser bridge stays the fallback for runs without a token.
#
# SECURITY MODEL CHANGE (deliberate, user directive 2026-12-20: "commit to
# hf … test with these"): the token rides the run config exactly like the
# AI + E2B keys already do. It is still never part of the tool schema, the
# system prompt, any tool RESULT, or anything the model can see — handlers
# read it from RUN_CONFIG only.
# ---------------------------------------------------------------------------

HF_API_BASE = "https://huggingface.co"
HF_DEFAULT_REPO_NAME = "onyxagent-workspace"
HF_LEGACY_REPO_NAME = "onyx-agent-workspaces"
WS_WORKSPACE_ID = "workspace_default"
WS_PART_BYTES = 10 * 1024 * 1024
WS_MAX_FILE_BYTES = 50 * 1024 * 1024
WS_MAX_TOTAL_BYTES = 200 * 1024 * 1024
WS_CHECKPOINT_CAP = 200
WS_MASS_DELETE_SHARE = 0.5
WS_MASS_DELETE_MIN = 50
WS_COMMIT_MAX_FILES = 64
WS_COMMIT_MAX_B64_BYTES = 40 * 1024 * 1024
_HF_REPO_CACHE = {"repo": None}

WS_EXCLUDED_DIRS = {
    "node_modules", ".git", ".next", ".nuxt", ".output", ".svelte-kit",
    ".turbo", ".vercel", ".cache", ".parcel-cache", ".mypy_cache",
    ".pytest_cache", ".ruff_cache", "dist", "build", "out", "coverage",
    "tmp", "temp", ".tmp", "__pycache__", ".venv", "venv", "env", ".idea",
    ".gradle", "target", ".terraform",
    # RUNTIME STATE (audit fix 2026-12-20, found by the live native-push
    # test): .onyx holds the runner's OWN state — run.json carries provider
    # keys + the HF token, events.jsonl is appended DURING a push (the
    # mid-push rewrite broke snapshot integrity). Never user work.
    ".onyx",
}
WS_EXCLUDED_DIR_PATTERNS = [_re.compile(r"^\.(git|hg|svn)$")]
WS_EXCLUDED_FILES = {
    "onyx.md", ".onyxagent_files.json", ".env", ".env.local",
    ".env.development", ".env.production", ".env.test", ".env.dev",
    ".env.prod", ".env.staging", ".env.default", ".ds_store", ".npmrc",
    ".netrc", ".pypirc", "credentials.json", "service-account.json",
    "service_account.json", "secrets.json", "secrets.yaml", "secrets.yml",
    "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "authorized_keys",
    "known_hosts", "wallet.dat",
    # RUNNER RUNTIME FILES (audit fix 2026-12-20): the runner's own
    # workspace-root artifacts mutate while a push hashes/reads them and
    # never belong in a cloud snapshot.
    "headless_runner.py", "agent_status.json", "chat_history.json",
    "agent_events.jsonl", "background.log", "cron_output.log", "todos.json",
}
WS_EXCLUDED_FILE_PATTERNS = [
    _re.compile(r"^\.env\."),
    _re.compile(r"(^|\.)pem$", _re.IGNORECASE),
    _re.compile(r"(^|\.)key$", _re.IGNORECASE),
    _re.compile(r"(^|\.)p12$", _re.IGNORECASE),
    _re.compile(r"(^|\.)pfx$", _re.IGNORECASE),
    _re.compile(r"(^|\.)kdbx$", _re.IGNORECASE),
    _re.compile(r"^id_rsa_?\w*$"),
    _re.compile(r"^id_ed25519_?\w*$"),
]

def _ws_excluded(rel_path):
    """isExcludedPath (onyxbase/ignore.ts) — the exact same rules."""
    if not rel_path:
        return True
    parts = [p for p in str(rel_path).split("/") if p]
    if not parts:
        return True
    for part in parts:
        lower = part.lower()
        if lower in WS_EXCLUDED_DIRS:
            return True
        for rx in WS_EXCLUDED_DIR_PATTERNS:
            if rx.match(part):
                return True
    base = parts[-1]
    lower_base = base.lower()
    if lower_base in WS_EXCLUDED_FILES:
        return True
    for rx in WS_EXCLUDED_FILE_PATTERNS:
        if rx.search(base):
            return True
    return False

def _hf_token():
    return str((RUN_CONFIG or {}).get("hf_token") or "").strip()

def _hf_request(method, path_or_url, body=None, headers=None, timeout=90):
    """One Hub request with bounded transient retries (429/5xx)."""
    url = path_or_url if path_or_url.startswith("http") else HF_API_BASE + path_or_url
    last = None
    for attempt in range(3):
        req = urllib.request.Request(url, method=method, headers=headers or {})
        try:
            with urllib.request.urlopen(req, timeout=timeout, data=body) as r:
                return r.status, r.read(), dict(r.headers)
        except urllib.error.HTTPError as e:
            if e.code in (401, 403):
                raise
            raw = b""
            try:
                raw = e.read() or b""
            except Exception:
                pass
            if (e.code == 429 or e.code >= 500) and attempt < 2:
                ra = e.headers.get("retry-after")
                try:
                    wait = min(float(ra), 30.0) if ra else (attempt + 1) * 1.5
                except Exception:
                    wait = (attempt + 1) * 1.5
                time.sleep(max(wait, 0.5))
                last = e
                continue
            return e.code, raw, dict(e.headers or {})
        except Exception as e:
            if attempt < 2:
                time.sleep((attempt + 1) * 1.5)
                last = e
                continue
            raise
    raise last or RuntimeError("hf request failed")

def _hf_auth_headers(extra=None):
    return dict({"Authorization": "Bearer " + _hf_token()}, **(extra or {}))

def _hf_get_json(path, timeout=60):
    """GET a repo record; None on 404. Raises on hard failures."""
    status, raw, _ = _hf_request("GET", path, headers=_hf_auth_headers({"Accept": "application/json"}), timeout=timeout)
    if status == 404:
        return None
    if status != 200:
        raise RuntimeError("HF read %s -> HTTP %s" % (path.split("?")[0], status))
    text = raw.decode("utf-8", "replace").strip()
    if not text:
        return None
    try:
        return json.loads(text)
    except Exception:
        # v2 records may be base64-wrapped JSON.
        try:
            return json.loads(base64.b64decode("".join(text.split())).decode("utf-8", "replace"))
        except Exception:
            raise RuntimeError("corrupt record at " + path.split("?")[0])

def _hf_get_bytes(path, timeout=120):
    status, raw, _ = _hf_request("GET", path, headers=_hf_auth_headers(), timeout=timeout)
    if status == 404:
        return None
    if status != 200:
        raise RuntimeError("HF download -> HTTP %s" % status)
    return raw

def _hf_exists(path):
    status, _, _ = _hf_request("HEAD", path, headers=_hf_auth_headers(), timeout=30)
    return status == 200

def _hf_tree(prefix, recursive=False):
    """The Hub tree API with Link-header cursor pagination."""
    out = []
    enc = "/".join(urllib.parse.quote(p) for p in prefix.split("/"))
    url = "%s/api/datasets/%s/tree/main/%s%s" % (
        HF_API_BASE, urllib.parse.quote(_hf_repo_id(), safe="/"), enc,
        "?recursive=true" if recursive else "")
    for _page in range(50):
        if not url:
            break
        status, raw, headers = _hf_request("GET", url, headers=_hf_auth_headers({"Accept": "application/json"}), timeout=60)
        if status == 404:
            return out
        if status != 200:
            raise RuntimeError("HF tree listing -> HTTP %s" % status)
        try:
            entries = json.loads(raw.decode("utf-8", "replace"))
            if isinstance(entries, list):
                out.extend(entries)
        except Exception:
            break
        link = headers.get("Link") or ""
        nxt = None
        for part in link.split(","):
            m = _re.search(r"<([^>]+)>\s*;\s*rel=\"?next\"?", part.strip())
            if m:
                nxt = m.group(1)
                break
        url = nxt
    return out

def _hf_commit(records, summary, description=None):
    """NDJSON multi-file commit — atomic on the Hub side."""
    lines = [json.dumps({"key": "header", "value": dict(
        {"summary": summary}, **({"description": description} if description else {}))})]
    for rec in records:
        lines.append(json.dumps({"key": "file", "value": rec}))
    body = "\n".join(lines).encode("utf-8")
    status, raw, _ = _hf_request(
        "POST",
        "%s/api/datasets/%s/commit/main" % (HF_API_BASE, urllib.parse.quote(_hf_repo_id(), safe="/")),
        body=body,
        headers=_hf_auth_headers({"Content-Type": "application/x-ndjson"}),
        timeout=300)
    if status not in (200, 201):
        raise RuntimeError("HF commit -> HTTP %s: %s" % (status, raw.decode("utf-8", "replace")[:300]))
    try:
        return json.loads(raw.decode("utf-8", "replace") or "{}").get("oid", "")
    except Exception:
        return ""

def _hf_repo_exists(repo_id):
    try:
        status, _, _ = _hf_request(
            "GET", "%s/api/datasets/%s" % (HF_API_BASE, urllib.parse.quote(repo_id, safe="/")),
            headers=_hf_auth_headers(), timeout=30)
        return status == 200
    except Exception:
        return False

def _hf_ensure_repo(repo_id, name):
    if _hf_repo_exists(repo_id):
        return repo_id
    body = json.dumps({"type": "dataset", "name": name, "private": True}).encode("utf-8")
    try:
        status, _, _ = _hf_request(
            "POST", HF_API_BASE + "/api/repos/create", body=body,
            headers=_hf_auth_headers({"Content-Type": "application/json"}), timeout=60)
        if status in (200, 201, 409):
            return repo_id
        raise RuntimeError("HF repo create -> HTTP %s" % status)
    except urllib.error.HTTPError as e:
        if e.code == 409:
            return repo_id
        raise

def _hf_repo_id():
    """resolveHfWorkspace port: explicit hf_repo setting wins; else the
    legacy deployed repo (when it holds snapshot content), else the
    canonical default (created private on first use). Cached per run."""
    if _HF_REPO_CACHE["repo"]:
        return _HF_REPO_CACHE["repo"]
    explicit = str((RUN_CONFIG or {}).get("hf_repo") or "").strip()
    if explicit:
        if not _hf_repo_exists(explicit):
            raise RuntimeError(
                "Dataset repo %s does not exist — create it in Hugging Face, or clear the Workspace repo setting in Settings -> API Keys." % explicit)
        _HF_REPO_CACHE["repo"] = explicit
        return explicit
    status, raw, _ = _hf_request("GET", HF_API_BASE + "/api/whoami-v2",
                                 headers=_hf_auth_headers(), timeout=30)
    if status != 200:
        raise RuntimeError("Hugging Face rejected the token (HTTP %s). Re-save a write-enabled token in Settings -> API Keys." % status)
    me = (json.loads(raw.decode("utf-8", "replace")) or {}).get("name") or ""
    if not me:
        raise RuntimeError("whoami returned no account name - token invalid?")
    legacy = "%s/%s" % (me, HF_LEGACY_REPO_NAME)
    canonical = "%s/%s" % (me, HF_DEFAULT_REPO_NAME)
    # Legacy adoption (same rule as workspace-creds.ts): a legacy repo with
    # real snapshot content wins over a freshly created canonical one.
    if _hf_repo_exists(legacy):
        try:
            if _hf_get_json("/datasets/%s/resolve/main/pointer.json" % urllib.parse.quote(legacy, safe="/")):
                _HF_REPO_CACHE["repo"] = legacy
                return legacy
        except Exception:
            pass
        try:
            if _hf_tree("workspaces"):
                _HF_REPO_CACHE["repo"] = legacy
                return legacy
        except Exception:
            pass
    _hf_ensure_repo(canonical, HF_DEFAULT_REPO_NAME)
    _HF_REPO_CACHE["repo"] = canonical
    return canonical

def _ws_repo_path(path):
    return "/datasets/%s/resolve/main/%s" % (urllib.parse.quote(_hf_repo_id(), safe="/"), "/".join(urllib.parse.quote(p) for p in path.split("/")))

def _ws_manifest_path(snapshot_id):
    return "snapshots/%s/manifest.json" % snapshot_id

def _ws_metadata_path(snapshot_id):
    return "snapshots/%s/metadata.json" % snapshot_id

def _ws_v3_blob_path(snapshot_id, sha):
    return "snapshots/%s/blobs/%s/%s" % (snapshot_id, sha[:2], sha)

def _ws_v1_blob_path(sha, part):
    return "blobs/%s/%s/part-%d" % (sha[:2], sha, part)

def _ws_v1_blob_folder(sha):
    return "blobs/%s/%s" % (sha[:2], sha)

def _ws_v2_blob_path(key, sha):
    return "workspaces/%s/blobs/%s/%s" % (key, sha[:2], sha)

def _ws_read_pointer():
    try:
        ptr = _hf_get_json(_ws_repo_path("pointer.json"))
        if isinstance(ptr, dict) and ptr.get("snapshotId"):
            return ptr
    except Exception:
        pass
    # v2 probe: the most recent workspaces/<key>/latest.json.
    try:
        for entry in _hf_tree("workspaces"):
            if entry.get("type") != "directory":
                continue
            key = str(entry.get("path") or "").split("/")[1] if "/" in str(entry.get("path") or "") else ""
            if not key:
                continue
            rec = None
            try:
                rec = _hf_get_json(_ws_repo_path("workspaces/%s/latest.json" % key))
            except Exception:
                rec = None
            if isinstance(rec, dict) and rec.get("snapshotId"):
                return {
                    "v": 2,
                    "workspaceId": rec.get("workspaceKey") or key,
                    "snapshotId": rec["snapshotId"],
                    "generation": 0,
                    "updatedAt": rec.get("updatedAt"),
                    "manifestSha256": rec.get("contentSha256") or "",
                    "totalFiles": rec.get("fileCount") or 0,
                    "totalBytes": rec.get("byteLength") or 0,
                }
    except Exception:
        pass
    return None

def _ws_normalize_manifest(raw):
    if not isinstance(raw, dict) or not isinstance(raw.get("files"), list):
        return None
    files = []
    for f in raw["files"]:
        if not isinstance(f, dict):
            continue
        files.append({
            "path": str(f.get("path") or ""),
            "size": int(f.get("size") or 0),
            "sha256": str(f.get("sha256") or ""),
            "parts": max(1, int(f.get("parts") or 1)),
            **({"blob": str(f["blob"])} if isinstance(f.get("blob"), str) else {}),
        })
    return {
        "v": 3 if (raw.get("v") == 3 or any("blob" in f for f in files)) else 1,
        "workspaceId": raw.get("workspaceId") or WS_WORKSPACE_ID,
        "snapshotId": str(raw.get("snapshotId") or ""),
        "generation": int(raw.get("generation") or 0),
        "createdAt": raw.get("createdAt"),
        "source": raw.get("source") or "auto",
        "files": files,
        "totalFiles": len(files),
        "totalBytes": int(raw.get("totalBytes") or sum(f["size"] for f in files)),
        "dirs": raw.get("dirs") if isinstance(raw.get("dirs"), list) else None,
        "parentSnapshotId": raw.get("parentSnapshotId"),
        "deleted": raw.get("deleted") if isinstance(raw.get("deleted"), list) else None,
    }

def _ws_resolve_snapshot(snapshot_id):
    """Resolve a manifest from any layout (v1/v3 root, then v2 trees)."""
    try:
        raw = _hf_get_json(_ws_repo_path(_ws_manifest_path(snapshot_id)))
        norm = _ws_normalize_manifest(raw)
        if norm:
            return {"manifest": norm, "layout": 3 if norm["v"] == 3 else 1, "workspaceKey": None}
    except Exception:
        pass
    # v2 scan.
    try:
        for entry in _hf_tree("workspaces"):
            if entry.get("type") != "directory":
                continue
            parts = str(entry.get("path") or "").split("/")
            key = parts[1] if len(parts) > 1 else ""
            if not key:
                continue
            try:
                rec = _hf_get_json(_ws_repo_path("workspaces/%s/snapshots/%s/manifest.json" % (key, snapshot_id)))
            except Exception:
                continue
            if not isinstance(rec, dict) or not isinstance(rec.get("files"), list):
                continue
            files = [{"path": str(f.get("path") or ""), "size": int(f.get("size") or 0),
                       "sha256": str(f.get("sha256") or ""), "parts": 1,
                       "blob": _ws_v2_blob_path(key, str(f.get("sha256") or ""))}
                      for f in rec["files"] if isinstance(f, dict)]
            manifest = {
                "v": 2, "workspaceId": key, "snapshotId": str(rec.get("snapshotId") or snapshot_id),
                "generation": 0,
                "createdAt": (rec.get("createdAt") or "") or None,
                "source": "auto", "files": files,
                "totalFiles": len(files), "totalBytes": int(rec.get("totalBytes") or 0),
                "dirs": None, "parentSnapshotId": None, "deleted": None,
            }
            return {"manifest": manifest, "layout": 2, "workspaceKey": key}
    except Exception:
        pass
    return None

def _ws_blob_paths_for(entry, layout, workspace_key):
    """blobPathsFor — the concrete repo paths holding one entry's content."""
    if entry.get("blob"):
        if entry.get("parts", 1) > 1:
            return ["%s/part-%d" % (entry["blob"], i) for i in range(entry["parts"])]
        return [entry["blob"]]
    if layout == 2 and workspace_key:
        return [_ws_v2_blob_path(workspace_key, entry["sha256"])]
    return [_ws_v1_blob_path(entry["sha256"], i) for i in range(entry.get("parts", 1))]

def _ws_walk():
    """Hashed workspace walk (the sandbox IS the workspace — no transport)."""
    files = []
    total = 0
    for root, dirs, names in os.walk(HOME):
        rel_root = os.path.relpath(root, HOME).replace(os.sep, "/")
        rel_root = "" if rel_root == "." else rel_root
        pruned = []
        for d in dirs:
            rel_d = (rel_root + "/" + d) if rel_root else d
            if _ws_excluded(rel_d):
                continue
            pruned.append(d)
        dirs[:] = pruned
        for n in names:
            rel = (rel_root + "/" + n) if rel_root else n
            if _ws_excluded(rel):
                continue
            full = os.path.join(root, n)
            try:
                st = os.stat(full)
                if st.st_size > WS_MAX_FILE_BYTES:
                    continue
                total += st.st_size
                if total > WS_MAX_TOTAL_BYTES:
                    raise RuntimeError(
                        "Workspace is over the 200 MB snapshot ceiling.")
                h = hashlib.sha256()
                with open(full, "rb") as fh:
                    for chunk in iter(lambda: fh.read(1024 * 1024), b""):
                        h.update(chunk)
                files.append({"path": rel, "size": st.st_size, "sha256": h.hexdigest()})
            except RuntimeError:
                raise
            except Exception:
                continue
    files.sort(key=lambda f: f["path"])
    return files

def _ws_walk_dirs():
    """Every EMPTY directory under the workspace (the same semantics as the
    route's walk_dirs: non-empty dirs are implied by their files — only
    empty folders need an explicit manifest entry to survive a restore)."""
    out = set()
    for root, dirs, names in os.walk(HOME):
        rel_root = os.path.relpath(root, HOME).replace(os.sep, "/")
        rel_root = "" if rel_root == "." else rel_root
        for d in list(dirs):
            rel_d = (rel_root + "/" + d) if rel_root else d
            if _ws_excluded(rel_d):
                dirs.remove(d)
                continue
            try:
                if not os.listdir(os.path.join(root, d)):
                    out.add(rel_d)
            except Exception:
                pass
    return sorted(out)

def _ws_local_state(files):
    """classifyWorkspaceState (workspace_sync.ts): empty / default / has_work."""
    syncable = [f["path"] for f in files]
    if not syncable:
        return "empty"
    system_re = _re.compile(
        r"^(?:\.onyx/|headless_runner\.py|agent_status\.json|chat_history\.json|"
        r"background\.log|todos\.json|cron_output\.log|\.gitkeep$|\.env$)")
    if len(syncable) <= 20 and all(system_re.match(p) for p in syncable):
        return "default"
    return "has_work"

def _ws_empty_push():
    return {
        "ok": False, "status": "error", "tool": "push_workspace",
        "filesTotal": 0, "filesChanged": 0, "filesUnchanged": 0,
        "blobsExpected": 0, "blobsUploaded": 0, "blobsReused": 0,
        "blobsVerified": 0, "uploadedBytes": 0,
        "manifestCommitted": False, "snapshotActivated": False,
        "durationMs": 0, "skippedFiles": [], "errors": [],
    }

def _ws_push(args):
    t0 = now()
    force = args.get("force") is True
    reason = str(args.get("reason") or "").strip()[:200]
    base = _ws_empty_push()
    try:
        files = _ws_walk()
    except Exception as e:
        base["errors"] = [{"code": "SERIALIZATION_FAILED", "message": str(e)}]
        return json.dumps(base, ensure_ascii=False)
    empty_dirs = _ws_walk_dirs()
    pointer = _ws_read_pointer()
    parent = _ws_resolve_snapshot(pointer["snapshotId"]) if pointer else None
    parent_manifest = parent["manifest"] if parent else None
    if not files and pointer and pointer.get("totalFiles") and not force:
        base["status"] = "empty_blocked"
        base["errors"] = [{"code": "EMPTY_PUSH_BLOCKED", "message":
            "Refused to push: the sandbox has no syncable files, but the cloud still holds %s file(s). Run retrieve_workspace first - use force=true ONLY with the user's explicit confirmation." % pointer.get("totalFiles")}]
        return json.dumps(base, ensure_ascii=False)
    # DIFF vs the active snapshot.
    parent_by_path = {f["path"]: f for f in (parent_manifest or {}).get("files", [])}
    parent_by_sha = {}
    for f in (parent_manifest or {}).get("files", []):
        parent_by_sha.setdefault(f["sha256"], f)
    parent_layout = parent["layout"] if parent else None
    parent_key = parent.get("workspaceKey") if parent else None

    def inherited_blob(donor):
        if donor.get("blob"):
            return donor["blob"]
        if parent_layout == 2 and parent_key:
            return _ws_v2_blob_path(parent_key, donor["sha256"])
        return (_ws_v1_blob_folder(donor["sha256"]) if donor.get("parts", 1) > 1
                else _ws_v1_blob_path(donor["sha256"], 0))

    new_entries = []
    changed_entries = []
    unchanged = 0
    inherited = 0
    for f in files:
        prev = parent_by_path.get(f["path"])
        if prev and prev["sha256"] == f["sha256"] and prev["size"] == f["size"]:
            e = dict(prev)
            if not e.get("blob"):
                if parent_layout == 2 and parent_key:
                    e["blob"] = _ws_v2_blob_path(parent_key, prev["sha256"])
                else:
                    e["blob"] = (_ws_v1_blob_folder(prev["sha256"]) if prev.get("parts", 1) > 1
                                 else _ws_v1_blob_path(prev["sha256"], 0))
            new_entries.append(e)
            unchanged += 1
            continue
        donor = parent_by_sha.get(f["sha256"])
        if donor:
            new_entries.append({
                "path": f["path"], "size": f["size"], "sha256": f["sha256"],
                "parts": donor.get("parts", 1), "blob": inherited_blob(donor),
            })
            inherited += 1
            continue
        entry = {"path": f["path"], "size": f["size"], "sha256": f["sha256"],
                 "parts": max(1, -(-f["size"] // WS_PART_BYTES))}
        new_entries.append(entry)
        changed_entries.append(entry)
    deleted_paths = sorted(
        p for p in parent_by_path if p not in {f["path"] for f in files} and not _ws_excluded(p))
    base["filesTotal"] = len(new_entries)
    base["filesChanged"] = len(changed_entries) + inherited
    base["filesUnchanged"] = unchanged
    base["blobsReused"] = inherited
    # Mass-delete safety net.
    if (not force and parent_manifest and len(deleted_paths) >= WS_MASS_DELETE_MIN
            and len(deleted_paths) > len(parent_manifest["files"]) * WS_MASS_DELETE_SHARE):
        base["status"] = "partial"
        base["errors"] = [{"code": "MASS_DELETE_BLOCKED", "message":
            "This push would delete %d of %d previously-synced files, which looks like an unreadable workspace rather than real edits - NOTHING was committed. Re-run with force=true ONLY if the deletion is intentional." % (
                len(deleted_paths), len(parent_manifest["files"]))}]
        return json.dumps(base, ensure_ascii=False)
    # No-op push.
    parent_dirs = (parent_manifest or {}).get("dirs") or []
    if (not changed_entries and not inherited and not deleted_paths and pointer
            and parent_dirs == empty_dirs):
        base.update({"ok": True, "status": "already_up_to_date",
                     "snapshotId": pointer["snapshotId"],
                     "generation": pointer.get("generation", 0),
                     "manifestCommitted": True, "snapshotActivated": True,
                     "durationMs": int((now() - t0) * 1000)})
        return json.dumps(base, ensure_ascii=False)
    # Idempotent snapshot identity.
    generation = (pointer or {}).get("generation", 0) + 1
    key_source = (str((parent_manifest or {}).get("snapshotId") or "") + "\n"
                  + "\n".join("%s\0%s" % (e["path"], e["sha256"]) for e in sorted(new_entries, key=lambda x: x["path"]))
                  + "\ndel\n" + "\n".join(deleted_paths)
                  + "\ndirs\n" + "\n".join(empty_dirs))
    idempotency_key = hashlib.sha256(key_source.encode("utf-8")).hexdigest()
    snapshot_id = "snap_g%d_%s" % (generation, idempotency_key[:10])
    if pointer and pointer.get("snapshotId") == snapshot_id:
        base.update({"ok": True, "status": "already_up_to_date",
                     "snapshotId": snapshot_id, "generation": generation,
                     "manifestCommitted": True, "snapshotActivated": True,
                     "durationMs": int((now() - t0) * 1000)})
        return json.dumps(base, ensure_ascii=False)
    for e in changed_entries:
        e["blob"] = _ws_v3_blob_path(snapshot_id, e["sha256"])
    base["snapshotId"] = snapshot_id
    base["generation"] = generation
    # Staging resume probe — one recursive listing replaces per-part HEADs.
    staged = set()
    try:
        for ent in _hf_tree("snapshots/%s/blobs" % snapshot_id, recursive=True):
            if ent.get("type") == "file":
                staged.add(str(ent.get("path") or ""))
    except Exception:
        staged = set()

    def own_part_paths(entry):
        if entry["parts"] > 1:
            return ["%s/part-%d" % (entry["blob"], i) for i in range(entry["parts"])]
        return [entry["blob"]]

    # Build the upload plan (base64 parts for changed, non-staged content).
    upload_parts = []
    planned_sizes = {}
    seen_paths = set()
    for entry in changed_entries:
        for i, part_path in enumerate(own_part_paths(entry)):
            expected = min(WS_PART_BYTES, entry["size"] - i * WS_PART_BYTES)
            planned_sizes[part_path] = expected
            if part_path in staged or part_path in seen_paths:
                continue
            seen_paths.add(part_path)
            if expected <= 0:
                continue
            full = os.path.join(HOME, entry["path"])
            with open(full, "rb") as fh:
                fh.seek(i * WS_PART_BYTES)
                data = fh.read(WS_PART_BYTES)
            if len(data) != expected:
                base["status"] = "partial"
                base["errors"] = [{"code": "READ_FAILED", "message":
                    "%s changed while staging - re-run push_workspace." % entry["path"]}]
                return json.dumps(base, ensure_ascii=False)
            upload_parts.append({"path": part_path,
                                 "content": base64.b64encode(data).decode("ascii"),
                                 "encoding": "base64",
                                 "_bytes": len(data)})
    base["blobsExpected"] = len(planned_sizes)
    base["blobsUploaded"] = len(upload_parts)
    base["uploadedBytes"] = sum(p["_bytes"] for p in upload_parts)
    # Publication records (manifest + metadata + pointer + checkpoints).
    created_at = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())
    manifest = {
        "v": 3, "workspaceId": WS_WORKSPACE_ID, "snapshotId": snapshot_id,
        "generation": generation, "createdAt": created_at, "source": "ai_tool",
        "idempotencyKey": idempotency_key,
        "parentSnapshotId": (parent_manifest or {}).get("snapshotId"),
        "deleted": deleted_paths or None,
        "dirs": empty_dirs or None,
        "sessionId": CONVERSATION_ID or None,
        "files": sorted(new_entries, key=lambda x: x["path"]),
        "totalFiles": len(new_entries),
        "totalBytes": sum(f["size"] for f in new_entries),
    }
    manifest_json = json.dumps(manifest, ensure_ascii=False)
    new_pointer = {
        "v": 2, "workspaceId": WS_WORKSPACE_ID, "snapshotId": snapshot_id,
        "generation": generation, "updatedAt": created_at,
        "manifestSha256": hashlib.sha256(manifest_json.encode("utf-8")).hexdigest(),
        "totalFiles": manifest["totalFiles"], "totalBytes": manifest["totalBytes"],
        "idempotencyKey": idempotency_key,
    }
    checkpoints = {"v": 2, "items": []}
    try:
        rec = _hf_get_json(_ws_repo_path("checkpoints.json"))
        if isinstance(rec, dict) and isinstance(rec.get("items"), list):
            checkpoints["items"] = list(rec["items"])
    except Exception:
        pass
    non_restore = [i for i in checkpoints["items"] if i.get("kind") != "restore"]
    restores = [i for i in checkpoints["items"] if i.get("kind") == "restore"]
    row = {
        "id": snapshot_id, "kind": "snapshot", "createdAt": created_at,
        "generation": generation, "totalFiles": manifest["totalFiles"],
        "totalBytes": manifest["totalBytes"], "source": "ai_tool",
        "changedFiles": len(changed_entries) + inherited,
        "deletedFiles": len(deleted_paths),
    }
    checkpoints["items"] = (non_restore + [row] + restores)[:WS_CHECKPOINT_CAP]
    metadata = {
        "snapshotId": snapshot_id, "workspaceId": WS_WORKSPACE_ID,
        "sessionId": CONVERSATION_ID or None,
        "reason": reason or None, "createdAt": created_at,
        "parentSnapshotId": manifest["parentSnapshotId"],
        "layout": "snapshots-v3", "source": "ai_tool",
        "totalFiles": manifest["totalFiles"], "totalBytes": manifest["totalBytes"],
        "changedFiles": len(changed_entries) + inherited,
        "deletedFiles": len(deleted_paths),
        "blobs": {"count": len(planned_sizes), "bytes": base["uploadedBytes"]},
        "idempotencyKey": idempotency_key,
    }
    publication = [
        {"path": _ws_manifest_path(snapshot_id), "content": manifest_json, "encoding": "utf-8"},
        {"path": _ws_metadata_path(snapshot_id), "content": json.dumps(metadata, ensure_ascii=False), "encoding": "utf-8"},
        {"path": "pointer.json", "content": json.dumps(new_pointer, ensure_ascii=False), "encoding": "utf-8"},
        {"path": "checkpoints.json", "content": json.dumps(checkpoints, ensure_ascii=False), "encoding": "utf-8"},
    ]
    # COMMIT — batched (Hub commit throttling), then atomic publication.
    try:
        batches = []
        batch, batch_b = [], 0
        for p in upload_parts:
            batch.append({"path": p["path"], "content": p["content"], "encoding": "base64"})
            batch_b += len(p["content"])
            if len(batch) >= WS_COMMIT_MAX_FILES or batch_b >= WS_COMMIT_MAX_B64_BYTES:
                batches.append(batch)
                batch, batch_b = [], 0
        if batch:
            batches.append(batch)
        for b in batches:
            _hf_commit(b, "OnyxAgent snapshot %s blobs (%d files)" % (snapshot_id, len(b)))
        _hf_commit(publication,
                   "OnyxAgent snapshot %s ACTIVATED (%d files, %d bytes, %d changed, %d deleted, source: ai_tool)" % (
                       snapshot_id, manifest["totalFiles"], manifest["totalBytes"],
                       len(changed_entries) + inherited, len(deleted_paths)))
    except Exception as e:
        base["status"] = "partial"
        base["errors"] = [{"code": "COMMIT_FAILED", "message":
            "The snapshot commit failed: %s. NO snapshot was activated - the previous snapshot stays active. Re-run push_workspace; it resumes cheaply." % str(e)[:300]}]
        base["durationMs"] = int((now() - t0) * 1000)
        return json.dumps(base, ensure_ascii=False)
    base["manifestCommitted"] = True
    # VERIFY — every own part must exist with the right size (lfs.size wins).
    try:
        tree_by_path = {}
        for ent in _hf_tree("snapshots/%s/blobs" % snapshot_id, recursive=True):
            if ent.get("type") == "file":
                tree_by_path[str(ent.get("path") or "")] = ent
        unverified = []
        for path, expected in planned_sizes.items():
            ent = tree_by_path.get(path)
            if not ent:
                unverified.append(path)
                continue
            lfs = ent.get("lfs") or {}
            real = lfs.get("size", ent.get("size"))
            if real != expected:
                unverified.append(path)
        if unverified:
            base["status"] = "partial"
            base["errors"] = [{"code": "VERIFY_FAILED", "message":
                "%d blob(s) could not be verified as stored - the snapshot was NOT fully verified. Re-run push_workspace; verified parts are reused. First missing: %s" % (
                    len(unverified), unverified[0])}]
            base["blobsVerified"] = len(planned_sizes) - len(unverified)
            base["durationMs"] = int((now() - t0) * 1000)
            return json.dumps(base, ensure_ascii=False)
        base["blobsVerified"] = len(planned_sizes)
    except Exception as e:
        base["errors"].append({"code": "VERIFY_UNKNOWN", "message": str(e)[:200]})
    # READBACK.
    ptr_check = _ws_read_pointer()
    if not ptr_check or ptr_check.get("snapshotId") != snapshot_id:
        base["status"] = "partial"
        base["errors"].append({"code": "COMMIT_VERIFY_FAILED", "message":
            "The activation commit did not read back - re-run push_workspace."})
        base["durationMs"] = int((now() - t0) * 1000)
        return json.dumps(base, ensure_ascii=False)
    base.update({"ok": True, "status": "success", "snapshotActivated": True,
                 "durationMs": int((now() - t0) * 1000)})
    return json.dumps(base, ensure_ascii=False)

def _ws_empty_retrieve(action="list"):
    return {
        "ok": False, "status": "error", "tool": "retrieve_workspace",
        "action": action, "filesTotal": 0, "filesReused": 0,
        "filesDownloaded": 0, "filesDeleted": 0, "filesVerified": 0,
        "metrics": {}, "durationMs": 0, "errors": [],
    }

def _ws_download_entry(entry, layout, workspace_key):
    """downloadFileBytes — concat the entry's blob parts, verify sha256."""
    parts = _ws_blob_paths_for(entry, layout, workspace_key)
    data = b""
    for p in parts:
        raw = _hf_get_bytes(_ws_repo_path(p))
        if raw is None:
            raise RuntimeError("blob missing: " + p)
        data += raw
    if hashlib.sha256(data).hexdigest() != entry["sha256"]:
        raise RuntimeError("corrupt blob for " + entry["path"])
    return data

def _ws_retrieve(args):
    t0 = now()
    raw = args if isinstance(args, dict) else {}
    action = str(raw.get("action") or "list").strip().lower()
    if action not in ("list", "restore", "browse", "read_file", "blobs", "pull"):
        action = "list"
    if action == "pull":
        action = "restore"
    snapshot_id = (str(raw.get("snapshot_id") or raw.get("snapshotId") or "").strip() or None)
    path_arg = str(raw.get("path") or "").strip()
    base = _ws_empty_retrieve(action)
    pointer = _ws_read_pointer()
    resolved = None
    if snapshot_id:
        resolved = _ws_resolve_snapshot(snapshot_id)
    elif pointer:
        resolved = _ws_resolve_snapshot(pointer.get("snapshotId"))
    # ── LIST: decide first — nothing is restored without a decision. ──
    if action == "list":
        rows = []
        try:
            rec = _hf_get_json(_ws_repo_path("checkpoints.json"))
            if isinstance(rec, dict) and isinstance(rec.get("items"), list):
                for m in rec["items"]:
                    if m.get("kind") != "snapshot":
                        continue
                    rows.append({
                        "snapshot_id": m.get("id"), "generation": m.get("generation", 0),
                        "created_at": m.get("createdAt"), "files": m.get("totalFiles", 0),
                        "bytes": m.get("totalBytes", 0), "source": m.get("source", "auto"),
                        "active": m.get("id") == (pointer or {}).get("snapshotId"),
                        "protected": bool(m.get("protected")),
                    })
        except Exception:
            rows = []
        files = _ws_walk()
        local_state = _ws_local_state(files)
        reset_like = local_state in ("empty", "default") and (pointer or {}).get("totalFiles")
        out = {
            "ok": True, "status": "success", "tool": "retrieve_workspace", "action": "list",
            "activeSnapshotId": (pointer or {}).get("snapshotId"),
            "generation": (pointer or {}).get("generation"),
            "workspace": {
                "localState": local_state, "localFiles": len(files),
                "snapshotFiles": (pointer or {}).get("totalFiles"),
                "guidance": ("The local sandbox looks %s (%d file(s)) while the cloud holds %s file(s) - the sandbox was RESET. RESTORE (action: 'restore', or git_pull) instead of rebuilding work from scratch." % (
                    "EMPTY" if local_state == "empty" else "DEFAULT/reset", len(files), (pointer or {}).get("totalFiles"))
                    if reset_like else (None if local_state == "unknown" else
                    "Local workspace has real content - compare before restoring; restoring replaces extraneous files.")),
            },
            "snapshots": rows,
            "guidance": ("The sandbox was RESET - restore the snapshot (action: 'restore') BEFORE doing any work, or your rebuild will lose the snapshot's content." if reset_like else
                         "Decide BEFORE restoring: pick a snapshot by id (or restore the active one), or use browse/read_file to inspect a snapshot's contents first. When multiple recent snapshots exist and the choice matters, ask the user which to restore."),
            "durationMs": int((now() - t0) * 1000), "errors": [],
        }
        return json.dumps(out, ensure_ascii=False)
    if not resolved:
        base["errors"] = [{"code": "WORKSPACE_NOT_FOUND",
                           "message": "No workspace snapshot exists in the Hugging Face repo yet - push first."}]
        return json.dumps(base, ensure_ascii=False)
    manifest = resolved["manifest"]
    # ── BROWSE: a snapshot's file tree at a path. ──
    if action == "browse":
        snap = manifest["snapshotId"]
        norm = path_arg.replace("./", "", 1) if path_arg.startswith("./") else path_arg
        norm = norm.lstrip("/").rstrip("/")
        prefix = norm + "/" if norm else ""
        dirs, files_rows = set(), []
        for f in manifest["files"]:
            if prefix and not f["path"].startswith(prefix):
                continue
            rest = f["path"][len(prefix):] if prefix else f["path"]
            slash = rest.find("/")
            if slash >= 0:
                dirs.add(rest[:slash])
            else:
                files_rows.append({"path": f["path"], "size": f["size"]})
        missed = bool(norm) and not dirs and not files_rows
        if missed:
            for f in manifest["files"]:
                slash = f["path"].find("/")
                if slash >= 0:
                    dirs.add(f["path"][:slash])
                else:
                    files_rows.append({"path": f["path"], "size": f["size"]})
        out = {
            "ok": True, "status": "success", "tool": "retrieve_workspace",
            "action": "browse", "snapshot_id": snap, "path": norm or ".",
            "dirs": sorted(dirs),
            "files": sorted(files_rows, key=lambda x: x["path"])[:400],
            "fileCount": len(files_rows),
            "guidance": "Navigate with path, or read_file for one file. Nothing is modified.",
            "durationMs": int((now() - t0) * 1000), "errors": [],
        }
        if missed:
            out["note"] = 'Path "%s" not found in this snapshot - showing the root listing instead.' % path_arg
        return json.dumps(out, ensure_ascii=False)
    # ── READ_FILE: one verified file from a snapshot. ──
    if action == "read_file":
        clean = path_arg.replace("./", "", 1) if path_arg.startswith("./") else path_arg
        clean = clean.lstrip("/")
        if not clean:
            base["errors"] = [{"code": "VALIDATION", "message": "read_file needs a path (browse first to find one)."}]
            return json.dumps(base, ensure_ascii=False)
        entry = next((f for f in manifest["files"] if f["path"] == clean), None)
        if not entry:
            base["errors"] = [{"code": "NOT_IN_SNAPSHOT", "message": "%s is not in snapshot %s" % (clean, manifest["snapshotId"])}]
            return json.dumps(base, ensure_ascii=False)
        try:
            data = _ws_download_entry(entry, resolved["layout"], resolved["workspaceKey"])
        except Exception as e:
            base["errors"] = [{"code": "KV_READ_FAILED", "message": str(e)[:300]}]
            return json.dumps(base, ensure_ascii=False)
        text = data[:24576].decode("utf-8", "replace")
        looks_binary = "\x00" in text
        out = {
            "ok": True, "status": "success", "tool": "retrieve_workspace",
            "action": "read_file", "snapshot_id": manifest["snapshotId"],
            "path": clean, "size": len(data),
            "content": None if looks_binary else text,
            "truncated": len(data) > 24576,
            "durationMs": int((now() - t0) * 1000), "errors": [],
        }
        if looks_binary:
            out["note"] = "Binary file - use restore to fetch it; content omitted."
        return json.dumps(out, ensure_ascii=False)
    # ── BLOBS: the content-addressed inventory. ──
    if action == "blobs":
        by_sha = {}
        for f in manifest["files"]:
            cur = by_sha.setdefault(f["sha256"], {"sha256": f["sha256"], "size": f["size"], "parts": f.get("parts", 1), "referencedBy": []})
            if len(cur["referencedBy"]) < 5:
                cur["referencedBy"].append(f["path"])
        blobs = sorted(by_sha.values(), key=lambda b: -b["size"])[:100]
        out = {
            "ok": True, "status": "success", "tool": "retrieve_workspace",
            "action": "blobs", "snapshot_id": manifest["snapshotId"],
            "blobCount": len(by_sha), "totalBytes": sum(b["size"] for b in by_sha.values()),
            "listed": len(blobs), "blobs": blobs,
            "durationMs": int((now() - t0) * 1000), "errors": [],
        }
        return json.dumps(out, ensure_ascii=False)
    # ── RESTORE: incremental, hash-verified BEFORE any write. ──
    local = {f["path"]: f for f in _ws_walk()}
    manifest_by_path = {f["path"]: f for f in manifest["files"]}
    to_download = []
    reused = 0
    for f in manifest["files"]:
        loc = local.get(f["path"])
        if loc and loc["sha256"] == f["sha256"] and loc["size"] == f["size"]:
            reused += 1
        else:
            to_download.append(f)
    extraneous = [p for p in local if p not in manifest_by_path]
    if not to_download and not extraneous:
        for d in manifest.get("dirs") or []:
            try:
                os.makedirs(os.path.join(HOME, d), exist_ok=True)
            except Exception:
                pass
        out = dict(base, ok=True, status="already_up_to_date",
                   snapshotId=manifest["snapshotId"],
                   generation=manifest["generation"],
                   filesTotal=len(manifest["files"]), filesReused=reused,
                   filesVerified=reused,
                   durationMs=int((now() - t0) * 1000))
        return json.dumps(out, ensure_ascii=False)
    staged = {}
    for f in to_download:
        try:
            staged[f["path"]] = _ws_download_entry(f, resolved["layout"], resolved["workspaceKey"])
        except Exception as e:
            base["errors"].append({"code": "BLOB_FAILED", "path": f["path"], "message": str(e)[:200]})
    if base["errors"]:
        base["status"] = "partial"
        base["filesSkipped"] = [e.get("path") for e in base["errors"] if e.get("path")]
        return json.dumps(base, ensure_ascii=False)
    # Write verified content, then remove extraneous files + ensure dirs.
    for rel, data in staged.items():
        full = os.path.join(HOME, rel)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "wb") as fh:
            fh.write(data)
    for rel in extraneous:
        try:
            full = os.path.join(HOME, rel)
            if os.path.isfile(full):
                os.remove(full)
        except Exception:
            pass
    for d in manifest.get("dirs") or []:
        try:
            os.makedirs(os.path.join(HOME, d), exist_ok=True)
        except Exception:
            pass
    out = dict(base, ok=True, status="success",
               snapshotId=manifest["snapshotId"], generation=manifest["generation"],
               filesTotal=len(manifest["files"]), filesReused=reused,
               filesDownloaded=len(staged), filesDeleted=len(extraneous),
               filesVerified=reused + len(staged),
               durationMs=int((now() - t0) * 1000))
    return json.dumps(out, ensure_ascii=False)

def _ws_not_configured(tool):
    return json.dumps({
        "ok": False, "status": "not_configured", "tool": tool,
        "filesTotal": 0, "filesChanged": 0, "filesUnchanged": 0,
        "blobsExpected": 0, "blobsUploaded": 0, "blobsReused": 0,
        "blobsVerified": 0, "uploadedBytes": 0,
        "manifestCommitted": False, "snapshotActivated": False,
        "durationMs": 0, "skippedFiles": [],
        "errors": [{"code": "HF_NOT_CONFIGURED", "message":
            "No Hugging Face token configured for this run. Add a write-enabled token in Settings -> API Keys -> Hugging Face, then retry."}],
    }, ensure_ascii=False)

def tool_push_workspace(args):
    if not _hf_token():
        return _ws_not_configured("push_workspace")
    return _ws_push(args)

def tool_git_commit(args):
    if not _hf_token():
        return _ws_not_configured("git_commit")
    return _ws_push(args)

def tool_retrieve_workspace(args):
    if not _hf_token():
        return _ws_not_configured("retrieve_workspace")
    return _ws_retrieve(args)

def tool_git_pull(args):
    if not _hf_token():
        return _ws_not_configured("git_pull")
    return _ws_retrieve(dict(args or {}, action="restore"))

# The HF snapshot tool surface — advertised to the model ONLY when the run
# config carries a token (register_native_hf_tools); the schemas mirror the
# browser registry's versions byte-for-byte so behavior is identical
# whichever environment executes.
WS_TOOL_DEFS = [
    {
        "type": "function",
        "function": {
            "name": "push_workspace",
            "description": "Create a verified, immutable snapshot of the COMPLETE current workspace and make it the active checkpoint in the user's Hugging Face repo (private dataset). Runs NATIVELY from this sandbox - no browser needed.\n\nMANDATORY AT THE END OF FILE WORK - ANY turn that created, modified, or deleted files must finish with ONE push (a single file or a hundred - same guarantee; the auto-save is the safety net, NOT the primary save). Also call when the user asks to save or before risky operations. An unchanged push returns status \"already_up_to_date\" with NO new snapshot. Wait for the structured result and report its real numbers; on not_configured or an error say so plainly - never claim you committed without it.",
            "parameters": {
                "type": "object",
                "properties": {
                    "force": {"type": "boolean", "description": "Push even when the sandbox is empty while the cloud still holds files. ONLY with the user's explicit confirmation (it would replace the cloud state).", "default": False},
                    "reason": {"type": "string", "description": "Why this explicit checkpoint is being made (shown in checkpoint metadata)."},
                },
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "git_commit",
            "description": "git_commit - commit + push the workspace (GitHub-style alias of push_workspace). Creates a verified, immutable snapshot (a \"commit\") of the COMPLETE current workspace and makes it the active checkpoint (\"default branch\") in the user's Hugging Face repo (private dataset). Runs NATIVELY from this sandbox.\n\nMANDATORY AT THE END OF FILE WORK - ANY turn that created, modified, or deleted files must finish with ONE commit (a single file or a hundred - same guarantee; the auto-save is the safety net, NOT the primary save). Also commit when the user asks to save or before risky operations. An unchanged commit returns status \"already_up_to_date\" (no duplicate). Wait for the structured result and report its real numbers; on not_configured or an error say so plainly - never claim you committed without it.",
            "parameters": {
                "type": "object",
                "properties": {
                    "force": {"type": "boolean", "description": "Commit even when the sandbox is empty while the cloud still holds files. ONLY with the user's explicit confirmation.", "default": False},
                    "reason": {"type": "string", "description": "Commit message - why this checkpoint is being made (stored in its metadata)."},
                },
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "retrieve_workspace",
            "description": "Inspect and restore the workspace's Hugging Face snapshots. Runs NATIVELY from this sandbox - no browser needed.\n\nDECIDE FIRST: with no arguments the tool LISTS every snapshot (id, generation, date, files, size, source, active flag). Review it and CHOOSE before restoring - ask the user when there are multiple plausible candidates.\n\nActions (all read-only except restore):\n- list (default) - every checkpoint + the active one.\n- browse - a snapshot's file listing at a path (dirs + files + sizes; snapshot_id, path defaults to the root).\n- read_file - one file's text content from a snapshot (snapshot_id + path; hash-verified, capped at 24 KB - for generated code/artifacts you want to inspect before restoring).\n- blobs - the snapshot's content-addressed blob inventory (sha, size, parts, which files reference it).\n- restore - restore the latest ACTIVE snapshot (default) or a specific snapshot_id. Incremental (matching files reused), every blob hash-verified BEFORE anything is written, extraneous files removed. Returns a structured result - never claim success without it.\n\nUse restore when the workspace is unexpectedly empty or stale, files are missing, or the user asks; use list/browse/read_file to investigate and pick the right recovery point first.",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["list", "restore", "browse", "read_file", "blobs"], "description": "What to do. Omit (or 'list') to list snapshots and decide first."},
                    "snapshot_id": {"type": "string", "description": "Target snapshot id (from list). Defaults to the active snapshot."},
                    "path": {"type": "string", "description": "Path for browse (directory) or read_file (file), workspace-relative."},
                },
                "additionalProperties": True,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "git_pull",
            "description": "git_pull - restore the workspace from its active snapshot (GitHub-style alias of retrieve_workspace action 'restore'). Incremental, hash-verified. Runs NATIVELY from this sandbox.",
            "parameters": {
                "type": "object",
                "properties": {
                    "snapshot_id": {"type": "string", "description": "Snapshot id to pull (from retrieve_workspace list). Defaults to the active snapshot."},
                },
                "additionalProperties": True,
            },
        },
    },
]

def register_native_hf_tools(cfg):
    """When the run config carries an HF token, the workspace snapshot tools
    become NATIVE (they run here, against the Hub REST API, with the browser
    bridge as the no-token fallback). Must run BEFORE load_bridge_tools so
    the bridge drops these names instead of double-registering them."""
    if not str(cfg.get("hf_token") or "").strip():
        return
    for d in WS_TOOL_DEFS:
        fn = d["function"]
        TOOLS.append(d)
        _TOOL_SCHEMAS[fn["name"]] = fn.get("parameters") or {}
    TOOL_HANDLERS["push_workspace"] = tool_push_workspace
    TOOL_HANDLERS["git_commit"] = tool_git_commit
    TOOL_HANDLERS["retrieve_workspace"] = tool_retrieve_workspace
    TOOL_HANDLERS["git_pull"] = tool_git_pull
    log("native HF workspace tools registered (push/retrieve/git_commit/git_pull)")

# ---------------------------------------------------------------------------
# BROWSER BRIDGE — tools whose REAL implementation lives in the user's
# open app session (registry tools backed by local stores: ask_user,
# chats, memories, skills, MCP servers, custom tools...). The runner
# writes a request file + emits browser_tool_call; any connected tab
# executes the REAL registry handler (the same code the in-browser
# runtime runs — approvals + ask_user's interactive card included) and
# writes the result back through /api/sandbox. The runner polls. With no
# browser connected the call fails FAST (no ack) instead of hanging; the
# run continues with an honest error the model can adapt to.
# ---------------------------------------------------------------------------

BRIDGE_DIR = HOME + "/.onyx/bridge"
BRIDGE_DEFAULT_TIMEOUT = 240   # seconds — bridge tool result deadline
BRIDGE_TIMEOUTS = {"ask_user": 900}  # an interactive question waits longest
BRIDGE_ACK_FASTFAIL = 40      # no ack in 40s → nobody is listening
# Workspace tools do not NEED the app session the way interactive browser
# tools do — the app's auto-persistence covers the save on reconnect. They
# fail FAST (10s) with an actionable message instead of a dead 40s wait
# (user report 2026-12-19: "push workspace in background is errors").
BRIDGE_FASTFAIL_OVERRIDES = {"push_workspace": 10, "retrieve_workspace": 10}

def cleanup_stale_bridge_files(max_age_seconds=900):
    """Remove leftover bridge .req/.ack/.res files older than max_age_seconds."""
    try:
        if not os.path.isdir(BRIDGE_DIR):
            return
        cutoff = now() - max_age_seconds
        for fname in os.listdir(BRIDGE_DIR):
            if not (fname.endswith(".req.json") or fname.endswith(".ack.json") or fname.endswith(".res.json")):
                continue
            fpath = os.path.join(BRIDGE_DIR, fname)
            try:
                if os.path.getmtime(fpath) < cutoff:
                    os.remove(fpath)
            except OSError:
                pass
    except Exception:
        pass

BRIDGE_PENDING_PATH = BRIDGE_DIR + "/pending.json"

def _record_pending_bridge_call(token, name, call_id, deadline):
    """TOOL RESULT DELIVERY (PRD §5.5): a bridge call timed out, but the
    browser tab may STILL write its result later. Track the token; the next
    round's reap_late_bridge_results delivers the real outcome to the
    model instead of losing it."""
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
    """Called at the START of every round: deliver any bridge result that
    arrived AFTER its deadline. The model gets the REAL outcome as an
    explicit follow-up note — never a fabricated one (PRD §5.4-5.5)."""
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

def _bridge_token(call_id, name, scope_seq=None):
    prefix = str(EXEC_ID or RUN_ID or "").strip()
    parts = []
    if prefix:
        parts.append(prefix[-20:])
    if scope_seq is not None:
        parts.append("s%s" % scope_seq)
    parts.append(str(call_id or name or "call"))
    raw = "_".join(parts)
    tok = "".join(ch if (ch.isalnum() or ch in "_-") else "_" for ch in raw)[:120]
    return tok or "call"

# The parsed run config — module-level so native handlers (web_search)
# can read app_url without plumbing cfg through every signature.
RUN_CONFIG = {}

# ASK-BEFORE-EXECUTE (PRD "Universal Ask User Field for All Tools"):
# the user's mode, latched from the run config at launch. While True EVERY
# tool call gates (no-bypass rule) — native handlers route through a browser
# confirm round-trip before they run, bridged calls are gated by the browser
# bridge itself. Turn-scoped: a mid-run /askbeforeexec toggle applies from
# the next turn's config.
ASK_MODE = False

# The universal ask_user property advertised on EVERY tool schema the model
# sees in this lane (mirrors ask-before-exec.ts withAskUserField).
ASK_USER_PROP = {
    "type": "boolean",
    "description": (
        "Set true to pause and show the user an interactive review of these arguments "
        "BEFORE the tool runs - the user can edit any value, add or remove optional "
        "arguments, then Execute or Cancel. Use it whenever the user asked to review, "
        "confirm, customise or approve tool calls first (e.g. 'let me edit the query "
        "first', 'ask me before running this'). Omit it (or false) to run without "
        "interruption."
    ),
}

# Per-tool descriptions (native + bridged) for the confirm cards.
TOOL_DESCRIPTIONS = {}

# The MERGED tool surface the model sees: the native TOOLS above + the
# app-serialized bridge_tools (loaded by load_bridge_tools in main). The
# browser-side registry excludes the native names, so a tool is never both.
BRIDGE_TOOL_NAMES = set()
ACTIVE_TOOLS = TOOLS

def load_bridge_tools(cfg):
    """Merge the app-serialized browser-registry tools (name/description/
    schema, serialized at dispatch from the SAME registry the in-browser
    runtime uses) into the model's tool surface. Native tools always win —
    a bridged def with a native name is dropped, never duplicated."""
    global BRIDGE_TOOL_NAMES, ACTIVE_TOOLS
    defs = []
    raw = cfg.get("bridge_tools")
    if isinstance(raw, list):
        for item in raw:
            if not isinstance(item, dict):
                continue
            fn = item.get("function") if isinstance(item.get("function"), dict) else item
            nm = str(fn.get("name") or "").strip()
            if not nm or nm in _TOOL_SCHEMAS or nm in TOOL_HANDLERS:
                continue
            desc = str(fn.get("description") or "")[:2000]
            params = fn.get("parameters") if isinstance(fn.get("parameters"), dict) else {
                "type": "object", "properties": {}}
            defs.append({"type": "function", "function": {
                "name": nm, "description": desc, "parameters": params}})
    BRIDGE_TOOL_NAMES = set(d["function"]["name"] for d in defs)
    ACTIVE_TOOLS = TOOLS + defs
    for d in defs:
        fn = d["function"]
        _TOOL_SCHEMAS[fn["name"]] = fn.get("parameters") or {}
    if defs:
        log("bridge tools loaded: %d (%s...)"
            % (len(defs), ", ".join(sorted(BRIDGE_TOOL_NAMES))[:300]))

def inject_ask_user_schemas():
    """PRD-A: advertise the universal 'ask_user' boolean on EVERY tool the
    model sees in this lane (native + bridged) and collect per-tool
    descriptions for the confirm cards. Before this, the detached lane's
    tool schemas never carried the field — the model could not even ask for
    a review (user report 2026-12-23). Idempotent; ask_user never required.
    Must run AFTER register_native_hf_tools + load_bridge_tools."""
    global TOOL_DESCRIPTIONS
    for d in ACTIVE_TOOLS:
        fn = d.get("function") if isinstance(d, dict) else None
        if not isinstance(fn, dict):
            continue
        nm = str(fn.get("name") or "").strip()
        if not nm:
            continue
        TOOL_DESCRIPTIONS[nm] = str(fn.get("description") or "")
        params = fn.get("parameters")
        if not isinstance(params, dict):
            params = {"type": "object", "properties": {}}
            fn["parameters"] = params
        props = params.get("properties")
        if not isinstance(props, dict):
            props = {}
            params["properties"] = props
        if "ask_user" not in props:
            props["ask_user"] = ASK_USER_PROP
        req = params.get("required")
        if isinstance(req, list) and "ask_user" in req:
            params["required"] = [r for r in req if r != "ask_user"]
        _TOOL_SCHEMAS[nm] = params
    if ACTIVE_TOOLS:
        log("ask_user field advertised on %d tools (ask_mode=%s)"
            % (len(ACTIVE_TOOLS), ASK_MODE))

# CONFIRM ROUND-TRIP (PRD-A runner half): interactive review budget for a
# native tool call gated by ask_user/ask_mode. Matches ask_user's bridge
# budget (the user IS the responder) and stays inside the browser bridge's
# own gate horizon (870s) so a late decision never executes unreported.
CONFIRM_TIMEOUT_SECONDS = 900

def tool_confirm_roundtrip(native_name, args, call_id, called_name):
    """Ask the user to review/edit a SANDBOX-NATIVE tool call's arguments
    BEFORE its handler runs. Rides the existing browser bridge: writes a
    confirm_only request file + emits browser_tool_call(confirm_only) — the
    open app session renders the SAME interactive argument-editor card the
    in-browser runtime uses (ask-before-exec.ts maybeAskUserGate) and writes
    the decision back through the bridge result file. The runner polls,
    bounded by CONFIRM_TIMEOUT_SECONDS with the bridge ack fast-fail.

    Returns {"ok": True, "args": approved_dict} (validated, ask_user-free)
    or {"ok": False, "reason": why_not_executed}. NEVER executes the tool
    itself — the caller dispatches with the approved args."""
    os.makedirs(BRIDGE_DIR, exist_ok=True)
    cleanup_stale_bridge_files(900)
    token = _bridge_token(call_id, "confirm", EVENT_SEQ + 1)
    req_path = os.path.join(BRIDGE_DIR, token + ".req.json")
    res_path = os.path.join(BRIDGE_DIR, token + ".res.json")
    ack_path = os.path.join(BRIDGE_DIR, token + ".ack.json")
    started = now()
    deadline = started + CONFIRM_TIMEOUT_SECONDS
    schema = _TOOL_SCHEMAS.get(native_name) or _TOOL_SCHEMAS.get(called_name) or {}
    description = TOOL_DESCRIPTIONS.get(native_name) or TOOL_DESCRIPTIONS.get(called_name) or ""
    try:
        write_json(req_path, {
            "confirm_only": True,
            "call_id": call_id,
            "name": native_name,
            "called_name": called_name,
            "args": args,
            "args_schema": schema,
            "description": description,
            "bridge_token": token,
            "exec_id": EXEC_ID,
            "run_id": RUN_ID,
            "at": int(started * 1000),
        })
        emit_event("browser_tool_call", {
            "confirm_only": True,
            "call_id": call_id,
            "name": native_name,
            "called_name": called_name,
            "args": args,
            "args_schema": schema,
            "description": description,
            "bridge_token": token,
        })
        acked = os.path.exists(ack_path)
        while True:
            if cancel_requested():
                return {"ok": False, "reason": (
                    "The run was stopped while the user was reviewing the arguments — "
                    "the tool was NOT executed.")}
            if os.path.exists(res_path):
                payload = read_json(res_path, None)
                if isinstance(payload, dict) and isinstance(payload.get("ok"), bool):
                    if payload.get("ok"):
                        decision = payload.get("result") if isinstance(payload.get("result"), dict) else {}
                        if decision.get("decision") == "execute" and isinstance(decision.get("args"), dict):
                            approved = {k: v for k, v in decision.get("args").items() if k != "ask_user"}
                            ok2, issue = _validate_tool_args(native_name, approved)
                            if not ok2:
                                msg = (issue or {}).get("message") if isinstance(issue, dict) else None
                                return {"ok": False, "reason": (
                                    "The user-approved arguments failed validation (%s) and the "
                                    "tool was NOT executed. The user saw the same error on the "
                                    "review card; re-issue the call with corrected arguments." % (msg or "schema violation"))}
                            return {"ok": True, "args": approved}
                        return {"ok": False, "reason": (
                            "The user's review response was malformed — the tool was NOT "
                            "executed. Re-issue the tool call to try the review again.")}
                    return {"ok": False, "reason": str(payload.get("error") or (
                        "The user cancelled the review — the tool was NOT executed. Do not "
                        "silently retry the same call; ask what they would like changed."))}
                return {"ok": False, "reason": (
                    "Unreadable review response — the tool was NOT executed.")}
            t = now()
            if t >= deadline:
                return {"ok": False, "reason": (
                    "The argument review timed out after %ds with no user decision — the "
                    "tool was NOT executed. Re-issue the call (with ask_user:true) when the "
                    "user is back, or adjust the arguments per their earlier feedback." % CONFIRM_TIMEOUT_SECONDS)}
            if not acked:
                acked = os.path.exists(ack_path)
                if not acked and t - started >= BRIDGE_ACK_FASTFAIL:
                    return {"ok": False, "reason": (
                        "No connected app session answered the review request within %ds — "
                        "the ask-before-execute mode needs an open app session to review "
                        "tool arguments, so the tool was NOT executed. Ask the user to open "
                        "the app (or turn the mode off with /askbeforeexec off), then "
                        "re-issue the call." % BRIDGE_ACK_FASTFAIL)}
            time.sleep(0.5 if (t - started) < 10 else 1.5)
    finally:
        for path in (req_path, res_path, ack_path):
            try:
                os.remove(path)
            except OSError:
                pass

def tool_bridge(name, call_args, call_id):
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
    # deleted the file in its finally block, permanently destroying late results).
    timed_out = False
    try:
        write_json(req_path, {
            "call_id": call_id,
            "name": name,
            "args": call_args,
            "bridge_token": token,
            "exec_id": EXEC_ID,
            "run_id": RUN_ID,
            "at": int(started * 1000),
        })
        emit_event("browser_tool_call", {
            "call_id": call_id,
            "name": name,
            "args": call_args,
            "bridge_token": token,
        })
        acked = os.path.exists(ack_path)
        while True:
            if cancel_requested():
                return "error: cancelled by user while waiting for the browser"
            if os.path.exists(res_path):
                payload = read_json(res_path, None)
                if isinstance(payload, dict) and isinstance(payload.get("ok"), bool):
                    if payload.get("ok"):
                        result = payload.get("result")
                        return result if isinstance(result, str) else json.dumps(result, ensure_ascii=False)
                    return "error: " + str(payload.get("error") or "the browser tool call failed")
                return "error: unreadable bridge result for " + name
            t = now()
            if t >= deadline:
                timed_out = True
                _record_pending_bridge_call(token, name, call_id, deadline)
                return ((
                    "error: the browser bridge timed out after %ds after acking (the browser tab received the call but did not write a result back). A late result, if the browser delivers one, will be reported to you in a follow-up note. Retry or continue with another approach."
                    if acked else
                    "error: the browser bridge timed out after %ds with no result — no open app session answered this call. Open the app and retry, or continue with another approach."
                ) % int(BRIDGE_TIMEOUTS.get(name, BRIDGE_DEFAULT_TIMEOUT)))
            if not acked:
                acked = os.path.exists(ack_path)
                if not acked and t - started >= BRIDGE_FASTFAIL_OVERRIDES.get(name, BRIDGE_ACK_FASTFAIL):
                    if name in ("push_workspace", "retrieve_workspace"):
                        return ("error: no open app session for %s (waited %ds). Nothing is lost — the workspace is"
                                " auto-checkpointed by the app the moment the session reconnects. Continue your work;"
                                " only retry now if the user explicitly wants an immediate cloud checkpoint." % (name, BRIDGE_FASTFAIL_OVERRIDES.get(name, 10)))
                    return ("error: no connected app session answered within %ds — this tool"
                            " executes in your open app session. Open the app and retry, or"
                            " continue with another approach." % BRIDGE_ACK_FASTFAIL)
            time.sleep(0.5 if (t - started) < 10 else 1.5)
    finally:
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
            _clear_pending_bridge_call(token)

TOOL_HANDLERS = {
    "run_terminal": tool_run_terminal,
    "create_file": tool_create_file,
    "write_file": tool_create_file,
    "read_file": tool_read_file,
    "edit_file": tool_edit_file,
    "list_folder": tool_list_folder,
    "manage_todo": tool_manage_todo,
    "manage_todos": tool_manage_todo,
    "web_search": tool_web_search,
    "web_fetch": tool_web_fetch,
    "image_search": tool_image_search,
    "video_search": tool_video_search,
    "preview_image": tool_preview_image,
}

SANDBOX_FILE_HANDLERS = {
    "list_folder": tool_list_folder,
    "read_file": tool_read_file,
    "read_file_section": tool_read_file_section,
    "create_file": tool_create_file,
    "write_file": tool_create_file,
    "edit_file": tool_edit_file,
    "delete_file": tool_delete_file,
    "delete_folder": tool_delete_folder,
    "create_folder": tool_create_folder,
    "move_file": tool_move_file,
    "rename_file": tool_rename_file,
    "verify_path": tool_verify_path,
    "create_file_chunk": tool_create_file_chunk,
}

# BOUNDED DISPATCH (V2 continuation fix — PRD "never leave the agent
# permanently waiting"): every handler runs in a worker thread under a HARD
# deadline. A hung tool (a socket that died when the sandbox was paused
# mid-run and auto-resumed, a stuck browser automation, a locked file)
# must NEVER freeze the agent loop forever — the model receives an honest
# timeout error and continues its next round. Python cannot kill an
# ignoring thread; the abandoned worker leaks, bounded by the pool (a rare
# event — the old behavior hung the WHOLE run forever).
TOOL_DISPATCH_POOL = concurrent.futures.ThreadPoolExecutor(max_workers=4)

def _tool_deadline_seconds(call_args):
    """The dispatch deadline: a tool that declares timeout_seconds gets it
    (clamped to the same 5..900 range tool_run_terminal enforces); every
    other tool gets the 900s ceiling — instant filesystem handlers finish
    in milliseconds and never see it."""
    try:
        requested = int((call_args or {}).get("timeout_seconds") or 0)
    except (TypeError, ValueError):
        requested = 0
    if requested <= 0:
        requested = TOOL_TIMEOUT_MAX
    return max(5, min(requested, TOOL_TIMEOUT_MAX))

# ---------------------------------------------------------------------------
# LLM transport (stdlib urllib — no openai package needed)
# ---------------------------------------------------------------------------

class LlmError(Exception):
    def __init__(self, message, http_status=None, code=None):
        super(LlmError, self).__init__(message)
        self.http_status = http_status
        # v8 FAILURE CLASSIFICATION (PRD §11 — stage-tagged errors, never a
        # generic "Execution failed"): the code names the failing stage so the
        # controller, the result record and the UI can say WHAT failed.
        if code is None:
            if http_status in (401, 403):
                code = "provider_auth"
            elif http_status == 400:
                code = "gateway_rejected"
            elif http_status == 429:
                code = "provider_rate_limited"
            elif http_status is not None and http_status >= 500:
                code = "provider_unavailable"
            else:
                code = "provider_error"
        self.code = code

# FR-1.3 rotational key pool: index of the key currently in use (module-global
# so it survives across rounds within one run). Advanced by
# llm_chat_with_retries on 429 (and 401 with a multi-key pool).
KEY_INDEX = 0

# GATEWAY COMPATIBILITY STATE (mirrors the app runtime's wire-compat ladder —
# see src/lib/agent/wire-compat.ts). Strict gateways 400 on OpenAI-standard
# tool structures; the foreground survives by learning these steps per
# provider. The runner learns them per RUN instead:
#   TOOLS_WIRE_MODE — "full"  : tools + tool_choice:"auto"
#                     "tools" : tools only (gateway rejects tool_choice)
#                     "text"  : no tools params at all (DEGRADED text run)
#   WIRE_SANITIZE    — flatten role:tool traffic to plain user/assistant
#                      text (gateways that 400 on the tool role, e.g.
#                      'Invalid role "tool"').
#   DEGRADED         — the run lost tool calling; the final message carries
#                      a visible note so a one-round text answer is never a
#                      silent mystery again.
TOOLS_WIRE_MODE = "full"
WIRE_SANITIZE = False
DEGRADED = False

# STREAM TRANSPORT — "on" tries SSE streaming first (real-time response.delta
# events to the UI); a gateway that rejects stream:true flips it to "off" and
# every later request uses the plain JSON path (the run still completes, just
# without token-level live view — the per-round history writes remain).
STREAM_MODE = "on"

# Model ids already attempted this run (rung 0 of the retry ladder — a
# missing/rotated model id switches to the next fallback candidate once).
MODEL_TRIES = set()


def _merge_streamed_name(existing, incoming):
    """Merge streamed tool-name chunks safely across provider behaviors:
    - Repeated full name on every chunk ('run_terminal' + 'run_terminal') -> 'run_terminal'
    - Cumulative prefix chunks ('run_' + 'run_terminal') -> 'run_terminal'
    - Split partial chunks ('run_' + 'terminal') -> 'run_terminal'"""
    cur = str(existing or "")
    inc = str(incoming or "")
    if not inc:
        return cur
    if not cur:
        return inc
    if inc == cur:
        return cur
    if inc.startswith(cur):
        return inc
    if cur.startswith(inc):
        return cur
    return cur + inc


def _wire_safe_args_str(raw_args):
    """Ensure replayed tool_calls[i].function.arguments is ALWAYS valid JSON so
    strict OpenAI-compatible gateways never return HTTP 400 on round N+1."""
    if raw_args is None:
        return "{}"
    if isinstance(raw_args, dict):
        try:
            return json.dumps(raw_args, ensure_ascii=False)
        except Exception:
            return "{}"
    text = str(raw_args).strip()
    if not text:
        return "{}"
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            return text
        return json.dumps({"value": parsed}, ensure_ascii=False)
    except Exception:
        return json.dumps({"_malformed_arguments": text[:2000]}, ensure_ascii=False)


def _extract_fallback_tool_calls(text, round_no=0):
    """Extract tool calls emitted inline in text when a gateway strips or lacks
    native delta.tool_calls: DSML tags, fenced tool_call JSON blocks, or Qwen
    <tool_call> XML tags. Uses chr(96) * 3 for fences so no backtick appears
    in the TypeScript template literal."""
    if not isinstance(text, str) or not text:
        return [], text or ""

    extracted = []
    clean = text
    idx = 0

    def _push(name, raw_args, prefix):
        nonlocal idx
        nm = str(name or "").strip()
        if not nm:
            return
        if isinstance(raw_args, str):
            args_str = raw_args
        else:
            try:
                args_str = json.dumps(raw_args if raw_args is not None else {}, ensure_ascii=False)
            except Exception:
                args_str = "{}"
        cid = "call_%s_%s_r%d_%d" % (prefix, RUN_ID or "run", int(round_no or 0), idx)
        extracted.append({
            "id": cid,
            "type": "function",
            "function": {"name": nm, "arguments": args_str or "{}"},
        })
        idx += 1

    # 1. DSML <｜｜DSML｜｜tool_calls>...</｜｜DSML｜｜tool_calls>
    if "DSML" in clean:
        dsml_bar = "\uff5c\uff5cDSML\uff5c\uff5c"
        dsml_block_re = _re.compile(
            r"<" + dsml_bar + r"tool_calls>([\s\S]*?)(?:</" + dsml_bar + r"tool_calls>|$)"
        )
        invoke_re = _re.compile(
            r"<" + dsml_bar + r'invoke\s+name="([^"]+)">([\s\S]*?)(?:</' + dsml_bar + r"invoke>|$)"
        )
        param_re = _re.compile(
            r"<" + dsml_bar + r'parameter\s+name="([^"]+)"[^>]*>([\s\S]*?)</' + dsml_bar + r"parameter>"
        )
        m_block = dsml_block_re.search(clean)
        if m_block:
            block_body = m_block.group(1) or ""
            for inv in invoke_re.finditer(block_body):
                nm = inv.group(1)
                inv_body = inv.group(2) or ""
                p_args = {}
                for pm in param_re.finditer(inv_body):
                    p_args[pm.group(1)] = (pm.group(2) or "").strip()
                _push(nm, p_args, "dsml")
            clean = (clean[:m_block.start()] + clean[m_block.end():]).strip()

    # 2. Fenced tool_call / tool_calls / function_call JSON blocks
    _bt3 = chr(96) * 3
    if _bt3 in clean:
        fence_re = _re.compile(
            _bt3 + r"(?:tool_calls?|tool-calls?|function[_\s-]*calls?)\s*\n?([\s\S]*?)" + _bt3,
            _re.IGNORECASE,
        )
        matches = list(fence_re.finditer(clean))
        if matches:
            for fm in matches:
                body = (fm.group(1) or "").strip()
                if not body:
                    continue
                try:
                    parsed = json.loads(body)
                except Exception:
                    continue
                items = parsed if isinstance(parsed, list) else [parsed]
                for item in items:
                    if not isinstance(item, dict):
                        continue
                    fn = item.get("function") if isinstance(item.get("function"), dict) else {}
                    nm = item.get("name") or fn.get("name")
                    raw_args = item.get("arguments")
                    if raw_args is None:
                        raw_args = fn.get("arguments", {})
                    _push(nm, raw_args, "fence")
            clean = fence_re.sub("", clean).strip()

    # 3. Qwen-style <tool_call>{...}</tool_call> XML blocks
    if "<tool_call>" in clean:
        xml_re = _re.compile(r"<tool_call>\s*([\s\S]*?)\s*</tool_call>", _re.IGNORECASE)
        xml_matches = list(xml_re.finditer(clean))
        if xml_matches:
            for xm in xml_matches:
                body = (xm.group(1) or "").strip()
                if not body:
                    continue
                try:
                    parsed = json.loads(body)
                except Exception:
                    continue
                items = parsed if isinstance(parsed, list) else [parsed]
                for item in items:
                    if not isinstance(item, dict):
                        continue
                    fn = item.get("function") if isinstance(item.get("function"), dict) else {}
                    nm = item.get("name") or fn.get("name")
                    raw_args = item.get("arguments")
                    if raw_args is None:
                        raw_args = fn.get("arguments", {})
                    _push(nm, raw_args, "xml")
            clean = xml_re.sub("", clean).strip()

    return extracted, clean


def _looks_like_action_narration(text):
    """Detect mid-task narration where the model promises to run/check/edit
    something without actually emitting a tool call.

    SUBSTANCE GATE (user report 2026-12-22: "AI generates the final answer
    3+ times, each saying it follows the runtime-discipline rule"): a
    substantive answer (code, results, past-tense outcome statements) that
    merely ends with a forward-looking sentence is a FINAL ANSWER, not
    narration — challenging it only made the model regenerate near-duplicate
    final answers, each prefaced with rule-compliance meta-talk. Only a
    promise-dominated message (no evidence of completed work in the body)
    counts as narration and gets challenged."""
    t = str(text or "").strip()
    if not t:
        return False
    # Completed-work markers anywhere in the body: code blocks, verified
    # outcome statements, result numbers. Their presence means the message
    # reports work, not just promises. (chr(96)*3 = triple backtick fence —
    # spelled hex so this template literal never needs escaping.)
    if "\x60\x60\x60" in t:
        return False
    past_markers = _re.findall(
        r"\b(?:done|completed|passed|verified|uploaded|created|wrote|installed|"
        r"ran|executed|returned|succeeded|failed|finished|saved|built|deployed|"
        r"retrieved|found)\b",
        t,
        _re.IGNORECASE,
    )
    future_promises = _re.findall(
        r"\b(?:i(?:'ll| will)|let me|next step|going to|proceed(?:ing)? to)\b",
        t,
        _re.IGNORECASE,
    )
    if len(past_markers) > len(future_promises):
        return False  # the body reports completed work — not narration
    tail = t[-260:]
    if _re.search(
        r"(?:i(?:'ll| will) (?:now )?(?:continue|proceed|do|run|check|verify|search|open|read|write|create|edit|fetch|install|build|inspect|test|execute|call|use|start|begin|retry|launch|type|ask|send|fill|enter|click|submit|press|scroll|interact|input|select|apply|generate)|let me (?:now )?(?:check|run|search|open|read|write|create|edit|try|inspect|test|execute|call|use|start|verify|type|ask|send|fill|enter|click|submit|press|scroll|interact|input|select|apply|attempt|generate)|next step[:\s]|one moment\b)",
        tail,
        _re.IGNORECASE,
    ):
        return True
    return False


def parse_sse_stream(resp, req_id):
    """SSE-parse a streaming chat completion (OpenAI chunk format).

    Emits batched response.delta AND reasoning.delta events as tokens arrive,
    accumulates tool_call (and legacy delta.function_call) fragments across
    chunks with safe name merging, preserves raw malformed JSON arguments so
    strict pre-dispatch validation rejects them cleanly, and extracts inline
    DSML / fenced / XML fallback tool calls when a gateway lacks native
    delta.tool_calls support."""
    content_parts = []
    reasoning_parts = []
    tool_acc = {}
    finish_reason = None
    batcher = DeltaBatcher()
    think_batcher = DeltaBatcher("reasoning.delta")
    first_token_kind = None

    def mark_fragment(kind):
        nonlocal first_token_kind
        ts = int(now() * 1000)
        PROOF["last_token_at"] = ts
        if first_token_kind is None:
            first_token_kind = kind
            PROOF["first_token_at"] = ts
            PROOF["stream_state"] = "streaming"
            emit_event("provider.first_token", {
                "request_id": req_id,
                "kind": kind,
                "ts": ts,
            })

    for raw in resp:
        if cancel_requested():
            batcher.flush()
            think_batcher.flush()
            PROOF["stream_state"] = "idle"
            raise CancelledError("cancelled by user during response streaming")
        line = raw.decode("utf-8", "replace").strip()
        if not line or not line.startswith("data:"):
            continue
        payload = line[5:].strip()
        if payload == "[DONE]":
            break
        try:
            chunk = json.loads(payload)
        except Exception:
            continue
        choices = chunk.get("choices") or []
        if not choices:
            continue
        choice = choices[0]
        delta = choice.get("delta") or {}
        text = delta.get("content")
        if isinstance(text, str) and text:
            content_parts.append(text)
            STREAM_PARTIAL["content"].append(text)  # stream-recovery salvage
            batcher.add(text)
            mark_fragment("content")
        thought = None
        for key in ("reasoning_content", "reasoning", "thinking"):
            candidate = delta.get(key)
            if isinstance(candidate, str) and candidate:
                thought = candidate
                break
        if thought is not None:
            reasoning_parts.append(thought)
            STREAM_PARTIAL["reasoning"].append(thought)  # stream-recovery salvage
            think_batcher.add(thought)
            mark_fragment("reasoning")
        raw_tcs = delta.get("tool_calls") or []
        if not raw_tcs:
            legacy_fc = delta.get("function_call")
            if isinstance(legacy_fc, dict) and (legacy_fc.get("name") or legacy_fc.get("arguments")):
                raw_tcs = [{"index": 0, "function": legacy_fc}]
        if raw_tcs:
            batcher.flush()
            think_batcher.flush()
        for tc in raw_tcs:
            mark_fragment("tool_call")
            try:
                idx = int(tc.get("index") or 0)
            except Exception:
                idx = 0
            default_cid = "call_%s_r%d_%d" % (RUN_ID or "run", PROOF.get("round") or 0, idx)
            slot = tool_acc.setdefault(idx, {
                "id": "",
                "name": "",
                "args": "",
                "emit_id": "",
                "preemitted": False,
                "sent_args_len": 0,
                "last_arg_flush": now(),
            })
            if tc.get("id"):
                slot["id"] = str(tc["id"])
            fn = tc.get("function") or {}
            if fn.get("name"):
                slot["name"] = _merge_streamed_name(slot["name"], str(fn["name"]))
            if fn.get("arguments"):
                slot["args"] += str(fn["arguments"])
            if not slot["preemitted"] and (slot["name"] or slot["id"] or slot["args"]):
                slot["emit_id"] = slot["id"] or default_cid
                slot["preemitted"] = True
                emit_event("tool.preemit", {
                    "index": idx,
                    "call_id": slot["emit_id"],
                    "name": slot["name"] or ("pending-%d" % idx),
                })
            pending_len = len(slot["args"]) - slot["sent_args_len"]
            if pending_len > 0 and (pending_len >= 32 or (now() - slot["last_arg_flush"]) >= 0.045):
                emit_event("tool.delta", {
                    "index": idx,
                    "call_id": slot["id"] or slot["emit_id"] or default_cid,
                    "name": slot["name"],
                    "arguments": slot["args"][slot["sent_args_len"]:],
                })
                slot["sent_args_len"] = len(slot["args"])
                slot["last_arg_flush"] = now()
        fr = choice.get("finish_reason") or choice.get("stop_reason")
        if fr:
            finish_reason = fr
    batcher.flush()
    think_batcher.flush()
    for idx in sorted(tool_acc):
        slot = tool_acc[idx]
        if len(slot["args"]) > slot["sent_args_len"]:
            default_cid = "call_%s_r%d_%d" % (RUN_ID or "run", PROOF.get("round") or 0, idx)
            emit_event("tool.delta", {
                "index": idx,
                "call_id": slot["id"] or slot["emit_id"] or default_cid,
                "name": slot["name"],
                "arguments": slot["args"][slot["sent_args_len"]:],
            })
            slot["sent_args_len"] = len(slot["args"])
    PROOF["stream_state"] = "idle"
    if not content_parts and not tool_acc and not reasoning_parts:
        raise LlmError("empty streaming response from the model gateway", None, "empty_response")
    tool_calls = []
    for idx in sorted(tool_acc):
        slot = tool_acc[idx]
        raw_args = slot["args"]
        tool_calls.append({
            "id": slot["id"] or ("call_%s_r%d_%d" % (RUN_ID or "run", PROOF.get("round") or 0, idx)),
            "type": "function",
            "function": {
                "name": slot["name"].strip(),
                "arguments": raw_args if raw_args != "" else "{}",
            },
        })
    content_text = "".join(content_parts)
    if not tool_calls and content_text:
        fallback_calls, cleaned_text = _extract_fallback_tool_calls(content_text, PROOF.get("round") or 0)
        if fallback_calls:
            tool_calls = fallback_calls
            content_text = cleaned_text
    return {
        "content": content_text,
        "reasoning": "".join(reasoning_parts),
        "tool_calls": tool_calls,
        "finish_reason": finish_reason,
    }


def strip_wire_metadata(messages):
    """ALWAYS sanitize messages before sending to the provider (even when
    WIRE_SANITIZE is False):
      1. Strip internal persisted 'reasoning' keys from assistant entries so
         strict OpenAI-compatible gateways never reject unknown fields with
         HTTP 400 (which previously cascaded into DEGRADED=True tools-off).
      2. Sanitize replayed tool_calls entries so every entry has valid JSON
         arguments, type='function', and non-empty id/name."""
    out = []
    for m in messages:
        if not isinstance(m, dict):
            continue
        role = m.get("role")
        if role == "assistant":
            clean_m = {"role": "assistant", "content": m.get("content") or ""}
            tcs = m.get("tool_calls")
            if isinstance(tcs, list) and tcs:
                safe_tcs = []
                for i, spec in enumerate(tcs):
                    if not isinstance(spec, dict):
                        continue
                    fn = spec.get("function") if isinstance(spec.get("function"), dict) else {}
                    safe_tcs.append({
                        "id": str(spec.get("id") or ("call_replay_%d" % i)),
                        "type": "function",
                        "function": {
                            "name": str(fn.get("name") or "unknown_tool").strip() or "unknown_tool",
                            "arguments": _wire_safe_args_str(fn.get("arguments")),
                        },
                    })
                if safe_tcs:
                    clean_m["tool_calls"] = safe_tcs
            out.append(clean_m)
        elif role == "tool":
            clean_t = {
                "role": "tool",
                "tool_call_id": str(m.get("tool_call_id") or "call_unknown"),
                "content": str(m.get("content") or ""),
            }
            if m.get("name"):
                clean_t["name"] = str(m["name"])
            out.append(clean_t)
        else:
            out.append({
                "role": str(role or "user"),
                "content": str(m.get("content") or ""),
            })
    return out


def sanitize_messages_for_gateway(messages):
    """Flatten tool-role traffic to plain text (wire-compat step A).

    Strict gateways 400 on role:"tool" entries and on tool_calls blocks.
    Tool results become user-role '[tool result | name]' lines; assistant
    tool_calls become '[used tool ...]' text. The model still sees the full
    conversation, just in plain-chat shape."""
    out = []
    for m in strip_wire_metadata(messages):
        role = m.get("role")
        if role == "tool":
            name = m.get("name") or m.get("tool_call_id") or "tool"
            out.append({
                "role": "user",
                "content": "[tool result | %s]: %s" % (name, m.get("content") or ""),
            })
        elif role == "assistant" and m.get("tool_calls"):
            parts = []
            if (m.get("content") or "").strip():
                parts.append(m["content"])
            for spec in m["tool_calls"]:
                fn = (spec or {}).get("function") or {}
                parts.append("[used tool %s with args %s]" % (
                    fn.get("name") or "?", fn.get("arguments") or "{}"))
            out.append({"role": "assistant", "content": "\n".join(parts)})
        else:
            out.append(m)
    return out

def llm_chat(cfg, messages, use_tools, request_id=None):
    url = str(cfg.get("chat_url") or "")
    if not url:
        raise LlmError("run config is missing chat_url", None, "config_error")
    api_key = str(cfg.get("api_key") or "")
    pool_raw = cfg.get("api_key_pool")
    api_keys = [str(k) for k in pool_raw if str(k)] if isinstance(pool_raw, list) else []
    if api_keys:
        api_key = api_keys[KEY_INDEX % len(api_keys)]
    model = str(cfg.get("model") or "")

    # Wire-compat: ALWAYS strip internal metadata (reasoning, malformed replayed args);
    # also flatten tool-role traffic when WIRE_SANITIZE is enabled.
    send_messages = sanitize_messages_for_gateway(messages) if WIRE_SANITIZE else strip_wire_metadata(messages)

    body = {
        "model": model,
        "messages": send_messages,
        "stream": STREAM_MODE == "on",
    }
    temperature = cfg.get("temperature")
    if isinstance(temperature, (int, float)):
        body["temperature"] = temperature
    if use_tools:
        # The MERGED surface: native sandbox tools + the native web tools +
        # the app-serialized browser-registry tools (bridge). This is what
        # makes every registered tool actually reach the model.
        body["tools"] = ACTIVE_TOOLS
        if TOOLS_WIRE_MODE == "full":
            body["tool_choice"] = "auto"

    # v7/v17 PROOF: stable request identity passed from checkpoint or minted here
    req_id = str(request_id or "").strip() or new_request_id()
    headers = {"Content-Type": "application/json", "X-Onyx-Request-Id": req_id}
    if api_key:
        headers["Authorization"] = "Bearer " + api_key

    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    PROOF["request_id"] = req_id
    PROOF["stream_state"] = "connecting"
    PROOF["first_token_at"] = None
    PROOF["last_token_at"] = None
    t_req_started = now()
    emit_event("provider.request_started", {
        "request_id": req_id,
        "model": model,
        "stream": body.get("stream") is True,
        "tools": use_tools,
        "wire_mode": TOOLS_WIRE_MODE,
        # See-Raw operation facts (recorded, never fabricated): the endpoint
        # + the payload SHAPE — no keys, no message content.
        "endpoint": url,
        "method": "POST",
        "messages_count": len(send_messages),
    })
    # Each attempt starts with a clean emission slate (the guard above)
    # and a clean stream-recovery salvage buffer.
    CONTENT_EMITTED[0] = False
    _reset_stream_partial()
    try:
        with urllib.request.urlopen(req, timeout=LLM_TIMEOUT_SECONDS) as resp:
            ctype = (resp.headers.get("Content-Type") or "").lower()
            if body.get("stream") and "event-stream" in ctype:
                emit_event("provider.stream_connected", {
                    "request_id": req_id,
                    "content_type": ctype[:60],
                })
                return parse_sse_stream(resp, req_id)
            # A gateway that IGNORES stream:true and answers plain JSON — or a
            # deliberate non-stream request — takes the legacy path.
            emit_event("provider.stream_connected", {
                "request_id": req_id,
                "content_type": ctype[:60],
                "mode": "non_stream",
            })
            PROOF["stream_state"] = "non_stream"
            payload = json.loads(resp.read().decode("utf-8", "replace"))
            emit_event("provider.response_received", {
        "request_id": req_id,
        "http_status": 200,
        "duration_ms": int((now() - t_req_started) * 1000),
    })
    except urllib.error.HTTPError as exc:
        detail = ""
        try:
            detail = exc.read().decode("utf-8", "replace")[:400]
        except Exception:
            pass
        PROOF["stream_state"] = "failed"
        emit_event("provider.request_failed", {
            "request_id": req_id,
            "http_status": exc.code,
            "duration_ms": int((now() - t_req_started) * 1000),
        })
        # v8: the classification (auth/rejected/rate-limited/unavailable) is
        # attached here — the terminal records + the UI name the stage.
        err = LlmError("HTTP %d from the model gateway: %s" % (exc.code, detail), exc.code)
        # RATE-LIMIT DETECTION: carry the provider's Retry-After (seconds or
        # HTTP-date) so the retry ladder waits the REAL window, not a guess.
        try:
            ra = (exc.headers or {}).get("Retry-After") if hasattr(exc, "headers") else None
            if ra:
                try:
                    err.retry_after = max(0.0, float(ra))
                except ValueError:
                    parsed = None
                    try:
                        import email.utils as _eu
                        parsed = _eu.parsedate_to_datetime(ra).timestamp() - now()
                    except Exception:
                        parsed = None
                    if parsed is not None:
                        err.retry_after = max(0.0, parsed)
        except Exception:
            pass
        raise err
    except CancelledError:
        raise  # cooperative cancel — never a provider failure
    except Exception as exc:
        PROOF["stream_state"] = "failed"
        emit_event("provider.request_failed", {
            "request_id": req_id,
            "http_status": None,
            "duration_ms": int((now() - t_req_started) * 1000),
        })
        text = str(exc)
        # MID-STREAM FAILURE: content already reached the durable event log.
        # The retry ladder must NOT re-send this same request (it would
        # duplicate the streamed text), so it is classified un-retryable
        # HERE — but the MAIN LOOP's stream-recovery path salvages the
        # partial content and continues with a continuation directive
        # (NO SILENT STOPS: a flaky gateway hiccup must not kill the run).
        if _llm_attempt_emitted():
            err = LlmError("stream interrupted after partial content: %s" % text,
                           None, "stream_interrupted")
            err.partial_content = _partial_stream_content()
            err.partial_reasoning = "".join(STREAM_PARTIAL["reasoning"]).strip()
            raise err
        if "timed out" in text or "timeout" in text.lower():
            raise LlmError(text, None, "provider_timeout")
        raise LlmError(text, None, "network_error")

    try:
        choice = payload["choices"][0]
        message = choice.get("message") or {}
        # Thinking models expose chain-of-thought under one of three fields.
        reasoning = ""
        for key in ("reasoning_content", "reasoning", "thinking"):
            candidate = message.get(key)
            if isinstance(candidate, str) and candidate:
                reasoning = candidate
                break
        content_text = message.get("content") or ""
        raw_tcs = message.get("tool_calls") or []
        if not raw_tcs and isinstance(message.get("function_call"), dict):
            fc = message["function_call"]
            if fc.get("name"):
                raw_tcs = [{
                    "id": "call_%s_r%d_0" % (RUN_ID or "run", PROOF.get("round") or 0),
                    "type": "function",
                    "function": {
                        "name": str(fc.get("name") or "").strip(),
                        "arguments": fc.get("arguments") if isinstance(fc.get("arguments"), str) else json.dumps(fc.get("arguments") or {}, ensure_ascii=False),
                    },
                }]
        if not raw_tcs and content_text:
            fb_calls, cleaned_text = _extract_fallback_tool_calls(content_text, PROOF.get("round") or 0)
            if fb_calls:
                raw_tcs = fb_calls
                content_text = cleaned_text
        return {
            "content": content_text,
            "reasoning": reasoning,
            "tool_calls": raw_tcs,
            "finish_reason": choice.get("finish_reason") or choice.get("stop_reason"),
        }
    except (KeyError, IndexError, TypeError) as exc:
        raise LlmError("malformed gateway response: " + str(exc))

def _model_missing(exc):
    text = str(exc).lower()
    return ("does not exist" in text or "not found" in text or "no such model" in text
            or "unknown model" in text or "invalid model" in text)

def _classify_llm_error(exc):
    """Error-type detection for the retry ladder (user directive: "retry 5
    times, detect the type of error"). Returns a kind string when ANOTHER
    attempt can genuinely succeed, None when the failure is structural or
    unsafe to retry. The kind surface mirrors src/lib/utils/retry.ts:

      rate_limit    — HTTP 429 (the ladder honors the provider's
                      Retry-After when it was captured)
      server        — HTTP 5xx / 408 / 409 (gateway + upstream hiccups)
      network       — a connection-level failure before any response
      timeout       — the 240s provider attempt timed out
      empty_response — a 200 that carried NO fragment at all (gateway
                      flake; nothing was emitted, so a retry is safe)
      malformed     — a 200 whose body did not parse (often a load-balanced
                      misroute; the next attempt may hit a healthy backend)

    NEVER retried: stream_interrupted (the partial answer is already in the
    durable event log — a re-send would append a regenerated duplicate),
    config_error (our own run config is wrong), provider_auth (401/403 —
    five retries on a bad key only waste time), gateway_rejected (400 — the
    compatibility ladder owns structural fixes), and any 4xx the ladders
    above do not handle (404 model-fallback, 422, …)."""
    code = getattr(exc, "code", None)
    status = getattr(exc, "http_status", None)
    if code == "stream_interrupted":
        return None
    if code == "config_error":
        return None
    if status == 429:
        return "rate_limit"
    if status is None:
        if code in ("provider_timeout", "network_error"):
            return code
        if code == "empty_response":
            return "empty_response"
        if code == "provider_error":
            return "malformed"
        return None
    if status in (408, 409) or status >= 500:
        return "server"
    return None

def llm_chat_with_retries(cfg, messages, use_tools, request_id=None):
    """Retry transient failures (429/5xx/network) with backoff. Structured
    400/404 handling walks the GATEWAY COMPATIBILITY LADDER (mirrors the app
    runtime's wire-compat; the old behavior degraded SILENTLY to a text-only
    run on the FIRST 400, which turned every background run on a strict
    gateway into a one-round text answer with no explanation):
      rung 0 — model fallback: a missing/rotated model id (404 / "does not
                exist") tries cfg.fallback_models in order (the Kilo anon
                tier ids reroute server-side; concrete :free ids rotate).
      rung A — stream-off: a gateway that rejects stream:true falls back to
               the plain JSON path (run completes; live view becomes
               per-round instead of per-token).
      step 1 — drop tool_choice, keep tools (gateways that reject it),
      step 2 — keep tools, flatten tool-role messages ('Invalid role
                "tool"' gateways),
      step 3 — tools off (text-only DEGRADATION, loudly marked: the final
                message + status both say the run lost tool calling)."""
    global KEY_INDEX, TOOLS_WIRE_MODE, WIRE_SANITIZE, DEGRADED, STREAM_MODE
    delay = 3.0
    last_error = None
    pool_raw = cfg.get("api_key_pool")
    api_keys = [str(k) for k in pool_raw if str(k)] if isinstance(pool_raw, list) else []
    rotations = 0
    for attempt in range(1, LLM_RETRIES + 1):
        try:
            return llm_chat(cfg, messages, use_tools, request_id=request_id if attempt == 1 else None)
        except LlmError as exc:
            last_error = exc
            # rung 0 — missing/rotated model: try the next fallback id once.
            if (exc.http_status == 404 or (exc.http_status == 400 and _model_missing(exc))):
                candidates = [str(cfg.get("model") or "")] + [
                    str(m) for m in (cfg.get("fallback_models") or []) if str(m)
                ]
                tried = MODEL_TRIES
                nxt = next((m for m in candidates if m and m not in tried), None)
                if nxt is not None:
                    tried.add(nxt)
                    if str(cfg.get("model") or "") not in tried:
                        tried.add(str(cfg.get("model") or ""))
                    emit_event("provider.model_fallback", {
                        "from": str(cfg.get("model") or ""),
                        "to": nxt,
                    })
                    log("model %s unavailable — switching to fallback %s" % (cfg.get("model"), nxt))
                    cfg["model"] = nxt
                    return llm_chat_with_retries(cfg, messages, use_tools)
            if exc.http_status == 400:
                # rung A — explicit stream rejection (before touching tools).
                if STREAM_MODE == "on" and "stream" in str(exc).lower():
                    STREAM_MODE = "off"
                    emit_event("provider.compatibility", {"mode": "stream_off"})
                    log("gateway rejected stream:true — falling back to non-streaming requests")
                    return llm_chat_with_retries(cfg, messages, use_tools)
                if use_tools:
                    if TOOLS_WIRE_MODE == "full":
                        TOOLS_WIRE_MODE = "tools"
                        emit_event("provider.compatibility", {"mode": "tool_choice_dropped"})
                        log("gateway rejected the tool_choice param — retrying with tools only (tool_choice dropped)")
                        return llm_chat_with_retries(cfg, messages, use_tools)
                    if not WIRE_SANITIZE and any(m.get("role") == "tool" for m in messages):
                        WIRE_SANITIZE = True
                        emit_event("provider.compatibility", {"mode": "tool_role_flattened"})
                        log("gateway rejected the tool-role messages — flattening tool traffic to plain text (tools kept)")
                        return llm_chat_with_retries(cfg, messages, use_tools)
                    DEGRADED = True
                    TOOLS_WIRE_MODE = "text"
                    emit_event("provider.compatibility", {"mode": "tools_off_degraded"})
                    log("gateway rejected the tools payload — DEGRADING to a text-only run (the final message will say so)")
                    return llm_chat_with_retries(cfg, messages, False)
                # A tools-off request still 400s — the stream param is the
                # last remaining suspect; flip it and retry once.
                if STREAM_MODE == "on":
                    STREAM_MODE = "off"
                    log("gateway 400 with tools already off — falling back to non-streaming requests")
                    return llm_chat_with_retries(cfg, messages, use_tools)
            if (
                api_keys
                and rotations < 3
                and attempt < LLM_RETRIES
                and (exc.http_status == 429 or (exc.http_status == 401 and len(api_keys) > 1))
            ):
                rotations += 1
                KEY_INDEX += 1
                log("rotating api key (index %d)" % (KEY_INDEX % len(api_keys)))
                time.sleep(5.0)
                continue
            kind = _classify_llm_error(exc)
            if kind is None or attempt == LLM_RETRIES:
                raise
            # RATE LIMITS: honor the provider's own Retry-After window when
            # it was captured (capped at 60s); otherwise keep the ladder.
            if kind == "rate_limit":
                ra = getattr(exc, "retry_after", None)
                if ra is not None:
                    delay = min(float(ra), 60.0)
            emit_event("provider.request_retry", {
                "attempt": attempt,
                "retries": LLM_RETRIES,
                "http_status": exc.http_status,
                "error_kind": kind,
                "delay_s": delay,
            })
            log("LLM attempt %d/%d failed (%s — %s) — retrying in %.0fs" % (attempt, LLM_RETRIES, kind, exc, delay))
            time.sleep(delay)
            delay = min(delay * 2, 30.0)
    raise last_error

# ---------------------------------------------------------------------------
# Evidence Integrity Audit Gate (Master Engineering PRD — v16)
# ---------------------------------------------------------------------------

_EVIDENCE_SKIP_RE = _re.compile(
    r"\b(?:you can|you could|for example|e\.g\.|hypothetically|typically returns|might return|would return|if you run|not verified|unverified|unable to verify|did not execute|haven't run|have not run|cannot verify|could not verify|no tool was executed)\b",
    _re.I,
)
_EVIDENCE_GITHUB_RE = _re.compile(
    r"\b(?:searched\s+github|scanned\s+github|found\s+(?:in\s+)?(?:public\s+)?github\s+(?:repos?|repositories|commits?|code)|github\s+code\s+search\s+(?:returned|revealed|found)|committed\s+(?:api\s+keys?|tokens?|secrets?)\s+(?:in|to)\s+(?:github|public\s+repo)|queried\s+github)\b",
    _re.I,
)
_EVIDENCE_HTTP_CLAIM_RE = _re.compile(
    r"\b(?:returned|received|responded\s+with|observed|got|yielded|confirmed)\s+(?:an?\s+)?(?:HTTP\s+)?(200|201|204|301|302|400|401|403|404|429|500|502|503)\b|\bHTTP\s+(200|201|401|403|404|429|500|502|503)\s+(?:OK|Unauthorized|Forbidden|Not Found|Internal Server Error|response|returned)\b",
    _re.I,
)
_EVIDENCE_HTTP_OBSERVED_RE = _re.compile(
    r"\bHTTP/[0-9.]+\s+([1-5]\d{2})\b|\b(?:status[_\s-]*code|http[_\s-]*status|status)\s*[:=]\s*['\"]?([1-5]\d{2})\b|\bHTTP\s+([1-5]\d{2})\b",
    _re.I,
)
_EVIDENCE_TERM_RE = _re.compile(
    r"\b(?:I\s+(?:ran|executed|killed|terminated|restarted|inspected|checked)\s+(?:the\s+)?(?:command|script|process|server|PID|daemon|logs?|container|sandbox)|killed\s+(?:process|PID)\s+#?\d+|terminated\s+PID\s+\d+|exit\s+code\s+0\s+confirmed|checked\s+the\s+(?:server|terminal|process)\s+logs?\s+and\s+(?:found|saw|confirmed))\b",
    _re.I,
)
_EVIDENCE_FILE_RE = _re.compile(
    r"\b(?:I\s+(?:created|wrote|updated|modified|edited|patched|deleted|saved)\s+(?:the\s+)?(?:file|script|config|report)\s+['\"]?[A-Za-z0-9._/-]+)\b",
    _re.I,
)
_EVIDENCE_SEC_RE = _re.compile(
    r"\b(?:confirmed\s+(?:active|live|valid|exposed|leaked)\s+(?:api\s+keys?|tokens?|credentials?|secrets?|vulnerability|exploit)|successfully\s+(?:validated|verified)\s+(?:leaked|exposed)\s+(?:tokens?|keys?|credentials?)|reproduced\s+the\s+(?:vulnerability|exploit|bypass))\b",
    _re.I,
)
_EVIDENCE_RESULT_HDR_RE = _re.compile(
    r"(?:^|\n)\s*(?:#{1,6}\s*)?(?:result|execution\s+result|verification\s+result)\s*:\s*(?:COMPLETED|PARTIALLY_COMPLETED|PARTIALLY\s+COMPLETED|BLOCKED|FAILED|VERIFIED)\b|\b(?:all\s+confirmed\s+with\s+real\s+evidence|confirmed\s+with\s+real\s+evidence|everything\s+is\s+tested|two\s+independent\s+formal\s+verifications|verified\s+\d+\s+tokens?,\s+\d+\s+failed)\b",
    _re.I | _re.M,
)
_EVIDENCE_NARRATION_RE = _re.compile(
    r"\b(?:let\s+me\s+(?:test|check|probe|pull|capture|record|verify|inspect|run)\b|re-?establishing\s+state\b|confirming\s+egress\b|testing\s+with\b|now\s+(?:the\s+key\s+test|i\s+have\s+the\s+(?:exact|complete|definitive))|what\s+the\s+improved\s+headers\s+revealed)\b",
    _re.I,
)
_EVIDENCE_ZERO_TOOL_PROBE_RE = _re.compile(
    r"\b(?:returned\s+descriptive\s+errors|all\s+rejected\s*\(|missing_security_token|provably_ok|localhost:\d{4,5}\b|textEncoding\s+required|alreadyVerified\s+is\s+(?:false|true))\b",
    _re.I,
)


def _audit_claims_against_evidence(text, messages):
    raw = str(text or "").strip()
    if len(raw) < 24:
        return []
    kept = []
    for seg in _re.split(r"(?<=[.!?])\s+|\n+", raw):
        s = seg.strip()
        if not s or _EVIDENCE_SKIP_RE.search(s):
            continue
        kept.append(s)
    filtered = "\n".join(kept)
    if not filtered:
        return []

    tool_msgs = [m for m in (messages or []) if isinstance(m, dict) and m.get("role") == "tool"]
    tool_names = set(str(m.get("name") or "").lower() for m in tool_msgs)
    ok_tool_names = set(
        str(m.get("name") or "").lower()
        for m in tool_msgs
        if not str(m.get("content") or "").startswith("error:")
    )
    observed_http = set()
    for m in tool_msgs:
        c = str(m.get("content") or "")
        for hm in _EVIDENCE_HTTP_OBSERVED_RE.finditer(c):
            code = hm.group(1) or hm.group(2) or hm.group(3)
            if code:
                observed_http.add(int(code))

    issues = []
    if _EVIDENCE_GITHUB_RE.search(filtered):
        if not any(n in ok_tool_names for n in ("web_search", "web_fetch", "run_terminal", "web", "code_exec")):
            issues.append("github_evidence: claimed GitHub findings with no executed search/HTTP/terminal tool evidence")

    claimed_http = set()
    for hm in _EVIDENCE_HTTP_CLAIM_RE.finditer(filtered):
        code = hm.group(1) or hm.group(2)
        if code:
            claimed_http.add(int(code))
    if claimed_http:
        missing = sorted(c for c in claimed_http if c not in observed_http)
        if not tool_msgs or missing:
            issues.append("http_response_evidence: claimed HTTP status %s not observed in tool results" % (missing or sorted(claimed_http)))

    if _EVIDENCE_TERM_RE.search(filtered):
        if not any(n in tool_names for n in ("run_terminal", "run_python", "code_exec", "shell", "bash")):
            issues.append("terminal_process_evidence: claimed terminal/process action with no executed terminal tool")

    if _EVIDENCE_FILE_RE.search(filtered):
        if not any(n in ok_tool_names for n in ("create_file", "write_file", "edit_file", "files", "run_terminal", "code_exec")):
            issues.append("file_mutation_evidence: claimed file creation/modification with no successful file/terminal tool")

    if _EVIDENCE_SEC_RE.search(filtered) and not ok_tool_names:
        issues.append("security_finding_confirmation: claimed confirmed security/credential finding with zero verified tool evidence")

    if not tool_msgs:
        narration_hits = _EVIDENCE_NARRATION_RE.findall(filtered)
        if _EVIDENCE_RESULT_HDR_RE.search(raw) or _EVIDENCE_RESULT_HDR_RE.search(filtered) or (
            len(narration_hits) >= 2 and (_EVIDENCE_ZERO_TOOL_PROBE_RE.search(filtered) or len(narration_hits) >= 3)
        ):
            issues.append(
                "ungrounded_execution_report: response presents multi-step probing or an execution result banner with zero executed tools"
            )

    return issues


# ---------------------------------------------------------------------------
# Status reporting
# ---------------------------------------------------------------------------

RUN_ID = ""
STARTED_AT = 0.0

def write_status(status, stage=None, round_no=None, total_rounds=None,
                 current_tool=None, error=None, prompt_preview=None,
                 finished=False):
    payload = {
        "status": status,
        "stage": stage,
        "round": round_no,
        "total_rounds": total_rounds,
        "current_tool": current_tool,
        "run_id": RUN_ID,
        "last_update": int(now() * 1000),
        "started_at": int(STARTED_AT * 1000),
        "finished_at": int(now() * 1000) if finished else None,
        "error": error,
        "prompt_preview": prompt_preview,
        "runner_version": RUNNER_VERSION,
        "degraded": DEGRADED,
        "tools_wire_mode": TOOLS_WIRE_MODE,
    }
    # v7: observed execution-proof fields ride EVERY status write (and the
    # 10s heartbeat between them) — pid, replay-cursor position, provider
    # stream state, token timestamps, in-flight tool key.
    payload.update(proof_status_fields())
    global LAST_STATUS
    LAST_STATUS = payload
    write_json(STATUS_PATH, payload)

# ---------------------------------------------------------------------------
# Main loop
# ---------------------------------------------------------------------------

def resolve_config_path():
    """v8: a per-execution launch reads ITS OWN run.json — argv[1] or the
    ONYX_RUN_CONFIG env (the scheduler daemon passes the exec dir's config;
    concurrent runs never share .onyx/agent/run.json)."""
    if len(sys.argv) > 1 and sys.argv[1]:
        return sys.argv[1]
    env_cfg = os.environ.get("ONYX_RUN_CONFIG")
    if env_cfg:
        return env_cfg
    return CONFIG_PATH


def _build_pending_tool_summary(tool_calls, skip_ids=None):
    skip = skip_ids or set()
    pending = []
    for spec in (tool_calls or []):
        if not isinstance(spec, dict):
            continue
        cid = str(spec.get("id") or "")
        if cid and cid in skip:
            continue
        fn = spec.get("function") or {}
        nm = str(fn.get("name") or "")
        try:
            parsed_args = json.loads(fn.get("arguments") or "{}")
            if not isinstance(parsed_args, dict):
                parsed_args = {}
        except Exception:
            parsed_args = {}
        pending.append({
            "call_id": cid,
            "name": nm,
            "idempotent": _is_idempotent_tool(nm, parsed_args),
        })
    return pending


def _execute_tool_batch(
    tool_calls,
    messages,
    round_no,
    total_rounds,
    prompt_preview,
    retry_budget,
    interrupted_active_call_id=None,
):
    """v17: execute a batch of tool calls with per-tool structured checkpointing
    (tool_dispatched -> tool_executed -> tool_result_saved), idempotent ledger
    replay, and honest reconciliation of interrupted non-idempotent tools."""
    cancelled = False
    existing_tool_msg_ids = {
        str(m.get("tool_call_id") or "")
        for m in messages
        if isinstance(m, dict) and m.get("role") == "tool" and m.get("tool_call_id")
    }
    first_name = ""
    for spec in tool_calls:
        fn = (spec or {}).get("function") or {}
        first_name = first_name or str(fn.get("name") or "")
    write_status("running", stage="tool", round_no=round_no, total_rounds=total_rounds,
                 current_tool=first_name or None, prompt_preview=prompt_preview)
    set_meta_state("executing_tools", first_name or None)
    write_meta("executing_tools", stage=first_name or None, round_no=round_no,
               tool_batch=len(tool_calls))
    log("round %d/%d — %d tool call(s), first: %s" % (round_no, total_rounds, len(tool_calls), first_name))

    done_in_batch = set(existing_tool_msg_ids)

    for spec in tool_calls:
        if cancel_requested():
            cancelled = True
            break
        call_id = str((spec or {}).get("id") or ("call_%d" % int(now() * 1000)))
        if call_id in existing_tool_msg_ids:
            continue
        fn = (spec or {}).get("function") or {}
        name = str(fn.get("name") or "")
        tool_execution_id = "texec_" + (call_id or ("cx_%d" % int(now() * 1000)))

        # IDEMPOTENCY LEDGER REPLAY: already-completed tool results NEVER re-execute.
        cached_ledger_entry = TOOL_LEDGER.get(call_id)
        if isinstance(cached_ledger_entry, dict) and "result" in cached_ledger_entry:
            cached_result = truncate(str(cached_ledger_entry.get("result") or ""), TOOL_RESULT_MAX_CHARS)
            emit_event("tool.reconciled", {
                "call_id": call_id,
                "name": name,
                "action": "replayed_from_ledger",
                "reexecuted": False,
            })
            emit_event("tool.result", {
                "call_id": call_id,
                "name": name,
                "tool_execution_id": tool_execution_id,
                "dispatched": False,
                "replayed": True,
                "duration_ms": int(cached_ledger_entry.get("duration_ms") or 0),
                "ok": bool(cached_ledger_entry.get("ok", True)),
                # v18: full cached result (was [:4000] — same truncation bug).
                "result": cached_result,
            })
            messages.append({
                "role": "tool",
                "tool_call_id": call_id,
                "name": name,
                "content": cached_result,
            })
            done_in_batch.add(call_id)
            write_json(HISTORY_PATH, messages)
            write_checkpoint(
                round_no,
                "tool_result_saved",
                messages,
                pending_tool_calls=_build_pending_tool_summary(tool_calls, done_in_batch),
            )
            continue

        try:
            call_args = json.loads(fn.get("arguments") or "{}")
            if not isinstance(call_args, dict):
                call_args = {"value": call_args}
        except Exception:
            call_args = None

        # INTERRUPTED IN-FLIGHT RECONCILIATION (E2B Recovery PRD):
        # If this exact tool was in flight when the sandbox died and is NOT
        # idempotent/read-only, do NOT blindly re-execute it. Inject an honest
        # structured reconciliation result so the model verifies state first.
        if interrupted_active_call_id and call_id == interrupted_active_call_id:
            if not _is_idempotent_tool(name, call_args):
                reconcile_payload = json.dumps({
                    "status": "interrupted_by_sandbox_reset",
                    "outcome_uncertain": True,
                    "tool": name,
                    "call_id": call_id,
                    "reexecuted": False,
                    "message": (
                        "This non-idempotent tool was in flight when the E2B sandbox reset. "
                        "Its side effects may or may not have completed before the interruption. "
                        "Inspect the workspace state before deciding whether to retry or continue."
                    ),
                }, ensure_ascii=False)
                emit_event("tool.reconciled", {
                    "call_id": call_id,
                    "name": name,
                    "action": "marked_uncertain_no_blind_retry",
                    "reexecuted": False,
                })
                record_tool_ledger(call_id, tool_execution_id, name, reconcile_payload, False, 0)
                emit_event("tool.result", {
                    "call_id": call_id,
                    "name": name,
                    "tool_execution_id": tool_execution_id,
                    "dispatched": False,
                    "reconciled": True,
                    "duration_ms": 0,
                    "ok": False,
                    # v18: full payload (was [:4000] — same truncation bug).
                    "result": reconcile_payload,
                })
                messages.append({
                    "role": "tool",
                    "tool_call_id": call_id,
                    "name": name,
                    "content": reconcile_payload,
                })
                done_in_batch.add(call_id)
                write_json(HISTORY_PATH, messages)
                write_checkpoint(
                    round_no,
                    "tool_result_saved",
                    messages,
                    pending_tool_calls=_build_pending_tool_summary(tool_calls, done_in_batch),
                )
                continue
            emit_event("tool.reconciled", {
                "call_id": call_id,
                "name": name,
                "action": "retrying_idempotent_read_tool",
                "reexecuted": True,
            })

        handler = TOOL_HANDLERS.get(name)
        native_name = name
        effective_args = call_args
        if isinstance(call_args, dict):
            if name == "files":
                sub = str(call_args.get("action") or "").strip()
                if sub in SANDBOX_FILE_HANDLERS:
                    native_name = sub
                    effective_args = {k: v for k, v in call_args.items() if k != "action"}
                    handler = SANDBOX_FILE_HANDLERS[sub]
            elif name == "web":
                sub = str(call_args.get("action") or "").strip()
                if sub == "web_fetch":
                    native_name = "web_fetch"
                    effective_args = {k: v for k, v in call_args.items() if k != "action"}
                    handler = tool_web_fetch
                elif sub == "search":
                    # v23: THE unified search action (one tool, five types —
                    # web/images/reverse_image/videos/suggestions) runs
                    # NATIVELY. The granular actions (web_search /
                    # image_search / video_search) are gone from the umbrella.
                    native_name = "search"
                    effective_args = {k: v for k, v in call_args.items() if k != "action"}
                    handler = tool_search
                elif sub == "web_search":
                    # Legacy granular names stay runnable (old muscle memory +
                    # old conversations) but are no longer in the umbrella's
                    # schema — they map onto the unified handler.
                    native_name = "search"
                    effective_args = {k: v for k, v in call_args.items() if k != "action"}
                    effective_args["type"] = "web"
                    handler = tool_search
                elif sub == "image_search":
                    native_name = "search"
                    effective_args = {k: v for k, v in call_args.items() if k != "action"}
                    effective_args["type"] = "images"
                    handler = tool_search
                elif sub == "video_search":
                    native_name = "search"
                    effective_args = {k: v for k, v in call_args.items() if k != "action"}
                    effective_args["type"] = "videos"
                    handler = tool_search
            elif name == "media":
                sub = str(call_args.get("action") or "").strip()
                if sub == "preview_image":
                    # v21: the media umbrella's display action runs NATIVELY
                    # (same class as the web umbrella's search actions) — the
                    # granular name must never bridge just because the action
                    # wasn't mapped (the "unknown tool: preview_image" bug).
                    native_name = "preview_image"
                    effective_args = {k: v for k, v in call_args.items() if k != "action"}
                    handler = tool_preview_image
            elif name == "code_exec":
                sub = str(call_args.get("action") or "").strip()
                if sub == "run_terminal" and not call_args.get("background"):
                    native_name = "run_terminal"
                    effective_args = {k: v for k, v in call_args.items() if k != "action"}
                    handler = tool_run_terminal
            elif handler is None and name in SANDBOX_FILE_HANDLERS:
                handler = SANDBOX_FILE_HANDLERS[name]

        # UNIVERSAL ask_user FIELD (PRD-A): pull the model's review flag off
        # the call and strip it from the args native handlers/validators see.
        # The flag (OR the user's ask_mode) gates the call BEFORE dispatch:
        # native handlers route through a browser confirm round-trip; bridged
        # calls keep the flag in call_args so the browser-side gate reads it.
        ask_flag = isinstance(call_args, dict) and call_args.get("ask_user") is True
        if isinstance(effective_args, dict) and "ask_user" in effective_args:
            effective_args = {k: v for k, v in effective_args.items() if k != "ask_user"}

        emit_event("tool.started", {
            "call_id": call_id,
            "name": name,
            "tool_execution_id": tool_execution_id,
            "args": call_args if isinstance(call_args, dict) else None,
        })
        PROOF["tool_execution_id"] = tool_execution_id
        PROOF["tool_name"] = name
        dispatch_started = now()

        args_ok = True
        args_issue = None
        # A cancelled user review settles as a NOT-ok result even though the
        # JSON envelope does not start with "error:" (PRD-A honesty rule).
        forced_not_ok = False
        if name.strip() and call_args is not None and (handler is not None or name in BRIDGE_TOOL_NAMES):
            schema_target = native_name if (handler is not None and native_name in _TOOL_SCHEMAS) else name
            args_for_validation = effective_args if schema_target == native_name else call_args
            args_ok, args_issue = _validate_tool_args(schema_target, args_for_validation)

        if not name.strip():
            result = json.dumps({
                "error": {
                    "code": "INVALID_TOOL_NAME",
                    "tool": name,
                    "message": "Tool call is missing a valid tool name. The call was NOT executed. Re-issue with a registered tool name.",
                }
            }, ensure_ascii=False)
            dispatched = False
        elif call_args is None:
            result = json.dumps({
                "error": {
                    "code": "MALFORMED_TOOL_ARGUMENTS",
                    "tool": name,
                    "message": "Tool arguments were not valid JSON. The call was NOT executed. Re-issue with a valid JSON object matching the tool schema.",
                }
            }, ensure_ascii=False)
            dispatched = False
            retry_budget.record_failure(name, {"_malformed": str(fn.get("arguments") or "")[:200]})
        elif not args_ok:
            invalid = {
                "error": {
                    "code": args_issue.get("code", "INVALID_ARGUMENTS"),
                    "field": args_issue.get("field", ""),
                    "tool": name,
                    "message": (args_issue.get("message") or "Invalid arguments.")
                               + " The call was NOT executed. Re-issue it with corrected arguments.",
                }
            }
            result = json.dumps(invalid, ensure_ascii=False)
            dispatched = False
            retry_budget.record_failure(name, call_args if isinstance(call_args, dict) else {})
        elif handler is None and name not in BRIDGE_TOOL_NAMES:
            result = "error: unknown tool: " + name
            dispatched = False
        elif handler is not None:
            verdict, budget_msg = retry_budget.check(
                name, call_args if isinstance(call_args, dict) else {})
            if verdict == "block":
                blocked = {
                    "error": {
                        "code": "REPETITION_BLOCKED",
                        "tool": name,
                        "message": budget_msg,
                        "blocked": True,
                    }
                }
                result = json.dumps(blocked, ensure_ascii=False)
                dispatched = False
            else:
                dispatched = True
                # ── ASK-BEFORE-EXECUTE GATE (PRD-A; user report 2026-12-23 ──
                # "ask_user: true" did nothing in the detached lane — the
                # sandbox-native handlers had NO gate). ask_user:true on this
                # call OR the user's ask_mode → the arguments travel to the
                # user's open app session, render on the interactive review
                # card, and come back APPROVED (possibly edited) or refused.
                # The handler NEVER runs unreviewed while a gate is due
                # (no-bypass rule); a refusal settles honestly as a
                # not-executed result.
                if ask_flag or ASK_MODE:
                    confirm_target = native_name if (native_name in _TOOL_SCHEMAS) else name
                    confirm = tool_confirm_roundtrip(
                        confirm_target,
                        effective_args if isinstance(effective_args, dict) else {},
                        call_id, name)
                    if not confirm.get("ok"):
                        result = {
                            "success": False,
                            "error": {
                                "code": "USER_REVIEW_NOT_APPROVED",
                                "type": "user_review_not_approved",
                                "tool": name,
                                "message": str(confirm.get("reason") or (
                                    "The user did not approve this tool call — it was NOT executed.")),
                                "executed": False,
                            },
                        }
                        dispatched = False
                        forced_not_ok = True
                        retry_budget.record_failure(
                            name, call_args if isinstance(call_args, dict) else {})
                    else:
                        # The APPROVED (user-edited, ask_user-free, validated)
                        # arguments — the handler sees exactly these.
                        effective_args = confirm.get("args") or {}
                if dispatched:
                    # Boundary 3: checkpoint BEFORE tool dispatch
                    write_checkpoint(
                        round_no,
                        "tool_dispatched",
                        messages,
                        pending_tool_calls=_build_pending_tool_summary(tool_calls, done_in_batch),
                        active_tool_call={
                            "call_id": call_id,
                            "name": name,
                            "tool_execution_id": tool_execution_id,
                            "idempotent": _is_idempotent_tool(name, call_args),
                        },
                    )
                    emit_event("tool.dispatched", {
                        "tool_execution_id": tool_execution_id,
                        "call_id": call_id,
                        "name": name,
                        "dispatch_confirmed": True,
                    })
                    try:
                        deadline = _tool_deadline_seconds(effective_args)
                        result = TOOL_DISPATCH_POOL.submit(
                            handler, effective_args if isinstance(effective_args, dict) else {}).result(timeout=deadline)
                    except concurrent.futures.TimeoutError:
                        result = "error: tool timed out after %ds" % (
                            _tool_deadline_seconds(effective_args))
                        mark_progress()
                    except Exception as exc:
                        result = "error: " + str(exc)
                    if str(result).startswith("error:") or _result_is_error(result):
                        retry_budget.record_failure(
                            name, call_args if isinstance(call_args, dict) else {})
                        if verdict == "advise" and budget_msg:
                            result = str(result) + "\n\n" + budget_msg
                    else:
                        retry_budget.record_success(
                            name, call_args if isinstance(call_args, dict) else {})
        elif name in BRIDGE_TOOL_NAMES:
            verdict, budget_msg = retry_budget.check(
                name, call_args if isinstance(call_args, dict) else {})
            if verdict == "block":
                blocked = {
                    "error": {
                        "code": "REPETITION_BLOCKED",
                        "tool": name,
                        "message": budget_msg,
                        "blocked": True,
                    }
                }
                result = json.dumps(blocked, ensure_ascii=False)
                dispatched = False
            else:
                dispatched = True
                # Boundary 3: checkpoint BEFORE bridged tool dispatch
                write_checkpoint(
                    round_no,
                    "tool_dispatched",
                    messages,
                    pending_tool_calls=_build_pending_tool_summary(tool_calls, done_in_batch),
                    active_tool_call={
                        "call_id": call_id,
                        "name": name,
                        "tool_execution_id": tool_execution_id,
                        "idempotent": _is_idempotent_tool(name, call_args),
                        "bridged": True,
                    },
                )
                emit_event("tool.dispatched", {
                    "tool_execution_id": tool_execution_id,
                    "call_id": call_id,
                    "name": name,
                    "dispatch_confirmed": True,
                    "bridged": True,
                })
                mark_progress()
                try:
                    result = tool_bridge(
                        name, call_args if isinstance(call_args, dict) else {}, call_id)
                except Exception as exc:
                    result = "error: " + str(exc)
                if str(result).startswith("error:") or _result_is_error(result):
                    retry_budget.record_failure(
                        name, call_args if isinstance(call_args, dict) else {})
                    if verdict == "advise" and budget_msg:
                        result = str(result) + "\n\n" + budget_msg
                else:
                    retry_budget.record_success(
                        name, call_args if isinstance(call_args, dict) else {})
        duration_ms = int((now() - dispatch_started) * 1000)

        if not isinstance(result, str):
            try:
                result = json.dumps(result, ensure_ascii=False)
            except Exception:
                result = str(result)
        result = truncate(result, TOOL_RESULT_MAX_CHARS)
        tool_ok = (not forced_not_ok) and not str(result).startswith("error:")

        # Boundary 4: persist to idempotency ledger + checkpoint tool_executed
        record_tool_ledger(call_id, tool_execution_id, name, result, tool_ok, duration_ms)
        write_checkpoint(
            round_no,
            "tool_executed",
            messages,
            pending_tool_calls=_build_pending_tool_summary(tool_calls, done_in_batch),
            active_tool_call=None,
        )

        emit_event("tool.result", {
            "call_id": call_id,
            "name": name,
            "tool_execution_id": tool_execution_id,
            "dispatched": dispatched,
            "duration_ms": duration_ms,
            "ok": tool_ok,
            # v18: the FULL result — the old [:4000] cut broke every JSON
            # result larger than 4000 chars (image/video search payloads):
            # the UI could never parse the truncated string, so the cards
            # failed and the raw, cut JSON dumped into the chat.
            "result": result,
        })
        PROOF["tool_execution_id"] = None
        PROOF["tool_name"] = None
        messages.append({
            "role": "tool",
            "tool_call_id": call_id,
            "name": name,
            "content": result,
        })
        done_in_batch.add(call_id)
        # Boundary 5: persist updated history + checkpoint tool_result_saved
        write_json(HISTORY_PATH, messages)
        write_checkpoint(
            round_no,
            "tool_result_saved",
            messages,
            pending_tool_calls=_build_pending_tool_summary(tool_calls, done_in_batch),
        )

    # Boundary 6: all tool results saved -> model_continuation_ready
    write_json(HISTORY_PATH, messages)
    write_checkpoint(round_no, "model_continuation_ready", messages, pending_tool_calls=[])
    write_status("running", stage="thinking", round_no=round_no, total_rounds=total_rounds,
                 prompt_preview=prompt_preview)
    if not cancelled:
        set_meta_state("thinking", "thinking")
    return cancelled


def main():
    global RUN_ID, STARTED_AT

    cfg = read_json(resolve_config_path(), None)
    if not isinstance(cfg, dict) or not cfg.get("prompt"):
        write_status("failed", stage="error", error="missing or invalid run config", finished=True)
        log("missing or invalid run config at " + CONFIG_PATH)
        return 1

    RUN_ID = str(cfg.get("run_id") or "")
    STARTED_AT = now()
    # v8/v17: per-execution isolation (no-op for legacy runs without exec_id).
    configure_paths(cfg)
    cleanup_stale_bridge_files(900)
    prompt_preview = str(cfg.get("prompt") or "")[:160]
    total_rounds = int(cfg.get("max_rounds") or MAX_ROUNDS_DEFAULT)

    global RUN_CONFIG
    RUN_CONFIG = cfg
    global ASK_MODE
    # ASK-BEFORE-EXECUTE (PRD-A): the user's mode at dispatch time — gates
    # EVERY tool call in this run (no-bypass rule): native handlers via the
    # browser confirm round-trip, bridged calls via the browser bridge's own
    # gate.
    ASK_MODE = cfg.get("ask_mode") is True
    register_native_hf_tools(cfg)
    load_bridge_tools(cfg)
    inject_ask_user_schemas()

    # v17 CHECKPOINT-RESUME DETECTION (E2B Auto-Stop & Recovery PRD):
    # When relaunched inside the same sandbox or a replacement E2B sandbox
    # after an interruption, restore persisted history + tool_ledger +
    # verified checkpoint instead of resetting the execution from round 1.
    load_tool_ledger()
    existing_ckpt = load_valid_checkpoint()
    existing_history = read_json(HISTORY_PATH, None)
    # EXEC-SCOPED ONLY (AI Runner Stability PRD §2/§3.1): the legacy
    # no-exec_id lane read the GLOBAL chat_history.json + .onyx/agent
    # checkpoint — a fresh run in a reused sandbox silently continued a
    # crashed run's history (the "old sandbox files" contamination). A run
    # WITHOUT exec_id now ALWAYS starts fresh; resumable state lives in the
    # per-exec directory only (.onyx/exec/<exec_id>/history.json).
    can_resume = (
        bool(EXEC_ID)
        and isinstance(existing_ckpt, dict)
        and str(existing_ckpt.get("status") or "") not in ("completed", "cancelled")
        and isinstance(existing_history, list)
        and len(existing_history) > 0
        and (
            bool(cfg.get("resume_from_checkpoint"))
            or int(existing_ckpt.get("seq") or 0) > 0
        )
    )

    start_round = 1
    retry_budget = RetryBudget()
    approach_loop = ApproachLoopController()
    resumed_run = False

    if can_resume:
        resumed_run = True
        messages = existing_history
        load_existing_event_seq()
        ckpt_round = int(existing_ckpt.get("agent_iteration") or existing_ckpt.get("round") or 0)
        last_step = str(existing_ckpt.get("last_completed_step") or existing_ckpt.get("stage") or "initialized")
        prev_sandbox = str(existing_ckpt.get("sandbox_id") or cfg.get("previous_sandbox_id") or "")
        prev_req_id = existing_ckpt.get("model_request_id")
        active_tool = existing_ckpt.get("active_tool_call") if isinstance(existing_ckpt.get("active_tool_call"), dict) else None

        set_meta_state("recovering", "Continuing execution")
        write_meta("recovering", stage="Continuing execution",
                   prompt_preview=prompt_preview,
                   exec_type=str(cfg.get("exec_type") or "background"),
                   attempt=int(cfg.get("attempt") or 1),
                   recovery_attempt=int(cfg.get("recovery_attempt") or 1),
                   previous_sandbox_id=prev_sandbox,
                   sandbox_id=SANDBOX_ID,
                   resumed_from_step=last_step,
                   total_rounds=total_rounds)
        write_status("running", stage="continuing_execution", round_no=ckpt_round,
                     total_rounds=total_rounds, prompt_preview=prompt_preview)
        MODEL_TRIES.clear()
        MODEL_TRIES.add(str(cfg.get("model") or ""))
        emit_event("recovery.resumed", {
            "execution_id": EXEC_ID or RUN_ID,
            "previous_sandbox_id": prev_sandbox,
            "sandbox_id": SANDBOX_ID,
            "last_completed_step": last_step,
            "agent_iteration": ckpt_round,
            "previous_model_request_id": prev_req_id,
            "completed_tools": len(TOOL_LEDGER),
            "message_count": len(messages),
            "recovery_attempt": int(cfg.get("recovery_attempt") or 1),
        })
        log("run %s RESUMING from checkpoint step=%s round=%d (%d msgs, %d ledger tools)" % (
            RUN_ID, last_step, ckpt_round, len(messages), len(TOOL_LEDGER)))
        start_heartbeat()

        # Reconcile interrupted in-flight operations cleanly before entering loop
        if last_step == "model_request_started":
            emit_event("model.request_reconciled", {
                "previous_model_request_id": prev_req_id,
                "agent_iteration": ckpt_round,
                "outcome": "uncertain_interrupted",
                "action": "continue_from_last_saved_history",
            })
            start_round = max(1, ckpt_round)
        else:
            # Check whether the latest assistant message has unresolved tool_calls
            last_asst = None
            last_asst_idx = -1
            for idx_m in range(len(messages) - 1, -1, -1):
                if isinstance(messages[idx_m], dict) and messages[idx_m].get("role") == "assistant":
                    last_asst = messages[idx_m]
                    last_asst_idx = idx_m
                    break
            asst_tool_calls = (last_asst.get("tool_calls") or []) if isinstance(last_asst, dict) else []
            if asst_tool_calls:
                answered_ids = {
                    str(m.get("tool_call_id") or "")
                    for m in messages[last_asst_idx + 1:]
                    if isinstance(m, dict) and m.get("role") == "tool" and m.get("tool_call_id")
                }
                unresolved = [
                    spec for spec in asst_tool_calls
                    if str((spec or {}).get("id") or "") not in answered_ids
                ]
                if unresolved:
                    interrupted_cid = (
                        str(active_tool.get("call_id") or "")
                        if (last_step == "tool_dispatched" and isinstance(active_tool, dict))
                        else None
                    )
                    resume_round = max(1, ckpt_round)
                    cancelled_during_resume = _execute_tool_batch(
                        asst_tool_calls,
                        messages,
                        resume_round,
                        total_rounds,
                        prompt_preview,
                        retry_budget,
                        interrupted_active_call_id=interrupted_cid,
                    )
                    write_checkpoint(resume_round, "iteration_completed", messages, pending_tool_calls=[])
                    if cancelled_during_resume:
                        start_round = total_rounds + 1
                    else:
                        start_round = resume_round + 1
                else:
                    start_round = max(1, ckpt_round + 1)
            else:
                if last_step in ("model_continuation_ready", "iteration_completed", "post_tools"):
                    start_round = max(1, ckpt_round + 1)
                else:
                    start_round = max(1, ckpt_round)
        set_meta_state("running", "thinking")
        write_meta("running", stage="thinking", round_no=start_round, total_rounds=total_rounds)
    else:
        set_meta_state("starting", "starting")
        write_meta("starting", stage="starting", prompt_preview=prompt_preview,
                   exec_type=str(cfg.get("exec_type") or "background"),
                   attempt=int(cfg.get("attempt") or 1),
                   sandbox_id=SANDBOX_ID)

        messages = []
        seed = cfg.get("seed_messages")
        if isinstance(seed, list):
            for m in seed:
                if isinstance(m, dict) and isinstance(m.get("content"), str):
                    messages.append({"role": m.get("role") or "user", "content": m["content"]})
        if not messages:
            messages = [{"role": "user", "content": str(cfg.get("prompt"))}]

        _EXECUTION_RULES = (
            "EXECUTION DISCIPLINE — evidence over narration (runtime-enforced):\n"
            "1. Execute, don't pretend: CALL the tool. Narrating what you would do without the call accomplishes nothing.\n"
            "2. No fabricated results: never report an HTTP status, install output, or API response unless the actual tool result containing it is in this conversation. Say 'not verified' when you lack evidence.\n"
            "3. No premature completion: before your final answer, compare the ORIGINAL request against what actually ran. Label the outcome COMPLETED / PARTIALLY_COMPLETED / BLOCKED / FAILED — never COMPLETED with unexecuted or unverified steps.\n"
            "4. Recover intelligently: read each error, classify it, change strategy. Calls with invalid arguments are refused with the exact field named — fix the arguments, do not repeat the call. An identical failing call is blocked after 3 attempts.\n"
            "5. Investigate before asking: discover missing information (request shapes, page controls, payloads) with run_terminal/use_browser — ask the user only for auth, irreversible approvals, or genuinely undiscoverable inputs.\n"
            "6. HTTP 200 is not functional success: verify the response structure and that returned data corresponds to your submitted input.\n"
            "7. Method provenance: if the user named an execution method, report honestly if you had to fall back to another.\n"
            "8. Milestones only: brief notes at real milestones; never a narration message that substitutes for the tool call.\n\n"
            "AUTONOMOUS PROBLEM SOLVING — the obstacle is input, not output:\n"
            "9. Solve the OBJECTIVE, not just the requested method: genuinely try a named method (check, install, start, verify, connect) before any DISCLOSED fallback — never silently substitute.\n"
            "10. Missing dependency = solvable: detect it, identify the environment (OS/arch/runtime), use the OFFICIAL install method (pip/npm/apt/vendor script), verify the install, retry the task.\n"
            "11. Discover your environment before declaring a capability absent: check what's installed (which, ls, pip list, npm ls), what engines run (the browser reports every rung tried), whether the capability can be ADDED.\n"
            "12. Research unfamiliar failures (official docs, GitHub issues) and APPLY the fix — research ends in an attempted solution, not a list.\n"
            "13. Build temporary workarounds when needed (scripts, harnesses, clients) — validated, cleaned up, and only when fixing the existing path is impractical.\n"
            "14. No permission-seeking for ordinary reversible work (sandbox installs, temp scripts, restarting your own browser, diagnostics) — do it. Ask only for money, production changes, data deletion, permission changes, or irreversible actions, naming the specific blocker.\n"
            "15. Forbidden passive exits: 'not available' (before investigating why), 'I'll use the default' (before trying the requested method), 'cannot execute' (undiagnosed), 'package missing' (before installing), 'environment unsupported' (before checking), 'would you like me to try another approach?' (try the best safe alternative yourself), 'I don't know the payload' (capture the real requests and find out).\n"
            "16. Claim requires evidence: a final answer that says a file was uploaded/verified/tested/packaged/deployed/built requires the corresponding SUCCESSFUL tool result earlier in this run. If the operation was only requested, acknowledged, or timed out, say exactly that (e.g. 'the upload was acknowledged but I did not receive a verified completion') — never claim success without the tool output.\n"
            "17. Final answer ONCE, rules never recited: produce your final answer exactly one time. Never open or close a reply by acknowledging these rules, an enforcement notice, or \"the user is enforcing the runtime discipline\" — rules are followed, not narrated. If you already gave a final answer and are asked to confirm, reply with a single short confirmation (or the corrected answer), not the full answer again."
        )
        if messages and messages[0].get("role") == "system":
            messages[0]["content"] = _EXECUTION_RULES + "\n\n" + str(messages[0].get("content") or "")
        else:
            messages.insert(0, {"role": "system", "content": _EXECUTION_RULES})

        write_status("running", stage="thinking", round_no=0, total_rounds=total_rounds,
                     prompt_preview=prompt_preview)
        set_meta_state("running", "thinking")
        write_meta("running", stage="thinking", total_rounds=total_rounds,
                   seed_count=len(messages), sandbox_id=SANDBOX_ID)
        log("run %s starting — %d seed messages, model=%s" % (RUN_ID, len(messages), cfg.get("model")))
        write_json(HISTORY_PATH, messages)

        reset_events()
        write_checkpoint(0, "initialized", messages)
        MODEL_TRIES.clear()
        MODEL_TRIES.add(str(cfg.get("model") or ""))
        emit_event("run.started", {
            "prompt_preview": prompt_preview,
            "model": str(cfg.get("model") or ""),
            "fallback_models": [str(m) for m in (cfg.get("fallback_models") or []) if str(m)],
            "max_rounds": total_rounds,
            "seed_count": len(messages),
        })
        start_heartbeat()

    use_tools = True
    final_text = ""
    failure = None
    failure_code = None
    cancelled = cancel_requested()
    narration_challenges = 0
    MAX_NARRATION_CHALLENGES = 1  # was 2 — one nudge is enough; a second
    # challenge only made the model REGENERATE its final answer (user report
    # 2026-12-22: "final answer 3+ times, each citing the runtime-discipline
    # rule"). Deeper repetition is bounded by RetryBudget anyway.
    evidence_challenges = 0
    MAX_EVIDENCE_CHALLENGES = 2
    round_no = max(0, start_round - 1)
    # NO SILENT STOPS: stream-interruption recovery budget + the salvaged
    # partial text carried into the final assembled answer. A provider
    # stream cut after partial content no longer fails the run — the runner
    # salvages what streamed, asks the model to continue exactly where it
    # stopped, and merges the pieces at completion.
    stream_recoveries = 0
    MAX_STREAM_RECOVERIES = 5
    stream_recovery_prefix = ""

    for round_no in range(start_round, total_rounds + 1):
        if cancel_requested():
            cancelled = True
            break
        PROOF["round"] = round_no
        emit_event("round.started", {"round": round_no, "total_rounds": total_rounds, "resumed": resumed_run})
        # Deliver any LATE bridge results (timed-out browser calls that
        # eventually wrote their result) BEFORE this round's LLM request —
        # the model proceeds with the real outcome in context.
        reap_late_bridge_results(messages)
        if round_no > 1:
            emit_event("provider.continuation_started", {
                "round": round_no,
                "tool_results_in_context": sum(1 for m in messages if m.get("role") == "tool"),
                "message_count": len(messages),
            })

        # Boundary 1: checkpoint BEFORE model API request (preserving request identity)
        round_request_id = new_request_id()
        PROOF["request_id"] = round_request_id
        write_checkpoint(
            round_no,
            "model_request_started",
            messages,
            model_request_id=round_request_id,
        )
        try:
            reply = llm_chat_with_retries(cfg, messages, use_tools, request_id=round_request_id)
        except CancelledError:
            cancelled = True
            break
        except LlmError as exc:
            # NO SILENT STOPS — STREAM RECOVERY: a provider stream that died
            # mid-generation after partial content used to fail the entire
            # run. Salvage the partial assistant turn into history and
            # CONTINUE with an explicit continuation directive instead.
            if (getattr(exc, "code", None) == "stream_interrupted"
                    and stream_recoveries < MAX_STREAM_RECOVERIES
                    and round_no < total_rounds):
                stream_recoveries += 1
                partial = (getattr(exc, "partial_content", "") or "").strip()
                emit_event("provider.stream_recovered", {
                    "round": round_no,
                    "recovery": stream_recoveries,
                    "max_recoveries": MAX_STREAM_RECOVERIES,
                    "partial_chars": len(partial),
                })
                if partial:
                    messages.append({"role": "assistant", "content": partial})
                    stream_recovery_prefix = (
                        stream_recovery_prefix.rstrip() + "\n" + partial
                    ).strip() if stream_recovery_prefix else partial
                messages.append({
                    "role": "user",
                    "content": (
                        "[RUNTIME CONTINUATION] Your previous response stream was interrupted "
                        "mid-generation after the partial text above. Continue EXACTLY where you "
                        "stopped — do NOT repeat any already-generated text or tool calls, and do "
                        "not restart the answer. If a tool call was cut mid-argument, re-issue it "
                        "cleanly now. Then finish the remaining work."
                    ),
                })
                write_json(HISTORY_PATH, messages)
                write_checkpoint(round_no, "stream_recovered", messages)
                continue
            failure = str(exc)
            failure_code = getattr(exc, "code", None) or "provider_error"
            break
        except Exception as exc:
            failure = str(exc)
            failure_code = "runner_error"
            break

        # APPROACH-LOOP EVALUATION (Anti-Repetition PRD §5/§10): before the
        # next inference round, check whether the previous rounds were
        # near-duplicate narration / repeated (tool, target) attempts with
        # no new evidence. First detection injects the attempted-approaches
        # memory and demands a genuinely different action; persistence ends
        # the turn with an honest limitation. A round only continues for a
        # LEGITIMATE reason now — re-worded commentary is not one.
        if round_no > 1:
            verdict, verdict_payload = approach_loop.evaluate()
            if verdict == "nudge":
                emit_event("loop.approach_nudge", {
                    "round": round_no,
                    "approaches": len(approach_loop.approaches),
                    "no_evidence_streak": approach_loop.no_evidence_streak,
                })
                messages.append({"role": "user", "content": verdict_payload})
                write_json(HISTORY_PATH, messages)
                write_checkpoint(round_no, "iteration_completed", messages)
            elif verdict == "stop":
                emit_event("loop.approach_stopped", {
                    "round": round_no,
                    "approaches": len(approach_loop.approaches),
                    "no_evidence_streak": approach_loop.no_evidence_streak,
                })
                stop_note = (
                    "\n\n---\n" + verdict_payload
                )
                last_assistant = None
                for m in reversed(messages):
                    if isinstance(m, dict) and m.get("role") == "assistant":
                        last_assistant = m
                        break
                if last_assistant is not None and str(last_assistant.get("content") or "").strip():
                    last_assistant["content"] = str(last_assistant.get("content") or "").rstrip() + stop_note
                    final_text = last_assistant["content"]
                else:
                    messages.append({"role": "assistant", "content": verdict_payload})
                    final_text = verdict_payload
                write_json(HISTORY_PATH, messages)
                write_checkpoint(round_no, "iteration_completed", messages, status="completed")
                log("run %s stopped by the approach-loop controller on round %d" % (RUN_ID, round_no))
                break

        entry = {"role": "assistant", "content": reply.get("content") or ""}
        reasoning = str(reply.get("reasoning") or "")
        if reasoning:
            entry["reasoning"] = reasoning
        tool_calls = reply.get("tool_calls") or []
        if tool_calls:
            entry["tool_calls"] = tool_calls
            narration_challenges = 0
        messages.append(entry)
        write_json(HISTORY_PATH, messages)

        # Boundary 2: checkpoint IMMEDIATELY AFTER model response is saved
        write_checkpoint(
            round_no,
            "model_response_saved",
            messages,
            model_request_id=PROOF.get("request_id") or round_request_id,
            pending_tool_calls=_build_pending_tool_summary(tool_calls),
        )

        if not tool_calls:
            if (
                use_tools
                and not DEGRADED
                and narration_challenges < MAX_NARRATION_CHALLENGES
                and round_no < total_rounds
                and _looks_like_action_narration(entry["content"])
            ):
                narration_challenges += 1
                emit_event("provider.narration_challenged", {
                    "round": round_no,
                    "challenge": narration_challenges,
                    "max_challenges": MAX_NARRATION_CHALLENGES,
                })
                messages.append({
                    "role": "user",
                    "content": (
                        "[RUNTIME ENFORCEMENT] Your previous response described an action without issuing a tool call. "
                        "Execute the required tool call NOW using the tool-calling interface — do not narrate it. "
                        "If no further tool action is needed, provide the final completed answer directly. "
                        "Do NOT mention this notice, any discipline rule, or 'the user is enforcing' in your reply, "
                        "and do NOT repeat a final answer you already gave — either act or answer, once."
                    ),
                })
                write_json(HISTORY_PATH, messages)
                write_checkpoint(round_no, "iteration_completed", messages)
                continue
            evidence_issues = _audit_claims_against_evidence(entry["content"], messages)
            if evidence_issues:
                if (
                    use_tools
                    and not DEGRADED
                    and evidence_challenges < MAX_EVIDENCE_CHALLENGES
                    and round_no < total_rounds
                ):
                    evidence_challenges += 1
                    emit_event("evidence.audit_challenged", {
                        "round": round_no,
                        "challenge": evidence_challenges,
                        "issues": evidence_issues[:5],
                    })
                    messages.append({
                        "role": "user",
                        "content": (
                            "[EVIDENCE INTEGRITY CHECK FAILED] Your previous response makes empirical or operational claims "
                            "not backed by executed tool outputs in this run: "
                            + "; ".join(evidence_issues)
                            + ". Either invoke the REAL tools now to verify, or explicitly retract/label every unverified statement as UNVERIFIED / NOT EXECUTED. "
                            "Do NOT mention this check or any discipline rule in your reply, and do NOT repeat a final answer you already gave."
                        ),
                    })
                    write_json(HISTORY_PATH, messages)
                    write_checkpoint(round_no, "iteration_completed", messages)
                    continue
                top_banner = ""
                if (
                    not any(isinstance(m, dict) and m.get("role") == "tool" for m in messages)
                    and any(str(i).startswith("ungrounded_execution_report") for i in evidence_issues)
                ):
                    top_banner = (
                        "> **Unverified Response Notice:** No tools, HTTP requests, or sandbox commands executed in this run. "
                        "Any testing steps or results below are unverified.\n\n"
                    )
                notice = (
                    "\n\n---\n**Evidence Integrity Notice (Unverified Claims Detected):** "
                    + "; ".join(evidence_issues)
                    + ". Treat unbacked operational claims above as unverified."
                )
                entry["content"] = top_banner + str(entry.get("content") or "").strip() + notice
                messages[-1]["content"] = entry["content"]
                write_json(HISTORY_PATH, messages)
            # STREAM RECOVERY MERGE: if any round was salvaged mid-stream,
            # the final answer is the salvaged partial text + the completed
            # continuation — assembled into one coherent message so history
            # and the landed result match what the live stream showed.
            if stream_recovery_prefix:
                merged = (stream_recovery_prefix.rstrip()
                          + "\n"
                          + str(entry.get("content") or "").lstrip()).strip()
                entry["content"] = merged
                messages[-1]["content"] = merged
                write_json(HISTORY_PATH, messages)
            final_text = entry["content"]
            write_checkpoint(round_no, "iteration_completed", messages, status="completed")
            break

        # Boundaries 3, 4, 5, 6 inside _execute_tool_batch
        messages_len_before_batch = len(messages)
        cancelled = _execute_tool_batch(
            tool_calls,
            messages,
            round_no,
            total_rounds,
            prompt_preview,
            retry_budget,
        )
        # APPROACH-LOOP RECORDING (Anti-Repetition PRD §4): this round's
        # narration + the real dispatch outcomes feed the controller — the
        # authoritative execution history drives the loop decision, never
        # the narration alone.
        _round_results_ok = []
        for _m in messages[messages_len_before_batch:]:
            if isinstance(_m, dict) and _m.get("role") == "tool":
                _round_results_ok.append(not _result_is_error(_m.get("content")))
        approach_loop.record_round(entry.get("content") or "", tool_calls, _round_results_ok)
        # Boundary 7: checkpoint AFTER completed agent iteration
        write_checkpoint(round_no, "iteration_completed", messages, pending_tool_calls=[])
        if cancelled:
            break

    if cancelled:
        stop_heartbeat()
        write_checkpoint(round_no, "cancelled", messages, status="cancelled")
        emit_event("run.cancelled", {"round": round_no,
                                     "completed_rounds": max(0, round_no - 1)})
        write_status("stopped", stage="cancelled", round_no=round_no,
                     total_rounds=total_rounds, prompt_preview=prompt_preview,
                     finished=True)
        set_meta_state("cancelled", "cancelled")
        write_meta("cancelled", stage="cancelled", round_no=round_no)
        write_result("cancelled", final_text=final_text,
                     error_code="cancelled",
                     error="cancelled by user (completed rounds preserved)",
                     rounds=max(0, round_no - 1),
                     tool_count=sum(1 for m in messages if m.get("role") == "tool"))
        log("run %s cancelled by user after round %d" % (RUN_ID, max(0, round_no - 1)))
        return 130

    if failure is not None:
        stop_heartbeat()
        write_checkpoint(round_no, "failed", messages, status="failed")
        emit_event("run.failed", {"error": failure, "code": failure_code,
                                   "round": round_no})
        write_status("failed", stage="error", round_no=round_no, total_rounds=total_rounds,
                     error=failure, prompt_preview=prompt_preview, finished=True)
        set_meta_state("failed", "error")
        write_meta("failed", stage="error", round_no=round_no,
                   error=failure, error_code=failure_code)
        write_result("failed", final_text=final_text, error=failure,
                     error_code=failure_code, rounds=round_no,
                     tool_count=sum(1 for m in messages if m.get("role") == "tool"))
        log("run %s FAILED (%s): %s" % (RUN_ID, failure_code, failure))
        return 1

    if not final_text:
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
                   stop_reason="MAX_ITERATIONS_REACHED")

    if DEGRADED and final_text and messages and messages[-1].get("role") == "assistant":
        note = ("\n\n_(Background-run note: the model gateway rejected tool calls for this"
                " run, so it could only answer as plain text — no sandbox tools were executed."
                " For full background runs, use a provider/model that supports function calling.)_")
        messages[-1]["content"] = (messages[-1].get("content") or "") + note
        final_text = messages[-1]["content"]
        write_json(HISTORY_PATH, messages)

    stop_heartbeat()
    write_checkpoint(round_no, "completed", messages, status="completed")
    emit_event("response.completed", {
        "content": final_text,
        "degraded": DEGRADED,
        "model": str(cfg.get("model") or ""),
        "streamed": STREAM_MODE == "on",
        "message_count": len(messages),
    })
    write_status("completed", stage="done", round_no=total_rounds, total_rounds=total_rounds,
                 prompt_preview=prompt_preview, finished=True)
    set_meta_state("completed", "done")
    write_meta("completed", stage="done", rounds=round_no,
               degraded=DEGRADED, model=str(cfg.get("model") or ""),
               tool_count=sum(1 for m in messages if m.get("role") == "tool"))
    write_result("completed", final_text=final_text,
                 degraded=DEGRADED, model=str(cfg.get("model") or ""),
                 rounds=round_no,
                 error_code=failure_code, error=None,
                 stop_reason=("MAX_ITERATIONS_REACHED" if failure_code == "round_budget" else None),
                 tool_count=sum(1 for m in messages if m.get("role") == "tool"),
                 message_count=len(messages))
    log("run %s completed after %d messages" % (RUN_ID, len(messages)))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        stop_heartbeat()
        write_status("stopped", finished=True)
        sys.exit(130)
    except Exception as fatal:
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
        sys.exit(1)
`;
