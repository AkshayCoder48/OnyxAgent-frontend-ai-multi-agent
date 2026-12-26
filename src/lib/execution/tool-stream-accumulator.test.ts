/**
 * MODEL-STREAM → TOOL-CALL LIFECYCLE tests (2026-12-26 P0 PRD: "AI thinks,
 * intends to call create_file, the call never executes, the agent stays
 * stuck at that exact point indefinitely").
 *
 * ROOT CAUSE (reproduced deterministically below): streamOneRung never
 * looked at finish_reason / [DONE]. A connection that died mid-generation
 * — thinking streamed, tool-call chunks lost, no terminal signal —
 * returned whatever had accumulated as a COMPLETE response. With
 * toolCalls: [] the round loop marked the task COMPLETED with truncated
 * content: the intended tool call silently vanished. No error, no retry,
 * no recovery. Every pathological provider shape from the PRD is here.
 */
import { describe, expect, it } from "vitest";
import {
  StreamEventCoalescer,
  streamOneRung,
  type StreamedGeneration,
} from "../../../cloudflare/job-processor";
import type { WorkerEnv } from "../../../cloudflare/types";

// ─── Harness ─────────────────────────────────────────────────────────────

/** Build an SSE Response whose body emits the given frames, then ends. */
function sseResponse(frames: string[], opts?: { contentType?: string }): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder();
      for (const f of frames) controller.enqueue(enc.encode(f));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": opts?.contentType ?? "text/event-stream" },
  });
}

const RUNG = { url: "https://provider.test/v1/chat/completions", key: "k", model: "m", anon: false };
const SUBMISSION = {
  jobId: "j",
  provider: { chatUrl: RUNG.url, apiKey: "k", model: "m", fallbackModels: [] },
  toolsEnabled: true,
} as Parameters<typeof streamOneRung>[1];

function makeCoalescer(): { coalescer: StreamEventCoalescer; pushes: Array<{ type: string; data: Record<string, unknown> }> } {
  const coalescer = new StreamEventCoalescer({} as WorkerEnv, { jobId: "j" } as never);
  const pushes: Array<{ type: string; data: Record<string, unknown> }> = [];
  coalescer.push = (type: string, data: Record<string, unknown>) => {
    pushes.push({ type, data });
  };
  return { coalescer, pushes };
}

async function run(frames: string[], opts?: { contentType?: string }) {
  const { coalescer, pushes } = makeCoalescer();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => sseResponse(frames, opts)) as typeof fetch;
  try {
    const gen: StreamedGeneration = await streamOneRung(RUNG, SUBMISSION, [], 1, coalescer);
    return { gen, pushes };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const frame = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;

// ─── THE EXACT REPORTED FAILURE ──────────────────────────────────────────

describe("model-stream → tool-call lifecycle (the reported failure)", () => {
  it("THE BUG: thinking streams, connection dies before the tool call — must THROW, not return a phantom completion", async () => {
    // Thinking arrives, the model intends create_file next… and the
    // proxy kills the connection. No finish_reason, no [DONE].
    // OLD BEHAVIOR: returned {toolCalls: []} → round loop marked the
    // task COMPLETED → the tool call silently vanished.
    await expect(
      run([
        frame({ choices: [{ delta: { reasoning_content: "I have analyzed the project structure. Now I will create the required files..." } }] }),
        frame({ choices: [{ delta: { reasoning_content: " Creating the auth module first." } }] }),
        // …connection dies here. No more frames.
      ]),
    ).rejects.toThrow(/without a finish signal|truncated/i);
  });

  it("tool-call fragments lost mid-arguments (unparsable JSON) — must THROW, never dispatch partial args", async () => {
    await expect(
      run([
        frame({ choices: [{ delta: { reasoning_content: "thinking..." } }] }),
        frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "create_file", arguments: '{"path":"src/a' } }] } }] }),
        // arguments stream cut: '{"path":"src/a' + (lost) 'uth.ts"}'
        frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
      ]),
    ).rejects.toThrow(/arguments arrived incomplete|unparsable/i);
  });

  it("finish_reason tool_calls but zero accumulated calls — must THROW (phantom final answer)", async () => {
    await expect(
      run([
        frame({ choices: [{ delta: { reasoning_content: "thinking" } }] }),
        frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
      ]),
    ).rejects.toThrow(/signalled tool_calls but no complete tool call/i);
  });

  it("text-only stream cut mid-sentence — must THROW (was silently marked COMPLETED truncated)", async () => {
    await expect(
      run([
        frame({ choices: [{ delta: { content: "Here is the first half of the answ" } }] }),
      ]),
    ).rejects.toThrow(/without a finish signal/i);
  });
});

// ─── CORRECT STREAMS STILL WORK ──────────────────────────────────────────

describe("well-formed provider streams", () => {
  it("OpenAI-standard shape: id in first chunk, name + args fragmented, finish separate, [DONE] last", async () => {
    const { gen } = await run([
      frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_9", function: { name: "create", arguments: "" } }] } }] }),
      frame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "_file", arguments: '{"path":"src/auth.ts"' } }] } }] }),
      frame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ',"content":"export const x = 1;"}' } }] } }] }),
      frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
      "data: [DONE]\n\n",
    ]);
    expect(gen.finishReason).toBe("tool_calls");
    expect(gen.toolCalls).toHaveLength(1);
    expect(gen.toolCalls[0].id).toBe("call_9");
    expect(gen.toolCalls[0].name).toBe("create_file");
    expect(JSON.parse(gen.toolCalls[0].arguments)).toEqual({
      path: "src/auth.ts",
      content: "export const x = 1;",
    });
  });

  it("thinking + text + finish_reason stop without [DONE] (gateway quirk) — accepted", async () => {
    const { gen } = await run([
      frame({ choices: [{ delta: { reasoning_content: "hmm" } }] }),
      frame({ choices: [{ delta: { content: "The answer." } }] }),
      frame({ choices: [{ delta: {}, finish_reason: "stop" }] }),
      // no [DONE] — the stream just ends
    ]);
    expect(gen.finishReason).toBe("stop");
    expect(gen.content).toBe("The answer.");
  });

  it("[DONE] with NO prior finish_reason — tolerated as a completed turn", async () => {
    const { gen } = await run([
      frame({ choices: [{ delta: { content: "done text" } }] }),
      "data: [DONE]\n\n",
    ]);
    expect(gen.finishReason).toBe("stop");
  });

  it("multiple tool calls in one turn, ids in separate chunks — all accumulate and validate", async () => {
    const { gen } = await run([
      frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: "a", function: { name: "read_file", arguments: '{"path":"Onyx.md"}' } }] } }] }),
      frame({ choices: [{ delta: { tool_calls: [{ index: 1, id: "b", function: { name: "datetime", arguments: "" } }] } }] }),
      frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
    ]);
    expect(gen.toolCalls.map((t) => t.id)).toEqual(["a", "b"]);
    expect(JSON.parse(gen.toolCalls[0].arguments)).toEqual({ path: "Onyx.md" });
  });

  it("repeat-name quirk: provider resends the FULL name on every fragment — name not corrupted", async () => {
    const { gen } = await run([
      frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "create_file", arguments: '{"path"' } }] } }] }),
      frame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "create_file", arguments: ':"a.txt"}' } }] } }] }),
      frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
    ]);
    expect(gen.toolCalls[0].name).toBe("create_file"); // NOT create_filecreate_file
  });

  it("keep-alive comments and non-JSON noise are ignored", async () => {
    const { gen } = await run([
      ": keep-alive\n\n",
      "data: not-json\n\n",
      frame({ choices: [{ delta: { content: "ok" } }] }),
      frame({ choices: [{ delta: {}, finish_reason: "stop" }] }),
    ]);
    expect(gen.content).toBe("ok");
  });

  it("gateway ignores stream:true and returns full JSON — parsed whole, finish_reason captured", async () => {
    const { gen } = await run(
      [
        JSON.stringify({
          choices: [
            {
              message: { role: "assistant", content: "whole answer" },
              finish_reason: "stop",
            },
          ],
        }),
      ],
      { contentType: "application/json" },
    );
    expect(gen.content).toBe("whole answer");
    expect(gen.finishReason).toBe("stop");
  });

  it("stream with zero data chunks — throws (was already an error, stays one)", async () => {
    await expect(run([": only keepalives\n\n"])).rejects.toThrow(/without any SSE data/i);
  });

  it("empty-arguments tool call is a VALID call (no-arg tools)", async () => {
    const { gen } = await run([
      frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: "d", function: { name: "datetime", arguments: "" } }] } }] }),
      frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
    ]);
    expect(gen.toolCalls[0].name).toBe("datetime");
  });

  it("provider-side error event in the stream — throws with the provider's message", async () => {
    await expect(
      run([
        frame({ choices: [{ delta: { content: "partial" } }] }),
        frame({ error: { message: "upstream overloaded" } }),
      ]),
    ).rejects.toThrow(/upstream overloaded/);
  });
});
