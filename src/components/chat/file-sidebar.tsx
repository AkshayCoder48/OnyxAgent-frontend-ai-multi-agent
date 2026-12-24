"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  Folder,
  FolderPlus,
  Download,
  Eye,
  MoreVertical,
  Pencil,
  Trash2,
  RefreshCw,
  ChevronRight,
  Home,
  History,
  Loader2,
  Search,
  ServerOff,
  Upload,
  HardDriveDownload,
  CloudUpload,
  FileText,
  FileCode,
  FileImage,
  FileSpreadsheet,
  FileArchive,
  FileType,
  File as FileIcon,
  Music,
  Video,
  X,
  AlertTriangle,
  CheckCircle2,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useMobilePanelClose } from "@/components/chat/docked-panel";
import Link from "next/link";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { useAuth } from "@/hooks";
import { useAppLocale } from "@/hooks/use-app-locale";
import { getE2BClient, E2BClient, type E2BFile } from "@/lib/workspace/client";
import { settingsService } from "@/lib/services";
import { uploadFile } from "@/lib/file-api";
import { useConversationStore, useFilePreviewStore } from "@/stores";
import { extOf, isEditablePreviewKind, previewKind } from "./file-preview-card";
import {
  listUploads,
  deleteUpload,
  readUploadBytes,
  mirrorUploadToSandbox,
  UPLOADS_CHANGED_EVENT,
  type UploadedFileRecord,
} from "@/lib/uploads/registry";
import { CheckpointsPanel } from "@/components/chat/checkpoints-panel";
import { useWorkspaceLock } from "@/lib/hf/workspace-lock";
import {
  pushWorkspaceSnapshot,
  retrieveWorkspaceSnapshot,
  recordRestoreEvent,
  type StageEvent,
} from "@/lib/hf/workspace-snapshots";
import { resolveHfWorkspace } from "@/lib/hf/workspace-creds";
import { markPersistedClean } from "@/lib/hf/auto-persist";
import { getPersistStatus, subscribePersistStatus, setPersistStatus, type PersistStatus } from "@/lib/hf/persist-status";
import { withWorkspaceLease, WORKSPACE_LOCKED_MESSAGE } from "@/lib/hf/workspace-lease";

interface WorkspaceEntry {
  name: string;
  type: "file" | "dir";
  size: number;
}

interface WorkspaceListing {
  path: string;
  absolute: string;
  parent: string | null;
  entries: WorkspaceEntry[];
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  // GB tier (2026-12-21 bug-hunt): a 2 GB workspace file used to render
  // "2048.0 MB".
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function MobileFilesCloseButton() {
  const closeMobilePanel = useMobilePanelClose();
  if (!closeMobilePanel) return null;
  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      onClick={closeMobilePanel}
      className="text-muted-foreground hover:text-foreground h-8 w-8 p-0 md:hidden"
      title="Close Files"
      aria-label="Close Files"
    >
      <X className="h-4 w-4" />
    </Button>
  );
}

function fileExtension(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx > 0 ? name.slice(idx + 1).toLowerCase() : "";
}

const EXT_ICONS: Record<string, LucideIcon> = {
  md: FileText,
  txt: FileText,
  rtf: FileText,
  py: FileCode,
  js: FileCode,
  ts: FileCode,
  tsx: FileCode,
  jsx: FileCode,
  json: FileCode,
  html: FileCode,
  css: FileCode,
  yaml: FileCode,
  yml: FileCode,
  sh: FileCode,
  sql: FileCode,
  xml: FileCode,
  csv: FileSpreadsheet,
  xls: FileSpreadsheet,
  xlsx: FileSpreadsheet,
  tsv: FileSpreadsheet,
  png: FileImage,
  jpg: FileImage,
  jpeg: FileImage,
  gif: FileImage,
  svg: FileImage,
  webp: FileImage,
  bmp: FileImage,
  ico: FileImage,
  pdf: FileType,
  doc: FileType,
  docx: FileType,
  zip: FileArchive,
  tar: FileArchive,
  gz: FileArchive,
  rar: FileArchive,
  "7z": FileArchive,
  mp3: Music,
  wav: Music,
  mp4: Video,
  mov: Video,
  avi: Video,
  mkv: Video,
};

/** Color per file extension for the SVG icon — matches the FileCard badge colors. */
const FILE_ICON_COLORS: Record<string, string> = {
  // Code → blue
  py: "text-blue-500", js: "text-blue-500", ts: "text-blue-500", tsx: "text-blue-500",
  jsx: "text-blue-500", json: "text-blue-500", html: "text-blue-500", css: "text-blue-500",
  yaml: "text-blue-500", yml: "text-blue-500", sh: "text-blue-500", sql: "text-blue-500",
  xml: "text-blue-500",
  // Spreadsheets → green
  csv: "text-emerald-500", xls: "text-emerald-500", xlsx: "text-emerald-500", tsv: "text-emerald-500",
  // Images → the active brand color (theme-aware, follows Appearance)
  png: "text-primary", jpg: "text-primary", jpeg: "text-primary", gif: "text-primary",
  svg: "text-primary", webp: "text-primary", bmp: "text-primary", ico: "text-primary",
  // Documents → red
  pdf: "text-rose-500", doc: "text-rose-500", docx: "text-rose-500",
  // Archives → amber
  zip: "text-amber-500", tar: "text-amber-500", gz: "text-amber-500", rar: "text-amber-500",
  "7z": "text-amber-500",
  // Media → teal
  mp3: "text-teal-500", wav: "text-teal-500", mp4: "text-teal-500", mov: "text-teal-500",
  avi: "text-teal-500", mkv: "text-teal-500",
};

/** Compute the parent path for breadcrumb navigation. "." is the root. */
function parentOf(path: string): string | null {
  if (path === "." || !path) return null;
  const parts = path.split("/").filter(Boolean);
  if (parts.length <= 1) return ".";
  return parts.slice(0, -1).join("/");
}

function e2bFilesToListing(path: string, files: E2BFile[]): WorkspaceListing {
  const entries: WorkspaceEntry[] = files
    .map((f) => {
      // Extract the name from the path (the API doesn't return a separate name field).
      const name = f.path.split("/").filter(Boolean).pop() ?? f.path;
      // The E2B API returns type as "directory" or "file". Treat anything that
      // isn't exactly "file" as a directory (defensive — handles "FILE_TYPE_DIRECTORY"
      // and other enum variants that might slip through).
      const isDir = f.type !== "file";
      return {
        name,
        type: (isDir ? "dir" : "file") as "file" | "dir",
        size: f.size ?? 0,
      };
    })
    // Root dotfiles (.cache, .onyx, .bashrc, …) are sandbox plumbing, not
    // user content — keep them out of the listing ("uploads" is not a
    // dotfile and stays visible).
    .filter((e) => !e.name.startsWith("."));
  // Stable order: dirs first, then files, alphabetical within each group.
  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return {
    path,
    absolute: path,
    parent: parentOf(path),
    entries,
  };
}

export function FileSidebar({ onRefreshKey }: { onRefreshKey?: string }) {
  const { user } = useAuth();
  const locale = useAppLocale();
  const [client, setClient] = useState<E2BClient | null>(null);
  const [clientLoaded, setClientLoaded] = useState(false);
  const [listing, setListing] = useState<WorkspaceListing | null>(null);
  const [listingError, setListingError] = useState<string | null>(null);
  const [currentPath, setCurrentPath] = useState(".");
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  // Bump on every "workspace might have changed" signal so the listing
  // re-fetches. Driven by both the parent's `onRefreshKey` prop and the
  // local WS-listener below.
  const [refreshTick, setRefreshTick] = useState(0);
  // New-folder inline creation (header button → inline input row).
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [creatingFolderBusy, setCreatingFolderBusy] = useState(false);
  // The active conversation — in "separate" sandbox mode the workspace is
  // PER-CHAT, so the sidebar must target the same sandbox the agent's tools
  // use (chatSandboxForCtx): conversationId when separate, shared otherwise.
  const conversationId = useConversationStore((s) => s.currentConversationId);

  // AUDIT FIX: reset the navigation + listing when the conversation
  // switches — in "separate" sandbox mode each chat has its OWN workspace,
  // so the previous chat's currentPath (e.g. "projects/site") usually
  // doesn't exist there: the old behavior kept rendering the stale
  // listing and then errored "Failed to load files" fetching the dead
  // path. The reset mirrors what the client-resolution effect re-reads.
  const prevConversationRef = useRef(conversationId);
  useEffect(() => {
    if (prevConversationRef.current !== conversationId) {
      prevConversationRef.current = conversationId;
      setCurrentPath(".");
      setListing(null);
      setLoading(true);
    }
  }, [conversationId]);

  // ── AI-WORKING LOCK (Workspace Persistence PRD §7 + MASTER PRD Part 10) ─
  // While any GENUINELY ACTIVE execution lane holds the workspace lock
  // (foreground run, freshly-heartbeated detached run), all user-initiated
  // workspace MUTATIONS are disabled — a restore/delete racing the agent
  // would corrupt its work. Browsing stays available. STALE lanes (a run
  // that finished while the browser was closed, a leaked execution
  // record) no longer lock the filesystem — the lock derivation carries
  // ownership + a lease (see lib/hf/workspace-lock.ts).
  const workspaceLock = useWorkspaceLock();
  const aiWorking = workspaceLock?.status === "active";

  // ── CHECKPOINTS VIEW + PUSH/RETRIEVE OPS (PRD §2, §6) ─────────────────
  type SidebarView = "files" | "checkpoints";
  const [sidebarView, setSidebarView] = useState<SidebarView>("files");
  const [pushStage, setPushStage] = useState<string | null>(null);
  const [retrieveStage, setRetrieveStage] = useState<string | null>(null);

  // ── AUTO-SAVE STATUS LINE (2026-12-22 "AI not pushing workspace" fix) ──
  // The last persistence outcome of the auto lane, live. A failure is
  // AMBER + actionable (the push button retries); a success is a quiet
  // green confirmation with the snapshot id.
  const [autoSave, setAutoSave] = useState<PersistStatus | null>(() => getPersistStatus("auto"));
  useEffect(
    () =>
      subscribePersistStatus((s) => {
        if (s?.lane === "auto") setAutoSave(s);
      }),
    [],
  );

  // ── PERSISTENT UPLOADS (File Persistence PRD §4) ─────────────────────
  // The Uploads section is backed by the canonical uploads registry
  // (chat_files + OPFS bytes) — NOT a virtual UI list. It survives refresh,
  // navigation and app restarts, and works with or without a sandbox key.
  const [uploads, setUploads] = useState<UploadedFileRecord[]>([]);
  const [uploadsLoading, setUploadsLoading] = useState(true);

  const fetchUploads = useCallback(async () => {
    const uid = user?.id;
    if (!uid) {
      setUploads([]);
      setUploadsLoading(false);
      return;
    }
    try {
      setUploads(await listUploads(uid));
    } catch (e) {
      console.warn("[file-sidebar] Failed to load uploads:", e);
    } finally {
      setUploadsLoading(false);
    }
  }, [user?.id]);

  // Registry changes (upload added here, in chat, or a deletion anywhere)
  // refresh the section — the folder always reflects persistent state.
  useEffect(() => {
    void fetchUploads();
    const handler = () => void fetchUploads();
    window.addEventListener(UPLOADS_CHANGED_EVENT, handler);
    return () => window.removeEventListener(UPLOADS_CHANGED_EVENT, handler);
  }, [fetchUploads]);

  // Resolve the E2B sandbox client from the user's stored API key. All file
  // operations (list, read, write, delete) go through E2B now — OPFS is no
  // longer used for the workspace. Paths in the sidebar are relative to
  // `/home/user` (the sandbox workspace root), which is exactly what the
  // E2B client expects.
  //
  // MODE-AWARE targeting (2026-11-05): the agent's file tools resolve their
  // sandbox through chatSandboxForCtx — in "separate" mode that is a
  // PER-CONVERSATION sandbox, and this sidebar used to hardcode the shared
  // one, showing a DIFFERENT (stale) workspace than the agent was mutating.
  // Mirror the tool resolution: getSandboxMode + the active conversation id.
  useEffect(() => {
    let cancelled = false;
    if (!user?.id) {
      setClientLoaded(false);
      setClient(null);
      return;
    }
    (async () => {
      try {
        const apiKey = await settingsService.getDecryptedSandboxKey(user.id);
        if (cancelled) return;
        if (apiKey) {
          const mode = await settingsService.getSandboxMode(user.id);
          if (cancelled) return;
          setClient(
            getE2BClient(apiKey, mode === "separate" ? conversationId : null, mode),
          );
        } else {
          setClient(null);
        }
      } catch {
        if (!cancelled) setClient(null);
      } finally {
        if (!cancelled) setClientLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user?.id, conversationId]);

  // Monotonic listing ticket — quick folder navigations (click in, click
  // ".." back) and refresh ticks can overlap a slow sandbox listFiles; the
  // LAST request must win, or a stale response paints the previous folder
  // under the new breadcrumb.
  const listingReqIdRef = useRef(0);
  const fetchListing = useCallback(
    async (path: string) => {
      const reqId = ++listingReqIdRef.current;
      setLoading(true);
      try {
        if (!client) {
          setListing(null);
        setListingError(null);
          return;
        }
        // E2B sandbox mode — paths are relative to /home/user.
        const files = await client.listFiles(path);
        if (reqId !== listingReqIdRef.current) return; // superseded — drop
        setListing(e2bFilesToListing(path, files));
        setListingError(null);
      } catch (e) {
        if (reqId !== listingReqIdRef.current) return; // superseded — drop
        console.warn("[file-sidebar] Failed to load files:", e);
        // (2026-12-21 bug-hunt) A failed listing (sandbox timeout, paused
        // sandbox, network) used to render the EMPTY-WORKSPACE copy —
        // users reasonably concluded their workspace was wiped. Keep the
        // error visible with a retry instead.
        setListing(null);
        setListingError(e instanceof Error ? e.message : "Couldn't load the workspace");
      } finally {
        if (reqId === listingReqIdRef.current) setLoading(false);
      }
    },
    [client],
  );

  // ── PUSH / RETRIEVE HANDLERS (Workspace Persistence PRD §2) ───────────
  // Both run through the workspace lease: refused while the AI is working
  // or another filesystem operation is in flight (PRD §7).
  const handlePushWorkspace = useCallback(async () => {
    if (!client || !user?.id || pushStage) return;
    setPushStage("Checking workspace…");
    try {
      await withWorkspaceLease("push-workspace", async () => {
        const hf = await resolveHfWorkspace(user.id);
        if (!hf) {
          throw new Error(
            "No Hugging Face token configured — add one in Settings → API Keys → Hugging Face. Snapshots are stored in your own private HF dataset repo.",
          );
        }
        const result = await pushWorkspaceSnapshot({
          e2b: client,
          hf: hf.hf,
          source: "manual",
          onStage: (ev: StageEvent) => setPushStage(ev.detail),
        });
        const manualOk = result.ok && (result.status === "success" || result.status === "already_up_to_date");
        setPersistStatus({
          at: Date.now(), lane: "manual", ok: manualOk, status: result.status,
          detail: result.errors[0]?.message, filesChanged: result.filesChanged,
          snapshotId: result.snapshotId,
        });
        if (result.status === "already_up_to_date") {
          toast.success("Workspace already up to date", {
            description: `The active snapshot (gen ${result.generation ?? "?"}) already matches the workspace — no duplicate created.`,
          });
        } else if (result.ok) {
          markPersistedClean();
          toast.success("Workspace saved", {
            description: `Snapshot ${result.snapshotId} · ${result.filesChanged} changed, ${result.filesUnchanged} reused · ${result.blobsUploaded} blob(s) uploaded, ${result.blobsVerified} verified · activated.`,
          });
        } else {
          throw new Error(result.errors[0]?.message ?? "push failed");
        }
      });
    } catch (e) {
      if (e instanceof Error && e.name === "WorkspaceLeaseError") {
        toast.error("Push blocked", { description: e.message });
      } else {
        toast.error("Push failed", { description: e instanceof Error ? e.message : "Unknown error" });
      }
    } finally {
      setPushStage(null);
    }
  }, [client, user?.id, pushStage]);

  const handleRetrieveWorkspace = useCallback(async () => {
    if (!client || !user?.id || retrieveStage) return;
    setRetrieveStage("Finding latest snapshot…");
    try {
      await withWorkspaceLease("retrieve-workspace", async () => {
        const hf = await resolveHfWorkspace(user.id);
        if (!hf) {
          throw new Error(
            "No Hugging Face token configured — add one in Settings → API Keys → Hugging Face.",
          );
        }
        const result = await retrieveWorkspaceSnapshot({
          e2b: client,
          hf: hf.hf,
          onStage: (ev: StageEvent) => setRetrieveStage(ev.detail),
        });
        if (result.ok) {
          if (result.status === "already_up_to_date") {
            toast.success("Workspace already up to date", {
              description: `The local workspace already matches snapshot ${result.snapshotId}.`,
            });
          } else {
            await recordRestoreEvent(hf.hf, result.snapshotId ?? "", result.generation ?? 0).catch(() => undefined);
            const { bumpWorkspaceVersion } = await import("@/lib/tools/workspace-snapshot");
            bumpWorkspaceVersion("files");
            markPersistedClean();
            toast.success("Workspace retrieved", {
              description: `${result.filesDownloaded} downloaded, ${result.filesReused} reused, ${result.filesDeleted} removed — ${result.filesVerified}/${result.filesTotal} files verified.`,
            });
            await fetchListing(currentPath).catch(() => undefined);
            setRefreshTick((t) => t + 1);
          }
        } else {
          throw new Error(result.errors[0]?.message ?? "retrieve failed");
        }
      });
    } catch (e) {
      if (e instanceof Error && e.name === "WorkspaceLeaseError") {
        toast.error("Retrieve blocked", { description: e.message });
      } else {
        toast.error("Retrieve failed", { description: e instanceof Error ? e.message : "Unknown error" });
      }
    } finally {
      setRetrieveStage(null);
    }
  }, [client, user?.id, retrieveStage, currentPath, fetchListing]);

  // Auto-refresh when the agent completes a workspace-mutating tool call
  // (create_file / write_file / delete_file / run_terminal / etc.). The
  // chat-container's WS hook fires a window event for every tool_result;
  // we filter here to the names that actually change the workspace.
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ tool_name: string }>).detail;
      const name = detail?.tool_name ?? "";
      if (
        [
          "create_file", "write_file", "edit_file", "delete_file",
          "create_folder", "delete_folder", "run_terminal", "send_file",
          "send_folder", "upload", "push_workspace", "retrieve_workspace",
        ].includes(name)
      ) {
        setRefreshTick((t) => t + 1);
      }
    };
    const onSaved = () => setRefreshTick((t) => t + 1);
    window.addEventListener("tool_result", handler as EventListener);
    window.addEventListener("onyx:workspace-file-saved", onSaved);
    return () => {
      window.removeEventListener("tool_result", handler as EventListener);
      window.removeEventListener("onyx:workspace-file-saved", onSaved);
    };
  }, []);

  // Fetch only when (a) a E2B client is available, (b) the path changes,
  // or (c) a workspace-mutating tool call signals a refresh. When client
  // is null we intentionally skip the fetch — calling listFiles() with no
  // API key is what produces the "failed to fetch" toast spam.
  useEffect(() => {
    if (client) void fetchListing(currentPath);
    else if (clientLoaded) setLoading(false);
  }, [currentPath, fetchListing, onRefreshKey, refreshTick, client, clientLoaded]);

  const navigateTo = (path: string) => {
    setCurrentPath(path);
    setSearch("");
  };

  const saveBlob = (blob: Blob, name: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleDownloadFile = async (entry: WorkspaceEntry) => {
    if (entry.type !== "file") return;
    if (!client) return;
    const fullPath = currentPath === "." ? entry.name : `${currentPath}/${entry.name}`;
    try {
      // ONE streamed binary request (GET ?download=1) — no base64 JSON, no
      // atob per-byte decode loop, no serverless body-limit failures on
      // large files (the old read_file path).
      const blob = await client.downloadBlob(fullPath, false);
      saveBlob(blob, entry.name);
    } catch (e) {
      toast.error("Download failed", {
        description: e instanceof Error ? e.message : "Unknown error",
      });
    }
  };

  const handleDownloadFolder = async (entry: WorkspaceEntry) => {
    if (entry.type !== "dir") return;
    if (!client) return;
    const fullPath = currentPath === "." ? entry.name : `${currentPath}/${entry.name}`;
    try {
      // SERVER-SIDE ARCHIVE (the broken folder-download fix, 2026-12-09):
      // the zip builds INSIDE the sandbox (native zip, tar.gz fallback) and
      // streams back as ONE binary response. The old implementation walked
      // the tree with per-directory listFiles + PER-FILE HTTP reads
      // (base64-in-JSON — a waterfall of round-trips that failed on large
      // files and swallowed every error into a bogus "Folder is empty"
      // toast) and then zipped synchronously on the MAIN THREAD — a
      // multi-second freeze of every animation, modal and button while big
      // workspaces zipped. Nested structure, empty dirs and special
      // characters in names are now preserved by the archiver itself.
      const blob = await client.downloadBlob(fullPath, true);
      const name = blob.type === "application/gzip"
        ? `${entry.name}.tar.gz`
        : `${entry.name}.zip`;
      saveBlob(blob, name);
    } catch (e) {
      toast.error("Download failed", {
        description: e instanceof Error ? e.message : "Unknown error",
      });
    }
  };

  // ── PREVIEW (Workspace File Manager, 2026-11-05) ─────────────────────
  // Click a workspace file → its bytes stream into the SAME preview panel
  // chat attachments use (file-preview-panel), via a freshly-minted blob
  // URL. No OPFS detour: sandbox files have no chat_files registry entry.
  const openPreview = useFilePreviewStore((s) => s.openSandbox);
  const [previewingPath, setPreviewingPath] = useState<string | null>(null);

  const handlePreviewFile = async (
    entry: WorkspaceEntry,
    initialMode: "preview" | "edit" = "preview",
  ) => {
    if (entry.type !== "file" || !client) return;
    const fullPath = currentPath === "." ? entry.name : `${currentPath}/${entry.name}`;
    setPreviewingPath(fullPath);
    try {
      const blob = await client.readFileBytes(fullPath);
      if (!blob) {
        toast.error("Preview failed", { description: "The file could not be read from the sandbox." });
        return;
      }
      const ext = extOf(entry.name);
      const kind = previewKind(blob.type || undefined, ext);
      let textContent: string | undefined;
      if (isEditablePreviewKind(kind) && blob.size <= 5 * 1024 * 1024) {
        try {
          textContent = await blob.text();
        } catch {
          textContent = undefined;
        }
      }
      const url = URL.createObjectURL(blob);
      openPreview({
        kind: "sandbox",
        id: `sbx:${fullPath}:${Date.now()}`,
        filename: entry.name,
        path: fullPath,
        // AUDIT FIX: stamp the origin conversation so Save/Edit targets
        // THIS chat's sandbox even if the user switches chats mid-preview.
        conversationId,
        url,
        size: entry.size || blob.size,
        mime_type: blob.type || null,
        textContent,
        initialMode,
        returnToPanel: "files",
      });
    } catch (e) {
      toast.error("Preview failed", {
        description: e instanceof Error ? e.message : "Unknown error",
      });
    } finally {
      setPreviewingPath(null);
    }
  };

  // ── NEW FOLDER ──────────────────────────────────────────────────────
  const handleCreateFolder = async () => {
    const name = newFolderName.trim();
    if (!client || !name) return;
    if (aiWorking) {
      toast.error("Create blocked", { description: WORKSPACE_LOCKED_MESSAGE });
      return;
    }
    setCreatingFolderBusy(true);
    const fullPath = currentPath === "." ? name : `${currentPath}/${name}`;
    // OPTIMISTIC (2026-11-14 directive — instant UI, background work): the
    // folder appears in the list immediately; the E2B mkdir runs behind it;
    // on failure the entry is removed again.
    setListing((prev) =>
      prev && !prev.entries.some((e) => e.name === name)
        ? { ...prev, entries: [{ name, type: "dir", size: 0 }, ...prev.entries] }
        : prev,
    );
    try {
      await client.createFolder(fullPath);
      toast.success(`Created folder: ${name}`);
      setCreatingFolder(false);
      setNewFolderName("");
      fetchListing(currentPath);
    } catch (e) {
      setListing((prev) =>
        prev ? { ...prev, entries: prev.entries.filter((e) => e.name !== name) } : prev,
      );
      toast.error("Create folder failed", {
        description: e instanceof Error ? e.message : "Unknown error",
      });
    } finally {
      setCreatingFolderBusy(false);
    }
  };

  const entries = listing?.entries || [];
  const searchLower = search.toLowerCase();
  const filtered = search
    ? entries.filter((e) => e.name.toLowerCase().includes(searchLower))
    : entries;
  const filteredUploads = search
    ? uploads.filter((u) => u.filename.toLowerCase().includes(searchLower))
    : uploads;
  const dirs = filtered.filter((e) => e.type === "dir");
  const files = filtered.filter((e) => e.type === "file");

  // No sandbox: show an empty state instead of erroring on every keystroke.
  const noSandbox = clientLoaded && !client;

  // File upload from the sidebar — opens the native file selector, then
  // runs the CANONICAL upload flow (OPFS persist + verify + registry
  // record) and mirrors into the E2B sandbox when a key exists. This is the
  // exact same pipeline chat attachments use — one identity everywhere.
  const sidebarFileInputRef = useRef<HTMLInputElement>(null);
  const [uploadingToSidebar, setUploadingToSidebar] = useState(false);

  const handleSidebarUpload = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileInput = e.target;
    const files = fileInput.files;
    if (!files || files.length === 0) return;
    // Convert to array BEFORE clearing the input — some browsers nullify
    // the FileList reference when value is set to "".
    const fileArray = Array.from(files);
    fileInput.value = "";
    if (!user) {
      console.error("[file-sidebar] Upload aborted: no authenticated user");
      return;
    }

    setUploadingToSidebar(true);
    let successCount = 0;
    let failureCount = 0;
    // EFFECTIVE key (vault → sentinel — AI Runner Stability PRD §8): the
    // detached runner uses the effective key, so staging must too.
    let sandboxKey: string | null = null;
    try {
      const { getEffectiveE2BKey } = await import("@/lib/workspace/env-key");
      sandboxKey = await getEffectiveE2BKey(user.id);
    } catch {
      sandboxKey = null;
    }
    for (const file of fileArray) {
      try {
        // 1. Canonical: OPFS persist (verified) + registry record.
        const uploaded = await uploadFile(file);
        successCount++;
        // 2. Best-effort sandbox mirror so the sandbox-native AI tools see
        //    the file at uploads/<name> too.
        if (sandboxKey) {
          const record = await (await import("@/lib/uploads/registry")).getUpload(uploaded.id, user.id);
          if (record) {
            void mirrorUploadToSandbox(record, sandboxKey).catch(() => {});
          }
        }
      } catch (err) {
        failureCount++;
        const message = err instanceof Error ? err.message : "Unknown error";
        console.error(`[file-sidebar] Failed to upload ${file.name}:`, err);
        toast.error(`Failed to upload ${file.name}: ${message}`);
      }
    }

    setUploadingToSidebar(false);

    setRefreshTick((t) => t + 1);
    await fetchUploads();
    try {
      await fetchListing(currentPath);
    } catch (e) {
      console.error("[file-sidebar] Post-upload listing refresh failed:", e);
    }

    if (successCount > 0 && failureCount === 0) {
      toast.success(`Uploaded ${successCount} file${successCount !== 1 ? "s" : ""}`);
    } else if (failureCount > 0 && successCount > 0) {
      toast.message(`Uploaded ${successCount}, failed ${failureCount}`);
    }
  }, [user, currentPath, fetchListing, fetchUploads]);

  // ── CHECKPOINTS VIEW (PRD §6) — swaps the whole panel body; same docked
  // panel, same design language. onBack returns to the Files listing.
  if (sidebarView === "checkpoints") {
    return (
      <div className="flex h-full flex-col bg-card">
        <CheckpointsPanel
          userId={user?.id}
          client={client}
          locked={aiWorking}
          onBack={() => setSidebarView("files")}
          onWorkspaceChanged={() => {
            setRefreshTick((t) => t + 1);
            void fetchListing(currentPath).catch(() => undefined);
          }}
        />
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col bg-card">
      {/* Hidden file input for sidebar uploads — sr-only (NOT display:none)
       * so .click() works reliably across all browsers + mobile WebViews. */}
      <input
        ref={sidebarFileInputRef}
        type="file"
        onChange={handleSidebarUpload}
        multiple
        className="sr-only"
        id="sidebar-upload-input"
      />
      {/* Header. UI-STABILIZATION PRD §6: the row flex-WRAPS now — at the
          panel's 240px minimum the old single no-wrap row put the title,
          status chip and SIX icon buttons in direct competition and clipped
          the rightmost controls off-panel. Title + status chip take the
          first line (chip truncates); the toolbar wraps beneath, right
          aligned; nothing is ever cut off. */}
      <div className="fluid-bar border-b border-border px-3 py-3 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-2">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="text-sm font-semibold flex shrink-0 items-center gap-1.5">
              <Folder className="h-4 w-4" />
              Files
            </h3>
            {/* Auto-save status chip (2026-12-22 fix): the user finally SEES
                whether the workspace is actually being checkpointed — a silent
                auto-save failure used to lose files with zero indication. */}
            {autoSave && !autoSave.ok ? (
              <span
                className="inline-flex min-w-0 items-center gap-1 rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400"
                title={`${autoSave.status}${autoSave.detail ? ` — ${autoSave.detail}` : ""} — latest files are not checkpointed. Use the Push Workspace button (cloud icon) to retry, or add a Hugging Face token in Settings → API Keys.`}
              >
                <AlertTriangle className="h-3 w-3 shrink-0" />
                <span className="max-w-[110px] truncate">
                  {autoSave.status === "not_configured" ? "Auto-save off — no HF token" : `Auto-save failed: ${autoSave.status}`}
                </span>
              </span>
            ) : autoSave?.ok && autoSave.status !== "skipped:disabled" ? (
              <span
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400"
                title={`Last automatic checkpoint at ${new Date(autoSave.at).toLocaleString()} (${autoSave.status}${autoSave.snapshotId ? `, snapshot ${autoSave.snapshotId}` : ""})`}
              >
                <CheckCircle2 className="h-3 w-3 shrink-0" />
                Saved {new Date(autoSave.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
              </span>
            ) : null}
          </div>
          {/* Toolbar — every button is a labeled 32px control (icon + short
              text on md+; the panel header row wraps, so nothing clips). */}
          <div className="ml-auto flex flex-wrap items-center gap-1">
            {/* Push Workspace — manual checkpoint to Hugging Face (PRD §2) */}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void handlePushWorkspace()}
              disabled={!client || aiWorking || !!pushStage}
              className="h-8 gap-1.5 px-2"
              title={aiWorking ? WORKSPACE_LOCKED_MESSAGE : pushStage ?? "Push Workspace — save a verified snapshot to Hugging Face"}
              aria-label="Push Workspace"
            >
              {pushStage ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <CloudUpload className="h-4 w-4" />
              )}
              <span className="hidden md:inline text-[11px] font-medium">Push</span>
            </Button>
            {/* Retrieve Workspace — restore the latest snapshot (PRD §2).
                HardDriveDownload (not another cloud glyph) so Push vs Pull
                read apart at a glance. */}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void handleRetrieveWorkspace()}
              disabled={!client || aiWorking || !!retrieveStage}
              className="h-8 gap-1.5 px-2"
              title={aiWorking ? WORKSPACE_LOCKED_MESSAGE : retrieveStage ?? "Retrieve Workspace — restore the latest snapshot from Hugging Face"}
              aria-label="Retrieve Workspace"
            >
              {retrieveStage ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <HardDriveDownload className="h-4 w-4" />
              )}
              <span className="hidden md:inline text-[11px] font-medium">Pull</span>
            </Button>
            {/* New folder button — opens the inline creation row */}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => { setCreatingFolder((v) => !v); setNewFolderName(""); }}
              disabled={!client || creatingFolderBusy || aiWorking}
              className="h-8 gap-1.5 px-2"
              title={aiWorking ? WORKSPACE_LOCKED_MESSAGE : "New folder"}
              aria-label="New folder"
            >
              <FolderPlus className="h-4 w-4" />
              <span className="hidden md:inline text-[11px] font-medium">New folder</span>
            </Button>
            {/* Upload button — opens the native file selector */}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => sidebarFileInputRef.current?.click()}
              disabled={uploadingToSidebar || aiWorking}
              className="h-8 gap-1.5 px-2"
              title={aiWorking ? WORKSPACE_LOCKED_MESSAGE : "Upload file"}
              aria-label="Upload file"
            >
              {uploadingToSidebar ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Upload className="h-4 w-4" />
              )}
              <span className="hidden md:inline text-[11px] font-medium">Upload</span>
            </Button>
            {/* Three-dot menu — Checkpoints entry (PRD §6) */}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-8 gap-1.5 px-2"
                  title="More options"
                  aria-label="More options"
                >
                  <MoreVertical className="h-4 w-4" />
                  <span className="hidden md:inline text-[11px] font-medium">More</span>
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-44">
                <DropdownMenuItem onClick={() => setSidebarView("checkpoints")}>
                  <History className="h-3.5 w-3.5 mr-2" /> Checkpoints
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            {/* Refresh button */}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => fetchListing(currentPath)}
              disabled={loading}
              className="h-8 gap-1.5 px-2"
              title="Refresh"
              aria-label="Refresh file list"
            >
              <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} />
              <span className="hidden md:inline text-[11px] font-medium">Refresh</span>
            </Button>
            <MobileFilesCloseButton />
          </div>
        </div>
        {/* Live status strip for the manual Push/Retrieve operations (PRD §2
         * state labels). Hidden when idle so the header stays compact. */}
        {(pushStage || retrieveStage || aiWorking) && (
          <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground bg-muted/50 border border-border rounded-md px-2 py-1.5 animate-fade-in">
            {(pushStage || retrieveStage) ? (
              <>
                <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                <span className="truncate">
                  {pushStage ? `Pushing: ${pushStage}` : `Retrieving: ${retrieveStage}`}
                </span>
              </>
            ) : (
              <span className="truncate">
                {workspaceLock?.reason ?? WORKSPACE_LOCKED_MESSAGE}
              </span>
            )}
          </div>
        )}
        <div className="relative">
          <Search className="absolute left-2 top-1/2 -translate-y-1/2 h-3 w-3 text-muted-foreground" />
          <Input
            placeholder="Search files..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="h-7 pl-7 text-xs"
          />
        </div>
        {/* Breadcrumb — at the workspace root the lone Home icon becomes a
            labeled "Workspace" chip so the current location actually reads. */}
        <div className="flex items-center gap-1 text-xs text-muted-foreground overflow-x-auto scrollbar-thin">
          <button
            onClick={() => navigateTo(".")}
            title="Root folder"
            aria-label="Root folder"
            className="flex items-center gap-1 hover:text-foreground transition-colors shrink-0"
          >
            <Home className="h-3 w-3" />
            {currentPath === "." && <span>Workspace</span>}
          </button>
          {currentPath !== "." &&
            currentPath
              .split("/")
              .filter(Boolean)
              .map((part, idx, arr) => {
                const path = arr.slice(0, idx + 1).join("/");
                return (
                  <span key={path} className="flex items-center gap-1 shrink-0">
                    <ChevronRight className="h-3 w-3" />
                    <button
                      onClick={() => navigateTo(path)}
                      className="hover:text-foreground transition-colors"
                    >
                      {part}
                    </button>
                  </span>
                );
              })}
        </div>
      </div>

      {/* New-folder inline creation row (header FolderPlus toggle). */}
      {creatingFolder && (
        <div className="flex items-center gap-1.5 border-b border-border px-3 py-2 animate-fade-in">
          <Folder className="h-3.5 w-3.5 shrink-0 text-blue-500" />
          <Input
            autoFocus
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleCreateFolder();
              if (e.key === "Escape") { setCreatingFolder(false); setNewFolderName(""); }
            }}
            placeholder={currentPath === "." ? "folder name…" : `${currentPath}/folder name…`}
            className="h-7 text-xs"
            aria-label="New folder name"
          />
          <Button
            size="sm"
            onClick={() => void handleCreateFolder()}
            disabled={!newFolderName.trim() || creatingFolderBusy}
            className="h-7 px-2 text-xs"
          >
            {creatingFolderBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : "Create"}
          </Button>
        </div>
      )}

      {/* ── PERSISTENT UPLOADS SECTION (File Persistence PRD §4) ──────────
       * Registry-backed (chat_files + OPFS) — reflects the canonical records,
       * survives refresh/navigation, works with or without a sandbox. */}

      {(() => {
        if (uploadsLoading && uploads.length === 0) {
          return (
            <div className="border-b border-border px-3 py-2">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                <Loader2 className="h-3 w-3 animate-spin" /> Uploads
              </div>
            </div>
          );
        }
        if (uploads.length === 0 && !search) {
          return (
            <div className="border-b border-border px-3 py-2">
              {/* No Upload glyph on the static section header — an ↑ arrow
                  there reads as a clickable affordance. */}
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                Uploads
              </div>
              <p className="mt-1 text-[10px] text-muted-foreground/80 leading-relaxed">
                Files you upload in chat or here persist here — visible to you and the AI across refreshes.
              </p>
            </div>
          );
        }
        if (uploads.length === 0 && search) return null;
        return (
          <div className="border-b border-border">
            <div className="flex items-center justify-between px-3 pt-2 pb-1">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-foreground">
                Uploads
                <span className="rounded-full bg-muted px-1.5 text-[9px] font-semibold text-muted-foreground">
                  {filteredUploads.length}
                </span>
              </div>
              <span className="text-[9px] text-muted-foreground">persistent</span>
            </div>
            <ul className="pb-1 animate-fade-in">
              {filteredUploads.map((u) => {
                const ext = fileExtension(u.filename);
                const IconComp = EXT_ICONS[ext] || FileIcon;
                const iconColor = FILE_ICON_COLORS[ext] || "text-muted-foreground";
                return (
                  <li
                    key={u.fileId}
                    className="group flex items-center hover:bg-foreground/5 transition-colors"
                  >
                    {/* Click the row → preview (same panel as chat attachments). */}
                    <button
                      type="button"
                      className="flex flex-1 cursor-pointer items-center gap-2 px-3 py-1.5 text-xs min-w-0"
                      title="Preview"
                      onClick={async () => {
                        try {
                          const blob = await readUploadBytes(u);
                          if (!blob) {
                            toast.error("Preview failed", {
                              description: "The stored file could not be read (it may have been deleted from this device).",
                            });
                            return;
                          }
                          openPreview({
                            kind: "sandbox",
                            id: `up:${u.fileId}:${Date.now()}`,
                            filename: u.filename,
                            path: u.filename,
                            // AUDIT FIX: origin conversation for Save/Edit.
                            conversationId,
                            url: URL.createObjectURL(blob),
                            size: u.size,
                            mime_type: u.mimeType ?? null,
                          });
                        } catch (e) {
                          toast.error("Preview failed", {
                            description: e instanceof Error ? e.message : "Unknown error",
                          });
                        }
                      }}
                    >
                      <IconComp className={cn("h-3.5 w-3.5 shrink-0", iconColor)} />
                      <span className="truncate" title={u.filename}>
                        {u.filename}
                      </span>
                      <span className="text-muted-foreground text-[10px] shrink-0 ml-auto pr-1">
                        {formatSize(u.size)}
                      </span>
                    </button>
                    <UploadItemMenu
                      onDownload={async () => {
                        try {
                          const blob = await readUploadBytes(u);
                          if (!blob) {
                            toast.error("Download failed", {
                              description: "The stored file could not be read (it may have been deleted from this device).",
                            });
                            return;
                          }
                          const url = URL.createObjectURL(blob);
                          const a = document.createElement("a");
                          a.href = url;
                          a.download = u.filename;
                          document.body.appendChild(a);
                          a.click();
                          a.remove();
                          URL.revokeObjectURL(url);
                        } catch (e) {
                          toast.error("Download failed", {
                            description: e instanceof Error ? e.message : "Unknown error",
                          });
                        }
                      }}
                      onDelete={async () => {
                        try {
                          const ok = await deleteUpload(u.fileId, u.userId);
                          if (ok) {
                            toast.success(`Deleted: ${u.filename}`);
                            await fetchUploads();
                            setRefreshTick((t) => t + 1);
                          } else {
                            toast.error("Delete failed", { description: "File not found in the registry." });
                          }
                        } catch (e) {
                          toast.error("Delete failed", {
                            description: e instanceof Error ? e.message : "Unknown error",
                          });
                        }
                      }}
                    />
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })()}

      {/* Sandbox file list */}
      <div className="flex-1 overflow-y-auto scrollbar-thin">
        {loading && !listing ? (
          <div className="flex items-center justify-center py-8">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        ) : noSandbox ? (
          <div className="flex flex-col gap-4 px-3 py-4">
            {/* No sandbox warning */}
            <div className="flex flex-col items-center justify-center text-center gap-2 pt-4 border-t border-border">
              <div className="flex h-8 w-8 items-center justify-center rounded-full bg-muted text-muted-foreground">
                <ServerOff className="h-4 w-4" />
              </div>
              <p className="text-xs font-medium text-foreground">No sandbox workspace</p>
              <p className="text-[11px] text-muted-foreground max-w-[200px] leading-relaxed">
                Uploads above persist locally and stay available to the AI. Add an E2B Sandbox API key in{" "}
                <Link href={`/${locale}/settings/config`} className="font-medium text-foreground underline underline-offset-2">
                  Settings → Config
                </Link>{" "}
                for the full sandbox workspace.
              </p>
            </div>
          </div>
        ) : listingError ? (
          <div className="flex flex-col items-center gap-2 py-8 text-center px-4">
            <p className="text-sm text-foreground">Couldn't load the workspace</p>
            <p className="text-[11px] text-muted-foreground max-w-[220px] leading-relaxed">
              The sandbox didn't answer ({listingError}). Your files are safe — try again.
            </p>
            <button
              type="button"
              className="mt-1 rounded-md border border-border px-2.5 py-1 text-xs font-medium hover:bg-accent transition-colors"
              onClick={() => fetchListing(currentPath)}
            >
              Retry
            </button>
          </div>
        ) : !listing ? (
          <div className="text-center py-8 text-sm text-muted-foreground px-4">
            No files yet. Ask the AI to create a file or upload one in chat.
          </div>
        ) : filtered.length === 0 ? (
          <div className="text-center py-8 text-sm text-muted-foreground px-4">
            {search ? "No matching files." : "This folder is empty."}
          </div>
        ) : (
          <ul className="py-1 animate-fade-in">
            {/* Parent dir link */}
            {listing.parent && (
              <li>
                <button
                  onClick={() => navigateTo(listing.parent!)}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-xs hover:bg-foreground/5 transition-colors"
                >
                  <Folder className="h-3.5 w-3.5 text-muted-foreground" />
                  <span className="text-muted-foreground">..</span>
                </button>
              </li>
            )}
            {/* Directories */}
            {dirs.map((entry) => {
              const fullPath =
                currentPath === "." ? entry.name : `${currentPath}/${entry.name}`;
              return (
                <li
                  key={entry.name}
                  className="group flex items-center hover:bg-foreground/5 transition-colors"
                >
                  <button
                    onClick={() => navigateTo(fullPath)}
                    className="flex flex-1 items-center gap-2 px-3 py-1.5 text-xs min-w-0"
                  >
                    <Folder className="h-3.5 w-3.5 shrink-0 text-blue-500" />
                    <span className="truncate">{entry.name}</span>
                    {/* Metadata column placeholder — folder rows line up with
                        file rows (which show a size here). */}
                    <span className="text-muted-foreground text-[10px] shrink-0 ml-auto pr-1">—</span>
                  </button>
                  <FileItemMenu
                    entry={entry}
                    onDownload={() => handleDownloadFolder(entry)}
                    onDelete={async () => {
                      if (!client) return;
                      if (aiWorking) {
                        toast.error("Delete blocked", { description: WORKSPACE_LOCKED_MESSAGE });
                        return;
                      }
                      // Recursive + permanent — one honest confirmation.
                      const ok = window.confirm(
                        `Delete folder "${entry.name}" and EVERYTHING inside it? This cannot be undone.`,
                      );
                      if (!ok) return;
                      // OPTIMISTIC DELETE (2026-11-14 directive): the entry
                      // vanishes instantly; the recursive E2B delete runs in
                      // the background; on failure it is restored.
                      setListing((prev) =>
                        prev
                          ? { ...prev, entries: prev.entries.filter((e) => e.name !== entry.name) }
                          : prev,
                      );
                      try {
                        // E2B's deleteFile is recursive (rm -rf), so it
                        // works on directories too.
                        await client.deleteFile(fullPath);
                        toast.success(`Deleted folder: ${entry.name}`);
                        fetchListing(currentPath);
                      } catch (e) {
                        setListing((prev) =>
                          prev && !prev.entries.some((x) => x.name === entry.name)
                            ? { ...prev, entries: [...prev.entries, entry] }
                            : prev,
                        );
                        toast.error(`Delete failed: ${e instanceof Error ? e.message : "Unknown"}`);
                      }
                    }}
                    onRename={async (newName) => {
                      if (!client || !newName.trim()) return;
                      if (aiWorking) {
                        toast.error("Rename blocked", { description: WORKSPACE_LOCKED_MESSAGE });
                        return;
                      }
                      // PATH-TRAVERSAL GUARD (see the file rename above).
                      if (/[\\/]|^\.\.$|^\.\.$/i.test(newName) || newName.includes("..")) {
                        toast.error("Rename failed", { description: "The name can't contain slashes or '..'." });
                        return;
                      }
                      try {
                        const parentPath = currentPath === "." ? "" : currentPath;
                        const newFullPath = parentPath ? `${parentPath}/${newName}` : newName;
                        // Walk the old folder recursively, read each file as
                        // BYTES, and write to the new path via the binary-safe
                        // batchWriteBytes lane. The old blob.text() → writeFile
                        // round-trip destroyed every binary file in the folder
                        // (UTF-8 replacement chars) — renamed zips/PNGs came
                        // out corrupt (2026-12-21 bug-hunt). E2B's deleteFile
                        // is recursive (rm -rf), so the old folder is only
                        // deleted AFTER every write verified.
                        const moves: Array<{ path: string; base64: string }> = [];
                        const moveFiles = async (dirPath: string, relPrefix: string) => {
                          const entries = await client.listFiles(dirPath);
                          for (const e of entries) {
                            const isDir = e.type !== "file";
                            const entryName = e.path.split("/").filter(Boolean).pop() ?? e.path;
                            if (isDir) {
                              await moveFiles(e.path, relPrefix ? `${relPrefix}/${entryName}` : entryName);
                            } else {
                              try {
                                const blob = await client.readFileBytes(e.path);
                                if (!blob) continue;
                                const buf = new Uint8Array(await blob.arrayBuffer());
                                let binary = "";
                                const CHUNK = 0x8000;
                                for (let i = 0; i < buf.length; i += CHUNK) {
                                  binary += String.fromCharCode(...buf.subarray(i, i + CHUNK));
                                }
                                const dest = relPrefix
                                  ? `${newFullPath}/${relPrefix}/${entryName}`
                                  : `${newFullPath}/${entryName}`;
                                moves.push({ path: dest, base64: btoa(binary) });
                              } catch {
                                // skip files that can't be read
                              }
                            }
                          }
                        };
                        await moveFiles(fullPath, "");
                        if (moves.length > 0) {
                          const res = await client.batchWriteBytes(moves);
                          if (res.errors.length > 0) {
                            toast.error(`Rename failed: ${(res.errors[0] as { error?: string } | undefined)?.error ?? "write failed"}`);
                            return;
                          }
                        }
                        await client.deleteFile(fullPath);
                        toast.success(`Renamed to: ${newName}`);
                        fetchListing(currentPath);
                      } catch (e) {
                        toast.error(`Rename failed: ${e instanceof Error ? e.message : "Unknown"}`);
                      }
                    }}
                  />
                </li>
              );
            })}
            {/* Files */}
            {files.map((entry) => {
              const ext = fileExtension(entry.name);
              const IconComp = EXT_ICONS[ext] || FileIcon;
              const iconColor = FILE_ICON_COLORS[ext] || "text-muted-foreground";
              const entryFullPath =
                currentPath === "." ? entry.name : `${currentPath}/${entry.name}`;
              const isPreviewing = previewingPath === entryFullPath;
              return (
                <li
                  key={entry.name}
                  className="group flex items-center hover:bg-foreground/5 transition-colors"
                >
                  {/* Click the row → preview (the manager's primary action). */}
                  <button
                    type="button"
                    onClick={() => void handlePreviewFile(entry)}
                    disabled={!client || isPreviewing}
                    title="Preview"
                    className="flex flex-1 cursor-pointer items-center gap-2 px-3 py-1.5 text-xs min-w-0 disabled:cursor-default"
                  >
                    {isPreviewing ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
                    ) : (
                      <IconComp className={cn("h-3.5 w-3.5 shrink-0", iconColor)} />
                    )}
                    <span className="truncate text-left" title={entry.name}>
                      {entry.name}
                    </span>
                    <span className="text-muted-foreground text-[10px] shrink-0 ml-auto pr-1">
                      {formatSize(entry.size)}
                    </span>
                  </button>
                  <FileItemMenu
                    entry={entry}
                    onPreview={() => void handlePreviewFile(entry, "preview")}
                    onEdit={
                      isEditablePreviewKind(previewKind(undefined, extOf(entry.name)))
                        ? () => void handlePreviewFile(entry, "edit")
                        : undefined
                    }
                    onDownload={() => handleDownloadFile(entry)}
                    onDelete={async () => {
                      if (!client) return;
                      if (aiWorking) {
                        toast.error("Delete blocked", { description: WORKSPACE_LOCKED_MESSAGE });
                        return;
                      }
                      // One honest confirmation — deletes are recursive and
                      // permanent (rm -rf through the sandbox).
                      const ok = window.confirm(
                        `Delete "${entry.name}"? This cannot be undone.`,
                      );
                      if (!ok) return;
                      try {
                        await client.deleteFile(entryFullPath);
                        toast.success(`Deleted: ${entry.name}`);
                        fetchListing(currentPath);
                      } catch (e) {
                        toast.error(`Delete failed: ${e instanceof Error ? e.message : "Unknown"}`);
                      }
                    }}
                    onRename={async (newName) => {
                      if (!client || !newName.trim()) return;
                      if (aiWorking) {
                        toast.error("Rename blocked", { description: WORKSPACE_LOCKED_MESSAGE });
                        return;
                      }
                      // PATH-TRAVERSAL GUARD (2026-12-21 bug-hunt): a name
                      // carrying "/" or ".." wrote OUTSIDE the current folder
                      // inside the sandbox and left a phantom listing entry.
                      if (/[\\/]|^\.\.$|^\.\.$/i.test(newName) || newName.includes("..")) {
                        toast.error("Rename failed", { description: "The name can't contain slashes or '..'." });
                        return;
                      }
                      try {
                        const fullPath = currentPath === "." ? entry.name : `${currentPath}/${entry.name}`;
                        const parentDir = currentPath === "." ? "" : currentPath;
                        const newFullPath = parentDir ? `${parentDir}/${newName}` : newName;
                        // BINARY-SAFE RENAME (2026-12-21 bug-hunt): the old
                        // blob.text() → writeFile round-trip decoded bytes as
                        // UTF-8 (invalid bytes → U+FFFD) and re-encoded — a
                        // renamed chart.png / PDF / zip was permanently
                        // DESTROYED after the old copy was deleted. The bytes
                        // now travel as base64 through batchWriteBytes (the
                        // same binary-safe lane the upload mirror uses).
                        const blob = await client.readFileBytes(fullPath);
                        if (!blob) {
                          toast.error("Rename failed: file not found");
                          return;
                        }
                        const buf = new Uint8Array(await blob.arrayBuffer());
                        let binary = "";
                        const CHUNK = 0x8000;
                        for (let i = 0; i < buf.length; i += CHUNK) {
                          binary += String.fromCharCode(...buf.subarray(i, i + CHUNK));
                        }
                        const b64 = btoa(binary);
                        const res = await client.batchWriteBytes([{ path: newFullPath, base64: b64 }]);
                        if (res.errors.length > 0) {
                          toast.error(`Rename failed: ${(res.errors[0] as { error?: string } | undefined)?.error ?? "write failed"}`);
                          return;
                        }
                        // Only delete the ORIGINAL once the new copy verified —
                        // a delete-first order could lose the file entirely.
                        await client.deleteFile(fullPath);
                        toast.success(`Renamed to: ${newName}`);
                        fetchListing(currentPath);
                      } catch (e) {
                        toast.error(`Rename failed: ${e instanceof Error ? e.message : "Unknown"}`);
                      }
                    }}
                  />
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Footer stats */}
      <div className="border-t border-border px-3 py-2 text-[10px] text-muted-foreground">
        {uploads.length > 0 && <>{uploads.length} upload{uploads.length !== 1 ? "s" : ""} · </>}
        {listing ? (
          <>{dirs.length} folders · {files.length} files</>
        ) : !clientLoaded ? null : (
          <>no sandbox workspace</>
        )}
      </div>
    </div>
  );
}

// ---- File Item Menu (three-dot menu) ----
function FileItemMenu({
  entry,
  onPreview,
  onEdit,
  onDownload,
  onDelete,
  onRename,
}: {
  entry: WorkspaceEntry;
  onPreview?: () => void;
  onEdit?: () => void;
  onDownload: () => void;
  onDelete: () => void;
  onRename: (newName: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [newName, setNewName] = useState(entry.name);

  const handleRename = () => {
    setRenaming(false);
    setOpen(false);
    if (newName.trim() && newName !== entry.name) {
      onRename(newName.trim());
    }
  };

  if (renaming) {
    return (
      <div className="flex items-center gap-1 px-2">
        <input
          autoFocus
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") handleRename();
            if (e.key === "Escape") { setRenaming(false); setOpen(false); }
          }}
          onBlur={handleRename}
          className="h-6 w-32 rounded border border-border bg-background px-1.5 text-xs"
        />
      </div>
    );
  }

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button
          className="mr-1 flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/5 hover:text-foreground"
          title="More options"
        >
          <MoreVertical className="h-3.5 w-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-40">
        {onPreview && (
          <DropdownMenuItem onClick={() => { setOpen(false); onPreview(); }}>
            <Eye className="h-3.5 w-3.5 mr-2" /> Preview
          </DropdownMenuItem>
        )}
        {onEdit && (
          <DropdownMenuItem onClick={() => { setOpen(false); onEdit(); }}>
            <FileCode className="h-3.5 w-3.5 mr-2" /> Edit
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={() => { setOpen(false); onDownload(); }}>
          <Download className="h-3.5 w-3.5 mr-2" /> Download
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => { setOpen(false); setRenaming(true); }}>
          <Pencil className="h-3.5 w-3.5 mr-2" /> Rename
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() => { setOpen(false); onDelete(); }}
          className="text-rose-600 focus:text-rose-600"
        >
          <Trash2 className="h-3.5 w-3.5 mr-2" /> Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ---- Upload Item Menu (persistent uploads registry entries) ----
function UploadItemMenu({
  onDownload,
  onDelete,
}: {
  onDownload: () => void;
  onDelete: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button
          className="mr-1 flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/5 hover:text-foreground"
          title="More options"
        >
          <MoreVertical className="h-3.5 w-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-40">
        <DropdownMenuItem onClick={() => { setOpen(false); onDownload(); }}>
          <Download className="h-3.5 w-3.5 mr-2" /> Download
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() => { setOpen(false); onDelete(); }}
          className="text-rose-600 focus:text-rose-600"
        >
          <Trash2 className="h-3.5 w-3.5 mr-2" /> Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
