/**
 * OAR RUN LANE — the app side of Onyx Agent Runtime mode.
 *
 * DESIGN (maximum reuse, per the PRD's "avoid duplicate implementations"):
 * the OAR lane is the EXISTING detached lane with exactly two things
 * swapped:
 *
 *  1. SUBMISSION: instead of exec_create through the app's serverless E2B
 *     route, the browser POSTs the SAME run config (buildDetachedRunConfig
 *     — one config contract) directly to the user's own OAR server with
 *     the vault bearer token. OAR then drives the SAME headless runner in
 *     the SAME sandbox.
 *  2. LIVE EVENTS: adoptDetachedRun's `openEventStream` injection replaces
 *     the app's serverless SSE bridge with OAR's SSE stream (events unwrap
 *     to the SAME SandboxStreamEvent vocabulary via __runnerType).
 *
 * Everything else — the sandbox binding, bridged registry tools, the
 * adoption poll, the terminal landing guards, stop/pause, refresh
 * adoption — is the existing machinery, untouched.
 *
 * SANDBOX MAPPING (PRD §8 — single authoritative sandbox, never a second
 * one): the app passes its current shared sandbox id with the job; OAR
 * connects to it. When the app has none yet (fresh install), OAR creates
 * one and the app binds to it via the shared localStorage slot once the
 * job.started event reports it.
 */
import { nanoid } from "nanoid";
import type { DetachedRunRow } from "@/lib/db";
import { buildDetachedRunConfig, saveRunRow, writeStreamRef } from "@/lib/agent/detached-run";
import { getEffectiveE2BKey } from "@/lib/e2b/env-key";
import { sandboxIdStorageKey, evictAllE2BClients } from "@/lib/e2b/client";
import { subscribeOarEvents } from "./oar-client";
import type { OarEvent } from "./oar-types";

import type { StartDetachedRunInput } from "@/lib/agent/detached-run";

export type StartOarRunInput = StartDetachedRunInput & {
  /** OAR connection (url + bearer token) from the settings vault. */
  oar: { serverUrl: string; token: string };
};

export interface StartOarRunResult {
  ok: boolean;
  runId: string;
  jobId: string | null;
  execId: string | null;
  sandboxId: string | null;
  error?: string;
}

/** Read the app's current shared-sandbox binding (free — pure localStorage,
 * exactly what E2BClient loads at construction). */
export function readSharedSandboxSlot(e2bApiKey: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(sandboxIdStorageKey(e2bApiKey, null, "shared"));
  } catch {
    return null;
  }
}

/** Bind the app's shared-sandbox slot to a sandbox OAR created (fresh
 * install case) — the whole existing machinery then connects to it. */
export function bindSharedSandboxSlot(e2bApiKey: string, sandboxId: string): void {
  if (typeof window === "undefined" || !sandboxId) return;
  try {
    const current = readSharedSandboxSlot(e2bApiKey);
    if (current === sandboxId) return;
    window.localStorage.setItem(sandboxIdStorageKey(e2bApiKey, null, "shared"), sandboxId);
    // Cached clients hold the old id in memory — drop them so the next
    // operation reconnects to the OAR sandbox.
    evictAllE2BClients();
  } catch {
    // private mode — best-effort
  }
}

/**
 * Submit a turn to the user's OAR runtime. Mirrors the row in the
 * EXISTING detached_runs table (distinguished by run_config.oar_job_id)
 * so the refresh-adoption path finds it unchanged.
 */
export async function startOarRun(input: StartOarRunInput): Promise<StartOarRunResult> {
  const runId = `run_${nanoid(10)}`;
  const execId = `x_${nanoid(12)}`;
  const e2bKey = await getEffectiveE2BKey(input.userId);
  if (!e2bKey) {
    return {
      ok: false,
      runId,
      jobId: null,
      execId: null,
      sandboxId: null,
      error:
        "OAR mode needs your E2B API key (Settings → API Keys) so this browser can reach the sandbox for bridged tools and adoption.",
    };
  }

  // ONE CONFIG CONTRACT: the exact same shape the existing lane builds.
  const baseConfig = await buildDetachedRunConfig(input, { runId, execId });
  // Single authoritative sandbox (PRD §8): hand OAR the app's shared
  // sandbox id so it connects instead of creating a second sandbox.
  const sharedSandboxId = readSharedSandboxSlot(e2bKey);
  const config = {
    ...baseConfig,
    ...(sharedSandboxId ? { e2b_sandbox_id: sharedSandboxId } : {}),
  } as unknown as Record<string, unknown>;

  const { oarSubmitJob } = await import("./oar-client");
  const submitted = await oarSubmitJob(
    { serverUrl: input.oar.serverUrl, token: input.oar.token },
    {
      userId: input.userId,
      conversationId: input.conversationId,
      prompt: input.prompt,
      model: input.model,
      execId,
      // The run id is the idempotency key: a retried submission (LAN
      // hiccup, double-click) NEVER double-dispatches the turn.
      idempotencyKey: runId,
      runConfig: config,
    },
  );
  if (!submitted.ok) {
    const f = submitted.failure;
    const detail =
      f.kind === "mixed-content"
        ? `This page is served over HTTPS and cannot call the plain-http OAR server (${f.url}). Use the OAR server on the SAME device (localhost) or enable TLS on it (see oar/README).`
        : f.kind === "unreachable"
          ? `The OAR server is not reachable (${f.detail}). Is it running? Check the URL and that both devices are on the same network.`
          : f.kind === "unauthorized"
            ? "The OAR server rejected the auth token — re-copy it from the server's startup output."
            : `The OAR server returned an error (${f.status}: ${f.message}).`;
    return { ok: false, runId, jobId: null, execId: null, sandboxId: null, error: detail };
  }

  const jobId = submitted.value.job.jobId;
  const now = Date.now();
  const seedCount = Array.isArray((config as { seed_messages?: unknown[] }).seed_messages)
    ? (config as { seed_messages: unknown[] }).seed_messages.length
    : -1;

  // Mirror row in the EXISTING detached_runs table (marked oar_job_id) —
  // refresh adoption, stop handling and the workspace lock all find it.
  const row: DetachedRunRow = {
    id: runId,
    user_id: input.userId,
    conversation_id: input.conversationId,
    // The runtime may not have bound the sandbox yet (fresh install) —
    // the job.started event carries it and the openOarEventStream
    // onSandboxId hook binds the app then. Empty means "pending".
    sandbox_id: submitted.value.job.sandboxId ?? sharedSandboxId ?? "",
    exec_id: execId,
    status: "running",
    prompt: input.prompt.slice(0, 4000),
    seed_count: seedCount,
    provider_model: input.model,
    chat_url: input.chatUrl,
    started_at: now,
    updated_at: now,
    run_config: {
      ...config,
      oar_job_id: jobId,
      oar_server_url: input.oar.serverUrl,
      oar_last_sequence: 0,
    },
  };
  await saveRunRow(row);
  writeStreamRef(input.conversationId, {
    runId,
    ...(row.sandbox_id ? { sandboxId: row.sandbox_id } : {}),
    lastEventId: 0,
  });

  const { useDetachedRunStore } = await import("@/stores/detached-run-store");
  const resolvedSandboxId = row.sandbox_id || null;
  useDetachedRunStore.getState().setRun(input.conversationId, {
    runId,
    sandboxId: resolvedSandboxId ?? "",
    status: "running",
    stage: "starting",
    startedAt: now,
  });

  return {
    ok: true,
    runId,
    jobId,
    execId,
    sandboxId: resolvedSandboxId,
  };
}

// ── Event stream adapter ─────────────────────────────────────────────────

/** The runner-event shape the app's existing mappers consume. */
export interface UnwrappedRunnerEvent {
  i: number;
  type: string;
  ts: number;
  data: Record<string, unknown> | null;
}

/**
 * Unwrap one OAR event into the runner's SandboxStreamEvent vocabulary
 * using the __runnerType marker the runtime attaches (lossless round
 * trip — the app's own mapper, mapSandboxStreamEvent, then does exactly
 * what it does for the existing lane). Job lifecycle events (job.*)
 * carry no marker and return null; consumers read them from onJobEvent.
 */
export function oarEventToSandboxStreamEvent(ev: OarEvent): UnwrappedRunnerEvent | null {
  const runnerType = ev.data?.__runnerType;
  if (typeof runnerType !== "string" || !runnerType) return null;
  const data = { ...(ev.data ?? {}) };
  delete data.__runnerType;
  return { i: ev.sequence, type: runnerType, ts: ev.timestamp, data };
}

/**
 * The adoptDetachedRun event-source injection for OAR rows: subscribes to
 * the runtime's SSE (replays strictly after `afterSeq`, then live;
 * auto-reconnects with the resume cursor), unwraps each event, forwards
 * runner events via onEvent and lifecycle events via the optional hooks.
 */
export function openOarEventStream(
  oar: { serverUrl: string; token: string },
  jobId: string,
  afterSeq: number,
  onEvent: (ev: UnwrappedRunnerEvent) => void,
  hooks?: {
    /** job.started's sandboxId (the fresh-install binding case). */
    onSandboxId?: (sandboxId: string) => void;
    /** lifecycle events (job.completed / job.failed / job.cancelled …) */
    onJobEvent?: (ev: OarEvent) => void;
    /** persist the last acknowledged sequence (the resume cursor). */
    onSequence?: (sequence: number) => void;
  },
): (() => void) | null {
  const handle = subscribeOarEvents(oar, jobId, afterSeq, (ev) => {
    hooks?.onSequence?.(ev.sequence);
    if (ev.type === "job.started" && typeof ev.data.sandboxId === "string" && ev.data.sandboxId) {
      hooks?.onSandboxId?.(ev.data.sandboxId);
    }
    hooks?.onJobEvent?.(ev);
    const unwrapped = oarEventToSandboxStreamEvent(ev);
    if (unwrapped) onEvent(unwrapped);
  });
  return () => handle.close();
}
