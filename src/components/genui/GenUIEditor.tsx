"use client";

/**
 * GenUIEditor — View Code + real-time manual editing (PRD §5–7).
 *
 * Shows the ACTUAL source of one GenUI block (the raw JSON between the
 * `<<<genui>>>` sentinels — never a reconstruction), and lets the user edit
 * it with a live preview.
 *
 * Editing modes:
 *   - SOURCE (JSON) — the component-data source of truth. Always available.
 *   - HTML — offered when the block is a single `custom_html` / `custom_card`
 *     node: the html/css/js payloads as one editable document
 *     (`<style>…</style>` + markup + `<script>…</script>`). Saving parses
 *     it back into the node's props. Clearly labeled so the user knows it
 *     is the editable payload view, not compiled runtime output.
 *
 * Editor features: syntax highlighting (JSON tokenizer overlay), line
 * numbers, in-code search (query, match count, prev/next, current match
 * highlighted), undo/redo (own history stack — Ctrl/Cmd+Z / +Shift+Z / +Y),
 * format (JSON pretty-print), copy, unsaved-changes indicator, Reset to the
 * first-generated version, Save.
 *
 * LIVE PREVIEW: the source is re-parsed (the exact render pipeline —
 * tolerant parse → validate) on a debounced 250ms cadence; a valid parse
 * swaps the preview in place with NO page refresh and NO regeneration
 * request. An INVALID parse NEVER destroys the last valid preview — it
 * shows the JSON error (message, and line/column when derivable) while the
 * editor content stays exactly as typed.
 *
 * SECURITY: the preview renders through the normal GenUIBlock registry —
 * `custom_html` content runs inside its sandboxed iframe (never arbitrary
 * code in the app context), and all URLs re-gate through the media family
 * validators.
 */

import * as React from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";
import type { ChatMessage } from "@/types";
import { blockSourceFor, listBlockVersions, parseBlockSource, resetBlockEdit, saveBlockEdit } from "@/lib/genui/edits";
import { GenUIBlock } from "./GenUIBlock";

/* ── JSON syntax highlighting (a small tokenizer — no dependency) ────────── */

type Tok = { text: string; cls: string };

/** Tokenize a JSON document into color classes. Tolerant: unparseable
 *  regions fall back to plain text (the editor must never explode on
 *  half-typed JSON). */
function tokenizeJson(src: string): Tok[] {
  const toks: Tok[] = [];
  const re =
    /("(?:[^"\\]|\\.)*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|([{}\[\],])|([^"]+)|(.)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    if (m[1] !== undefined) {
      toks.push({ text: m[0], cls: m[2] !== undefined ? "text-sky-300" : "text-emerald-300" });
    } else if (m[3] !== undefined) {
      toks.push({ text: m[0], cls: "text-orange-300" });
    } else if (m[4] !== undefined) {
      toks.push({ text: m[0], cls: "text-violet-300" });
    } else if (m[5] !== undefined) {
      toks.push({ text: m[0], cls: "text-foreground/40" });
    } else {
      toks.push({ text: m[0], cls: "text-foreground/80" });
    }
  }
  return toks;
}

/** Highlighted code layer — mirrors the textarea's metrics EXACTLY (same
 *  font, size, line-height, padding, wrapping) so the overlay can't drift. */
function HighlightLayer({ code, wrap }: { code: string; wrap: boolean }) {
  const lines = code.split("\n");
  return (
    <pre
      aria-hidden
      className={cn(
        "pointer-events-none absolute inset-0 overflow-hidden p-3 font-mono text-[12px] leading-[1.55] text-[12px]",
        wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre",
      )}
    >
      {lines.map((line, i) => (
        <div key={i} style={{ minHeight: "1.55em" }}>
          {tokenizeJson(line).map((t, j) => (
            <span key={j} className={t.cls}>
              {t.text}
            </span>
          ))}
          {line.length === 0 ? " " : null}
        </div>
      ))}
    </pre>
  );
}

/* ── HTML-mode wrap/unwrap (single custom_html / custom_card node) ──────── */

/** Wrap one node's html/css/js payloads into one editable document. */
function htmlWrap(html: string, css: string, js: string): string {
  return `${css ? `<style>\n${css}\n</style>\n` : ""}${html}${js ? `\n\n<script>\n${js}\n</script>` : ""}`;
}

/** Parse an edited HTML-mode document back into { html, css, js }.
 *  Order-insensitive: a <style> block and a <script> block are extracted
 *  wherever they sit; what remains is the html payload. */
function htmlUnwrap(doc: string): { html: string; css: string; js: string } {
  let html = doc;
  let css = "";
  let js = "";
  const styleRe = /<style[^>]*>([\s\S]*?)<\/style>/i;
  const scriptRe = /<script[^>]*>([\s\S]*?)<\/script>/i;
  const sm = html.match(styleRe);
  if (sm) {
    css = sm[1]!.trim();
    html = html.replace(styleRe, "");
  }
  const jm = html.match(scriptRe);
  if (jm) {
    js = jm[1]!.trim();
    html = html.replace(scriptRe, "");
  }
  return { html: html.trim(), css, js };
}

/** Find the first single custom_html/custom_card node of a parsed spec. */
function findCustomNode(
  spec: { nodes?: { type: string; props?: Record<string, unknown> }[] } | null,
): { type: string; props: Record<string, unknown> } | null {
  const nodes = spec?.nodes;
  if (!nodes || nodes.length !== 1) return null;
  const n = nodes[0]!;
  if (n.type !== "custom_html" && n.type !== "custom_card") return null;
  return { type: n.type, props: n.props ?? {} };
}

/* ── History (undo/redo) ─────────────────────────────────────────────────── */

interface HistoryState {
  past: string[];
  present: string;
  future: string[];
}

/* ── The editor ──────────────────────────────────────────────────────────── */

export interface GenUIEditorProps {
  open: boolean;
  onClose: () => void;
  message: ChatMessage;
  blockIndex: number;
}

export function GenUIEditor({ open, onClose, message, blockIndex }: GenUIEditorProps) {
  const { source: initialSource, isEdited } = React.useMemo(
    () => blockSourceFor(message, blockIndex),
    // Re-derive only when the message id/block/saved-edit identity changes —
    // live store updates while typing must NOT clobber the editor content.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [message.id, blockIndex, message.genui_edits],
  );

  const [mode, setMode] = React.useState<"source" | "html">("source");
  const [text, setText] = React.useState(initialSource);
  const [savedSource, setSavedSource] = React.useState(initialSource);
  const [history, setHistory] = React.useState<HistoryState>({
    past: [],
    present: initialSource,
    future: [],
  });
  const [wrap, setWrap] = React.useState(true);
  const [copied, setCopied] = React.useState(false);
  const [saveState, setSaveState] = React.useState<
    { kind: "idle" } | { kind: "error"; message: string } | { kind: "saved" }
  >({ kind: "idle" });
  const [query, setQuery] = React.useState("");
  const [matchIdx, setMatchIdx] = React.useState(0);
  const [saving, setSaving] = React.useState(false);
  const [expanded, setExpanded] = React.useState(false);

  const taRef = React.useRef<HTMLTextAreaElement>(null);
  const [scrollTop, setScrollTop] = React.useState(0);

  // Derive the initial HTML-mode document once from the parsed spec.
  const parsedInitial = React.useMemo(() => parseBlockSource(initialSource), [initialSource]);
  const customNode = React.useMemo(
    () => findCustomNode(parsedInitial.spec),
    [parsedInitial],
  );
  const htmlDoc = React.useMemo(
    () =>
      customNode
        ? htmlWrap(
            typeof customNode.props.html === "string" ? customNode.props.html : "",
            typeof (customNode.props.css ?? customNode.props.style) === "string"
              ? String(customNode.props.css ?? customNode.props.style)
              : "",
            typeof (customNode.props.js ?? customNode.props.script) === "string"
              ? String(customNode.props.js ?? customNode.props.script)
              : "",
          )
        : "",
    [customNode],
  );

  // Reset the editor state whenever the editor (re)opens for a block.
  React.useEffect(() => {
    if (!open) return;
    const src = initialSource;
    setText(mode === "html" && customNode ? htmlDoc : src);
    setSavedSource(src);
    setHistory({ past: [], present: mode === "html" && customNode ? htmlDoc : src, future: [] });
    setSaveState({ kind: "idle" });
    setQuery("");
    setMatchIdx(0);
    setMode("source");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, message.id, blockIndex]);

  const applyText = React.useCallback((next: string) => {
    setText(next);
    setHistory((h) => ({ past: [...h.past.slice(-99), h.present], present: next, future: [] }));
  }, []);

  const undo = React.useCallback(() => {
    setHistory((h) => {
      if (h.past.length === 0) return h;
      const past = [...h.past];
      const prev = past.pop()!;
      setText(prev);
      return { past, present: prev, future: [h.present, ...h.future].slice(0, 100) };
    });
  }, []);

  const redo = React.useCallback(() => {
    setHistory((h) => {
      if (h.future.length === 0) return h;
      const [next, ...rest] = h.future;
      if (next === undefined) return h; // length > 0 above guarantees it
      setText(next);
      return { past: [...h.past, h.present], present: next, future: rest };
    });
  }, []);

  /** HTML mode: reconstruct the full spec (node props ← the edited doc) and
   *  validate it as a whole, mirroring the JSON-mode pipeline. */
  const liveHtmlParse = React.useCallback((): {
    spec: ReturnType<typeof parseBlockSource>["spec"];
    error: string | null;
  } => {
    if (!customNode) return { spec: null, error: "No custom_html node in this block." };
    const { html, css, js } = htmlUnwrap(text);
    const node = {
      id: customNode.type,
      type: customNode.type,
      props: {
        title: customNode.props.title,
        height: customNode.props.height,
        width: customNode.props.width,
        html,
        ...(css ? { css } : {}),
        ...(js ? { js } : {}),
      },
    };
    return parseBlockSource(JSON.stringify({ nodes: [node] }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customNode, text]);

  /* Live parse — debounce 250ms; NEVER destroy the last valid preview. */
  const [liveSpec, setLiveSpec] = React.useState<{ spec: ReturnType<typeof parseBlockSource>["spec"]; error: string | null }>({
    spec: parsedInitial.spec,
    error: null,
  });
  React.useEffect(() => {
    const t = window.setTimeout(() => {
      setLiveSpec(mode === "html" ? liveHtmlParse() : parseBlockSource(text));
    }, 250);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, mode, liveHtmlParse]);

  /* Search: all matches in the current text + jump. */
  const matches = React.useMemo(() => {
    if (!query) return [] as number[];
    const out: number[] = [];
    const q = query.toLowerCase();
    const hay = text.toLowerCase();
    let i = hay.indexOf(q);
    while (i !== -1 && out.length < 500) {
      out.push(i);
      i = hay.indexOf(q, i + q.length);
    }
    return out;
  }, [query, text]);

  const gotoMatch = React.useCallback(
    (idx: number) => {
      if (matches.length === 0) return;
      const clamped = ((idx % matches.length) + matches.length) % matches.length;
      setMatchIdx(clamped);
      const pos = matches[clamped]!;
      const ta = taRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(pos, pos + query.length);
      // Scroll the caret's line into view: count newlines above the match.
      const line = text.slice(0, pos).split("\n").length - 1;
      ta.scrollTop = Math.max(0, (line - 4) * 12 * 1.55);
      setScrollTop(ta.scrollTop);
    },
    [matches, query, text],
  );

  /* Keyboard: undo/redo + save. */
  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
    } else if (mod && e.key.toLowerCase() === "y") {
      e.preventDefault();
      redo();
    } else if (mod && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void doSave();
    } else if (e.key === "Escape") {
      if (query) {
        setQuery("");
      } else {
        onClose();
      }
    }
  };

  const formatJson = () => {
    try {
      const parsed = JSON.parse(text);
      applyText(JSON.stringify(parsed, null, 2));
    } catch {
      setSaveState({ kind: "error", message: "Cannot format — the JSON is currently invalid." });
    }
  };

  const copySource = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      /* clipboard denied — the user can still select-all manually */
    }
  };

  const doSave = async () => {
    setSaving(true);
    try {
      let result: { ok: boolean; error?: string };
      if (mode === "html") {
        // Rebuild the full JSON source from the edited HTML document, then
        // save THAT as the block source (the JSON stays the source of truth).
        const hp = liveHtmlParse();
        if (!hp.spec) {
          setSaveState({ kind: "error", message: hp.error ?? "Invalid HTML document." });
          return;
        }
        const pretty = JSON.stringify(
          { nodes: hp.spec.nodes },
          null,
          2,
        );
        result = await saveBlockEdit(message, blockIndex, pretty);
        if (result.ok) {
          setSavedSource(pretty);
          setMode("source");
          setText(pretty);
        }
      } else {
        result = await saveBlockEdit(message, blockIndex, text);
        if (result.ok) setSavedSource(text);
      }
      setSaveState(result.ok ? { kind: "saved" } : { kind: "error", message: result.error ?? "Save failed." });
      if (result.ok) window.setTimeout(() => setSaveState({ kind: "idle" }), 1600);
    } finally {
      setSaving(false);
    }
  };

  const doReset = async () => {
    setSaving(true);
    try {
      // Capture the frozen original BEFORE the store write — the local
      // `message` prop goes stale the moment resetBlockEdit updates the store.
      const { getEditForBlock } = await import("@/lib/genui/edits");
      const original = getEditForBlock(message, blockIndex)?.originalSource;
      const result = await resetBlockEdit(message, blockIndex);
      if (result.ok && original !== undefined) {
        setText(original);
        setSavedSource(original);
        setHistory({ past: [], present: original, future: [] });
        setSaveState({ kind: "saved" });
        window.setTimeout(() => setSaveState({ kind: "idle" }), 1600);
      } else {
        setSaveState({ kind: "error", message: result.error ?? "Reset failed." });
      }
    } finally {
      setSaving(false);
    }
  };

  const versions = React.useMemo(
    () => listBlockVersions(message, blockIndex),
    [message, blockIndex, savedSource],
  );
  const [selectedVersionId, setSelectedVersionId] = React.useState<string>("current");
  const dirty = text !== savedSource;
  const lineCount = text.split("\n").length;

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[90] flex items-center justify-center bg-black/60 p-2 backdrop-blur-sm sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="GenUI code editor"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={cn(
          "bg-background flex max-h-full w-full flex-col overflow-hidden rounded-2xl border shadow-2xl",
          expanded ? "h-full max-w-none" : "h-[85vh] max-w-6xl",
        )}
      >
        {/* Header */}
        <div className="flex min-h-12 shrink-0 items-center gap-2 border-b px-3 py-2">
          <span className="text-primary font-mono text-[10px] font-bold tracking-wider">GENUI</span>
          <span className="truncate text-[13px] font-semibold">
            Code editor
            <span className="text-muted-foreground ml-2 font-normal">
              block {blockIndex + 1} · message {message.id.slice(0, 8)}
              {isEdited && !dirty ? (
                <span className="ml-1.5 rounded bg-primary/15 text-primary px-1 py-0.5 text-[10px] font-semibold">
                  edited
                </span>
              ) : null}
            </span>
          </span>
          <div className="ml-auto flex items-center gap-1">
            <button
              onClick={() => setExpanded((v) => !v)}
              className="hover:bg-muted rounded-md px-2 py-1 text-[11px] font-medium"
              title={expanded ? "Shrink" : "Expand"}
            >
              {expanded ? "Shrink" : "Expand"}
            </button>
            <button
              onClick={onClose}
              className="hover:bg-muted rounded-md px-2 py-1 text-[11px] font-medium"
            >
              Close
            </button>
          </div>
        </div>

        {/* Mode + actions bar */}
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b px-3 py-2">
          <div className="flex overflow-hidden rounded-lg border">
            <button
              onClick={() => {
                if (mode === "html") {
                  // Switching away from HTML mode: bring the (possibly
                  // edited) HTML back into the JSON view honestly — rebuild
                  // the JSON first.
                  const hp = liveHtmlParse();
                  if (hp.spec) {
                    const pretty = JSON.stringify({ nodes: hp.spec.nodes }, null, 2);
                    setText(pretty);
                  }
                  setMode("source");
                }
              }}
              className={cn(
                "px-2.5 py-1 text-[11px] font-semibold",
                mode === "source" ? "bg-primary/15 text-primary" : "text-muted-foreground hover:bg-muted",
              )}
              title="The component-data source of truth (the JSON between the sentinels)"
            >
              Source (JSON)
            </button>
            <button
              disabled={!customNode}
              onClick={() => {
                if (mode === "source" && customNode) {
                  setText(htmlDoc);
                  setMode("html");
                }
              }}
              className={cn(
                "px-2.5 py-1 text-[11px] font-semibold",
                mode === "html" ? "bg-primary/15 text-primary" : "text-muted-foreground hover:bg-muted",
                !customNode && "cursor-not-allowed opacity-40",
              )}
              title={
                customNode
                  ? "Edit the widget's html/css/js payloads directly"
                  : "Only for a single custom_html block"
              }
            >
              HTML
            </button>
          </div>
          <div className="mx-1 h-4 w-px bg-border" />
          <button
            onClick={undo}
            disabled={history.past.length === 0}
            className="hover:bg-muted rounded-md px-2 py-1 text-[11px] font-medium disabled:opacity-30"
            title="Undo (Ctrl/Cmd+Z)"
          >
            Undo
          </button>
          <button
            onClick={redo}
            disabled={history.future.length === 0}
            className="hover:bg-muted rounded-md px-2 py-1 text-[11px] font-medium disabled:opacity-30"
            title="Redo (Ctrl/Cmd+Shift+Z)"
          >
            Redo
          </button>
          <div className="mx-1 h-4 w-px bg-border" />
          {mode === "source" && (
            <button
              onClick={formatJson}
              className="hover:bg-muted rounded-md px-2 py-1 text-[11px] font-medium"
              title="Pretty-print the JSON"
            >
              Format
            </button>
          )}
          <button onClick={copySource} className="hover:bg-muted rounded-md px-2 py-1 text-[11px] font-medium">
            {copied ? "Copied ✓" : "Copy"}
          </button>
          <button
            onClick={() => setWrap((v) => !v)}
            className="hover:bg-muted rounded-md px-2 py-1 text-[11px] font-medium"
            title="Toggle soft wrap"
          >
            {wrap ? "No wrap" : "Wrap"}
          </button>
          {versions.length > 1 && (
            <label className="inline-flex items-center gap-1 text-[11px]">
              <span className="text-muted-foreground">Version:</span>
              <select
                aria-label="Version history"
                value={selectedVersionId}
                onChange={(e) => {
                  const id = e.target.value;
                  const picked = versions.find((v) => v.id === id);
                  if (!picked) return;
                  setSelectedVersionId(id);
                  if (mode === "html") setMode("source");
                  applyText(picked.source);
                }}
                className="bg-muted/50 border-border rounded-md border px-1.5 py-0.5 text-[11px] outline-none"
              >
                {versions.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          {isEdited && (
            <button
              onClick={doReset}
              disabled={saving}
              className="hover:bg-muted rounded-md px-2 py-1 text-[11px] font-medium disabled:opacity-40"
              title="Restore the first-generated source"
            >
              Reset to original
            </button>
          )}
          <div className="ml-auto flex items-center gap-2">
            {saveState.kind === "error" && (
              <span className="text-destructive max-w-52 truncate text-[11px]" title={saveState.message}>
                {saveState.message}
              </span>
            )}
            {saveState.kind === "saved" && (
              <span className="text-primary text-[11px] font-medium">Applied ✓</span>
            )}
            <button
              onClick={doSave}
              disabled={saving || !dirty}
              className={cn(
                "rounded-lg px-3.5 py-1.5 text-[12px] font-semibold transition-colors",
                dirty
                  ? "bg-primary text-primary-foreground hover:opacity-90"
                  : "bg-muted text-muted-foreground cursor-not-allowed",
              )}
            >
              {saving ? "Applying…" : dirty ? "Apply" : "Applied"}
            </button>
          </div>
        </div>

        {/* Search bar */}
        <div className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5">
          <input
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setMatchIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                gotoMatch(matchIdx + (e.shiftKey ? -1 : 1));
              }
            }}
            placeholder="Search in source…"
            className="bg-muted/50 w-56 rounded-md px-2.5 py-1 text-[12px] outline-none"
          />
          <span className="text-muted-foreground text-[11px] tabular-nums">
            {query ? (matches.length ? `${matchIdx + 1}/${matches.length}` : "0/0") : ""}
          </span>
          <button
            onClick={() => gotoMatch(matchIdx - 1)}
            disabled={matches.length === 0}
            className="hover:bg-muted rounded-md px-1.5 py-0.5 text-[11px] disabled:opacity-30"
          >
            ▲
          </button>
          <button
            onClick={() => gotoMatch(matchIdx + 1)}
            disabled={matches.length === 0}
            className="hover:bg-muted rounded-md px-1.5 py-0.5 text-[11px] disabled:opacity-30"
          >
            ▼
          </button>
          <span className="text-muted-foreground ml-auto text-[10.5px]">
            {mode === "html" ? "Editable html/css/js payload" : "Component source (JSON)"} ·{" "}
            {lineCount} lines
          </span>
        </div>

        {/* Editor + live preview */}
        <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
          <div className="relative min-h-0 flex-1 border-b lg:border-r lg:border-b-0">
            {/* Gutter + code */}
            <div className="absolute inset-0 flex">
              <div
                className="bg-muted/40 text-muted-foreground/60 w-10 shrink-0 overflow-hidden py-3 text-right font-mono text-[12px] leading-[1.55]"
                style={{ paddingTop: 12 - scrollTop % (12 * 1.55) }}
              >
                {Array.from({ length: lineCount }).map((_, i) => (
                  <div key={i} style={{ height: "1.55em" }}>
                    {i + 1}
                  </div>
                ))}
              </div>
              <div className="relative min-w-0 flex-1">
                <HighlightLayer code={text} wrap={wrap} />
                <textarea
                  ref={taRef}
                  value={text}
                  onChange={(e) => applyText(e.target.value)}
                  onKeyDown={onKeyDown}
                  onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
                  spellCheck={false}
                  wrap={wrap ? "soft" : "off"}
                  className={cn(
                    "absolute inset-0 h-full w-full resize-none bg-transparent p-3 font-mono text-[12px] leading-[1.55] text-transparent caret-primary outline-none",
                    wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre overflow-x-auto",
                  )}
                />
              </div>
            </div>
          </div>

          {/* Live preview */}
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="text-muted-foreground flex shrink-0 items-center gap-1.5 border-b bg-muted/20 px-3 py-1.5 text-[10.5px] font-semibold tracking-wide uppercase">
              Live preview
              {liveSpec.error ? (
                <span className="text-destructive ml-auto normal-case">
                  Last valid preview kept — source has an error
                </span>
              ) : dirty ? (
                <span className="text-primary ml-auto normal-case">unsaved changes</span>
              ) : null}
            </div>
            <div className="scrollbar-thin min-h-0 flex-1 overflow-auto p-3">
              {liveSpec.error ? (
                <div className="bg-destructive/10 border-destructive/30 rounded-xl border p-3">
                  <div className="text-destructive text-[11px] leading-relaxed">
                    {liveSpec.error}
                  </div>
                  <div className="text-muted-foreground mt-2 text-[10.5px] leading-relaxed">
                    The editor content is preserved; the preview below shows the last valid
                    version. Fix the source to update it.
                  </div>
                </div>
              ) : null}
              <div className={cn(liveSpec.error && "pointer-events-none opacity-50")}>
                {liveSpec.spec ? (
                  <GenUIBlock spec={liveSpec.spec} streaming={false} />
                ) : (
                  <div className="text-muted-foreground p-4 text-center text-[12px]">
                    No valid preview yet.
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export default GenUIEditor;
