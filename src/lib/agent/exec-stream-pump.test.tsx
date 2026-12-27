// @vitest-environment jsdom
/**
 * openExecEventStream — the long-job streaming regression suite.
 *
 * The reported failure ("AI not answering 10-15 min on long jobs, but it
 * completed in the background"): each 55s stream window is a fresh
 * serverless invocation; a window landing on a COLD instance had no cached
 * worker context, could not reach the Worker, and the bridge answered the
 * rollover with a bogus terminal done{FAILED}. The old pump treated ANY
 * done without noSandbox as terminal and NEVER reopened — the live view
 * died at the first window rollover while the job kept running
 * server-side. These tests lock the fixed contract:
 *   · every (re)open attaches the vault worker record as request headers;
 *   · a done WITHOUT a recognized terminal status reopens from the cursor;
 *   · a real terminal done (COMPLETED/FAILED/CANCELLED) never reopens;
 *   · a plain window close (no done) reopens with the `after` cursor;
 *   · a noSandbox done reopens (sandbox mid-pause — existing contract).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openExecEventStream } from "./detached-run";

const WORKER = {
  workerUrl: "https://w.example.workers.dev",
  workerAuthSecret: "s3cret",
};

vi.mock("@/lib/workspace/net-log", () => ({ noteNet: () => undefined }));
vi.mock("@/lib/workspace/env-key", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/workspace/env-key")>()),
  getEffectiveE2BKey: async () => "test_key",
  getVaultWorkerContext: async () => WORKER,
}));

/** One scripted SSE response: enqueue frames, then end the body. */
function sseResponse(frames: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of frames) controller.enqueue(new TextEncoder().encode(f));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const agentFrame = (seq: number, text: string) =>
  `event: agent\nid: ${seq}\ndata: ${JSON.stringify({
    type: "response.delta",
    data: { text },
    i: seq,
    ts: Date.now(),
  })}\n\n`;

const doneFrame = (payload: Record<string, unknown>) =>
  `event: done\ndata: ${JSON.stringify(payload)}\n\n`;

describe("openExecEventStream (long-job window-rollover regression)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let events: Array<Record<string, unknown>>;

  beforeEach(() => {
    vi.useFakeTimers();
    events = [];
    fetchMock = vi.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const openPump = () =>
    openExecEventStream(
      { userId: "u1", conversationId: "c1", sandboxId: "sbx", sandboxIdRef: { current: "sbx" } },
      "run_1",
      "x_job1",
      (ev) => events.push(ev as Record<string, unknown>),
    );

  async function runPumpTicks() {
    // Let the initial open() promise chain resolve (dynamic imports +
    // fetch), then let any scheduled reopen fire.
    for (let i = 0; i < 8; i++) {
      await vi.advanceTimersByTimeAsync(50);
    }
    await vi.advanceTimersByTimeAsync(1_000);
  }

  it("attaches the vault worker record headers on EVERY window open", async () => {
    fetchMock
      .mockResolvedValueOnce(sseResponse([agentFrame(1, "hello")]))
      .mockResolvedValue(sseResponse([agentFrame(2, "world")]));
    const close = openPump();
    await runPumpTicks();
    close();
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of fetchMock.mock.calls) {
      const headers = (call as unknown as [string, { headers: Record<string, string> }])[1]
        .headers;
      expect(headers["x-onyx-worker-url"]).toBe(WORKER.workerUrl);
      expect(headers["x-onyx-worker-secret"]).toBe(WORKER.workerAuthSecret);
    }
  });

  it("reopens from the cursor after a plain window close (no done frame)", async () => {
    fetchMock
      .mockResolvedValueOnce(sseResponse([agentFrame(1, "a"), agentFrame(2, "b")]))
      .mockResolvedValue(sseResponse([]));
    const close = openPump();
    await runPumpTicks();
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    const secondUrl = String(fetchMock.mock.calls[1][0]);
    expect(secondUrl).toContain("after=2");
    expect(events.map((e) => (e as { i: number }).i)).toEqual([1, 2]);
    close();
  });

  it("reopens after a done WITHOUT a recognized terminal status (the killed-pump regression)", async () => {
    // The old bridge emitted done{status:FAILED,job:null} on a COLD window;
    // any unknown done shape must be treated as transient, never terminal.
    fetchMock
      .mockResolvedValueOnce(sseResponse([agentFrame(1, "x"), doneFrame({ job: null })]))
      .mockResolvedValue(sseResponse([]));
    const close = openPump();
    await runPumpTicks();
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    const secondUrl = String(fetchMock.mock.calls[1][0]);
    expect(secondUrl).toContain("after=1");
    close();
  });

  it("reopens after an empty/unparseable done payload", async () => {
    fetchMock
      .mockResolvedValueOnce(sseResponse([agentFrame(1, "x"), doneFrame({})]))
      .mockResolvedValue(sseResponse([]));
    const close = openPump();
    await runPumpTicks();
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    close();
  });

  it("NEVER reopens after a real terminal done (COMPLETED/FAILED/CANCELLED)", async () => {
    fetchMock.mockResolvedValueOnce(
      sseResponse([agentFrame(1, "x"), doneFrame({ status: "FAILED", job: null })]),
    );
    const close = openPump();
    await runPumpTicks();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock.mock.calls.length).toBe(1);
    close();
  });

  it("reopens after a noSandbox done (sandbox mid-pause — existing contract)", async () => {
    fetchMock
      .mockResolvedValueOnce(sseResponse([doneFrame({ noSandbox: true })]))
      .mockResolvedValue(sseResponse([]));
    const close = openPump();
    await runPumpTicks();
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    close();
  });
});
