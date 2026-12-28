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
  createAgentFrameTranslator,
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

describe("createAgentFrameTranslator (the live-pipe fix)", () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  const dec = (b: Uint8Array) => new TextDecoder().decode(b);

  it("translates agent frames mid-stream — the 'full response at once' root cause", () => {
    const t = createAgentFrameTranslator();
    const out = t.push(
      enc('event: agent\nid: 7\ndata: {"type":"text_delta","data":{"round":1,"text":"one"},"i":7,"ts":123}\n\n'),
    );
    expect(out).toContain('event: agent');
    expect(out).toContain('"type":"response.delta"');
    expect(out).toContain('"text":"one"');
    expect(out).toContain('"i":7');
    expect(out).toContain('id: 7');
  });

  it("passes non-agent frames (done, heartbeats) through byte-for-byte", () => {
    const t = createAgentFrameTranslator();
    const doneFrame = 'event: done\ndata: {"status":"COMPLETED","job":null}\n\n';
    const hb = ': hb 1234\n\n';
    const out = t.push(enc(doneFrame + hb));
    expect(out).toBe(doneFrame + hb);
  });

  it("passes unknown agent event types through (job lifecycle markers)", () => {
    const t = createAgentFrameTranslator();
    const frame =
      'event: agent\nid: 1\ndata: {"type":"job.started","data":{"jobId":"x"},"i":1,"ts":99}\n\n';
    const out = t.push(enc(frame));
    expect(out).toContain('"type":"job.started"');
  });

  it("buffers frames split across chunk boundaries", () => {
    const t = createAgentFrameTranslator();
    const frame =
      'event: agent\nid: 3\ndata: {"type":"thinking_delta","data":{"delta":"th"},"i":3,"ts":5}\n\n';
    const a = t.push(enc(frame.slice(0, 20)));
    expect(a).toBe(""); // nothing complete yet
    const b = t.push(enc(frame.slice(20, 60)));
    expect(b).toBe("");
    const c = t.push(enc(frame.slice(60)));
    expect(c).toContain('"type":"reasoning.delta"');
    expect(c).toContain('"text":"th"');
  });

  it("handles CRLF frame separators", () => {
    const t = createAgentFrameTranslator();
    const out = t.push(
      enc('event: agent\r\nid: 2\r\ndata: {"type":"text_delta","data":{"text":"ok"},"i":2,"ts":1}\r\n\r\n'),
    );
    expect(out).toContain('"type":"response.delta"');
  });

  it("forwards a torn JSON agent frame verbatim (the client tolerates torn lines)", () => {
    const t = createAgentFrameTranslator();
    const torn = 'event: agent\nid: 4\ndata: {"type":"text_delta","dat\n\n';
    expect(t.push(enc(torn))).toBe(torn);
  });

  it("flush() drains a trailing block that ended without the final blank line", () => {
    const t = createAgentFrameTranslator();
    const partial =
      'event: agent\nid: 9\ndata: {"type":"text_delta","data":{"text":"tail"},"i":9,"ts":8}';
    expect(t.push(enc(partial))).toBe("");
    const out = t.flush();
    expect(out).toContain('"type":"response.delta"');
    expect(out).toContain('"text":"tail"');
  });

  it("never splits a multi-byte character across decoded chunks", () => {
    const t = createAgentFrameTranslator();
    const text = "数字123";
    const frame = `event: agent\nid: 1\ndata: ${JSON.stringify({
      type: "text_delta",
      data: { round: 1, text },
      i: 1,
      ts: 1,
    })}\n\n`;
    const bytes = enc(frame);
    // Split at a byte position INSIDE a multi-byte char (数字 = 3 bytes each).
    const mid = bytes.indexOf(enc("字")) + 1;
    const out =
      t.push(bytes.slice(0, mid)) + t.push(bytes.slice(mid)) + t.flush();
    expect(out).toContain(text);
  });
});
