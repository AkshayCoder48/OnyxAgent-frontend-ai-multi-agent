"use client";

/**
 * /hiddens — the hidden-chats route (user directive 2026-12-17: hidden chats
 * live BEHIND A ROUTE, not behind a dialog/eye button in the chat list).
 *
 * Lists every hidden conversation: search (private keyboard mode), open
 * (→ /hiddens/<chatId>), unhide (back to the regular list), delete.
 * Hiding itself is ONLY possible via the /hide slash command in the
 * composer — there is no direct option anywhere else.
 */

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, Eye, EyeOff, MessageSquare, Search, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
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
import { Skeleton } from "@/components/ui";
import { useConversations } from "@/hooks";
import { useConversationStore } from "@/stores";
import { cn } from "@/lib/utils";
import type { Conversation } from "@/types";
import { filterHiddenConversations, formatHiddenActivity, getPrivateKeyboardProps } from "@/lib/chat/privacy";

export default function HiddenChatsPage() {
  const router = useRouter();
  const {
    hiddenConversations,
    currentConversationId,
    isLoading,
    fetchConversations,
    unhideConversation,
    deleteConversation,
  } = useConversations();
  const [query, setQuery] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<Conversation | null>(null);
  const isTemporaryMode = useConversationStore((s) => s.isTemporaryMode);

  useEffect(() => {
    fetchConversations();
  }, [fetchConversations]);

  const visibleHidden = useMemo(
    () => filterHiddenConversations(hiddenConversations, query),
    [hiddenConversations, query],
  );
  const privateSearchProps = useMemo(
    () => getPrivateKeyboardProps(true, "hidden-chats-page-search"),
    [],
  );

  return (
    <div className="bg-background flex min-h-dvh flex-col">
      {/* Header */}
      <header className="border-border/70 bg-background/95 supports-[backdrop-filter]:bg-background/80 sticky top-0 z-10 border-b backdrop-blur">
        <div className="mx-auto flex max-w-2xl items-center gap-3 px-4 py-4">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => router.push("/en/chat")}
            className="h-8 w-8 shrink-0 p-0"
            aria-label="Back to chats"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden />
          </Button>
          <span className="bg-muted text-foreground/80 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl">
            <EyeOff className="h-4 w-4" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <h1 className="font-display truncate text-lg font-semibold tracking-tight">Hidden Chats</h1>
            <p className="text-muted-foreground truncate text-xs">
              Hidden from your regular chat list and search · still saved locally. To hide a chat, type
              <span className="text-foreground/80 font-mono"> /hide</span> in it.
            </p>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-2xl flex-1 px-4 py-4">
        {/* Search (private keyboard mode — hidden-chats searches are not
            spell-checked, autocompleted, or indexed by the OS). */}
        <div className="mb-4">
          <div className="relative">
            <Search className="text-muted-foreground/60 pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search hidden chats"
              aria-label="Search hidden conversations"
              {...privateSearchProps}
              className="border-border bg-background placeholder:text-muted-foreground/60 focus:border-primary/40 h-10 w-full rounded-xl border pr-4 pl-9 text-sm outline-none transition-colors"
            />
          </div>
        </div>

        {/* List */}
        {isLoading && hiddenConversations.length === 0 ? (
          <div className="space-y-2" aria-label="Loading hidden chats">
            {Array.from({ length: 3 }).map((_, i) => (
              <Skeleton key={i} className="h-14 w-full rounded-xl" />
            ))}
          </div>
        ) : visibleHidden.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-4 py-16 text-center">
            <span
              aria-hidden
              className="bg-muted text-muted-foreground mb-4 flex h-12 w-12 items-center justify-center rounded-full"
            >
              <EyeOff className="h-5 w-5" />
            </span>
            <p className="text-foreground text-sm font-medium">
              {query.trim() ? "No matching hidden chats" : "No hidden chats"}
            </p>
            <p className="text-muted-foreground mt-1 max-w-xs text-xs">
              {query.trim()
                ? "Try a different title search."
                : "Open any chat and type /hide to move it here — it stays saved, just out of the regular list and search."}
            </p>
          </div>
        ) : (
          <div className="space-y-1.5" role="list" aria-label="Hidden conversations">
            {visibleHidden.map((conversation) => {
              const isActive = conversation.id === currentConversationId;
              const title = conversation.title?.trim() || "Untitled conversation";
              const activity = formatHiddenActivity(conversation.updated_at || conversation.created_at);
              return (
                <div
                  key={conversation.id}
                  role="listitem"
                  className={cn(
                    "group flex items-center gap-2 rounded-xl border px-3 py-3 transition-colors",
                    isActive
                      ? "bg-accent border-primary/45 text-accent-foreground"
                      : "border-transparent hover:bg-foreground/5",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => router.push(`/en/hiddens/${conversation.id}`)}
                    className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                    aria-label={`Open hidden chat ${title}`}
                  >
                    <MessageSquare
                      className={cn("h-4 w-4 shrink-0", isActive ? "text-primary" : "text-foreground/45")}
                      aria-hidden
                    />
                    <div className="min-w-0 flex-1">
                      <p className="text-foreground truncate text-sm font-medium">{title}</p>
                      <p className="text-muted-foreground text-[11px]">Last activity · {activity}</p>
                    </div>
                  </button>

                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => unhideConversation(conversation.id)}
                      disabled={isTemporaryMode}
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
      </main>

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
                  void deleteConversation(deleteTarget.id);
                  setDeleteTarget(null);
                }
              }}
            >
              Delete permanently
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
