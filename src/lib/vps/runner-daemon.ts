/**
 * THE VPS RUNNER DAEMON — the process that lives on the user's VPS
 * (Multi-Runner PRD §4/§5/§6).
 *
 * Deployed verbatim by the backend provisioner over SSH (see
 * src/lib/vps/provisioner.ts). Constraints that shaped this file:
 *   • STDLIB-ONLY Node.js ≥ 18 (no npm install on the VPS — the daemon
 *     must boot on any clean Linux box the moment Node exists).
 *   • Binds 127.0.0.1 ONLY — it is reachable exclusively through the
 *     backend's SSH tunnel; no new public network surface.
 *   • Every request authenticates with the per-install Bearer token
 *     (ONYX_RUNNER_TOKEN, generated at provisioning, stored 0600).
 *   • The daemon OWNS job state (job.json); workers OWN events.jsonl /
 *     context.jsonl / result.json. Workers are child processes — their
 *     exit status drives state transitions, so no file-based liveness
 *     guessing while the daemon is up.
 *   • Survives independently of the browser AND of the SSH connection:
 *     systemd (or the supervisor wrapper) restarts it after crashes and
 *     reboots; the boot-time recovery scan then resumes recoverable jobs
 *     from their context checkpoints without re-running completed tools.
 *
 * This is embedded as a string asset (proven pattern: the E2B
 * HEADLESS_RUNNER_PY) so the Next.js build always ships it.
 */

export const RUNNER_DAEMON_VERSION = "1.0.0";

export const RUNNER_DAEMON_JS = String.raw`
/* Onyx Agent — VPS Runner Daemon (auto-deployed, stdlib-only Node >= 18) */
"use strict";

var http = require("http");
var fs = require("fs");
var path = require("path");
var os = require("os");
var crypto = require("crypto");
var { spawn } = require("child_process");

var VERSION = "__VERSION__";
var HOME = process.env.HOME || os.homedir() || "/root";
var RUNNER_HOME = process.env.ONYX_RUNNER_HOME || path.join(HOME, ".onyx-runner");
var PORT = parseInt(process.env.ONYX_RUNNER_PORT || "41729", 10);
var TOKEN = process.env.ONYX_RUNNER_TOKEN || "";
var MAX_CONCURRENT_JOBS = parseInt(process.env.ONYX_RUNNER_MAX_JOBS || "3", 10);
var MAX_RECOVERY_ATTEMPTS = 3;
var JOBS_DIR = path.join(RUNNER_HOME, "jobs");
var WORKSPACES_DIR = path.join(RUNNER_HOME, "workspaces");
var SELF = path.join(RUNNER_HOME, "daemon.js");
var WORKER = path.join(RUNNER_HOME, "agent-worker.js");
var SUPERVISED = process.env.ONYX_RUNNER_SUPERVISED === "1";
var STARTED_AT = Date.now();

function log() {
  var args = Array.prototype.slice.call(arguments);
  args.unshift("[onyx-runner " + new Date().toISOString() + "]");
  console.log.apply(console, args);
}

function ensureDir(p) {
  try { fs.mkdirSync(p, { recursive: true }); return true; } catch (e) { return false; }
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch (e) { return null; }
}

function writeJsonAtomic(p, obj) {
  var tmp = p + ".tmp-" + Math.random().toString(36).slice(2, 8);
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, p);
}

function nowTs() { return Date.now(); }

function json(res, code, obj) {
  var body = JSON.stringify(obj);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

/* ── JOB REGISTRY ────────────────────────────────────────────────────────
 * In-memory map over the durable job dirs. job.json is the DAEMON's
 * exclusive property (atomic writes); the worker owns events.jsonl,
 * context.jsonl and result.json.                                              */

var jobs = new Map(); // id -> { id, dir, meta, child, eventsOffset, watchers }

function jobDir(id) { return path.join(JOBS_DIR, id); }

function sanitizeJobRecord(meta) {
  return {
    id: meta.id,
    chatId: meta.chatId,
    conversationId: meta.conversationId,
    status: meta.status,
    currentTask: meta.currentTask || null,
    startedAt: meta.startedAt,
    updatedAt: meta.updatedAt,
    finishedAt: meta.finishedAt || null,
    workspaceDir: meta.workspaceDir,
    runnerAlive: !!meta.runnerAlive,
    rounds: meta.rounds || 0,
    toolCount: meta.toolCount || 0,
    error: meta.error || null,
  };
}

function loadJob(id) {
  if (jobs.has(id)) return jobs.get(id);
  var dir = jobDir(id);
  var meta = readJson(path.join(dir, "job.json"));
  if (!meta || meta.id !== id) return null;
  var entry = { id: id, dir: dir, meta: meta, child: null, watchers: [] };
  jobs.set(id, entry);
  return entry;
}

function patchMeta(entry, patch) {
  Object.assign(entry.meta, patch, { updatedAt: nowTs() });
  try { writeJsonAtomic(path.join(entry.dir, "job.json"), entry.meta); } catch (e) {
    log("job " + entry.id + ": meta write failed:", e.message);
  }
  notifyWatchers(entry);
}

function lastEventSeq(entry) {
  // events.jsonl is append-only; cheap tail scan for the last "i".
  try {
    var p = path.join(entry.dir, "events.jsonl");
    if (!fs.existsSync(p)) return 0;
    var fd = fs.openSync(p, "r");
    var size = fs.fstatSync(fd).size;
    var readFrom = Math.max(0, size - 65536);
    var buf = Buffer.alloc(size - readFrom);
    fs.readSync(fd, buf, 0, buf.length, readFrom);
    fs.closeSync(fd);
    var lines = buf.toString("utf8").split("\n").filter(function (l) { return l.trim(); });
    for (var k = lines.length - 1; k >= 0; k--) {
      try {
        var ev = JSON.parse(lines[k]);
        if (typeof ev.i === "number") return ev.i;
      } catch (e) { /* skip partial line */ }
    }
  } catch (e) { /* no events yet */ }
  return 0;
}

function notifyWatchers(entry) {
  entry.watchers.slice().forEach(function (w) { w(); });
}

function jobTerminal(meta) {
  return meta.status === "completed" || meta.status === "failed" || meta.status === "cancelled";
}

/* ── WORKER SPAWNING ────────────────────────────────────────────────────
 * The worker is spawned detached from the HTTP request but as a CHILD of
 * the daemon (so the exit code drives the state transition). stdin is
 * /dev/null, output goes to runner.log inside the job dir.                  */

function spawnWorker(entry, resume) {
  var logFile = path.join(entry.dir, "runner.log");
  var out = fs.openSync(logFile, "a");
  var child = spawn(process.execPath, [WORKER, entry.dir].concat(resume ? ["--resume"] : []), {
    stdio: ["ignore", out, out],
    env: Object.assign({}, process.env, {
      ONYX_RUNNER_JOB: entry.id,
      ONYX_RUNNER_HOME: RUNNER_HOME,
    }),
    detached: false,
  });
  fs.closeSync(out);
  entry.child = child;
  patchMeta(entry, { status: resume ? "recovering" : "running", runnerAlive: true, pid: child.pid });
  log("job " + entry.id + " worker spawned pid=" + child.pid + (resume ? " (recovery)" : ""));

  child.on("exit", function (code, signal) {
    entry.child = null;
    var meta = entry.meta;
    if (jobTerminal(meta)) {
      // cancelled via API — state already terminal.
    } else if (code === 0) {
      var result = readJson(path.join(entry.dir, "result.json"));
      patchMeta(entry, {
        status: "completed",
        runnerAlive: false,
        finishedAt: nowTs(),
        rounds: (result && result.rounds) || meta.rounds || 0,
        toolCount: (result && result.toolCount) || meta.toolCount || 0,
      });
    } else {
      // Non-zero exit: cancelled (143/SIGTERM) vs real failure.
      var cancelled = signal === "SIGTERM" || signal === "SIGKILL" || code === 143;
      var res = readJson(path.join(entry.dir, "result.json"));
      patchMeta(entry, {
        status: cancelled ? "cancelled" : "failed",
        runnerAlive: false,
        finishedAt: nowTs(),
        error: cancelled
          ? "Cancelled by user"
          : ((res && res.error) || ("Worker exited with code " + code)),
      });
    }
    log("job " + entry.id + " worker exited code=" + code + " signal=" + signal +
      " status=" + entry.meta.status);
    entry.watchers.slice().forEach(function (w) { w(); });
  });
}

/* ── SSE EVENT TAILING ────────────────────────────────────────────────────
 * The daemon tails the worker's append-only events.jsonl and pushes every
 * new line to the connected watcher. Watchers also fire on state
 * transitions so the stream can close on terminal.                          */

function startWatcher(entry, send, close) {
  var offset = 0;
  var eventsPath = path.join(entry.dir, "events.jsonl");
  var closed = false;
  var drained = false;

  function readNew() {
    if (closed) return;
    try {
      if (fs.existsSync(eventsPath)) {
        var size = fs.statSync(eventsPath).size;
        if (size > offset) {
          var fd = fs.openSync(eventsPath, "r");
          var len = size - offset;
          var buf = Buffer.alloc(len);
          fs.readSync(fd, buf, 0, len, offset);
          fs.closeSync(fd);
          offset = size;
          var chunk = buf.toString("utf8");
          // Handle a trailing partial line: only complete lines ship now.
          var lines = chunk.split("\n");
          var partial = lines.pop();
          if (partial && partial.trim()) {
            // rare mid-write catch: re-seek to the partial start
            offset -= Buffer.byteLength(partial, "utf8");
          }
          lines.forEach(function (line) {
            if (!line.trim()) return;
            send(line);
          });
        }
      }
    } catch (e) { /* transient read error — next tick retries */ }
    if (jobTerminal(entry.meta)) {
      if (!drained) {
        drained = true;
        // one final drain pass, then close
        setTimeout(function () {
          if (closed) return;
          close({
            status: entry.meta.status,
            error: entry.meta.error || null,
          });
        }, 250);
      }
    }
  }

  var watcher = function () { readNew(); };
  entry.watchers.push(watcher);
  var timer = setInterval(readNew, 200);
  readNew();

  return function stop() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    var ix = entry.watchers.indexOf(watcher);
    if (ix >= 0) entry.watchers.splice(ix, 1);
  };
}

/* ── ORPHAN SWEEP ──────────────────────────────────────────────────────────
 * A worker that SURVIVED a daemon crash was re-adopted by pid — but the
 * new daemon has no child handle, so the exit event never fires. The sweep
 * polls those pids and transitions their state from result.json (the
 * worker always writes it before exiting).                                */

var sweepTimer = setInterval(function sweep() {
  jobs.forEach(function (entry) {
    var meta = entry.meta;
    if (jobTerminal(meta) || entry.child) return;
    if (!meta.pid || !meta.runnerAlive) return;
    var alive = false;
    try { process.kill(meta.pid, 0); alive = true; } catch (e) { alive = false; }
    if (alive) return;
    var result = readJson(path.join(entry.dir, "result.json"));
    if (result && result.status === "completed") {
      patchMeta(entry, {
        status: "completed",
        runnerAlive: false,
        finishedAt: nowTs(),
        rounds: result.rounds || meta.rounds || 0,
        toolCount: result.toolCount || meta.toolCount || 0,
      });
    } else if (result && result.status === "cancelled") {
      patchMeta(entry, {
        status: "cancelled",
        runnerAlive: false,
        finishedAt: nowTs(),
        error: "Cancelled by user",
      });
    } else {
      patchMeta(entry, {
        status: "failed",
        runnerAlive: false,
        finishedAt: nowTs(),
        error: (result && result.error) || "Worker exited unexpectedly",
      });
    }
    log("orphan sweep transitioned job " + entry.id + " -> " + entry.meta.status);
  });
}, 5000);
sweepTimer.unref();

/* ── RECOVERY (PRD §9 — runner crash / VPS reboot) ────────────────────────
 * On boot: every job dir whose status is non-terminal and has no live
 * child becomes a candidate. Jobs WITH a context checkpoint and attempts
 * left respawn with --resume (the worker replays completed rounds and
 * never re-runs completed tool calls); jobs without a checkpoint get an
 * accurate failure status. Duplicate execution is impossible: a live pid
 * (checked via kill(pid,0)) means the daemon restarted while a worker
 * survived it — those are re-adopted, not respawned.                          */

function recoveryScan() {
  var ids = [];
  try { ids = fs.readdirSync(JOBS_DIR); } catch (e) { return; }
  var resumed = 0;
  ids.forEach(function (id) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return;
    var entry = loadJob(id);
    if (!entry) return;
    var meta = entry.meta;
    if (jobTerminal(meta)) return;
    // Re-adopt a worker that survived a daemon restart.
    if (meta.pid && process.kill(meta.pid, 0)) {
      patchMeta(entry, { runnerAlive: true });
      return;
    }
    var hasContext = fs.existsSync(path.join(entry.dir, "context.jsonl"));
    var attempts = (meta.recoveryAttempts || 0);
    if (hasContext && attempts < MAX_RECOVERY_ATTEMPTS) {
      patchMeta(entry, { status: "recovering", recoveryAttempts: attempts + 1, runnerAlive: false });
      spawnWorker(entry, true);
      resumed++;
    } else {
      patchMeta(entry, {
        status: "failed",
        runnerAlive: false,
        finishedAt: nowTs(),
        error: hasContext
          ? "Recovery attempts exhausted"
          : "Runner restarted before any checkpoint — unrecoverable",
      });
    }
  });
  if (resumed > 0) log("recovery scan resumed " + resumed + " job(s)");
}

/* ── RESOURCE STATS (PRD §10 — dashboard monitoring) ────────────────────── */

var lastCpu = null;
function sampleCpu() {
  try {
    var lines = fs.readFileSync("/proc/stat", "utf8").split("\n");
    var cpu = lines[0].trim().split(/\s+/).slice(1).map(Number);
    var total = cpu.reduce(function (a, b) { return a + b; }, 0);
    var idle = cpu[3] + (cpu[4] || 0);
    var sample = { total: total, idle: idle };
    var pct = 0;
    if (lastCpu) {
      var dTotal = total - lastCpu.total;
      var dIdle = idle - lastCpu.idle;
      pct = dTotal > 0 ? Math.max(0, Math.min(100, (1 - dIdle / dTotal) * 100)) : 0;
    }
    lastCpu = sample;
    return Math.round(pct * 10) / 10;
  } catch (e) { return 0; }
}
sampleCpu(); // prime the delta

function stats() {
  var memTotal = 0, memAvailable = 0, cores = os.cpus().length;
  try {
    var m = fs.readFileSync("/proc/meminfo", "utf8");
    var mt = /MemTotal:\s+(\d+)/.exec(m);
    var ma = /MemAvailable:\s+(\d+)/.exec(m);
    if (mt) memTotal = Math.round(parseInt(mt[1], 10) / 1024);
    if (ma) memAvailable = Math.round(parseInt(ma[1], 10) / 1024);
  } catch (e) { /* non-Linux procfs */ }
  var diskTotal = 0, diskUsed = 0;
  try {
    var df = "";
    try {
      df = require("child_process").execSync("df -k " + JSON.stringify(RUNNER_HOME))
        .toString();
    } catch (e2) { df = ""; }
    var line = df.split("\n")[1] || "";
    var parts = line.trim().split(/\s+/);
    if (parts.length >= 4) {
      diskTotal = Math.round((parseInt(parts[1], 10) / 1024 / 1024) * 10) / 10;
      diskUsed = Math.round((parseInt(parts[2], 10) / 1024 / 1024) * 10) / 10;
    }
  } catch (e) { /* df unavailable */ }
  var load1 = 0;
  try { load1 = Math.round(os.loadavg()[0] * 100) / 100; } catch (e) {}
  return {
    cpuPercent: sampleCpu(),
    memTotalMb: memTotal,
    memUsedMb: memTotal > 0 ? Math.max(0, memTotal - memAvailable) : 0,
    diskTotalGb: diskTotal,
    diskUsedGb: diskUsed,
    loadAvg1: load1,
    cores: cores,
    uptimeSeconds: Math.round(process.uptime()),
    sampleTs: nowTs(),
  };
}

/* ── HTTP SERVER (127.0.0.1 + bearer token only) ─────────────────────────── */

function authorized(req) {
  if (!TOKEN) return false;
  var h = req.headers["authorization"] || "";
  return h === "Bearer " + TOKEN;
}

function readBody(req, cb) {
  var chunks = [];
  var size = 0;
  req.on("data", function (c) {
    size += c.length;
    if (size > 8 * 1024 * 1024) { req.destroy(); return; }
    chunks.push(c);
  });
  req.on("end", function () {
    var raw = Buffer.concat(chunks).toString("utf8");
    if (!raw) return cb({});
    try { cb(JSON.parse(raw)); } catch (e) { cb(null); }
  });
}

function jobCounts() {
  var c = { running: 0, queued: 0, completed: 0, failed: 0 };
  jobs.forEach(function (entry) {
    var s = entry.meta.status;
    if (s === "running" || s === "recovering" || s === "starting") c.running++;
    else if (s === "queued") c.queued++;
    else if (s === "completed") c.completed++;
    else if (s === "failed") c.failed++;
  });
  return c;
}

var server = http.createServer(function (req, res) {
  var url = new URL(req.url, "http://127.0.0.1");
  var p = url.pathname;

  if (!authorized(req)) {
    return json(res, 401, { ok: false, error: "Unauthorized" });
  }

  if (req.method === "GET" && (p === "/health" || p === "/")) {
    return json(res, 200, {
      ok: true,
      version: VERSION,
      uptimeSeconds: Math.round(process.uptime()),
      startedAt: STARTED_AT,
      supervised: SUPERVISED,
      jobs: jobCounts(),
    });
  }

  if (req.method === "GET" && p === "/stats") {
    return json(res, 200, { ok: true, resources: stats() });
  }

  if (req.method === "POST" && p === "/jobs") {
    return readBody(req, function (cfg) {
      if (!cfg || !cfg.chatId || !cfg.conversationId || typeof cfg.prompt !== "string") {
        return json(res, 400, { ok: false, error: "Invalid job config" });
      }
      var running = 0;
      jobs.forEach(function (e) {
        var s = e.meta.status;
        if (s === "running" || s === "recovering" || s === "starting" || s === "queued") running++;
      });
      var id = cfg.jobId && /^[A-Za-z0-9_-]{4,64}$/.test(cfg.jobId)
        ? cfg.jobId
        : "job_" + crypto.randomBytes(8).toString("hex");
      if (fs.existsSync(jobDir(id))) {
        return json(res, 409, { ok: false, error: "Job id already exists" });
      }
      // Persistent per-chat workspace (PRD §8) — same dir across jobs.
      var wsDir = path.join(WORKSPACES_DIR, String(cfg.chatId).replace(/[^A-Za-z0-9._-]/g, "_"));
      ensureDir(wsDir);
      ensureDir(jobDir(id));
      var meta = {
        id: id,
        chatId: String(cfg.chatId),
        conversationId: String(cfg.conversationId),
        status: "queued",
        currentTask: "Queued",
        startedAt: nowTs(),
        updatedAt: nowTs(),
        workspaceDir: wsDir,
        runnerAlive: false,
        rounds: 0,
        toolCount: 0,
        recoveryAttempts: 0,
      };
      // run.json mirrors the E2B pattern: chmod 600, carries the provider
      // config the worker needs (it never leaves the VPS). The daemon
      // injects the persistent per-chat workspace dir (PRD §8).
      try {
        var cfgOut = Object.assign({}, cfg, { workspaceDir: wsDir });
        fs.writeFileSync(path.join(jobDir(id), "run.json"), JSON.stringify(cfgOut, null, 2), {
          mode: 0o600,
        });
      } catch (e) {
        return json(res, 500, { ok: false, error: "Failed to persist job config" });
      }
      writeJsonAtomic(path.join(jobDir(id), "job.json"), meta);
      var entry = { id: id, dir: jobDir(id), meta: meta, child: null, watchers: [] };
      jobs.set(id, entry);

      if (running >= MAX_CONCURRENT_JOBS) {
        patchMeta(entry, { status: "queued", currentTask: "Queued (capacity)" });
        var qtimer = setInterval(function () {
          var live = 0;
          jobs.forEach(function (e) {
            var s = e.meta.status;
            if (s === "running" || s === "recovering" || s === "starting" || s === "queued") live++;
          });
          if (live > MAX_CONCURRENT_JOBS) return;
          clearInterval(qtimer);
          if (!jobTerminal(entry.meta) && !entry.child) {
            spawnWorker(entry, false);
          }
        }, 3000);
        return json(res, 202, { ok: true, jobId: id, status: "queued" });
      }
      spawnWorker(entry, false);
      return json(res, 201, { ok: true, jobId: id, status: entry.meta.status });
    });
  }

  var m = /^\/jobs\/([A-Za-z0-9_-]+)(\/[a-z]+)?$/.exec(p);
  if (!m) return json(res, 404, { ok: false, error: "Not found" });
  var entry = loadJob(m[1]);
  if (!entry) return json(res, 404, { ok: false, error: "Unknown job" });
  var sub = m[2] || "";

  if (req.method === "GET" && sub === "" ) {
    var rec = sanitizeJobRecord(entry.meta);
    if (jobTerminal(entry.meta)) {
      var result = readJson(path.join(entry.dir, "result.json"));
      if (result) rec.result = { content: result.content || "", usage: result.usage || null };
    }
    return json(res, 200, { ok: true, job: rec });
  }

  if (req.method === "GET" && sub === "/events") {
    var after = parseInt(url.searchParams.get("after") || "0", 10) || 0;
    var events = [];
    try {
      var lines = fs.readFileSync(path.join(entry.dir, "events.jsonl"), "utf8")
        .split("\n").filter(function (l) { return l.trim(); });
      for (var i = 0; i < lines.length; i++) {
        try {
          var ev = JSON.parse(lines[i]);
          if (ev.i > after) events.push(ev);
        } catch (e) { /* skip malformed */ }
      }
    } catch (e) { /* no events yet */ }
    return json(res, 200, { ok: true, events: events, lastSeq: lastEventSeq(entry) });
  }

  if (req.method === "GET" && sub === "/stream") {
    var afterS = parseInt(url.searchParams.get("after") || "0", 10) || 0;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");

    // Replay the missed tail first (PRD §7 — event replay by sequence id).
    try {
      var linesR = fs.readFileSync(path.join(entry.dir, "events.jsonl"), "utf8")
        .split("\n").filter(function (l) { return l.trim(); });
      linesR.forEach(function (line) {
        try {
          var ev = JSON.parse(line);
          if (ev.i > afterS) res.write("data: " + line + "\n\n");
        } catch (e) { /* skip */ }
      });
    } catch (e) { /* no events yet */ }

    if (jobTerminal(entry.meta)) {
      res.write("data: " + JSON.stringify({ type: "done", status: entry.meta.status }) + "\n\n");
      return res.end();
    }

    var stop = startWatcher(
      entry,
      function (line) {
        res.write("data: " + line + "\n\n");
      },
      function (terminal) {
        res.write("data: " + JSON.stringify({
          type: "done",
          status: terminal.status,
          error: terminal.error,
        }) + "\n\n");
        res.end();
      }
    );
    var hb = setInterval(function () {
      try { res.write(": hb\n\n"); } catch (e) { /* closed */ }
    }, 15000);
    req.on("close", function () {
      stop();
      clearInterval(hb);
    });
    return;
  }

  if (req.method === "POST" && sub === "/cancel") {
    if (jobTerminal(entry.meta)) {
      return json(res, 200, { ok: true, status: entry.meta.status });
    }
    if (entry.child) {
      try { entry.child.kill("SIGTERM"); } catch (e) { /* already dead */ }
      patchMeta(entry, { status: "cancelled", currentTask: "Cancelled", runnerAlive: false, finishedAt: nowTs() });
      // grace: force-kill if the worker ignores SIGTERM
      var child = entry.child;
      setTimeout(function () {
        try { if (child.exitCode === null) child.kill("SIGKILL"); } catch (e) {}
      }, 5000);
      return json(res, 200, { ok: true, status: "cancelled" });
    }
    // Re-adopted orphan (survived a daemon restart): kill by pid.
    if (entry.meta.pid) {
      try { process.kill(entry.meta.pid, "SIGTERM"); } catch (e) { /* gone */ }
    }
    patchMeta(entry, { status: "cancelled", currentTask: "Cancelled", runnerAlive: false, finishedAt: nowTs() });
    return json(res, 200, { ok: true, status: "cancelled" });
  }

  return json(res, 404, { ok: false, error: "Not found" });
});

ensureDir(JOBS_DIR);
ensureDir(WORKSPACES_DIR);
if (!TOKEN) {
  console.error("[onyx-runner] FATAL: ONYX_RUNNER_TOKEN is required");
  process.exit(1);
}

server.listen(PORT, "127.0.0.1", function () {
  log("daemon v" + VERSION + " listening on 127.0.0.1:" + PORT +
    " (supervised=" + SUPERVISED + ")");
  recoveryScan();
});

process.on("SIGTERM", function () {
  // Systemd stop / supervisor shutdown — jobs stay recoverable on next boot.
  jobs.forEach(function (entry) {
    if (!jobTerminal(entry.meta) && !entry.meta.runnerAlive) {
      // queued-but-never-spawned jobs must not rot as "queued" forever
      patchMeta(entry, { status: "failed", error: "Runner stopped before start" });
    }
  });
  log("SIGTERM — shutting down");
  server.close(function () { process.exit(0); });
  setTimeout(function () { process.exit(0); }, 1500).unref();
});
process.on("uncaughtException", function (err) {
  log("UNCAUGHT", err && err.stack ? err.stack : String(err));
});
process.on("unhandledRejection", function (err) {
  log("UNHANDLED", err && err.stack ? err.stack : String(err));
});
`.replace("__VERSION__", RUNNER_DAEMON_VERSION);
