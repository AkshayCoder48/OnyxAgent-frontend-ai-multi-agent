/**
 * Worker-lane → sandbox-vocabulary event translation.
 *
 * The Cloudflare Worker emits ITS OWN event vocabulary (job-processor.ts:
 * `text_delta {round, text}`, `thinking_delta {round, delta}`, `tool_call
 * {id, name, args}`, `tool_result {id, name, result, status}`, `done`,
 * `error`, `job.*`). The client's live bridge (openExecEventStream), the
 * event processor (mapSandboxStreamEvent) and the landing's assembly
 * (assembleChronologicalPartsFromEvents) all speak the SANDBOX vocabulary
 * (`response.delta {text}`, `reasoning.delta {text}`, `tool.started
 * {call_id, name, args}`, `tool.result {call_id, result}`). Nothing
 * translated between the two — the reported 2026-12-25 symptom: a
 * Cloudflare-lane background run painted NOTHING live and landed with
 * "completed without producing a response" even though the Worker's KV
 * held a full event log (thinking + text + tool results). This module is
 * the single choke-point translation, applied server-side where the
 * Worker's events enter the app (adapter getJobEvents + the SSE bridge),
 * so BOTH the live paint and the landing assembly see one vocabulary.
 */

/** What the Worker emits (cloudflare/types.ts WorkerJobEvent, relaxed). */
export interface WorkerLaneEvent {
  seq?: number;
  type?: string;
  timestamp?: number;
  data?: Record<string, unknown> | null;
}

/** The client-facing shape (sandbox vocabulary — consumed by the SSE
 *  decoder, the processor mapper and the landing assembler). */
export interface ClientLaneEvent {
  seq: number;
  type: string;
  timestamp: number;
  data: Record<string, unknown>;
}

/**
 * Translate ONE Worker-lane event into the client vocabulary. Terminal /
 * lifecycle markers (`done`, `error`, `job.*`, `hf_snapshot`,
 * `provider.fallback`) pass through UNCHANGED — the landing assembler and
 * the processor ignore unknown types by design (terminal states are owned
 * by the status poll + the bridge's `done` block), and the raw event log
 * in Settings → Logs still shows them verbatim.
 */
export function translateWorkerEventForClient(ev: WorkerLaneEvent): ClientLaneEvent {
  const seq = Number(ev.seq ?? 0) || 0;
  const ts = Number(ev.timestamp ?? Date.now()) || Date.now();
  const data = ev.data ?? {};

  switch (ev.type) {
    case "text_delta": {
      // Worker: {round, text} → client: response.delta {text}
      return { seq, type: "response.delta", timestamp: ts, data: { text: String(data.text ?? "") } };
    }
    case "thinking_delta": {
      // Worker: {round, delta} → client: reasoning.delta {text}
      return { seq, type: "reasoning.delta", timestamp: ts, data: { text: String(data.delta ?? "") } };
    }
    case "tool_call": {
      // Worker: {id, name, args, round} → client: tool.started {call_id, name, args}
      return {
        seq,
        type: "tool.started",
        timestamp: ts,
        data: {
          call_id: String(data.id ?? ""),
          name: String(data.name ?? ""),
          args: (data.args as Record<string, unknown> | null) ?? {},
        },
      };
    }
    case "tool_call_delta": {
      // Worker (streaming): {round, index, id?, name?, arguments} → client
      // tool.delta — the processor's tool-argument stream appends to the
      // card live while the provider is still emitting the call.
      return {
        seq,
        type: "tool.delta",
        timestamp: ts,
        data: {
          call_id: typeof data.id === "string" && data.id ? data.id : `pending-${Number(data.index ?? 0)}`,
          index: Number(data.index ?? 0),
          name: typeof data.name === "string" ? data.name : undefined,
          arguments: String(data.arguments ?? ""),
        },
      };
    }
    case "round_retry": {
      // Worker (streaming): a rung failed AFTER partial content landed in
      // the bubble → provider.request_retry — the processor's §17
      // idempotence path rewinds this round's partial parts so the next
      // rung's re-stream cannot duplicate them.
      return {
        seq,
        type: "provider.request_retry",
        timestamp: ts,
        data: { round: Number(data.round ?? 0) || undefined },
      };
    }
    case "tool_result": {
      // Worker: {id, name, result, status, round} → client: tool.result
      // {call_id, result, ok} — the landing's error detection reads
      // ok === false (the raw Worker uses status: "error").
      return {
        seq,
        type: "tool.result",
        timestamp: ts,
        data: {
          call_id: String(data.id ?? ""),
          name: String(data.name ?? ""),
          result:
            typeof data.result === "string" ? data.result : JSON.stringify(data.result ?? ""),
          ok: data.status !== "error",
        },
      };
    }
    default: {
      // Pass through verbatim (job.queued/started/failed/cancelled, done,
      // error, hf_snapshot, provider.fallback, job.retry …).
      return { seq, type: String(ev.type ?? "unknown"), timestamp: ts, data };
    }
  }
}

/**
 * Build the SSE `agent` payload for a translated event — the exact shape
 * openExecEventStream's decoder expects (`i` = the event seq so a manual
 * reopen resumes after it via the `after` cursor).
 */
export function translatedEventToAgentSsePayload(ev: ClientLaneEvent): {
  type: string;
  data: Record<string, unknown>;
  i: number;
  ts: number;
} {
  return { type: ev.type, data: ev.data, i: ev.seq, ts: ev.timestamp };
}

/**
 * LIVE-PIPE TRANSLATOR (the "full response at once, never streamed" fix,
 * 2026-12-28): the GET /api/sandbox?stream=1 live pipe forwards the Worker's
 * Durable-Object SSE bytes. The DO's agent frames carry the WORKER's event
 * vocabulary (text_delta, thinking_delta, tool_call, tool_result) — while the
 * client pump's decoder + processor speak the SANDBOX vocabulary
 * (response.delta, reasoning.delta, tool.started, tool.result). The poll
 * paths (getJobEvents / pollJobEvents) translate through
 * translateWorkerEventForClient; the live pipe used to pipe bytes through
 * UNTRANSLATED, so every delta event was silently DROPPED by the client's
 * feeder — the run painted nothing live and the status-poll watchdog landed
 * the whole finished answer as one blob at the end. This filter translates
 * each COMPLETE `event: agent` frame mid-stream (buffered across chunk
 * boundaries, CRLF-tolerant) and passes every other frame (done, heartbeats,
 * unknown) through byte-for-byte.
 */
export function createAgentFrameTranslator(): {
  push(chunk: Uint8Array): string;
  flush(): string;
} {
  const decoder = new TextDecoder();
  let buf = "";

  const translateBlock = (raw: string): string => {
    // Only intercept agent frames — done/error/heartbeat frames pass through.
    if (!/(^|\n)event:\s*agent\s*(\n|$)/.test(raw)) return raw;
    let id = "";
    const dataLines: string[] = [];
    for (const line of raw.split("\n")) {
      if (line.startsWith("id:")) {
        const parsed = Number.parseInt(line.slice(3).trim(), 10);
        if (Number.isFinite(parsed)) id = String(parsed);
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trim());
      }
    }
    let parsed: { type?: unknown; data?: unknown; i?: unknown; ts?: unknown };
    try {
      parsed = JSON.parse(dataLines.join("\n")) as typeof parsed;
    } catch {
      // Torn/malformed payload — forward the frame verbatim; the client's
      // decoder already tolerates torn lines and the landing is unaffected.
      return raw;
    }
    const seq = Number(parsed.i ?? id ?? 0) || 0;
    const ts = Number(parsed.ts ?? Date.now()) || Date.now();
    const translated = translateWorkerEventForClient({
      seq,
      timestamp: ts,
      type: typeof parsed.type === "string" ? parsed.type : "unknown",
      data:
        parsed.data && typeof parsed.data === "object"
          ? (parsed.data as Record<string, unknown>)
          : {},
    });
    const payload = translatedEventToAgentSsePayload(translated);
    return `event: agent\nid: ${payload.i}\ndata: ${JSON.stringify(payload)}\n\n`;
  };

  const drain = (): string => {
    let out = "";
    let idx: number;
    // Frames are separated by a blank line (tolerate \r\n\r\n too).
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      out += translateBlock(block) + "\n\n";
    }
    return out;
  };

  return {
    push(chunk: Uint8Array): string {
      // CRLF-tolerant: normalize BEFORE splitting, never splitting a
      // multi-byte char (TextDecoder holds partial sequences back).
      buf += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, "\n");
      return drain();
    },
    flush(): string {
      buf += decoder.decode().replace(/\r\n/g, "\n");
      const out = drain();
      if (buf.trim()) {
        // A trailing complete-looking block (stream ended without the final
        // blank line) — translate/forward it too.
        const tail = buf;
        buf = "";
        return out + translateBlock(tail) + "\n\n";
      }
      return out;
    },
  };
}
