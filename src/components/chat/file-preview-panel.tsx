"use client";

import { memo, useCallback, useEffect, useState } from "react";
import {
  ArrowLeft,
  Check,
  Copy,
  Download,
  Eye,
  Loader2,
  Pencil,
  RotateCcw,
  Save,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { getFileUrl, loadFileUrl } from "@/lib/file-api";
import { getE2BClient } from "@/lib/workspace/client";
import { settingsService } from "@/lib/services";
import { useAuthStore, useConversationStore } from "@/stores";
import { isSandboxPreview, useFilePreviewStore } from "@/stores/file-preview-store";
import {
  extOf,
  FilePreviewCard,
  iconFor,
  isEditablePreviewKind,
  previewKind,
} from "./file-preview-card";

function formatSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function resolveSandboxClient(userId: string | undefined, conversationId: string | null) {
  if (!userId) throw new Error("Sign in required to save sandbox files.");
  const apiKey = await settingsService.getDecryptedSandboxKey(userId);
  if (!apiKey) throw new Error("No E2B sandbox API key configured in Settings → Config.");
  const mode = await settingsService.getSandboxMode(userId);
  return getE2BClient(apiKey, mode === "separate" ? conversationId : null, mode);
}

export interface FilePreviewPanelProps {
  /** Optional return callback to jump back to the Files right sidebar. */
  onBackToFiles?: () => void;
}

/**
 * Right-sidebar docked file preview & inline editor.
 *
 * Mounted inside `<DockedPanel id="file-preview-panel">` in ChatWorkspace
 * so it docks cleanly beside the chat on desktop (never full screen) and
 * slides in as a right-hand drawer on mobile.
 */
export const FilePreviewPanel = memo(function FilePreviewPanel({
  onBackToFiles,
}: FilePreviewPanelProps) {
  const file = useFilePreviewStore((s) => s.file);
  if (!file) return null;
  return <FilePreviewContent key={file.id} onBackToFiles={onBackToFiles} />;
});

function FilePreviewContent({ onBackToFiles }: FilePreviewPanelProps) {
  const file = useFilePreviewStore((s) => s.file);
  const close = useFilePreviewStore((s) => s.close);
  const updateSandboxContent = useFilePreviewStore((s) => s.updateSandboxContent);
  const userId = useAuthStore((s) => s.user?.id);
  const liveConversationId = useConversationStore((s) => s.currentConversationId);

  const sandbox = isSandboxPreview(file);
  // AUDIT FIX: a sandbox preview carries the conversation it was opened
  // FROM — Save/Edit and re-reads must target that sandbox, not whatever
  // chat is live now (the panel stays mounted across chat switches).
  const conversationId = (sandbox && file.conversationId) || liveConversationId;
  const ext = file ? extOf(file.filename) : null;
  const kind = file ? previewKind(file.mime_type ?? undefined, ext) : "binary";
  const editable = sandbox && isEditablePreviewKind(kind);

  const [mode, setMode] = useState<"preview" | "edit">(() =>
    sandbox && editable && file.initialMode === "edit" ? "edit" : "preview",
  );
  const [opfsUrl, setOpfsUrl] = useState<string>(() =>
    file && !isSandboxPreview(file) ? getFileUrl(file.id) : "",
  );
  const [urlError, setUrlError] = useState<string | null>(null);

  // Editor state — initialized lazily from pre-decoded textContent if present.
  const [savedText, setSavedText] = useState<string | null>(() =>
    sandbox && file.textContent !== undefined ? file.textContent : null,
  );
  const [draft, setDraft] = useState<string>(() =>
    sandbox && file.textContent !== undefined ? file.textContent : "",
  );
  const [loadingEditor, setLoadingEditor] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // Resolved URL: sandbox previews always use the latest store URL directly
  // (never revoked by React effects; store owns revocation!).
  const inlineUrl = sandbox ? file.url : opfsUrl;

  // Load chat-attachment URL from OPFS when cold after refresh.
  const attachmentId = file && !isSandboxPreview(file) ? file.id : null;
  useEffect(() => {
    if (!attachmentId || getFileUrl(attachmentId)) return;
    let cancelled = false;
    loadFileUrl(attachmentId)
      .then((url) => {
        if (cancelled) return;
        if (url) {
          setOpfsUrl(url);
        } else {
          setUrlError("File not found in local storage");
        }
      })
      .catch((e) => {
        if (!cancelled) setUrlError(e instanceof Error ? e.message : "Failed to load file");
      });
    return () => {
      cancelled = true;
    };
  }, [attachmentId]);

  // Ensure UTF-8 text is loaded whenever the user enters Edit mode (or copies).
  const loadEditableText = useCallback(async (): Promise<string | null> => {
    if (!file || !sandbox) return null;
    if (savedText !== null) return savedText;
    if (file.textContent !== undefined) {
      setSavedText(file.textContent);
      setDraft(file.textContent);
      return file.textContent;
    }
    setLoadingEditor(true);
    setEditorError(null);
    try {
      let text: string;
      if (file.url) {
        try {
          const isLocalBlob = file.url.startsWith("blob:") || file.url.startsWith("data:");
          const res = await fetch(file.url, isLocalBlob ? undefined : { credentials: "include" });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          text = await res.text();
        } catch {
          // Fallback: fetch fresh UTF-8 directly from the E2B sandbox.
          const client = await resolveSandboxClient(userId, conversationId);
          text = await client.readFile(file.path);
        }
      } else {
        const client = await resolveSandboxClient(userId, conversationId);
        text = await client.readFile(file.path);
      }
      setSavedText(text);
      setDraft(text);
      return text;
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Could not load file text";
      setEditorError(msg);
      return null;
    } finally {
      setLoadingEditor(false);
    }
  }, [file, sandbox, savedText, userId, conversationId]);

  useEffect(() => {
    if (mode === "edit" && savedText === null && !loadingEditor && !editorError) {
      void loadEditableText();
    }
  }, [mode, savedText, loadingEditor, editorError, loadEditableText]);

  const isDirty = savedText !== null && draft !== savedText;

  const handleSave = useCallback(async () => {
    if (!file || !sandbox || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      const client = await resolveSandboxClient(userId, conversationId);
      await client.writeFile(file.path, draft);
      const mime = file.mime_type || "text/plain;charset=utf-8";
      const nextBlob = new Blob([draft], { type: mime });
      const nextUrl = URL.createObjectURL(nextBlob);
      updateSandboxContent(file.id, draft, nextUrl, nextBlob.size);
      setSavedText(draft);
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("onyx:workspace-file-saved", { detail: { path: file.path } }),
        );
      }
      toast.success(`Saved ${file.filename}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Failed to save file";
      setSaveError(msg);
      toast.error("Save failed", { description: msg });
    } finally {
      setSaving(false);
    }
  }, [file, sandbox, saving, userId, conversationId, draft, updateSandboxContent]);

  // Cmd/Ctrl+S keyboard shortcut while in Edit mode.
  useEffect(() => {
    if (mode !== "edit") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (isDirty && !saving) void handleSave();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mode, isDirty, saving, handleSave]);

  const handleCopy = useCallback(async () => {
    if (!file) return;
    let textToCopy: string | null = null;
    if (mode === "edit" && savedText !== null) {
      textToCopy = draft;
    } else if (sandbox && file.textContent !== undefined) {
      textToCopy = file.textContent;
    } else if (inlineUrl) {
      try {
        const isLocalBlob = inlineUrl.startsWith("blob:") || inlineUrl.startsWith("data:");
        const res = await fetch(inlineUrl, isLocalBlob ? undefined : { credentials: "include" });
        if (res.ok) textToCopy = await res.text();
      } catch {
        /* ignore */
      }
    }
    if (textToCopy === null) return;
    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error("Copy failed");
    }
  }, [file, mode, savedText, draft, sandbox, inlineUrl]);

  if (!file) return null;

  const KindIcon = iconFor(kind);
  const sizeLabel = formatSize(file.size);
  const subtitle = sandbox
    ? [file.path, sizeLabel].filter(Boolean).join(" · ")
    : sizeLabel;
  const showBackToFiles = Boolean(onBackToFiles && sandbox && file.returnToPanel === "files");
  const effectiveTextContent =
    savedText !== null ? savedText : sandbox ? file.textContent : undefined;

  return (
    <div
      className="bg-card relative flex h-full min-h-0 w-full flex-col overflow-hidden"
      aria-label="File preview"
    >
      {/* Header */}
      <header className="border-border flex shrink-0 items-center gap-2 border-b px-3 py-2">
        {showBackToFiles && (
          <button
            type="button"
            onClick={onBackToFiles}
            className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs font-medium transition-colors"
            title="Back to Files"
            aria-label="Back to Files"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Files</span>
          </button>
        )}

        <span className="bg-foreground/8 text-foreground/65 flex h-7 w-7 shrink-0 items-center justify-center rounded-md">
          <KindIcon className="h-3.5 w-3.5" />
        </span>

        <div className="min-w-0 flex-1">
          <p className="text-foreground truncate text-sm font-medium" title={file.filename}>
            {file.filename}
          </p>
          {subtitle && (
            <p
              className="text-muted-foreground truncate font-mono text-[10px]"
              title={sandbox ? file.path : undefined}
            >
              {subtitle}
            </p>
          )}
        </div>

        {/* Preview / Edit switch for editable sandbox files */}
        {editable && (
          <div className="border-border bg-muted/50 inline-flex shrink-0 items-center rounded-md border p-0.5">
            <button
              type="button"
              onClick={() => setMode("preview")}
              className={cn(
                "inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] font-medium transition-colors",
                mode === "preview"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
              title="Preview"
            >
              <Eye className="h-3 w-3" />
              <span>Preview</span>
            </button>
            <button
              type="button"
              onClick={() => setMode("edit")}
              className={cn(
                "inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] font-medium transition-colors",
                mode === "edit"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
              title="Edit file"
            >
              <Pencil className="h-3 w-3" />
              <span>Edit</span>
              {isDirty && (
                <span
                  className="bg-amber-500 h-1.5 w-1.5 rounded-full"
                  aria-label="Unsaved changes"
                />
              )}
            </button>
          </div>
        )}

        {/* Copy button for text/code files */}
        {isEditablePreviewKind(kind) && (inlineUrl || effectiveTextContent !== undefined) && (
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors"
            aria-label="Copy file content"
            title="Copy content"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-emerald-500" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
          </button>
        )}

        {/* Download link */}
        {inlineUrl && (
          <a
            href={inlineUrl}
            download={file.filename}
            className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors"
            aria-label="Download file"
            title="Download"
          >
            <Download className="h-3.5 w-3.5" />
          </a>
        )}

        {/* Close */}
        <button
          type="button"
          onClick={close}
          className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors"
          aria-label="Close preview"
          title="Close"
        >
          <X className="h-4 w-4" />
        </button>
      </header>

      {/* Body */}
      {!inlineUrl && !urlError && effectiveTextContent === undefined ? (
        <div className="text-muted-foreground flex min-h-0 flex-1 items-center justify-center gap-2 text-xs">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Loading file…
        </div>
      ) : urlError && effectiveTextContent === undefined ? (
        <div className="text-destructive/80 flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs">
          <p>Couldn&apos;t load file</p>
          <p className="text-muted-foreground font-mono text-[10px] tracking-wider uppercase">
            {urlError}
          </p>
          <p className="text-muted-foreground/80 mt-2 max-w-[280px] leading-relaxed">
            The file may have been uploaded in a different browser session. Files are stored locally
            (OPFS) and don&apos;t sync across devices.
          </p>
        </div>
      ) : mode === "edit" && editable ? (
        <div className="flex min-h-0 flex-1 flex-col">
          {/* Edit toolbar */}
          <div className="border-border bg-muted/30 flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5 text-[11px]">
            <div className="text-muted-foreground flex min-w-0 items-center gap-2">
              <span className="font-mono">
                {draft.split("\n").length.toLocaleString()} lines
              </span>
              {isDirty ? (
                <span className="inline-flex items-center gap-1 font-medium text-amber-600 dark:text-amber-400">
                  <span className="h-1.5 w-1.5 rounded-full bg-current" />
                  Unsaved
                </span>
              ) : (
                <span className="text-emerald-600 dark:text-emerald-400">Saved</span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={!isDirty || saving}
                onClick={() => {
                  if (savedText !== null) setDraft(savedText);
                  setSaveError(null);
                }}
                className="border-border text-muted-foreground hover:bg-accent hover:text-foreground inline-flex h-6 items-center gap-1 rounded border px-2 text-[11px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-40"
                title="Revert unsaved changes"
              >
                <RotateCcw className="h-3 w-3" />
                Revert
              </button>
              <button
                type="button"
                disabled={!isDirty || saving}
                onClick={() => void handleSave()}
                className="bg-primary text-primary-foreground inline-flex h-6 items-center gap-1 rounded px-2.5 text-[11px] font-medium transition-opacity hover:opacity-90 disabled:pointer-events-none disabled:opacity-40"
                title="Save changes (Ctrl/Cmd+S)"
              >
                {saving ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Save className="h-3 w-3" />
                )}
                Save
              </button>
            </div>
          </div>

          {saveError && (
            <div className="border-destructive/30 bg-destructive/10 text-destructive shrink-0 border-b px-3 py-1.5 text-xs">
              Save failed: {saveError}
            </div>
          )}

          {loadingEditor ? (
            <div className="text-muted-foreground flex min-h-0 flex-1 items-center justify-center gap-2 text-xs">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Loading editor…
            </div>
          ) : editorError ? (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs">
              <p className="text-destructive">Couldn&apos;t open editor</p>
              <p className="text-muted-foreground font-mono text-[11px]">{editorError}</p>
              <button
                type="button"
                onClick={() => {
                  setEditorError(null);
                  void loadEditableText();
                }}
                className="border-border hover:bg-accent mt-1 rounded-md border px-3 py-1 text-xs font-medium"
              >
                Retry
              </button>
            </div>
          ) : (
            <textarea
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                if (saveError) setSaveError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Tab") {
                  e.preventDefault();
                  const el = e.currentTarget;
                  const start = el.selectionStart;
                  const end = el.selectionEnd;
                  const next = draft.slice(0, start) + "  " + draft.slice(end);
                  setDraft(next);
                  requestAnimationFrame(() => {
                    el.selectionStart = el.selectionEnd = start + 2;
                  });
                }
              }}
              spellCheck={false}
              aria-label={`Edit ${file.filename}`}
              className="bg-background text-foreground scrollbar-thin min-h-0 w-full flex-1 resize-none border-0 p-3.5 font-mono text-xs leading-relaxed outline-none"
            />
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <FilePreviewCard
            kind={kind}
            url={inlineUrl}
            downloadUrl={inlineUrl}
            filename={file.filename}
            ext={ext}
            content={effectiveTextContent}
          />
        </div>
      )}
    </div>
  );
}
