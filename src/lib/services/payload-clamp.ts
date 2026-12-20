/**
 * PAYLOAD HYGIENE (P0 fix, 2026-12-12 — the "minutes-long freeze on heavy
 * conversations" root cause):
 *
 * A single tool result (run_terminal dump, read_file content, workspace sync
 * payload) can be 256KB. Persist-time code wrote it into the message row's
 * `parts` timeline AND the tool_calls row's `result` AND (for write tools)
 * `args` — so one turn persisted the same blob up to three times, and a
 * 300-row windowed-hydration fetch materialized ~30MB+ of strings in ONE
 * synchronous chain (IDB read + parts mapping + store paint). The main
 * thread locked for minutes; small-text conversations never triggered it,
 * which is why every earlier fix "verified green" while the user still saw
 * the app freeze.
 *
 * Every clamp below is LOSSY-BUT-HONEST: oversized fields are truncated with
 * a visible marker, never silently dropped. The model-facing pipeline is
 * untouched (tool execution still sees full results in-turn); only the
 * PERSISTED copy is bounded.
 */

/** Per-string cap for persisted payloads (chars ≈ bytes for our content). */
export const PERSIST_STRING_CAP = 32 * 1024;

/** Marker appended when a persisted string was clamped. */
const CLAMP_MARKER = "\n…[clamped for storage — full value in the turn's live context]";

/** Clamp a string for storage. `undefined`/`null` pass through untouched. */
export function clampString(s: string | null | undefined): string | null | undefined {
  if (s === null || s === undefined) return s;
  if (typeof s !== "string") return s; // defensive: callers pass strings
  if (s.length <= PERSIST_STRING_CAP) return s;
  return s.slice(0, PERSIST_STRING_CAP) + CLAMP_MARKER;
}

/**
 * Clamp an arbitrary persisted value: strings directly, objects by
 * serializing once, clamping, and re-stringifying ONLY when they exceed the
 * cap (small objects round-trip unchanged — no needless re-stringify).
 */
export function clampValue<T>(v: T): T | string {
  if (v === null || v === undefined) return v as unknown as T;
  if (typeof v === "string") return clampString(v) as unknown as T;
  if (typeof v === "object") {
    let serialized: string;
    try {
      serialized = JSON.stringify(v);
    } catch {
      return v; // unserializable — store as-is, IDB will handle or reject
    }
    if (typeof serialized === "string" && serialized.length > PERSIST_STRING_CAP) {
      // Serialized form is fat → clamp the JSON text itself. The consumer
      // sees a JSON string instead of the object; the renderer's try/parse
      // falls back to raw text display, which is exactly the honest view.
      return (clampString(serialized) ?? "") as string;
    }
    return v;
  }
  return v;
}

/** Deep-clamp a persisted `parts` timeline (MessagePart[]-shaped). */
export function clampParts(parts: unknown[] | null | undefined): unknown[] | null | undefined {
  if (!Array.isArray(parts)) return parts;
  return parts.map((p) => {
    if (p === null || typeof p !== "object") return p;
    const part = { ...(p as Record<string, unknown>) };
    // Text part
    if (typeof part.content === "string") {
      part.content = clampString(part.content as string);
    }
    // Reasoning part
    if (typeof part.content === "object" && part.content !== null) {
      // (content can be an object on some part shapes — clamp inside too)
      part.content = clampValue(part.content);
    }
    // Tool part — the toolCall {args, result} pair is the fat payload.
    const tc = part.toolCall as Record<string, unknown> | null | undefined;
    if (tc && typeof tc === "object") {
      const toolCall = { ...tc };
      if (toolCall.args !== undefined) toolCall.args = clampValue(toolCall.args);
      if (toolCall.result !== undefined) toolCall.result = clampValue(toolCall.result);
      part.toolCall = toolCall;
    }
    return part;
  });
}
