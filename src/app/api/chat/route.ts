import { after } from "next/server";
import { NextResponse, type NextRequest } from "next/server";
import {
  cancelTurnJob,
  getTurnJob,
  skipToolWait,
  startTurnJob,
  type TurnJob,
} from "@/lib/agent/turn-jobs";
import type { RouterMessage } from "@/lib/agent/router";
import { checkRateLimit, clientIpFrom } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Streaming SSE + (see below) the post-response continuation both draw on
// this budget. 300s matches the sandbox route; plans that cap lower simply
// clamp it.
export const maxDuration = 300;

const MAX_MESSAGES = 16;
const MAX_CHARS = 8000;
const RATE_WINDOW_MS = 60_000;

/**
 * Heartbeat on the client leg: keeps browsers/proxies from idling out while
 * the viewer is attached. The turn itself no longer depends on this
 * connection at all — it runs as a background job and this SSE stream is
 * just a detachable viewer (reattach with turnId + since to replay).
 */
const HEARTBEAT_MS = 10_000;

// PER-IP creation rate limiting (2026-12-21 hacker-audit): the old
// module-global timestamp array was a 30/min limit for the ENTIRE
// deployment — one visitor (or one script) exhausted everyone else's
// quota, and on multi-instance deployments it wasn't even that. The
// shared fixed-window limiter (rate-limit.ts) is per-IP per instance.
const CHAT_CREATE_RATE_LIMIT = 30;
const CHAT_CREATE_RATE_WINDOW_MS = RATE_WINDOW_MS;

interface IncomingMessage {
  role: string;
  content: unknown;
}

interface ChatRequestBody {
  action?: unknown;
  turnId?: unknown;
  toolId?: unknown;
  since?: unknown;
  create?: unknown;
  messages?: unknown;
  model?: unknown;
  resumeFrom?: unknown;
  mode?: unknown;
  workspaceId?: unknown;
}

function sanitizeMessages(
  raw: unknown,
): { messages: RouterMessage[] } | { error: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { error: "A non-empty messages array is required." };
  }
  const messages: RouterMessage[] = [];
  for (const item of raw.slice(-MAX_MESSAGES) as IncomingMessage[]) {
    if (
      (item?.role !== "user" && item?.role !== "assistant") ||
      typeof item?.content !== "string" ||
      item.content.trim().length === 0
    ) {
      return {
        error: "Each message needs a role of user or assistant and non-empty content.",
      };
    }
    if (item.content.length > MAX_CHARS) {
      return { error: "One of the messages is too long. Keep replies under 8000 characters." };
    }
    messages.push({ role: item.role, content: item.content });
  }
  if (messages.length === 0) {
    return { error: "No valid messages were provided." };
  }
  return { messages };
}

function sse(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export async function POST(request: NextRequest) {
  let body: ChatRequestBody;
  try {
    body = (await request.json()) as ChatRequestBody;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  /* ---------------------------------------------------------------- */
  /* Cancel action — user pressed stop (possibly from another tab).   */
  /* Rate-limited: turn ids are guessable-in-principle (timestamp +   */
  /* ~31 bits of base36) — an anonymous caller must not be able to    */
  /* brute-force OTHER users' running turns into cancellation.     */
  /* ---------------------------------------------------------------- */
  if (body.action === "cancel") {
    const rl = checkRateLimit(`chat-cancel:${clientIpFrom(request)}`, 30, 60_000);
    if (!rl.ok) {
      return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    }
    if (typeof body.turnId === "string" && body.turnId.length > 0) {
      cancelTurnJob(body.turnId);
    }
    return NextResponse.json({ ok: true });
  }

  /* ---------------------------------------------------------------- */
  /* Skip-wait action — "Continue while this runs": unblock the      */
  /* pipeline; the tool keeps running detached in the job. Same       */
  /* rate limit as cancel (same brute-force shape).                    */
  /* ---------------------------------------------------------------- */
  if (body.action === "skip_wait") {
    const rl = checkRateLimit(`chat-skip:${clientIpFrom(request)}`, 30, 60_000);
    if (!rl.ok) {
      return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    }
    if (typeof body.turnId === "string" && typeof body.toolId === "string") {
      const skipped = skipToolWait(body.turnId, body.toolId);
      return NextResponse.json({ ok: true, skipped });
    }
    return NextResponse.json({ ok: false, error: "turnId and toolId are required." }, { status: 400 });
  }

  const turnId =
    typeof body.turnId === "string" && body.turnId.trim().length > 0
      ? body.turnId.trim()
      : null;
  const since = typeof body.since === "number" && Number.isFinite(body.since) && body.since >= 0
    ? Math.floor(body.since)
    : 0;
  const create = body.create === true;

  let job: TurnJob | undefined = turnId ? getTurnJob(turnId) : undefined;
  /** True when THIS request created the job — the client must then rebuild its draft from a full replay. */
  let createdHere = false;

  /* ---------------------------------------------------------------- */
  /* Re-attach without a job present: the server restarted or the job */
  /* expired. Tell the client instead of silently restarting the turn */
  /* from scratch — it decides how to rebuild (resumeFrom fallback).  */
  /* ---------------------------------------------------------------- */
  if (!job && !create) {
    return NextResponse.json({ gone: true }, { status: 404 });
  }

  if (!job) {
    // Create a new background job. Rate limit creations only — attaches
    // are free (they must be, reconnects need them).
    const rl = checkRateLimit(
      `chat-create:${clientIpFrom(request)}`,
      CHAT_CREATE_RATE_LIMIT,
      CHAT_CREATE_RATE_WINDOW_MS,
    );
    if (!rl.ok) {
      return NextResponse.json(
        { error: "Too many requests — take a breath and try again in a minute." },
        { status: 429 },
      );
    }

    const parsed = sanitizeMessages(body.messages);
    if ("error" in parsed) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const preference =
      body.model === "fast" || body.model === "balanced" || body.model === "deep"
        ? body.model
        : "auto";
    const resumeFrom =
      typeof body.resumeFrom === "string" && body.resumeFrom.trim().length > 0
        ? body.resumeFrom.trim()
        : null;
    const mode = body.mode === "code" ? "code" : "agent";
    const workspaceId =
      mode === "code" && typeof body.workspaceId === "string" && body.workspaceId.trim().length > 0
        ? body.workspaceId.trim()
        : undefined;

    const id = turnId ?? `turn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    job = startTurnJob(id, parsed.messages, preference, resumeFrom, { mode, workspaceId });
    createdHere = true;
  }

  /* ---------------------------------------------------------------- */
  /* Attach the SSE viewer: replay missed events, then follow live.   */
  /* The job keeps running when this connection drops.                */
  /* ---------------------------------------------------------------- */
  const attachedJob = job;

  /* SERVERLESS CONTINUATION (Vercel). The turn pipeline is a
   * fire-and-forget promise inside this function's process — the
   * platform cannot see it and freezes the invocation as soon as the
   * response completes. That is the "close the tab, the run dies" bug:
   * the SSE viewer IS the response, so a tab close ends it and the
   * in-memory job froze with it a moment later.
   *
   * `after()` anchors the job's completion to the request lifecycle:
   * when the viewer drops (tab close, network cut), the invocation
   * stays alive and keeps executing the pipeline — accumulating events
   * in the job log — until the turn finishes or maxDuration runs out.
   * A returning client reattaches by turnId and replays what it missed
   * (same warm instance: full continuation; different instance: the
   * client's gone → resumeFrom rebuild path takes over).
   *
   * When the viewer stays attached for the whole turn the promise is
   * already settled by the time after() runs it — zero extra cost. On a
   * long-lived server (Docker/next start) this is a harmless no-op: the
   * process never freezes the detached promise anyway. */
  if (!attachedJob.done) {
    after(
      new Promise<void>((resolve) => {
        if (attachedJob.done) return resolve();
        let settled = false;
        const settle = () => {
          if (settled) return;
          settled = true;
          stopTimer();
          unsubscribeHold();
          resolve();
        };
        const unsubscribeHold = attachedJob.subscribe((indexed) => {
          if (
            indexed.event.type === "done" ||
            indexed.event.type === "error" ||
            indexed.event.type === "cancelled"
          ) {
            settle();
          }
        });
        const stopTimer = () => {
          if (timer) clearTimeout(timer);
        };
        // Safety cap: never hold the request context longer than the
        // job's own TTL window (self-hosted servers would otherwise keep
        // the settled-check timer alive for nothing).
        const timer = setTimeout(settle, 16 * 60_000);
        (timer as { unref?: () => void }).unref?.();
      }),
    );
  }

  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let unsubscribe: (() => void) | null = null;
      let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

      const send = (payload: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(sse(payload)));
        } catch {
          // Enqueue failed (viewer gone) — run the FULL cleanup now,
          // not just flip the flag: leaving the heartbeat interval
          // running leaks one timer per dead viewer.
          cleanup();
        }
      };
      const ping = () => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`: ping ${Date.now()}\n\n`));
        } catch {
          cleanup();
        }
      };

      const cleanup = () => {
        closed = true;
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        unsubscribe?.();
        unsubscribe = null;
        request.signal.removeEventListener("abort", onClientAbort);
        try {
          controller.close();
        } catch {
          // already closed
        }
      };
      const onClientAbort = () => cleanup();
      request.signal.addEventListener("abort", onClientAbort, { once: true });

      // If the client's cursor is ahead of this job's log (server restarted
      // and a new, shorter log exists under the same id), or this request
      // just created the job, tell it to reset its local draft — the replay
      // from 0 rebuilds the full state.
      const reset = createdHere || since > attachedJob.events.length;
      send({ type: "hello", turnId: attachedJob.id, reset });

      // Snapshot the log length BEFORE subscribing; between subscribe() and
      // the manual replay no appends can interleave (single-threaded JS),
      // so indices >= snapshotLength always arrive via the subscriber.
      const snapshotLength = attachedJob.events.length;
      unsubscribe = attachedJob.subscribe((indexed) => {
        if (indexed.index < snapshotLength) return;
        send({ ...indexed.event, index: indexed.index });
        if (
          indexed.event.type === "done" ||
          indexed.event.type === "error" ||
          indexed.event.type === "cancelled"
        ) {
          // Terminal event flushed — close the viewer. The job's own
          // bookkeeping already ran by the time this callback returns.
          setTimeout(cleanup, 0);
        }
      });

      const replayFrom = reset ? 0 : since;
      for (let i = replayFrom; i < snapshotLength; i++) {
        const indexed = attachedJob.events[i];
        if (!indexed) continue; // i < snapshotLength bounds it — TS-only guard
        send({ ...indexed.event, index: indexed.index });
      }

      if (attachedJob.done) {
        cleanup();
        return;
      }

      heartbeatTimer = setInterval(ping, HEARTBEAT_MS);
    },
  });

  return new NextResponse(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
