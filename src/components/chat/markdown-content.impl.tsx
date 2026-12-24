"use client";

import React from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import type { PluggableList } from "unified";
import "katex/dist/katex.min.css";
import { createLowlight, common as commonLangs } from "lowlight";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import { ChevronDown, ExternalLink } from "lucide-react";

import { CopyButton } from "./copy-button";
import { StreamCursor } from "@/components/assistant-ui/elements";
import type { MarkdownContentProps } from "./markdown-content";
import { proxiedImageUrl } from "@/lib/media-proxy";
import { SaveCodeButton } from "./code-save-dialog";
import { HtmlPreviewButton, isPreviewableHtml } from "./html-preview";
import {
  CitationCard,
  KvGrid,
  LinkPreviewCard,
  kvItemsFromListChildren,
  mapNonFencedSpans,
  parseCardTitle,
  preprocessDisplayMath,
  preprocessStandaloneLinks,
  preprocessRawResultLists,
  standaloneLinkCard,
} from "./md-glass";
import type { SourceItem } from "@/lib/chat-sources";

/** Parse `language-xyz` from a fenced-code `<code>` className. */
function languageLabel(className: string | undefined): string | null {
  if (!className) return null;
  const match = /(?:^|\s)language-([a-z0-9+\-]+)/i.exec(className);
  return match && match[1] ? match[1].toLowerCase() : null;
}

// ── HTML <details>/<summary> COLLAPSIBLES ────────────────────────────────────
// Models frequently wrap answer sections in raw HTML details blocks:
//   <details><summary>Why it matters →</summary>…markdown…</details>
// react-markdown escapes raw HTML (no rehype-raw — XSS-safe by default), so
// these rendered as literal tags. We pre-split COMPLETE blocks out of the
// markdown and render them as native <details> collapsibles (Terra-styled);
// the body renders as markdown inside. Incomplete blocks (still streaming,
// no closing tag) keep rendering as plain text until they complete — the
// same one-shot completion model GenUI blocks use.

type MdSegment =
  | { kind: "md"; text: string }
  | { kind: "details"; summary: string; body: string };

const DETAILS_BLOCK_RE =
  /<details\b[^>]*>\s*<summary\b[^>]*>([\s\S]*?)<\/summary\s*>([\s\S]*?)<\/details\s*>/gi;

/** Split markdown (already citation-preprocessed) into md + details segments. */
function splitHtmlDetails(content: string): MdSegment[] {
  DETAILS_BLOCK_RE.lastIndex = 0;
  const segs: MdSegment[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = DETAILS_BLOCK_RE.exec(content)) !== null) {
    if (m.index > last) segs.push({ kind: "md", text: content.slice(last, m.index) });
    segs.push({
      kind: "details",
      summary: decodeHtmlEntities(stripInlineHtmlTags(m[1] ?? "")),
      body: (m[2] ?? "").trim(),
    });
    last = m.index + m[0].length;
  }
  if (segs.length === 0) return [{ kind: "md", text: content }];
  if (last < content.length) segs.push({ kind: "md", text: content.slice(last) });
  return segs;
}

const HTML_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  rarr: "\u2192", larr: "\u2190", uarr: "\u2191", darr: "\u2193", harr: "\u2194",
  mdash: "\u2014", ndash: "\u2013", hellip: "\u2026", bull: "\u2022", middot: "\u00B7",
  copy: "\u00A9", reg: "\u00AE", trade: "\u2122", deg: "\u00B0", times: "\u00D7",
  divide: "\u00F7", plusmn: "\u00B1", laquo: "\u00AB", raquo: "\u00BB",
  ldquo: "\u201C", rdquo: "\u201D", lsquo: "\u2018", rsquo: "\u2019",
};

function safeCodePoint(cp: number): string {
  if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return "";
  try {
    return String.fromCodePoint(cp);
  } catch {
    return "";
  }
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => safeCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => safeCodePoint(parseInt(d, 10)))
    .replace(/&([a-z][a-z0-9]*);/gi, (m, name: string) => HTML_ENTITIES[name.toLowerCase()] ?? m);
}

function stripInlineHtmlTags(s: string): string {
  // Drop tags but keep a space where they stood so "a<b>b</b>c" → "a b c",
  // then collapse the whitespace runs that creates.
  return s
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Native <details> collapsible — GLASS KIT 28: translucent surface, hairline
 *  border, soft radius and the chevron disclosure (the app's idiom). The
 *  browser owns open/close; the glass surface rides the theme tokens. */
function HtmlDetailsBlock({ summary, children }: { summary: string; children: React.ReactNode }) {
  return (
    <details className="md-glass-card group my-3 overflow-hidden rounded-xl">
      <summary
        className="hover:text-foreground flex cursor-pointer list-none items-center gap-2 px-3.5 py-2.5 text-sm font-medium text-foreground/75 transition-colors [&::-webkit-details-marker]:hidden"
      >
        <ChevronDown
          className="text-muted-foreground h-3.5 w-3.5 shrink-0 transition-transform duration-200 group-open:rotate-180"
          aria-hidden
        />
        {summary || "Details"}
      </summary>
      <div
        className="px-3.5 pt-3 pb-3.5 text-[15px] leading-[1.68]"
        style={{ borderTop: "1px solid var(--glass-line)" }}
      >
        {children}
      </div>
    </details>
  );
}

/**
 * Pre-process markdown to turn bare citation markers [N] into markdown links
 * with a special `#cite-N` href. The `a` component override below detects this
 * and renders a superscript citation chip (Beta V1.2, AICSS "Inline
 * Citations" recipe) with a hover tooltip naming the source.
 *
 * Only replaces [N] that is NOT followed by `(` (already a link) or `:` (link
 * reference definition).
 *
 * FENCE + INLINE-CODE AWARE (2026-12-21 bug-hunt): this used to run as a
 * plain String.replace over the ENTIRE document — `items[0]` or
 * `matrix[10]` inside (fenced OR inline) code rendered literally as
 * `items[[0]](#cite-0)`, silently corrupting code answers and whatever the
 * Copy button then put on the clipboard. Now it rides the shared
 * mapNonFencedSpans rail AND skips inline `…` code spans.
 */
function preprocessCitations(content: string): string {
  return mapNonFencedSpans(content, (span) => {
    // Protect inline code spans, transform only the prose between them.
    const kept: string[] = [];
    const masked = span.replace(/(`+)([\s\S]*?)\1/g, (m) => {
      kept.push(m);
      return `\u0000CITEKEEP${kept.length - 1}\u0000`;
    });
    const transformed = masked.replace(/\[(\d{1,3})\](?![\(:])/g, (_, n) => `[[${n}]](#cite-${n})`);
    return transformed.replace(/\u0000CITEKEEP(\d+)\u0000/g, (_, i) => kept[Number(i)] ?? "");
  });
}

// ── STREAMING TEXT — WORD-FADE CASCADE ──────────────────────────────────────
// (Animation state ≠ text state.) The word-typewriter (useWordTypewriter in
// message-item) paces the reveal WORD BY WORD and exposes the fade duration
// chosen for the latest word. Here, the prose renderers split revealed text
// into whitespace + per-word spans (.wf): each word span fades in ONCE on
// mount over that duration, and the engine reveals the next word exactly
// when the previous fade completes — a seamless word-after-word cascade
// whose pace follows the AI's streaming speed. The context also carries the
// trailing state the CODE BLOCK needs:
//   • CODE BLOCKS — the trailing code block renders plain monospace while
//     it grows (soft line-flash only, no text fade) and the settled
//     syntax-highlighted tree once complete — highlighting, colors, copy
//     and scrolling intact. Code/pre text is never word-wrapped.
//   • HISTORICAL MESSAGES — `stream.streaming` is false for hydrated
//     history: zero animation DOM, fully settled render.
const StreamFreshContext = React.createContext<{
  streaming: boolean;
  lastWord: string;
  /** Fade duration for the latest word (0 = wrapping disabled). */
  fadeMs: number;
}>({
  streaming: false,
  lastWord: "",
  fadeMs: 0,
});

/** One streamed word — settles in once on mount with the MOTION-BLUR
 *  reveal (blur 5px→0 + opacity, the uploaded streaming-lab animation).
 *  The animation duration is baked into the inline style AT MOUNT and
 *  mapped from the engine's current pace — 180ms (fast cascade) to the
 *  full luxurious 360ms (relaxed stream) — so concurrent blur surfaces
 *  stay bounded no matter how fast tokens arrive. The memo comparator
 *  deliberately ignores `fadeMs` so later pace changes never re-time an
 *  already-running (or finished) settle — only genuinely NEW words
 *  animate. Text never changes for a mounted word (the reveal is
 *  append-only), so the comparator's single check is sound. */
const settleDuration = (fadeMs: number) =>
  Math.max(180, Math.min(360, Math.round(fadeMs * 2)));

const FadeWord = React.memo(
  function FadeWord({ text, fadeMs }: { text: string; fadeMs: number }) {
    return (
      <span className="wf" style={{ animationDuration: `${settleDuration(fadeMs)}ms` }}>
        {text}
      </span>
    );
  },
  (prev, next) => prev.text === next.text,
);

/** Split a plain string into whitespace text nodes + fading word spans.
 *  Keys are the word's ordinal WITHIN this string node — the revealed text
 *  only ever grows by appending complete words, so existing keys stay
 *  stable across renders and their spans never remount (no re-animation). */
function wrapStringWords(s: string, fadeMs: number): React.ReactNode {
  if (!/\S/.test(s)) return s; // pure whitespace — nothing to fade
  const out: React.ReactNode[] = [];
  const re = /(\s+)|(\S+)/g;
  let m: RegExpExecArray | null;
  let w = 0;
  while ((m = re.exec(s))) {
    if (m[1] !== undefined) {
      out.push(m[1]);
    } else {
      out.push(<FadeWord key={`w${w++}`} text={m[2] as string} fadeMs={fadeMs} />);
    }
  }
  return out.length === 1 ? out[0] : out;
}

/** Recursively wrap every plain string of a prose node tree in fading word
 *  spans (while streaming). Code/pre subtrees are left untouched — code
 *  text renders plain. Elements keep their identity via cloneElement, so
 *  inline formatting (<strong>, links, citation chips) reconciles in place
 *  and only their words wrap. */
function wrapStreamWords(node: React.ReactNode, fadeMs: number): React.ReactNode {
  if (typeof node === "string") return wrapStringWords(node, fadeMs);
  if (Array.isArray(node)) {
    let changed = false;
    const mapped = node.map((child) => {
      const wrapped = wrapStreamWords(child, fadeMs);
      if (wrapped !== child) changed = true;
      return wrapped;
    });
    return changed ? mapped : node;
  }
  if (React.isValidElement(node)) {
    if (node.type === "code" || node.type === "pre") return node;
    const children = (node.props as { children?: React.ReactNode }).children;
    if (children == null) return node;
    const wrapped = wrapStreamWords(children, fadeMs);
    if (wrapped === children) return node;
    return React.cloneElement(node, undefined, wrapped);
  }
  return node;
}

// Citation sources for THIS message (Beta V1.2). Provided by MarkdownContent
// per render so the module-scoped `a` override can look up the source title
// for the superscript chip's tooltip — same context pattern as the stream.
const CiteSourcesContext = React.createContext<readonly SourceItem[]>([]);

/** Find the source a [n] marker points at (first web match by index). */
function findSource(sources: readonly SourceItem[], n: number): SourceItem | undefined {
  return sources.find((s) => s.index === n && s.type === "web") ?? sources.find((s) => s.index === n);
}

/** Extract the last non-whitespace word of a string, lowercased + stripped
 *  of markdown punctuation — used to detect the trailing code block. */
function lastPlainWord(s: string): string {
  const words = s.replace(/[*_`~[\]]/g, " ").split(/\s+/).filter(Boolean);
  const last = words.length ? words[words.length - 1] : undefined;
  return last ? last.toLowerCase() : "";
}

/** Strip any CURSOR markers that leaked into paragraph children.
 *  Defensive — the content should already be cleaned before parsing,
 *  but this catches any residual markers. */
function stripCursorMarkers(child: React.ReactNode): React.ReactNode {
  if (typeof child === "string") {
    return child
      .replaceAll("\u0000CURSOR\u0000", "")
      .replaceAll(/\u0000?CURSOR\u0000?/g, "")
      .replaceAll(":CURSOR:", "");
  }
  if (Array.isArray(child)) {
    return child.map(stripCursorMarkers);
  }
  return child;
}

/** Stream-fade hook for prose containers: while this message streams,
 *  wrap the children's plain strings in per-word fading spans (.wf);
 *  settled renders return the children untouched. */
function useStreamFadeChildren(children: React.ReactNode): React.ReactNode {
  const { streaming, fadeMs } = React.useContext(StreamFreshContext);
  if (!streaming || fadeMs <= 0) return children;
  return wrapStreamWords(children, fadeMs);
}

/**
 * Paragraph renderer. While streaming, every word fades in through the
 * word-fade cascade (spans mounted here, paced by the engine upstream);
 * settled renders are plain prose.
 *
 * GLASS KIT 18/22: a paragraph that is JUST a standalone external link
 * (preprocessed with a card marker title) renders as a link-preview or
 * citation glass card instead of an inline link — see md-glass.tsx.
 */
function StreamParagraph({ children, ...props }: React.ComponentPropsWithoutRef<"p">) {
  const card = standaloneLinkCard(children);
  if (card) return <>{card}</>;
  return (
    <p className="mb-3 leading-relaxed last:mb-0" {...props}>
      {useStreamFadeChildren(stripCursorMarkers(children))}
    </p>
  );
}

/** Recursively extract the plain text of a node tree (for the code-block
 *  Copy button — works for highlighted code, not just raw strings). */
function extractText(nodes: React.ReactNode): string {
  if (nodes == null || typeof nodes === "boolean") return "";
  if (typeof nodes === "string" || typeof nodes === "number") return String(nodes);
  if (Array.isArray(nodes)) return nodes.map(extractText).join("");
  if (React.isValidElement(nodes)) {
    return extractText((nodes.props as { children?: React.ReactNode }).children);
  }
  return "";
}

// ── SYNTAX HIGHLIGHTING — memoized, stream-stable (spec §12/§19–§21) ────────
// rehype-highlight re-tokenized EVERY code block on EVERY markdown re-parse
// (each typewriter tick) — the dominant CPU cost of streaming code-heavy
// responses (the "laggy on large chats" report). Highlighting now
// lives HERE, behind a content-keyed module cache:
//
//   • UNCHANGED code blocks return the CACHED React element tree — the same
//     element reference, so React bails out of that subtree entirely: zero
//     re-highlight, zero re-reconcile while the message streams around it.
//   • Only the ACTIVELY GROWING block re-highlights (one block, and only
//     when it is not the trailing one — see CodeBlock below).
//   • Syntax colors, indentation, whitespace and the Copy button are fully
//     preserved; the cache is bounded with insertion-order eviction.
const lowlight = createLowlight(commonLangs);
const HIGHLIGHT_CACHE_MAX = 64;
const highlightCache = new Map<string, React.ReactNode>();

/** Cheap FNV-1a string hash — collision-safe cache keys for code content. */
function hashString(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36) + ":" + s.length;
}

/** Highlight `code` as `lang` → React node. Cached by (lang, content hash):
 * identical content always returns the SAME element reference (React bail). */
function highlightedCode(code: string, lang: string | null): React.ReactNode {
  const key = `${lang ?? "plain"}:${hashString(code)}`;
  const cached = highlightCache.get(key);
  if (cached !== undefined) return cached;
  let node: React.ReactNode;
  if (lang && lowlight.registered(lang)) {
    try {
      const tree = lowlight.highlight(lang, code);
      node = toJsxRuntime(tree, { jsx, jsxs, Fragment });
    } catch {
      node = code;
    }
  } else {
    node = code;
  }
  highlightCache.set(key, node);
  if (highlightCache.size > HIGHLIGHT_CACHE_MAX) {
    const oldest = highlightCache.keys().next().value;
    if (oldest !== undefined) highlightCache.delete(oldest);
  }
  return node;
}

/**
 * Code block — the warm-charcoal `.chat-code` card (Terra spec):
 *
 *   • While this block is the one currently ENDING the streamed content
 *     (code actively streaming in), the body renders as plain monospace
 *     text grouped per line — each new line mounts with the soft
 *     `onyx-code-line` background flash (background-only: text is always
 *     full ink, NO per-char/per-word fade). Syntax tokens arrive chunked,
 *     so per-char spans inside them would break the plain-line render.
 *   • Otherwise (settled, or a code block the stream has moved past) the
 *     body renders the memoized syntax-highlighted tree (`highlightedCode`)
 *     — colors appear the moment the block completes, and never re-render
 *     while anything else streams.
 *
 * `white-space` stays `pre` on the parent `<pre>`, and Copy copies the raw
 * extracted text — indentation, line breaks and formatting are preserved in
 * both modes.
 */
function CodeBlock({ children, ...props }: React.ComponentPropsWithoutRef<"pre"> & { children?: React.ReactNode }) {
  const stream = React.useContext(StreamFreshContext);
  const codeElement = children as React.ReactElement<{
    children?: React.ReactNode;
    className?: string;
  }>;
  const codeChildren = codeElement?.props?.children;
  const codeContent = typeof codeChildren === "string" ? codeChildren : extractText(codeChildren);
  const lang = languageLabel(codeElement?.props?.className);

  // Is this block the trailing edge of the stream? (Its raw text ends the
  // streamed content — code is arriving right now.)
  const trailing =
    stream.streaming &&
    (() => {
      const t = codeContent.replace(/\s+/g, " ").trim().toLowerCase();
      const w = stream.lastWord.toLowerCase();
      return !!t && !!w && t.endsWith(w);
    })();

  let body: React.ReactNode;
  if (trailing && codeContent) {
    // ACTIVE CODE — plain text, one span per line (stable keys) so a
    // completed line never re-renders as code grows. The `onyx-code-line`
    // flash is background-only (no text opacity change); the characters
    // render plain at full ink and the block settles into syntax colors
    // the moment it completes.
    const lines = codeContent.split("\n");
    body = (
      <code className={lang ? `language-${lang}` : undefined}>
        {lines.map((line, i) => (
          <span key={`cl-${i}`} className="onyx-code-line">
            {line}
            {i < lines.length - 1 ? "\n" : ""}
          </span>
        ))}
      </code>
    );
  } else {
    // SETTLED CODE — memoized syntax-highlighted tree (colors on).
    body = codeContent ? (
      <code className={lang ? `language-${lang}` : undefined}>{highlightedCode(codeContent, lang)}</code>
    ) : (
      children
    );
  }

  // GLASS KIT 01 · Glass code block: warm charcoal canvas (dark in every
  // theme — the existing design decision) inside glass chrome — hairline
  // borders with a lit top edge, gradient header strip with the language
  // label and (HTML blocks only) Preview + Save + Copy glass buttons, a
  // 13px/1.8 body and a code FOOT (lines · UTF-8 · language). The kit's
  // syntax palette rides the `.chat-code .hljs-*` scope (globals.css).
  const lineCount = codeContent ? codeContent.replace(/\n+$/, "").split("\n").length : 0;
  return (
    <div className="group chat-code my-4 max-w-full overflow-hidden rounded-[17px]" style={{ backgroundColor: "var(--chat-code-bg)" }}>
      {(lang || codeContent) && (
        <div
          className="chat-code-head flex items-center justify-between px-3.5 py-2 font-mono text-[11px] tracking-[0.04em] uppercase"
          style={{ backgroundColor: "var(--chat-code-header-bg)", color: "#c8c3b9" }}
        >
          <span>{lang ?? "code"}</span>
          {codeContent && (
            <span className="flex shrink-0 items-center gap-1.5 normal-case">
              {/* HTML Preview (user request 2026-11-14, replacing the removed
                  preview_html agent tool): the APP detects HTML blocks and
                  renders them live in a sandboxed popup card — just before
                  the Save affordance. */}
              {isPreviewableHtml(lang, codeContent) && (
                <HtmlPreviewButton
                  code={codeContent}
                  className="chat-code-btn text-[#a5947c] hover:text-[#e8decc]"
                />
              )}
              {/* Save to Files — asks for location / name / extension. */}
              <SaveCodeButton
                code={codeContent}
                lang={lang}
                className="chat-code-btn text-[#a5947c] hover:text-[#e8decc]"
              />
              <CopyButton
                text={codeContent}
                label="Copy"
                className="chat-code-btn h-6 gap-1 px-1.5 text-[11px] text-[#a5947c] hover:text-[#e8decc]"
              />
            </span>
          )}
        </div>
      )}
      <pre
        className="chat-code-body scrollbar-thin max-w-full overflow-x-auto px-[18px] py-[17px] text-[13px] leading-[1.8]"
        style={{ color: "var(--chat-code-fg)", tabSize: 2 }}
        {...props}
      >
        {body}
      </pre>
      {codeContent && (
        <div className="chat-code-foot" aria-hidden>
          <span>
            {lineCount} {lineCount === 1 ? "line" : "lines"}
          </span>
          <span>UTF-8</span>
          <span className="chat-code-foot-spacer" />
          <span>{lang ?? "text"}</span>
        </div>
      )}
    </div>
  );
}

// ── Text container components. Referenced by the SHARED_COMPONENTS map
// below; each applies its Terra styling. While streaming, prose words
// fade in through the word-fade cascade (useStreamFadeChildren); settled
// text renders plain. ─────────────────────────────────────────────────────

function ListItem({ children, ...props }: React.ComponentPropsWithoutRef<"li">) {
  const faded = useStreamFadeChildren(children);
  const checkbox = Array.isArray(children)
    ? children.find(
        (c) =>
          React.isValidElement(c) &&
          ((c as React.ReactElement<{ type?: string }>).props?.type === "checkbox"),
      )
    : null;
  if (checkbox && React.isValidElement(checkbox)) {
    const isChecked = Boolean((checkbox as React.ReactElement<{ checked?: boolean }>).props?.checked);
    const remaining = Array.isArray(faded) ? faded.filter((c) => c !== checkbox) : faded;
    return (
      <li
        className="flex items-start gap-2 leading-relaxed list-none"
        {...props}
      >
        <span
          className={`mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border text-[10px] ${
            isChecked
              ? "bg-primary border-primary text-primary-foreground"
              : "border-foreground/25 bg-transparent"
          }`}
          aria-checked={isChecked}
          role="checkbox"
        >
          {isChecked ? "✓" : ""}
        </span>
        <span className="flex-1">{remaining}</span>
      </li>
    );
  }
  return (
    <li className="leading-relaxed" {...props}>
      {faded}
    </li>
  );
}

function Heading1({ children, ...props }: React.ComponentPropsWithoutRef<"h1">) {
  return (
    <h1
      className="font-display mt-4 mb-2 text-xl font-bold tracking-tight first:mt-0"
      {...props}
    >
      {useStreamFadeChildren(children)}
    </h1>
  );
}

function Heading2({ children, ...props }: React.ComponentPropsWithoutRef<"h2">) {
  return (
    <h2
      className="font-display mt-4 mb-2 text-lg font-semibold tracking-tight first:mt-0"
      {...props}
    >
      {useStreamFadeChildren(children)}
    </h2>
  );
}

function Heading3({ children, ...props }: React.ComponentPropsWithoutRef<"h3">) {
  return (
    <h3 className="font-display mt-3 mb-2 text-base font-semibold first:mt-0" {...props}>
      {useStreamFadeChildren(children)}
    </h3>
  );
}

function QuoteBlock({ children, ...props }: React.ComponentPropsWithoutRef<"blockquote">) {
  return (
    <blockquote
      className="border-brand/40 text-foreground/75 my-3 border-l-2 pl-4 italic"
      {...props}
    >
      {useStreamFadeChildren(children)}
    </blockquote>
  );
}

function ThCell({ children, ...props }: React.ComponentPropsWithoutRef<"th">) {
  return (
    <th
      className="md-glass-th border-b px-3 py-2.5 text-left font-mono text-[11px] font-semibold tracking-[0.08em] uppercase"
      {...props}
    >
      {useStreamFadeChildren(children)}
    </th>
  );
}

function TdCell({ children, ...props }: React.ComponentPropsWithoutRef<"td">) {
  return (
    <td className="md-glass-td border-b px-3 py-2.5 last:border-0" {...props}>
      {useStreamFadeChildren(children)}
    </td>
  );
}

function DtTerm({ children, ...props }: React.ComponentPropsWithoutRef<"dt">) {
  return <dt className="font-semibold text-foreground" {...props}>{useStreamFadeChildren(children)}</dt>;
}

function DdDef({ children, ...props }: React.ComponentPropsWithoutRef<"dd">) {
  return <dd className="text-foreground/75 ml-4" {...props}>{useStreamFadeChildren(children)}</dd>;
}

/**
 * Memoized component override map — the `components` object is passed to
 * `<ReactMarkdown>` on every render, and since ReactMarkdown does a shallow
 * comparison on its props, a new object literal every render would defeat
 * memoization. Hoisting it to module scope keeps the reference stable.
 */
const SHARED_COMPONENTS = {
  pre: CodeBlock,
  code({ className, children, ...props }: React.ComponentPropsWithoutRef<"code">) {
    const isInline = !className;
    if (isInline) {
      // Inline code = paper chip (Terra spec). BRAND-AWARE INK: the text
      // follows --color-primary (Settings → Appearance brand presets —
      // cyan/terracotta/emerald/amber/orange/rose + light/dark themes).
      // The old hardcoded #0e7490 / #67e8f9 pair stayed cyan under EVERY
      // brand — the "highlighted text is always cyan" bug.
      // BOX-DECORATION-CLONE (audit: "inline code pills break across lines
      // mid-pill"): when a multi-word tag (e.g. `text-shadow`) wraps,
      // each fragment keeps its full pill background + padding instead of
      // a torn half-open pill.
      return (
        <code
          className="bg-secondary text-primary rounded px-1.5 py-0.5 font-mono text-[0.85em] [box-decoration-break:clone] [-webkit-box-decoration-break:clone]"
          {...props}
        >
          {children}
        </code>
      );
    }
    return (
      <code className={className} {...props}>
        {children}
      </code>
    );
  },
  a({ href, children, title, ...props }: React.ComponentPropsWithoutRef<"a">) {
    if (href?.startsWith("#cite-")) {
      const n = parseInt(href.slice(6), 10);
      if (!Number.isNaN(n)) {
        return <CitationChip n={n}>{children}</CitationChip>;
      }
    }
    // GLASS KIT 18/22: synthetic card-marker titles never leak into the DOM
    // (the paragraph renderer routes marked links to glass cards; if one
    // ever lands inline — merged paragraph, split edge — render it as the
    // plain link it was written as).
    if (parseCardTitle(title) != null) title = undefined;
    const isExternal = !!href && /^https?:\/\//i.test(href);
    return (
      <a
        href={href}
        target={isExternal ? "_blank" : undefined}
        rel={isExternal ? "noopener noreferrer" : undefined}
        className="text-foreground hover:text-brand-hover decoration-brand hover:decoration-brand inline-flex items-baseline gap-0.5 font-medium underline decoration-2 underline-offset-[3px] transition-colors"
        {...props}
      >
        {children}
        {isExternal && (
          <ExternalLink className="text-foreground/60 inline h-[0.8em] w-[0.8em] shrink-0 -translate-y-[1px]" />
        )}
      </a>
    );
  },
  p: StreamParagraph,
  ul({ children, ...props }: React.ComponentPropsWithoutRef<"ul">) {
    // GLASS KIT 27: a bullet list where EVERY item is "**Term:** value"
    // renders as a key-value grid of glass cells (see md-glass.tsx). It
    // flips from bullets to grid the moment the closing item completes —
    // the same settle-into-final-form behavior as syntax highlighting.
    const kv = kvItemsFromListChildren(children);
    if (kv) return <KvGrid items={kv} />;
    return (
      <ul
        className="marker:text-foreground/40 mb-3 ml-5 list-disc space-y-1 last:mb-0"
        {...props}
      >
        {children}
      </ul>
    );
  },
  ol({ children, ...props }: React.ComponentPropsWithoutRef<"ol">) {
    return (
      <ol
        className="marker:text-foreground/40 mb-3 ml-5 list-decimal space-y-1 last:mb-0"
        {...props}
      >
        {children}
      </ol>
    );
  },
  li: ListItem,
  h1: Heading1,
  h2: Heading2,
  h3: Heading3,
  blockquote: QuoteBlock,
  table({ children, ...props }: React.ComponentPropsWithoutRef<"table">) {
    // GLASS KIT 08: rounded hairline wrap, warm uppercase header, row hover.
    return (
      <div className="md-glass-table my-3 overflow-x-auto rounded-[15px]">
        <table className="min-w-full text-[12.5px]" {...props}>
          {children}
        </table>
      </div>
    );
  },
  thead({ children, ...props }: React.ComponentPropsWithoutRef<"thead">) {
    return (
      <thead className="md-glass-thead" {...props}>
        {children}
      </thead>
    );
  },
  th: ThCell,
  td: TdCell,
  hr({ ...props }: React.ComponentPropsWithoutRef<"hr">) {
    // GLASS KIT cohesion: hairline rule fading in from both edges.
    return <hr className="md-glass-hr my-4" {...props} />;
  },
  img({ src, alt, ...props }: React.ComponentPropsWithoutRef<"img">) {
    // Remote http(s) images route through the same-origin media proxy —
    // http:// markdown images would otherwise be dropped by the CSP
    // (img-src only allows https:) and hotlink-protected hosts 403 them
    // (see src/lib/media-proxy.ts). data:/blob:/same-origin pass through.
    const resolved = typeof src === "string" ? (proxiedImageUrl(src) ?? "") : "";
    return (
      <img
        src={resolved}
        alt={alt ?? ""}
        loading="lazy"
        referrerPolicy="no-referrer"
        className="my-3 max-w-full rounded-xl border border-[color:var(--glass-line)]"
        {...props}
      />
    );
  },
  del({ children, ...props }: React.ComponentPropsWithoutRef<"del">) {
    return (
      <del className="text-foreground/60" {...props}>
        {children}
      </del>
    );
  },
  mark({ children, ...props }: React.ComponentPropsWithoutRef<"mark">) {
    return (
      <mark className="bg-primary/20 text-foreground rounded px-1" {...props}>
        {children}
      </mark>
    );
  },
  dl({ children, ...props }: React.ComponentPropsWithoutRef<"dl">) {
    return <dl className="my-3 space-y-1" {...props}>{children}</dl>;
  },
  dt: DtTerm,
  dd: DdDef,
  kbd({ children, ...props }: React.ComponentPropsWithoutRef<"kbd">) {
    return (
      <kbd
        className="bg-muted border-foreground/20 text-foreground/80 inline-flex h-5 items-center rounded border px-1.5 font-mono text-[11px] font-semibold shadow-sm"
        {...props}
      >
        {children}
      </kbd>
    );
  },
  sub({ children, ...props }: React.ComponentPropsWithoutRef<"sub">) {
    return <sub className="text-[0.75em]" {...props}>{children}</sub>;
  },
  sup({ children, ...props }: React.ComponentPropsWithoutRef<"sup">) {
    return <sup className="text-[0.75em]" {...props}>{children}</sup>;
  },
} as const;

// Ref to the latest onCiteClick so the shared components map (which is
// hoisted to module scope for stable reference) can access the current
// callback without being recreated on every render.
const onCiteClickRef = React.createRef<((index: number) => void) | null>();
const showCursorRef = React.createRef<boolean>();

/** Superscript citation chip (Beta V1.2 — AICSS "Inline Citations").
 *  Rendered for every `#cite-N` link: a compact 18px circular badge with the
 *  source number, a hover tooltip naming the source, and a click that opens
 *  the sources panel (or the source URL directly when no panel is wired).
 *
 *  SIZING (citation-circle fix): the badge is a FIXED 18px (h-[18px]
 *  min-w-[18px], 10px font) regardless of the surrounding text size — it
 *  stays compact inside paragraphs AND headings, never inflates line
 *  height (vertical-align: middle, no align-super box-raising), never
 *  pushes text apart, and stays independent of how long the citation
 *  metadata is (the tooltip truncates). The ::before pseudo-element
 *  extends the hit area ~6px in every direction so the 18px badge remains
 *  comfortably tappable on touch devices. */
function CitationChip({ n }: { n: number; children?: React.ReactNode }) {
  const sources = React.useContext(CiteSourcesContext);
  const source = findSource(sources, n);
  const tip = source
    ? source.title + (source.subtitle ? " · " + source.subtitle : "")
    : `Source [${n}]`;
  const label = `Source ${n}: ${tip}`;
  return (
    <span className="group/cite relative mx-[2px] inline-flex align-middle">
      <button
        type="button"
        onClick={(e) => {
          e.preventDefault();
          const click = onCiteClickRef.current;
          if (click) click(n);
          else if (source?.url) window.open(source.url, "_blank", "noopener,noreferrer");
        }}
        className="cite-chip relative inline-flex h-[18px] min-w-[18px] cursor-pointer select-none items-center justify-center rounded-full border border-foreground/15 bg-foreground/[0.055] px-[3px] font-mono text-[10px] font-semibold leading-none text-foreground/70 tabular-nums transition-colors before:absolute before:-inset-2 before:rounded-full before:content-[''] hover:border-primary/45 hover:bg-primary/10 hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
        aria-label={label}
      >
        {n}
      </button>
      <span
        role="tooltip"
        className="bg-foreground text-background pointer-events-none absolute bottom-full left-1/2 z-20 mb-1.5 max-w-[240px] -translate-x-1/2 truncate rounded-md px-2 py-1 text-[10px] font-normal tracking-normal whitespace-nowrap opacity-0 shadow-md transition-opacity duration-150 group-hover/cite:opacity-100"
      >
        {tip}
      </span>
    </span>
  );
}

// Shared plugin arrays — stable references so ReactMarkdown's memoization works.
// NOTE: rehype-highlight is GONE — syntax highlighting now lives in the
// CodeBlock override behind a content-keyed memo cache (see
// `highlightedCode`), so a growing message never re-tokenizes its settled
// code blocks. This alone removes the dominant parse cost of streaming
// code-heavy responses.
//
// GLASS KIT 10 · Math: remark-math + rehype-katex render `$$…$$` display
// math (KaTeX) inside a glass surface (`.md-glass .katex-display`,
// globals.css). singleDollarTextMath is OFF on purpose: models write real
// prices ("costs $5, saves $10") far more often than single-$ TeX, and a
// literal $ must never swallow a sentence as math. KaTeX's CSS (fonts
// included) is imported above and bundled by Next.
const REMARK_PLUGINS: PluggableList = [
  remarkGfm,
  [remarkMath, { singleDollarTextMath: false }],
];
const REHYPE_PLUGINS: PluggableList = [
  [rehypeKatex, { throwOnError: false, errorColor: "#f2bd78" }],
];

// ── STABLE-PREFIX PARSE CACHE (streaming markdown perf, PRD §6.4) ──────────
// While the typewriter reveals the answer, everything before the last
// completed block boundary has STOPPED changing — yet the full document
// was re-parsed on every reveal tick, making stream render cost quadratic
// in the answer length (a 30KB answer = ~25 full remark+GFM parses/sec).
// The completed prefix is now parsed ONCE, cached by content hash, and
// only the trailing partial block re-parses per tick. Identical element
// references make React bail out of the frozen prefix subtree entirely —
// the same trick the syntax-highlight cache below/above already uses.
const PREFIX_CACHE_MAX = 48;
const prefixCache = new Map<string, React.ReactNode>();

function mdElement(text: string): React.ReactNode {
  const key = hashString(text);
  const cached = prefixCache.get(key);
  if (cached !== undefined) return cached;
  const el = (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={SHARED_COMPONENTS}>
      {text}
    </ReactMarkdown>
  );
  prefixCache.set(key, el);
  if (prefixCache.size > PREFIX_CACHE_MAX) {
    const oldest = prefixCache.keys().next().value;
    if (oldest !== undefined) prefixCache.delete(oldest);
  }
  return el;
}

/** Raw-prose bound: when the live tail since the last BLANK-line boundary
 *  grows past this many chars (one long paragraph, or a long list — list
 *  items are separated by single newlines, never blank lines), creep the
 *  split forward along line breaks so the re-parsed tail stays bounded.
 *  Without this, a raw-text answer with no blank lines re-parsed the ENTIRE
 *  document on every reveal tick — quadratic in answer length, the
 *  "streams slower and slower, then completely sticks" bug's CPU half. */
const RAW_TAIL_MAX = 1200;
/** Minimum tail the creep keeps — avoids re-freezing the prefix on every
 *  single line (the prefix would churn the parse cache per line for
 *  nothing). The boundary only advances once ~this much new text landed. */
const RAW_TAIL_MIN = 240;

/** Split streamed markdown at the last SAFE block boundary: the last
 *  blank line that is NOT inside a fenced code block (a fence can contain
 *  blank lines — splitting there would break the code block mid-stream).
 *
 *  RAW-PROSE FALLBACK: when no blank-line boundary exists (or the tail
 *  since the last one exceeds RAW_TAIL_MAX), split at the newest line
 *  break outside any fence instead. The transient seam — the line being
 *  typed renders as its own paragraph until the real boundary settles —
 *  is the price of keeping the per-tick parse bounded; it self-corrects
 *  on the next blank line and on the settled full re-parse. Returns null
 *  when the content is too short to benefit. */
function splitStablePrefix(content: string): { prefix: string; tail: string } | null {
  if (content.length < 160) return null;
  const lines = content.split("\n");
  let fence: string | null = null;
  let pos = 0;
  let lastBoundary = -1;
  // Line-break offsets OUTSIDE any fence (candidate raw-prose boundaries),
  // newest last. A break is safe only AFTER a line that neither opened nor
  // sat inside a fence — splitting elsewhere would shatter a code block.
  const lineBreaks: number[] = [];
  // The LAST line is excluded as a boundary host — the tail must keep at
  // least the final line to re-parse (an empty tail is useless work).
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    let openedFence = false;
    if (fence === null) {
      const open = /^(\`{3,}|~{3,})/.exec(trimmed);
      if (open) {
        fence = open[1]!;
        openedFence = true;
      }
    } else if (trimmed.startsWith(fence)) {
      fence = null; // closing fence line — the break after it is safe
    }
    const lineEnd = pos + line.length + 1; // offset just past this line's \n
    if (fence === null && !openedFence) {
      if (trimmed === "" && i > 0 && i < lines.length - 2) {
        // Blank line outside any fence — a completed block boundary.
        lastBoundary = pos;
      }
      lineBreaks.push(lineEnd);
    }
    pos = lineEnd;
  }
  // Primary: the last blank-line boundary (invisible split — paragraphs
  // break there anyway).
  if (lastBoundary >= 80) {
    if (content.length - lastBoundary <= RAW_TAIL_MAX) {
      return { prefix: content.slice(0, lastBoundary), tail: content.slice(lastBoundary) };
    }
    // Tail since the blank boundary has outgrown the bound — creep forward
    // along safe line breaks (long paragraph / list still streaming).
    const creep = newestBreakWithinBound(lineBreaks, lastBoundary, content.length);
    if (creep > lastBoundary) {
      return { prefix: content.slice(0, creep), tail: content.slice(creep) };
    }
    return { prefix: content.slice(0, lastBoundary), tail: content.slice(lastBoundary) };
  }
  // No blank-line boundary at all (raw single paragraph / list) — bound
  // the tail by the newest safe line break once there is enough of one.
  const fallback = newestBreakWithinBound(lineBreaks, 0, content.length);
  if (fallback >= 80) {
    return { prefix: content.slice(0, fallback), tail: content.slice(fallback) };
  }
  return null; // prefix too small to be worth caching
}

/** Newest line-break offset (after `min`) whose tail keeps at least
 *  RAW_TAIL_MIN chars — the boundary the raw-prose creep freezes at. */
function newestBreakWithinBound(breaks: number[], min: number, len: number): number {
  let pick = -1;
  for (const b of breaks) {
    if (b <= min || len - b < RAW_TAIL_MIN) continue;
    if (b > pick) pick = b;
  }
  return pick;
}

// Stable empty array for the sources context default (avoids a new [] per
// render, which would churn every consumer).
const EMPTY_SOURCES: readonly SourceItem[] = [];

/**
 * MarkdownContent — the heavy markdown renderer (react-markdown +
 * remark-gfm; syntax highlighting memoized inside CodeBlock).
 *
 * PERF: Wrapped in React.memo + useDeferredValue so streaming text deltas
 * don't re-parse the full markdown tree on every reveal flush. Instead:
 *   1. `useDeferredValue(content)` lets React defer the markdown re-parse
 *      to a low-priority render so it never blocks input/scroll.
 *   2. `React.memo` with a content-identity short-circuit skips re-render
 *      entirely when the content hasn't changed (e.g. parent re-rendered
 *      but `content` prop is identical).
 *   3. The `components` map + plugin arrays are hoisted to module scope
 *      so ReactMarkdown's internal shallow-compare sees stable props.
 */
export const MarkdownContent = React.memo(function MarkdownContent({
  content,
  onCiteClick,
  sources,
  showCursor,
  streaming,
  fadeMs,
}: MarkdownContentProps) {
  // Keep the ref in sync so the shared `a` override can call the latest
  // onCiteClick without forcing a re-creation of the components map.
  React.useEffect(() => {
    onCiteClickRef.current = onCiteClick ?? null;
  });
  // Keep showCursor in a ref so the `p` override can read it without being
  // recreated on every render (the components map is module-scoped).
  React.useEffect(() => {
    showCursorRef.current = showCursor ?? false;
  });

  // Defer the markdown re-parse: React will render a stale version (the
  // previous `deferredContent`) during urgent frames and catch up during
  // idle time. This keeps scrolling / input responsive even while the AI
  // is streaming at rapid intervals.
  const deferredContent = React.useDeferredValue(content);

  // Trailing-stream state, computed fresh each render and provided via
  // context (no ref mutation, no render lag). The lastWord of the DEFERRED
  // content decides whether the trailing CODE BLOCK is still growing (its
  // plain-line render) or settled (syntax highlight). fadeMs drives the
  // word-fade cascade — each newly mounted word span bakes it as its
  // animationDuration, so the spans' fades match the engine's pacing.
  const streamState = {
    streaming: !!streaming,
    lastWord: streaming ? lastPlainWord(deferredContent) : "",
    fadeMs: streaming ? (fadeMs ?? 240) : 0,
  };

  // Strip ALL cursor markers from content. The marker may appear as:
  //   - \u0000CURSOR\u0000 (null-terminated, original format)
  //   - CURSOR (null chars stripped during JSON serialization)
  //   - :CURSOR: (alternative format)
  // We strip all variants and render the cursor as a React sibling instead.
  const cleanContent = deferredContent
    .replaceAll("\u0000CURSOR\u0000", "")
    .replaceAll(/\u0000?CURSOR\u0000?/g, "")
    .replaceAll(":CURSOR:", "");
  // Beta V1.2: citations ALWAYS preprocess — the [n] markers render as
  // superscript chips while the answer streams (Perplexity-style), not only
  // after the turn completes.
  //
  // GLASS KIT 10/18/22: single-line $$…$$ paragraphs are expanded to the
  // multiline display-math form, and standalone external-link paragraphs
  // are marked with a synthetic card title (fence-aware, citation ordinals
  // in document order) — the renderers turn them into the math surface and
  // link-preview / citation glass cards.
  //
  // RAW RESULT LISTS (user report 2026-12-20): a model that echoes search
  // results as a numbered list ("1. domain / date · description / bare
  // URL") is rewritten into standalone link paragraphs FIRST, so the
  // 18/22 pass above turns them into the same glass citation cards.
  const processed = preprocessStandaloneLinks(
    preprocessRawResultLists(
      preprocessDisplayMath(preprocessCitations(cleanContent)),
    ),
  );

  // Split COMPLETE <details><summary>…</summary>…</details> blocks out of the
  // markdown → native collapsibles. Fast path: no "<details" in the content →
  // single ReactMarkdown render (zero overhead for normal messages).
  const segments = React.useMemo(
    () => (processed.includes("<details") ? splitHtmlDetails(processed) : null),
    [processed],
  );

  // The markdown body: either the segment list (alternating markdown +
  // collapsibles) or the whole content in one ReactMarkdown.
  const mdProps = {
    remarkPlugins: REMARK_PLUGINS,
    rehypePlugins: REHYPE_PLUGINS,
    components: SHARED_COMPONENTS as React.ComponentProps<typeof ReactMarkdown>["components"],
  };

  // STREAMING STABLE-PREFIX SPLIT (see module-scope cache above): while
  // streaming (and not on the rare <details>-segmented path), freeze the
  // completed prefix and only re-parse the trailing partial block per
  // reveal tick. When the stream settles the memo re-runs with
  // streaming=false → a single full-document parse (the post-settle
  // render is exact; transient split cosmetics self-correct).
  const prefixSplit = React.useMemo(() => {
    if (!streaming || segments) return null;
    const split = splitStablePrefix(processed);
    if (!split) return null;
    return { el: mdElement(split.prefix), tail: split.tail };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [processed, streaming, segments]);

  const rendered: React.ReactNode = prefixSplit ? (
    <>
      {prefixSplit.el}
      <ReactMarkdown {...mdProps}>{prefixSplit.tail}</ReactMarkdown>
    </>
  ) : segments
    ? segments.map((seg, i) =>
        seg.kind === "md" ? (
          seg.text.trim() ? (
            <ReactMarkdown key={`md-${i}`} {...mdProps}>
              {seg.text}
            </ReactMarkdown>
          ) : null
        ) : (
          <HtmlDetailsBlock key={`details-${i}`} summary={seg.summary}>
            <ReactMarkdown {...mdProps}>{seg.body}</ReactMarkdown>
          </HtmlDetailsBlock>
        ),
      )
    : (
      <ReactMarkdown {...mdProps}>{processed}</ReactMarkdown>
    );

  // When cursor is off, render directly (no wrapper div, no cursor) — this
  // prevents the wrapper div from adding block-level spacing and the cursor
  // from remaining in completed messages.
  // When cursor is on, wrap in a div that makes the last <p> inline so the
  // cursor flows right after the last letter.
  // Both paths provide the citation sources context (Beta V1.2) so the
  // superscript chips can resolve their tooltips, and scope the GLASS KIT
  // styles through `.md-glass` (display: contents — no layout box, CSS vars
  // and descendant rules flow through).
  if (!showCursor) {
    return (
      <div className="md-glass">
        <CiteSourcesContext.Provider value={sources ?? EMPTY_SOURCES}>
          <StreamFreshContext.Provider value={streamState}>{rendered}</StreamFreshContext.Provider>
        </CiteSourcesContext.Provider>
      </div>
    );
  }

  return (
    <div className="streaming-cursor-wrapper">
      <div className="md-glass">
        <CiteSourcesContext.Provider value={sources ?? EMPTY_SOURCES}>
          <StreamFreshContext.Provider value={streamState}>{rendered}</StreamFreshContext.Provider>
        </CiteSourcesContext.Provider>
      </div>
      {/* THE STREAMING CURSOR — rides inline right after the latest
          streamed letter. 2026-12-20: the old circle-FACE companion was
          retired; the cursor is now the user's choice (Settings →
          Appearance → Streaming cursor): off / caret / custom SVG. */}
      <StreamCursor />
    </div>
  );
}, (prev, next) => {
  // Short-circuit: if the content string AND showCursor are identical, skip
  // re-render. This handles the case where a parent re-rendered but the
  // `content` prop didn't change (e.g. another message updated). fadeMs is
  // compared too: a pace change with identical content must still flush so
  // the NEXT mounted word span bakes the new duration.
  return (
    prev.content === next.content &&
    prev.onCiteClick === next.onCiteClick &&
    prev.sources === next.sources &&
    prev.showCursor === next.showCursor &&
    prev.streaming === next.streaming &&
    prev.fadeMs === next.fadeMs
  );
});
