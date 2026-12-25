// @vitest-environment jsdom
/**
 * The Worker-lane → sandbox-vocabulary translation — the fix for the
 * reported 2026-12-25 "background run failed … ai stuck at working no
 * answer": the Cloudflare Worker emits its own event vocabulary while the
 * client's live bridge, processor and landing assembler all speak the
 * sandbox one. These tests pin every translated shape the two consumers
 * read field-by-field.
 */
import { describe, expect, it } from "vitest";
import {
  translateWorkerEventForClient,
  translatedEventToAgentSsePayload,
} from "./worker-event-vocabulary";

describe("translateWorkerEventForClient", () => {
  it("maps text_delta → response.delta {text}", () => {
    const out = translateWorkerEventForClient({
      seq: 3,
      type: "text_delta",
      timestamp: 1000,
      data: { round: 1, text: "4" },
    });
    expect(out).toEqual({
      seq: 3,
      type: "response.delta",
      timestamp: 1000,
      data: { text: "4" },
    });
  });

  it("maps thinking_delta → reasoning.delta {text} (the landing reads .text)", () => {
    const out = translateWorkerEventForClient({
      seq: 2,
      type: "thinking_delta",
      timestamp: 900,
      data: { round: 1, delta: "The user asks a math question." },
    });
    expect(out.type).toBe("reasoning.delta");
    expect(out.data).toEqual({ text: "The user asks a math question." });
  });

  it("maps tool_call → tool.started with call_id (not id)", () => {
    const out = translateWorkerEventForClient({
      seq: 5,
      type: "tool_call",
      timestamp: 1200,
      data: { id: "call_1", name: "write_file", args: { path: "a.py" }, round: 2 },
    });
    expect(out.type).toBe("tool.started");
    expect(out.data).toEqual({ call_id: "call_1", name: "write_file", args: { path: "a.py" } });
  });

  it("maps tool_result → tool.result {call_id, result, ok} and flags errors via ok:false", () => {
    const ok = translateWorkerEventForClient({
      seq: 6,
      type: "tool_result",
      timestamp: 1300,
      data: { id: "call_1", name: "write_file", result: '{"ok":true}', status: "completed" },
    });
    expect(ok.type).toBe("tool.result");
    expect(ok.data).toEqual({ call_id: "call_1", name: "write_file", result: '{"ok":true}', ok: true });

    const err = translateWorkerEventForClient({
      seq: 7,
      type: "tool_result",
      timestamp: 1400,
      data: { id: "call_2", name: "exec", result: "boom", status: "error" },
    });
    expect((err.data as { ok?: boolean }).ok).toBe(false);
  });

  it("stringifies non-string tool results so the assembler's dedup never chokes", () => {
    const out = translateWorkerEventForClient({
      seq: 8,
      type: "tool_result",
      timestamp: 1500,
      data: { id: "c", name: "t", result: { nested: true }, status: "completed" },
    });
    expect(typeof (out.data as { result?: unknown }).result).toBe("string");
  });

  it("passes lifecycle/terminal markers through verbatim (done, error, job.*, provider.fallback, job.retry)", () => {
    for (const type of ["done", "error", "job.queued", "job.started", "job.retry", "provider.fallback"]) {
      const out = translateWorkerEventForClient({
        seq: 9,
        type,
        timestamp: 1600,
        data: { status: "FAILED", error: "x" },
      });
      expect(out.type).toBe(type);
      expect(out.data).toEqual({ status: "FAILED", error: "x" });
    }
  });

  it("builds the SSE agent payload the openExecEventStream decoder parses (i = seq cursor)", () => {
    const t = translateWorkerEventForClient({
      seq: 11,
      type: "text_delta",
      timestamp: 1700,
      data: { round: 1, text: "hi" },
    });
    expect(translatedEventToAgentSsePayload(t)).toEqual({
      type: "response.delta",
      data: { text: "hi" },
      i: 11,
      ts: 1700,
    });
  });
});
