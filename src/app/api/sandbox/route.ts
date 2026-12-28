import { exec as execCb } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { NextResponse, type NextRequest } from "next/server";
import { zipSync } from "fflate";
import {
  callWorkerSigned,
  DISCONNECTED_DEPLOYMENT_VIEW,
  parseWorkerContext,
  type WorkerDeploymentContext,
} from "@/lib/cloudflare";
import { executionManager, isTerminalJobStatus, recoverJobIfStalled } from "@/lib/execution";
import { execCreateHistoryFromConfig } from "@/lib/execution/exec-create-history";
import {
  cacheWorkerContext,
  getCachedWorkerContext,
  workerContextFromHeaders,
} from "@/lib/execution/worker-context-cache";
import { ensureWorkerCurrent, workerRecordFromBody } from "@/lib/execution/worker-auto-upgrade";
import { authorizeCloudflareRequest } from "../cloudflare/_shared";

const execAsync = promisify(execCb);

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const WORKSPACES_ROOT = path.join(os.tmpdir(), "onyx-workspaces");

function safeWorkspaceId(userId: string, conversationId?: string | null, mode?: string): string {
  const raw =
    mode === "separate" && conversationId
      ? `${userId}__${conversationId}`
      : `${userId}__shared`;
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96) || "default";
}

function normalizeRelPath(raw: unknown, fallback = ""): string {
  if (typeof raw !== "string") return fallback;
  let cleaned = raw.trim();
  cleaned = cleaned.replace(/^\/home\/user\/+/, "");
  cleaned = cleaned.replace(/^\/home\/user$/, "");
  cleaned = cleaned.replace(/^\/+/, "");
  cleaned = cleaned.replace(/^\.\//, "");
  if (cleaned === ".") return "";
  if (cleaned.split("/").some((seg) => seg === "..")) {
    throw new Error(`Path traversal not allowed: ${raw}`);
  }
  return cleaned;
}

function resolveConfinedPath(wsRoot: string, rel: string): string {
  const target = path.resolve(wsRoot, rel || ".");
  if (target !== wsRoot && !target.startsWith(`${wsRoot}${path.sep}`)) {
    throw new Error(`Path outside workspace root: ${rel}`);
  }
  return target;
}

function ensureWorkspaceRoot(workspaceKey: string): string {
  const dir = path.join(WORKSPACES_ROOT, workspaceKey);
  mkdirSync(dir, { recursive: true });
  return dir;
}


function walkLocalEntries(
  wsRoot: string,
  dir = wsRoot,
  relBase = "",
  outFiles: Array<{ name: string; path: string; type: "file"; size: number; sha256?: string }> = [],
  outDirs: string[] = [],
  withHash = false,
) {
  if (!existsSync(dir)) return { files: outFiles, dirs: outDirs };
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const ent of entries) {
    if (ent.name === ".git" || ent.name === "node_modules") continue;
    const abs = path.join(dir, ent.name);
    const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      outDirs.push(`/home/user/${rel}`);
      walkLocalEntries(wsRoot, abs, rel, outFiles, outDirs, withHash);
    } else if (ent.isFile()) {
      const buf = readFileSync(abs);
      outFiles.push({
        name: ent.name,
        path: `/home/user/${rel}`,
        type: "file",
        size: buf.byteLength,
        ...(withHash ? { sha256: createHash("sha256").update(buf).digest("hex") } : {}),
      });
    }
  }
  return { files: outFiles, dirs: outDirs };
}

async function syncWriteToCloudflare(
  worker: WorkerDeploymentContext | null,
  workspaceId: string,
  relPath: string,
  content: string,
): Promise<void> {
  if (!worker) return;
  await callWorkerSigned(worker.workerUrl, worker.workerAuthSecret, "/workspace/files", {
    method: "POST",
    body: JSON.stringify({ workspaceId, path: relPath, content }),
  }).catch(() => {});
}

async function syncDeleteToCloudflare(
  worker: WorkerDeploymentContext | null,
  workspaceId: string,
  relPath: string,
): Promise<void> {
  if (!worker) return;
  await callWorkerSigned(worker.workerUrl, worker.workerAuthSecret, "/workspace/files", {
    method: "DELETE",
    body: JSON.stringify({ workspaceId, path: relPath }),
  }).catch(() => {});
}

export async function GET(req: NextRequest) {
  const auth = authorizeCloudflareRequest(req, req.nextUrl.searchParams.get("userId"));
  if (!auth.ok) return auth.response;

  const action = req.nextUrl.searchParams.get("action") ?? "status";
  const jobId = req.nextUrl.searchParams.get("exec") || req.nextUrl.searchParams.get("jobId");

  if (req.nextUrl.searchParams.get("stream") === "1" && jobId) {
    // BYOK bridge gap fix: the GET stream has no body to carry the
    // browser-vault worker record — the client now attaches it as request
    // HEADERS (x-onyx-worker-url/-secret), making every 55s stream window
    // self-sufficient on ANY serverless instance. The per-user cache below
    // remains as the fallback for older clients: without one of the two,
    // the pipe path is skipped and the poll loop can't reach the Worker —
    // on the reference deployment (no DATABASE_URL) that degraded to
    // "jobUnknown:false + job:null", which the loop below misread as "the
    // Worker CONFIRMED the job does not exist" and answered with a bogus
    // terminal done{FAILED} that permanently killed the client's live pump
    // at the FIRST window rollover (~55s in) — long jobs then streamed
    // nothing while they kept running server-side.
    const headerWorker = workerContextFromHeaders(
      req.headers.get("x-onyx-worker-url"),
      req.headers.get("x-onyx-worker-secret"),
    );
    if (headerWorker) {
      cacheWorkerContext(auth.userId, headerWorker);
    }
    const workerCtx = headerWorker ?? getCachedWorkerContext(auth.userId);
    const encoder = new TextEncoder();

    // ── LIVE PIPE (2026-12-26 real-time delivery PRD) ─────────────────────
    // Preferred path: the Worker's /jobs/stream is the Durable Object's own
    // SSE — cursor replay + event-driven broadcast, ONE DO request per
    // 55s window. The old poll loop read the DO 2× per 150ms per subscriber,
    // which exhausted the Durable Objects free-tier daily quota in a handful
    // of runs: throttled appends then failed SILENTLY mid-run and finished
    // jobs landed as one accumulated blob ("full response at once, not
    // even streamed"). The DO stream speaks the exact frames the client
    // pump already parses — pipe bytes through untouched.
    if (workerCtx?.workerUrl && workerCtx.workerAuthSecret) {
      const cursor0 = Number(req.nextUrl.searchParams.get("after") ?? "0") || 0;
      try {
        const upstream = await callWorkerSigned(
          workerCtx.workerUrl,
          workerCtx.workerAuthSecret,
          `/jobs/stream?jobId=${encodeURIComponent(jobId)}&after=${cursor0}`,
          // Hold the subscription the whole window — a byte-flow signal
          // (NOT a connect timeout): abort only at the window cap.
          { method: "GET", signal: AbortSignal.timeout(58_000) },
        );
        if (upstream.ok && upstream.body) {
          // LIVE-PIPE VOCABULARY TRANSLATION (the "full response at once"
          // root cause, 2026-12-28): the DO's agent frames carry the WORKER's
          // event vocabulary (text_delta/thinking_delta/tool_call) while the
          // client pump + processor speak the SANDBOX vocabulary. The poll
          // paths translate; this pipe used to forward bytes UNTRANSLATED,
          // so the client dropped every live delta and only the terminal
          // landing painted — the whole answer arrived at once. Every agent
          // frame is now translated mid-stream; done/heartbeat frames pass
          // through untouched.
          const { createAgentFrameTranslator } = await import(
            "@/lib/execution/worker-event-vocabulary"
          );
          const translator = createAgentFrameTranslator();
          const piped = new ReadableStream<Uint8Array>({
            async start(controller) {
              const reader = upstream.body!.getReader();
              try {
                const deadline = Date.now() + 55_000;
                while (Date.now() < deadline && !req.signal.aborted) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  const translated = translator.push(value);
                  if (translated) controller.enqueue(encoder.encode(translated));
                }
              } catch {
                // upstream blip — the client pump reopens from its cursor
              } finally {
                try {
                  const tail = translator.flush();
                  if (tail) controller.enqueue(encoder.encode(tail));
                } catch {
                  /* already gone */
                }
                try {
                  await reader.cancel();
                } catch {
                  /* already gone */
                }
                try {
                  controller.close();
                } catch {
                  /* already closed */
                }
              }
            },
            cancel() {
              void upstream.body!.cancel().catch(() => undefined);
            },
          });
          return auth.attachCookie(
            new NextResponse(piped as unknown as BodyInit, {
              status: 200,
              headers: {
                "content-type": "text/event-stream; charset=utf-8",
                "cache-control": "no-cache, no-transform",
                "x-accel-buffering": "no",
              },
            }),
          );
        }
        // 404/5xx → old Worker without /jobs/stream: fall through to the
        // poll loop below (still correct, just quota-hungry).
      } catch {
        // Network blip opening the live pipe — fall through to the poll loop.
      }
    }

    const stream = new ReadableStream({
      async start(controller) {
        let cursor = Number(req.nextUrl.searchParams.get("after") ?? "0") || 0;
        const started = Date.now();
        // REAL-TIME BRIDGE (2026-12-26 streaming PRD): the loop LONG-POLLS
        // the Worker — each response returns the INSTANT events land in the
        // Durable Object (the Worker holds the connection up to 20s), and
        // the job record rides the SAME response (no separate status call
        // per cycle — the old fixed 1200ms poll + status round-trip was
        // the transport's batching window). Old Workers that ignore wait=1
        // answer instantly: fall back to a short 300ms interval.
        let longPollSupported = false;
        let lastEmitAt = Date.now();
        try {
          while (!req.signal.aborted && Date.now() - started < 55_000) {
            const polled = await executionManager.pollJobEvents(
              auth.userId,
              jobId,
              cursor,
              workerCtx,
              20_000,
            );
            longPollSupported = polled.longPoll;
            for (const ev of polled.events) {
              // AGENT-EVENT FRAMING (the live-paint fix): emit every event
              // as `event: agent` with the sandbox-vocabulary payload the
              // client decoder (openExecEventStream) + processor speak.
              controller.enqueue(
                encoder.encode(
                  `event: agent\nid: ${ev.seq}\ndata: ${JSON.stringify({
                    type: ev.type,
                    data: ev.data,
                    i: ev.seq,
                    ts: ev.timestamp,
                  })}\n\n`,
                ),
              );
              if (ev.seq > cursor) cursor = ev.seq;
              lastEmitAt = Date.now();
            }
            const job = polled.job;
            if (job && isTerminalJobStatus(job.status)) {
              controller.enqueue(
                encoder.encode(`event: done\ndata: ${JSON.stringify({ status: job.status, job })}\n\n`),
              );
              break;
            }
            if (!job && !polled.jobUnknown) {
              // The Worker CONFIRMED the job does not exist — honest fail.
              controller.enqueue(
                encoder.encode(`event: done\ndata: ${JSON.stringify({ status: "FAILED", job: null })}\n\n`),
              );
              break;
            }
            // polled.jobUnknown === true: transport failed AND the DB mirror
            // had no row — the run almost certainly CONTINUES server-side.
            // The old behavior emitted done{FAILED} right here and
            // permanently killed the client's live view on ONE transient
            // blip mid-run (the "stuck at exactly the point where the user
            // left, neither continues nor stops" report). Keep polling
            // inside this stream's window; the client's adoption loop
            // (exec_get) remains the status source of truth.
            if (Date.now() - lastEmitAt > 15_000) {
              // SSE heartbeat: keeps proxies from reaping a quiet
              // connection during long thinking phases.
              controller.enqueue(encoder.encode(`: heartbeat\n\n`));
              lastEmitAt = Date.now();
            }
            if (!longPollSupported) {
              await new Promise((r) => setTimeout(r, 300));
            }
          }
        } finally {
          try {
            controller.close();
          } catch {
            // already closed
          }
        }
      },
    });
    return auth.attachCookie(
      new NextResponse(stream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
        },
      }),
    );
  }

  if (action === "download") {
    const conversationId = req.nextUrl.searchParams.get("conversationId");
    const mode = req.nextUrl.searchParams.get("mode") ?? "shared";
    const workspaceId = safeWorkspaceId(auth.userId, conversationId, mode);
    const wsRoot = ensureWorkspaceRoot(workspaceId);
    const rel = normalizeRelPath(req.nextUrl.searchParams.get("path") ?? "");
    const target = resolveConfinedPath(wsRoot, rel);
    if (!existsSync(target)) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    if (req.nextUrl.searchParams.get("archive") === "1" || statSync(target).isDirectory()) {
      const zipEntries: Record<string, Uint8Array> = {};
      const walk = walkLocalEntries(target);
      for (const f of walk.files) {
        const clean = f.path.replace(/^\/home\/user\//, "");
        const abs = resolveConfinedPath(target, clean);
        zipEntries[clean] = new Uint8Array(readFileSync(abs));
      }
      const zipped = zipSync(zipEntries);
      return new NextResponse(Buffer.from(zipped), {
        status: 200,
        headers: {
          "content-type": "application/zip",
          "content-disposition": `attachment; filename="${path.basename(target) || "workspace"}.zip"`,
        },
      });
    }
    const bytes = readFileSync(target);
    return new NextResponse(bytes, {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename="${path.basename(target)}"`,
      },
    });
  }

  // No server-side deployment state anymore (BYOK — the record lives in
  // the browser vault). This status endpoint can only report the shape;
  // connected clients read their vault via the Settings UI.
  return auth.attachCookie(
    NextResponse.json({
      ok: false,
      provider: "cloudflare",
      deployment: DISCONNECTED_DEPLOYMENT_VIEW,
    }),
  );
}

export async function POST(req: NextRequest) {
  let body: Record<string, unknown> = {};
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const action = String(body.action ?? "");
  const args = (body.args && typeof body.args === "object" ? body.args : {}) as Record<string, unknown>;
  const conversationId = typeof body.conversationId === "string" ? body.conversationId : null;
  const mode = typeof body.sandboxMode === "string" ? body.sandboxMode : "shared";

  const auth = authorizeCloudflareRequest(
    req,
    typeof body.userId === "string" ? body.userId : null,
  );
  if (!auth.ok) return auth.response;

  const userId = auth.userId;
  // Stateless: the browser-vault worker context rides along with the
  // action so serverless functions can reach the user's Worker.
  const worker = parseWorkerContext(
    typeof body.worker === "object" && body.worker !== null ? (body.worker as Record<string, unknown>) : null,
  );
  // Keep the GET SSE bridge's per-user worker cache warm (see the bridge
  // comment above): exec_create always precedes the stream, so the bridge
  // can reach the Worker without a body of its own.
  cacheWorkerContext(userId, worker);
  const workspaceId =
    (typeof body.sandboxId === "string" && body.sandboxId.trim()) ||
    safeWorkspaceId(userId, conversationId, mode);
  const wsRoot = ensureWorkspaceRoot(workspaceId);

  try {
    switch (action) {
      case "create":
      case "keepalive": {
        return auth.attachCookie(NextResponse.json({ ok: true, sandboxId: workspaceId }));
      }
      case "delete":
      case "reset": {
        if (existsSync(wsRoot)) rmSync(wsRoot, { recursive: true, force: true });
        mkdirSync(wsRoot, { recursive: true });
        return auth.attachCookie(NextResponse.json({ ok: true, sandboxId: workspaceId }));
      }
      case "restart": {
        return auth.attachCookie(NextResponse.json({ ok: true, sandboxId: workspaceId }));
      }
      case "list_files": {
        const rel = normalizeRelPath(args.path ?? "");
        const dir = resolveConfinedPath(wsRoot, rel);
        if (!existsSync(dir)) return auth.attachCookie(NextResponse.json({ sandboxId: workspaceId, files: [] }));
        const files = readdirSync(dir, { withFileTypes: true })
          .filter((e) => e.name !== ".git" && e.name !== "node_modules")
          .map((e) => {
            const r = rel ? `${rel}/${e.name}` : e.name;
            const full = path.join(dir, e.name);
            return {
              name: e.name,
              path: `/home/user/${r}`,
              type: e.isDirectory() ? ("dir" as const) : ("file" as const),
              size: e.isFile() ? statSync(full).size : 0,
            };
          });
        return auth.attachCookie(NextResponse.json({ sandboxId: workspaceId, files }));
      }
      case "walk_files": {
        const { files } = walkLocalEntries(wsRoot);
        return auth.attachCookie(NextResponse.json({ sandboxId: workspaceId, files }));
      }
      case "walk_dirs": {
        const { dirs } = walkLocalEntries(wsRoot);
        return auth.attachCookie(NextResponse.json({ sandboxId: workspaceId, dirs }));
      }
      case "walk_hashed": {
        const { files } = walkLocalEntries(wsRoot, wsRoot, "", [], [], true);
        return auth.attachCookie(NextResponse.json({ sandboxId: workspaceId, files }));
      }
      case "read_file": {
        const rel = normalizeRelPath(args.path ?? "");
        const target = resolveConfinedPath(wsRoot, rel);
        if (existsSync(target) && statSync(target).isFile()) {
          return auth.attachCookie(
            NextResponse.json({ sandboxId: workspaceId, content: readFileSync(target, "utf8") }),
          );
        }
        if (worker) {
          const cfRes = await callWorkerSigned(
            worker.workerUrl,
            worker.workerAuthSecret,
            `/workspace/files?workspaceId=${encodeURIComponent(workspaceId)}&path=${encodeURIComponent(rel)}`,
          ).catch(() => null);
          if (cfRes?.ok) {
            const data = (await cfRes.json()) as { content?: string };
            return auth.attachCookie(NextResponse.json({ sandboxId: workspaceId, content: data.content ?? "" }));
          }
        }
        return NextResponse.json({ error: `File not found: ${rel}` }, { status: 404 });
      }
      case "read_bytes": {
        const rel = normalizeRelPath(args.path ?? "");
        const target = resolveConfinedPath(wsRoot, rel);
        if (!existsSync(target)) {
          return NextResponse.json({ error: `File not found: ${rel}` }, { status: 404 });
        }
        return auth.attachCookie(
          NextResponse.json({ sandboxId: workspaceId, base64: readFileSync(target).toString("base64") }),
        );
      }
      case "read_batch": {
        const paths = Array.isArray(args.paths) ? (args.paths as string[]) : [];
        const out: Record<string, string> = {};
        for (const p of paths) {
          try {
            const rel = normalizeRelPath(p);
            const target = resolveConfinedPath(wsRoot, rel);
            if (existsSync(target) && statSync(target).isFile()) {
              out[p] = readFileSync(target, "utf8");
            }
          } catch {
            // skip invalid path
          }
        }
        return auth.attachCookie(NextResponse.json({ sandboxId: workspaceId, files: out }));
      }
      case "write_file": {
        const rel = normalizeRelPath(args.path ?? "");
        const content = String(args.content ?? "");
        const target = resolveConfinedPath(wsRoot, rel);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, content, "utf8");
        void syncWriteToCloudflare(worker, workspaceId, rel, content);
        return auth.attachCookie(NextResponse.json({ ok: true, sandboxId: workspaceId }));
      }
      case "batch_write": {
        const files = Array.isArray(args.files)
          ? (args.files as Array<{ path: string; content: string }>)
          : [];
        for (const f of files) {
          const rel = normalizeRelPath(f.path);
          const target = resolveConfinedPath(wsRoot, rel);
          mkdirSync(path.dirname(target), { recursive: true });
          writeFileSync(target, f.content ?? "", "utf8");
          void syncWriteToCloudflare(worker, workspaceId, rel, f.content ?? "");
        }
        return auth.attachCookie(NextResponse.json({ ok: true, sandboxId: workspaceId, count: files.length }));
      }
      case "batch_write_bytes": {
        const files = Array.isArray(args.files)
          ? (args.files as Array<{ path: string; base64: string }>)
          : [];
        for (const f of files) {
          const rel = normalizeRelPath(f.path);
          const target = resolveConfinedPath(wsRoot, rel);
          mkdirSync(path.dirname(target), { recursive: true });
          writeFileSync(target, Buffer.from(f.base64 ?? "", "base64"));
        }
        return auth.attachCookie(NextResponse.json({ ok: true, sandboxId: workspaceId, count: files.length }));
      }
      case "delete_file": {
        const rel = normalizeRelPath(args.path ?? "");
        const target = resolveConfinedPath(wsRoot, rel);
        if (existsSync(target)) rmSync(target, { recursive: true, force: true });
        void syncDeleteToCloudflare(worker, workspaceId, rel);
        return auth.attachCookie(NextResponse.json({ ok: true, sandboxId: workspaceId }));
      }
      case "mkdir": {
        const rel = normalizeRelPath(args.path ?? "");
        const target = resolveConfinedPath(wsRoot, rel);
        mkdirSync(target, { recursive: true });
        return auth.attachCookie(NextResponse.json({ ok: true, sandboxId: workspaceId }));
      }
      case "search_files": {
        const query = String(args.query ?? "").toLowerCase();
        const { files } = walkLocalEntries(wsRoot);
        const matches: Array<{ path: string; line: number; text: string }> = [];
        for (const f of files) {
          if (!query) continue;
          const rel = normalizeRelPath(f.path);
          const target = resolveConfinedPath(wsRoot, rel);
          const lines = readFileSync(target, "utf8").split("\n");
          for (let i = 0; i < lines.length; i += 1) {
            if ((lines[i] ?? "").toLowerCase().includes(query)) {
              matches.push({ path: f.path, line: i + 1, text: (lines[i] ?? "").slice(0, 180) });
              if (matches.length >= 60) break;
            }
          }
          if (matches.length >= 60) break;
        }
        return auth.attachCookie(NextResponse.json({ sandboxId: workspaceId, matches }));
      }
      case "backup_files": {
        const { files } = walkLocalEntries(wsRoot);
        const out = files.slice(0, 200).map((f) => ({
          path: f.path.replace(/^\/home\/user\//, ""),
          content: readFileSync(resolveConfinedPath(wsRoot, normalizeRelPath(f.path)), "utf8"),
        }));
        return auth.attachCookie(NextResponse.json({ sandboxId: workspaceId, files: out }));
      }
      case "restore_files": {
        const files = Array.isArray(args.files)
          ? (args.files as Array<{ path: string; content: string }>)
          : [];
        for (const f of files) {
          const rel = normalizeRelPath(f.path);
          const target = resolveConfinedPath(wsRoot, rel);
          mkdirSync(path.dirname(target), { recursive: true });
          writeFileSync(target, f.content ?? "", "utf8");
          void syncWriteToCloudflare(worker, workspaceId, rel, f.content ?? "");
        }
        return auth.attachCookie(NextResponse.json({ ok: true, sandboxId: workspaceId, restored: files.length }));
      }
      case "exec": {
        const command = String(args.command ?? "").trim();
        if (!command) return NextResponse.json({ error: "command required" }, { status: 400 });
        const cwd = args.cwd ? resolveConfinedPath(wsRoot, normalizeRelPath(args.cwd)) : wsRoot;
        const timeoutMs = Math.min(Number(args.timeout ?? 60) * 1000 || 60_000, 120_000);
        try {
          const { stdout, stderr } = await execAsync(command, { cwd, timeout: timeoutMs });
          return auth.attachCookie(NextResponse.json({ sandboxId: workspaceId, stdout, stderr, exit_code: 0 }));
        } catch (err) {
          const e = err as { stdout?: string; stderr?: string; code?: number; message?: string };
          return auth.attachCookie(
            NextResponse.json({
              sandboxId: workspaceId,
              stdout: e.stdout ?? "",
              stderr: e.stderr ?? (e.message || "Command failed"),
              exit_code: typeof e.code === "number" ? e.code : 1,
            }),
          );
        }
      }
      case "run_python": {
        const code = String(args.code ?? "");
        try {
          const { stdout, stderr } = await execAsync(`python3 -c ${JSON.stringify(code)}`, {
            cwd: wsRoot,
            timeout: 60_000,
          });
          return auth.attachCookie(NextResponse.json({ sandboxId: workspaceId, stdout, stderr, exit_code: 0 }));
        } catch (err) {
          const e = err as { stdout?: string; stderr?: string; code?: number; message?: string };
          return auth.attachCookie(
            NextResponse.json({
              sandboxId: workspaceId,
              stdout: e.stdout ?? "",
              stderr: e.stderr ?? (e.message || "Python execution failed"),
              exit_code: typeof e.code === "number" ? e.code : 1,
            }),
          );
        }
      }
      case "exec_create": {
        const executionId = String(args.executionId ?? "");
        const cfg = (args.config && typeof args.config === "object" ? args.config : {}) as Record<string, unknown>;
        // WORKER AUTO-UPGRADE (the "1-minute answers + file-tools-only"
        // root cause): the user's Worker keeps whatever bundle it was
        // DEPLOYED with — the app never updated it after setup, so every
        // streaming/tool fix shipped later never reached it. Before a job
        // is submitted, compare the deployed build (GET /health) with the
        // bundle this app carries and auto-redeploy stale Workers (the
        // same flow as Settings → Redeploy, same bindings, secret NOT
        // rotated). Never blocks the job — an upgrade failure proceeds
        // on the old code and only flags the response.
        let workerUpgraded = false;
        let needsWorkerUpgrade = false;
        if (worker) {
          try {
            const upgrade = await ensureWorkerCurrent({
              userId,
              worker,
              record: workerRecordFromBody(body.workerRecord),
              e2bApiKey: typeof cfg.e2b_api_key === "string" ? cfg.e2b_api_key : null,
            });
            workerUpgraded = upgrade.upgraded;
            needsWorkerUpgrade = upgrade.needsUpgrade;
            if (workerUpgraded) {
              console.log(
                `[sandbox] exec_create: auto-upgraded stale Cloudflare Worker for user ${userId} → build ${upgrade.buildId}`,
              );
            } else if (needsWorkerUpgrade) {
              console.warn(
                `[sandbox] exec_create: user ${userId}'s Cloudflare Worker is a stale build (${upgrade.buildId ?? "?"}) and could not auto-upgrade (${upgrade.error ?? "missing full deployment record or E2B key"}) — job submitted on the old code`,
              );
            }
          } catch (err) {
            console.warn(
              `[sandbox] exec_create: worker upgrade check failed (${err instanceof Error ? err.message : String(err)}) — proceeding`,
            );
          }
        }
        const submitRes = await executionManager.submitJob({
          jobId: executionId || undefined,
          userId: typeof cfg.user_id === "string" && cfg.user_id ? cfg.user_id : userId,
          conversationId: String(cfg.conversation_id ?? conversationId ?? ""),
          workspaceId,
          executionMode: "background",
          userMessage: String(cfg.prompt ?? ""),
          systemPrompt: typeof cfg.system_prompt === "string" ? cfg.system_prompt : undefined,
          history: execCreateHistoryFromConfig(cfg),
          provider: {
            chatUrl: String(cfg.chat_url ?? ""),
            apiKey: typeof cfg.api_key === "string" ? cfg.api_key : undefined,
            model: String(cfg.model ?? ""),
            fallbackModels: Array.isArray(cfg.fallback_models)
              ? (cfg.fallback_models as string[])
              : undefined,
            temperature: typeof cfg.temperature === "number" ? cfg.temperature : undefined,
          },
          maxRounds: typeof cfg.max_rounds === "number" ? cfg.max_rounds : 24,
          hfRepo: typeof cfg.hf_repo === "string" ? cfg.hf_repo : undefined,
          // Follow-up PRD: the browser-vault E2B key rides with the job so
          // the Worker can drive the E2B sandbox even without its
          // E2B_API_KEY secret (independent recovery paths).
          e2bApiKey: typeof cfg.e2b_api_key === "string" ? cfg.e2b_api_key : undefined,
          // The app's public origin — the Worker's `search` tool calls the
          // app's own /api/search engine so web research works headless
          // (the same proxy the E2B lane's runner uses). Server-side:
          // APP_URL env wins (stable across preview domains), else the
          // request origin.
          appUrl: process.env.APP_URL?.trim() || req.nextUrl.origin,
          worker: worker ?? undefined,
        });
        return auth.attachCookie(
          NextResponse.json({
            started: submitRes.accepted,
            queued: submitRes.status === "QUEUED",
            executionId: submitRes.jobId,
            sandboxId: workspaceId,
            job: submitRes.job,
            workerUpgraded,
            needsWorkerUpgrade,
          }),
        );
      }
      case "exec_get": {
        const executionId = String(args.executionId ?? "");
        const job = await executionManager.getJobStatus(userId, executionId, worker);
        if (!job) {
          return auth.attachCookie(
            NextResponse.json({
              notFound: true,
              sandboxId: workspaceId,
              runnerAlive: false,
              terminal: false,
              meta: null,
              statusProjection: null,
              result: null,
            }),
          );
        }
        const terminal = isTerminalJobStatus(job.status);
        const mappedState =
          job.status === "CANCELLED"
            ? "cancelled"
            : job.status === "FAILED"
              ? "failed"
              : job.status === "COMPLETED"
                ? "completed"
                : job.status === "QUEUED" || job.status === "CREATED"
                  ? "queued"
                  : job.status === "STARTING"
                    ? "starting"
                    : "running";
        return auth.attachCookie(
          NextResponse.json({
            notFound: false,
            sandboxId: workspaceId,
            runnerAlive: !terminal,
            terminal,
            meta: {
              state: mappedState,
              run_id: job.id,
              exec_id: job.id,
              conversation_id: job.conversationId,
              checkpoint_id: job.checkpointId,
            },
            statusProjection: {
              status: mappedState === "cancelled" ? "stopped" : mappedState === "queued" ? "starting" : mappedState,
              round: job.currentRound,
              error: job.error,
              finished_at: job.completedAt ? Date.parse(job.completedAt) : null,
            },
            result: job.result
              ? {
                  content: job.result.content,
                  thinking: job.result.thinking,
                  toolCalls: job.result.toolCalls,
                  modifiedFiles: job.result.modifiedFiles,
                }
              : null,
          }),
        );
      }
      case "exec_events": {
        const executionId = String(args.executionId ?? "");
        const after = Number(args.after ?? 0) || 0;
        const events = await executionManager.getJobEvents(userId, executionId, after, worker);
        const maxSeq = events.length ? events[events.length - 1]!.seq : after;
        return auth.attachCookie(NextResponse.json({ events, seq: maxSeq, next_seq: maxSeq }));
      }
      case "exec_cancel": {
        const executionId = String(args.executionId ?? "");
        const cancelled = await executionManager.cancelJob(userId, executionId, worker);
        return auth.attachCookie(NextResponse.json(cancelled));
      }
      case "exec_recover": {
        const executionId = String(args.executionId ?? "");
        const res = await recoverJobIfStalled(userId, executionId, worker);
        return auth.attachCookie(NextResponse.json(res));
      }
      case "exec_list": {
        const conv = typeof args.conversationId === "string" ? args.conversationId : null;
        const jobs = await executionManager.listJobs(userId, conv);
        return auth.attachCookie(NextResponse.json({ executions: jobs, sandboxId: workspaceId }));
      }
      case "exec_operations":
      case "exec_diagnostics": {
        const executionId = String(args.executionId ?? "");
        const events = await executionManager.getJobEvents(userId, executionId, 0, worker);
        return auth.attachCookie(NextResponse.json({ operations: events, sandboxId: workspaceId }));
      }
      case "agent_deploy":
      case "agent_stop": {
        return auth.attachCookie(NextResponse.json({ ok: true, sandboxId: workspaceId }));
      }
      case "agent_status": {
        const jobs = await executionManager.listJobs(userId, conversationId);
        const latest = jobs[0];
        return auth.attachCookie(
          NextResponse.json({
            sandboxId: workspaceId,
            runnerAlive: latest ? !isTerminalJobStatus(latest.status) : false,
            status: latest
              ? {
                  status: latest.status.toLowerCase(),
                  exec_id: latest.id,
                  round: latest.currentRound,
                  error: latest.error,
                }
              : null,
          }),
        );
      }
      case "sched_list":
      case "sched_queue":
      case "sched_history":
      case "sched_tick": {
        return auth.attachCookie(NextResponse.json({ ok: true, tasks: [], items: [], sandboxId: workspaceId }));
      }
      default: {
        return auth.attachCookie(NextResponse.json({ ok: true, sandboxId: workspaceId }));
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}
