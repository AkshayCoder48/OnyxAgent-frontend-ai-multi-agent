"use client";

import * as React from "react";
import type { ToolCall } from "@/types";
import { cn } from "@/lib/utils";
import { parseLenientJson } from "@/lib/lenient-json";
import { proxiedImageUrl } from "@/lib/media-proxy";
import { ChartMessage, parseChartResult } from "./chart-message";
import { FileDownloadResult, parseFileDownloadResult } from "./tool-results/file-download";
import { ImageInspectionResult } from "./tool-results/image-inspection";
import { WebPageResult } from "./tool-results/web-page";
import { DateTimeResult } from "./tool-results/datetime";
import { RAGSearchResults } from "./tool-results/rag";
import { EditFileDiff } from "./tool-results/edit-diff";
import {
  WebSearchResults as DDGWebResults,
  ImageSearchResults as DDGImageResults,
  VideoSearchResults as DDGVideoResults,
} from "./tool-results";
import { WebSearchResults, parseWebSearch } from "./tool-results/web-search";
import { ImageGenerationBlock } from "./tool-results/image-generation";
import { DatabaseToolResult, parseDatabaseResult } from "./tool-results/database";
import { WorkspaceSyncResult, isWorkspaceSyncTool } from "./tool-results/workspace-sync";
import { MediaGenerationResult } from "./tool-results/media-generation";

/**
 * GENERATIVE TOOL PAYLOADS — THE centralized mapping (user PRD 2026-12-20
 * §2: "Create a centralized, maintainable mapping between tool identifier,
 * tool execution result, generative UI component, rendering state, final
 * completed state. Avoid maintaining multiple inconsistent mappings").
 *
 * ONE resolver answers: "what generative CONTENT card does this completed
 * tool call produce?" — and BOTH tool UI types (Simple + Technical, the
 * `useToolDisplayStore` modes) render the SAME card through it, INLINE —
 * always visible beneath the tool row, NEVER hidden inside a collapsed
 * disclosure. Before this module the two modes kept separate if/else
 * chains: the Technical mode hid every card inside its never-auto-expanded
 * disclosure (invisible unless the user clicked), and the Simple mode had
 * no cards at all for the search/fetch/database/workspace tools — plus
 * three finished cards (image-generation, database, workspace-sync) were
 * never wired to any mode (orphans).
 *
 * Content vs chrome: this renders CONTENT (results the user wants to SEE
 * — websites, images, videos, charts, files, pages, diffs, sync states,
 * media deliverables). Chrome (args, raw output, run logs) stays in each
 * mode's disclosure. The truly per-mode cards (ask_user, todos, memory)
 * keep their renderers — they already render inline in both modes.
 *
 * Fallback (PRD §2): a tool with no generative card renders NOTHING here
 * and each mode's disclosure still shows its GenericToolResult — never a
 * blank.
 */

/** preview_image — the parsed spec (url + alt + optional error). */
export interface ImagePreviewSpec {
  url: string;
  alt?: string;
  error?: string;
}

// ---------------------------------------------------------------------------
// SHAPE-DRIVEN SEARCH PARSING (user report 2026-12-20, round 12: "fix it's
// not able see tool generative ui … for video search … and fix image search
// also not getting ui"). The DDG search family (web_search / image_search /
// video_search — and any renamed, umbrella-proxied or FUTURE tool emitting
// the same envelope) returns
//
//   { "success": true, "output": { "query", "type", "results": [...] } }
//
// The card choice must key on the PAYLOAD SHAPE, not only the tool name —
// names drift (umbrella `web` actions, backends renamed, custom tools
// wrapping the same route), the envelope does not. Result items carry
// `videoUrl`/`duration` (video), `imageUrl`+`width`/`height` (image), or
// plain url+description (web) — the type field confirms, the field
// signatures infer when it is missing.
// ---------------------------------------------------------------------------

interface SearchShapeSpec {
  kind: "web" | "image" | "video";
  results: Array<Record<string, unknown>>;
  /** Synthetic envelope built from a plain-TEXT result list — the card must
   *  render THIS payload instead of the original raw string. */
  synthetic?: Record<string, unknown>;
}

/** Video-host URL signatures (text-parsed lists: youtube echoes etc.). */
const VIDEO_URL_RE =
  /(?:youtube\.com\/watch|youtu\.be\/|vimeo\.com\/|dailymotion\.com\/video|twitch\.tv\/)/i;
/** Direct image URLs (text-parsed lists → image kind). */
const IMAGE_URL_RE = /\.(?:jpe?g|png|webp|gif|avif|bmp)(?:[?#].*)?$/i;

/**
 * Parse a plain-TEXT result list — the raw echo format (user report
 * 2026-12-20: a tool whose output is a numbered list "1. domain / date ·
 * description / bare URL", not JSON). ≥2 items with bare-URL lines are
 * required; the URL signatures decide the card kind (video hosts → the
 * clickable video card, image extensions → the image carousel, else the web
 * link-preview row).
 */
function parseRawResultListText(text: string): SearchShapeSpec | null {
  if (!text.includes("http")) return null;
  const markerRe = /^\s{0,3}(?:\d{1,3}[.)]|[-*•])\s+(.*)$/;
  const urlLineRe = /^(?:\S{1,24}\s+)?(https?:\/\/\S+)$/;
  const items: Array<{ label: string; url: string; desc: string[] }> = [];
  let current: { label: string; url: string; desc: string[] } | null = null;

  const flush = () => {
    if (current?.url) items.push(current);
    current = null;
  };
  for (const line of text.split(/\r?\n/)) {
    const marker = markerRe.exec(line);
    if (marker) {
      flush();
      current = { label: (marker[1] ?? "").trim(), url: "", desc: [] };
      continue;
    }
    if (!current) continue;
    const t = line.trim();
    if (!t) continue;
    const urlLine = urlLineRe.exec(t);
    if (urlLine) current.url = urlLine[1]!;
    else current.desc.push(t);
  }
  flush();
  // ≥1 item (was ≥2 — a single-hit web search still deserves its card
  // instead of the "unreadable payload" notice; user report 2026-12-30:
  // "web search is errored in all tool ui, none of them showing uis
  // formatted in video image web search").
  if (items.length < 1) return null;

  const videoHits = items.filter((it) => VIDEO_URL_RE.test(it.url)).length;
  const imageHits = items.filter((it) => IMAGE_URL_RE.test(it.url)).length;
  const kind: SearchShapeSpec["kind"] =
    videoHits >= items.length / 2
      ? "video"
      : imageHits >= items.length / 2
        ? "image"
        : "web";

  const results = items.map((it) => {
    let domain = "";
    try {
      domain = new URL(it.url).host;
    } catch {
      domain = "";
    }
    const description = it.desc.join(" ").replace(/\s+/g, " ").trim().slice(0, 400);
    const base: Record<string, unknown> = {
      title: it.label || domain || it.url,
      url: it.url,
      domain,
      source: domain,
      description,
    };
    if (kind === "video") {
      base.videoUrl = it.url;
      base.channelTitle = domain;
    }
    if (kind === "image") base.imageUrl = it.url;
    return base;
  });

  return {
    kind,
    results,
    synthetic: {
      output: {
        query: "",
        type: kind,
        results,
        count: results.length,
        provider: "text",
      },
    },
  };
}

/** Parse the search-family envelope from ANY tool result (object or JSON
 *  string, `{success, output}` wrapped or bare `{output}` / bare results). */
export function parseSearchResultShape(result: unknown): SearchShapeSpec | null {
  let parsed: unknown = result;
  if (typeof parsed === "string") {
    const text = parsed;
    // LENIENT PARSE (user round 15): results cut at the old runner's 4000-char
    // event cap arrive as TRUNCATED JSON — repair them (complete prefix, dropped
    // partial tail) instead of failing the card into a raw dump.
    parsed = parseLenientJson(text);
    if (parsed === null) {
      // Not JSON — a raw TEXT result list still gets a card (the raw echo
      // format; see parseRawResultListText).
      return parseRawResultListText(text);
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  const output =
    rec.output && typeof rec.output === "object" && !Array.isArray(rec.output)
      ? (rec.output as Record<string, unknown>)
      : rec;
  // Unified `search` payloads key their rows by type (images/videos) —
  // alongside the legacy results/items key (2026-12-22).
  const typeHint = typeof output.type === "string" ? (output.type as string).toLowerCase() : "";
  const resultsByType =
    typeHint === "images" && Array.isArray(output.images)
      ? (output.images as unknown[])
      : typeHint === "videos" && Array.isArray(output.videos)
        ? (output.videos as unknown[])
        : null;
  const results = resultsByType ?? output.results ?? output.items;
  if (!Array.isArray(results) || results.length === 0) return null;
  const items = results.filter(
    (r): r is Record<string, unknown> => !!r && typeof r === "object" && !Array.isArray(r),
  );
  if (items.length === 0) return null;

  if (resultsByType) {
    return { kind: typeHint === "images" ? "image" : "video", results: items };
  }
  const type = typeHint;
  if (type === "video" || type === "image" || type === "web") {
    return { kind: type, results: items };
  }
  // Field-signature inference (type missing / renamed) — accepts the
  // unified snake_case fields too (image_url / thumbnail_url / duration).
  const has = (k: string) => items.some((it) => typeof it[k] === "string" && (it[k] as string));
  const hasNum = (k: string) => items.some((it) => typeof it[k] === "number");
  if (has("videoUrl") || has("duration") || hasNum("duration")) return { kind: "video", results: items };
  if (has("imageUrl") || has("thumbnail") || has("image_url") || has("thumbnail_url")) return { kind: "image", results: items };
  if (has("url") || has("description") || has("snippet")) return { kind: "web", results: items };
  return null;
}

/** Render the search-family card for a parsed shape (shared by the
 *  name-keyed switch and the shape-driven fallback). Text-parsed shapes
 *  carry a synthetic envelope the card renders instead of the raw string. */
function searchCardForShape(spec: SearchShapeSpec, result: unknown): React.ReactNode {
  const payload = spec.synthetic ?? result;
  if (spec.kind === "image") return <DDGImageResults result={payload} />;
  if (spec.kind === "video") return <DDGVideoResults result={payload} />;
  return <DDGWebResults result={payload} />;
}

/** True when the result carries the search-family envelope (shape-driven). */
function isSearchResultShape(result: unknown): boolean {
  return parseSearchResultShape(result) !== null;
}

/** The DDG search family — web/image/video search tool names. */
const SEARCH_FAMILY = new Set(["web_search", "image_search", "video_search"]);

/** Sanitize an ERRORED search result into the `{ error }` envelope the
 * DDG cards' SearchOutcomeNotice understands — never the raw text dump
 * (user report 2026-12-30: "the web search is errored in all tool ui,
 * none of them showing uis formatted in video image web search").
 * Handles the sandbox lane's plain "error: …" strings, `{success:false,
 * error}` objects, and any other payload shape. */
function searchErrorEnvelope(result: unknown): Record<string, unknown> {
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const rec = result as Record<string, unknown>;
    if (typeof rec.error === "string" && rec.error.trim()) {
      return { error: rec.error.trim().slice(0, 300) };
    }
  }
  if (typeof result === "string") {
    const t = result.trim();
    if (t.startsWith("error:")) {
      return { error: t.slice(6).trim().slice(0, 300) || "The search failed." };
    }
    // A JSON string error envelope — try to preserve the inner message.
    const parsed = parseLenientJson(t);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      if (typeof rec.error === "string" && rec.error.trim()) {
        return { error: rec.error.trim().slice(0, 300) };
      }
    }
    if (t) return { error: t.slice(0, 300) };
  }
  return { error: "The search failed." };
}

// ---------------------------------------------------------------------------
// OCR CARD (user round 12: "test all tool call output and add parsing to
// nice … create them the ones that look addable kinda"). ocr_document
// returns {success, output:{text, char_count}} — the extracted text is
// CONTENT the user wants to read, so it gets a glass reading card inside
// the expanded tool row.
// ---------------------------------------------------------------------------

function parseOcrOutput(result: unknown): { blocks: { label: string; text: string }[]; totalChars: number } | null {
  let parsed: unknown = result;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object") return null;
  const rec = parsed as Record<string, unknown>;
  const output =
    rec.output && typeof rec.output === "object" ? (rec.output as Record<string, unknown>) : null;
  if (!output) return null;

  // ocr_document: single text payload.
  if (typeof output.text === "string" && output.text.trim()) {
    return {
      blocks: [{ label: "Extracted text", text: output.text.trim() }],
      totalChars: typeof output.char_count === "number" ? output.char_count : output.text.length,
    };
  }
  return null;
}

/** The OCR reading card — glass panel with the extracted text (capped,
 *  scrollable) + a char-count badge. */
function OcrResultCard({ spec }: { spec: { blocks: { label: string; text: string }[]; totalChars: number } }) {
  return (
    <div className="space-y-2">
      <div className="text-muted-foreground flex items-center gap-1.5 text-[11px] font-medium">
        <span className="bg-primary/15 text-primary inline-flex items-center rounded-md px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wider">
          OCR
        </span>
        {spec.totalChars.toLocaleString()} characters extracted
      </div>
      {spec.blocks.map((b, i) => (
        <div key={`ocr-${i}`} className="overflow-hidden rounded-xl border border-border">
          <div className="text-muted-foreground border-b border-border/70 bg-muted/40 px-3 py-1.5 font-mono text-[10px]">
            {b.label}
          </div>
          <pre className="text-foreground/85 scrollbar-thin max-h-64 overflow-y-auto whitespace-pre-wrap break-words px-3 py-2.5 text-[12.5px] leading-relaxed">
            {b.text}
          </pre>
        </div>
      ))}
    </div>
  );
}

/** Parse a `preview_image` result — object, JSON string, or bare URL. */
export function parseImagePreviewSpec(toolCall: ToolCall): ImagePreviewSpec | null {
  if (toolCall.name !== "preview_image" || toolCall.status !== "completed" || !toolCall.result) {
    return null;
  }
  const extract = (obj: Record<string, unknown>): ImagePreviewSpec | null => {
    const output = obj.output as Record<string, unknown> | undefined;
    if (output && typeof output === "object") {
      const url = String(output.url || "");
      if (url || output.error) {
        return { url, alt: output.alt as string | undefined, error: output.error as string | undefined };
      }
    }
    const url2 = String(obj.url || "");
    if (url2 || obj.error) {
      return { url: url2, alt: obj.alt as string | undefined, error: obj.error as string | undefined };
    }
    return null;
  };
  if (typeof toolCall.result === "object") return extract(toolCall.result as Record<string, unknown>);
  if (typeof toolCall.result === "string") {
    try {
      const obj = JSON.parse(toolCall.result) as Record<string, unknown>;
      const spec = extract(obj);
      if (spec) return spec;
    } catch {
      if (toolCall.result.startsWith("http") || toolCall.result.startsWith("data:image/")) {
        return { url: toolCall.result, alt: "" };
      }
    }
  }
  return null;
}

/** Image preview — an inline image from a URL or base64 data URI
 *  (`preview_image`). Renders the already-parsed spec. */
export function ImagePreviewResult({ spec }: { spec: ImagePreviewSpec }) {
  const [failed, setFailed] = React.useState(false);
  if (spec.error) {
    return <p className="text-destructive text-xs py-2">{spec.error}</p>;
  }
  if (!spec.url) {
    return <p className="text-muted-foreground text-xs py-2">No image data.</p>;
  }
  return (
    <div className="py-2 space-y-2">
      {failed ? (
        <p className="text-destructive text-xs py-2">
          Failed to load image. The URL may be invalid or blocked by CORS.
        </p>
      ) : (
        /* eslint-disable-next-line @next/next/no-img-element, jsx-a11y/no-noninteractive-element-interactions -- raw <img> for sandbox-generated data URLs; onError is a load-failure handler, not an interaction */
        <img
          src={proxiedImageUrl(spec.url) ?? spec.url}
          alt={spec.alt ?? "AI-generated image preview"}
          className="max-w-full rounded-xl border border-border animate-fade-scale"
          style={{ maxHeight: "500px" }}
          loading="lazy"
          onError={() => setFailed(true)}
        />
      )}
      {spec.alt && (
        <p className="text-muted-foreground text-xs text-center">{spec.alt}</p>
      )}
    </div>
  );
}

/** The resolver — ONE switch for every generative tool. Memoizable on the
 *  toolCall identity (the store swaps it immutably on every change). */
export function useGenerativeToolPayload(toolCall: ToolCall): React.ReactNode {
  return React.useMemo(() => {
    // GATE: completed results render normally. ERRORED search-family
    // calls ALSO render — the DDG cards degrade to the clean
    // SearchOutcomeNotice ("never the raw JSON dump for search tools"),
    // so a failed web/image/video search still shows its formatted card
    // family instead of the raw error text (user report 2026-12-30).
    if (
      toolCall.status !== "completed" &&
      !(toolCall.status === "error" && SEARCH_FAMILY.has(toolCall.name))
    ) {
      return null;
    }
    switch (toolCall.name) {
      // ── Search results (the "website results rectangle" family) ──────
      case "web_search":
      case "image_search":
      case "video_search": {
        // Legacy granular tools (removed 2026-12-22; historical chats
        // still render). DDG/LangSearch JSON payload
        // { output: { results, provider } } — the card's own parser
        // handles it. A plain-TEXT result (the raw echo format) still gets
        // a card through the text parser's synthetic envelope. An ERRORED
        // call (no parseable shape) renders the clean failure notice
        // envelope — never the raw dump.
        const shape = parseSearchResultShape(toolCall.result);
        if (shape?.synthetic) return searchCardForShape(shape, toolCall.result);
        if (!shape && toolCall.status === "error") {
          const envelope = searchErrorEnvelope(toolCall.result);
          if (toolCall.name === "image_search") {
            return <DDGImageResults result={envelope} />;
          }
          if (toolCall.name === "video_search") {
            return <DDGVideoResults result={envelope} />;
          }
          return <DDGWebResults result={envelope} />;
        }
        if (toolCall.name === "web_search") return <DDGWebResults result={toolCall.result} />;
        if (toolCall.name === "image_search") return <DDGImageResults result={toolCall.result} />;
        return <DDGVideoResults result={toolCall.result} />;
      }
      case "search": {
        // THE UNIFIED SEARCH TOOL (2026-12-22) — one tool, five types.
        // web/images/videos get the specialized search cards (the
        // renderers + shape parser both understand the unified snake_case
        // payload); reverse_image / suggestions have no media card — the
        // generic JSON renderer (tool-results.tsx) carries them.
        const searchType = typeof toolCall.args?.type === "string" ? (toolCall.args.type as string) : "web";
        if (searchType === "reverse_image" || searchType === "suggestions") return null;
        const shape = parseSearchResultShape(toolCall.result);
        if (shape?.synthetic) return searchCardForShape(shape, toolCall.result);
        if (searchType === "web") return <DDGWebResults result={toolCall.result} />;
        if (searchType === "images") return <DDGImageResults result={toolCall.result} />;
        return <DDGVideoResults result={toolCall.result} />;
      }
      case "web_search_tool":
      case "search_web":
        // Structured { kind: "web_search", results } payload.
        if (typeof toolCall.result === "string") {
          const webResults = parseWebSearch(toolCall.result);
          if (webResults) return <WebSearchResults data={webResults} />;
        }
        return null;
      case "web_fetch":
      case "fetch_url":
        // The retrieved page summary (host, title, extracted text).
        return <WebPageResult toolCall={toolCall} />;

      // ── Media & files ─────────────────────────────────────────────────
      case "media_generation":
        return <MediaGenerationResult toolCall={toolCall} />;
      case "generate_image":
        return <ImageGenerationBlock toolCall={toolCall} />;
      case "preview_image": {
        const spec = parseImagePreviewSpec(toolCall);
        return spec ? <ImagePreviewResult spec={spec} /> : null;
      }
      case "inspect_image":
        return <ImageInspectionResult result={toolCall.result} />;
      case "send_file":
      case "send_folder": {
        const payload = parseFileDownloadResult(toolCall.result);
        return payload ? <FileDownloadResult payload={payload} /> : null;
      }

      // ── Data & workspace ──────────────────────────────────────────────
      case "ocr_document": {
        // The extracted text is content — a reading card (user round 12:
        // "add parsing to nice … the ones that look addable").
        const ocr = parseOcrOutput(toolCall.result);
        return ocr ? <OcrResultCard spec={ocr} /> : null;
      }
      case "create_chart": {
        const spec = parseChartResult(toolCall.result);
        return spec ? <ChartMessage spec={spec} /> : null;
      }
      case "edit_file":
        return <EditFileDiff toolCall={toolCall} />;
      case "get_current_datetime":
      case "current_datetime":
        return (
          <DateTimeResult
            result={
              typeof toolCall.result === "string"
                ? toolCall.result
                : JSON.stringify(toolCall.result ?? "")
            }
          />
        );
      case "search_documents":
        return typeof toolCall.result === "string" ? (
          <RAGSearchResults result={toolCall.result} />
        ) : null;
      default: {
        // SHAPE-DRIVEN FALLBACK (user round 12): ANY tool whose result
        // carries the search-family envelope
        // { success, output: { type, results } } gets the matching card —
        // renamed tools, umbrella actions and future wrappers included.
        // Runs BEFORE the database/workspace checks (a search envelope is
        // unambiguous — it never collides with a DB kind payload).
        const searchShape = parseSearchResultShape(toolCall.result);
        if (searchShape) {
          return searchCardForShape(searchShape, toolCall.result);
        }
        // OnyxBase database/storage ops — the payload carries
        // `kind: "database"`; anything else is not ours.
        const db = parseDatabaseResult(toolCall.result);
        if (db) return <DatabaseToolResult data={db} />;
        // Workspace sync (+ the GitHub-style git_* aliases).
        if (isWorkspaceSyncTool(toolCall.name)) {
          return <WorkspaceSyncResult toolCall={toolCall} />;
        }
        return null;
      }
    }
  }, [toolCall]);
}

/**
 * GenerativeToolPayload — renders the tool's generative CONTENT card,
 * INLINE (visible without expanding anything), for BOTH tool UI types.
 * Renders nothing for chrome-only tools — each mode's fallback keeps
 * handling those.
 */
export function GenerativeToolPayload({
  toolCall,
  className,
}: {
  toolCall: ToolCall;
  className?: string;
}) {
  const payload = useGenerativeToolPayload(toolCall);
  if (!payload) return null;
  return (
    <div
      data-slot="generative-tool-payload"
      data-tool={toolCall.name}
      className={cn("min-w-0 max-w-full px-1.5 sm:px-2", className)}
    >
      {payload}
    </div>
  );
}

/** True when the tool's completed result carries a generative payload
 *  (the disclosures use this to switch to the raw view instead of
 *  duplicating the inline card). ERRORED search-family calls count —
 *  they render the clean notice card, not the raw dump. */
export function hasGenerativePayload(toolCall: ToolCall): boolean {
  const statusOk =
    toolCall.status === "completed" ||
    (toolCall.status === "error" && SEARCH_FAMILY.has(toolCall.name));
  switch (toolCall.name) {
    case "web_search":
    case "image_search":
    case "video_search":
    case "search":
    case "web_search_tool":
    case "search_web":
    case "web_fetch":
    case "fetch_url":
    case "media_generation":
    case "generate_image":
    case "preview_image":
    case "inspect_image":
    case "send_file":
    case "send_folder":
    case "create_chart":
    case "edit_file":
    case "get_current_datetime":
    case "current_datetime":
    case "search_documents":
    case "ocr_document":
    case "local_ocr":
      return statusOk;
    default:
      return (
        statusOk &&
        (isSearchResultShape(toolCall.result) ||
          parseDatabaseResult(toolCall.result) !== null ||
          isWorkspaceSyncTool(toolCall.name))
      );
  }
}
