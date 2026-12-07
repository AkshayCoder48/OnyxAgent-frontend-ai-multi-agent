"use client";

import * as React from "react";
import { toast } from "sonner";
import { Copy, Loader2, Pencil, Trash2 } from "lucide-react";
import { kbDelete, kbGet, kbUpdate, type KBItem, type KBItemSummary, type KBClients } from "@/lib/onyxbase/kb-store";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { KBItemForm } from "./kb-item-form";
import { formatDateTime, kbErrorMessage, timeAgo } from "./kb-shared";

interface KBItemDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  clients: KBClients;
  itemId: string | null;
  /** Summary of the opened row — powers the header instantly while kbGet runs. */
  summary: KBItemSummary | null;
  /** Open straight into edit mode (card "Edit" action). */
  initialEdit?: boolean;
  onSaved: () => void;
  onDeleted: () => void;
}

/**
 * Knowledge document detail dialog — read-only view (with copy) plus an
 * edit mode (title / content) backed by kbUpdate (ingest-new-then-delete-
 * old — a failed edit never destroys the original). Full text is fetched
 * lazily via kbGet (the document's chunks joined) each time it opens.
 */
export function KBItemDialog({
  open,
  onOpenChange,
  clients,
  itemId,
  summary,
  initialEdit = false,
  onSaved,
  onDeleted,
}: KBItemDialogProps) {
  const [item, setItem] = React.useState<KBItem | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [editing, setEditing] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [deleting, setDeleting] = React.useState(false);
  const [deleteOpen, setDeleteOpen] = React.useState(false);

  // Fetch the full document (text joined from chunks) each time it opens.
  React.useEffect(() => {
    if (!open || !itemId) return;
    let cancelled = false;
    setItem(null);
    setLoading(true);
    setLoadError(null);
    setEditing(initialEdit);
    (async () => {
      try {
        const full = await kbGet(clients, itemId);
        if (cancelled) return;
        if (!full) {
          setLoadError("This item could not be found — it may have been deleted elsewhere.");
        } else {
          setItem(full);
        }
      } catch (e) {
        if (!cancelled) setLoadError(kbErrorMessage(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, itemId, clients, initialEdit]);

  /** What the header shows — the loaded item, else the row summary. */
  const display: KBItemSummary | null = item ?? summary;

  async function handleCopy() {
    if (!item) return;
    try {
      await navigator.clipboard.writeText(item.content);
      toast.success("Copied to clipboard", { description: item.title });
    } catch (e) {
      toast.error("Copy failed", { description: kbErrorMessage(e) });
    }
  }

  async function handleSave(values: { title: string; content: string }) {
    if (!itemId) return;
    setSaving(true);
    try {
      const updated = await kbUpdate(clients, itemId, values);
      setItem({ ...updated, content: values.content });
      setEditing(false);
      toast.success("Knowledge updated", { description: updated.title });
      onSaved();
    } catch (e) {
      toast.error("Could not update knowledge", { description: kbErrorMessage(e) });
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!itemId) return;
    setDeleting(true);
    try {
      await kbDelete(clients, itemId);
      toast.success("Knowledge deleted", { description: display?.title ?? undefined });
      setDeleteOpen(false);
      onOpenChange(false);
      onDeleted();
    } catch (e) {
      toast.error("Could not delete knowledge", { description: kbErrorMessage(e) });
    } finally {
      setDeleting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[min(85dvh,calc(var(--vvh,100dvh)-24px))] sm:max-h-[min(85dvh,calc(var(--vvh,100dvh)-32px))] flex-col overflow-hidden p-0 sm:max-w-2xl">
        <DialogHeader className="border-b px-6 py-4">
          <DialogTitle className="truncate">{display?.title ?? "Knowledge item"}</DialogTitle>
          <DialogDescription className="flex flex-wrap items-center gap-2">
            {display ? (
              <>
                {item?.chunks != null ? <span>{item.chunks} chunks</span> : null}
                {item?.chunks != null ? <span aria-hidden>·</span> : null}
                <span>Updated {timeAgo(display.updatedAt)}</span>
              </>
            ) : (
              <span>From the workspace Knowledge Base</span>
            )}
          </DialogDescription>
        </DialogHeader>

        {editing ? (
          <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-6 py-5">
            {item ? (
              <KBItemForm
                key={`kb-edit-form-${item.id}`}
                initial={{
                  title: item.title,
                  content: item.content,
                }}
                submitLabel="Save changes"
                submitting={saving}
                onSubmit={handleSave}
                onCancel={() => setEditing(false)}
              />
            ) : (
              <div className="flex items-center justify-center py-10 text-muted-foreground">
                <Loader2 aria-hidden className="mr-2 h-4 w-4 animate-spin" />
                Loading item…
              </div>
            )}
          </div>
        ) : (
          <>
            <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-6 py-5">
              {loading ? (
                <div className="flex items-center justify-center py-10 text-muted-foreground">
                  <Loader2 aria-hidden className="mr-2 h-4 w-4 animate-spin" />
                  Loading item…
                </div>
              ) : loadError ? (
                <p className="rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">
                  {loadError}
                </p>
              ) : item ? (
                <div className="space-y-5">
                  <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-muted-foreground">
                    <span>
                      <span className="text-foreground/70">Created</span>{" "}
                      {formatDateTime(item.createdAt)}
                    </span>
                    <span>
                      <span className="text-foreground/70">Updated</span>{" "}
                      {formatDateTime(item.updatedAt)}
                    </span>
                    <span>
                      <span className="text-foreground/70">Size</span>{" "}
                      {(item.size ?? 0).toLocaleString()} chars
                    </span>
                    {item.chunks != null ? (
                      <span>
                        <span className="text-foreground/70">Chunks</span> {item.chunks}
                      </span>
                    ) : null}
                  </div>

                  <div className="rounded-lg border bg-muted/40 p-4">
                    <p className="text-sm leading-relaxed break-words whitespace-pre-wrap text-foreground/90">
                      {item.content || "This item has no content."}
                    </p>
                  </div>
                </div>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t px-6 py-4">
              <Button
                variant="ghost"
                size="sm"
                className="text-destructive hover:text-destructive"
                onClick={() => setDeleteOpen(true)}
                disabled={!display || deleting}
              >
                <Trash2 aria-hidden />
                Delete
              </Button>
              <div className="flex items-center gap-2">
                <Button variant="outline" size="sm" onClick={handleCopy} disabled={!item}>
                  <Copy aria-hidden />
                  Copy
                </Button>
                <Button size="sm" onClick={() => setEditing(true)} disabled={!item || saving}>
                  <Pencil aria-hidden />
                  Edit
                </Button>
              </div>
            </div>
          </>
        )}
      </DialogContent>

      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this knowledge?</AlertDialogTitle>
            <AlertDialogDescription>
              “{display?.title ?? "This item"}” will be permanently removed from the workspace
              Knowledge Base. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                // Keep the dialog open while the delete runs (no auto-close flash).
                e.preventDefault();
                void handleDelete();
              }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {deleting ? <Loader2 aria-hidden className="animate-spin" /> : <Trash2 aria-hidden />}
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Dialog>
  );
}
