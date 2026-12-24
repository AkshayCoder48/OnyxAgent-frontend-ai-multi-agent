"use client";

/**
 * Checkpoints manager (Workspace Persistence PRD §6) — the snapshot
 * browser inside the Filesystem Sidebar's three-dot menu.
 *
 * Same design language as the Files sidebar: `fluid-bar` header, flat rows
 * with `hover:bg-foreground/5`, `text-xs` type, lucide icons, per-row kebab
 * menus (`w-40` content, destructive items in rose), inline loaders.
 *
 * Capabilities: list snapshots (real metadata only — nothing invented),
 * browse a snapshot's file tree (virtual, from its manifest — the ACTIVE
 * workspace is never touched), preview/download individual files, download
 * a whole-snapshot archive, copy a historical file into the active
 * workspace as a working copy, protect/unprotect, delete eligible
 * snapshots (active/protected/last-copy are refused), and restore with an
 * explicit destructive confirmation.
 *
 * While the AI is working (`locked`), every mutating action is disabled and
 * a banner explains why (PRD §7.2); restore additionally goes through the
 * workspace lease (PRD §7.3 enforcement).
 */

import * as React from "react";
import { toast } from "sonner";
import {
  ArrowLeft,
  Camera,
  Check,
  ChevronRight,
  Copy,
  CopyPlus,
  Download,
  Eye,
  Folder,
  History,
  Home,
  Loader2,
  MoreVertical,
  RefreshCw,
  ShieldCheck,
  ShieldOff,
  Trash2,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  getHfProviderState,
  invalidateHfProvider,
  subscribeHfProvider,
  type HfProviderState,
} from "@/lib/hf/hf-provider";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import type { E2BClient } from "@/lib/workspace/client";
import { useConversationStore, useFilePreviewStore } from "@/stores";
import {
  buildSnapshotZip,
  deleteSnapshot,
  getSnapshotFileTree,
  listCheckpoints,
  protectSnapshot,
  readSnapshotFile,
  recordRestoreEvent,
  retrieveWorkspaceSnapshot,
  type CheckpointRow,
  type SnapshotTreeNode,
} from "@/lib/hf/workspace-snapshots";
import { bumpWorkspaceVersion } from "@/lib/tools/workspace-snapshot";
import { markPersistedClean } from "@/lib/hf/auto-persist";
import { withWorkspaceLease, WORKSPACE_LOCKED_MESSAGE } from "@/lib/hf/workspace-lease";

export interface CheckpointsPanelProps {
  userId: string | undefined;
  /** The SAME sandbox client the Files sidebar uses (restore/copy write here). */
  client: E2BClient | null;
  /** True while the AI is executing — all mutations disabled (PRD §7). */
  locked: boolean;
  onBack: () => void;
  /** Called after a restore/copy so the Files listing refreshes. */
  onWorkspaceChanged: () => void;
}

function formatSize(bytes: number): string {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(n >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatWhen(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return sameDay ? `Today, ${time}` : `${d.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

export function CheckpointsPanel({ userId, client, locked, onBack, onWorkspaceChanged }: CheckpointsPanelProps) {
  const openPreview = useFilePreviewStore((s) => s.openSandbox);

  const [rows, setRows] = React.useState<CheckpointRow[] | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [notConfigured, setNotConfigured] = React.useState(false);
  // HF provider state (key-sync fix, MASTER PRD Part 11): the panel and
  // Settings now read the SAME authoritative configuration, with explicit
  // provider states — a network failure is never "not configured".
  const [providerState, setProviderState] = React.useState<HfProviderState | null>(null);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [globalBusy, setGlobalBusy] = React.useState(false);

  // Detail browsing state.
  const [detail, setDetail] = React.useState<CheckpointRow | null>(null);
  const [tree, setTree] = React.useState<SnapshotTreeNode[] | null>(null);
  const [treePath, setTreePath] = React.useState<string>("");
  const [treeLoading, setTreeLoading] = React.useState(false);

  // Confirm dialog state.
  const [confirmRestore, setConfirmRestore] = React.useState<CheckpointRow | null>(null);
  const [confirmDelete, setConfirmDelete] = React.useState<CheckpointRow | null>(null);
  // COPY SNAPSHOT ID (PRD 2026-12-22): per-row copied state for the inline
  // feedback + the copy handler itself (clipboard with a legacy fallback
  // for non-secure contexts, a small success toast, and stopPropagation
  // so tapping copy NEVER opens/restores the checkpoint itself).
  const [copiedId, setCopiedId] = React.useState<string | null>(null);
  const copyTimerRef = React.useRef<number | null>(null);
  const copySnapshotId = React.useCallback(async (row: CheckpointRow) => {
    const id = row.id;
    let ok = false;
    try {
      await navigator.clipboard.writeText(id);
      ok = true;
    } catch {
      // Non-secure context / clipboard API unavailable — legacy fallback.
      try {
        const ta = document.createElement("textarea");
        ta.value = id;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand("copy");
        document.body.removeChild(ta);
      } catch {
        ok = false;
      }
    }
    if (ok) {
      setCopiedId(id);
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedId(null), 1600);
      toast.success("Snapshot ID copied", { description: id });
    } else {
      toast.error("Could not copy", { description: id });
    }
  }, []);
  React.useEffect(() => () => {
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
  }, []);

  // ── HF client resolution (BYOK from the vault) ──────────────────────
  // The client is cached only on SUCCESS — a failure is never cached
  // (the old code cached `null` forever, so a key saved in Settings never
  // showed up here). Failures are classified via the provider state.
  const hfRef = React.useRef<Awaited<ReturnType<typeof import("@/lib/hf/workspace-creds").resolveHfWorkspace>> | null>(null);
  const ensureHf = React.useCallback(async () => {
    if (hfRef.current) return hfRef.current;
    if (!userId) return null;
    const { resolveHfWorkspace } = await import("@/lib/hf/workspace-creds");
    // Classify EVERY failure through the provider state — a network error
    // is surfaced as connection_error with a Retry, never as "missing
    // key" (PRD §16.2).
    const state = await getHfProviderState(userId);
    setProviderState(state);
    if (state.status !== "ready") return null;
    const hf = await resolveHfWorkspace(userId).catch(() => null);
    if (hf) hfRef.current = hf;
    return hf;
  }, [userId]);

  const refresh = React.useCallback(async () => {
    setLoading(true);
    setNotConfigured(false);
    try {
      const hf = await ensureHf();
      if (!hf) {
        setNotConfigured(true);
        setRows([]);
        return;
      }
      const { rows: list } = await listCheckpoints(hf.hf);
      setRows(list);
    } catch (e) {
      toast.error("Could not load checkpoints", { description: e instanceof Error ? e.message : "Unknown error" });
    } finally {
      setLoading(false);
    }
  }, [ensureHf]);

  React.useEffect(() => {
    void refresh();
  }, [refresh]);

  // §16.3 SYNCHRONIZATION: when a key is saved (or cleared) in Settings,
  // the provider cache is invalidated — this panel re-resolves immediately
  // and the newly saved key appears without a remount.
  React.useEffect(() => {
    return subscribeHfProvider(() => {
      hfRef.current = null; // the cached client is stale too
      void refresh();
    });
  }, [refresh]);

  // ── Snapshot detail browsing (virtual tree, read-only) ──────────────
  // (2026-12-21 bug-hunt) REQUEST TICKET: rapidly opening snapshot A then B
  // let whichever HF fetch resolved LAST win — B's header could show A's
  // file tree (and preview/copy then operated on the wrong snapshot's ids).
  const detailReqIdRef = React.useRef(0);
  const openDetail = async (row: CheckpointRow) => {
    if (row.kind !== "snapshot") return;
    const reqId = ++detailReqIdRef.current;
    setDetail(row);
    setTreePath("");
    setTree(null);
    setTreeLoading(true);
    try {
      const hf = await ensureHf();
      if (reqId !== detailReqIdRef.current) return; // superseded — drop
      if (!hf) return;
      const loaded = await getSnapshotFileTree(hf.hf, row.id);
      if (reqId !== detailReqIdRef.current) return; // superseded — drop
      setTree(loaded);
    } catch (e) {
      if (reqId !== detailReqIdRef.current) return;
      toast.error("Could not read the snapshot manifest", { description: e instanceof Error ? e.message : "Unknown error" });
    } finally {
      if (reqId === detailReqIdRef.current) setTreeLoading(false);
    }
  };

  const treeAt = React.useMemo(() => {
    if (!tree) return [];
    let nodes = tree;
    if (treePath) {
      const segs = treePath.split("/");
      outer: for (const seg of segs) {
        const dir = nodes.find((n) => n.type === "dir" && n.name === seg);
        if (!dir?.children) {
          nodes = [];
          break outer;
        }
        nodes = dir.children;
      }
    }
    return nodes;
  }, [tree, treePath]);

  // ── File actions (snapshot files are immutable — copies are separate) ─
  const snapshotFileAction = async (
    row: CheckpointRow,
    node: SnapshotTreeNode,
    action: "preview" | "download" | "copy",
  ) => {
    if (node.type !== "file") return;
    setBusyId(`${row.id}:${node.path}`);
    try {
      const hf = await ensureHf();
      if (!hf) return;
      const bytes = await readSnapshotFile(hf.hf, row.id, node.path);
      const name = node.name;
      if (action === "preview") {
        const blob = new Blob([bytes as unknown as BlobPart]);
        const url = URL.createObjectURL(blob);
        openPreview({
          kind: "sandbox",
          id: `snap:${row.id}:${node.path}:${Date.now()}`,
          filename: name,
          path: node.path,
          // AUDIT FIX: origin conversation so an Edit+Save of a snapshot
          // file lands in THIS chat's sandbox, not whatever chat is open
          // when the user finally clicks Save.
          conversationId: useConversationStore.getState().currentConversationId ?? null,
          url,
          size: node.size ?? bytes.length,
          mime_type: null,
        });
      } else if (action === "download") {
        const blob = new Blob([bytes as unknown as BlobPart]);
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = name;
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
      } else {
        // Edit-copy (PRD §6.3): write the historical bytes into the ACTIVE
        // workspace as a separate working copy — the snapshot stays immutable.
        if (!client) {
          toast.error("No sandbox available to copy into");
          return;
        }
        if (locked) {
          toast.error("Workspace is locked", { description: WORKSPACE_LOCKED_MESSAGE });
          return;
        }
        await withWorkspaceLease("checkpoint-copy", async () => {
          const { bytesToBase64 } = await import("@/lib/hf/workspace-snapshots");
          const target = node.path.replace(/\/[^/]+$/, (m) => ` (from ${row.name ?? row.id.slice(0, 14)})${m}`);
          const res = await client.batchWriteBytes([{ path: target, base64: bytesToBase64(bytes) }]);
          if (res.errors?.length) throw new Error(res.errors[0]?.error ?? "write failed");
          bumpWorkspaceVersion("files");
          toast.success("Copied into the workspace", { description: `Saved as ${target} — edit it from the Files panel.` });
          onWorkspaceChanged();
        });
      }
    } catch (e) {
      if (e instanceof Error && e.name === "WorkspaceLeaseError") {
        toast.error("Workspace busy", { description: e.message });
      } else {
        toast.error("Action failed", { description: e instanceof Error ? e.message : "Unknown error" });
      }
    } finally {
      setBusyId(null);
    }
  };

  // ── Snapshot-level actions ──────────────────────────────────────────
  const runFor = async (row: CheckpointRow, label: string, fn: () => Promise<void>) => {
    setBusyId(row.id);
    try {
      await fn();
    } catch (e) {
      toast.error(label, { description: e instanceof Error ? e.message : "Unknown error" });
    } finally {
      setBusyId(null);
    }
  };

  const doRestore = async (row: CheckpointRow) => {
    setGlobalBusy(true);
    try {
      const hf = await ensureHf();
      if (!hf || !client) return;
      await withWorkspaceLease("checkpoint-restore", async () => {
        const result = await retrieveWorkspaceSnapshot({
          e2b: client,
          hf: hf.hf,
          snapshotId: row.id,
          onStage: (ev) => toast.message("Restoring checkpoint", { description: ev.detail }),
        });
        if (result.ok) {
          await recordRestoreEvent(hf.hf, result.snapshotId ?? row.id, result.generation ?? row.generation).catch(() => undefined);
          bumpWorkspaceVersion("files");
          markPersistedClean();
          toast.success("Checkpoint restored", {
            description: `${result.filesDownloaded} downloaded, ${result.filesReused} reused, ${result.filesDeleted} removed — verified ${result.filesVerified}/${result.filesTotal} files.`,
          });
          onWorkspaceChanged();
          await refresh();
        } else {
          throw new Error(result.errors[0]?.message ?? "restore failed");
        }
      });
    } catch (e) {
      if (e instanceof Error && e.name === "WorkspaceLeaseError") {
        toast.error("Workspace busy", { description: e.message });
      } else {
        toast.error("Restore failed", { description: e instanceof Error ? e.message : "Unknown error" });
      }
    } finally {
      setGlobalBusy(false);
    }
  };

  const doDownloadArchive = (row: CheckpointRow) =>
    runFor(row, "Archive download failed", async () => {
      const hf = await ensureHf();
      if (!hf) return;
      toast.message("Building archive…", { description: "Downloading + verifying every file." });
      const { blob, size, fileCount } = await buildSnapshotZip(hf.hf, row.id);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `onyx-snapshot-${row.id}.zip`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      toast.success("Archive ready", { description: `${fileCount} files · ${formatSize(size)} (hash-verified).` });
    });

  const doProtect = (row: CheckpointRow, protect: boolean) =>
    runFor(row, "Protect failed", async () => {
      const hf = await ensureHf();
      if (!hf) return;
      await protectSnapshot(hf.hf, row.id, protect);
      toast.success(protect ? "Snapshot protected" : "Snapshot unprotected");
      await refresh();
    });

  const doDelete = async (row: CheckpointRow) => {
    await runFor(row, "Delete failed", async () => {
      const hf = await ensureHf();
      if (!hf) return;
      const res = await deleteSnapshot(hf.hf, row.id);
      if (!res.ok) throw new Error(res.error ?? "delete failed");
      toast.success("Snapshot deleted", { description: `${res.deletedBlobs} unreferenced blob(s) garbage-collected.` });
      await refresh();
    });
  };

  // ── Render ──────────────────────────────────────────────────────────
  const rowKebab = (row: CheckpointRow) => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          className="px-2 py-1 text-muted-foreground hover:text-foreground disabled:opacity-40"
          title="Snapshot actions"
          disabled={busyId === row.id}
        >
          {busyId === row.id ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <MoreVertical className="h-3.5 w-3.5" />
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44">
        {row.kind === "snapshot" && (
          <DropdownMenuItem onClick={() => void copySnapshotId(row)}>
            <Copy className="h-3.5 w-3.5 mr-2" /> Copy snapshot ID
          </DropdownMenuItem>
        )}
        {row.kind === "snapshot" && (
          <DropdownMenuItem onClick={() => void openDetail(row)}>
            <Eye className="h-3.5 w-3.5 mr-2" /> View files
          </DropdownMenuItem>
        )}
        {row.kind === "snapshot" && (
          <DropdownMenuItem disabled={locked} onClick={() => setConfirmRestore(row)}>
            <History className="h-3.5 w-3.5 mr-2" /> Restore
          </DropdownMenuItem>
        )}
        {row.kind === "snapshot" && (
          <DropdownMenuItem disabled={locked} onClick={() => void doDownloadArchive(row)}>
            <Download className="h-3.5 w-3.5 mr-2" /> Download archive
          </DropdownMenuItem>
        )}
        {row.kind === "snapshot" && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={locked} onClick={() => void doProtect(row, !row.protected)}>
              {row.protected ? <ShieldOff className="h-3.5 w-3.5 mr-2" /> : <ShieldCheck className="h-3.5 w-3.5 mr-2" />}
              {row.protected ? "Unprotect" : "Protect"}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={locked || row.active}
              className="text-rose-600 focus:text-rose-600"
              onClick={() => setConfirmDelete(row)}
            >
              <Trash2 className="h-3.5 w-3.5 mr-2" /> Delete
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  // ── DETAIL VIEW (snapshot file browser) ────────────────────────────
  if (detail) {
    return (
      <div className="flex h-full flex-col min-h-0 animate-fade-in">
        <div className="fluid-bar border-b border-border px-3 py-3 space-y-2">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5 min-w-0">
              <Button size="sm" variant="ghost" className="h-8 w-8 p-0" onClick={() => setDetail(null)} title="Back to checkpoints">
                <ArrowLeft className="h-4 w-4" />
              </Button>
              <div className="min-w-0">
                <h3 className="text-sm font-semibold flex items-center gap-1.5">
                  <Camera className="h-4 w-4 shrink-0" />
                  <span className="truncate" title={detail.name}>{detail.name ?? `Snapshot · ${formatWhen(detail.createdAt)}`}</span>
                </h3>
                <p className="text-[10px] text-muted-foreground truncate">
                  {formatWhen(detail.createdAt)} · {detail.totalFiles} files · {formatSize(detail.totalBytes)} · immutable
                </p>
              </div>
            </div>
            {detail.active && (
              <span className="rounded-full bg-primary/10 text-primary px-2 py-0.5 text-[9px] font-semibold shrink-0">
                ACTIVE
              </span>
            )}
          </div>
          <div className="flex items-center gap-1 text-xs text-muted-foreground overflow-x-auto scrollbar-thin">
            <button onClick={() => setTreePath("")} className="hover:text-foreground transition-colors shrink-0">
              <Home className="h-3 w-3" />
            </button>
            {treePath
              .split("/")
              .filter(Boolean)
              .map((part, idx, arr) => {
                const path = arr.slice(0, idx + 1).join("/");
                return (
                  <span key={path} className="flex items-center gap-1 shrink-0">
                    <ChevronRight className="h-3 w-3" />
                    <button onClick={() => setTreePath(path)} className="hover:text-foreground transition-colors">
                      {part}
                    </button>
                  </span>
                );
              })}
          </div>
        </div>
        <div className="flex-1 overflow-y-auto scrollbar-thin">
          {treeLoading ? (
            <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Reading snapshot contents…
            </div>
          ) : treeAt.length === 0 ? (
            <p className="px-3 py-6 text-xs text-muted-foreground text-center">No files.</p>
          ) : (
            <ul>
              {treePath && (
                <li>
                  <button
                    onClick={() => setTreePath(treePath.split("/").slice(0, -1).join("/"))}
                    className="w-full flex items-center gap-2 px-3 py-1.5 text-xs hover:bg-foreground/5 transition-colors"
                  >
                    <ArrowLeft className="h-3.5 w-3.5 text-muted-foreground" /> ..
                  </button>
                </li>
              )}
              {treeAt.map((node) => (
                <li key={node.path} className="group flex items-center hover:bg-foreground/5 transition-colors">
                  <button
                    onClick={() => node.type === "dir" && setTreePath(node.path)}
                    className="flex flex-1 items-center gap-2 px-3 py-1.5 text-xs min-w-0 text-left"
                  >
                    {node.type === "dir" ? (
                      <Folder className="h-3.5 w-3.5 shrink-0 text-blue-500" />
                    ) : (
                      <span className="h-3.5 w-3.5 shrink-0 rounded-sm border border-border" />
                    )}
                    <span className="truncate">{node.name}</span>
                    {node.type === "file" && (
                      <span className="text-muted-foreground text-[10px] shrink-0 ml-auto pr-1">
                        {formatSize(node.size ?? 0)}
                      </span>
                    )}
                  </button>
                  {node.type === "file" && (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button className="px-2 py-1 text-muted-foreground hover:text-foreground" title="File actions">
                          <MoreVertical className="h-3.5 w-3.5" />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="w-40">
                        <DropdownMenuItem onClick={() => void snapshotFileAction(detail, node, "preview")}>
                          <Eye className="h-3.5 w-3.5 mr-2" /> Preview
                        </DropdownMenuItem>
                        <DropdownMenuItem onClick={() => void snapshotFileAction(detail, node, "download")}>
                          <Download className="h-3.5 w-3.5 mr-2" /> Download
                        </DropdownMenuItem>
                        <DropdownMenuItem disabled={locked} onClick={() => void snapshotFileAction(detail, node, "copy")}>
                          <CopyPlus className="h-3.5 w-3.5 mr-2" /> Copy to workspace
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="border-t border-border px-3 py-2 text-[10px] text-muted-foreground">
          Browsing is read-only — the active workspace is never touched. “Copy to workspace” creates a separate working copy.
        </div>

        <ConfirmDialog
          open={!!confirmRestore}
          onOpenChange={(o) => !o && setConfirmRestore(null)}
          title={`Restore “${confirmRestore?.name ?? "snapshot"}”?`}
          description={`Created ${confirmRestore ? formatWhen(confirmRestore.createdAt) : ""} · ${confirmRestore?.totalFiles ?? 0} files · ${confirmRestore ? formatSize(confirmRestore.totalBytes) : ""}. Restoring REPLACES the current workspace with this snapshot (the current active snapshot is preserved and can itself be restored later).`}
          confirmLabel="Restore workspace"
          destructive
          loading={globalBusy}
          onConfirm={async () => {
            const row = confirmRestore;
            setConfirmRestore(null);
            if (row) await doRestore(row);
          }}
        />
        <ConfirmDialog
          open={!!confirmDelete}
          onOpenChange={(o) => !o && setConfirmDelete(null)}
          title={`Delete snapshot #${confirmDelete?.generation ?? ""}?`}
          description={`Created ${confirmDelete ? formatWhen(confirmDelete.createdAt) : ""} · ${confirmDelete?.totalFiles ?? 0} files. The manifest and any blobs referenced only by this snapshot are permanently removed. The active snapshot cannot be deleted.`}
          confirmLabel="Delete snapshot"
          destructive
          loading={busyId === confirmDelete?.id}
          onConfirm={async () => {
            const row = confirmDelete;
            setConfirmDelete(null);
            if (row) await doDelete(row);
          }}
        />
      </div>
    );
  }

  // ── LIST VIEW ──────────────────────────────────────────────────────
  return (
    <div className="flex h-full flex-col min-h-0 animate-fade-in">
      <div className="fluid-bar border-b border-border px-3 py-3 space-y-2">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5">
            <Button size="sm" variant="ghost" className="h-8 w-8 p-0" onClick={onBack} title="Back to files">
              <ArrowLeft className="h-4 w-4" />
            </Button>
            <h3 className="text-sm font-semibold flex items-center gap-1.5">
              <History className="h-4 w-4" /> Checkpoints
            </h3>
          </div>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void refresh()}
            disabled={loading}
            className="h-8 w-8 p-0"
            title="Refresh checkpoints"
            aria-label="Refresh checkpoints"
          >
            <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} />
          </Button>
        </div>
        {locked && (
          <p className="text-[10px] text-amber-600 bg-amber-500/10 border border-amber-500/20 rounded-md px-2 py-1.5">
            {WORKSPACE_LOCKED_MESSAGE}
          </p>
        )}
      </div>
      <div className="flex-1 overflow-y-auto scrollbar-thin">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading checkpoints…
          </div>
        ) : notConfigured && (providerState?.status === "connection_error" || providerState?.status === "invalid") ? (
          // A NETWORK/VALIDATION FAILURE IS NOT A MISSING KEY (§16.2): the
          // stored key still exists — surface the real reason + Retry.
          <div className="px-3 py-8 text-center text-xs text-muted-foreground space-y-2">
            {providerState.status === "invalid" ? (
              <ShieldOff className="h-5 w-5 mx-auto opacity-50" />
            ) : (
              <RefreshCw className="h-5 w-5 mx-auto opacity-50" />
            )}
            <p className="font-medium">
              {providerState.status === "invalid"
                ? "The Hugging Face token is not usable"
                : "Could not reach Hugging Face"}
            </p>
            <p className="text-[10px]">{providerState.reason ?? "Unexpected provider error"}</p>
            <p className="text-[10px]">Your saved key is still configured in Settings → API Keys.</p>
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-[10px]"
              onClick={() => {
                invalidateHfProvider();
              }}
            >
              <RefreshCw className="h-3 w-3" /> Retry
            </Button>
          </div>
        ) : notConfigured ? (
          <div className="px-3 py-8 text-center text-xs text-muted-foreground space-y-2">
            <Camera className="h-5 w-5 mx-auto opacity-50" />
            <p>Workspace snapshots need a Hugging Face token.</p>
            <p className="text-[10px]">Add one in Settings → API Keys → Hugging Face. Snapshots are stored in your own private HF dataset repo.</p>
          </div>
        ) : !rows || rows.length === 0 ? (
          <div className="px-3 py-8 text-center text-xs text-muted-foreground space-y-2">
            <Camera className="h-5 w-5 mx-auto opacity-50" />
            <p>No checkpoints yet.</p>
            <p className="text-[10px]">One is created automatically whenever the AI finishes, stops or is interrupted — or push one from the Files panel.</p>
          </div>
        ) : (
          <ul>
            {rows.map((row) => (
              <li key={row.id} className="flex items-center hover:bg-foreground/5 transition-colors border-b border-border/40">
                <div className="flex-1 px-3 py-2 min-w-0">
                  <div className="flex items-center gap-1.5">
                    {/* NAMING (PRD 2026-12-22 "fix Snapshot #0"): every row
                        carries a meaningful name (push-time reason/report or a
                        readable source+time fallback) — the generation only
                        rides along as a small badge for v3 rows. */}
                    <span className="text-xs font-medium truncate" title={row.name}>
                      {row.name
                        ?? (row.kind === "snapshot"
                          ? `Snapshot · ${formatWhen(row.createdAt)}`
                          : `Restore · ${formatWhen(row.createdAt)}`)}
                    </span>
                    {row.kind === "snapshot" && row.generation > 0 && (
                      <span className="rounded-full bg-muted px-1.5 text-[9px] font-semibold text-muted-foreground shrink-0">G{row.generation}</span>
                    )}
                    {row.active && (
                      <span className="rounded-full bg-primary/10 text-primary px-1.5 text-[9px] font-semibold shrink-0">ACTIVE</span>
                    )}
                    {row.protected && (
                      <span className="rounded-full bg-emerald-500/10 text-emerald-600 px-1.5 text-[9px] font-semibold shrink-0">PROTECTED</span>
                    )}
                    {row.kind === "restore" && (
                      <span className="rounded-full bg-muted px-1.5 text-[9px] font-semibold text-muted-foreground shrink-0">RESTORE</span>
                    )}
                  </div>
                  <p className="text-[10px] text-muted-foreground truncate">
                    {formatWhen(row.createdAt)}
                    {row.kind === "snapshot" ? ` · ${row.totalFiles} files · ${formatSize(row.totalBytes)} · ${row.source}` : ` · from snapshot ${row.restoredSnapshotId?.slice(0, 18)}…`}
                  </p>
                  {row.kind === "snapshot" && (
                    // COPY SNAPSHOT ID (PRD 2026-12-22): the id rides in a
                    // compact mono chip with its own copy icon — comfortable
                    // touch target on mobile, hover feedback on desktop,
                    // stopPropagation + preventDefault so it NEVER opens the
                    // checkpoint detail / restore flow by accident.
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        e.preventDefault();
                        void copySnapshotId(row);
                      }}
                      title={`Copy snapshot ID: ${row.id}`}
                      aria-label={`Copy snapshot ID ${row.id}`}
                      className="mt-0.5 inline-flex h-6 max-w-full items-center gap-1 rounded-md border border-border/60 px-1.5 font-mono text-[9px] leading-none text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none active:scale-95"
                    >
                      <span className="max-w-[130px] truncate">{row.id}</span>
                      {copiedId === row.id ? (
                        <Check className="h-3 w-3 shrink-0 text-emerald-600" aria-hidden />
                      ) : (
                        <Copy className="h-3 w-3 shrink-0 opacity-60" aria-hidden />
                      )}
                    </button>
                  )}
                </div>
                {row.kind === "snapshot" && rowKebab(row)}
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="border-t border-border px-3 py-2 text-[10px] text-muted-foreground">
        Checkpoints are verified snapshots in your Hugging Face repo — the active one can always be restored.
      </div>

      <ConfirmDialog
        open={!!confirmRestore}
        onOpenChange={(o) => !o && setConfirmRestore(null)}
        title={`Restore “${confirmRestore?.name ?? "snapshot"}”?`}
        description={`Created ${confirmRestore ? formatWhen(confirmRestore.createdAt) : ""} · ${confirmRestore?.totalFiles ?? 0} files · ${confirmRestore ? formatSize(confirmRestore.totalBytes) : ""}. Restoring REPLACES the current workspace with this snapshot (the current active snapshot is preserved and can itself be restored later).`}
        confirmLabel="Restore workspace"
        destructive
        loading={globalBusy}
        onConfirm={async () => {
          const row = confirmRestore;
          setConfirmRestore(null);
          if (row) await doRestore(row);
        }}
      />
      <ConfirmDialog
        open={!!confirmDelete}
        onOpenChange={(o) => !o && setConfirmDelete(null)}
        title={`Delete snapshot #${confirmDelete?.generation ?? ""}?`}
        description={`Created ${confirmDelete ? formatWhen(confirmDelete.createdAt) : ""} · ${confirmDelete?.totalFiles ?? 0} files. The manifest and any blobs referenced only by this snapshot are permanently removed. The active snapshot cannot be deleted.`}
        confirmLabel="Delete snapshot"
        destructive
        loading={busyId === confirmDelete?.id}
        onConfirm={async () => {
          const row = confirmDelete;
          setConfirmDelete(null);
          if (row) await doDelete(row);
        }}
      />
    </div>
  );
}
