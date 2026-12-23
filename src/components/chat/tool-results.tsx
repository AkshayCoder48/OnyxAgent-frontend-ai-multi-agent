// ============================================================================
// Tool result renderers — specialized views for different tool types.
// Adapted from the original repo's tool-results/* components.
// ============================================================================
"use client";

import * as React from "react";
import { CheckCircle2, XCircle, Download, FileText, Terminal, Search, BarChart3, MessageCircleQuestion, Globe, ImageIcon, ImageOff, Video, ExternalLink, Eye, ThumbsUp, Play } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { LinkPreview } from "@/components/assistant-ui/elements";
import { cn } from "@/lib/utils";
import { parseLenientJson } from "@/lib/lenient-json";
import { proxiedImageUrl } from "@/lib/media-proxy";
import { SafeText, toSafeText } from "./safe-text";

/** SAFE HREF (2026-12-21 bug-hunt, XSS): result- and model-derived URLs are
 *  attacker-controllable through a poisoned backend or prompt injection —
 *  a `javascript:…` href executes on click. Only http(s) (and same-origin
 *  blob:/data: downloads the app itself minted) may become an href; the
 *  fallback "#" keeps the element inert. */
export function safeHref(raw: unknown): string {
  if (typeof raw !== "string") return "#";
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^(blob:|data:)/i.test(trimmed)) return trimmed; // app-minted artifacts
  return "#";
}

// ---- ProxyImage — remote image with the "invisible thumbnail" fixes ----
// User report 2026-12-20 ("some images of image and video search aren't
// visible — I think cors issue", e.g. http://ancensored.com/…full.jpg):
// third-party thumbnails died three ways — CSP `img-src https:` drops every
// http:// URL, hotlink protection 403s Referer-carrying requests, and
// https pages block plain-http images as mixed content. This component
// routes EVERY remote image through the same-origin /api/media-proxy
// relay, sends no Referer, and degrades a dead host to an explicit
// "unavailable — retry" tile instead of a torn-image icon.
function ProxyImage({
  src,
  alt,
  className,
  eager = false,
  retryable = true,
}: {
  src?: string | null;
  alt: string;
  className?: string;
  eager?: boolean;
  /** Small tiles (video thumbs) hide the retry affordance — the row
   * around them already links out. */
  retryable?: boolean;
}) {
  const proxied = proxiedImageUrl(src);
  const [failed, setFailed] = React.useState(false);
  const [attempt, setAttempt] = React.useState(0);
  // Reset the failure state whenever the underlying URL changes.
  React.useEffect(() => {
    setFailed(false);
    setAttempt(0);
  }, [proxied]);

  if (!proxied || failed) {
    return (
      <div
        className={cn(
          "bg-muted/70 flex h-full w-full flex-col items-center justify-center gap-1 text-center",
          className,
        )}
      >
        <ImageOff className="text-muted-foreground h-5 w-5 shrink-0" aria-hidden />
        {failed && retryable ? (
          <button
            type="button"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setFailed(false);
              setAttempt((a) => a + 1);
            }}
            className="text-muted-foreground hover:text-foreground rounded px-1.5 py-0.5 text-[9px] font-medium underline-offset-2 hover:underline"
          >
            Retry
          </button>
        ) : (
          !proxied && <span className="text-muted-foreground text-[9px]">No preview</span>
        )}
      </div>
    );
  }

  // Cache-busting on manual retry only — the proxy response itself is
  // immutable-cached, so a poisoned entry would otherwise stick for a day.
  const bust = attempt > 0 ? `${proxied.includes("?") ? "&" : "?"}r=${attempt}` : "";
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={`${proxied}${bust}`}
      alt={alt}
      className={className ?? "h-full w-full object-cover"}
      loading={eager ? "eager" : "lazy"}
      decoding="async"
      draggable={false}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

interface ResultProps {
  args?: Record<string, unknown>;
  result?: unknown;
  status?: string;
}

// ---- Generic result (fallback) ----
export function GenericToolResult({ result }: ResultProps) {
  const text = React.useMemo(() => {
    if (typeof result === "string") return result;
    if (result === undefined || result === null) return "";
    try {
      return JSON.stringify(result, null, 2);
    } catch {
      return String(result);
    }
  }, [result]);

  // EMPTY-RECTANGLE PREVENTION (PRD §3): never render an unexplained empty
  // box — when no result data is available, say so explicitly.
  if (!text.trim()) {
    return (
      <p className="text-muted-foreground flex items-center gap-2 py-2 text-xs italic">
        <Search className="h-3.5 w-3.5 shrink-0" aria-hidden />
        No result data recorded for this tool call.
      </p>
    );
  }

  return (
    <pre className="max-h-64 overflow-auto rounded bg-muted p-2 font-mono text-[11px] leading-relaxed">
      {text}
    </pre>
  );
}

// ---- run_python result ----
export function RunPythonResult({ result }: ResultProps) {
  const r = result as { output?: { stdout?: string; stderr?: string; exit_code?: number; duration_ms?: number }; error?: string } | undefined;
  if (!r) return <GenericToolResult result={result} />;
  const out = r.output;
  if (!out)
    return (
      <div className="text-xs text-rose-500">{toSafeText(r.error, "No output")}</div>
    );

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 text-[11px]">
        <Badge variant={out.exit_code === 0 ? "secondary" : "destructive"} className="text-[10px]">
          exit {out.exit_code}
        </Badge>
        {out.duration_ms != null && (
          <span className="text-muted-foreground">{out.duration_ms}ms</span>
        )}
      </div>
      {out.stdout && (
        <div>
          <div className="mb-0.5 text-[10px] font-medium uppercase text-muted-foreground">stdout</div>
          <pre className="max-h-40 overflow-auto rounded bg-zinc-950 p-2 font-mono text-[11px] text-zinc-200">
            {out.stdout}
          </pre>
        </div>
      )}
      {out.stderr && (
        <div>
          <div className="mb-0.5 text-[10px] font-medium uppercase text-muted-foreground">stderr</div>
          <pre className="max-h-40 overflow-auto rounded bg-rose-950/30 p-2 font-mono text-[11px] text-rose-300">
            {out.stderr}
          </pre>
        </div>
      )}
    </div>
  );
}

// ---- run_terminal result ----
export function RunTerminalResult({ args, result }: ResultProps) {
  const cmd = (args?.command as string) ?? "";
  const r = result as { output?: { stdout?: string; stderr?: string; exit_code?: number }; error?: string } | undefined;
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 rounded bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-300">
        <Terminal className="h-3 w-3 shrink-0 text-emerald-400" />
        <span className="truncate">$ {cmd}</span>
      </div>
      {r?.output && (
        <>
          {r.output.stdout && (
            <pre className="max-h-40 overflow-auto rounded bg-muted p-2 font-mono text-[11px]">
              {r.output.stdout}
            </pre>
          )}
          {r.output.stderr && (
            <pre className="max-h-40 overflow-auto rounded bg-rose-950/20 p-2 font-mono text-[11px] text-rose-400">
              {r.output.stderr}
            </pre>
          )}
        </>
      )}
      {r?.error && (
        <div className="text-xs text-rose-500">
          <SafeText value={r.error} fallback="Execution failed." />
        </div>
      )}
    </div>
  );
}

// ---- search_documents result (RAG) ----
export function RAGSearchResult({ args, result }: ResultProps) {
  const query = (args?.query as string) ?? "";
  const r = result as { output?: { matches?: Array<{ file: string; line: number; text: string }>; count?: number } } | undefined;
  const matches = r?.output?.matches ?? [];

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 text-[11px]">
        <Search className="h-3 w-3 text-muted-foreground" />
        <span className="truncate font-mono">{query}</span>
        <Badge variant="secondary" className="ml-auto text-[10px]">{matches.length} matches</Badge>
      </div>
      {matches.length > 0 && (
        <div className="max-h-64 space-y-1 overflow-y-auto scrollbar-thin">
          {matches.map((m, i) => (
            <div key={i} className="rounded border-l-2 border-primary/40 bg-muted/40 px-2 py-1 text-[11px]">
              <div className="font-mono text-[10px] text-muted-foreground">{m.file}:{m.line}</div>
              <div className="break-words">{m.text}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---- create_chart result ----
export function ChartResult({ result }: ResultProps) {
  const r = result as { output?: { chart?: Record<string, unknown>; title?: string } } | undefined;
  const chart = r?.output?.chart;
  if (!chart) return <GenericToolResult result={result} />;

  // We render a preview badge — the actual chart is rendered by ChartMessage
  // in the message content (the agent includes the chart in its response).
  return (
    <div className="flex items-center gap-2 rounded-md border border-primary/20 bg-primary/5 p-2 text-xs">
      <BarChart3 className="h-4 w-4 text-primary" />
      <span>Chart generated</span>
      {r?.output?.title && <span className="text-muted-foreground">— {r.output.title}</span>}
    </div>
  );
}

// ---- send_file / send_folder result (file download) ----
export function FileDownloadResult({ result }: ResultProps) {
  const r = result as { output?: { download_url?: string; filename?: string; size?: number; mime_type?: string } } | undefined;
  const f = r?.output;
  if (!f?.download_url) return <GenericToolResult result={result} />;

  return (
    <a
      href={safeHref(f.download_url)}
      download={f.filename}
      className="flex items-center gap-3 rounded-md border border-border bg-card p-3 transition-colors hover:bg-accent"
    >
      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-primary/10">
        <Download className="h-4 w-4 text-primary" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium">{f.filename}</div>
        <div className="text-[11px] text-muted-foreground">
          {f.mime_type} · {f.size != null ? `${(f.size / 1024).toFixed(1)} KB` : ""}
        </div>
      </div>
      {/* NOT a <Button>: a native <button> inside an <a> is invalid HTML
          (same hydration-error family as button-in-button) — the whole card
          is already the download link, so this is a purely visual affordance. */}
      <span className="text-muted-foreground bg-foreground/[0.04] inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md">
        <Download className="h-3.5 w-3.5" />
      </span>
    </a>
  );
}

// ---- ask_user result (transcript view inside ToolCallCard) ----
export function AskUserResult({ args, result, status }: ResultProps) {
  const questions = ((args?.questions as Array<{ question?: string; choices?: string[] }>) || []) ;
  const r = result as { output?: { answer?: string } } | undefined;

  return (
    <div className="space-y-2">
      {questions.map((q, i) => (
        <div key={i} className="rounded-md border border-border p-2 text-xs">
          <div className="flex items-start gap-2">
            <MessageCircleQuestion className="mt-0.5 h-3 w-3 shrink-0 text-primary" />
            <div className="min-w-0 flex-1">
              <div className="font-medium">{q.question}</div>
              {q.choices && q.choices.length > 0 && (
                <div className="mt-1 flex flex-wrap gap-1">
                  {q.choices.map((c, j) => (
                    <Badge key={j} variant="outline" className="text-[10px]">{c}</Badge>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      ))}
      {status === "completed" && r?.output?.answer ? (
        <div className="rounded-md border border-emerald-500/30 bg-emerald-500/5 p-2 text-xs">
          <div className="mb-0.5 text-[10px] font-medium uppercase text-emerald-600">Answer</div>
          <div>{toSafeText(r.output.answer)}</div>
        </div>
      ) : (
        <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-primary" />
          Waiting for user response…
        </div>
      )}
    </div>
  );
}

// ---- list_files / read_file / write_file etc. (generic file ops) ----
export function FileOpResult({ args, result, status }: ResultProps) {
  const path = (args?.path as string) || "";
  const r = result as { success?: boolean; output?: unknown; error?: string } | undefined;

  return (
    <div className="space-y-1.5">
      {path && (
        <div className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
          <FileText className="h-3 w-3" />
          <span className="truncate">{path}</span>
        </div>
      )}
      {status === "completed" && r?.success && (
        <div className="flex items-center gap-1.5 text-[11px] text-emerald-600">
          <CheckCircle2 className="h-3 w-3" /> Done
        </div>
      )}
      {status === "failed" && (
        <div className="flex items-center gap-1.5 text-[11px] text-rose-500">
          <XCircle className="h-3 w-3" /> {toSafeText(r?.error, "Failed")}
        </div>
      )}
    </div>
  );
}

// ---- Tool renderer dispatcher ----
// ---- Helper: parse tool result (handles both JSON string and object) ----
/**
 * The runtime emits tool results as JSON STRINGS (via `tool_result` SSE event
 * with `content: string`). The renderers need to parse them back into objects
 * to access `.output.results`. This helper handles both cases safely.
 */
function parseResult<T = Record<string, unknown>>(result: unknown): T | null {
  if (!result) return null;
  if (typeof result === "string") {
    // LENIENT PARSE (user round 15): truncated JSON payloads (the old
    // 4000-char runner cap cut image/video search envelopes mid-string)
    // get REPAIRED — the complete prefix parses, so the card renders instead
    // of dumping the cut raw JSON.
    const parsed = parseLenientJson<T>(result);
    return parsed;
  }
  if (typeof result === "object") {
    return result as T;
  }
  return null;
}

// ---- Search no-results / failure notice ----
// "No results" is a legitimate outcome (the API route normalizes empty
// upstream answers into an empty list), and failures carry a sanitized
// `error`. Render either as one clean sentence — never dump the raw
// tool-result JSON into the chat.
function SearchOutcomeNotice({
  result,
  icon: Icon,
  kindLabel,
}: {
  result: unknown;
  icon: React.ComponentType<{ className?: string }>;
  kindLabel: string;
}) {
  const parsed = parseResult<{ output?: { query?: string; message?: string }; error?: string }>(result);

  // Failed call — clean red line with the sanitized message.
  // (React #31 hardening: `error` may be a structured OBJECT — normalize.)
  if (parsed?.error) {
    return (
      <p className="flex items-center gap-2 py-2 text-xs text-rose-500">
        <XCircle className="h-3.5 w-3.5 shrink-0" aria-hidden />
        {toSafeText(parsed.error, "The search call failed.")}
      </p>
    );
  }

  // Successful call with nothing matched — friendly italic notice.
  if (parsed?.output) {
    const query = parsed.output.query;
    const message = parsed.output.message;
    return (
      <p className="text-muted-foreground flex items-center gap-2 py-2 text-xs italic">
        <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
        {toSafeText(message, `No ${kindLabel} found${query ? ` for “${query}”` : ""}.`)}
      </p>
    );
  }

  // Unrecognized shape — NEVER the raw JSON dump for search tools (user
  // round 15: "it should appear in proper formatted cards, not cards that
  // contain those raw output"): a clean one-line notice instead. The raw
  // view remains available in technical mode's `</>` toggle.
  return (
    <p className="text-muted-foreground flex items-center gap-2 py-2 text-xs italic">
      <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
      {kindLabel.length > 0 ? `${kindLabel[0]!.toUpperCase()}${kindLabel.slice(1)} returned an unreadable payload.` : "The search returned an unreadable payload."}
    </p>
  );
}

// ---- Web Search Results (LangSearch + DuckDuckGo) ----
// Handles results from both LangSearch (has title, domain, icon, description)
// and DuckDuckGo (same shape, provider "ddg").
export function WebSearchResults({ result }: ResultProps) {
  const parsed = parseResult<{
    output?: {
      results?: Array<{
        title?: string;
        url?: string;
        description?: string;
        snippet?: string;
        domain?: string;
        icon?: string;
        source?: string;
        provider?: string;
        snippetType?: string;
        symbols?: number;
      }>;
      provider?: string;
      query?: string;
    };
  }>(result);
  const results = parsed?.output?.results ?? [];
  const provider = parsed?.output?.provider ?? "ddg";

  // Parse each hit into LinkPreview card data — only http(s) URLs with a
  // parseable hostname become cards (LinkPreview also self-gates unsafe
  // protocols, but never feed it garbage). DDG's own icon is used as the
  // favicon when it's an http(s) URL, else the Google s2 favicon service.
  const cards = results.flatMap((item, i) => {
    const url = typeof item.url === "string" ? item.url : "";
    if (!/^https?:\/\//i.test(url)) return [];
    const hostname = hostnameOf(url);
    if (!hostname) return [];
    const icon = typeof item.icon === "string" && /^https?:\/\//i.test(item.icon) ? item.icon : null;
    return [
      {
        key: `${url}-${i}`,
        url,
        title: item.title || item.domain || url,
        desc: item.description || item.snippet || "",
        siteName: domainOf(url),
        favicon: icon ?? `https://www.google.com/s2/favicons?domain=${encodeURIComponent(hostname)}&sz=64`,
      },
    ];
  });
  if (cards.length === 0) {
    // Graceful empty state: the backend answered but nothing matched (or
    // the call failed cleanly). Results that exist but none of them preview
    // degrade to the notice — never the raw JSON dump.
    return <SearchOutcomeNotice result={result} icon={Globe} kindLabel="web results" />;
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
          <Globe className="h-3 w-3" /> {cards.length} web result{cards.length !== 1 ? "s" : ""}
        </div>
        <Badge variant="secondary" className="text-[9px] font-mono uppercase tracking-wider">
          {provider}
        </Badge>
      </div>
      {/* LINK PREVIEW (assistant-ui "Link preview" element): the hits unfurl
          as a horizontally scrollable row of cards — swipe on touch,
          drag-scroll/trackpad or arrow keys (the row is focusable) on
          desktop. `items-stretch` + `h-full` keep every card the same height
          regardless of title/snippet length. */}
      <div
        role="group"
        aria-label="Web search results"
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- WAI-ARIA scrollable-region pattern: a labeled focusable group lets keyboard users reach the row and scroll it with arrow keys.
        tabIndex={0}
        className="scrollbar-thin snap-x snap-mandatory focus-visible:outline-primary flex items-stretch gap-3 overflow-x-auto overscroll-x-contain pb-2 focus-visible:outline-2 focus-visible:outline-offset-4"
      >
        {cards.map((card) => (
          <LinkPreview
            key={card.key}
            href={card.url}
            title={card.title}
            description={card.desc}
            siteName={card.siteName}
            favicon={card.favicon}
            layout="card"
            className="h-full w-[240px] shrink-0 snap-start sm:w-[260px]"
          />
        ))}
      </div>
    </div>
  );
}

// ---- Image Search Results — Swipeable Carousel ----
// Two row shapes render here:
//  · legacy (provider rows): { imageUrl, title, url (reference page), width,
//    height, thumbnail, domain } under output.results
//  · UNIFIED (2026-12-22, PRD §6): { title, image_url, thumbnail_url,
//    source_url, width, height } under output.images — the unified `search`
//    tool's normalized payload (Yandex/Miklium/DDG all normalize to it).
export function ImageSearchResults({ result }: ResultProps) {
  const parsed = parseResult<{
    output?: {
      provider?: string;
      results?: Array<{
        title?: string;
        imageUrl?: string;
        thumbnail?: string;
        url?: string;
        width?: number;
        height?: number;
        source?: string;
        domain?: string;
      }>;
      images?: Array<{
        title?: string;
        image_url?: string;
        thumbnail_url?: string;
        source_url?: string;
        width?: number | null;
        height?: number | null;
        file_type?: string | null;
      }>;
    };
  }>(result);
  // Unified rows first, then legacy — one resolved shape downstream.
  const results = (parsed?.output?.images ?? parsed?.output?.results ?? []).map((row) => {
    const unified = row as { image_url?: string; thumbnail_url?: string; source_url?: string; width?: number | null; height?: number | null };
    return {
      title: row.title,
      imageUrl: (row as { imageUrl?: string }).imageUrl ?? unified.image_url,
      thumbnail: (row as { thumbnail?: string }).thumbnail ?? unified.thumbnail_url,
      url: (row as { url?: string }).url ?? unified.source_url,
      width: unified.width ?? undefined,
      height: unified.height ?? undefined,
    };
  });
  const [currentIdx, setCurrentIdx] = React.useState(0);
  const touchStartX = React.useRef<number | null>(null);

  if (results.length === 0) return <SearchOutcomeNotice result={result} icon={ImageIcon} kindLabel="images" />;

  const total = results.length;
  // Clamp index in case results shrank
  const idx = Math.min(currentIdx, total - 1);
  const current = results[idx];
  if (!current) return <SearchOutcomeNotice result={result} icon={ImageIcon} kindLabel="images" />;

  const linkUrl = safeHref(current.url || current.imageUrl || current.thumbnail);

  const goPrev = () => setCurrentIdx((i) => (i - 1 + total) % total);
  const goNext = () => setCurrentIdx((i) => (i + 1) % total);

  const handleTouchStart = (e: React.TouchEvent) => {
    touchStartX.current = e.touches[0]?.clientX ?? null;
  };
  const handleTouchEnd = (e: React.TouchEvent) => {
    if (touchStartX.current === null) return;
    const endX = e.changedTouches[0]?.clientX ?? touchStartX.current;
    const delta = endX - touchStartX.current;
    if (Math.abs(delta) > 40) {
      if (delta > 0) goPrev();
      else goNext();
    }
    touchStartX.current = null;
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
          <ImageIcon className="h-3 w-3" /> {total} image{total !== 1 ? "s" : ""}
        </div>
        <Badge variant="secondary" className="text-[9px] font-mono uppercase tracking-wider">{parsed?.output?.provider ?? "ddg"}</Badge>
      </div>

      {/* Swipeable image carousel */}
      <div
        className="relative overflow-hidden rounded-xl border border-border bg-muted select-none"
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
      >
        <div
          className="flex transition-transform duration-300 ease-out"
          style={{ transform: `translateX(-${idx * 100}%)` }}
        >
          {results.map((item, i) => {
            const src = item.imageUrl || item.thumbnail;
            return (
              <div key={i} className="relative w-full shrink-0" style={{ aspectRatio: "16 / 11" }}>
                <ProxyImage src={src} alt={item.title || ""} eager={i === idx} />
                {/* Gradient overlay with title */}
                {(item.title || item.width || item.height) && (
                  <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 via-black/30 to-transparent p-2.5">
                    {item.title && (
                      <p className="text-[10px] text-white line-clamp-1 leading-tight font-medium">{item.title}</p>
                    )}
                    {(item.width || item.height) && (
                      <p className="text-[9px] text-white/60 mt-0.5">{item.width}×{item.height}</p>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Left/Right nav arrows (desktop) */}
        {total > 1 && (
          <>
            <button
              type="button"
              onClick={goPrev}
              className="absolute left-1.5 top-1/2 -translate-y-1/2 flex h-7 w-7 items-center justify-center rounded-full bg-black/50 text-white hover:bg-black/70 transition-colors backdrop-blur-sm"
              aria-label="Previous image"
            >
              <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
              </svg>
            </button>
            <button
              type="button"
              onClick={goNext}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 flex h-7 w-7 items-center justify-center rounded-full bg-black/50 text-white hover:bg-black/70 transition-colors backdrop-blur-sm"
              aria-label="Next image"
            >
              <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
              </svg>
            </button>
          </>
        )}

        {/* Dot indicators — small, subtle. `.dot-nav` exempts them from the
            blanket 40px mobile touch-target rule (which ballooned these 4px
            dots into giant circles on phones); tappability is preserved via
            the ::before hit-area pad. */}
        {total > 1 && (
          <div className="scrollbar-none absolute bottom-2 left-1/2 flex max-w-[85%] -translate-x-1/2 gap-1 overflow-x-auto">
            {results.map((_, i) => (
              <button
                key={i}
                type="button"
                onClick={() => setCurrentIdx(i)}
                className={cn(
                  "dot-nav h-1.5 shrink-0 rounded-full transition-all",
                  i === idx ? "w-4 bg-white" : "w-1.5 bg-white/40 hover:bg-white/60",
                )}
                aria-label={`Go to image ${i + 1}`}
                aria-current={i === idx}
              />
            ))}
          </div>
        )}

        {/* Counter badge — small */}
        <div className="absolute top-1.5 right-1.5 rounded-full bg-black/60 px-1.5 py-0.5 font-mono text-[8px] text-white backdrop-blur-sm">
          {idx + 1}/{total}
        </div>
      </div>

      {/* Open source link */}
      <a
        href={linkUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="text-muted-foreground hover:text-primary flex items-center justify-center gap-1 text-[10px] transition-colors"
      >
        <ExternalLink className="h-2.5 w-2.5" />
        <span className="truncate">Open source: {domainOf(linkUrl)}</span>
      </a>
    </div>
  );
}

// format seconds → "m:ss" / "h:mm:ss" (unified video rows carry numbers).
function formatSeconds(total: number): string {
  const s = Math.max(0, Math.round(total));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return `${h > 0 ? `${h}:` : ""}${mm}:${String(sec).padStart(2, "0")}`;
}

// format a view count number → "1.2K" / "3.4M" (unified video rows).
function formatViews(views: number): string {
  if (views >= 1e6) return `${(views / 1e6).toFixed(1).replace(/\.0$/, "")}M`;
  if (views >= 1e3) return `${(views / 1e3).toFixed(1).replace(/\.0$/, "")}K`;
  return String(views);
}

// ---- Video Search Results (DuckDuckGo legacy + unified) ----
//  · legacy (v.js rows): { videoUrl, thumbUrl, title, description, duration,
//    channelTitle, viewCount, likeCount, domain } under output.results
//  · UNIFIED (2026-12-22, PRD §6): { title, url, thumbnail_url, duration
//    (seconds), views (number), channel, published_at, embed_url } under
//    output.videos — the unified `search` tool's normalized payload.
export function VideoSearchResults({ result }: ResultProps) {
  const parsed = parseResult<{
    output?: {
      provider?: string;
      results?: Array<{
        title?: string;
        url?: string;
        videoUrl?: string;
        imageUrl?: string;
        thumbUrl?: string;
        thumbnail?: string;
        source?: string;
        channelTitle?: string;
        duration?: string;
        description?: string;
        viewCount?: string;
        likeCount?: string;
        domain?: string;
      }>;
      videos?: Array<{
        title?: string;
        url?: string;
        thumbnail_url?: string | null;
        duration?: number | null;
        views?: number | null;
        channel?: string | null;
        published_at?: string | null;
        embed_url?: string | null;
      }>;
    };
  }>(result);
  // Unified rows first, then legacy — normalized to ONE display shape.
  const results = (parsed?.output?.videos ?? parsed?.output?.results ?? []).map((row) => {
    const legacy = row as { videoUrl?: string; thumbUrl?: string; thumbnail?: string; channelTitle?: string; viewCount?: string; duration?: string };
    const unified = row as { thumbnail_url?: string | null; duration?: number | null; views?: number | null; channel?: string | null };
    const durationText =
      legacy.duration ??
      (typeof unified.duration === "number" && unified.duration > 0
        ? formatSeconds(unified.duration)
        : undefined);
    const viewsText = legacy.viewCount ?? (typeof unified.views === "number" && unified.views > 0 ? formatViews(unified.views) : undefined);
    return {
      title: row.title,
      url: row.url,
      videoUrl: legacy.videoUrl,
      thumbUrl: legacy.thumbUrl ?? legacy.thumbnail ?? unified.thumbnail_url ?? undefined,
      channel: legacy.channelTitle ?? unified.channel ?? undefined,
      duration: durationText,
      viewCount: viewsText,
    };
  });
  if (results.length === 0) return <SearchOutcomeNotice result={result} icon={Video} kindLabel="videos" />;

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
          <Video className="h-3 w-3" /> {results.length} video{results.length !== 1 ? "s" : ""}
        </div>
        <Badge variant="secondary" className="text-[9px] font-mono uppercase tracking-wider">{parsed?.output?.provider ?? "ddg"}</Badge>
      </div>
      <div className="space-y-1.5">
        {results.map((item, i) => {
          const thumb = item.thumbUrl;
          const linkUrl = safeHref(item.videoUrl || item.url);
          const channel = item.channel;
          return (
            <a
              key={i}
              href={linkUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="group flex gap-3 rounded-xl border border-border bg-card/50 p-2 hover:bg-accent hover:border-primary/30 transition-all"
            >
              <div className="relative h-16 w-24 shrink-0 overflow-hidden rounded-lg bg-muted">
                <ProxyImage src={thumb} alt="" retryable={false} />
                <div className="absolute inset-0 flex items-center justify-center bg-black/30 group-hover:bg-black/40 transition-colors">
                  <Play className="h-5 w-5 fill-white text-white" />
                </div>
                {item.duration && (
                  <div className="absolute bottom-1 right-1 rounded bg-black/80 px-1 py-0.5 font-mono text-[8px] text-white">
                    {item.duration}
                  </div>
                )}
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-foreground group-hover:text-primary line-clamp-2 text-xs font-semibold transition-colors">{item.title}</p>
                {channel && (
                  <p className="text-muted-foreground mt-0.5 truncate text-[10px]">{channel}</p>
                )}
                <div className="mt-1 flex items-center gap-2 text-[9px] text-muted-foreground">
                  {item.viewCount && (
                    <span className="flex items-center gap-0.5">
                      <Eye className="h-2.5 w-2.5" />
                      {formatCount(item.viewCount)}
                    </span>
                  )}
                </div>
              </div>
            </a>
          );
        })}
      </div>
    </div>
  );
}

export function ToolResultRenderer({ toolName, ...props }: ResultProps & { toolName: string }) {
  switch (toolName) {
    case "run_python":
      return <RunPythonResult {...props} />;
    case "run_terminal":
      return <RunTerminalResult {...props} />;
    case "search_documents":
      return <RAGSearchResult {...props} />;
    case "create_chart":
      return <ChartResult {...props} />;
    case "send_file":
    case "send_folder":
      return <FileDownloadResult {...props} />;
    case "ask_user":
      return <AskUserResult {...props} />;
    case "read_file":
    case "write_file":
    case "create_file":
    case "edit_file":
    case "delete_file":
    case "create_folder":
    case "delete_folder":
    case "list_folder":
      return <FileOpResult {...props} />;
    case "list_chats":
    case "read_chat":
    case "current_datetime":
    case "manage_todos":
    case "create_tool":
    case "edit_tool":
    case "delete_tool":
    case "list_env_vars":
    case "add_env_var":
    case "set_env_var":
    case "edit_env_var":
    case "delete_env_var":
    case "list_skills":
    case "read_skill":
    case "create_skill":
    case "edit_skill":
    case "delete_skill":
    case "list_mcps":
    case "create_mcp":
    case "edit_mcp":
    case "delete_mcp":
    // Merged multi-function tools (tool-count cap) — same generic rendering
    // as the families they absorbed.
    case "manage_chats":
    case "manage_env_var":
    case "manage_skill":
    case "manage_memory":
    case "manage_custom_tool":
    case "manage_subagent_chat":
    case "ocr_document":
      return <GenericToolResult {...props} />;
    case "web_search":
      return <WebSearchResults {...props} />;
    case "image_search":
      return <ImageSearchResults {...props} />;
    case "video_search":
      return <VideoSearchResults {...props} />;
    case "search": {
      // THE UNIFIED SEARCH TOOL (2026-12-22): one tool, five types — the
      // args.type picks the specialized renderer; reverse_image and
      // suggestions render through the generic JSON card (their payloads
      // are lists of pages/sizes/strings).
      const type = typeof props.args?.type === "string" ? (props.args.type as string) : "web";
      if (type === "images") return <ImageSearchResults {...props} />;
      if (type === "videos") return <VideoSearchResults {...props} />;
      if (type === "web") return <WebSearchResults {...props} />;
      return <GenericToolResult {...props} />;
    }
    default:
      return <GenericToolResult {...props} />;
  }
}

// ---- Helper functions ----

function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/** Hostname of a URL (www kept), or null when it isn't parseable. */
function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/** Format a view/like count string (e.g. "1450239102") into "1.5B", "1.2M", "12K". */
function formatCount(countStr: string): string {
  const n = parseInt(countStr, 10);
  if (isNaN(n)) return countStr;
  if (n >= 1_000_000_000) return (n / 1_000_000_000).toFixed(1).replace(/\.0$/, "") + "B";
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1).replace(/\.0$/, "") + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1).replace(/\.0$/, "") + "K";
  return String(n);
}
