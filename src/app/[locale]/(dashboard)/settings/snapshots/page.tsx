"use client";

/**
 * SETTINGS → SNAPSHOTS & BLOBS (user directive 2026-12-23: "Add a dedicated
 * tab in settings called snapshots and blobs, add there related settings
 * like merge snapshots, delete clean snapshots and etc, and option to stop
 * auto push of snapshots").
 *
 * The workspace time-machine control room:
 *   · Automation  — stop/resume the automatic snapshot PUSH (auto-persist)
 *                  and the boot-time auto-RETRIEVE.
 *   · Snapshots   — every snapshot with integrity state; verify, restore,
 *                  delete, multi-select delete, bulk "clean partial", and
 *                  MERGE (fusion) with conflict-safe resolution.
 *   · Blobs       — storage stats + orphan-blob garbage collection.
 *
 * All operations run against the REAL time-machine service (the snapshot
 * engine behind the workspace umbrella's persistence suite) — no UI-only
 * placeholders.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Copy,
  Database,
  Layers,
  Loader2,
  GitMerge,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  XCircle,
} from "lucide-react";
import { toast } from "sonner";

import { Badge, Button, Switch } from "@/components/ui";
import { SectionCard } from "@/components/settings/settings-section";
import { useAuth } from "@/hooks";
import { settingsService } from "@/lib/services";
import { cn } from "@/lib/utils";
import {
  listSnapshots,
  getSnapshot,
  deleteSnapshot,
  verifySnapshotIntegrity,
  restoreSnapshot,
  fuseSnapshots,
  snapshotBlobStats,
  cleanOrphanBlobs,
} from "@/lib/workspace-time-machine/service";
import { snapshotOpfsDir, type SnapshotListEntry } from "@/lib/workspace-time-machine/types";
import { readFile } from "@/lib/storage/opfs";
import type { ConflictPolicy } from "@/lib/workspace-time-machine/fusion";

function formatBytes(bytes: number): string {
  if (!bytes) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${(bytes / 1073741824).toFixed(2)} GB`;
}

function formatWhen(at: number): string {
  const d = new Date(at);
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

const INTEGRITY_META: Record<
  SnapshotListEntry["integrity"]["status"],
  { label: string; className: string; icon: React.ReactNode }
> = {
  verified: {
    label: "Verified",
    className: "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
    icon: <ShieldCheck className="h-3 w-3" aria-hidden />,
  },
  partial: {
    label: "Partial",
    className: "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400",
    icon: <AlertTriangle className="h-3 w-3" aria-hidden />,
  },
  mismatch: {
    label: "Mismatch",
    className: "border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400",
    icon: <XCircle className="h-3 w-3" aria-hidden />,
  },
  unverified: {
    label: "Unverified",
    className: "border-border bg-muted text-muted-foreground",
    icon: <Layers className="h-3 w-3" aria-hidden />,
  },
};

export default function SnapshotsSettingsPage() {
  const { user } = useAuth();
  const [snapshots, setSnapshots] = useState<SnapshotListEntry[]>([]);
  const [stats, setStats] = useState<{ snapshots: number; files: number; bytes: number; blobDirs: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [autoPush, setAutoPush] = useState(true);
  const [autoRetrieve, setAutoRetrieve] = useState(true);
  // Whether a Hugging Face token is stored (same presence flag the API Keys
  // tab gates its snapshot toggles on) — the push/retrieve automation below
  // is impossible without it.
  const [hfTokenPresent, setHfTokenPresent] = useState(false);
  const [fusionPolicy, setFusionPolicy] = useState<ConflictPolicy>("latest");
  const [fusionBusy, setFusionBusy] = useState(false);

  const load = useCallback(async () => {
    if (!user) return;
    setLoading(true);
    try {
      const [rows, s, settings] = await Promise.all([
        listSnapshots(user.id),
        snapshotBlobStats(user.id),
        settingsService.get(user.id),
      ]);
      rows.sort((a, b) => b.created_at - a.created_at);
      setSnapshots(rows);
      setStats(s);
      setAutoPush(settings.auto_workspace_persist !== false);
      setAutoRetrieve(settings.auto_workspace_retrieve !== false);
      setHfTokenPresent(settings.hf_token_present === true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load snapshots");
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    void load();
  }, [load]);

  const persistToggle = useCallback(
    async (key: "auto_workspace_persist" | "auto_workspace_retrieve", value: boolean) => {
      if (!user) return;
      try {
        if (key === "auto_workspace_persist") {
          await settingsService.update(user.id, { auto_workspace_persist: value });
        } else {
          await settingsService.update(user.id, { auto_workspace_retrieve: value });
        }
        toast.success(
          key === "auto_workspace_persist"
            ? value
              ? "Auto-push of snapshots resumed — workspaces checkpoint to the cloud after each run."
              : "Auto-push of snapshots STOPPED — only explicit Push Workspace calls save the workspace now."
            : value
              ? "Auto-retrieve on app start enabled."
              : "Auto-retrieve on app start disabled.",
        );
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Could not save the setting");
        // Revert the visual state on failure.
        if (key === "auto_workspace_persist") setAutoPush(!value);
        else setAutoRetrieve(!value);
      }
    },
    [user],
  );

  const toggleSelected = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const verifyOne = async (id: string) => {
    if (!user) return;
    setBusy(`verify:${id}`);
    try {
      const row = await getSnapshot(user.id, id);
      if (!row) throw new Error("snapshot not found");
      const integrity = await verifySnapshotIntegrity(row, async (uid, snapId, path) => {
        const blob = await readFile(`${snapshotOpfsDir(uid, snapId)}/${path}`);
        return new Uint8Array(await blob.arrayBuffer());
      });
      if (integrity.status === "verified") {
        toast.success(`Snapshot verified — all ${integrity.filesChecked} files checked out.`);
      } else if (integrity.status === "partial") {
        toast.warning(`Snapshot is partial — ${integrity.filesChecked} of ${row.manifest.length} files checked.`);
      } else {
        toast.error(`Snapshot integrity mismatch: ${integrity.mismatches.slice(0, 3).join(", ")}`);
      }
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Verification failed");
    } finally {
      setBusy(null);
    }
  };

  const restoreOne = async (id: string) => {
    if (!user) return;
    setBusy(`restore:${id}`);
    try {
      const result = await restoreSnapshot({ userId: user.id, snapshotId: id, mode: "workspace", paths: [] });
      toast.success(
        `Restored ${result.restored.length} files to the live workspace (recovery point ${result.recoveryPointId ?? "n/a"} created first).`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Restore failed");
    } finally {
      setBusy(null);
    }
  };

  const deleteOne = async (id: string) => {
    if (!user) return;
    setBusy(`delete:${id}`);
    try {
      const ok = await deleteSnapshot(user.id, id);
      if (ok) {
        toast.success("Snapshot and its blobs deleted.");
        setSelected((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        await load();
      } else {
        toast.error("Snapshot not found (already deleted?)");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Delete failed");
    } finally {
      setBusy(null);
    }
  };

  const deleteSelected = async () => {
    if (!user || selected.size === 0) return;
    setBusy("bulk-delete");
    try {
      let removed = 0;
      for (const id of selected) {
        if (await deleteSnapshot(user.id, id)) removed += 1;
      }
      toast.success(`Deleted ${removed} of ${selected.size} selected snapshots.`);
      setSelected(new Set());
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Bulk delete failed");
    } finally {
      setBusy(null);
    }
  };

  const cleanPartial = async () => {
    if (!user) return;
    const partials = snapshots.filter((s) => s.partial || s.integrity.status === "mismatch");
    if (partials.length === 0) {
      toast.info("No partial or mismatched snapshots to clean.");
      return;
    }
    setBusy("clean-partial");
    try {
      let removed = 0;
      for (const s of partials) {
        if (await deleteSnapshot(user.id, s.id)) removed += 1;
      }
      toast.success(`Cleaned ${removed} partial/mismatched snapshot(s).`);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Clean failed");
    } finally {
      setBusy(null);
    }
  };

  const mergeSelected = async () => {
    if (!user || selected.size < 2) return;
    setFusionBusy(true);
    try {
      const result = await fuseSnapshots({
        userId: user.id,
        snapshotIds: [...selected],
        policy: fusionPolicy,
      });
      if (result.ok && result.row) {
        toast.success(
          `Fused snapshot "${result.row.name}" created — ${result.mergedFiles} files merged (${result.identicalDuplicates} identical duplicates auto-merged). Originals preserved.`,
        );
        setSelected(new Set());
        await load();
      } else {
        // Conflicts surfaced honestly — never silently overwritten.
        const unresolved = result.unresolved ?? [];
        toast.error(result.error ?? "Fusion failed", {
          description:
            unresolved.length > 0
              ? `Conflicting files: ${unresolved.slice(0, 6).join(", ")}${unresolved.length > 6 ? "…" : ""}. Pick "Newest source wins" and retry, or resolve per-file.`
              : undefined,
          duration: 12000,
        });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Fusion failed");
    } finally {
      setFusionBusy(false);
    }
  };

  const gcBlobs = async () => {
    if (!user) return;
    setBusy("gc");
    try {
      const removed = await cleanOrphanBlobs(user.id);
      if (removed.length === 0) toast.info("No orphan blobs found — storage is clean.");
      else toast.success(`Removed ${removed.length} orphan blob directory(ies).`);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "GC failed");
    } finally {
      setBusy(null);
    }
  };

  const copyId = async (id: string) => {
    try {
      await navigator.clipboard.writeText(id);
      toast.success("Snapshot ID copied.");
    } catch {
      toast.error("Clipboard unavailable.");
    }
  };

  const selectedCount = selected.size;
  const canMerge = selectedCount >= 2;
  const totalSelectedBytes = useMemo(
    () => snapshots.filter((s) => selected.has(s.id)).reduce((n, s) => n + s.total_bytes, 0),
    [snapshots, selected],
  );
  // Blob GC is pointless with nothing stored — disable while stats are all
  // zero (or not yet loaded).
  const statsAllZero =
    !stats || (stats.snapshots === 0 && stats.files === 0 && stats.bytes === 0 && stats.blobDirs === 0);

  if (loading) {
    return (
      <div className="text-muted-foreground flex min-h-40 items-center justify-center">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />
        Loading snapshots…
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <SectionCard
        title="Automation"
        description="When the workspace is checkpointed to the cloud and restored back."
      >
        <div className="divide-border divide-y">
          <div className="flex items-center gap-4 p-4">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">Auto-push snapshots</p>
              <p className="text-muted-foreground text-[12px] leading-snug">
                Push a workspace snapshot to your Hugging Face repo after every run
                (and before sandbox rotation). Turn OFF to stop auto pushes — only
                explicit <span className="font-mono">push_workspace</span> calls will save.
              </p>
            </div>
            <Switch
              checked={autoPush}
              onCheckedChange={(v) => {
                setAutoPush(v);
                void persistToggle("auto_workspace_persist", v);
              }}
              disabled={!hfTokenPresent}
              aria-label="Toggle automatic snapshot push"
            />
          </div>
          <div className="flex items-center gap-4 p-4">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">Auto-retrieve on app start</p>
              <p className="text-muted-foreground text-[12px] leading-snug">
                Restore the latest snapshot into an empty sandbox when the app boots
                (never overwrites a sandbox that already holds work). Also guards
                mid-run sandbox resets.
              </p>
            </div>
            <Switch
              checked={autoRetrieve}
              onCheckedChange={(v) => {
                setAutoRetrieve(v);
                void persistToggle("auto_workspace_retrieve", v);
              }}
              disabled={!hfTokenPresent}
              aria-label="Toggle automatic workspace retrieval"
            />
          </div>
        </div>
        {!hfTokenPresent && (
          <p className="flex items-start gap-1.5 px-4 pb-4 text-[11px] leading-snug text-amber-600 dark:text-amber-400">
            <AlertTriangle className="mt-px h-3 w-3 shrink-0" aria-hidden />
            Requires a Hugging Face token (Settings → API Keys) — snapshots back up to your workspace.
          </p>
        )}
      </SectionCard>

      <SectionCard
        title="Snapshots"
        description="Every workspace checkpoint with its integrity state. Verify before trusting; restore rolls the live workspace back (a recovery point is created first)."
        action={
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => void load()} disabled={busy !== null}>
              <RefreshCw className={cn("mr-1.5 h-3.5 w-3.5", loading && "animate-spin")} aria-hidden />
              Refresh
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void cleanPartial()}
              disabled={busy !== null || snapshots.length === 0}
              title="Delete every partial or integrity-mismatched snapshot"
            >
              <Trash2 className="mr-1.5 h-3.5 w-3.5" aria-hidden />
              Clean partial
            </Button>
          </div>
        }
      >
        {snapshots.length === 0 ? (
          <p className="text-muted-foreground p-6 text-center text-sm">
            No snapshots yet — they appear here after the first workspace checkpoint.
          </p>
        ) : (
          <div className="divide-border divide-y">
            {/* Fusion toolbar */}
            <div className="bg-muted/30 flex flex-wrap items-center gap-2 border-b p-3">
              <GitMerge className="text-muted-foreground h-4 w-4" aria-hidden />
              <span className="text-muted-foreground mr-auto text-[12px]">
                {selectedCount === 0
                  ? "Select 2+ snapshots to merge (fusion) or bulk-delete."
                  : `${selectedCount} selected · ${formatBytes(totalSelectedBytes)}`}
              </span>
              <label className="text-muted-foreground flex items-center gap-1.5 text-[12px]">
                <input
                  type="radio"
                  name="fusion-policy"
                  checked={fusionPolicy === "latest"}
                  onChange={() => setFusionPolicy("latest")}
                  className="accent-foreground"
                />
                Newest wins
              </label>
              <label className="text-muted-foreground flex items-center gap-1.5 text-[12px]">
                <input
                  type="radio"
                  name="fusion-policy"
                  checked={fusionPolicy === "identical"}
                  onChange={() => setFusionPolicy("identical")}
                  className="accent-foreground"
                />
                Identical only
              </label>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void mergeSelected()}
                disabled={!canMerge || fusionBusy}
              >
                {fusionBusy ? (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden />
                ) : (
                  <GitMerge className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                )}
                Merge
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="text-destructive hover:text-destructive"
                onClick={() => void deleteSelected()}
                disabled={selectedCount === 0 || busy !== null}
              >
                <Trash2 className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                Delete selected
              </Button>
            </div>
            {snapshots.map((s) => {
              const meta = INTEGRITY_META[s.integrity.status] ?? INTEGRITY_META.unverified!;
              const isSel = selected.has(s.id);
              return (
                <div
                  key={s.id}
                  className={cn(
                    "flex flex-wrap items-center gap-3 p-4 transition-colors",
                    isSel && "bg-primary/5",
                  )}
                >
                  <input
                    type="checkbox"
                    checked={isSel}
                    onChange={() => toggleSelected(s.id)}
                    aria-label={`Select snapshot ${s.name}`}
                    className="accent-foreground h-4 w-4"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="truncate text-sm font-medium">{s.name}</p>
                      <Badge variant="outline" className="text-[10px] uppercase">
                        {s.kind}
                      </Badge>
                      <span
                        className={cn(
                          "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium",
                          meta.className,
                        )}
                        title={`Integrity: ${s.integrity.status}${s.integrity.verifiedAt ? ` (checked ${formatWhen(Date.parse(s.integrity.verifiedAt))})` : ""}`}
                      >
                        {meta.icon}
                        {meta.label}
                      </span>
                    </div>
                    <p className="text-muted-foreground mt-0.5 font-mono text-[11px]">
                      {s.id} · {s.file_count} files · {formatBytes(s.total_bytes)} ·{" "}
                      {formatWhen(s.created_at)}
                      {s.conversation_id ? ` · chat ${s.conversation_id.slice(0, 8)}` : ""}
                    </p>
                    {s.description ? (
                      <p className="text-muted-foreground mt-0.5 truncate text-[11px]">{s.description}</p>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void copyId(s.id)}
                      title="Copy snapshot ID"
                      aria-label={`Copy ID of ${s.name}`}
                    >
                      <Copy className="h-3.5 w-3.5" aria-hidden />
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void verifyOne(s.id)}
                      disabled={busy !== null}
                      title="Re-verify every file hash against the stored blobs"
                    >
                      {busy === `verify:${s.id}` ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                      ) : (
                        <ShieldCheck className="h-3.5 w-3.5" aria-hidden />
                      )}
                      Verify
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void restoreOne(s.id)}
                      disabled={busy !== null}
                      title="Restore this snapshot into the live workspace (creates a recovery point first)"
                    >
                      {busy === `restore:${s.id}` ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                      ) : (
                        <RotateCcw className="h-3.5 w-3.5" aria-hidden />
                      )}
                      Restore
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-destructive hover:text-destructive"
                      onClick={() => void deleteOne(s.id)}
                      disabled={busy !== null}
                      aria-label={`Delete ${s.name}`}
                      title="Delete this snapshot and its blobs"
                    >
                      {busy === `delete:${s.id}` ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" aria-hidden />
                      )}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </SectionCard>

      <SectionCard
        title="Blob storage"
        description="Snapshots store file blobs in your browser's private storage."
        action={
          <Button
            variant="outline"
            size="sm"
            onClick={() => void gcBlobs()}
            disabled={busy !== null || statsAllZero}
          >
            {busy === "gc" ? (
              <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden />
            ) : (
              <Database className="mr-1.5 h-3.5 w-3.5" aria-hidden />
            )}
            Clean orphan blobs
          </Button>
        }
      >
        <div className="grid grid-cols-2 gap-4 p-4 sm:grid-cols-4">
          {[
            { label: "Snapshots", value: stats ? String(stats.snapshots) : "—" },
            { label: "Files stored", value: stats ? String(stats.files) : "—" },
            { label: "Total size", value: stats ? formatBytes(stats.bytes) : "—" },
            {
              label: "Blob dirs",
              value: stats ? String(stats.blobDirs) : "—",
              hint:
                (stats?.blobDirs ?? 0) > (stats?.snapshots ?? 0)
                  ? `${(stats?.blobDirs ?? 0) - (stats?.snapshots ?? 0)} orphan dir(s) — run Clean orphan blobs`
                  : undefined,
            },
          ].map((cell) => (
            <div key={cell.label} className="rounded-lg border border-dashed p-3">
              <p className="text-lg font-semibold tabular-nums">{cell.value}</p>
              <p className="text-muted-foreground text-[11px]">{cell.label}</p>
              {cell.hint ? (
                <p className="mt-1 flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400">
                  <AlertTriangle className="h-3 w-3" aria-hidden />
                  {cell.hint}
                </p>
              ) : null}
            </div>
          ))}
        </div>
      </SectionCard>
    </div>
  );
}
