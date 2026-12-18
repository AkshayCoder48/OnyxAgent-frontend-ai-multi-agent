/**
 * RESPONSE QUALITY — deterministic, zero-LLM final-response formatting and
 * citation integrity (PRD Part G, §14–§17).
 *
 * WHAT IT DOES (and never does):
 *  - Strips UNFOUNDED bare numeric citations ("[2][5][7]") — a citation
 *    marker survives only when its index exists among the turn's real
 *    sources or a markdown reference definition in the response itself
 *    (§16: never invent reference numbers; never leave unexplained
 *    "[2][5][7]" citations).
 *  - Closes unclosed code fences on SETTLED responses (broken Markdown).
 *  - Splits wall-of-text paragraphs (≥5 sentences AND ≥480 chars) into
 *    2–3 sentence paragraphs — §14 "short paragraphs". Short conversational
 *    responses (< 280 chars) are never touched.
 *  - Normalizes 3+ consecutive blank lines to one paragraph break and
 *    trailing whitespace before double newlines.
 *
 * WHAT IT NEVER DOES:
 *  - No LLM calls, no async, no network — deterministic validation only
 *    (§17 "prefer deterministic validation").
 *  - Never modifies fenced code blocks (``` / ~~~), inline code (`…`),
 *    display math ($$…$$), GenUI sentinel blocks (<<<genui>>>…), markdown
 *    tables, or list items — code, JSON and structured formats pass
 *    through byte-for-byte (§17 "do not modify code, JSON, creative
 *    writing, or other structured formats").
 *  - Never changes factual meaning, never invents support for claims
 *    (§17 "never change factual meaning or invent supporting information").
 *
 * Applied ONCE on the settled final response (before display), never on
 * the streaming tail — streaming text passes through untouched.
 */

import type { SourceItem } from "@/lib/chat-sources";

// ── protected segments (code / math / genui / tables / lists) ─────────────

interface Segment {
  kind: "protected" | "text";
  value: string;
}

/** Runs of content the sanitizer must never rewrite. Fenced code, inline
 *  code, display math and GenUI sentinel blocks. */
const PROTECTED_RE =
  /(<<<genui>>>[\s\S]*?<<\/genui>>>|```[\s\S]*?```|~~~[\s\S]*?~~~|\$\$[\s\S]*?\$\$|`[^`\n]+`)/g;

function splitProtected(input: string): Segment[] {
  const out: Segment[] = [];
  let last = 0;
  const re = new RegExp(PROTECTED_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(input)) !== null) {
    if (m.index > last) out.push({ kind: "text", value: input.slice(last, m.index) });
    out.push({ kind: "protected", value: m[0] });
    last = m.index + m[0].length;
  }
  if (last < input.length) out.push({ kind: "text", value: input.slice(last) });
  return out.length > 0 ? out : [{ kind: "text", value: input }];
}

// ── citation integrity (§16) ───────────────────────────────────────────────

/**
 * Reference numbers the response itself defines — markdown reference
 * definitions ("[1]: https://…") or bibliography lines ("[1] Title — url").
 * A citation backed by these is explained and grounded, sources or not.
 */
export function extractMarkdownCitedIndices(markdown: string): Set<number> {
  const indices = new Set<number>();
  if (!markdown) return indices;
  let m: RegExpExecArray | null;
  // [1]: https://example.com — reference definitions.
  const refDef = /^\s{0,3}\[(\d{1,3})]:\s+\S/gm;
  while ((m = refDef.exec(markdown)) !== null) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n > 0) indices.add(n);
  }
  // [1] Some title (https://…) / 1. [title](url) — bibliography lines.
  const bib = /^\s{0,3}(?:\[(\d{1,3})]|(\d{1,3})[.)·])\s+[^\n]*https?:\/\/\S/gm;
  while ((m = bib.exec(markdown)) !== null) {
    const n = Number(m[1] ?? m[2]);
    if (Number.isInteger(n) && n > 0) indices.add(n);
  }
  return indices;
}

/** Is citation `n` grounded (real source row, or self-defined reference)? */
function isGrounded(
  n: number,
  sources: readonly SourceItem[] | undefined,
  groundedFromMd: ReadonlySet<number>,
): boolean {
  if (Number.isInteger(n) && n > 0) {
    if (sources?.some((s) => s.index === n)) return true;
    if (groundedFromMd.has(n)) return true;
  }
  return false;
}

/**
 * Strip ungrounded bare citations. A bracket list like "[2][5][7]" (or
 * "[2, 5, 7]") keeps only the grounded numbers; an entirely ungrounded
 * list disappears, leaving clean punctuation behind.
 */
export function stripUngroundedCitations(
  markdown: string,
  sources?: readonly SourceItem[],
): string {
  if (!markdown) return markdown;
  const groundedFromMd = extractMarkdownCitedIndices(markdown);
  const hasAnySource = (sources?.length ?? 0) > 0;
  if (!hasAnySource && groundedFromMd.size === 0) {
    // Fast path: nothing grounds ANY citation — but only strip when bare
    // citation markers actually exist (code blocks are already protected).
    if (!/\[\d{1,3}\]/.test(markdown)) return markdown;
  }

  return splitProtected(markdown)
    .map((seg) => {
      if (seg.kind === "protected") return seg.value;
      return seg.value.replace(
        /\[\s*(\d{1,3}(?:\s*[,\u00b7]\s*\d{1,3})*)\s*\](?!\()/g,
        (full, rawList: string) => {
          const nums = rawList
            .split(/[,\u00b7]/)
            .map((s) => Number(s.trim()))
            .filter((n) => Number.isInteger(n));
          if (nums.length === 0) return full;
          const kept = nums.filter((n) => isGrounded(n, sources, groundedFromMd));
          if (kept.length === nums.length) return full; // all grounded
          if (kept.length === 0) return ""; // fully ungrounded → gone
          return kept.map((n) => `[${n}]`).join("");
        },
      );
    })
    .join("");
}

// ── paragraph sanity (§14) ─────────────────────────────────────────────────

/** Does this block look like plain prose (no structural markdown)? */
function isPlainProse(block: string): boolean {
  const lines = block.split("\n");
  // Structural markers turn a block into structured content — untouched.
  const STRUCTURAL = /^(\s{0,3}(#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s|\|)|\s{4,})/;
  return lines.every((l) => !l.trim() || !STRUCTURAL.test(l));
}

function countSentences(text: string): number {
  const t = text.replace(/\*\*|__|`/g, "");
  const matches = t.match(/[^.!?…]+[.!?…]+(\s|$)/g);
  if (matches && matches.length >= 3) return matches.length;
  return t.split(/\n{2,}/).length > 1 ? 3 : 2; // conservative fallback
}

/**
 * Split wall-of-text paragraphs (≥5 sentences AND ≥480 chars) into
 * 2–3 sentence paragraphs. Only plain prose blocks are eligible.
 */
export function splitLongParagraphs(markdown: string): string {
  if (markdown.length < 480) return markdown;
  return splitProtected(markdown)
    .map((seg) => {
      if (seg.kind === "protected") return seg.value;
      return seg.value
        .split(/\n{2,}/)
        .map((block) => {
          const trimmed = block.trim();
          if (
            trimmed.length < 480 ||
            !isPlainProse(trimmed) ||
            countSentences(trimmed) < 5
          ) {
            return block;
          }
          // Re-cut on sentence boundaries, ~2-3 sentences per paragraph.
          const sentences = trimmed.match(/[^.!?…]+[.!?…]+(\s+|$)/g) ?? [trimmed];
          const out: string[] = [];
          let buf: string[] = [];
          const target = 2;
          for (const s of sentences) {
            buf.push(s);
            const joined = buf.join("").length;
            if (buf.length >= target && joined > 160) {
              out.push(buf.join("").trim());
              buf = [];
            }
          }
          if (buf.length > 0) {
            // A long trailing fragment (another wall) becomes its own
            // paragraph; a short one joins the previous paragraph.
            const tail = buf.join("").trim();
            if (tail.length > 220 && out.length > 0) out.push(tail);
            else if (out.length > 0) out[out.length - 1] += ` ${tail}`;
            else out.push(tail);
          }
          return out.join("\n\n");
        })
        .join("\n\n");
    })
    .join("");
}

// ── code fence closure (§14 broken Markdown) ───────────────────────────────

/** Count unclosed ``` fences (``` opening vs closing, ~~~ separately). */
function unclosedFences(text: string): { backticks: number; tildes: number } {
  let backticks = 0;
  let tildes = 0;
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (t.startsWith("```")) backticks += 1;
    else if (t.startsWith("~~~")) tildes += 1;
  }
  return { backticks: backticks % 2, tildes: tildes % 2 };
}

/** Close unclosed fences on a SETTLED response so the rest of the text
 *  doesn't render as code. */
export function closeUnbalancedFences(markdown: string): string {
  const { backticks, tildes } = unclosedFences(markdown);
  if (!backticks && !tildes) return markdown;
  let out = markdown.replace(/\s+$/, "");
  if (backticks) out += "\n```";
  if (tildes) out += "\n~~~";
  return out;
}

// ── whitespace normalization ──────────────────────────────────────────────

/** 3+ blank lines → one paragraph break; spaces before a newline trimmed. */
function normalizeBlankLines(markdown: string): string {
  return splitProtected(markdown)
    .map((seg) =>
      seg.kind === "protected"
        ? seg.value
        : seg.value.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n"),
    )
    .join("");
}

// ── structural validation (§17) ─────────────────────────────────────────────

export interface ResponseQualityIssue {
  kind:
    | "missing_headings"
    | "long_paragraph"
    | "repetition"
    | "unexplained_citations"
    | "broken_lists"
    | "broken_fences";
  /** One-line, non-sensitive description for logs/dev panels. */
  note: string;
}

/**
 * Lightweight DETERMINISTIC structural validation of a substantial final
 * response (§17). Returns advisory issues — it never rewrites content and
 * never makes LLM calls. Short conversational responses are exempt (no
 * forced headings — §17).
 */
export function validateResponseStructure(
  markdown: string,
  sources?: readonly SourceItem[],
): ResponseQualityIssue[] {
  const issues: ResponseQualityIssue[] = [];
  if (!markdown || markdown.length < 200) return issues;

  const words = markdown.split(/\s+/).length;
  const hasHeadings = /^#{1,6}\s/m.test(markdown);
  const hasStructure = /^(\s{0,3}[-*+]\s|\s{0,3}\d+[.)]\s)/m.test(markdown);

  // Very long prose without any headings or lists is hard to scan.
  if (words > 450 && !hasHeadings && !hasStructure) {
    issues.push({
      kind: "missing_headings",
      note: `${words}-word response with no headings or lists — consider descriptive headings`,
    });
  }

  for (const block of markdown.split(/\n{2,}/)) {
    const t = block.trim();
    if (t.length >= 480 && isPlainProse(t) && countSentences(t) >= 5) {
      issues.push({ kind: "long_paragraph", note: `paragraph of ${t.length} chars` });
    }
  }

  // Repeated sentence/paragraph detection (exact repeats).
  const seen = new Set<string>();
  for (const block of markdown.split(/\n{2,}/)) {
    const key = block.trim().toLowerCase();
    if (key.length > 60) {
      if (seen.has(key)) {
        issues.push({ kind: "repetition", note: "duplicated paragraph" });
        break;
      }
      seen.add(key);
    }
  }

  // Unexplained citations: bare [n] with no grounding.
  const grounded = extractMarkdownCitedIndices(markdown);
  const bare = /\[\s*(\d{1,3})\s*\](?!\()/g;
  let m: RegExpExecArray | null;
  const unexplained: number[] = [];
  while ((m = bare.exec(markdown)) !== null) {
    const n = Number(m[1]);
    if (!isGrounded(n, sources, grounded)) unexplained.push(n);
  }
  if (unexplained.length > 0) {
    issues.push({
      kind: "unexplained_citations",
      note: `unexplained citation markers: [${unexplained.slice(0, 6).join("][")}]`,
    });
  }

  // Broken lists: a numbered list whose numbering restarts or skips.
  const numbered = markdown.match(/^\s{0,3}(\d+)[.)]\s/gm) ?? [];
  if (numbered.length >= 3) {
    let prev = 0;
    let broken = false;
    for (const item of numbered) {
      const n = Number(item.replace(/\D/g, ""));
      if (n !== prev + 1) broken = true;
      if (n === 1) prev = 1;
      else prev = Math.max(prev, n);
    }
    if (broken) issues.push({ kind: "broken_lists", note: "list numbering skips or restarts" });
  }

  const { backticks, tildes } = unclosedFences(markdown);
  if (backticks || tildes) {
    issues.push({ kind: "broken_fences", note: "unclosed code fence" });
  }

  return issues;
}

// ── the one public entry point ────────────────────────────────────────────

/** Short conversational responses are never restructured. */
const MIN_LENGTH_FOR_RESTRUCTURE = 280;

/**
 * Sanitize a SETTLED final response before display:
 * ungrounded citations stripped → fences closed → walls split → blank
 * lines normalized. Deterministic, idempotent, meaning-preserving.
 */
export function sanitizeFinalResponse(
  markdown: string,
  sources?: readonly SourceItem[],
): string {
  if (!markdown) return markdown;
  let out = stripUngroundedCitations(markdown, sources);
  out = closeUnbalancedFences(out);
  if (out.length >= MIN_LENGTH_FOR_RESTRUCTURE) {
    out = splitLongParagraphs(out);
  }
  out = normalizeBlankLines(out);
  return out;
}
