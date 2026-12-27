/**
 * SSE transport (PRD §10) — GET /oar/jobs/:jobId/events.
 *
 * Semantics:
 *  · connect → replay every persisted event AFTER the client's acknowledged
 *    sequence (the SSE `Last-Event-ID` header or `?after=` param) — the
 *    union of any two connections is exactly the event log, no gaps, no
 *    duplicates (the client dedupes on sequence);
 *  · then stream live events as they are persisted;
 *  · comment heartbeats every 15s keep proxies from reaping quiet
 *    connections (long tool executions);
 *  · the connection NEVER drives execution — closing it is a no-op for
 *    the job (PRD §7 background independence).
 */
import type { EventStore } from "./event-store.js";
import type { OarJob } from "../protocol.js";
import { TERMINAL_JOB_STATUSES } from "../protocol.js";

export interface SseHandle {
  start(): Promise<void>;
}

export function openJobStream(opts: {
  events: EventStore;
  job: OarJob;
  afterSeq: number;
  onClose: () => void;
  send: (chunk: string) => void;
  close: () => void;
  isTerminal: () => boolean;
  heartbeatMs?: number;
}): SseHandle {
  const { events, job, afterSeq } = opts;
  let closed = false;
  let unsubscribe: (() => void) | null = null;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let terminalGrace: NodeJS.Timeout | null = null;

  const frame = (type: string, seq: number, data: Record<string, unknown>): string =>
    `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`;

  const start = async (): Promise<void> => {
    if (closed) return;
    // 1. Replay the missing tail first, strictly ordered.
    for (const ev of events.eventsAfter(job.jobId, afterSeq)) {
      opts.send(frame(ev.type, ev.sequence, { ...ev.data, jobId: ev.jobId, sessionId: ev.sessionId }));
    }
    if (opts.isTerminal()) {
      // Terminal already reached — the client has everything; close after
      // a short grace so late subscribers still flush their pipes.
      opts.send(": terminal-reached\n\n");
      terminalGrace = setTimeout(finish, 250);
      return;
    }
    // 2. Live: each event as it is persisted (persist-before-broadcast is
    // the store's guarantee, so the replay above cannot miss it).
    unsubscribe = events.subscribe(job.jobId, (ev) => {
      if (closed) return;
      opts.send(frame(ev.type, ev.sequence, { ...ev.data, jobId: ev.jobId, sessionId: ev.sessionId }));
      if (TERMINAL_JOB_STATUSES.has(jobStatus(ev.type))) {
        if (terminalGrace) clearTimeout(terminalGrace);
        terminalGrace = setTimeout(finish, 250);
      }
    });
    // 3. Proxy-safe heartbeat.
    heartbeatTimer = setInterval(() => {
      if (!closed) opts.send(": hb\n\n");
    }, opts.heartbeatMs ?? 15_000);
  };

  function jobStatus(eventType: string): "COMPLETED" | "FAILED" | "CANCELLED" | "RUNNING" {
    if (eventType === "job.completed") return "COMPLETED";
    if (eventType === "job.failed") return "FAILED";
    if (eventType === "job.cancelled") return "CANCELLED";
    return "RUNNING";
  }

  function finish(): void {
    if (closed) return;
    closed = true;
    if (unsubscribe) unsubscribe();
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (terminalGrace) clearTimeout(terminalGrace);
    opts.close();
    opts.onClose();
  }

  return { start };
}
