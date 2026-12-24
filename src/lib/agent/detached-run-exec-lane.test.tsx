// @vitest-environment jsdom
/**
 * EXEC LANE (Task 41 — unified execution PRD) — the detached-run adapter +
 * stream + wiring semantics:
 *
 *   · execGetToStatusResponse maps the unified controller's per-execution
 *     records onto the legacy AgentStatusResponse vocabulary (cancelled →
 *     "stopped" — a clean stop with preserved work, never "failed");
 *   · openExecEventStream (the fetch-based exec-scoped SSE bridge):
 *     events forwarded with cursor tracking, terminal done never reopens,
 *     noSandbox reopens on the backoff ladder resuming AFTER the last
 *     delivered event (Last-Event-ID semantics), the closer stops
 *     everything — and the E2B key rides the x-e2b-key HEADER (out of the
 *     URL, where the legacy EventSource lane leaks it);
 *   · source pins: the send/adopt/stop lanes branch on the row's exec_id
 *     (the unified controller path), the legacy lane stays for old rows.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { execGetToStatusResponse, openExecEventStream } from "./detached-run";

vi.mock("@/lib/e2b/env-key", () => ({
  getEffectiveE2BKey: async () => "test_e2b_key",
}));
// The detached lane resolves its key through the Cloudflare workspace seam
// (follow-up PRD: background orchestration runs on the user's Worker) —
// mirror the e2b mock there.
vi.mock("@/lib/workspace/env-key", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/workspace/env-key")>()),
  getEffectiveE2BKey: async () => "test_e2b_key",
}));

const SOURCE = readFileSync(resolve(process.cwd(), "src/lib/agent/detached-run.ts"), "utf8");

describe("execGetToStatusResponse — the unified→legacy status adapter", () => {
  it("maps the runner's legacy status.json projection 1:1", () => {
    const res = execGetToStatusResponse({
      noSandbox: false,
      runnerAlive: true,
      statusProjection: {
        status: "running",
        stage: "tool",
        round: 3,
        total_rounds: 400,
        current_tool: "run_terminal",
        error: null,
        finished_at: null,
      },
      meta: { run_id: "run_x", state: "executing_tools" },
    });
    expect(res.noSandbox).toBe(false);
    expect(res.runnerAlive).toBe(true);
    expect(res.status?.status).toBe("running");
    expect(res.status?.stage).toBe("tool");
    expect(res.status?.round).toBe(3);
    expect(res.status?.current_tool).toBe("run_terminal");
    expect(res.status?.run_id).toBe("run_x");
  });

  it("cancelled → the legacy stopped vocabulary (clean stop, never failed)", () => {
    const res = execGetToStatusResponse({
      statusProjection: { status: "stopped", stage: "cancelled", finished_at: 1 },
      meta: { state: "cancelled" },
      runnerAlive: false,
    });
    expect(res.status?.status).toBe("stopped");
  });

  it("falls back to meta.state when no projection exists (startup + terminal)", () => {
    expect(
      execGetToStatusResponse({ meta: { state: "starting" }, runnerAlive: true }).status?.status,
    ).toBe("starting");
    expect(
      execGetToStatusResponse({ meta: { state: "cancelled" }, runnerAlive: false }).status?.status,
    ).toBe("stopped");
    expect(
      execGetToStatusResponse({ meta: { state: "failed" }, runnerAlive: false }).status?.status,
    ).toBe("failed");
  });

  it("a missing execution reports noSandbox keep-waiting (never a fabricated failure)", () => {
    const res = execGetToStatusResponse(null);
    expect(res.noSandbox).toBe(true);
    expect(res.status).toBeNull();
  });
});

// ── openExecEventStream (fetch-based SSE) ───────────────────────────────────

function sseStream(frames: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i >= frames.length) {
        controller.close();
        return;
      }
      controller.enqueue(enc.encode(frames[i]));
      i++;
    },
  });
}

describe("openExecEventStream — the exec-scoped fetch bridge", () => {
  type Call = { url: string; headers: Record<string, string> };
  let calls: Call[];
  let replies: Array<BodyInit | null>;

  beforeEach(() => {
    calls = [];
    replies = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
        calls.push({ url: String(url), headers: { ...(init?.headers ?? {}) } });
        const body = replies.shift() ?? null;
        return new Response(body, { status: body ? 200 : 500 });
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("forwards events, tracks the cursor, and never reopens after terminal done", async () => {
    const events: Array<{ i?: number; type?: string }> = [];
    replies.push(
      sseStream([
        "id: 1\nevent: agent\ndata: " + JSON.stringify({ i: 1, type: "round.started", data: {} }) + "\n\n",
        "id: 2\nevent: agent\ndata: " + JSON.stringify({ i: 2, type: "response.delta", data: { delta: "hi" } }) + "\n\n",
        "event: done\ndata: " + JSON.stringify({ status: "completed" }) + "\n\n",
      ]),
    );
    const close = openExecEventStream(
      { userId: "u", conversationId: "c1" },
      "run_1",
      "x_1",
      (ev) => events.push(ev as { i?: number; type?: string }),
    );
    await new Promise((r) => setTimeout(r, 120));
    close();
    expect(events.map((e) => e.i)).toEqual([1, 2]);
    // The user id rides in the HEADER — never any credential in the URL
    // (the cloudflare-jobs lane authenticates via x-onyx-user-id; the old
    // x-e2b-key header went with the pre-orchestration lane).
    expect(calls[0]?.headers["x-onyx-user-id"]).toBe("u");
    expect(calls[0]?.url).toContain("exec=x_1");
    expect(calls[0]?.url).not.toContain("test_e2b_key");
    await new Promise((r) => setTimeout(r, 60));
    expect(calls.length).toBe(1); // terminal done — no reopen
  });

  it("a noSandbox done reopens on the backoff ladder, resuming AFTER the last delivered event", async () => {
    vi.useFakeTimers();
    try {
      const events: number[] = [];
      replies.push(
        sseStream([
          "id: 7\nevent: agent\ndata: " + JSON.stringify({ i: 7, type: "response.delta", data: {} }) + "\n\n",
          "event: done\ndata: " + JSON.stringify({ noSandbox: true }) + "\n\n",
        ]),
      );
      replies.push(
        sseStream(["event: done\ndata: " + JSON.stringify({ status: "completed" }) + "\n\n"]),
      );
      const close = openExecEventStream(
        { userId: "u", conversationId: "c1" },
        "run_1",
        "x_1",
        (ev) => events.push((ev as { i: number }).i),
      );
      await vi.advanceTimersByTimeAsync(100);
      expect(events).toEqual([7]);
      expect(calls.length).toBe(1);
      // The first reopen (backoff floor 1.5s) replays strictly after event 7.
      await vi.advanceTimersByTimeAsync(1600);
      expect(calls.length).toBe(2);
      expect(calls[1]?.url).toContain("after=7");
      // Second stream was terminal — no further reopens.
      await vi.advanceTimersByTimeAsync(5000);
      expect(calls.length).toBe(2);
      close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("source pins — the exec-lane wiring", () => {
  it("startDetachedRun dispatches through the unified controller with a per-execution id", () => {
    expect(SOURCE).toContain("const execId = `x_${nanoid(12)}`");
    expect(SOURCE).toContain("await client.execCreate(execId, config");
    expect(SOURCE).toContain("exec_id: execId,");
  });
  it("the adoption loop branches on row.exec_id for both the poll and the stream", () => {
    expect(SOURCE).toMatch(/row\.exec_id\s*\?\s*openExecEventStream/);
    expect(SOURCE).toMatch(/row\.exec_id\s*\?\s*execGetToStatusResponse/);
  });
  it("stop cancels cooperatively for exec rows (legacy rows keep agentStop)", () => {
    expect(SOURCE).toMatch(/if \(currentRow\?\.exec_id\) \{\s*\n\s*await client\.execCancel\(currentRow\.exec_id\);/);
    expect(SOURCE).toContain("await client.agentStop();");
  });
  it("landing reads the execution's OWN history for exec rows", () => {
    // MODERNIZED: the "// EXEC LANE" comment was dropped in a later rework,
    // but the contract is unchanged — exec rows fetch their own history via
    // the unified controller; the legacy agentStatus lane stays for old rows.
    expect(SOURCE).toMatch(
      /if \(row\.exec_id\) \{\s*\n\s*const full = await client\.execGet\(row\.exec_id, \{ includeHistory: true \}\);/,
    );
    expect(SOURCE).toContain(
      "const full = await client.agentStatus({ includeHistory: true });",
    );
  });
});
