// @vitest-environment jsdom
/**
 * handleBrowserToolCall — the bridge executor's protocol contract:
 *   · ACK FIRST: the moment the tab receives the call it writes .ack.json
 *     (the runner's liveness signal — with no tab open nothing acks and the
 *     runner fails fast instead of burning its full timeout);
 *   · the RESULT lands at .onyx/bridge/<token>.res.json with the SAME
 *     token the runner derives (scrubbed call id, 80-char cap);
 *   · the gate lets a benign tool through (no approval needed);
 *   · reload-safe DEDUP: a replayed event (same eventSeq) never re-executes
 *     the handler — the ack may repeat (harmless), the result never does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleBrowserToolCall, type BrowserToolCall } from "./browser-tool-bridge";
import { registerTool } from "@/lib/tools/registry";

const calls: Array<{ path?: string; body: Record<string, unknown> }> = [];
const handler = vi.fn(async () => ({ ok: true, data: "bridge-probe-done" }));

beforeEach(() => {
  calls.length = 0;
  handler.mockClear();
  window.localStorage.clear();
  registerTool(
    "bridge_probe_tool",
    "Test-only tool for the bridge executor suite.",
    { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
    handler,
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: { body?: string }) => {
      const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
      const args = (body.args ?? {}) as { path?: string };
      calls.push({ path: args.path, body });
      return { ok: true, text: async () => "{}" };
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

function makeCall(overrides?: Partial<BrowserToolCall>): BrowserToolCall {
  return {
    e2bApiKey: "e2b-key",
    sandboxId: "sbx_test",
    runId: "run_bridge_1",
    conversationId: "conv_bridge",
    userId: "user_bridge",
    callId: "call/PROBE #1!",
    name: "bridge_probe_tool",
    args: { q: "hello" },
    eventSeq: 42,
    emit: () => undefined,
    ...overrides,
  };
}

const writtenPaths = () => calls.map((c) => c.path ?? "");

describe("handleBrowserToolCall — the bridge executor protocol", () => {
  it("ACKS FIRST, then writes the RESULT with the runner's exact token", async () => {
    await handleBrowserToolCall(makeCall());

    expect(handler).toHaveBeenCalledTimes(1);
    const paths = writtenPaths();
    // The token mirrors the runner's derivation: scrub non-[a-zA-Z0-9_-]
    // chars to "_" — "call/PROBE #1!" → "call_PROBE__1_".
    expect(paths).toContain(".onyx/bridge/call_PROBE__1_.ack.json");
    expect(paths).toContain(".onyx/bridge/call_PROBE__1_.res.json");
    // The result payload shape the runner's poll parses.
    const result = calls.find((c) => c.path?.endsWith(".res.json"));
    expect(result).toBeTruthy();
    expect(String(result!.body.args.content)).toContain("bridge-probe-done");
  });

  it("DEDUPES a replayed event (same eventSeq) — handler runs ONCE, the replay re-delivers the CACHED result", async () => {
    await handleBrowserToolCall(makeCall());
    await handleBrowserToolCall(makeCall()); // the reload replay

    // The handler executed exactly once — no duplicate browser side
    // effects. The ack may repeat (harmless liveness).
    expect(handler).toHaveBeenCalledTimes(1);
    const results = calls.filter((c) => c.path?.endsWith(".res.json"));
    // Tool Result Delivery PRD §5.4: the replay RE-DELIVERS the cached
    // result — a still-waiting runner gets the real answer, never the
    // old silent no-op (ack landed, no result ever written).
    expect(results).toHaveLength(2);
    const first = String((results[0].body.args as { content?: string }).content);
    const second = String((results[1].body.args as { content?: string }).content);
    expect(first).toContain("bridge-probe-done");
    expect(second).toBe(first); // identical payload — cached, not re-executed
  });

  it("a DISTINCT eventSeq is a NEW call — it executes again", async () => {
    await handleBrowserToolCall(makeCall({ eventSeq: 42 }));
    await handleBrowserToolCall(makeCall({ eventSeq: 43 }));

    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("an UNREGISTERED tool answers honestly (the model can adapt)", async () => {
    await handleBrowserToolCall(makeCall({ name: "no_such_tool_xyz" }));
    const result = calls.find((c) => c.path?.endsWith(".res.json"));
    expect(result).toBeTruthy();
    expect(String(result!.body.args.content)).toContain("not registered");
  });

  it("a THROWN handler writes an honest error result", async () => {
    handler.mockRejectedValueOnce(new Error("probe exploded"));
    await handleBrowserToolCall(makeCall());
    const result = calls.find((c) => c.path?.endsWith(".res.json"));
    expect(String(result!.body.args.content)).toContain("probe exploded");
  });
});
