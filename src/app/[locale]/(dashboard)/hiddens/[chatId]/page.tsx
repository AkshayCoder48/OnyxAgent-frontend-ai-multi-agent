"use client";

/**
 * /hiddens/[chatId] — a hidden chat opens AT ITS OWN URL (user directive
 * 2026-12-17: "chats should be /hiddens/chatid"). The page selects the
 * conversation in the shared store (same mechanism the sidebar rows use)
 * and renders the normal ChatWorkspace — the privacy strip shows the
 * Hidden Chat state; the privacy strip's Unhide button returns the chat to /chat.
 */

import { useEffect } from "react";
import { useParams, useRouter } from "next/navigation";
import { useAppLocale } from "@/hooks/use-app-locale";
import { EyeOff, ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ChatWorkspace } from "@/components/chat/chat-workspace";
import { useConversations } from "@/hooks";
import { useConversationStore } from "@/stores";
import { db } from "@/lib/db";
import type { Conversation } from "@/types";

export default function HiddenChatPage() {
  const params = useParams<{ chatId?: string }>();
  const router = useRouter();
  const locale = useAppLocale();
  const chatId = params?.chatId ?? null;

  // THE GUARDED LOADER (hidden-chat navigation fix, MASTER PRD Part 9):
  // the shared loadConversationMessages — the exact select+fetch path the
  // sidebar rows use. The old code called the RAW store action
  // (selectConversation on the store), which switches the id but never
  // fetches messages: on this route the ?id= auto-hydration never runs
  // (the id is a PATH param) and the container's mount-refresh skips
  // un-hydrated selections — so opening a hidden chat rendered an EMPTY
  // thread. The guarded loader selects, fetches the tail window, resets
  // conversation-specific state on switch, and works regardless of how
  // many normal chats exist (the normal chat list is never consulted).
  // skipUrlParam: the id lives in the path — no ?id= query param here.
  const { selectConversation } = useConversations();
  const setTemporaryMode = useConversationStore((s) => s.setTemporaryMode);

  // Select the hidden conversation (the store drives ChatWorkspace; hidden
  // only affects LISTING, so the workspace renders it normally). Falls back
  // to the /hiddens list when the id is unknown.
  useEffect(() => {
    if (!chatId) return;
    let alive = true;
    void (async () => {
      let row: Conversation | undefined;
      try {
        row = await db.conversations.get(chatId);
      } catch {
        row = undefined;
      }
      if (!alive) return;
      if (!row) {
        router.replace(`/${locale}/hiddens`);
        return;
      }
      await selectConversation(chatId, { skipUrlParam: true });
    })();
    return () => {
      alive = false;
    };
  }, [chatId, router, selectConversation]);

  // Temporary mode and a pinned hidden chat are mutually exclusive.
  useEffect(() => {
    if (useConversationStore.getState().isTemporaryMode && chatId) {
      setTemporaryMode(false);
    }
  }, [chatId, setTemporaryMode]);

  if (!chatId) return null;

  return (
    <div className="flex min-h-dvh flex-col">
      {/* Hidden-location strip — sticky, above the workspace chrome, so the
          URL's meaning is always visible while reading the chat. */}
      <div className="border-border/60 bg-muted/40 z-20 flex items-center gap-2 border-b px-4 py-1.5 text-xs text-muted-foreground">
        <EyeOff className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span className="truncate">
          Hidden chat · reachable only here and from /hiddens
        </span>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => router.push(`/${locale}/hiddens`)}
          className="ml-auto h-6 shrink-0 gap-1 px-2 text-[11px]"
          aria-label="Back to hidden chats list"
        >
          <ArrowLeft className="h-3 w-3" aria-hidden />
          All hidden
        </Button>
      </div>
      <ChatWorkspace />
    </div>
  );
}
