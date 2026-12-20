/**
 * Lenient JSON — repair TRUNCATED JSON payloads.
 *
 * WHY (user report 2026-12-20, round 15): the sandbox runner used to cap the
 * `tool.result` event payload at 4000 chars, so every tool result larger than
 * that (image_search / video_search result envelopes are 4–30 KB) arrived as
 * an unterminated JSON string: `JSON.parse` threw, the generative cards
 * failed, and the raw, CUT JSON dumped into the chat. The runner now emits
 * the full result (v18), but messages persisted BEFORE the fix still carry
 * truncated strings — and any future producer that cuts a JSON payload
 * should degrade to a CARD with the complete prefix, never a raw dump.
 *
 * The repair finds the longest prefix that ends at a VALUE boundary (the end
 * of a complete string/number/bool/object/array element), strips a dangling
 * trailing comma, and closes every still-open brace/bracket. Bounded attempts
 * (a few hundred boundaries at most) — this never runs hot on big payloads.
 */

interface ValueBoundary {
  /** Prefix length (exclusive end) ending right AFTER a complete value. */
  end: number;
}

/** Scan the raw text once, collecting every value boundary (a streaming-JSON
 *  state machine: object context tracks whether the next string token is a
 *  KEY or a VALUE, so key quotes never become false boundaries). */
function scanBoundaries(raw: string): ValueBoundary[] {
  const boundaries: ValueBoundary[] = [];
  const stack: string[] = [];
  // expectKey per open container: true right after `{` or after `,` inside
  // an object (a key is expected); false inside arrays and after `:`.
  const expectKey: boolean[] = [];
  let inString = false;
  let escaped = false;

  const topIsObject = () => stack.length > 0 && stack[stack.length - 1] === "{";

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      if (inString) escaped = true;
      continue;
    }
    if (ch === '"') {
      if (!inString) {
        // Opening a string token: keys do not get boundaries.
        inString = true;
        continue;
      }
      // Closing quote — a VALUE string completed (keys keep expectKey true
      // and record nothing).
      inString = false;
      if (!topIsObject() || !expectKey[expectKey.length - 1]) {
        boundaries.push({ end: i + 1 });
      }
      continue;
    }
    if (inString) continue;
    if (ch === "{") {
      stack.push(ch);
      expectKey.push(true);
    } else if (ch === "[") {
      stack.push(ch);
      expectKey.push(false);
    } else if (ch === "}" || ch === "]") {
      stack.pop();
      expectKey.pop();
      boundaries.push({ end: i + 1 });
    } else if (ch === ",") {
      // The value right before this comma is complete.
      boundaries.push({ end: i });
      if (topIsObject()) expectKey[expectKey.length - 1] = true;
    } else if (ch === ":") {
      if (topIsObject()) expectKey[expectKey.length - 1] = false;
    }
  }
  // Trailing cut OUTSIDE any string literal — a number/bool/null or a whole
  // container that ends exactly at the cut is still a complete value
  // (e.g. `{"b": 12` or `{"a": [1, 2`).
  if (!inString && boundaries.every((b) => b.end < raw.length)) {
    boundaries.push({ end: raw.length });
  }
  return boundaries;
}

/** Build a closable candidate from a prefix: strip the trailing comma /
 *  whitespace, then close every still-open bracket (and an unterminated
 *  string, when the prefix somehow ends inside one). Returns null when the
 *  candidate cannot possibly be a top-level object/array. */
function closeCandidate(raw: string, end: number): string | null {
  let cand = raw.slice(0, end).replace(/[\s,]+$/, "");
  if (!cand.startsWith("{") && !cand.startsWith("[")) return null;
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < cand.length; i++) {
    const ch = cand[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      if (inString) escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{" || ch === "[") stack.push(ch);
    else if (ch === "}" || ch === "]") stack.pop();
  }
  if (inString) cand += '"';
  for (let i = stack.length - 1; i >= 0; i--) cand += stack[i] === "{" ? "}" : "]";
  return cand;
}

/**
 * Parse `raw`, repairing a truncated JSON document. Returns the parsed value
 * or null when the text is not JSON-shaped at all (no `{`/`[` head, or no
 * candidate ever parses).
 */
export function parseLenientJson<T = unknown>(raw: string): T | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    // fall through to repair
  }
  if (!/^[\s[{]/.test(raw)) return null;
  const boundaries = scanBoundaries(raw);
  // Walk backwards from the LONGEST boundary — the first candidate that
  // parses wins (the most complete prefix). The cap bounds pathological
  // inputs; real payloads resolve in a handful of attempts.
  for (let b = boundaries.length - 1; b >= 0 && boundaries.length - b <= 300; b--) {
    const cand = closeCandidate(raw, boundaries[b]!.end);
    if (cand === null) continue;
    try {
      return JSON.parse(cand) as T;
    } catch {
      // try the previous boundary
    }
  }
  return null;
}
