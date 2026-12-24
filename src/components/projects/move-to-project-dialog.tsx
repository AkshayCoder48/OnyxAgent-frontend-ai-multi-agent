"use client";

import { useEffect, useState } from "react";
import { Check, FolderInput, FolderPlus, Loader2, MessageSquare } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { useConversations } from "@/hooks";
import { useProjectsStore, useVisibleProjects } from "@/lib/projects/store";
import { ProjectGlyph } from "./project-identity";
import { CreateProjectDialog } from "./create-project-dialog";

export interface MoveToProjectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  conversationId: string | null;
  conversationTitle?: string | null;
  currentProjectId?: string | null;
  onMoved?: (projectId: string | null) => void;
}

export function MoveToProjectDialog({
  open,
  onOpenChange,
  conversationId,
  conversationTitle,
  currentProjectId = null,
  onMoved,
}: MoveToProjectDialogProps) {
  const projects = useVisibleProjects();
  const refreshProjects = useProjectsStore((s) => s.refresh);
  const { moveConversationToProject } = useConversations();
  const [movingTarget, setMovingTarget] = useState<string | null>(null);
  // Nested Create-Project flow (UI-stabilization PRD §9.5): the empty state
  // used to be text-only — “Create one from the sidebar first” with no
  // action in the dialog itself.
  const [createOpen, setCreateOpen] = useState(false);

  useEffect(() => {
    if (open) {
      void refreshProjects();
    }
  }, [open, refreshProjects]);

  const handleMove = async (targetProjectId: string | null) => {
    if (!conversationId || movingTarget !== null) return;
    if ((currentProjectId ?? null) === targetProjectId) {
      onOpenChange(false);
      return;
    }
    setMovingTarget(targetProjectId ?? "__general__");
    try {
      const moved = await moveConversationToProject(conversationId, targetProjectId);
      if (moved) {
        onMoved?.(targetProjectId);
        onOpenChange(false);
      }
    } finally {
      setMovingTarget(null);
    }
  };

  const title = conversationTitle?.trim() || "Untitled conversation";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm gap-0 overflow-hidden p-0" data-testid="move-to-project-dialog">
        <DialogHeader className="border-border/70 border-b px-5 py-4 text-left">
          <div className="flex items-start gap-2.5">
            <span className="bg-muted text-foreground/80 mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg">
              <FolderInput className="h-4 w-4" aria-hidden />
            </span>
            <div className="min-w-0">
              <DialogTitle className="font-display text-base font-semibold tracking-tight">
                Move to project
              </DialogTitle>
              <DialogDescription className="truncate text-xs text-muted-foreground">
                {title}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="max-h-[55vh] space-y-1 overflow-y-auto px-3 py-3 scrollbar-thin">
          <button
            type="button"
            disabled={movingTarget !== null}
            onClick={() => void handleMove(null)}
            className={cn(
              "flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-left text-sm transition-colors",
              (currentProjectId ?? null) === null
                ? "bg-accent text-accent-foreground font-medium"
                : "text-foreground/85 hover:bg-foreground/5",
            )}
          >
            <span className="bg-foreground/[0.06] text-foreground/70 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg">
              <MessageSquare className="h-3.5 w-3.5" aria-hidden />
            </span>
            <span className="min-w-0 flex-1 truncate">General chats (No project)</span>
            {movingTarget === "__general__" ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
            ) : (currentProjectId ?? null) === null ? (
              <Check className="text-primary h-4 w-4 shrink-0" aria-hidden />
            ) : null}
          </button>

          {projects.length === 0 ? (
            <div className="px-3 py-5 text-center">
              <p className="text-muted-foreground text-xs">
                No projects yet.
              </p>
              <button
                type="button"
                disabled={movingTarget !== null}
                onClick={() => setCreateOpen(true)}
                className="bg-primary text-primary-foreground hover:bg-brand-hover mt-3 inline-flex h-9 w-full items-center justify-center gap-2 rounded-xl px-3 text-sm font-medium shadow-sm transition-colors"
              >
                <FolderPlus className="h-4 w-4" aria-hidden />
                Create project
              </button>
            </div>
          ) : (
            projects.map((p) => {
              const isCurrent = currentProjectId === p.id;
              const isBusy = movingTarget === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  disabled={movingTarget !== null}
                  onClick={() => void handleMove(p.id)}
                  className={cn(
                    "flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-left text-sm transition-colors",
                    isCurrent
                      ? "bg-accent text-accent-foreground font-medium"
                      : "text-foreground/85 hover:bg-foreground/5",
                  )}
                >
                  <ProjectGlyph
                    iconKey={p.icon}
                    accent={p.accent_color}
                    size={28}
                    className="shrink-0"
                  />
                  <span className="min-w-0 flex-1 truncate">{p.name}</span>
                  {isBusy ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
                  ) : isCurrent ? (
                    <Check className="text-primary h-4 w-4 shrink-0" aria-hidden />
                  ) : null}
                </button>
              );
            })
          )}
        </div>

        {/* FOOTER (audit: the modal had no Cancel — the only exit was the
            corner ×). Explicit footer action matching Export conversation. */}
        <DialogFooter className="border-border/70 border-t px-5 py-3.5 sm:flex-row sm:justify-end">
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={movingTarget !== null}
            className="h-9 w-full sm:w-auto"
          >
            Cancel
          </Button>
        </DialogFooter>
      </DialogContent>
      {/* Nested create flow — the new project lands in the shared projects
          store, so the list above re-renders live; refresh on close covers
          any store that settles asynchronously. */}
      <CreateProjectDialog
        open={createOpen}
        onOpenChange={(next) => {
          setCreateOpen(next);
          if (!next) void refreshProjects();
        }}
      />
    </Dialog>
  );
}
