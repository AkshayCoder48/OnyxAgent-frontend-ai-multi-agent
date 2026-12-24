// cloudflare/auth.ts
function constantTimeEqual(a, b) {
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i += 1) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}
async function signPayloadHex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function verifyWorkerAuth(request, env) {
  const secret = env.WORKER_AUTH_SECRET?.trim();
  if (!secret) return false;
  const authHeader = request.headers.get("authorization") ?? "";
  if (authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token && constantTimeEqual(token, secret)) {
      return true;
    }
  }
  const tsHeader = request.headers.get("x-onyx-timestamp") ?? "";
  const sigHeader = request.headers.get("x-onyx-signature") ?? "";
  if (tsHeader && sigHeader) {
    const ts = Number(tsHeader);
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 5 * 6e4) {
      return false;
    }
    const url = new URL(request.url);
    const expected = await signPayloadHex(secret, `${request.method.toUpperCase()}:${url.pathname}:${tsHeader}`);
    return constantTimeEqual(sigHeader, expected);
  }
  return false;
}
function redactSecrets(input, env) {
  let out = input;
  const secrets = [env.WORKER_AUTH_SECRET, env.HF_TOKEN].filter(
    (s) => typeof s === "string" && s.trim().length > 4
  );
  for (const s of secrets) {
    out = out.split(s.trim()).join("[REDACTED]");
  }
  return out;
}

// cloudflare/checkpoint-manager.ts
var jobKey = (jobId) => `job:${jobId}`;
var jobPayloadKey = (jobId) => `job_payload:${jobId}`;
var jobLockKey = (jobId) => `job_lock:${jobId}`;
var jobEventsKey = (jobId) => `job_events:${jobId}`;
var jobCancelKey = (jobId) => `job_cancel:${jobId}`;
var checkpointKey = (jobId, checkpointId) => `job_ckpt:${jobId}:${checkpointId}`;
var dedupKey = (jobId, msgId) => `job_dedup:${jobId}:${msgId}`;
async function saveCheckpoint(env, checkpoint) {
  await env.AGENT_STATE.put(
    checkpointKey(checkpoint.jobId, checkpoint.checkpointId),
    JSON.stringify(checkpoint),
    { expirationTtl: 60 * 60 * 24 * 14 }
  );
}
async function loadCheckpoint(env, jobId, checkpointId) {
  if (!checkpointId) return null;
  return env.AGENT_STATE.get(checkpointKey(jobId, checkpointId), "json");
}
async function acquireJobLock(env, jobId, owner, ttlSeconds = 120) {
  const existing = await env.AGENT_STATE.get(
    jobLockKey(jobId),
    "json"
  );
  const now = Date.now();
  if (existing && existing.owner !== owner && existing.expiresAt > now) {
    return false;
  }
  await env.AGENT_STATE.put(
    jobLockKey(jobId),
    JSON.stringify({ owner, expiresAt: now + ttlSeconds * 1e3 }),
    { expirationTtl: Math.max(60, ttlSeconds) }
  );
  const verified = await env.AGENT_STATE.get(jobLockKey(jobId), "json");
  return verified?.owner === owner;
}
async function releaseJobLock(env, jobId, owner) {
  const existing = await env.AGENT_STATE.get(jobLockKey(jobId), "json");
  if (existing && existing.owner === owner) {
    await env.AGENT_STATE.delete(jobLockKey(jobId));
  }
}
async function requestCancellation(env, jobId) {
  await env.AGENT_STATE.put(jobCancelKey(jobId), "1", { expirationTtl: 60 * 60 * 24 });
}
async function isCancellationRequested(env, jobId) {
  const v = await env.AGENT_STATE.get(jobCancelKey(jobId), "text");
  return v === "1";
}

// cloudflare/hf-sync.ts
var HF_BASE = "https://huggingface.co";
var DEFAULT_HF_REPO_NAME = "onyxagent-workspace";
var WORKSPACE_TTL_SECONDS = 60 * 60 * 24 * 30;
var wsIndexKey = (workspaceId) => `ws:idx:${workspaceId}`;
var wsFileKey = (workspaceId, relPath) => `ws:file:${workspaceId}:${relPath}`;
function normalizeRelPath(raw) {
  let cleaned = raw.trim();
  cleaned = cleaned.replace(/^\/home\/user\/+/, "");
  cleaned = cleaned.replace(/^\/home\/user$/, "");
  cleaned = cleaned.replace(/^\/+/, "");
  cleaned = cleaned.replace(/^\.\//, "");
  if (!cleaned || cleaned === ".") {
    throw new Error("Path is required");
  }
  if (cleaned.split("/").some((seg) => seg === ".." || seg === ".")) {
    throw new Error(`Invalid relative workspace path: ${raw}`);
  }
  return cleaned;
}
async function sha256Hex(content) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function encodeBase64Utf8(content) {
  const bytes = new TextEncoder().encode(content);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}
async function getWorkspaceIndex(env, workspaceId) {
  const existing = await env.AGENT_STATE.get(wsIndexKey(workspaceId), "json");
  if (existing) return existing;
  return {
    workspaceId,
    files: {},
    dirs: [],
    lastSnapshotId: null,
    updatedAt: Date.now()
  };
}
async function saveWorkspaceIndex(env, index) {
  index.updatedAt = Date.now();
  await env.AGENT_STATE.put(wsIndexKey(index.workspaceId), JSON.stringify(index), {
    expirationTtl: WORKSPACE_TTL_SECONDS
  });
}
async function readWorkspaceFile(env, workspaceId, relPath) {
  const norm = normalizeRelPath(relPath);
  return env.AGENT_STATE.get(wsFileKey(workspaceId, norm), "text");
}
async function writeWorkspaceFile(env, workspaceId, relPath, content) {
  const norm = normalizeRelPath(relPath);
  const sha = await sha256Hex(content);
  const size = new TextEncoder().encode(content).byteLength;
  const index = await getWorkspaceIndex(env, workspaceId);
  index.files[norm] = {
    path: norm,
    size,
    updatedAt: Date.now(),
    sha256: sha
  };
  await Promise.all([
    env.AGENT_STATE.put(wsFileKey(workspaceId, norm), content, {
      expirationTtl: WORKSPACE_TTL_SECONDS
    }),
    saveWorkspaceIndex(env, index)
  ]);
  return { path: norm, size, sha256: sha };
}
async function deleteWorkspaceFile(env, workspaceId, relPath) {
  const norm = normalizeRelPath(relPath);
  const index = await getWorkspaceIndex(env, workspaceId);
  delete index.files[norm];
  await Promise.all([
    env.AGENT_STATE.delete(wsFileKey(workspaceId, norm)),
    saveWorkspaceIndex(env, index)
  ]);
}
async function resolveHfRepo(hfToken, explicitRepo) {
  const cleaned = (explicitRepo ?? "").trim();
  if (cleaned && cleaned.includes("/")) return cleaned;
  const whoamiRes = await fetch(`${HF_BASE}/api/whoami-v2`, {
    headers: { authorization: `Bearer ${hfToken}` }
  });
  if (!whoamiRes.ok) {
    throw new Error(`Hugging Face auth check failed (${whoamiRes.status})`);
  }
  const whoami = await whoamiRes.json();
  const user = (whoami.name ?? "").trim();
  if (!user) throw new Error("Hugging Face whoami did not return username");
  return `${user}/${cleaned || DEFAULT_HF_REPO_NAME}`;
}
async function restoreFromHuggingFaceIfNeeded(env, workspaceId, explicitRepo) {
  const hfToken = env.HF_TOKEN?.trim();
  if (!hfToken) {
    return { restored: false, filesRestored: 0, snapshotId: null };
  }
  const index = await getWorkspaceIndex(env, workspaceId);
  if (Object.keys(index.files).length > 0) {
    return { restored: false, filesRestored: 0, snapshotId: index.lastSnapshotId ?? null };
  }
  try {
    const repo = await resolveHfRepo(hfToken, explicitRepo);
    const prefix = `workspaces/${workspaceId}`;
    const treeRes = await fetch(
      `${HF_BASE}/api/datasets/${repo}/tree/main/${encodeURIComponent(prefix)}?recursive=true`,
      { headers: { authorization: `Bearer ${hfToken}` } }
    );
    if (!treeRes.ok) {
      return { restored: false, filesRestored: 0, snapshotId: null };
    }
    const items = await treeRes.json();
    const fileItems = items.filter((item) => item.type === "file" && typeof item.path === "string");
    let count = 0;
    for (const item of fileItems.slice(0, 120)) {
      const fullPath = item.path;
      const rel = fullPath.startsWith(`${prefix}/`) ? fullPath.slice(prefix.length + 1) : fullPath;
      if (!rel || rel.includes("..")) continue;
      const rawRes = await fetch(`${HF_BASE}/datasets/${repo}/resolve/main/${fullPath}`, {
        headers: { authorization: `Bearer ${hfToken}` }
      });
      if (!rawRes.ok) continue;
      const text = await rawRes.text();
      await writeWorkspaceFile(env, workspaceId, rel, text);
      count += 1;
    }
    const snapshotId = count > 0 ? `hf_restore_${Date.now()}` : null;
    if (snapshotId) {
      const refreshed = await getWorkspaceIndex(env, workspaceId);
      refreshed.lastSnapshotId = snapshotId;
      await saveWorkspaceIndex(env, refreshed);
    }
    return { restored: count > 0, filesRestored: count, snapshotId };
  } catch {
    return { restored: false, filesRestored: 0, snapshotId: null };
  }
}
async function pushToHuggingFaceSnapshot(env, workspaceId, opts = {}) {
  const hfToken = env.HF_TOKEN?.trim();
  if (!hfToken) {
    return { ok: false, snapshotId: null, filesCommitted: 0, error: "not_configured" };
  }
  const index = await getWorkspaceIndex(env, workspaceId);
  const paths = Object.keys(index.files);
  if (paths.length === 0) {
    return { ok: true, snapshotId: index.lastSnapshotId ?? null, filesCommitted: 0 };
  }
  try {
    const repo = await resolveHfRepo(hfToken, opts.explicitRepo);
    await fetch(`${HF_BASE}/api/repos/create`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hfToken}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        type: "dataset",
        name: repo.split("/")[1] || DEFAULT_HF_REPO_NAME,
        private: true
      })
    }).catch(() => {
    });
    const lines = [
      JSON.stringify({
        key: "header",
        value: {
          summary: opts.summary || `Onyx Cloudflare Worker checkpoint (${opts.jobId || workspaceId})`
        }
      })
    ];
    let committed = 0;
    for (const rel of paths.slice(0, 120)) {
      const content = await readWorkspaceFile(env, workspaceId, rel);
      if (content === null) continue;
      lines.push(
        JSON.stringify({
          key: "file",
          value: {
            content: encodeBase64Utf8(content),
            path: `workspaces/${workspaceId}/${rel}`,
            encoding: "base64"
          }
        })
      );
      committed += 1;
    }
    if (committed === 0) {
      return { ok: true, snapshotId: index.lastSnapshotId ?? null, filesCommitted: 0 };
    }
    const commitRes = await fetch(`${HF_BASE}/api/datasets/${repo}/commit/main`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hfToken}`,
        "content-type": "application/x-ndjson"
      },
      body: lines.join("\n")
    });
    if (!commitRes.ok) {
      const body = await commitRes.text().catch(() => "");
      return {
        ok: false,
        snapshotId: null,
        filesCommitted: 0,
        error: `HF commit failed (${commitRes.status}): ${body.slice(0, 200)}`
      };
    }
    const parsed = await commitRes.json().catch(() => ({}));
    const snapshotId = parsed.commitOid || `hf_${Date.now()}`;
    index.lastSnapshotId = snapshotId;
    await saveWorkspaceIndex(env, index);
    return { ok: true, snapshotId, filesCommitted: committed };
  } catch (err) {
    return {
      ok: false,
      snapshotId: null,
      filesCommitted: 0,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

// cloudflare/job-manager.ts
var JOB_TTL_SECONDS = 60 * 60 * 24 * 14;
var MAX_STORED_EVENTS = 600;
function lifecycleEventTypeForStatus(status) {
  switch (status) {
    case "CREATED":
      return "job.created";
    case "QUEUED":
      return "job.queued";
    case "STARTING":
      return "job.started";
    case "CHECKPOINTING":
      return "checkpoint.created";
    case "COMPLETED":
      return "job.completed";
    case "FAILED":
      return "job.failed";
    case "CANCELLED":
      return "job.cancelled";
    default:
      return null;
  }
}
async function getJobRecord(env, jobId) {
  return env.AGENT_STATE.get(jobKey(jobId), "json");
}
async function saveJobRecord(env, job) {
  await env.AGENT_STATE.put(jobKey(job.jobId), JSON.stringify(job), {
    expirationTtl: JOB_TTL_SECONDS
  });
}
async function appendJobEvents(env, job, entries) {
  if (entries.length === 0) return [];
  const existing = await env.AGENT_STATE.get(jobEventsKey(job.jobId), "json") ?? [];
  let seq = job.lastEventSeq;
  const now = Date.now();
  const created = entries.map((e) => {
    seq += 1;
    return { seq, type: e.type, timestamp: now, data: e.data };
  });
  const merged = [...existing, ...created].slice(-MAX_STORED_EVENTS);
  job.lastEventSeq = seq;
  job.lastProgressAt = now;
  job.updatedAt = now;
  await Promise.all([
    env.AGENT_STATE.put(jobEventsKey(job.jobId), JSON.stringify(merged), {
      expirationTtl: JOB_TTL_SECONDS
    }),
    saveJobRecord(env, job)
  ]);
  return created;
}
async function getJobEvents(env, jobId, afterSeq = 0) {
  const events = await env.AGENT_STATE.get(jobEventsKey(jobId), "json") ?? [];
  return events.filter((e) => e.seq > afterSeq);
}
async function transitionJobStatus(env, job, nextStatus, patch = {}) {
  const now = Date.now();
  const updated = {
    ...job,
    ...patch,
    status: nextStatus,
    updatedAt: now,
    lastProgressAt: now
  };
  await saveJobRecord(env, updated);
  const eventType = lifecycleEventTypeForStatus(nextStatus);
  if (eventType) {
    await appendJobEvents(env, updated, [
      {
        type: eventType,
        data: {
          status: nextStatus,
          attempt: updated.attempt,
          round: updated.currentRound,
          checkpointId: updated.checkpointId,
          ...updated.error ? { error: updated.error } : {}
        }
      }
    ]);
  }
  return updated;
}
async function hasProcessedQueueMessage(env, jobId, messageId) {
  const v = await env.AGENT_STATE.get(dedupKey(jobId, messageId), "text");
  return v === "1";
}
async function markProcessedQueueMessage(env, jobId, messageId) {
  await env.AGENT_STATE.put(dedupKey(jobId, messageId), "1", {
    expirationTtl: 60 * 60 * 24 * 7
  });
}

// cloudflare/continuation.ts
var SAFE_SLICE_DURATION_MS = 10 * 6e4;
var SAFE_ROUNDS_PER_SLICE = 6;
function shouldContinueInNextSlice(opts) {
  if (opts.roundsInSlice >= SAFE_ROUNDS_PER_SLICE) return true;
  if (Date.now() - opts.sliceStartedAt >= SAFE_SLICE_DURATION_MS) return true;
  return false;
}
async function checkpointAndEnqueueContinuation(env, job, state) {
  const nextSeq = job.checkpointSeq + 1;
  const checkpointId = `ckpt_${job.jobId}_${nextSeq}`;
  await saveCheckpoint(env, {
    checkpointId,
    seq: nextSeq,
    jobId: job.jobId,
    updatedAt: Date.now(),
    ...state
  });
  const checkpointedJob = await transitionJobStatus(env, job, "CHECKPOINTING", {
    checkpointId,
    checkpointSeq: nextSeq,
    currentRound: state.round
  });
  const queuedJob = await transitionJobStatus(env, checkpointedJob, "QUEUED", {
    checkpointId,
    checkpointSeq: nextSeq,
    attempt: checkpointedJob.attempt + 1
  });
  await appendJobEvents(env, queuedJob, [
    {
      type: "job.resumed",
      data: {
        checkpointId,
        seq: nextSeq,
        round: state.round,
        nextAttempt: queuedJob.attempt
      }
    }
  ]);
  await env.AGENT_QUEUE.send(
    {
      jobId: queuedJob.jobId,
      action: "continue",
      checkpointId,
      attempt: queuedJob.attempt
    },
    { delaySeconds: 1 }
  );
  return queuedJob;
}

// cloudflare/workspace-tools.ts
async function executeWorkerTool(name, args, ctx) {
  try {
    switch (name) {
      case "list_folder": {
        const prefix = String(args.path ?? ".").trim().replace(/^\/+/, "");
        const normPrefix = prefix === "." || prefix === "" ? "" : `${prefix.replace(/\/+$/, "")}/`;
        const index = await getWorkspaceIndex(ctx.env, ctx.workspaceId);
        const entries = Object.values(index.files).filter((f) => !normPrefix || f.path.startsWith(normPrefix)).map((f) => ({ path: f.path, type: "file", size: f.size }));
        return {
          result: JSON.stringify({ path: prefix || ".", entries, count: entries.length })
        };
      }
      case "read_file": {
        const path = normalizeRelPath(String(args.path ?? ""));
        const content = await readWorkspaceFile(ctx.env, ctx.workspaceId, path);
        if (content === null) {
          return { result: JSON.stringify({ error: `File not found: ${path}` }), isError: true };
        }
        return { result: JSON.stringify({ path, content }) };
      }
      case "create_file":
      case "write_file": {
        const path = normalizeRelPath(String(args.path ?? ""));
        const content = String(args.content ?? "");
        await writeWorkspaceFile(ctx.env, ctx.workspaceId, path, content);
        ctx.modifiedFiles.add(path);
        return { result: JSON.stringify({ ok: true, path, bytes: content.length }) };
      }
      case "edit_file": {
        const path = normalizeRelPath(String(args.path ?? ""));
        const oldStr = String(args.old_str ?? args.oldText ?? "");
        const newStr = String(args.new_str ?? args.newText ?? "");
        const existing = await readWorkspaceFile(ctx.env, ctx.workspaceId, path);
        if (existing === null) {
          return { result: JSON.stringify({ error: `File not found: ${path}` }), isError: true };
        }
        if (!existing.includes(oldStr)) {
          return { result: JSON.stringify({ error: `Target snippet not found in ${path}` }), isError: true };
        }
        const next = existing.replace(oldStr, newStr);
        await writeWorkspaceFile(ctx.env, ctx.workspaceId, path, next);
        ctx.modifiedFiles.add(path);
        return { result: JSON.stringify({ ok: true, path }) };
      }
      case "delete_file": {
        const path = normalizeRelPath(String(args.path ?? ""));
        await deleteWorkspaceFile(ctx.env, ctx.workspaceId, path);
        ctx.modifiedFiles.add(path);
        return { result: JSON.stringify({ ok: true, deleted: path }) };
      }
      case "create_folder": {
        const path = normalizeRelPath(String(args.path ?? ""));
        const index = await getWorkspaceIndex(ctx.env, ctx.workspaceId);
        if (!index.dirs.includes(path)) {
          index.dirs.push(path);
          await saveWorkspaceIndex(ctx.env, index);
        }
        return { result: JSON.stringify({ ok: true, dir: path }) };
      }
      case "search_files": {
        const query = String(args.query ?? args.pattern ?? "").toLowerCase();
        const index = await getWorkspaceIndex(ctx.env, ctx.workspaceId);
        const matches = [];
        for (const p of Object.keys(index.files)) {
          if (!query) continue;
          const content = await readWorkspaceFile(ctx.env, ctx.workspaceId, p);
          if (!content) continue;
          const lines = content.split("\n");
          for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i] ?? "";
            if (line.toLowerCase().includes(query)) {
              matches.push({ path: p, line: i + 1, snippet: line.slice(0, 180) });
              if (matches.length >= 40) break;
            }
          }
          if (matches.length >= 40) break;
        }
        return { result: JSON.stringify({ query, matches }) };
      }
      case "web_fetch": {
        const url = String(args.url ?? "").trim();
        if (!/^https?:\/\//i.test(url)) {
          return { result: JSON.stringify({ error: "Invalid HTTP/HTTPS URL" }), isError: true };
        }
        const res = await fetch(url, { signal: AbortSignal.timeout(15e3) });
        const text = (await res.text()).slice(0, 32e3);
        return { result: JSON.stringify({ url, status: res.status, content: text }) };
      }
      case "manage_todo": {
        const action = String(args.action ?? "list");
        if (action === "create") {
          const id = `todo_${Math.random().toString(36).slice(2, 8)}`;
          ctx.todos.push({
            id,
            title: String(args.title ?? "Untitled task"),
            status: String(args.status ?? "pending")
          });
          return { result: JSON.stringify({ ok: true, id, todos: ctx.todos }) };
        }
        if (action === "update") {
          const id = String(args.id ?? "");
          const target = ctx.todos.find((t) => t.id === id);
          if (target) {
            if (typeof args.status === "string") target.status = args.status;
            if (typeof args.title === "string") target.title = args.title;
          }
          return { result: JSON.stringify({ ok: Boolean(target), todos: ctx.todos }) };
        }
        if (action === "clear") {
          ctx.todos.length = 0;
          return { result: JSON.stringify({ ok: true, todos: [] }) };
        }
        return { result: JSON.stringify({ todos: ctx.todos }) };
      }
      case "push_workspace": {
        const summary = typeof args.summary === "string" ? args.summary : void 0;
        const pushed = await pushToHuggingFaceSnapshot(ctx.env, ctx.workspaceId, {
          explicitRepo: ctx.hfRepo,
          jobId: ctx.jobId,
          summary
        });
        return { result: JSON.stringify(pushed), isError: !pushed.ok };
      }
      case "retrieve_workspace": {
        const restored = await restoreFromHuggingFaceIfNeeded(ctx.env, ctx.workspaceId, ctx.hfRepo);
        return { result: JSON.stringify(restored) };
      }
      case "run_terminal":
      case "run_python": {
        return {
          result: JSON.stringify({
            error: "This background execution runs inside a Cloudflare Worker isolate (V8 JavaScript/Web APIs + KV/Hugging Face workspace storage). Native Linux OS shell/Python processes are unavailable in Worker isolates."
          }),
          isError: true
        };
      }
      default: {
        return {
          result: JSON.stringify({
            error: `Tool "${name}" is not supported inside Cloudflare Worker background jobs.`
          }),
          isError: true
        };
      }
    }
  } catch (err) {
    return {
      result: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
      isError: true
    };
  }
}
var WORKER_TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "list_folder",
      description: "List workspace files stored in Cloudflare KV/Hugging Face.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } }
      }
    }
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a file from the workspace.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Write or overwrite a workspace file.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description: "Edit a snippet inside an existing workspace file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          old_str: { type: "string" },
          new_str: { type: "string" }
        },
        required: ["path", "old_str", "new_str"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "delete_file",
      description: "Delete a workspace file.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "search_files",
      description: "Search across workspace files for a text query.",
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "web_fetch",
      description: "Fetch an HTTP/HTTPS URL cleanly.",
      parameters: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "manage_todo",
      description: "Create, update, list, or clear execution task items.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string" },
          id: { type: "string" },
          title: { type: "string" },
          status: { type: "string" }
        },
        required: ["action"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "push_workspace",
      description: "Persist workspace files to the user's Hugging Face dataset snapshot.",
      parameters: {
        type: "object",
        properties: { summary: { type: "string" } }
      }
    }
  }
];

// cloudflare/job-processor.ts
async function callModel(submission, messages) {
  const models = [submission.provider.model, ...submission.provider.fallbackModels ?? []].filter(Boolean);
  let lastError = "Model request failed";
  for (const model of models) {
    const headers = {
      "content-type": "application/json"
    };
    if (submission.provider.apiKey?.trim()) {
      headers.authorization = `Bearer ${submission.provider.apiKey.trim()}`;
    }
    const body = {
      model,
      messages,
      stream: false,
      temperature: submission.provider.temperature ?? 0.4
    };
    if (submission.toolsEnabled !== false) {
      body.tools = WORKER_TOOL_DEFINITIONS;
      body.tool_choice = "auto";
    }
    const res = await fetch(submission.provider.chatUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(9e4)
    });
    if (res.ok) {
      return await res.json();
    }
    const text = await res.text().catch(() => "");
    lastError = `Provider returned ${res.status}: ${text.slice(0, 240)}`;
    if (res.status !== 429 && res.status < 500) break;
  }
  throw new Error(lastError);
}
async function processQueueJobMessage(env, queueMsg, queueMessageId) {
  const lockOwner = `${queueMessageId}:${Date.now()}`;
  const acquired = await acquireJobLock(env, queueMsg.jobId, lockOwner);
  if (!acquired) {
    return "retry";
  }
  try {
    let job = await getJobRecord(env, queueMsg.jobId);
    if (!job) return "acked";
    if (job.status === "COMPLETED" || job.status === "CANCELLED" || job.status === "FAILED") {
      return "acked";
    }
    if (await isCancellationRequested(env, job.jobId)) {
      job = await transitionJobStatus(env, job, "CANCELLED", { completedAt: Date.now() });
      await appendJobEvents(env, job, [{ type: "done", data: { status: "CANCELLED" } }]);
      return "acked";
    }
    const submission = await env.AGENT_STATE.get(
      jobPayloadKey(job.jobId),
      "json"
    );
    if (!submission) {
      await transitionJobStatus(env, job, "FAILED", {
        error: "Missing job submission payload in Worker state",
        completedAt: Date.now()
      });
      return "acked";
    }
    const sliceStartedAt = Date.now();
    job = await transitionJobStatus(env, job, "STARTING", {
      attempt: queueMsg.attempt,
      startedAt: job.startedAt ?? sliceStartedAt
    });
    let checkpoint = queueMsg.action === "continue" ? await loadCheckpoint(env, job.jobId, queueMsg.checkpointId) : null;
    if (!checkpoint) {
      const restored = await restoreFromHuggingFaceIfNeeded(
        env,
        job.workspaceId,
        submission.hfRepo
      );
      if (restored.restored && restored.snapshotId) {
        job.hfSnapshotBefore = restored.snapshotId;
        await saveJobRecord(env, job);
        await appendJobEvents(env, job, [
          {
            type: "hf_snapshot",
            data: {
              phase: "restored",
              snapshotId: restored.snapshotId,
              filesRestored: restored.filesRestored
            }
          }
        ]);
      }
      const initialMessages = [
        ...submission.systemPrompt ? [{ role: "system", content: submission.systemPrompt }] : [],
        ...submission.history.map((h) => ({ role: h.role, content: h.content })),
        { role: "user", content: submission.userMessage }
      ];
      checkpoint = {
        checkpointId: `ckpt_init_${job.jobId}`,
        seq: 0,
        jobId: job.jobId,
        round: 0,
        messages: initialMessages,
        completedToolIds: [],
        toolRecords: [],
        modifiedFiles: [],
        deletedFiles: [],
        assistantContent: "",
        thinking: "",
        todos: [],
        hfSnapshotId: restored.snapshotId ?? null,
        updatedAt: Date.now()
      };
    }
    job = await transitionJobStatus(env, job, "RUNNING");
    const completedToolSet = new Set(checkpoint.completedToolIds);
    const modifiedFileSet = new Set(checkpoint.modifiedFiles);
    const toolRecords = [...checkpoint.toolRecords];
    const todos = [...checkpoint.todos];
    const messages = [...checkpoint.messages];
    let round = checkpoint.round;
    let roundsInSlice = 0;
    let assistantContent = checkpoint.assistantContent;
    let thinking = checkpoint.thinking;
    const maxRounds = job.maxRounds || submission.maxRounds || 24;
    while (round < maxRounds) {
      if (await isCancellationRequested(env, job.jobId)) {
        job = await transitionJobStatus(env, job, "CANCELLED", { completedAt: Date.now() });
        await appendJobEvents(env, job, [{ type: "done", data: { status: "CANCELLED" } }]);
        return "acked";
      }
      if (roundsInSlice > 0 && shouldContinueInNextSlice({ sliceStartedAt, roundsInSlice })) {
        await checkpointAndEnqueueContinuation(env, job, {
          round,
          messages,
          completedToolIds: Array.from(completedToolSet),
          toolRecords,
          modifiedFiles: Array.from(modifiedFileSet),
          deletedFiles: [],
          assistantContent,
          thinking,
          todos,
          hfSnapshotId: job.hfSnapshotAfter ?? job.hfSnapshotBefore
        });
        return "acked";
      }
      round += 1;
      roundsInSlice += 1;
      const completion = await callModel(submission, messages);
      const choice = completion.choices?.[0]?.message;
      if (!choice) {
        throw new Error(completion.error?.message || "Model returned no choices");
      }
      const roundThinking = choice.reasoning_content ?? choice.reasoning ?? "";
      if (roundThinking) {
        thinking = thinking ? `${thinking}

${roundThinking}` : roundThinking;
        await appendJobEvents(env, job, [
          { type: "thinking_delta", data: { round, delta: roundThinking } }
        ]);
      }
      const toolCalls = choice.tool_calls ?? [];
      if (choice.content) {
        assistantContent = choice.content;
        await appendJobEvents(env, job, [
          { type: "text_delta", data: { round, text: choice.content } }
        ]);
      }
      messages.push({
        role: "assistant",
        content: choice.content ?? null,
        ...toolCalls.length > 0 ? { tool_calls: toolCalls } : {}
      });
      if (toolCalls.length === 0) {
        let finalSnapshotId = job.hfSnapshotAfter;
        if (modifiedFileSet.size > 0) {
          const pushed = await pushToHuggingFaceSnapshot(env, job.workspaceId, {
            explicitRepo: submission.hfRepo,
            jobId: job.jobId,
            summary: job.objective || "Cloudflare background task output"
          });
          if (pushed.ok && pushed.snapshotId) {
            finalSnapshotId = pushed.snapshotId;
            await appendJobEvents(env, job, [
              {
                type: "hf_snapshot",
                data: {
                  phase: "committed",
                  snapshotId: pushed.snapshotId,
                  filesCommitted: pushed.filesCommitted
                }
              }
            ]);
          }
        }
        const finalCkptId = `ckpt_${job.jobId}_final`;
        await saveCheckpoint(env, {
          checkpointId: finalCkptId,
          seq: job.checkpointSeq + 1,
          jobId: job.jobId,
          round,
          messages,
          completedToolIds: Array.from(completedToolSet),
          toolRecords,
          modifiedFiles: Array.from(modifiedFileSet),
          deletedFiles: [],
          assistantContent,
          thinking,
          todos,
          hfSnapshotId: finalSnapshotId,
          updatedAt: Date.now()
        });
        const completedJob = {
          ...job,
          status: "COMPLETED",
          currentRound: round,
          checkpointId: finalCkptId,
          checkpointSeq: job.checkpointSeq + 1,
          hfSnapshotAfter: finalSnapshotId,
          completedAt: Date.now(),
          updatedAt: Date.now(),
          result: {
            content: assistantContent,
            thinking,
            toolCalls: toolRecords,
            todos,
            modifiedFiles: Array.from(modifiedFileSet),
            hfSnapshotId: finalSnapshotId
          }
        };
        await saveJobRecord(env, completedJob);
        await appendJobEvents(env, completedJob, [
          {
            type: "done",
            data: {
              status: "COMPLETED",
              content: assistantContent,
              thinking,
              toolCalls: toolRecords,
              todos,
              modifiedFiles: Array.from(modifiedFileSet),
              hfSnapshotId: finalSnapshotId
            }
          }
        ]);
        return "acked";
      }
      for (const tc of toolCalls) {
        if (await isCancellationRequested(env, job.jobId)) {
          job = await transitionJobStatus(env, job, "CANCELLED", { completedAt: Date.now() });
          await appendJobEvents(env, job, [{ type: "done", data: { status: "CANCELLED" } }]);
          return "acked";
        }
        const toolCallId = tc.id || `tc_${round}_${Math.random().toString(36).slice(2, 8)}`;
        if (completedToolSet.has(toolCallId)) {
          const prior = toolRecords.find((t) => t.id === toolCallId);
          messages.push({
            role: "tool",
            tool_call_id: toolCallId,
            name: tc.function.name,
            content: prior?.result ?? JSON.stringify({ skipped: "Already completed in prior checkpoint" })
          });
          continue;
        }
        let parsedArgs = {};
        try {
          parsedArgs = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch {
          parsedArgs = {};
        }
        await appendJobEvents(env, job, [
          {
            type: "tool_call",
            data: { id: toolCallId, name: tc.function.name, args: parsedArgs, round }
          }
        ]);
        const executed = await executeWorkerTool(tc.function.name, parsedArgs, {
          env,
          workspaceId: job.workspaceId,
          jobId: job.jobId,
          hfRepo: submission.hfRepo,
          todos,
          modifiedFiles: modifiedFileSet
        });
        completedToolSet.add(toolCallId);
        toolRecords.push({
          id: toolCallId,
          name: tc.function.name,
          args: parsedArgs,
          result: executed.result,
          status: executed.isError ? "error" : "completed"
        });
        await appendJobEvents(env, job, [
          {
            type: "tool_result",
            data: {
              id: toolCallId,
              name: tc.function.name,
              result: executed.result,
              status: executed.isError ? "error" : "completed",
              round
            }
          }
        ]);
        messages.push({
          role: "tool",
          tool_call_id: toolCallId,
          name: tc.function.name,
          content: executed.result
        });
      }
    }
    await checkpointAndEnqueueContinuation(env, job, {
      round,
      messages,
      completedToolIds: Array.from(completedToolSet),
      toolRecords,
      modifiedFiles: Array.from(modifiedFileSet),
      deletedFiles: [],
      assistantContent,
      thinking,
      todos,
      hfSnapshotId: job.hfSnapshotAfter ?? job.hfSnapshotBefore
    });
    return "acked";
  } finally {
    await releaseJobLock(env, queueMsg.jobId, lockOwner);
  }
}

// cloudflare/queue-consumer.ts
var MAX_QUEUE_RETRIES = 4;
async function handleQueueBatch(batch, env, _ctx) {
  for (const msg of batch.messages) {
    const body = msg.body;
    if (!body?.jobId) {
      msg.ack();
      continue;
    }
    try {
      const alreadyDone = await hasProcessedQueueMessage(env, body.jobId, msg.id);
      if (alreadyDone) {
        msg.ack();
        continue;
      }
      const outcome = await processQueueJobMessage(env, body, msg.id);
      if (outcome === "acked") {
        await markProcessedQueueMessage(env, body.jobId, msg.id);
        msg.ack();
      } else {
        msg.retry({ delaySeconds: Math.min(30, Math.pow(2, msg.attempts)) });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const job = await getJobRecord(env, body.jobId).catch(() => null);
      if (msg.attempts >= MAX_QUEUE_RETRIES) {
        if (job) {
          const failedJob = await transitionJobStatus(env, job, "FAILED", {
            error: `Job exhausted ${MAX_QUEUE_RETRIES} retries: ${message}`,
            completedAt: Date.now()
          });
          await appendJobEvents(env, failedJob, [
            { type: "error", data: { message } },
            { type: "done", data: { status: "FAILED", error: message } }
          ]);
        }
        if (env.AGENT_DLQ) {
          await env.AGENT_DLQ.send({ ...body, attempt: msg.attempts }).catch(() => {
          });
        }
        await markProcessedQueueMessage(env, body.jobId, msg.id).catch(() => {
        });
        msg.ack();
      } else {
        if (job) {
          await transitionJobStatus(env, job, "RETRYING", {
            error: message,
            attempt: msg.attempts + 1
          }).catch(() => {
          });
        }
        msg.retry({ delaySeconds: Math.min(60, Math.pow(2, msg.attempts + 1)) });
      }
    }
  }
}

// cloudflare/worker.ts
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}
var worker = {
  async fetch(request, env, _ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/health" && request.method === "GET") {
      let kvConnected = false;
      try {
        await env.AGENT_STATE.list({ limit: 1 });
        kvConnected = Boolean(env.AGENT_STATE);
      } catch {
        kvConnected = false;
      }
      const queueConnected = Boolean(env.AGENT_QUEUE);
      return json({
        ok: kvConnected && queueConnected,
        success: kvConnected && queueConnected,
        service: "onyx-agent",
        status: kvConnected && queueConnected ? "healthy" : "degraded",
        queue: queueConnected ? "connected" : "disconnected",
        kv: kvConnected ? "connected" : "disconnected",
        bindings: {
          kv: kvConnected,
          queue: queueConnected,
          hfConfigured: Boolean(env.HF_TOKEN?.trim())
        },
        version: env.ONYX_VERSION || "1.0.0",
        buildId: env.ONYX_BUILD_ID || "dev",
        workerName: env.WORKER_NAME || "onyx-agent"
      });
    }
    const authed = await verifyWorkerAuth(request, env);
    if (!authed) {
      return json({ error: "Unauthorized" }, 401);
    }
    try {
      if (path === "/jobs/submit" && request.method === "POST") {
        const submission = await request.json();
        if (!submission?.jobId || !submission?.userId || !submission?.workspaceId) {
          return json({ error: "Missing jobId, userId, or workspaceId" }, 400);
        }
        const now = Date.now();
        const initial = {
          jobId: submission.jobId,
          userId: submission.userId,
          deploymentId: submission.deploymentId || "",
          conversationId: submission.conversationId || "",
          workspaceId: submission.workspaceId,
          objective: (submission.userMessage || "").slice(0, 240),
          status: "CREATED",
          attempt: 1,
          maxRounds: submission.maxRounds ?? 24,
          currentRound: 0,
          checkpointId: "",
          checkpointSeq: 0,
          lastEventSeq: 0,
          hfSnapshotBefore: null,
          hfSnapshotAfter: null,
          error: null,
          createdAt: now,
          updatedAt: now,
          startedAt: null,
          completedAt: null,
          lastProgressAt: now
        };
        await env.AGENT_STATE.put(jobPayloadKey(submission.jobId), JSON.stringify(submission), {
          expirationTtl: 60 * 60 * 24 * 14
        });
        await saveJobRecord(env, initial);
        const queued = await transitionJobStatus(env, initial, "QUEUED");
        await env.AGENT_QUEUE.send({
          jobId: submission.jobId,
          action: "start",
          attempt: 1
        });
        return json({
          accepted: true,
          jobId: queued.jobId,
          status: "queued",
          job: queued
        });
      }
      if (path === "/jobs/status" && request.method === "GET") {
        const jobId = url.searchParams.get("jobId") || "";
        const job = await getJobRecord(env, jobId);
        if (!job) return json({ error: "Job not found" }, 404);
        const checkpoint = await loadCheckpoint(env, jobId, job.checkpointId);
        return json({ job, checkpoint });
      }
      if (path === "/jobs/events" && request.method === "GET") {
        const jobId = url.searchParams.get("jobId") || "";
        const after = Number(url.searchParams.get("after") ?? "0") || 0;
        const job = await getJobRecord(env, jobId);
        if (!job) return json({ error: "Job not found" }, 404);
        const events = await getJobEvents(env, jobId, after);
        return json({ job, events });
      }
      if (path === "/jobs/cancel" && request.method === "POST") {
        const body = await request.json();
        const jobId = body.jobId || "";
        await requestCancellation(env, jobId);
        const job = await getJobRecord(env, jobId);
        if (job && (job.status === "CREATED" || job.status === "QUEUED" || job.status === "PAUSED")) {
          const cancelled = await transitionJobStatus(env, job, "CANCELLED", {
            completedAt: Date.now()
          });
          return json({ ok: true, job: cancelled });
        }
        return json({ ok: true, status: "cancel_requested", job });
      }
      if (path === "/jobs/resume" && request.method === "POST") {
        const body = await request.json();
        const jobId = body.jobId || "";
        const job = await getJobRecord(env, jobId);
        if (!job) return json({ error: "Job not found" }, 404);
        if (job.status === "COMPLETED" || job.status === "CANCELLED") {
          return json({ error: `Job already ${job.status}` }, 409);
        }
        const queued = await transitionJobStatus(env, job, "QUEUED", {
          attempt: job.attempt + 1,
          error: null
        });
        await env.AGENT_QUEUE.send({
          jobId: queued.jobId,
          action: queued.checkpointId ? "continue" : "start",
          checkpointId: queued.checkpointId || void 0,
          attempt: queued.attempt
        });
        return json({ accepted: true, jobId: queued.jobId, status: "queued", job: queued });
      }
      if (path === "/workspace/tree" && request.method === "GET") {
        const workspaceId = url.searchParams.get("workspaceId") || "";
        if (!workspaceId) return json({ error: "workspaceId required" }, 400);
        const index = await getWorkspaceIndex(env, workspaceId);
        return json({ workspaceId, files: Object.values(index.files), dirs: index.dirs });
      }
      if (path === "/workspace/files" && request.method === "GET") {
        const workspaceId = url.searchParams.get("workspaceId") || "";
        const rel = normalizeRelPath(url.searchParams.get("path") || "");
        const content = await readWorkspaceFile(env, workspaceId, rel);
        if (content === null) return json({ error: "File not found" }, 404);
        return json({ workspaceId, path: rel, content });
      }
      if (path === "/workspace/files" && request.method === "POST") {
        const body = await request.json();
        if (!body.workspaceId || !body.path) {
          return json({ error: "workspaceId and path are required" }, 400);
        }
        const written = await writeWorkspaceFile(
          env,
          body.workspaceId,
          body.path,
          body.content ?? ""
        );
        return json({ ok: true, ...written });
      }
      if (path === "/workspace/files" && request.method === "DELETE") {
        const body = await request.json();
        if (!body.workspaceId || !body.path) {
          return json({ error: "workspaceId and path are required" }, 400);
        }
        await deleteWorkspaceFile(env, body.workspaceId, body.path);
        return json({ ok: true });
      }
      if (path === "/workspace/sync" && request.method === "POST") {
        const body = await request.json();
        if (!body.workspaceId) return json({ error: "workspaceId is required" }, 400);
        if (body.action === "restore") {
          const restored = await restoreFromHuggingFaceIfNeeded(
            env,
            body.workspaceId,
            body.hfRepo
          );
          return json(restored);
        }
        const pushed = await pushToHuggingFaceSnapshot(env, body.workspaceId, {
          explicitRepo: body.hfRepo,
          summary: body.summary
        });
        return json(pushed, pushed.ok ? 200 : 502);
      }
      return json({ error: "Not found" }, 404);
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), env);
      return json({ error: msg }, 500);
    }
  },
  async queue(batch, env, ctx) {
    await handleQueueBatch(batch, env, ctx);
  }
};
var worker_default = worker;
export {
  worker_default as default
};
