import type {
  DOState,
  WorkerEnv,
  WorkerJobEvent,
  WorkerJobRecord,
  WorkerJobStatus,
} from "./types";

/**
 * AgentJobState — the per-job Durable Object (SQLite-backed, free-plan
 * compatible). One instance per jobId (env.AGENT_JOB_STATE.idFromName(jobId)).
 *
 * WHY THIS EXISTS (2026-12-25 latency fix): the job record + event log
 * lived in Workers KV. KV reads are served from per-colo caches for up to
 * 60 seconds — the client polls /jobs/events from ITS nearest colo while
 * the queue consumer writes from another, so a finished answer stayed
 * invisible for ~45-50s and then popped all at once. A Durable Object is
 * single-threaded and strongly consistent: every read sees every write,
 * immediately, from anywhere. It also makes the job lock + queue-message
 * dedup genuinely atomic (the KV lock had a read-verify race).
 *
 * Protocol: plain JSON POST dispatch over stub.fetch (no RPC classes, no
 * new dependencies, type-checks under the app's tsc with the local
 * DOState/DOStorage interfaces in types.ts).
 *
 * Storage layout (DO storage KV API, per job instance):
 *   job                 → WorkerJobRecord (the single record row)
 *   event:<seq>         → WorkerJobEvent (padded 6-digit seq for ordering)
 *   meta:lock           → { owner, expiresAt } (atomic single-writer lease)
 *   meta:cancel         → "1"
 *   meta:dedup:<msgId>  → "1" (queue message idempotence)
 *   meta:eventSeq       → highest allocated event seq (counter)
 *
 * Lifecycle: terminal transitions arm an alarm 14 days out; the alarm
 * wipes the instance (the old KV TTL equivalent).
 */

const JOB_KEY = "job";
const LOCK_KEY = "meta:lock";
const CANCEL_KEY = "meta:cancel";
const DEDUP_PREFIX = "meta:dedup:";
const EVENT_SEQ_KEY = "meta:eventSeq";
const EVENT_PREFIX = "event:";
const DESTRUCT_AT_KEY = "meta:destructAt";
/** Streaming deltas (one batch per ~120ms window) make the event log
 * ~10× denser than the old one-delta-per-round log — the cap must cover a
 * long multi-round run so a mid-run refresh still replays the WHOLE run
 * from `after=0` (the landing assembler rebuilds from this log). */
const MAX_STORED_EVENTS = 6000;
const TERMINAL_STATUSES: ReadonlySet<string> = new Set(["COMPLETED", "FAILED", "CANCELLED"]);

// ── WATCHDOG (2026-12-26 "background execution gets stuck" PRD) ─────────
// A queue consumer that dies mid-slice exhausts its 4 retries, lands on
// the DLQ, and NOTHING ever touches the job again — the record stayed
// RUNNING forever while the UI polled a zombie ("stuck at exactly the
// point where the user left, neither continues nor stops"). The per-job DO
// now watches itself: every non-terminal transition arms a short alarm;
// the alarm finds a job with a STALE heartbeat (no events/progress for
// WATCHDOG_STALE_MS) and NO live lock → re-enqueues a resume from the last
// checkpoint (bounded — after MAX_WATCHDOG_RESUMES it fails honestly so
// the client lands instead of hanging forever).
// STALE_MS must exceed the longest LEGITIMATELY silent phase of a live
// slice: a single non-streaming model rung (5 min timeout) → 6 minutes.
// Active slices never look stale: every appendJobEvents refreshes the
// heartbeat AND re-extends the processing lock (tool executions emit a
// 60s progress event — see job-processor's tool heartbeat).
const WATCHDOG_TICK_MS = 90_000;
const WATCHDOG_STALE_MS = 6 * 60_000;
const MAX_WATCHDOG_RESUMES = 3;
/** Processing-lock TTL. Long enough to cover one fully silent model ladder
 * (a single rung streams up to 5 minutes with NO events — a 120s TTL
 * expired mid-call and invited watchdog double-resumes); the slice also
 * renews it at every round boundary. Must stay BELOW WATCHDOG_STALE_MS so
 * a genuinely dead slice's lock is expired by the time the watchdog
 * considers a resume. */
const LOCK_TTL_MS = 300_000;

/** Pad the seq for lexicographic ordering (999999 events is plenty). */
function eventKey(seq: number): string {
  return `${EVENT_PREFIX}${String(seq).padStart(6, "0")}`;
}

function lifecycleEventTypeForStatus(status: WorkerJobStatus): string | null {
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

/** SSE heartbeat cadence for live subscribers (comment frames keep proxies
 * from buffering and detect dead connections; they cost ZERO DO requests). */
const SSE_HEARTBEAT_MS = 15_000;

interface SseSubscriber {
  ctl: ReadableStreamDefaultController<Uint8Array>;
  lastSeq: number;
}

export class AgentJobState {
  /** Live SSE subscribers — appended events are written DIRECTLY to their
   * streams. This is the 2026-12-26 real-time delivery PRD's core change:
   * the old delivery path polled the DO 2× per 150ms per subscriber
   * (~13 requests/s), which alone exhausted the 13k/day Durable Objects
   * FREE-TIER request quota in a handful of runs — once throttled, event
   * appends began failing silently mid-run and the finished job landed as
   * one accumulated blob (the reported "full response at once, not even
   * streamed"). Event-driven broadcast removes the read polling entirely:
   * appendEvents is now the ONLY thing that touches the DO during a run. */
  private sseSubscribers = new Set<SseSubscriber>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly state: DOState, private readonly env: WorkerEnv) {}

  async fetch(request: Request): Promise<Response> {
    // SSE SUBSCRIPTION: a POST with {op:"sse", afterSeq} upgrades to a
    // streaming text/event-stream Response instead of JSON dispatch. The
    // handler returns the Response immediately (headers ready, body lazy)
    // so the DO's input gate stays free for appends while the stream
    // stays open.
    let op = "";
    try {
      const body = (await request.json()) as { op?: string } & Record<string, unknown>;
      op = String(body?.op ?? "");
      if (op === "sse") {
        return this.openSseStream(Number(body?.afterSeq ?? 0));
      }
      const result = await this.dispatch(op, body);
      return new Response(JSON.stringify({ ok: true, result }), {
        headers: { "content-type": "application/json" },
      });
    } catch (err) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          op,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
  }

  // ── SSE broadcast ────────────────────────────────────────────────────────

  /** The exact wire format the app bridge + client pump already speak. */
  private static agentFrame(ev: WorkerJobEvent): string {
    return `event: agent\nid: ${ev.seq}\ndata: ${JSON.stringify({
      type: ev.type,
      data: ev.data,
      i: ev.seq,
      ts: ev.timestamp,
    })}\n\n`;
  }

  private writeFrame(sub: SseSubscriber, text: string): boolean {
    try {
      sub.ctl.enqueue(new TextEncoder().encode(text));
      return true;
    } catch {
      return false; // closed/evicted client — drop silently
    }
  }

  private broadcast(text: string, seq: number | null): void {
    for (const sub of this.sseSubscribers) {
      if (!this.writeFrame(sub, text)) {
        this.sseSubscribers.delete(sub);
      } else if (seq !== null) {
        sub.lastSeq = seq;
      }
    }
    this.reapHeartbeat();
  }

  /** Start the shared heartbeat only while subscribers exist. */
  private reapHeartbeat(): void {
    if (this.sseSubscribers.size === 0 && this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    } else if (this.sseSubscribers.size > 0 && !this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => {
        for (const sub of this.sseSubscribers) {
          if (!this.writeFrame(sub, `: hb ${Date.now()}\n\n`)) {
            this.sseSubscribers.delete(sub);
          }
        }
        this.reapHeartbeat();
      }, SSE_HEARTBEAT_MS);
    }
  }

  /**
   * Open a live SSE subscription with cursor replay: everything after
   * afterSeq is written immediately (the reconnection contract — Last-Event-
   * ID / after), then live events broadcast as they are appended. A
   * terminal job replays its tail and closes with `done`, so a reconnecting
   * client still lands correctly.
   */
  private openSseStream(afterSeq: number): Response {
    const stream = new ReadableStream<Uint8Array>({
      start: async (ctl) => {
        const sub: SseSubscriber = { ctl, lastSeq: afterSeq };
        this.sseSubscribers.add(sub);
        this.reapHeartbeat();
        try {
          // Replay everything the subscriber missed, in order.
          const missed = await this.getEvents(afterSeq);
          for (const ev of missed) {
            if (!this.writeFrame(sub, AgentJobState.agentFrame(ev))) return;
            sub.lastSeq = ev.seq;
          }
          // Already-terminal job: close the loop for the reconnecting client.
          const job = await this.getJob();
          if (job && TERMINAL_STATUSES.has(job.status)) {
            if (this.writeFrame(sub, this.doneFrame(job))) {
              try {
                sub.ctl.close();
              } catch {
                /* already closed */
              }
            }
            this.sseSubscribers.delete(sub);
            this.reapHeartbeat();
          }
        } catch {
          this.sseSubscribers.delete(sub);
          this.reapHeartbeat();
        }
      },
      cancel: () => undefined, // registration is reaped on the first failed write
    });
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
      },
    });
  }

  private doneFrame(job: WorkerJobRecord): string {
    return `event: done\ndata: ${JSON.stringify({
      status: job.status,
      job: { jobId: job.jobId, status: job.status, error: job.error ?? null },
    })}\n\n`;
  }

  async alarm(): Promise<void> {
    const job = await this.getJob();
    if (!job) {
      await this.state.storage.deleteAll();
      return;
    }
    if (TERMINAL_STATUSES.has(job.status)) {
      // Retention: destruct only at the recorded deadline; earlier alarm
      // firings (leftover watchdog ticks) just re-arm.
      const destructAt = Number(
        (await this.state.storage.get<number>(DESTRUCT_AT_KEY)) ?? 0,
      );
      if (destructAt && Date.now() >= destructAt) {
        await this.state.storage.deleteAll();
        return;
      }
      await this.state.storage.setAlarm(destructAt || Date.now() + 14 * 24 * 60 * 60 * 1000);
      return;
    }
    // ── WATCHDOG: the job is non-terminal — is its slice still alive? ──
    const lock = await this.state.storage.get<{ owner: string; expiresAt: number }>(LOCK_KEY);
    const lockHeld = !!lock && lock.expiresAt > Date.now();
    const lastProgressAt = job.lastProgressAt ?? job.updatedAt ?? 0;
    const fresh = Date.now() - lastProgressAt < WATCHDOG_STALE_MS;
    if (lockHeld || fresh) {
      await this.state.storage.setAlarm(Date.now() + WATCHDOG_TICK_MS);
      return;
    }
    // Stale AND unlocked: the slice died without reaching a terminal
    // state (queue retries exhausted → DLQ). Resume from the last
    // checkpoint, bounded — after MAX_WATCHDOG_RESUMES fail honestly so
    // the client lands with a real error instead of hanging forever.
    const resumes = (job.watchdogResumes ?? 0) + 1;
    if (resumes > MAX_WATCHDOG_RESUMES) {
      await this.transition(job, "FAILED", {
        watchdogResumes: resumes,
        error:
          "Execution stalled after repeated interruptions and could not resume from its latest checkpoint. Completed work was preserved.",
        completedAt: Date.now(),
      });
      return;
    }
    const resumed = await this.transition(job, "QUEUED", {
      watchdogResumes: resumes,
      attempt: (job.attempt ?? 0) + 1,
      checkpointId: job.checkpointId ?? undefined,
    });
    await this.appendEvents(resumed, [
      {
        type: "job.resumed",
        data: {
          reason: "watchdog",
          resumes,
          checkpointId: job.checkpointId ?? null,
          stalledMs: Date.now() - lastProgressAt,
        },
      },
    ]);
    try {
      await this.env.AGENT_QUEUE.send({
        jobId: resumed.jobId,
        action: job.checkpointId ? "continue" : "start",
        checkpointId: job.checkpointId,
        attempt: resumed.attempt,
      });
    } catch (err) {
      // Queue unavailable (rare): fail honestly rather than silent-stall.
      await this.transition(resumed, "FAILED", {
        error: `Watchdog resume failed to re-enqueue: ${err instanceof Error ? err.message : String(err)}`,
        completedAt: Date.now(),
      });
      return;
    }
    await this.state.storage.setAlarm(Date.now() + WATCHDOG_TICK_MS);
  }

  private async dispatch(op: string, args: Record<string, unknown>): Promise<unknown> {
    switch (op) {
      case "getJob":
        return this.getJob();
      case "saveJob":
        return this.saveJob(args.record as WorkerJobRecord);
      case "transition":
        return this.transition(
          args.record as WorkerJobRecord,
          args.nextStatus as WorkerJobStatus,
          (args.patch ?? {}) as Partial<WorkerJobRecord>,
        );
      case "appendEvents":
        return this.appendEvents(
          args.job as WorkerJobRecord,
          (args.entries ?? []) as Array<{ type: string; data: Record<string, unknown> }>,
        );
      case "getEvents":
        return this.getEvents(Number(args.afterSeq ?? 0));
      case "acquireLock":
        return this.acquireLock(String(args.owner ?? ""), Number(args.ttlSeconds ?? 120));
      case "releaseLock":
        return this.releaseLock(String(args.owner ?? ""));
      case "requestCancellation":
        return this.requestCancellation();
      case "isCancellationRequested":
        return this.isCancellationRequested();
      case "kvGet":
        return this.kvGet(String(args.key ?? ""));
      case "kvPut":
        return this.kvPut(String(args.key ?? ""), args.value, Number(args.ttlSeconds ?? 0));
      case "kvDelete":
        return this.kvDelete(String(args.key ?? ""));
      default:
        throw new Error(`Unknown DO op: ${op}`);
    }
  }

  // ── Job record ─────────────────────────────────────────────────────────

  private async getJob(): Promise<WorkerJobRecord | null> {
    return (await this.state.storage.get<WorkerJobRecord>(JOB_KEY)) ?? null;
  }

  private async saveJob(job: WorkerJobRecord): Promise<void> {
    await this.state.storage.put(JOB_KEY, job);
  }

  /**
   * Status transition + lifecycle event, atomic inside the DO. Callers
   * pass their last-known record; the DO re-reads the stored record and
   * merges the patch onto THAT (single-threaded = no lost updates).
   */
  private async transition(
    callerRecord: WorkerJobRecord,
    nextStatus: WorkerJobStatus,
    patch: Partial<WorkerJobRecord>,
  ): Promise<WorkerJobRecord> {
    const stored = (await this.getJob()) ?? callerRecord;
    const now = Date.now();
    const updated: WorkerJobRecord = {
      ...stored,
      ...patch,
      status: nextStatus,
      updatedAt: now,
      lastProgressAt: now,
    };
    await this.saveJob(updated);
    const eventType = lifecycleEventTypeForStatus(nextStatus);
    if (eventType) {
      await this.appendEvents(updated, [
        {
          type: eventType,
          data: {
            status: nextStatus,
            attempt: updated.attempt,
            round: updated.currentRound,
            checkpointId: updated.checkpointId,
            ...(updated.error ? { error: updated.error } : {}),
          },
        },
      ]);
    }
    if (TERMINAL_STATUSES.has(nextStatus)) {
      // 14-day retention, then the alarm wipes this per-job instance.
      const destructAt = Date.now() + 14 * 24 * 60 * 60 * 1000;
      await this.state.storage.put(DESTRUCT_AT_KEY, destructAt);
      await this.state.storage.setAlarm(destructAt);
      // Close every live subscriber: the terminal `done` frame is written
      // AFTER the record + terminal event are durable (the PRD's ordering
      // rule — persist before broadcast).
      if (this.sseSubscribers.size > 0) {
        for (const sub of this.sseSubscribers) {
          if (this.writeFrame(sub, this.doneFrame(updated))) {
            try {
              sub.ctl.close();
            } catch {
              /* already closed */
            }
          }
          this.sseSubscribers.delete(sub);
        }
        this.reapHeartbeat();
      }
    } else {
      // Non-terminal → arm the watchdog tick (idempotent re-arm; the
      // alarm re-arms itself while the job stays alive).
      await this.state.storage.setAlarm(Date.now() + WATCHDOG_TICK_MS);
    }
    return updated;
  }

  // ── Event log ───────────────────────────────────────────────────────────

  private async appendEvents(
    job: WorkerJobRecord,
    entries: Array<{ type: string; data: Record<string, unknown> }>,
  ): Promise<WorkerJobEvent[]> {
    if (entries.length === 0) return [];
    const stored = (await this.getJob()) ?? job;
    let seq = Number((await this.state.storage.get<number>(EVENT_SEQ_KEY)) ?? stored.lastEventSeq);
    const now = Date.now();
    const created: WorkerJobEvent[] = entries.map((e) => {
      seq += 1;
      return { seq, type: e.type, timestamp: now, data: e.data };
    });
    await Promise.all(created.map((e) => this.state.storage.put(eventKey(e.seq), e)));
    await this.state.storage.put(EVENT_SEQ_KEY, seq);
    // Keep the record's progress fields fresh in the same atomic step.
    stored.lastEventSeq = seq;
    stored.lastProgressAt = now;
    stored.updatedAt = now;
    await this.saveJob(stored);
    // ── LIVE BROADCAST (zero extra DO requests): every appended event is
    // written directly to the open SSE subscribers. The frames reach the
    // app bridge the same tick they become durable — replay and live
    // delivery share one path, so no event can fall between them.
    if (this.sseSubscribers.size > 0) {
      for (const ev of created) {
        this.broadcast(AgentJobState.agentFrame(ev), ev.seq);
      }
    }
    // Watchdog: events flowing = a live slice. Re-extend the processing
    // lock (a long slice otherwise outlives its own TTL and the watchdog
    // could falsely resume a still-running consumer). EXPIRY-CHECKED: the
    // 2026-12-26 tab-freeze repro showed the old `if (lock)` resurrecting
    // a DEAD slice's expired lock — the watchdog's own resume transitions
    // re-armed the zombie, every resumed consumer was refused
    // (slice.lock.busy ×4 → silent DLQ), and the job cycled
    // resume→DLQ→resume for ~18 minutes of frozen thinking before the
    // honest FAILED. Only a LIVE lock may be extended.
    const lock = await this.state.storage.get<{ owner: string; expiresAt: number }>(LOCK_KEY);
    if (lock && lock.expiresAt > now) {
      await this.state.storage.put(LOCK_KEY, { owner: lock.owner, expiresAt: now + LOCK_TTL_MS });
    }
    // Retention cap (mirrors the old KV slice(-600)).
    const all = await this.listAllEvents();
    if (all.length > MAX_STORED_EVENTS) {
      const excess = all.slice(0, all.length - MAX_STORED_EVENTS);
      await this.state.storage.delete(excess.map((e) => eventKey(e.seq)));
    }
    return created;
  }

  private async listAllEvents(): Promise<WorkerJobEvent[]> {
    const map = await this.state.storage.list<WorkerJobEvent>({ prefix: EVENT_PREFIX, limit: 5000 });
    return [...map.values()].sort((a, b) => a.seq - b.seq);
  }

  private async getEvents(afterSeq: number): Promise<WorkerJobEvent[]> {
    const map = await this.state.storage.list<WorkerJobEvent>({
      prefix: EVENT_PREFIX,
      startAfter: eventKey(afterSeq),
      limit: MAX_STORED_EVENTS,
    });
    return [...map.values()].sort((a, b) => a.seq - b.seq);
  }

  // ── Lock / cancellation / dedup (all atomic single-writer state) ───────

  private async acquireLock(owner: string, ttlSeconds: number): Promise<boolean> {
    const existing = await this.state.storage.get<{ owner: string; expiresAt: number }>(LOCK_KEY);
    const now = Date.now();
    if (existing && existing.owner !== owner && existing.expiresAt > now) {
      return false;
    }
    // Same-owner re-acquire = RENEWAL: a live slice refreshes its own lock
    // at each round boundary (a round can spend minutes inside one silent
    // model call with no events to auto-extend the lock).
    await this.state.storage.put(LOCK_KEY, { owner, expiresAt: now + ttlSeconds * 1000 });
    return true; // single-threaded DO: no read-verify race
  }

  private async releaseLock(owner: string): Promise<void> {
    const existing = await this.state.storage.get<{ owner: string }>(LOCK_KEY);
    if (!existing || existing.owner === owner) {
      await this.state.storage.delete(LOCK_KEY);
    }
  }

  private async requestCancellation(): Promise<void> {
    await this.state.storage.put(CANCEL_KEY, "1");
  }

  private async isCancellationRequested(): Promise<boolean> {
    return (await this.state.storage.get<string>(CANCEL_KEY)) === "1";
  }

  // ── Small generic KV (dedup marks etc.; NOT the workspace mirror) ──────

  private async kvGet(key: string): Promise<unknown> {
    const wrapped = await this.state.storage.get<{ value: unknown; expiresAt: number }>(
      `kv:${key}`,
    );
    if (!wrapped) return null;
    if (wrapped.expiresAt && wrapped.expiresAt <= Date.now()) {
      await this.state.storage.delete(`kv:${key}`);
      return null;
    }
    return wrapped.value;
  }

  private async kvPut(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    await this.state.storage.put(`kv:${key}`, {
      value,
      expiresAt: ttlSeconds > 0 ? Date.now() + ttlSeconds * 1000 : 0,
    });
  }

  private async kvDelete(key: string): Promise<void> {
    await this.state.storage.delete(`kv:${key}`);
  }
}
