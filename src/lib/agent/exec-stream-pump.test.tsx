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

// ── BACKGROUND-TAB RECOVERY (PRD "Fix Modern & Activity Tool UI, Work
//    Lifecycle and Background Tab Synchronization" §5–§7) ─────────────────────

describe("openExecEventStream (background-tab visibility recovery)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let events: Array<Record<string, unknown>>;

  /** A stream that delivers frames then HANGS (never resolves another
   *  chunk, never closes) — the frozen-tab connection: the OS reclaimed
   *  the socket while the page was hidden; the resumed read() promise
   *  never settles. */
  function hangingResponse(frames: string[]): Response {
    let delivered = false;
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          if (!delivered) {
            delivered = true;
            for (const f of frames) controller.enqueue(new TextEncoder().encode(f));
          }
          // NEVER close — the reader hangs forever.
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  }

  /** A stream that never delivers ANYTHING (silently dead). */
  function deadResponse(): Response {
    return new Response(
      new ReadableStream<Uint8Array>({
        start() {
          /* nothing, ever */
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  }

  function setVisibility(state: "visible" | "hidden") {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => state,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  }

  beforeEach(() => {
    vi.useFakeTimers();
    events = [];
    fetchMock = vi.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
  });

  const openPump = () =>
    openExecEventStream(
      { userId: "u1", conversationId: "c1", sandboxId: "sbx", sandboxIdRef: { current: "sbx" } },
      "run_bg",
      "x_bg",
      (ev) => events.push(ev as Record<string, unknown>),
    );

  async function pump(ms: number) {
    for (let t = 0; t < ms; t += 50) {
      await vi.advanceTimersByTimeAsync(50);
    }
  }

  it("the visibility return ABORTS a hung connection and replays the missed tail (no loss, no dupes)", async () => {
    // Stream 1: event 1 arrives, then the connection hangs (tab frozen).
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(hangingResponse([agentFrame(1, "before-freeze")])),
    );
    // Stream 2 (the nudge's reopen): replays events 2..3 from the cursor.
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(sseResponse([agentFrame(2, "while"), agentFrame(3, "away")])),
    );
    fetchMock.mockImplementation(() => Promise.resolve(sseResponse([])));

    const close = openPump();
    await pump(1_000);
    expect(events.map((e) => e.i)).toEqual([1]);

    // The user returns to the tab → the nudge aborts the hung read and
    // reopens IMMEDIATELY (not on the backoff ladder).
    setVisibility("visible");
    await pump(1_000);

    // Exactly the missed events arrived, in order, no duplicates of #1.
    expect(events.map((e) => (e as { i: number }).i)).toEqual([1, 2, 3]);
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    const reopenUrl = String(fetchMock.mock.calls[1][0]);
    expect(reopenUrl).toContain("after=1");
    close();
  });

  it("the visibility return recovers a SILENTLY dead stream (zero bytes, no close)", async () => {
    fetchMock.mockImplementationOnce(() => Promise.resolve(deadResponse()));
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(sseResponse([agentFrame(1, "recovered")])),
    );
    fetchMock.mockImplementation(() => Promise.resolve(sseResponse([])));

    const close = openPump();
    await pump(1_000);
    expect(events).toEqual([]);

    setVisibility("visible");
    await pump(1_000);

    expect(events.map((e) => (e as { i: number }).i)).toEqual([1]);
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    close();
  });

  it("the zero-first-byte watchdog does NOT fire while the tab is hidden (timer hygiene)", async () => {
    // A dead silent stream while HIDDEN: the old 2s watchdog would abort
    // + reopen from its throttled timer (burning the hidden tab's wake
    // budget). The fixed watchdog pauses — the visibility return owns
    // reconnection.
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    fetchMock.mockImplementation(() => Promise.resolve(deadResponse()));
    const close = openPump();
    // 40s of hidden time — past the 20s watchdog threshold.
    await pump(40_000);
    // Still exactly ONE connection: no watchdog-driven reopen.
    expect(fetchMock.mock.calls.length).toBe(1);
    close();
  });

  it("hidden transitions alone never reopen; the visible return does", async () => {
    fetchMock.mockImplementationOnce(() => Promise.resolve(hangingResponse([agentFrame(1, "x")])));
    fetchMock.mockImplementationOnce(() => Promise.resolve(sseResponse([agentFrame(2, "y")])));
    fetchMock.mockImplementation(() => Promise.resolve(sseResponse([])));

    const close = openPump();
    await pump(1_000);
    const callsBefore = fetchMock.mock.calls.length;

    setVisibility("hidden");
    await pump(2_000);
    // Hidden alone must not cycle the connection.
    expect(fetchMock.mock.calls.length).toBe(callsBefore);

    setVisibility("visible");
    await pump(1_000);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBefore);
    expect(events.map((e) => (e as { i: number }).i)).toEqual([1, 2]);
    close();
  });

  it("a terminal done seen before the visibility return never reopens (idempotent end)", async () => {
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(
        sseResponse([
          agentFrame(1, "final"),
          doneFrame({ status: "COMPLETED", job: null }),
        ]),
      ),
    );
    const close = openPump();
    await pump(1_000);
    setVisibility("visible");
    await pump(2_000);
    expect(fetchMock.mock.calls.length).toBe(1);
    close();
  });
});
