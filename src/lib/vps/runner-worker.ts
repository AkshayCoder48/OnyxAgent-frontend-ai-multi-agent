/**
 * THE VPS AGENT WORKER — executes ONE job's agent loop on the user's VPS
 * (Multi-Runner PRD §5/§7/§8).
 *
 * Spawned by the daemon as a child process with the job dir as argv[1].
 * stdlib-only Node ≥ 18. Its ONLY outputs are files inside the job dir:
 *   • events.jsonl — append-only, E2B-vocabulary stream events
 *     ({i, type, ts, data}); `i` is the 1-based replay cursor. The frontend
 *     maps them through the SAME mapper the E2B lane uses, so a VPS turn
 *     renders exactly like a foreground one (thinking blocks, streamed tool
 *     args, live text).
 *   • context.jsonl — after EVERY completed round: the durable checkpoint
 *     (completed assistant turns + tool results). Crash recovery resumes
 *     from here — completed tool calls are NEVER re-run.
 *   • result.json  — terminal record {status, content, usage, rounds,
 *     toolCount, error?}.
 *   • status.json  — tiny heartbeat the daemon can read cheaply
 *     ({task, rounds, toolCount}).
 *
 * Real streaming (PRD §7): provider tool-call deltas are forwarded as
 * tool.delta events WHILE the model generates them (args streamed live),
 * and text/reasoning deltas as response.delta / reasoning.delta.
 */

export const RUNNER_WORKER_JS = String.raw`
/* Onyx Agent — VPS runner agent worker (stdlib-only Node >= 18) */
"use strict";

var fs = require("fs");
var path = require("path");
var crypto = require("crypto");
var { spawn } = require("child_process");

var JOB_DIR = process.argv[2] || "";
var RESUME = process.argv.includes("--resume");
var JOB = JSON.parse(fs.readFileSync(path.join(JOB_DIR, "run.json"), "utf8"));
var WS = JOB.workspaceDir || path.join(JOB_DIR, "workspace");
var EVENTS = path.join(JOB_DIR, "events.jsonl");
var CONTEXT = path.join(JOB_DIR, "context.jsonl");
var RESULT = path.join(JOB_DIR, "result.json");
var STATUS = path.join(JOB_DIR, "status.json");
var MAX_ROUNDS = JOB.maxRounds || 400;
var REQ_TIMEOUT_MS = 300000; // 5 min per provider round
var TOOL_TIMEOUT_MS = 300000; // 5 min per tool
var RUNNING = true;

/* ── event log (append-only, sequence numbers) ─────────────────────────── */

var lastSeq = 0;
try {
  var tail = fs.readFileSync(EVENTS, "utf8").trim().split("\n").filter(Boolean);
  for (var t = tail.length - 1; t >= 0; t--) {
    var last = JSON.parse(tail[t]);
    if (typeof last.i === "number") { lastSeq = last.i; break; }
  }
} catch (e) { lastSeq = 0; }

function emit(type, data) {
  if (!RUNNING) return;
  lastSeq += 1;
  var line = JSON.stringify({ i: lastSeq, type: type, ts: Date.now(), data: data || null });
  try { fs.appendFileSync(EVENTS, line + "\n"); } catch (e) { /* best-effort */ }
}

function writeStatus(patch) {
  try {
    var cur = {};
    try { cur = JSON.parse(fs.readFileSync(STATUS, "utf8")); } catch (e) {}
    fs.writeFileSync(STATUS, JSON.stringify(Object.assign(cur, patch)));
  } catch (e) { /* best-effort */ }
}

function finish(status, payload) {
  RUNNING = false;
  try {
    fs.writeFileSync(RESULT, JSON.stringify(Object.assign(
      { status: status, rounds: rounds, toolCount: toolCount, usage: usage },
      payload || {}
    ), null, 2));
  } catch (e) { /* best-effort */ }
  process.exit(status === "failed" ? 1 : 0);
}

process.on("SIGTERM", function () {
  // Cooperative cancel (PRD §6): the daemon already marked the job
  // cancelled; record it and leave the context checkpoint intact.
  emit("run.cancelled", { reason: "user_cancel" });
  finish("cancelled", { content: "" });
});
process.on("uncaughtException", function (err) {
  emit("run.failed", { error: String((err && err.stack) || err) });
  finish("failed", { error: String((err && err.message) || err) });
});

/* ── workspace jail (PRD §8 — persistent per-chat workspace) ───────────── */

function wsPath(p) {
  var abs = path.resolve(WS, String(p || ""));
  var root = path.resolve(WS);
  if (abs !== root && abs.indexOf(root + path.sep) !== 0) {
    throw new Error("Path escapes the workspace: " + p);
  }
  return abs;
}

function ensureWs() {
  try { fs.mkdirSync(WS, { recursive: true }); } catch (e) {}
}

/* ── ONYX.md (PRD §8 — existing ONYX.md loading on the runner) ────────── */

function loadOnyxMd() {
  var names = ["Onyx.md", "ONYX.md", "onyx.md"];
  for (var i = 0; i < names.length; i++) {
    try {
      var full = path.join(WS, names[i]);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        var txt = fs.readFileSync(full, "utf8").trim();
        if (txt) return txt;
      }
    } catch (e) { /* skip */ }
  }
  return "";
}

/* ── tools (native, local filesystem — jailed to the workspace) ─────────── */

function toolDef(name, description, params) {
  return { type: "function", function: { name: name, description: description, parameters: params } };
}

var TOOLS = [
  toolDef("run_terminal",
    "Run a bash command in the persistent workspace. Returns stdout, stderr and the exit code. Timeout in seconds (default 120, max 600).",
    { type: "object", properties: {
      command: { type: "string", description: "The bash command to execute" },
      cwd: { type: "string", description: "Working directory inside the workspace (optional)" },
      timeout: { type: "number", description: "Timeout seconds (default 120)" },
    }, required: ["command"] }),
  toolDef("read_file", "Read a text file from the workspace.",
    { type: "object", properties: { path: { type: "string" } }, required: ["path"] }),
  toolDef("write_file", "Create or overwrite a file with content (creates parent dirs).",
    { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] }),
  toolDef("edit_file", "Replace the FIRST occurrence of find with replace inside a file.",
    { type: "object", properties: { path: { type: "string" }, find: { type: "string" }, replace: { type: "string" } }, required: ["path", "find", "replace"] }),
  toolDef("delete_file", "Delete a file or directory (recursive) inside the workspace.",
    { type: "object", properties: { path: { type: "string" } }, required: ["path"] }),
  toolDef("list_folder", "List a workspace folder with file sizes.",
    { type: "object", properties: { path: { type: "string" } }, required: ["path"] }),
  toolDef("search_files", "Recursively search file NAMES and file CONTENTS for a query. Skips node_modules/.git.",
    { type: "object", properties: { query: { type: "string" }, maxResults: { type: "number" } }, required: ["query"] }),
  toolDef("move_file", "Move or rename a file/directory inside the workspace.",
    { type: "object", properties: { from: { type: "string" }, to: { type: "string" } }, required: ["from", "to"] }),
  toolDef("web_fetch", "Fetch a URL and return readable text (HTML stripped, 12k chars).",
    { type: "object", properties: { url: { type: "string" } }, required: ["url"] }),
  toolDef("web_search", "Search the web (DuckDuckGo) and return the top results with titles, urls and snippets.",
    { type: "object", properties: { query: { type: "string" }, limit: { type: "number" } }, required: ["query"] }),
  toolDef("image_search", "Search the web for images (DuckDuckGo). Returns image titles, thumbnails and full-res urls.",
    { type: "object", properties: { query: { type: "string" }, limit: { type: "number" } }, required: ["query"] }),
  toolDef("current_datetime", "Current date and time (UTC + ISO).",
    { type: "object", properties: {} }),
  toolDef("manage_todo", "Create or update the task todo list shown to the user. Pass the full list each time.",
    { type: "object", properties: {
      todos: { type: "array", items: { type: "object", properties: {
        content: { type: "string" }, status: { type: "string", enum: ["pending", "in_progress", "completed"] },
      }, required: ["content", "status"] } },
    }, required: ["todos"] }),
];

function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }

function runTool(name, args) {
  return new Promise(function (resolve) {
    var done = false;
    var timer = setTimeout(function () {
      if (!done) { done = true; resolve({ success: false, error: "Tool timed out after " + TOOL_TIMEOUT_MS + "ms" }); }
    }, TOOL_TIMEOUT_MS);
    var finishTool = function (out) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(out);
    };
    try {
      switch (name) {
        case "run_terminal": {
          var cwd = args.cwd ? wsPath(args.cwd) : WS;
          var tSec = clamp(parseInt(args.timeout || "120", 10) || 120, 5, 600);
          var child = spawn("bash", ["-lc", String(args.command || "")], {
            cwd: cwd,
            env: Object.assign({}, process.env, { HOME: process.env.HOME || "/root", ONYX_WS: WS }),
          });
          var out = "";
          child.stdout.on("data", function (d) { if (out.length < 100000) out += d.toString(); });
          child.stderr.on("data", function (d) { if (out.length < 100000) out += d.toString(); });
          child.on("error", function (err) { finishTool({ success: false, error: String(err.message) }); });
          child.on("close", function (code) {
            finishTool({ success: code === 0, output: out, error: code === 0 ? undefined : ("exit code " + code) });
          });
          return;
        }
        case "read_file": {
          var txt = fs.readFileSync(wsPath(args.path), "utf8");
          if (txt.length > 200000) txt = txt.slice(0, 200000) + "\n… (truncated)";
          finishTool({ success: true, output: txt });
          return;
        }
        case "write_file": {
          var wp = wsPath(args.path);
          fs.mkdirSync(path.dirname(wp), { recursive: true });
          fs.writeFileSync(wp, String(args.content ?? ""));
          finishTool({ success: true, output: "wrote " + args.path + " (" + String(args.content ?? "").length + " chars)" });
          return;
        }
        case "edit_file": {
          var ep = wsPath(args.path);
          var src = fs.readFileSync(ep, "utf8");
          var find = String(args.find ?? "");
          var ix = src.indexOf(find);
          if (ix < 0) { finishTool({ success: false, error: "find text not present in " + args.path }); return; }
          var updated = src.slice(0, ix) + String(args.replace ?? "") + src.slice(ix + find.length);
          fs.writeFileSync(ep, updated);
          finishTool({ success: true, output: "edited " + args.path });
          return;
        }
        case "delete_file": {
          var dp = wsPath(args.path);
          fs.rmSync(dp, { recursive: true, force: true });
          finishTool({ success: true, output: "deleted " + args.path });
          return;
        }
        case "list_folder": {
          var lp = wsPath(args.path);
          var entries = fs.readdirSync(lp, { withFileTypes: true }).map(function (de) {
            var full = path.join(lp, de.name);
            var st = fs.statSync(full);
            return (de.isDirectory() ? "DIR  " : "FILE ") + de.name + " (" + st.size + "B)";
          });
          finishTool({ success: true, output: entries.join("\n") || "(empty)" });
          return;
        }
        case "search_files": {
          var q = String(args.query || "").toLowerCase();
          var maxR = clamp(parseInt(args.maxResults || "40", 10) || 40, 1, 200);
          var hits = [];
          var skip = { node_modules: 1, ".git": 1, ".onyx-runner": 1 };
          (function walk(dir, depth) {
            if (hits.length >= maxR || depth > 8) return;
            var names = [];
            try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
            names.forEach(function (de) {
              if (hits.length >= maxR) return;
              var full = path.join(dir, de.name);
              if (de.isDirectory()) {
                if (!skip[de.name]) walk(full, depth + 1);
                return;
              }
              if (de.name.toLowerCase().indexOf(q) >= 0) {
                hits.push(path.relative(WS, full));
                return;
              }
              try {
                if (de.name.length < 2 || fs.statSync(full).size > 512000) return;
                if (/\.(png|jpe?g|gif|webp|zip|tar|gz|mp4|mp3|pdf|woff2?|ttf|so|dylib|exe)$/i.test(de.name)) return;
                var body = fs.readFileSync(full, "utf8").slice(0, 200000).toLowerCase();
                var at = body.indexOf(q);
                if (at >= 0) hits.push(path.relative(WS, full) + ":" + Math.max(1, body.slice(0, at).split("\n").length));
              } catch (e) { /* binary/unreadable */ }
            });
          })(WS, 0);
          finishTool({ success: true, output: hits.join("\n") || "(no matches)" });
          return;
        }
        case "move_file": {
          var mvFrom = wsPath(args.from), mvTo = wsPath(args.to);
          fs.mkdirSync(path.dirname(mvTo), { recursive: true });
          fs.renameSync(mvFrom, mvTo);
          finishTool({ success: true, output: "moved " + args.from + " -> " + args.to });
          return;
        }
        case "web_fetch": {
          fetchCtrl(String(args.url || ""), 30000).then(function (text) {
            finishTool({ success: true, output: text.slice(0, 12000) });
          }).catch(function (err) { finishTool({ success: false, error: String(err.message || err) }); });
          return;
        }
        case "web_search": {
          ddgSearch(String(args.query || ""), clamp(parseInt(args.limit || "6", 10) || 6, 1, 10), false)
            .then(function (out) { finishTool(out); })
            .catch(function (err) { finishTool({ success: false, error: String(err.message || err) }); });
          return;
        }
        case "image_search": {
          ddgSearch(String(args.query || ""), clamp(parseInt(args.limit || "6", 10) || 6, 1, 10), true)
            .then(function (out) { finishTool(out); })
            .catch(function (err) { finishTool({ success: false, error: String(err.message || err) }); });
          return;
        }
        case "current_datetime": {
          var now = new Date();
          finishTool({ success: true, output: now.toISOString() + " (UTC)" });
          return;
        }
        case "manage_todo": {
          var todos = Array.isArray(args.todos) ? args.todos : [];
          emit("todo_event", { event_type: "updated", todo: todos[todos.length - 1] || null, all_todos: todos });
          writeStatus({ task: "updating todos" });
          finishTool({ success: true, output: "todo list updated (" + todos.length + " items)" });
          return;
        }
        default: {
          // UNKNOWN TOOL (Unified Execution PRD §5): a bare "not registered"
          // made the model retry name variations for whole rounds. Return a
          // STRUCTURED corrective payload — the exact active tool names + the
          // never-invent rule — so the model self-corrects in ONE round.
          // Never fatal: the loop continues with a valid alternative.
          var activeNames = TOOLS.map(function (t) { return t.function.name; });
          finishTool({
            success: false,
            error: "Tool '" + name + "' does not exist in this execution. NEVER invent or predict tool names — call ONLY tools from your ACTIVE tool definitions for this turn.",
            code: "UNKNOWN_TOOL",
            tool: name,
            active_tools: activeNames,
            next_step: "Pick the closest REAL tool from active_tools and call it with valid arguments."
          });
        }
      }
    } catch (err) {
      finishTool({ success: false, error: String((err && err.message) || err) });
    }
  });
}

/* ── HTTP helpers (fetch with abort + timeout) ──────────────────────────── */

function fetchCtrl(url, timeoutMs, opts) {
  var ctrl = new AbortController();
  var t = setTimeout(function () { ctrl.abort(); }, timeoutMs);
  return fetch(url, Object.assign({ signal: ctrl.signal }, opts || {})).finally(function () {
    clearTimeout(t);
  });
}

function htmlToText(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function ddgSearch(query, limit, images) {
  var url = "https://html.duckduckgo.com/html/?q=" + encodeURIComponent(query);
  if (images) url = "https://duckduckgo.com/?q=" + encodeURIComponent(query) + "&iax=images&ia=images";
  return fetchCtrl(url, 20000, {
    headers: {
      "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36",
      "Accept": "text/html",
    },
  }).then(function (r) { return r.text(); }).then(function (html) {
    var results = [];
    if (images) {
      var re = /<img[^>]+src="([^"]+)"[^>]*>/g, m2;
      var titleRe = /<img[^>]+alt="([^"]*)"/;
      while ((m2 = re.exec(html)) !== null && results.length < limit) {
        var alt = titleRe.exec(m2[0]);
        var src = m2[1];
        if (src.indexOf("duckduckgo.com") < 0) continue;
        results.push({ title: alt ? alt[1] : "image", thumbnail: src, url: src });
      }
      return { success: results.length > 0, output: results };
    }
    var blocks = html.split('class="result');
    for (var b = 1; b < blocks.length && results.length < limit; b++) {
      var href = /href="([^"]+)"/.exec(blocks[b]);
      var title = /class="result__a"[^>]*>([\s\S]*?)<\/a>/.exec(blocks[b]);
      var snip = /class="result__snippet"[^>]*>([\s\S]*?)<\/a>/.exec(blocks[b]);
      if (!href) continue;
      var link = href[1];
      var uddg = /uddg=([^&]+)/.exec(link);
      if (uddg) {
        try { link = decodeURIComponent(uddg[1]); } catch (e) { /* keep raw */ }
      }
      results.push({
        title: title ? htmlToText(title[1]) : "(untitled)",
        url: link,
        snippet: snip ? htmlToText(snip[1]).slice(0, 300) : "",
      });
    }
    return { success: results.length > 0, output: results };
  });
}

/* ── OpenAI-compatible streaming chat completions ──────────────────────────
 * Streams text + reasoning + tool-call ARGUMENT deltas live (PRD §7).
 * Handles multiple tool_calls entries per SSE chunk (the CLI bug).        */

function streamChatCompletion(cfg, messages, tools, models) {
  var modelIx = 0;
  function attempt() {
    var model = models[Math.min(modelIx, models.length - 1)];
    return doStream(cfg, messages, tools, model).catch(function (err) {
      var msg = String((err && err.message) || err);
      var retriable = /timeout|aborted|network|econn|502|503|504/i.test(msg);
      if (retriable && modelIx + 1 < models.length) {
        modelIx += 1;
        emit("provider.request_retry", { from: model, to: models[modelIx], reason: msg });
        return attempt();
      }
      throw err;
    });
  }
  return attempt();
}

function doStream(cfg, messages, tools, model) {
  return new Promise(function (resolve, reject) {
    var body = {
      model: model,
      messages: messages,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (tools && tools.length) body.tools = tools;
    if (typeof cfg.temperature === "number" && isFinite(cfg.temperature)) body.temperature = cfg.temperature;
    var headers = { "Content-Type": "application/json" };
    if (cfg.apiKey) headers.Authorization = "Bearer " + cfg.apiKey;

    var acc = { content: "", reasoning: "", toolCalls: {}, finishReason: null, usage: null };
    var sseBuf = "";

    function handleSseLine(line) {
      line = line.trim();
      if (!line || line.indexOf("data:") !== 0) return;
      var payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") return;
      var ev;
      try { ev = JSON.parse(payload); } catch (e) { return; }
      if (ev.usage) acc.usage = ev.usage;
      var choice = ev.choices && ev.choices[0];
      if (!choice) return;
      if (choice.finish_reason) acc.finishReason = choice.finish_reason;
      var delta = choice.delta || {};
      if (typeof delta.content === "string" && delta.content) {
        acc.content += delta.content;
        emit("response.delta", { text: delta.content });
      }
      var rtxt = (typeof delta.reasoning_content === "string" && delta.reasoning_content) ||
        (typeof delta.reasoning === "string" && delta.reasoning) || "";
      if (rtxt) {
        acc.reasoning += rtxt;
        emit("reasoning.delta", { text: rtxt });
      }
      if (Array.isArray(delta.tool_calls)) {
        delta.tool_calls.forEach(function (tc) {
          var idx = typeof tc.index === "number" ? tc.index : 0;
          var cur = acc.toolCalls[idx];
          if (!cur) {
            cur = acc.toolCalls[idx] = { id: "", name: "", arguments: "" };
          }
          if (tc.id && !cur.id) {
            cur.id = tc.id;
            emit("tool.preemit", {
              call_id: tc.id,
              name: (tc.function && tc.function.name) || "tool-" + idx,
              index: idx,
            });
          }
          if (tc.id) cur.id = cur.id || tc.id;
          if (tc.function) {
            if (tc.function.name) { cur.name += tc.function.name; }
            if (typeof tc.function.arguments === "string" && tc.function.arguments) {
              cur.arguments += tc.function.arguments;
              emit("tool.delta", {
                index: idx,
                call_id: cur.id || undefined,
                name: cur.name || undefined,
                arguments: tc.function.arguments,
              });
            }
          }
        });
      }
    }

    fetchCtrl(cfg.chatUrl, REQ_TIMEOUT_MS, { method: "POST", headers: headers, body: JSON.stringify(body) })
      .then(function (res) {
        if (!res.ok) {
          return res.text().catch(function () { return ""; }).then(function (txt) {
            var err = new Error("Provider HTTP " + res.status + (txt ? ": " + txt.slice(0, 300) : ""));
            err.status = res.status;
            throw err;
          });
        }
        if (!res.body || typeof res.body.getReader !== "function") {
          return res.text().then(function (raw) {
            raw.split("\n").forEach(handleSseLine);
          });
        }
        // TRUE incremental streaming: parse the SSE body chunk-by-chunk and
        // emit every delta the moment it arrives (PRD §7).
        var reader = res.body.getReader();
        var decoder = new (require("util").TextDecoder)("utf-8");
        function pump() {
          return reader.read().then(function (chunk) {
            if (chunk.done) {
              if (sseBuf.trim()) handleSseLine(sseBuf);
              return;
            }
            sseBuf += decoder.decode(chunk.value, { stream: true });
            var lines = sseBuf.split("\n");
            sseBuf = lines.pop() || "";
            lines.forEach(handleSseLine);
            return pump();
          });
        }
        return pump();
      })
      .then(function () { resolve(acc); })
      .catch(reject);
  });
}

/* ── the agent loop ─────────────────────────────────────────────────────── */

var rounds = 0;
var toolCount = 0;
var usage = null;

ensureWs();

var onyxMd = loadOnyxMd();
var systemPrompt = String(JOB.systemPrompt || "");
if (onyxMd) {
  systemPrompt = systemPrompt
    ? systemPrompt + "\n\n# ONYX.md (workspace instructions)\n\n" + onyxMd
    : "You are Onyx, an AI agent.\n\n# ONYX.md (workspace instructions)\n\n" + onyxMd;
}

// Seed the conversation: system + history + the user prompt. On RESUME the
// context checkpoint already holds everything up to the crash point — only
// the still-missing tail is appended.
var messages = [{ role: "system", content: systemPrompt }];

function parseContextCheckpoint() {
  var rows = [];
  try {
    var lines = fs.readFileSync(CONTEXT, "utf8").split("\n").filter(Boolean);
    lines.forEach(function (l) {
      try { rows.push(JSON.parse(l)); } catch (e) { /* skip */ }
    });
  } catch (e) { /* fresh */ }
  return rows;
}

var seeded = false;
if (RESUME) {
  var ctx = parseContextCheckpoint();
  ctx.forEach(function (m) {
    messages.push({ role: m.role, content: m.content || "", tool_calls: m.tool_calls, tool_call_id: m.tool_call_id });
    if (m.role === "user") seeded = true;
  });
  if (!ctx.some(function (m) { return m.role === "user" && m.content === JOB.prompt; })) {
    messages.push({ role: "user", content: JOB.prompt });
  }
} else {
  (JOB.history || []).forEach(function (h) {
    if (h && h.role && typeof h.content === "string" && h.content) {
      messages.push({ role: h.role === "user" ? "user" : h.role === "assistant" ? "assistant" : "system", content: h.content });
    }
  });
  messages.push({ role: "user", content: JOB.prompt });
}

emit("run.started", { model: JOB.model, resumed: RESUME });
writeStatus({ task: "starting", rounds: 0, toolCount: 0 });

var models = [JOB.model].concat(JOB.fallbackModels || []);

function checkpointRound(assistantMsg, toolResults) {
  var line = JSON.stringify({ role: "assistant", content: assistantMsg.content || "",
    reasoning: assistantMsg.reasoning || "", tool_calls: assistantMsg.tool_calls });
  try { fs.appendFileSync(CONTEXT, line + "\n"); } catch (e) { /* best-effort */ }
  (toolResults || []).forEach(function (tr) {
    var tl = JSON.stringify({ role: "tool", tool_call_id: tr.id, content: JSON.stringify(tr.result) });
    try { fs.appendFileSync(CONTEXT, tl + "\n"); } catch (e) { /* best-effort */ }
  });
}

function parseArgs(raw) {
  var s = String(raw || "").trim();
  if (!s) return {};
  try { return JSON.parse(s); } catch (e) { /* tolerant retry: repair common truncation */ }
  try { return JSON.parse(s.replace(/,\s*$/, "")); } catch (e) {}
  return { _raw: s };
}

function loop() {
  if (!RUNNING) return;
  if (rounds >= MAX_ROUNDS) {
    emit("run.failed", { error: "max rounds reached (" + MAX_ROUNDS + ")" });
    return finish("failed", { error: "max rounds reached" });
  }
  rounds += 1;
  emit("round.started", { round: rounds });
  writeStatus({ task: "thinking (round " + rounds + ")", rounds: rounds });

  streamChatCompletion(JOB, messages, TOOLS, models).then(function (acc) {
    if (!RUNNING) return;
    if (acc.usage) usage = acc.usage;
    // Stable index order — parallel calls with the SAME tool name keep
    // their own ids (the call_id mapping bug the CLI carried).
    var calls = Object.keys(acc.toolCalls).sort(function (a, b) { return a - b; })
      .map(function (k) { return acc.toolCalls[k]; })
      .filter(function (c) { return c.name; });

    var assistantMsg = { role: "assistant", content: acc.content, reasoning: acc.reasoning };
    if (calls.length > 0) {
      assistantMsg.tool_calls = calls.map(function (c) {
        return { id: c.id || ("call_" + crypto.randomBytes(6).toString("hex")), type: "function",
          function: { name: c.name, arguments: c.arguments || "{}" } };
      });
    }
    messages.push(assistantMsg);

    if (calls.length === 0) {
      // Final answer — land it.
      emit("run.completed", { content: acc.content, usage: acc.usage, rounds: rounds });
      writeStatus({ task: "completed", rounds: rounds });
      return finish("completed", { content: acc.content });
    }

    writeStatus({ task: "running tools (" + calls.length + ")", toolCount: toolCount + calls.length });

    // Tools execute in parallel (PRD §7 — parallel tool calls supported);
    // call ids come from the assistant message by index.
    Promise.all(calls.map(function (c, ix) {
      var callId = assistantMsg.tool_calls[ix].id;
      var args = parseArgs(c.arguments);
      emit("tool.started", { call_id: callId, name: c.name, args: args });
      toolCount += 1;
      return runTool(c.name, args).then(function (result) {
        emit("tool.result", {
          call_id: callId,
          result: JSON.stringify(result).slice(0, 60000),
          success: !!result.success,
        });
        return { id: callId, result: result };
      });
    })).then(function (results) {
      if (!RUNNING) return;
      checkpointRound(assistantMsg, results);
      results.forEach(function (tr) {
        messages.push({
          role: "tool",
          tool_call_id: tr.id,
          content: JSON.stringify(tr.result.output !== undefined ? tr.result.output : (tr.result.error || "done")),
        });
      });
      writeStatus({ task: "thinking (round " + (rounds + 1) + ")", toolCount: toolCount });
      loop();
    }).catch(function (err) {
      emit("run.failed", { error: String((err && err.message) || err) });
      finish("failed", { error: String((err && err.message) || err) });
    });
  }).catch(function (err) {
    var msg = String((err && err.message) || err);
    if (/aborted/i.test(msg) && !RUNNING) return; // cancelled
    emit("run.failed", { error: msg });
    finish("failed", { error: msg });
  });
}

loop();
`;
