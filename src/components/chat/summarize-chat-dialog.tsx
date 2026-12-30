"use client";

/**
 * "Summarize This Chat" dialog — manual, on-demand, READ-ONLY summary of a
 * conversation (2026-12-30 user directive).
 *
 *   • Uses the CURRENTLY SELECTED provider/model/API key/Base URL (the same
 *     resolution chain as a chat turn — see lib/agent/summarize-chat.ts).
 *   • Renders the eight required sections and supports Copy / Regenerate /
 *     Save-as-Markdown.
 *   • Oversized chats are summarized in segments (progress shown live).
 *   • NEVER modifies the original conversation — this dialog performs zero
 *     writes; closing it leaves the chat exactly as it was.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { Download, Loader2, RefreshCw, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useAuthStore } from "@/stores";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { getErrorMessage } from "@/lib/utils";
import {
  summarizeChat,
  type SummarizeChatResult,
  type SummarizeProgressEvent,
} from "@/lib/agent/summarize-chat";

interface SummarizeChatDialogProps {
  conversationId: string;
  conversationTitle: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function sanitizeFileName(name: string): string {
  const base = name.trim().replace(/[^\w\s.-]/g, "").replace(/\s+/g, "-").slice(0, 60);
  return base || "chat";
}

export function SummarizeChatDialog({
  conversationId,
  conversationTitle,
  open,
  onOpenChange,
}: SummarizeChatDialogProps) {
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<SummarizeChatResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<SummarizeProgressEvent | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const { copy, copied } = useCopyToClipboard();

  const run = useCallback(async () => {
    if (!userId) {
      setError("You must be signed in to summarize a chat.");
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setError(null);
    setProgress(null);
    setResult(null);
    try {
      const res = await summarizeChat({
        userId,
        conversationId,
        title: conversationTitle,
        signal: controller.signal,
        onProgress: (ev) => setProgress(ev),
      });
      setResult(res);
    } catch (err) {
      if (controller.signal.aborted) return; // user cancelled — stay quiet
      setError(getErrorMessage(err) || "Failed to summarize this chat.");
    } finally {
      setRunning(false);
    }
  }, [userId, conversationId, conversationTitle]);

  // Auto-start when opened (and reset any previous state).
  useEffect(() => {
    if (open) void run();
    return () => {
      abortRef.current?.abort();
    };
  }, [open, run]);

  const handleCopy = async () => {
    if (!result) return;
    const ok = await copy(result.summary);
    if (ok) toast.success("Summary copied to clipboard");
    else toast.error("Could not copy — your browser blocked clipboard access");
  };

  const handleSave = () => {
    if (!result) return;
    const stamp = new Date().toISOString().slice(0, 10);
    const blob = new Blob([`# Summary — ${conversationTitle}\n\n${result.summary}\n`], {
      type: "text/markdown;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${sanitizeFileName(conversationTitle)}-summary-${stamp}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    toast.success("Summary saved as Markdown");
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Sparkles className="size-4 text-primary" aria-hidden />
            Summarize This Chat
          </DialogTitle>
          <DialogDescription>
            An on-demand handoff summary of “{conversationTitle}”. Generated with
            your current provider — the conversation itself is never modified.
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="min-h-0 flex-1 overflow-y-auto">
          {running && (
            <div className="flex flex-col items-center justify-center gap-3 py-10 text-sm">
              <Loader2 className="text-primary size-6 animate-spin" aria-hidden />
              <p className="text-foreground font-medium">Summarizing…</p>
              <p className="text-muted-foreground text-xs">
                {progress?.stage ?? "Preparing…"}
              </p>
              {progress?.fraction != null && (
                <div className="bg-accent relative h-1.5 w-full max-w-xs overflow-hidden rounded-full">
                  <div
                    className="bg-primary h-full rounded-full transition-all"
                    style={{ width: `${Math.round(progress.fraction * 100)}%` }}
                  />
                </div>
              )}
              <p className="text-muted-foreground/70 max-w-xs text-center text-[11px]">
                Uses your selected provider — long chats are summarized in
                segments.
              </p>
            </div>
          )}

          {!running && error && (
            <div className="space-y-3 py-8">
              <p className="text-destructive text-sm">{error}</p>
              <Button type="button" variant="outline" size="sm" className="gap-2" onClick={() => void run()}>
                <RefreshCw className="size-4" aria-hidden />
                Try again
              </Button>
            </div>
          )}

          {!running && result && (
            <div className="space-y-4">
              <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                <span>
                  Generated by <span className="text-foreground font-medium">{result.providerLabel}</span>
                </span>
                <span aria-hidden>·</span>
                <span>
                  {result.segments > 1
                    ? `${result.segments} segments summarized`
                    : "single pass"}
                </span>
                {result.anonymous && (
                  <span className="bg-accent rounded-full px-2 py-0.5">anonymous free tier</span>
                )}
              </div>
              <pre className="bg-accent/40 max-h-[45vh] overflow-auto rounded-lg p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap">
                {result.summary}
              </pre>
            </div>
          )}
        </DialogBody>

        <DialogFooter className="flex-row flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="gap-2"
            disabled={running}
            onClick={() => void run()}
          >
            <RefreshCw className="size-4" aria-hidden />
            {result ? "Regenerate" : "Start"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="gap-2"
            disabled={!result}
            onClick={() => void handleCopy()}
          >
            {copied ? "Copied" : "Copy"}
          </Button>
          <Button
            type="button"
            size="sm"
            className="gap-2"
            disabled={!result}
            onClick={handleSave}
          >
            <Download className="size-4" aria-hidden />
            Save as Markdown
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
