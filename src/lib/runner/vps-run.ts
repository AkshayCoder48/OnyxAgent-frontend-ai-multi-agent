/**
 * VPS RUN (client) — dispatch, observe and land VPS Runner jobs
 * (Multi-Runner PRD §5/§6/§7). The lean mirror of the E2B detached lane:
 * the SAME processor/mapper seam, so a VPS turn renders exactly like a
 * foreground one.
 *
 * Division of responsibility (PRD §5: "the frontend is a monitoring and
 * interaction interface, not the execution environment"):
 *   • startVpsRun  — POST /api/runner/jobs (durable record FIRST), persist
 *     a Dexie row + a localStorage stream ref (the reconnect pointers).
 *   • adoptVpsRun — open the SSE stream with the `after` cursor: replay
 *     the missed tail, then the live tail, then the terminal marker. On a
 *     drop it reconnects from the last seen event id — exactly-once, never
 *     a restart from the beginning.
 *   • landing     — flush the processor, write the settled assistant row
 *     (+ exec summary), settle the Dexie run row.
 *
 * A lost stream NEVER fails a job: the runner keeps executing on the VPS
 * (durable event log), the adopt loop keeps retrying while this tab is
 * open, and a page reload re-adopts from the persisted pointers.
 */

import { nanoid } from "nanoid";
import type { RunnerStreamEvent, VpsJobRecord, VpsStoredConfig } from "@/lib/runner/types";
import { isVpsJobTerminal } from "@/lib/runner/types";
import { getVpsStoredConfig, encodeVpsAuth } from "@/lib/runner/vps-config";
import { getDB } from "@/lib/db";
import type { VpsRunRow } from "@/lib/db";
import { useRunnerStore } from "@/stores/runner-store";

/* ── stream refs (localStorage — survives Dexie failures) ──────────────── */

const STREAM_REF_PREFIX = "onyx-vps-stream:";
const STREAM_REF_MAX_AGE_MS = 24 * 60 * 60_000; // a VPS job can run 24/7

export interface VpsStreamRef {
  jobId: string;
  updatedAt: number;
}

export function readVpsStreamRef(conversationId: string): VpsStreamRef | null {
  try {
    const raw = localStorage.getItem(STREAM_REF_PREFIX + conversationId);
    if (!raw) return null;
    const ref = JSON.parse(raw) as VpsStreamRef;
    return typeof ref?.jobId === "string" && ref.jobId ? ref : null;
  } catch {
    return null;
  }
}

export function writeVpsStreamRef(conversationId: string, jobId: string): void {
  try {
    localStorage.setItem(
      STREAM_REF_PREFIX + conversationId,
      JSON.stringify({ jobId, updatedAt: Date.now() } satisfies VpsStreamRef),
    );
  } catch {
    /* best-effort */
  }
}

export function clearVpsStreamRef(conversationId: string): void {
  try {
    localStorage.removeItem(STREAM_REF_PREFIX + conversationId);
  } catch {
    /* best-effort */
  }
}

/* ── dispatch ───────────────────────────────────────────────────────────── */

export interface StartVpsRunInput {
  userId: string;
  conversationId: string;
  prompt: string;
  systemPrompt: string;
  chatUrl: string;
  apiKey: string;
  model: string;
  fallbackModels?: readonly string[];
  temperature?: number | null;
  maxRounds?: number;
  history: Array<{ role: string; content: string }>;
}

export interface StartVpsRunResult {
  ok: boolean;
  jobId: string;
  error?: string;
}

export async function startVpsRun(input: StartVpsRunInput): Promise<StartVpsRunResult> {
  const stored = await getVpsStoredConfig(input.userId);
  if (!stored) {
    return { ok: false, jobId: "", error: "VPS Runner is not connected" };
  }
  const jobId = `vps_${nanoid(12)}`;
  let created: { ok?: boolean; error?: string } = {};
  try {
    const res = await fetch("/api/runner/jobs", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-vps-auth": encodeVpsAuth(stored),
      },
      body: JSON.stringify({
        jobId,
        chatId: input.conversationId,
        conversationId: input.conversationId,
        prompt: input.prompt,
        systemPrompt: input.systemPrompt,
        chatUrl: input.chatUrl,
        apiKey: input.apiKey,
        model: input.model,
        fallbackModels: input.fallbackModels ?? [],
        temperature: input.temperature ?? null,
        maxRounds: input.maxRounds ?? 400,
        history: input.history,
      }),
    });
    created = (await res.json()) as { ok?: boolean; error?: string };
    if (!res.ok || !created.ok) {
      return {
        ok: false,
        jobId: "",
        error: created.error ?? `The VPS runner rejected the job (HTTP ${res.status})`,
      };
    }
  } catch (err) {
    return {
      ok: false,
      jobId: "",
      error: `Could not reach the backend to dispatch the VPS job: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }

  // Durable pointers FIRST (the retired E2B lane's hard-won lesson): the
  // Dexie row + the localStorage stream ref are what a reload re-adopts
  // from.
  const now = Date.now();
  const row: VpsRunRow = {
    id: jobId,
    user_id: input.userId,
    conversation_id: input.conversationId,
    status: "running",
    prompt: input.prompt,
    provider_model: input.model,
    chat_url: input.chatUrl,
    started_at: now,
    updated_at: now,
  };
  try {
    await getDB().vps_runs.put(row);
  } catch {
    /* the stream ref still points at the run */
  }
  writeVpsStreamRef(input.conversationId, jobId);
  useRunnerStore.getState().setJob(input.conversationId, jobId);
  return { ok: true, jobId };
}

/* ── durable-row helpers ────────────────────────────────────────────────── */

export async function getVpsRunForConversation(
  userId: string,
  conversationId: string,
): Promise<VpsRunRow | null> {
  try {
    const rows = await getDB().vps_runs
      .where("conversation_id")
      .equals(conversationId)
      .toArray();
    const vpsRows = rows.filter((r) => r.user_id === userId);
    vpsRows.sort((a, b) => b.started_at - a.started_at);
    return vpsRows[0] ?? null;
  } catch {
    return null;
  }
}

async function patchVpsRunRow(
  jobId: string,
  patch: Partial<VpsRunRow>,
): Promise<void> {
  try {
    await getDB().vps_runs.update(jobId, { ...patch, updated_at: Date.now() });
  } catch {
    /* best-effort */
  }
}

/* ── the observer loop ──────────────────────────────────────────────────── */

export interface AdoptVpsRunOptions {
  userId: string;
  conversationId: string;
  /** The placeholder assistant bubble the streamed events render into. */
  messageId: string | null;
  jobId: string;
  /** Stored VPS config (resolved by the caller). */
  stored: VpsStoredConfig;
  isCancelled: () => boolean;
  /** Every replayed + live runner event (already mapped to the E2B
   * vocabulary — feed through sandboxEventFeeder). */
  onEvent: (ev: RunnerStreamEvent) => void;
  /** Status heartbeat for the working indicator. */
  onProgress?: (job: VpsJobRecord) => void;
  /** FINALIZING — flush the processor's buffered deltas + checkpoint the
   * streamed state BEFORE the terminal landing reads it. */
  flushBeforeLand: () => Promise<void>;
  /** LIVE-STATE SOURCE — the processor's streamed message (content,
   * thinking, parts) — the landing's first choice over the raw result. */
  getLiveStreamedState: () => {
    content: string;
    thinking: string;
    parts: import("@/types").MessagePart[];
  } | null;
}

export interface AdoptVpsRunResult {
  status: "completed" | "failed" | "cancelled" | "detached";
  cancelled: boolean;
  error?: string | null;
}

const FAST_RETRY_MS = 2500;
const SLOW_RETRY_MS = 30_000;
const FAST_RETRY_WINDOW_MS = 10 * 60_000;

export async function adoptVpsRun(opts: AdoptVpsRunOptions): Promise<AdoptVpsRunResult> {
  const authHeaders = { "x-vps-auth": encodeVpsAuth(opts.stored) };
  let cursor = 0;
  let firstFailureAt: number | null = null;
  let lastStatus: VpsJobRecord | null = null;

  const fetchJob = async (): Promise<VpsJobRecord | null> => {
    try {
      const res = await fetch(`/api/runner/jobs/${encodeURIComponent(opts.jobId)}`, {
        headers: authHeaders,
        cache: "no-store",
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { ok: boolean; job?: VpsJobRecord };
      return body.job ?? null;
    } catch {
      return null;
    }
  };

  /** Drain the FULL event log tail past the cursor (terminal path —
   * guarantees the processor saw every event before landing). */
  const drainEvents = async (): Promise<void> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(
          `/api/runner/jobs/${encodeURIComponent(opts.jobId)}/events?after=${cursor}`,
          { headers: authHeaders, cache: "no-store" },
        );
        if (!res.ok) break;
        const body = (await res.json()) as {
          events: RunnerStreamEvent[];
          lastSeq: number;
        };
        for (const ev of body.events) {
          if (ev.i > cursor) {
            cursor = ev.i;
            opts.onEvent(ev);
          }
        }
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  };

  const land = async (
    status: "completed" | "failed" | "cancelled",
    job: VpsJobRecord | null,
  ): Promise<AdoptVpsRunResult> => {
    await drainEvents();
    await opts.flushBeforeLand();
    const live = opts.getLiveStreamedState();

    // THE LANDED ROW — the streamed timeline the processor assembled is
    // the first choice (it is exactly what the user watched); the raw
    // result.content covers a turn whose stream the UI never saw.
    const finalContent = live && (live.content || live.parts?.length) ? live.content : (job?.result?.content ?? "");
    const startedAt = job?.startedAt ?? Date.now();
    const durationMs = Math.max(0, (job?.finishedAt ?? Date.now()) - startedAt);
    try {
      const { conversationService } = await import("@/lib/services");
      if (opts.conversationId && opts.messageId) {
        await conversationService.saveAgentCheckpoint(
          opts.conversationId,
          opts.userId,
          opts.messageId,
          {
            content: finalContent,
            thinking: live?.thinking || undefined,
            parts: live?.parts ?? [],
            isStreaming: false,
          },
        );
        // exec summary card (See Raw / task preview) — same shape as the
        // E2B lane's landed rows.
        await getDB().messages.update(opts.messageId, {
          exec_summary: {
            execId: opts.jobId,
            sandboxId: "vps",
            state: status,
            startedAt,
            durationMs,
            rounds: job?.rounds ?? 0,
            toolCount: job?.toolCount ?? 0,
            files: [],
            error: job?.error ?? null,
          },
        } as never);
      }
    } catch {
      /* best-effort — the streamed row may already be settled */
    }
    await patchVpsRunRow(opts.jobId, {
      status: status === "completed" ? "completed" : status === "failed" ? "failed" : "cancelled",
      result_message_id: opts.messageId,
      finished_at: Date.now(),
      error: job?.error ?? null,
    });
    clearVpsStreamRef(opts.conversationId);
    useRunnerStore.getState().clearJob(opts.conversationId);
    return { status, cancelled: status === "cancelled", error: job?.error ?? null };
  };

  // ── main loop: SSE with cursor replay + reconnect ─────────────────────
  while (!opts.isCancelled()) {
    let job = await fetchJob();
    if (job && isVpsJobTerminal(job.status)) {
      return land(job.status as "completed" | "failed" | "cancelled", job);
    }
    if (job) {
      lastStatus = job;
      opts.onProgress?.(job);
    }

    // Watch the stream until it ends (terminal marker) or drops.
    let streamEnded = false;
    try {
      const res = await fetch(
        `/api/runner/jobs/${encodeURIComponent(opts.jobId)}/stream?after=${cursor}`,
        { headers: authHeaders, cache: "no-store" },
      );
      if (!res.ok || !res.body) throw new Error(`stream HTTP ${res.status}`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      firstFailureAt = null; // the stream is alive
      while (true) {
        if (opts.isCancelled()) {
          try {
            reader.cancel();
          } catch {
            /* ignore */
          }
          // Cooperative cancel through the daemon.
          void fetch(`/api/runner/jobs/${encodeURIComponent(opts.jobId)}/cancel`, {
            method: "POST",
            headers: authHeaders,
          }).catch(() => undefined);
          await patchVpsRunRow(opts.jobId, { status: "cancelled", finished_at: Date.now() });
          clearVpsStreamRef(opts.conversationId);
          useRunnerStore.getState().clearJob(opts.conversationId);
          return { status: "cancelled", cancelled: true };
        }
        const { done, value } = await reader.read();
        if (done) {
          streamEnded = true;
          break;
        }
        buf += decoder.decode(value, { stream: true });
        const blocks = buf.split("\n\n");
        buf = blocks.pop() || "";
        for (const block of blocks) {
          for (const line of block.split("\n")) {
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (!payload) continue;
            let ev: RunnerStreamEvent;
            try {
              ev = JSON.parse(payload) as RunnerStreamEvent;
            } catch {
              continue;
            }
            if (ev.type === "done") {
              // Terminal marker — the authoritative landing reads the job
              // record + drains any missed events.
              job = await fetchJob();
              if (job) {
                return land(
                  (job.status as "completed" | "failed" | "cancelled") ?? "failed",
                  job,
                );
              }
              streamEnded = true;
              break;
            }
            if (typeof ev.i === "number" && ev.i > cursor) {
              cursor = ev.i;
              opts.onEvent(ev);
            }
          }
          if (streamEnded) break;
        }
        if (streamEnded) break;
      }
    } catch {
      /* stream dropped — reconnect below */
    }

    if (opts.isCancelled()) continue; // the top of the loop handles it

    if (streamEnded) {
      // Clean end without a done marker: check the authoritative status.
      const final = await fetchJob();
      if (final && isVpsJobTerminal(final.status)) {
        return land(final.status as "completed" | "failed" | "cancelled", final);
      }
    }

    // ── reconnect with backoff (PRD §7/§9): fast while fresh, slow when
    // the VPS has been unreachable for a while. NEVER fails the job.
    if (firstFailureAt === null) firstFailureAt = Date.now();
    const fast = Date.now() - firstFailureAt < FAST_RETRY_WINDOW_MS;
    await new Promise((r) => setTimeout(r, fast ? FAST_RETRY_MS : SLOW_RETRY_MS));
    // Reconnect loop continues from `cursor` — replay picks up exactly
    // where the drop happened, never from the beginning.
    void lastStatus;
  }

  // isCancelled() flipped without the stream noticing — treat as user stop.
  void fetch(`/api/runner/jobs/${encodeURIComponent(opts.jobId)}/cancel`, {
    method: "POST",
    headers: authHeaders,
  }).catch(() => undefined);
  await patchVpsRunRow(opts.jobId, { status: "cancelled", finished_at: Date.now() });
  clearVpsStreamRef(opts.conversationId);
  useRunnerStore.getState().clearJob(opts.conversationId);
  return { status: "cancelled", cancelled: true };
}
