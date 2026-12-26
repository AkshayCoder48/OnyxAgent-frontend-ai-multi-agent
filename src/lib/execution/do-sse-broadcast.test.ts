import { describe, expect, it } from "vitest";
import { AgentJobState } from "../../../cloudflare/job-state-do";
import type { WorkerEnv, WorkerJobRecord } from "../../../cloudflare/types";

/**
 * DO-native SSE broadcast (2026-12-26 real-time delivery PRD).
 *
 * The delivery path used to poll the DO 2× per 150ms per subscriber —
 * ~13 requests/second — which exhausted the Durable Objects free-tier daily
 * quota in a handful of runs. Once throttled, appends failed silently
 * mid-run and finished jobs landed as one accumulated blob. The DO now
 * broadcasts appended events DIRECTLY to registered SSE subscribers; these
 * tests pin the three properties the live pipeline depends on:
 *   1. cursor replay on subscribe (reconnection contract),
 *   2. live broadcast on append (zero-poll delivery),
 *   3. terminal `done` frame + close (the landing signal, AFTER the
 *      terminal record is durable).
 */

interface FakeStorage {
  data: Map<string, unknown>;
  alarmAt: number | null;
}

function makeDO(seed?: { job?: Partial<WorkerJobRecord> }) {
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
      jobId: "job_sse",
      status: "RUNNING",
      attempt: 1,
      watchdogResumes: 0,
      lastEventSeq: 0,
      lastProgressAt: Date.now(),
      updatedAt: Date.now(),
      ...seed.job,
    } as WorkerJobRecord);
  }
  const env = {
    AGENT_QUEUE: { send: async (m: unknown) => void sent.push(m) },
  } as unknown as WorkerEnv;
  const doInstance = new AgentJobState(state as never, env);
  const priv = doInstance as unknown as {
    appendEvents: (
      job: WorkerJobRecord,
      entries: Array<{ type: string; data: Record<string, unknown> }>,
    ) => Promise<unknown>;
    transition: (job: WorkerJobRecord, status: string, patch?: Record<string, unknown>) => Promise<WorkerJobRecord>;
    getJob: () => Promise<WorkerJobRecord | null>;
  };
  return { doInstance, storage, sent, priv };
}

/** Subscribe via the real fetch entry and collect decoded SSE text. */
async function subscribe(doInstance: AgentJobState, afterSeq: number) {
  const res = await doInstance.fetch(
    new Request("https://agent-job-state/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "sse", afterSeq }),
    }),
  );
  if (!res.body) throw new Error("no stream body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  const chunks: string[] = [];
  let exhausted = false;
  return {
    reader,
    async readNext(timeoutMs = 2000): Promise<string> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        if (chunks.length > 0) return chunks.shift() as string;
        if (exhausted) throw new Error("stream already closed without a frame");
        if (Date.now() > deadline) throw new Error("timeout waiting for an SSE frame");
        const { done, value } = await reader.read();
        if (done) {
          exhausted = true;
          continue;
        }
        pending += decoder.decode(value, { stream: true });
        const parts = pending.split("\n\n");
        pending = parts.pop() ?? "";
        for (const p of parts) if (p.trim()) chunks.push(p + "\n\n");
      }
    },
  };
}

describe("AgentJobState native SSE broadcast", () => {
  it("replays everything after the cursor on subscribe, then broadcasts live appends", async () => {
    const { doInstance, priv } = makeDO({ job: { status: "RUNNING" } });
    const job = (await priv.getJob()) as WorkerJobRecord;

    // Pre-subscribe history: seq 1-2.
    await priv.appendEvents(job, [
      { type: "round.started", data: { round: 1 } },
      { type: "thinking_delta", data: { delta: "h" } },
    ]);
    // Subscribe from the very beginning (the reconnect contract).
    const sub = await subscribe(doInstance, 0);
    const replay1 = await sub.readNext();
    const replay2 = await sub.readNext();
    expect(replay1).toContain("event: agent");
    expect(replay1).toContain('"type":"round.started"');
    expect(replay2).toContain("thinking_delta");

    // LIVE append → the frame must arrive on the open stream (no polling).
    await priv.appendEvents(job, [{ type: "text_delta", data: { text: "hi" } }]);
    const live = await sub.readNext();
    expect(live).toContain("event: agent");
    expect(live).toContain("text_delta");
    expect(live).toContain("id: 3");
    await sub.reader.cancel();
  });

  it("closes with a terminal done frame after the record is durable", async () => {
    const { doInstance, priv, storage } = makeDO({ job: { status: "RUNNING" } });
    const job = (await priv.getJob()) as WorkerJobRecord;
    await priv.appendEvents(job, [{ type: "round.started", data: { round: 1 } }]);

    const sub = await subscribe(doInstance, 0);
    await sub.readNext(); // replay frame

    // Terminal transition: the record must already say COMPLETED when the
    // done frame reaches the subscriber (persist-before-broadcast).
    await priv.transition(job, "COMPLETED", { completedAt: Date.now() });
    const stored = storage.data.get("job") as WorkerJobRecord;
    expect(stored.status).toBe("COMPLETED");

    const frames: string[] = [];
    // The terminal transition appends job.completed, then writes done.
    frames.push(await sub.readNext());
    frames.push(await sub.readNext());
    const text = frames.join("");
    expect(text).toContain("job.completed");
    expect(text).toContain("event: done");
    expect(text).toContain('"status":"COMPLETED"');
    // The stream is closed after done — a subsequent read reports closure.
    const after = await sub.reader.read();
    expect(after.done).toBe(true);
  });

  it("a subscriber that joins AFTER terminal gets the tail replayed and done immediately", async () => {
    const { doInstance, priv } = makeDO({ job: { status: "RUNNING" } });
    const job = (await priv.getJob()) as WorkerJobRecord;
    await priv.appendEvents(job, [{ type: "text_delta", data: { text: "answer" } }]);
    await priv.transition(job, "COMPLETED", { completedAt: Date.now() });

    const sub = await subscribe(doInstance, 0);
    // Replay carries every stored event (the text delta + the transition's
    // job.completed), then the terminal done frame closes the stream.
    const collected: string[] = [];
    for (;;) {
      const frame = await sub.readNext();
      collected.push(frame);
      if (frame.includes("event: done")) break;
    }
    const text = collected.join("");
    expect(text).toContain("text_delta");
    expect(text).toContain("job.completed");
    expect(text).toContain('"status":"COMPLETED"');
    const end = await sub.reader.read();
    expect(end.done).toBe(true);
  });

  it("a mid-subscribe append is never lost between replay and live (the join race)", async () => {
    const { doInstance, priv } = makeDO({ job: { status: "RUNNING" } });
    const job = (await priv.getJob()) as WorkerJobRecord;
    await priv.appendEvents(job, [{ type: "round.started", data: { round: 1 } }]);
    const sub = await subscribe(doInstance, 0);
    // An append racing the subscribe's replay phase — the DO instance is
    // single-threaded, so the append lands between reads; the subscriber
    // must still see seq 2 exactly once, via replay or broadcast.
    await priv.appendEvents(job, [{ type: "text_delta", data: { text: "x" } }]);
    const seen: number[] = [];
    for (let i = 0; i < 2; i += 1) {
      const frame = await sub.readNext();
      const m = frame.match(/id: (\d+)/);
      if (m) seen.push(Number(m[1]));
    }
    expect(seen).toEqual([1, 2]);
    await sub.reader.cancel();
  });
});
