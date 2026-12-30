"use client";

/**
 * /hiddens — the hidden-chats route (user directive 2026-12-17: hidden chats
 * live BEHIND A ROUTE, not behind a dialog/eye button in the chat list).
 *
 * Lists every hidden conversation: search (private keyboard mode), open
 * (→ /hiddens/<chatId>), unhide (back to the regular list), delete.
 * Hiding is possible via the "Hide a chat" picker right here (user
 * directive 2026-12-20: "in /hiddens add option to add a chat into
 * hiddens") — the /hide slash command was removed 2026-12-22 by user
 * directive, so the picker is the one deliberate hiding entry point.
 */

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useAppLocale } from "@/hooks/use-app-locale";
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui";
import { useConversations } from "@/hooks";
import { useConversationStore } from "@/stores";
import { cn } from "@/lib/utils";
import type { Conversation } from "@/types";
import { filterHiddenConversations, formatHiddenActivity, getPrivateKeyboardProps } from "@/lib/chat/privacy";

export default function HiddenChatsPage() {
  const router = useRouter();
  const locale = useAppLocale();
  const {
    conversations,
    hiddenConversations,
    currentConversationId,
    isLoading,
    fetchConversations,
    hideConversation,
    unhideConversation,
    deleteConversation,
  } = useConversations();
  const [query, setQuery] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<Conversation | null>(null);
  const [hidePickerOpen, setHidePickerOpen] = useState(false);
  const [hideQuery, setHideQuery] = useState("");
  const [hidingId, setHidingId] = useState<string | null>(null);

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
  const privatePickerSearchProps = useMemo(
    () => getPrivateKeyboardProps(true, "hidden-chats-page-picker-search"),
    [],
  );

  /** Regular (non-hidden, non-temporary) chats, filtered by the picker's
   *  search — the candidates that can be moved INTO the hidden list. */
  const hideable = useMemo(() => {
    const q = hideQuery.trim().toLowerCase();
    // (2026-12-21 bug-hunt) Archived chats and project chats don't belong
    // here: hiding an archived chat makes it unreachable in both lists,
    // and hiding a project chat silently removes it from the project
    // drawer with no indication where it went.
    return conversations
      .filter((c) => !c.is_hidden && !c.is_temporary && !c.is_archived && !c.project_id)
      .filter((c) => (q ? (c.title ?? "").toLowerCase().includes(q) : true))
      .sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""));
  }, [conversations, hideQuery]);

  const handleHide = async (id: string) => {
    setHidingId(id);
    try {
      await hideConversation(id);
    } finally {
      setHidingId(null);
    }
  };

  return (
    <div className="bg-background flex min-h-dvh flex-col">
      {/* Header */}
      <header className="border-border/70 bg-background/95 supports-[backdrop-filter]:bg-background/80 sticky top-0 z-10 border-b backdrop-blur">
        <div className="mx-auto flex max-w-2xl items-center gap-3 px-4 py-4">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => router.push(`/${locale}/chat`)}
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
              Hidden from your regular chat list and search · still saved locally. To hide a chat, use the{" "}
              <span className="text-foreground/80 font-medium">Hide a chat</span> picker below.
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              setHideQuery("");
              setHidePickerOpen(true);
            }}
            className="h-8 shrink-0 gap-1.5 rounded-lg px-2.5 text-xs"
            title="Hide a chat — move it from your regular list into Hidden Chats"
          >
            <EyeOff className="h-3.5 w-3.5" aria-hidden />
            <span className="hidden sm:inline">Hide a chat</span>
          </Button>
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
                : "Hide a chat with the picker above — it stays saved, just out of the regular list and search."}
            </p>
            {!query.trim() ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="mt-3"
                onClick={() => {
                  setHideQuery("");
                  setHidePickerOpen(true);
                }}
              >
                <EyeOff className="h-3.5 w-3.5" aria-hidden />
                Hide a chat
              </Button>
            ) : null}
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
                    onClick={() => router.push(`/${locale}/hiddens/${conversation.id}`)}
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

      {/* HIDE-A-CHAT PICKER (user directive 2026-12-20: "in /hiddens add
          option to add a chat into hiddens"; the /hide command was removed
          2026-12-22, so this picker is the ONE hiding entry point): lists
          the REGULAR conversations; picking one moves it here. Same
          hideConversation path the row action used — preserves messages,
          attachments and ids. */}
      <Dialog open={hidePickerOpen} onOpenChange={setHidePickerOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Hide a chat</DialogTitle>
            <DialogDescription>
              Pick a conversation to move into Hidden Chats. It stays saved — only the regular list and
              search stop showing it.
            </DialogDescription>
          </DialogHeader>
          <div className="relative mt-1">
            <Search className="text-muted-foreground/60 pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2" />
            <input
              type="search"
              value={hideQuery}
              onChange={(e) => setHideQuery(e.target.value)}
              placeholder="Search chats to hide"
              aria-label="Search conversations to hide"
              {...privatePickerSearchProps}
              className="border-border bg-background placeholder:text-muted-foreground/60 focus:border-primary/40 h-9 w-full rounded-lg border pr-3 pl-9 text-sm outline-none transition-colors"
            />
          </div>
          <div
            className="mt-2 max-h-64 space-y-1 overflow-y-auto pr-1"
            role="list"
            aria-label="Conversations you can hide"
          >
            {hideable.length === 0 ? (
              <p className="text-muted-foreground px-1 py-6 text-center text-xs">
                {hideQuery.trim()
                  ? "No matching chats."
                  : "Nothing to hide yet — your regular chats will appear here."}
              </p>
            ) : (
              hideable.map((conversation) => {
                const title = conversation.title?.trim() || "Untitled conversation";
                const activity = formatHiddenActivity(
                  conversation.updated_at || conversation.created_at,
                );
                return (
                  <div key={conversation.id} role="listitem">
                    <button
                      type="button"
                      disabled={hidingId === conversation.id}
                      onClick={() => void handleHide(conversation.id)}
                      className="hover:bg-foreground/5 focus-visible:bg-foreground/5 flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2.5 text-left transition-colors disabled:opacity-50"
                    >
                      <MessageSquare className="text-foreground/45 h-4 w-4 shrink-0" aria-hidden />
                      <span className="min-w-0 flex-1">
                        <span className="text-foreground block truncate text-sm font-medium">{title}</span>
                        <span className="text-muted-foreground block text-[11px]">
                          Last activity · {activity}
                        </span>
                      </span>
                      <span className="text-foreground/70 flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium transition-colors">
                        {hidingId === conversation.id ? (
                          "Hiding…"
                        ) : (
                          <>
                            <EyeOff className="h-3.5 w-3.5" aria-hidden />
                            Hide
                          </>
                        )}
                      </span>
                    </button>
                  </div>
                );
              })
            )}
          </div>
          <DialogFooter className="mt-1">
            <Button type="button" variant="ghost" size="sm" onClick={() => setHidePickerOpen(false)}>
              Done
            </Button>
          </DialogFooter>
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
