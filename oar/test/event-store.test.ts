/**
 * Event-store + bridge-helper guarantees:
 *  · per-job monotonic sequences
 *  · persist-before-broadcast (a live subscriber only ever sees rows that
 *    are already in SQLite — a restart can never lose a delivered event)
 *  · reconnect replay (`eventsAfter`) — the union of any two reads is
 *    exactly the log, no gaps, no duplicates
 *  · unknown runner entries advance the cursor but fabricate no event
 *  · torn trailing lines never surface (parseEventLines)
 *  · exec-id path validation
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { openDb, type OarDb } from "../src/persistence/db.js";
import { JobManager, SessionManager } from "../src/orchestrator/job-manager.js";
import { EventStore } from "../src/streaming/event-store.js";
import { execDir, parseEventLines } from "../src/bridge/sandbox-bridge.js";

let dir: string;
let db: OarDb;
let store: EventStore;
const job = { jobId: "job_x", sessionId: "sess_x" };

/** A REAL job row (the store's runner-cursor updates target jobs). */
function realJob(): { jobId: string; sessionId: string } {
  const jobsMgr = new JobManager(db.sqlite);
  const sessionsMgr = new SessionManager(db.sqlite);
  const session = sessionsMgr.getOrCreate("u", "c", null, null, null);
  const j = jobsMgr.insert({
    sessionId: session.sessionId,
    userId: "u",
    projectId: null,
    conversationId: "c",
    execId: "x_store00000001",
    prompt: "p",
    runConfig: {},
  });
  return { jobId: j.jobId, sessionId: j.sessionId };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "oar-store-"));
  db = openDb(dir);
  store = new EventStore(db.sqlite);
});

afterAll(() => {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("event store", () => {
  it("assigns strictly monotonic per-job sequences", () => {
    const seqs = Array.from({ length: 5 }, () =>
      store.append(job, "job.heartbeat", { at: 1 }).sequence,
    );
    expect(seqs).toEqual([1, 2, 3, 4, 5]);
  });

  it("persists before broadcast — a delivered event is already in SQLite", () => {
    const seen: number[] = [];
    store.subscribe(job.jobId, (ev) => {
      // At delivery time the row must already be readable from the store.
      const persisted = store.eventsAfter(job.jobId, ev.sequence - 1).map((e) => e.sequence);
      expect(persisted).toContain(ev.sequence);
      seen.push(ev.sequence);
    });
    store.append(job, "agent.text.delta", { text: "hi" });
    store.append(job, "agent.text.delta", { text: "!" });
    expect(seen).toEqual([1, 2]);
  });

  it("replays strictly after the acknowledged sequence — no gaps, no duplicates", () => {
    for (let i = 0; i < 6; i++) store.append(job, "agent.reasoning.delta", { text: `t${i}` });
    const full = store.eventsAfter(job.jobId, 0).map((e) => e.sequence);
    const tail3 = store.eventsAfter(job.jobId, 3).map((e) => e.sequence);
    const tail5 = store.eventsAfter(job.jobId, 5).map((e) => e.sequence);

    expect(full).toEqual([1, 2, 3, 4, 5, 6]);
    // Reconnect at 3 → exactly the missing events
    expect(tail3).toEqual([4, 5, 6]);
    expect(tail5).toEqual([6]);
    // The union of the first connection (1..3) and the reconnect (4..6)
    // is exactly the log — the reconnect's `after` is its last seen id.
    const firstConn = store.eventsAfter(job.jobId, 0).filter((e) => e.sequence <= 3);
    const reconnect = store.eventsAfter(job.jobId, firstConn.at(-1)!.sequence);
    expect([...firstConn, ...reconnect].map((e) => e.sequence)).toEqual(full);
    expect(new Set(full).size).toBe(full.length); // no duplicates
  });

  it("advances the runner cursor for UNMAPPED entries without fabricating events", () => {
    const rj = realJob();
    // First a mapped entry, then an unknown type, then mapped again.
    store.appendRunnerEvent(rj, { i: 1, ts: 1, type: "response.delta", data: { text: "a" } });
    const unmapped = store.appendRunnerEvent(rj, { i: 2, ts: 2, type: "mystery.event", data: { x: 1 } });
    const mapped = store.appendRunnerEvent(rj, { i: 3, ts: 3, type: "response.delta", data: { text: "b" } });

    expect(unmapped).toBeNull();
    expect(mapped).not.toBeNull();
    const log = store.eventsAfter(rj.jobId, 0);
    expect(log).toHaveLength(2); // no fabricated event for the unknown type
    expect(log.map((e) => e.type)).toEqual(["agent.text.delta", "agent.text.delta"]);
    // The cursor still moved past the unmapped entry (recovery must not
    // re-read it forever).
    const row = db.sqlite.prepare("SELECT last_runner_seq AS s FROM jobs WHERE job_id = ?").get(rj.jobId) as { s: number };
    expect(row.s).toBe(3);
  });

  it("keeps the runner's original type on the passthrough payload (__runnerType)", () => {
    const ev = store.appendRunnerEvent(job, { i: 1, ts: 1, type: "reasoning.delta", data: { text: "hm" } });
    expect(ev!.data.__runnerType).toBe("reasoning.delta");
    expect(ev!.data.text).toBe("hm");
    expect(ev!.type).toBe("agent.reasoning.delta");
  });
});

describe("runner log parsing (the events.jsonl tail)", () => {
  it("returns entries strictly after `after`", () => {
    const text = [
      JSON.stringify({ i: 1, ts: 1, type: "run.started", data: null }),
      JSON.stringify({ i: 2, ts: 2, type: "reasoning.delta", data: { text: "a" } }),
      JSON.stringify({ i: 3, ts: 3, type: "response.delta", data: { text: "b" } }),
    ].join("\n");
    expect(parseEventLines(text, 0)).toHaveLength(3);
    expect(parseEventLines(text, 1)).toHaveLength(2);
    expect(parseEventLines(text, 2)).toHaveLength(1);
    expect(parseEventLines(text, 3)).toHaveLength(0);
  });

  it("stops at a torn trailing line — a half-written append is never surfaced", () => {
    const text = [
      JSON.stringify({ i: 1, ts: 1, type: "response.delta", data: { text: "ok" } }),
      '{"i":2,"ts":2,"type":"response.delta","data":{"te', // torn mid-write
    ].join("\n");
    const parsed = parseEventLines(text, 0);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].i).toBe(1);
  });

  it("rejects exec ids that could escape the exec root", () => {
    expect(execDir("x_valid123")).toBe("/home/user/.onyx/exec/x_valid123");
    expect(() => execDir("../etc")).toThrow(/invalid execution id/);
    expect(() => execDir("a b")).toThrow(/invalid execution id/);
    expect(() => execDir("sh")).toThrow(/invalid execution id/); // < 4 chars
  });
});
