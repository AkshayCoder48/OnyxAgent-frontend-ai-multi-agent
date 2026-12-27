// @vitest-environment jsdom
/**
 * OAR browser client — connection diagnostics (the settings card's "Test
 * Connection" contract), bearer auth, and the SSE frame parser with the
 * resume cursor.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { oarHealth, subscribeOarEvents } from "@/lib/oar/oar-client";

const SETTINGS = { serverUrl: "http://192.168.1.5:8787", token: "tok-1" };

beforeEach(() => {
  vi.restoreAllMocks();
  // Default: a plain-http page (no mixed content). The mixed-content tests
  // override this to https: themselves.
  Object.defineProperty(window, "location", {
    value: { protocol: "http:", origin: "http://localhost:3000" },
    writable: true,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("connection diagnostics", () => {
  it("flags mixed content BEFORE fetching — an HTTPS page cannot call a plain-http LAN URL", async () => {
    Object.defineProperty(window, "location", {
      value: { protocol: "https:", origin: "https://onyx.example.com" },
      writable: true,
    });
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const res = await oarHealth({ serverUrl: "http://192.168.1.5:8787", token: "t" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.failure.kind).toBe("mixed-content");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("allows http://localhost from an HTTPS page (the browser's loopback exception)", async () => {
    Object.defineProperty(window, "location", {
      value: { protocol: "https:", origin: "https://onyx.example.com" },
      writable: true,
    });
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ ok: true, version: "0.1.0" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy as never);
    const res = await oarHealth({ serverUrl: "http://localhost:8787", token: "t" });
    expect(res.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it("classifies unreachable / unauthorized / server errors distinctly", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }) as never,
    );
    const unreachable = await oarHealth(SETTINGS);
    expect(unreachable.ok).toBe(false);
    if (!unreachable.ok) expect(unreachable.failure.kind).toBe("unreachable");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 401 })) as never,
    );
    const unauth = await oarHealth(SETTINGS);
    expect(unauth.ok).toBe(false);
    if (!unauth.ok) expect(unauth.failure.kind).toBe("unauthorized");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "boom" }), { status: 500 })) as never,
    );
    const serverErr = await oarHealth(SETTINGS);
    expect(serverErr.ok).toBe(false);
    if (!serverErr.ok && serverErr.failure.kind === "server") {
      expect(serverErr.failure.message).toBe("boom");
    }
  });

  it("sends the bearer token on authenticated calls", async () => {
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy as never);
    await import("@/lib/oar/oar-client").then((m) => m.oarStats(SETTINGS));
    const [, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer tok-1");
  });
});

describe("SSE subscription", () => {
  it("parses frames, advances the resume cursor, and reconnects from the last acknowledged sequence", async () => {
    const frames =
      "id: 1\nevent: job.created\ndata: {\"jobId\":\"job_a\"}\n\n" +
      "id: 2\nevent: agent.text.delta\ndata: {\"jobId\":\"job_a\",\"text\":\"hi\",\"__runnerType\":\"response.delta\"}\n\n";
    // The first connection delivers both frames, then DROPS (stream ends) —
    // the subscriber must reconnect from the last acknowledged sequence.
    const encoder = new TextEncoder();
    let call = 0;
    const fetchSpy = vi.fn(async () => {
      call += 1;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(frames));
          if (call >= 1) controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });
    vi.stubGlobal("fetch", fetchSpy as never);

    const received: Array<{ type: string; seq: number }> = [];
    const handle = subscribeOarEvents(SETTINGS, "job_a", 0, (ev) => {
      received.push({ type: ev.type, seq: ev.sequence });
    });
    await vi.waitFor(() => expect(received.length).toBe(2), { timeout: 3000 });
    expect(received[0]).toEqual({ type: "job.created", seq: 1 });
    expect(received[1]).toEqual({ type: "agent.text.delta", seq: 2 });
    // The dropped connection reconnects with the resume cursor (after the
    // 500ms backoff) — never from 0 (no duplicate replay), and the token
    // rides as a query param (EventSource cannot set headers).
    await vi.waitFor(() => expect(fetchSpy.mock.calls.length).toBeGreaterThanOrEqual(2), {
      timeout: 4000,
    });
    const secondUrl = (fetchSpy.mock.calls[1] as unknown as [string])[0] as string;
    expect(secondUrl).toContain("after=2");
    expect(secondUrl).toContain("token=tok-1");
    handle.close();
  });
});
