/**
 * Event store — OAR's streaming backbone (PRD §6 + §10).
 *
 * Guarantees:
 *  · per-job MONOTONIC sequences (UNIQUE(job_id, sequence) in SQLite);
 *  · persist BEFORE broadcast — a subscriber never sees an event that a
 *    restart would lose;
 *  · live subscribers get each persisted event immediately; reconnecting
 *    clients replay strictly AFTER their acknowledged sequence
 *    (Last-Event-ID), so the union of any two connections is exactly the
 *    event log — no gaps, no duplicates;
 *  · the store is the ONLY writer path — job lifecycle events and runner
 *    log entries flow through the same sequencing machinery.
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { OAREvent, OAREventType, RunnerLogEvent } from "../protocol.js";
import { mapRunnerEvent } from "../protocol.js";

export interface Subscriber {
  (ev: OAREvent): void;
}

export class EventStore {
  private subscribers = new Map<string, Set<Subscriber>>();

  constructor(private readonly sqlite: DatabaseSync) {}

  /** Append one event, assigning the next per-job sequence. */
  append(
    job: { jobId: string; sessionId: string },
    type: OAREventType,
    data: Record<string, unknown>,
    runnerSeq?: number,
  ): OAREvent {
    const now = Date.now();
    const tx = this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      const row = this.sqlite
        .prepare("SELECT COALESCE(MAX(sequence), 0) AS s FROM events WHERE job_id = ?")
        .get(job.jobId) as { s: number };
      const sequence = row.s + 1;
      const id = randomUUID();
      this.sqlite
        .prepare(
          "INSERT INTO events (id, job_id, sequence, timestamp, type, session_id, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(id, job.jobId, sequence, now, type, job.sessionId, JSON.stringify(data));
      this.sqlite
        .prepare(
          "UPDATE jobs SET last_event_sequence = ?, last_runner_seq = COALESCE(?, last_runner_seq), last_progress_at = ?, updated_at = ? WHERE job_id = ?",
        )
        .run(sequence, runnerSeq ?? null, now, now, job.jobId);
      this.sqlite.exec("COMMIT");
      const ev: OAREvent = {
        id,
        jobId: job.jobId,
        sessionId: job.sessionId,
        sequence,
        timestamp: now,
        type,
        data,
      };
      this.dispatch(ev);
      return ev;
    } catch (err) {
      try {
        this.sqlite.exec("ROLLBACK");
      } catch {
        /* transaction already gone */
      }
      throw err;
    } finally {
      void tx;
    }
  }

  /** Wrap one runner log entry; returns null for entries that carry no
   * OAR counterpart (never fabricated). The runner's own index (`i`) is
   * persisted with the job — recovery resumes the sandbox tail from it,
   * NOT from the OAR sequence (the two numbering spaces differ). */
  appendRunnerEvent(
    job: { jobId: string; sessionId: string },
    ev: RunnerLogEvent,
  ): OAREvent | null {
    const mapped = mapRunnerEvent(ev);
    if (!mapped) {
      // Even unmapped entries advance the runner cursor — otherwise a
      // restart would re-read them forever.
      this.sqlite
        .prepare("UPDATE jobs SET last_runner_seq = ?, updated_at = ? WHERE job_id = ?")
        .run(ev.i, Date.now(), job.jobId);
      return null;
    }
    return this.append(job, mapped.type, mapped.data, ev.i);
  }

  /** Persisted events strictly after afterSeq, in sequence order. */
  eventsAfter(jobId: string, afterSeq: number): OAREvent[] {
    const rows = this.sqlite
      .prepare(
        "SELECT id, job_id, sequence, timestamp, type, session_id, data FROM events WHERE job_id = ? AND sequence > ? ORDER BY sequence ASC",
      )
      .all(jobId, afterSeq) as Array<{
        id: string;
        job_id: string;
        sequence: number;
        timestamp: number;
        type: string;
        session_id: string;
        data: string;
      }>;
    return rows.map((r) => this.rowToEvent(r));
  }

  lastSequence(jobId: string): number {
    const row = this.sqlite
      .prepare("SELECT COALESCE(MAX(sequence), 0) AS s FROM events WHERE job_id = ?")
      .get(jobId) as { s: number };
    return row.s;
  }

  /** Live subscription; the callback receives events as they are persisted.
   * Returns an unsubscribe function. */
  subscribe(jobId: string, fn: Subscriber): () => void {
    let set = this.subscribers.get(jobId);
    if (!set) {
      set = new Set();
      this.subscribers.set(jobId, set);
    }
    set.add(fn);
    return () => {
      set?.delete(fn);
      if (set && set.size === 0) this.subscribers.delete(jobId);
    };
  }

  subscriberCount(jobId?: string): number {
    if (jobId) return this.subscribers.get(jobId)?.size ?? 0;
    let n = 0;
    for (const s of this.subscribers.values()) n += s.size;
    return n;
  }

  private dispatch(ev: OAREvent): void {
    const set = this.subscribers.get(ev.jobId);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(ev);
      } catch {
        // a broken subscriber never blocks the store
      }
    }
  }

  private rowToEvent(r: {
    id: string;
    job_id: string;
    sequence: number;
    timestamp: number;
    type: string;
    session_id: string;
    data: string;
  }): OAREvent {
    return {
      id: r.id,
      jobId: r.job_id,
      sessionId: r.session_id,
      sequence: r.sequence,
      timestamp: r.timestamp,
      type: r.type as OAREventType,
      data: JSON.parse(r.data) as Record<string, unknown>,
    };
  }
}
