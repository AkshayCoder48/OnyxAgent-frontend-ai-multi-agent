/**
 * PERSISTENT MEMORY + BACKGROUND ORCHESTRATION tests (2026-12-26 PRD:
 * "AI forgets everything after every response" + "background execution
 * gets stuck").
 *
 * Problem A — cross-job amnesia: the next background submission carried
 * ONLY {role, content} text; the DB rows' tool parts (the UI's tool
 * cards — name, args, results) were dropped at dispatch, so every message
 * started a context-isolated execution. buildDetachedHistory now renders
 * prior tool activity into compact text blocks that ride the seed.
 *
 * Problem B — stuck jobs: a slice that dies without a terminal state
 * (hard wall-clock kill → catch never runs → queue retries exhausted →
 * DLQ) left the job record RUNNING forever while the UI polled a zombie.
 * The per-job Durable Object now watches itself: stale heartbeat + no
 * lock → re-enqueue a resume from the last checkpoint, bounded; beyond
 * the cap it fails HONESTLY so the client lands.
 */
import { describe, expect, it } from "vitest";
import {
  buildDetachedHistory,
  renderToolBlock,
  type DetachedHistoryRow,
} from "@/lib/agent/detached-run";
import { AgentJobState } from "../../../cloudflare/job-state-do";
import type { WorkerEnv, WorkerJobRecord } from "../../../cloudflare/types";

// ─── Problem A: the seed carries prior tool activity ─────────────────────

function row(partial: Partial<DetachedHistoryRow>): DetachedHistoryRow {
  return { role: "user", content: "", ...partial };
}

describe("buildDetachedHistory (persistent agent memory)", () => {
  it("appends compact tool-activity blocks to assistant rows", () => {
    const out = buildDetachedHistory([
      row({ role: "user", content: "Read Onyx.md" }),
      row({
        role: "assistant",
        content: "I read the manual.",
        parts: [
          { type: "tool", toolCall: { name: "read_file", args: { path: "Onyx.md" }, result: "You are Onyx, the autonomous agent…", status: "completed" } },
          { type: "text", content: "I read the manual." },
        ],
      }),
    ]);
    expect(out[0]).toEqual({ role: "user", content: "Read Onyx.md" });
    expect(out[1].role).toBe("assistant");
    expect(out[1].content).toContain("I read the manual.");
    expect(out[1].content).toContain("[Tool read_file {\"path\":\"Onyx.md\"} → You are Onyx");
  });

  it("renders error results and no-result calls distinctly", () => {
    expect(renderToolBlock({ name: "web_fetch", args: { url: "https://x.dev" }, result: null, status: "error" })).toContain("(error)");
    expect(renderToolBlock({ name: "web_fetch" })).toContain("(no result)");
  });

  it("bounds the activity: ≤8 tool blocks per row, 500-char excerpts, total cap", () => {
    const many = Array.from({ length: 14 }, (_, i) => ({
      type: "tool" as const,
      toolCall: { name: `tool_${i}`, args: { i }, result: "x".repeat(2_000) },
    }));
    const out = buildDetachedHistory([row({ role: "assistant", content: "worked", parts: many })]);
    const blocks = out[0].content.split("[Tool ").length - 1;
    expect(blocks).toBe(8);
    expect(out[0].content.length).toBeLessThan(12_001);
    // Each excerpt is capped.
    expect(out[0].content).not.toContain("x".repeat(600));
  });

  it("passes rows without parts through untouched (legacy rows)", () => {
    const out = buildDetachedHistory([row({ role: "assistant", content: "plain answer" })]);
    expect(out).toEqual([{ role: "assistant", content: "plain answer" }]);
  });
});

// ─── Problem B: the DO watchdog ───────────────────────────────────────────

interface FakeStorage {
  data: Map<string, unknown>;
  alarmAt: number | null;
}

function makeDO(seed?: { job?: Partial<WorkerJobRecord>; lock?: { owner: string; expiresAt: number } }) {
  const storage: FakeStorage = { data: new Map(), alarmAt: null };
  const sent: unknown[] = [];
  const state = {
    storage: {
      get: async (k: string) => storage.data.get(k) ?? null,
      put: async (k: string, v: unknown) => void storage.data.set(k, v),
      delete: async (k: string | string[]) => {
        for (const key of Array.isArray(k) ? k : [k]) storage.data.delete(key);
      },
      list: async () => new Map([...storage.data].filter(([k]) => k.startsWith("event:"))),
      deleteAll: async () => storage.data.clear(),
      setAlarm: async (t: number) => void (storage.alarmAt = t),
    },
  };
  if (seed?.job) {
    storage.data.set("job", {
      jobId: "job_w",
      status: "RUNNING",
      attempt: 1,
      watchdogResumes: 0,
      lastProgressAt: Date.now(),
      updatedAt: Date.now(),
      ...seed.job,
    } as WorkerJobRecord);
  }
  if (seed?.lock) storage.data.set("meta:lock", seed.lock);
  const env = {
    AGENT_QUEUE: { send: async (m: unknown) => void sent.push(m) },
  } as unknown as WorkerEnv;
  const doInstance = new AgentJobState(state as never, env);
  return { doInstance, storage, sent };
}

describe("AgentJobState watchdog alarm", () => {
  it("re-arms and does nothing while the heartbeat is fresh", async () => {
    const { doInstance, storage, sent } = makeDO({
      job: { status: "RUNNING", lastProgressAt: Date.now() },
    });
    await doInstance.alarm();
    expect(sent).toHaveLength(0);
    expect((storage.data.get("job") as WorkerJobRecord).status).toBe("RUNNING");
    expect(storage.alarmAt).toBeGreaterThan(Date.now());
  });

  it("re-arms while the processing lock is held even if the heartbeat is stale-ish", async () => {
    const { doInstance, sent } = makeDO({
      job: { status: "RUNNING", lastProgressAt: Date.now() - 3 * 60_000 },
      lock: { owner: "slice:1", expiresAt: Date.now() + 60_000 },
    });
    await doInstance.alarm();
    expect(sent).toHaveLength(0);
  });

  it("resumes a stale, unlocked, non-terminal job from its checkpoint", async () => {
    const { doInstance, sent, storage } = makeDO({
      job: {
        status: "RUNNING",
        checkpointId: "ckpt_1",
        lastProgressAt: Date.now() - 10 * 60_000, // way past the 6-min stale window
      },
    });
    await doInstance.alarm();
    const job = storage.data.get("job") as WorkerJobRecord;
    expect(job.status).toBe("QUEUED");
    expect(job.watchdogResumes).toBe(1);
    expect(job.attempt).toBe(2);
    expect(sent).toEqual([
      { jobId: "job_w", action: "continue", checkpointId: "ckpt_1", attempt: 2 },
    ]);
  });

  it("starts fresh (no checkpoint) when the job died before its first checkpoint", async () => {
    const { doInstance, sent } = makeDO({
      job: { status: "RUNNING", checkpointId: undefined, lastProgressAt: Date.now() - 10 * 60_000 },
    });
    await doInstance.alarm();
    expect(sent).toEqual([{ jobId: "job_w", action: "start", checkpointId: undefined, attempt: 2 }]);
  });

  it("fails honestly once the resume cap is exhausted instead of hanging forever", async () => {
    const { doInstance, sent, storage } = makeDO({
      job: {
        status: "RUNNING",
        checkpointId: "ckpt_2",
        watchdogResumes: 3,
        lastProgressAt: Date.now() - 10 * 60_000,
      },
    });
    await doInstance.alarm();
    const job = storage.data.get("job") as WorkerJobRecord;
    expect(job.status).toBe("FAILED");
    expect(job.error).toMatch(/stalled after repeated interruptions/i);
    expect(sent).toHaveLength(0); // no infinite re-enqueue loop
  });

  it("wipes a terminal job only at the 14-day destruct deadline", async () => {
    const { doInstance, storage } = makeDO({
      job: { status: "COMPLETED", lastProgressAt: Date.now() },
    });
    storage.data.set("meta:destructAt", Date.now() + 14 * 24 * 60 * 60 * 1000);
    await doInstance.alarm();
    expect(storage.data.size).toBeGreaterThan(0); // retention intact — re-armed
    storage.data.set("meta:destructAt", Date.now() - 1_000);
    await doInstance.alarm();
    expect(storage.data.size).toBe(0); // destructed
  });
});

// ─── Problem C: the zombie-lock resurrection (2026-12-26 tab-freeze PRD) ──
// The repro: Cloudflare kills the inline slice at ~2.5-4 min; the DO
// watchdog resumes it; the watchdog's OWN resume transitions appendEvents,
// which re-extended the DEAD slice's EXPIRED lock (`if (lock)` — existence
// only). Every resumed consumer was then refused at acquireJobLock
// (slice.lock.busy ×4 → silent DLQ), the watchdog re-resumed 6 min later,
// and the run cycled for ~18 minutes of frozen thinking before the honest
// FAILED. Two properties must hold:
//   1. appendEvents NEVER extends an expired lock.
//   2. after a watchdog resume, the resumed consumer CAN acquire the lock.

describe("AgentJobState zombie-lock resurrection (the eternal-freeze fix)", () => {
  it("appendEvents does NOT extend an EXPIRED lock — a dead slice's zombie lock stays dead", async () => {
    const { doInstance, storage } = makeDO({
      job: { status: "RUNNING", lastProgressAt: Date.now() },
      lock: { owner: "dead:inline:1", expiresAt: Date.now() - 60_000 }, // expired 60s ago
    });
    await (doInstance as unknown as { appendEvents: (j: WorkerJobRecord, e: Array<{ type: string; data: Record<string, unknown> }>) => Promise<unknown> }).appendEvents(
      storage.data.get("job") as WorkerJobRecord,
      [{ type: "text_delta", data: { round: 1, text: "hi" } }],
    );
    const lock = storage.data.get("meta:lock") as { owner: string; expiresAt: number };
    // NOT resurrected: still the old, expired deadline.
    expect(lock.owner).toBe("dead:inline:1");
    expect(lock.expiresAt).toBeLessThanOrEqual(Date.now());
  });

  it("appendEvents DOES extend a LIVE lock (a streaming slice keeps its lock fresh)", async () => {
    const { doInstance, storage } = makeDO({
      job: { status: "RUNNING", lastProgressAt: Date.now() },
      lock: { owner: "slice:1", expiresAt: Date.now() + 30_000 }, // live
    });
    await (doInstance as unknown as { appendEvents: (j: WorkerJobRecord, e: Array<{ type: string; data: Record<string, unknown> }>) => Promise<unknown> }).appendEvents(
      storage.data.get("job") as WorkerJobRecord,
      [{ type: "text_delta", data: { round: 1, text: "hi" } }],
    );
    const lock = storage.data.get("meta:lock") as { owner: string; expiresAt: number };
    expect(lock.expiresAt).toBeGreaterThan(Date.now() + 60_000); // re-extended
  });

  it("THE ETERNAL-FREEZE SCENARIO: a watchdog resume over a dead slice's expired lock lets the resumed consumer acquire it", async () => {
    const { doInstance, storage } = makeDO({
      job: {
        status: "RUNNING",
        checkpointId: "ckpt_1",
        lastProgressAt: Date.now() - 10 * 60_000, // stale — the watchdog must resume
      },
      // the dead inline slice's lock: expired long ago, still in storage
      lock: { owner: "inline:job_w:1", expiresAt: Date.now() - 8 * 60_000 },
    });
    await doInstance.alarm(); // watchdog resume — its own transitions append events
    const job = storage.data.get("job") as WorkerJobRecord;
    expect(job.status).toBe("QUEUED"); // resumed
    // The resumed consumer (a NEW owner) must be able to take the lock —
    // the old code's resurrection made this acquire FAIL, dead-lettering
    // every resume.
    const acquired = await (doInstance as unknown as { dispatch: (op: string, args: Record<string, unknown>) => Promise<unknown> }).dispatch("acquireLock", { owner: "queue-msg:2", ttlSeconds: 300 });
    expect(acquired).toBe(true);
  });
});
