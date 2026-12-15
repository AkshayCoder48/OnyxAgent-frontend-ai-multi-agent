"use client";

import { useMemo, useState } from "react";
import { Eye, EyeOff, MessageSquare, Search, Trash2 } from "lucide-react";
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
import { cn } from "@/lib/utils";
import type { Conversation } from "@/types";
import {
  filterHiddenConversations,
  formatHiddenActivity,
  getPrivateKeyboardProps,
} from "@/lib/chat/privacy";

export interface HiddenChatsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hiddenConversations: Conversation[];
  currentConversationId: string | null;
  onSelect: (id: string) => void;
  onUnhide: (id: string) => void;
  onDelete: (id: string) => void;
}

/**
 * Dedicated Hidden Chats manager inside chat management.
 *
 * Allows users to view hidden conversations, search them (with private
 * keyboard mode enabled), open any hidden conversation, unhide it back to
 * regular chat history preserving its original ID, or permanently delete it.
 */
export function HiddenChatsDialog({
  open,
  onOpenChange,
  hiddenConversations,
  currentConversationId,
  onSelect,
  onUnhide,
  onDelete,
}: HiddenChatsDialogProps) {
  const [query, setQuery] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<Conversation | null>(null);

  const visibleHidden = useMemo(
    () => filterHiddenConversations(hiddenConversations, query),
    [hiddenConversations, query],
  );

  const privateSearchProps = useMemo(
    () => getPrivateKeyboardProps(true, "hidden-chats-search"),
    [],
  );

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next) setQuery("");
          onOpenChange(next);
        }}
      >
        <DialogContent
          className="flex max-h-[82vh] max-w-lg flex-col gap-0 overflow-hidden p-0"
          data-testid="hidden-chats-dialog"
        >
          <DialogHeader className="border-border/70 border-b px-5 py-4 text-left">
            <div className="flex items-center gap-2">
              <span className="bg-muted text-foreground/80 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg">
                <EyeOff className="h-4 w-4" aria-hidden />
              </span>
              <div className="min-w-0">
                <DialogTitle className="font-display text-base font-semibold tracking-tight">
                  Hidden Chats
                </DialogTitle>
                <DialogDescription className="text-muted-foreground text-xs">
                  Hidden from your regular chat list and search. Still saved locally (not deleted or automatically encrypted).
                </DialogDescription>
              </div>
            </div>
          </DialogHeader>

          <div className="border-border/60 border-b px-5 py-3">
            <div className="relative">
              <Search className="text-muted-foreground/60 pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search hidden chats"
                aria-label="Search hidden conversations"
                {...privateSearchProps}
                className="border-border bg-background placeholder:text-muted-foreground/60 focus:border-primary/40 h-9 w-full rounded-lg border pr-3 pl-8 text-[13px] outline-none transition-colors"
              />
            </div>
          </div>

          <div className="min-h-[180px] flex-1 overflow-y-auto px-3 py-3 scrollbar-thin">
            {visibleHidden.length === 0 ? (
              <div className="flex flex-col items-center justify-center px-4 py-10 text-center">
                <span
                  aria-hidden
                  className="bg-muted text-muted-foreground mb-3 flex h-11 w-11 items-center justify-center rounded-full"
                >
                  <EyeOff className="h-5 w-5" />
                </span>
                <p className="text-foreground text-sm font-medium">
                  {query.trim() ? "No matching hidden chats" : "No hidden chats"}
                </p>
                <p className="text-muted-foreground mt-1 max-w-xs text-xs">
                  {query.trim()
                    ? "Try a different title search."
                    : "Use Hide Chat from any conversation's menu to move it out of your regular chat list without deleting it."}
                </p>
              </div>
            ) : (
              <div className="space-y-1" role="list" aria-label="Hidden conversations">
                {visibleHidden.map((conversation) => {
                  const isActive = conversation.id === currentConversationId;
                  const title = conversation.title?.trim() || "Untitled conversation";
                  const activity = formatHiddenActivity(
                    conversation.updated_at || conversation.created_at,
                  );
                  return (
                    <div
                      key={conversation.id}
                      role="listitem"
                      className={cn(
                        "group flex items-center gap-2 rounded-xl border px-3 py-2.5 transition-colors",
                        isActive
                          ? "bg-accent border-primary/45 text-accent-foreground"
                          : "border-transparent hover:bg-foreground/5",
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          onSelect(conversation.id);
                          onOpenChange(false);
                        }}
                        className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                      >
                        <MessageSquare
                          className={cn(
                            "h-4 w-4 shrink-0",
                            isActive ? "text-primary" : "text-foreground/45",
                          )}
                          aria-hidden
                        />
                        <div className="min-w-0 flex-1">
                          <p className="text-foreground truncate text-sm font-medium">
                            {title}
                          </p>
                          <p className="text-muted-foreground text-[11px]">
                            Last activity · {activity}
                          </p>
                        </div>
                      </button>

                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => onUnhide(conversation.id)}
                          className="text-foreground/80 hover:text-foreground h-8 gap-1.5 rounded-lg px-2.5 text-xs"
                          title="Unhide chat"
                          aria-label={`Unhide ${title}`}
                        >
                          <Eye className="h-3.5 w-3.5" aria-hidden />
                          <span>Unhide</span>
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => setDeleteTarget(conversation)}
                          className="text-muted-foreground hover:text-destructive hover:bg-destructive/10 h-8 w-8 rounded-lg p-0"
                          title="Permanently delete chat"
                          aria-label={`Permanently delete ${title}`}
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden />
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(next) => {
          if (!next) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Permanently delete hidden chat?</AlertDialogTitle>
            <AlertDialogDescription>
              &ldquo;{deleteTarget?.title?.trim() || "Untitled conversation"}&rdquo; and all of its
              messages and attachments will be permanently removed. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => {
                if (deleteTarget) {
                  onDelete(deleteTarget.id);
                  setDeleteTarget(null);
                }
              }}
            >
              Delete permanently
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
