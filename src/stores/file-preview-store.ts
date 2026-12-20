"use client";

import { create } from "zustand";
import type { ChatMessageFile } from "@/types";

/**
 * A workspace (sandbox) file opened for preview/editing — the caller mints
 * the blob URL (E2BClient.readFileBytes → URL.createObjectURL) because sandbox
 * files have no OPFS/chat_files registry entry.
 *
 * URL LIFECYCLE: Revocation is owned by this store (NOT by a React useEffect
 * cleanup!) so React 19 StrictMode double-mounts and layout transitions never
 * revoke an active blob URL out from under the preview/editor viewers.
 */
export interface SandboxPreviewFile {
  kind: "sandbox";
  /** Stable-per-open id (remount keying for the panel content). */
  id: string;
  filename: string;
  /** The workspace-relative path the bytes came from. */
  path: string;
  /** The conversation whose workspace the file came from — Save/Edit and
   *  re-reads target THIS sandbox even after the user switches chats
   *  (audit fix 2026-12-20: the panel used the LIVE conversation id, so a
   *  preview left open across a chat switch wrote the draft into the
   *  WRONG conversation's sandbox at the same path). Absent → the live
   *  conversation (legacy records). */
  conversationId?: string | null;
  /** The minted blob: URL — used directly, never routed through OPFS. */
  url: string;
  size?: number;
  mime_type?: string | null;
  /** Pre-decoded UTF-8 text (avoids re-fetching blob: URLs and updates instantly on save). */
  textContent?: string;
  /** Open directly into Preview or Edit mode. */
  initialMode?: "preview" | "edit";
  /** When opened from the Files right sidebar, offer a "← Files" return button. */
  returnToPanel?: "files" | null;
}

/** Anything the preview panel can show. */
export type PreviewFile = ChatMessageFile | SandboxPreviewFile;

interface FilePreviewState {
  /** Currently-opened file metadata. null = panel closed. */
  file: PreviewFile | null;
  open: (file: ChatMessageFile) => void;
  openSandbox: (file: SandboxPreviewFile) => void;
  updateSandboxContent: (id: string, nextText: string, nextBlobUrl: string, nextSize?: number) => void;
  close: () => void;
}

/** Type guard: a workspace-sourced preview (direct blob URL). */
export function isSandboxPreview(f: PreviewFile | null): f is SandboxPreviewFile {
  return !!f && (f as { kind?: unknown }).kind === "sandbox";
}

function revokeIfSandbox(prev: PreviewFile | null, nextUrl?: string | null) {
  if (!isSandboxPreview(prev)) return;
  if (!prev.url || prev.url === nextUrl) return;
  if (!prev.url.startsWith("blob:")) return;
  try {
    URL.revokeObjectURL(prev.url);
  } catch {
    /* already revoked */
  }
}

export const useFilePreviewStore = create<FilePreviewState>((set, get) => ({
  file: null,
  open: (file) => {
    revokeIfSandbox(get().file, null);
    set({ file });
  },
  openSandbox: (file) => {
    revokeIfSandbox(get().file, file.url);
    set({ file });
  },
  updateSandboxContent: (id, nextText, nextBlobUrl, nextSize) => {
    const prev = get().file;
    if (!isSandboxPreview(prev) || prev.id !== id) {
      if (nextBlobUrl.startsWith("blob:")) {
        try { URL.revokeObjectURL(nextBlobUrl); } catch { /* ignore */ }
      }
      return;
    }
    revokeIfSandbox(prev, nextBlobUrl);
    set({
      file: {
        ...prev,
        url: nextBlobUrl,
        textContent: nextText,
        size: nextSize ?? new TextEncoder().encode(nextText).byteLength,
      },
    });
  },
  close: () => {
    revokeIfSandbox(get().file, null);
    set({ file: null });
  },
}));
