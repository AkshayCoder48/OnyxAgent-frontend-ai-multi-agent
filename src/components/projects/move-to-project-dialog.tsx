"use client";

import { useEffect, useState } from "react";
import { Check, FolderInput, Loader2, MessageSquare } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { useConversations } from "@/hooks";
import { useProjectsStore, useVisibleProjects } from "@/lib/projects/store";
import { ProjectGlyph } from "./project-identity";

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
          <div className="flex items-center gap-2.5">
            <span className="bg-muted text-foreground/80 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg">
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
            <p className="text-muted-foreground px-3 py-5 text-center text-xs">
              No active projects yet. Create one from the sidebar first.
            </p>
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
      </DialogContent>
    </Dialog>
  );
}
