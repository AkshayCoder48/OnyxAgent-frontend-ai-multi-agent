"use client";

import { memo, useEffect, useMemo, useState, useCallback, useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";
import { useRouter } from "next/navigation";
import { useAppLocale } from "@/hooks/use-app-locale";
import { useTranslations } from "next-intl";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CHAT_IMPORT_ACCEPT, importChatFileToDb } from "@/lib/import/chat-import";
import { useConversations } from "@/hooks";
import { useAuthStore, useConversationStore } from "@/stores";
import { Button, Skeleton } from "@/components/ui";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetClose } from "@/components/ui";
import { useResizableSidebar, SidebarResizeHandle } from "@/components/ui/resize-handle";
import { cn } from "@/lib/utils";
import { useChatSidebarStore } from "@/stores";
import {
  Archive,
  ArchiveRestore,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  Download,
  FolderInput,
  MessageSquare,
  MessageSquareDashed,
  MoreVertical,
  PanelLeftClose,
  Pencil,
  Search,
  Settings,
  Share2,
  Sparkles,
  SquarePen,
  TextSearch,
  Trash2,
  Upload,
} from "lucide-react";
import type { Conversation } from "@/types";
import {
  CONVERSATIONS_CHANGED_EVENT,
  OPEN_CONVERSATION_EVENT,
} from "@/lib/chat-events";
import { ShareDialog } from "./share-dialog";
import { SummarizeChatDialog } from "./summarize-chat-dialog";
import { RunningExecutionsSection } from "./running-executions";
import { ExportDialog } from "@/components/export/export-dialog";
import { MoveToProjectDialog } from "@/components/projects/move-to-project-dialog";
import { ProjectSection, useGeneralConversations } from "@/components/projects/project-section";
// SEMANTIC SEARCH (Task 2-b) — the "Search all messages" affordance opens the
// global hybrid-search dialog; delete/rename propagate to the message index.
import { useGlobalSearchStore } from "@/components/search/global-search-dialog";
import {
  removeConversationFromIndex,
  updateConversationTitleCache,
} from "@/lib/search/indexer";

/** Window event broadcast when a row menu opens — every OTHER open row menu
 *  closes itself (single-open menus, like native context menus). */
const CHAT_ROW_MENU_OPEN_EVENT = "onyx:chat-row-menu-open";

/* ---------------------------------------------------------------------------
 * Date grouping for the Terra editorial history: tracked-caps day buckets.
 * ------------------------------------------------------------------------- */
const GROUP_ORDER = ["Today", "Yesterday", "This week", "Older"] as const;

/** Collapsed icon-rail width in px (w-12). Keep in sync with ChatPage's
 *  COLLAPSED_RAIL_WIDTH — the auto-rail math there assumes this width. */
const COLLAPSED_RAIL_WIDTH = 48;
/** Resizable-width bounds for the conversation sidebar (px). */
const CONV_SIDEBAR_DEFAULT_WIDTH = 256;
const CONV_MIN_WIDTH = 200;
const CONV_MAX_WIDTH = 450;
type DateGroup = (typeof GROUP_ORDER)[number];

function groupKeyFor(iso: string): DateGroup {
  const d = new Date(iso);
  const now = new Date();
  // (2026-12-21 bug-hunt) CALENDAR-DAY comparison, not millisecond division:
  // a DST transition makes the day 23h/25h long, so Math.floor(23/24)=0
  // filed yesterday's chats under "Today" (Poland observes DST).
  const dayNumber = (x: Date) =>
    Date.UTC(x.getFullYear(), x.getMonth(), x.getDate()) / 86_400_000;
  const diffDays = dayNumber(now) - dayNumber(d);
  if (diffDays <= 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  if (diffDays <= 7) return "This week";
  return "Older";
}

function groupByDate(conversations: Conversation[]): Map<DateGroup, Conversation[]> {
  const map = new Map<DateGroup, Conversation[]>();
  for (const label of GROUP_ORDER) map.set(label, []);
  for (const c of conversations) {
    map.get(groupKeyFor(c.updated_at || c.created_at))!.push(c);
  }
  return map;
}

/* Initials avatar for the account row (ink on soft-terracotta). */
function accountInitials(user: { full_name?: string | null; email: string } | null): string {
  if (!user) return "·";
  const name = (user.full_name || user.email || "").trim();
  if (!name) return "·";
  const parts = name.split(/\s+/);
  if (parts.length >= 2) return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
  const base = name.includes("@") ? name.split("@")[0]! : name;
  return base.slice(0, 2).toUpperCase();
}

interface ConversationItemProps {
  conversation: Conversation;
  isActive: boolean;
  // STABLE id-based callbacks (React.memo-friendly): the parent passes the
  // SAME function references for every row — the row's own conversation.id
  // is threaded through at call time, so a memoized row only re-renders
  // when ITS data/flags actually change (30+ rows × per-tick re-renders was
  // a real cost before the render-isolation fixes).
  onSelect: (id: string) => void;
  onDelete: (id: string) => void;
  onArchive: (id: string) => void;
  onUnarchive: (id: string) => void;
  onMoveToProject: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onShare: (id: string) => void;
  onExport: (id: string) => void;
  /** "Summarize This Chat" — opens the manual on-demand summary dialog
   *  (current provider/model; read-only, never modifies the chat). */
  onSummarize: (id: string) => void;
}

const ConversationItem = memo(function ConversationItem({
  conversation,
  isActive,
  onSelect,
  onDelete,
  onArchive,
  onUnarchive,
  onMoveToProject,
  onRename,
  onShare,
  onExport,
  onSummarize,
}: ConversationItemProps) {
  const t = useTranslations("chat");
  // PORTAL POP-UP MENU: the old in-row `absolute` popover was clipped by
  // the sidebar's scroll container (overflow-y auto also clips the x-axis)
  // — the menu rendered half-transparent/half-cut over the rows below and
  // taps landed on the ROWS, not the menu items ("options aren't working").
  // The menu now portals to document.body with fixed coordinates measured
  // from the button's rect: never clipped, always opaque, always on top.
  const [showMenu, setShowMenu] = useState(false);
  const [menuMounted, setMenuMounted] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  useEffect(() => {
    if (showMenu) {
      setMenuMounted(true);
      return;
    }
    if (!menuMounted) return;
    const t = window.setTimeout(() => setMenuMounted(false), 180);
    return () => window.clearTimeout(t);
  }, [showMenu, menuMounted]);
  const menuBtnRef = useRef<HTMLButtonElement | null>(null);
  const [isEditing, setIsEditing] = useState(false);
  const [editTitle, setEditTitle] = useState(conversation.title || "");

  const closeMenu = useCallback(() => setShowMenu(false), []);

  // SINGLE-OPEN MENUS: only ONE row menu can be open at a time — opening a
  // menu broadcasts a window event; every OTHER row's menu closes itself.
  useEffect(() => {
    if (!showMenu) return;
    const onOtherOpen = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== conversation.id) closeMenu();
    };
    window.addEventListener(CHAT_ROW_MENU_OPEN_EVENT, onOtherOpen);
    return () => window.removeEventListener(CHAT_ROW_MENU_OPEN_EVENT, onOtherOpen);
  }, [showMenu, conversation.id, closeMenu]);

  // Open at the button's rect, clamped to the viewport (flips above when
  // there is no room below). A plain function (not useCallback): the React
  // compiler could not preserve memoization through the conditional
  // early-return, and this is a one-tap handler — per-render identity is
  // irrelevant.
  const openMenu = () => {
    window.dispatchEvent(new CustomEvent(CHAT_ROW_MENU_OPEN_EVENT, { detail: conversation.id }));
    const rect = menuBtnRef.current?.getBoundingClientRect();
    if (!rect) {
      setMenuPos(null);
      setShowMenu(true);
      return;
    }
    const MENU_W = 176; // w-44
    const MENU_H = 410; // 8 items ≈ 8×48 + padding
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = rect.right - MENU_W;
    left = Math.max(8, Math.min(left, vw - MENU_W - 8));
    let top = rect.bottom + 6;
    if (top + MENU_H > vh - 8) top = Math.max(8, rect.top - MENU_H - 6);
    setMenuPos({ top, left });
    setShowMenu(true);
  };

  // Escape closes; any scroll (the list scrolls INSIDE the sidebar, so use
  // capture phase) or resize closes so the fixed menu can't detach from its
  // row. Cleanup on unmount.
  useEffect(() => {
    if (!showMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closeMenu();
      }
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", closeMenu, true);
    window.addEventListener("resize", closeMenu);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", closeMenu, true);
      window.removeEventListener("resize", closeMenu);
    };
  }, [showMenu, closeMenu]);

  const handleRename = () => {
    if (editTitle.trim()) {
      onRename(conversation.id, editTitle.trim());
    }
    setIsEditing(false);
  };

  const displayTitle = conversation.title || t("newConversation");

  // Menu items — built once per open; each carries THIS row's conversation
  // id via the closure (PRD §11: the action can never target another chat).
  const menuItems: Array<{
    key: string;
    icon: typeof Pencil;
    label: string;
    danger?: boolean;
    run: () => void;
  }> = conversation.is_archived
    ? [
        // AUDIT FIX: entering rename mode re-seeds the input from the
        // CURRENT title — the memoized row stays mounted while auto-naming
        // lands, so a stale editTitle captured at mount time ("New chat")
        // used to clobber the generated title on save.
        { key: "rename", icon: Pencil, label: t("rename"), run: () => { setEditTitle(conversation.title || ""); setIsEditing(true); } },
        { key: "move-project", icon: FolderInput, label: "Move to project", run: () => onMoveToProject(conversation.id) },
        { key: "share", icon: Share2, label: t("share"), run: () => onShare(conversation.id) },
        { key: "export", icon: Download, label: "Export", run: () => onExport(conversation.id) },
        { key: "summarize", icon: Sparkles, label: "Summarize This Chat", run: () => onSummarize(conversation.id) },
        { key: "restore", icon: ArchiveRestore, label: "Restore", run: () => onUnarchive(conversation.id) },
        { key: "delete", icon: Trash2, label: t("delete"), danger: true, run: () => onDelete(conversation.id) },
      ]
    : [
        { key: "rename", icon: Pencil, label: t("rename"), run: () => { setEditTitle(conversation.title || ""); setIsEditing(true); } },
        { key: "move-project", icon: FolderInput, label: "Move to project", run: () => onMoveToProject(conversation.id) },
        { key: "share", icon: Share2, label: t("share"), run: () => onShare(conversation.id) },
        { key: "export", icon: Download, label: "Export", run: () => onExport(conversation.id) },
        { key: "summarize", icon: Sparkles, label: "Summarize This Chat", run: () => onSummarize(conversation.id) },
        { key: "archive", icon: Archive, label: t("archive"), run: () => onArchive(conversation.id) },
        { key: "delete", icon: Trash2, label: t("delete"), danger: true, run: () => onDelete(conversation.id) },
      ];

  return (
    <div
      className={cn(
        // Date-grouped history rows — GLASS (universal glass PRD 2026-12-24
        // §6.3): idle rows are quiet and go glass on hover; the ACTIVE row
        // is a frosted glass pill with an accent-tinted rim (glass-row /
        // glass-row-selected in orange-glass.css §17.1 — every colour and
        // canvas re-derives automatically). New rows materialize softly
        // (PRD §20 motion system).
        "mb-fade-in-soft group relative flex min-h-[40px] cursor-pointer items-center gap-2.5 rounded-xl px-3 py-2 text-sm transition-all",
        isActive
          ? "glass-row-selected text-accent-foreground"
          : "glass-row text-foreground/70 hover:text-foreground",
      )}
      onClick={() => onSelect(conversation.id)}
    >
      <MessageSquare
        className={cn("h-4 w-4 shrink-0", isActive ? "text-primary" : "text-foreground/40")}
      />
      {isEditing ? (
        <input
          type="text"
          value={editTitle}
          onChange={(e) => setEditTitle(e.target.value)}
          onBlur={handleRename}
          onKeyDown={(e) => {
            if (e.key === "Enter") handleRename();
            if (e.key === "Escape") setIsEditing(false);
          }}
          className="text-foreground flex-1 bg-transparent outline-none"
          autoFocus
          onClick={(e) => e.stopPropagation()}
        />
      ) : (
        <div className="min-w-0 flex-1">
          {/* key on the text → the generated title (naming call) reveals with
              the same fade/slide/blur settle as the subheader (PRD §12). */}
          <span key={displayTitle} className="title-reveal block truncate">
            {displayTitle}
          </span>
        </div>
      )}

      <div className="relative shrink-0">
        <Button
          ref={menuBtnRef}
          variant="ghost"
          size="sm"
          aria-haspopup="menu"
          aria-expanded={showMenu}
          aria-label={`${t("rename")} / ${t("archive")} / ${t("delete")}`}
          className={cn(
            // VISIBILITY (see .row-menu-btn in globals.css): devices WITH
            // hover reveal the button on row hover/focus or while its menu
            // is open; devices WITHOUT hover (phones/tablets) always show
            // it. The old `touch:opacity-100` utility was a dead class —
            // the button sat invisible-but-tappable on touch devices.
            "row-menu-btn text-foreground/60 hover:text-foreground h-8 w-8 p-0",
          )}
          onClick={(e) => {
            e.stopPropagation();
            if (showMenu) closeMenu();
            else openMenu();
          }}
        >
          <MoreVertical className="h-4 w-4" />
        </Button>

        {/* PORTAL MENU — fixed-position, opaque, animated (enter/exit via
            the app's framer-motion system). Renders outside the sidebar's
            clipping scroll container. */}
        {typeof document !== "undefined" &&
          (showMenu || menuMounted) &&
          createPortal(
            <AnimatePresence>
              {showMenu && (
                <>
                  {/* Transparent backdrop — click/right-click closes. */}
                  <motion.div
                    key="chat-menu-backdrop"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.12 }}
                    className="fixed inset-0 z-[70]"
                    onClick={closeMenu}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      closeMenu();
                    }}
                    aria-hidden
                  />
                  <motion.div
                    key="chat-menu-popover"
                    role="menu"
                    aria-label={displayTitle}
                    initial={{ opacity: 0, scale: 0.96, y: -2 }}
                    animate={{ opacity: 1, scale: 1, y: 0 }}
                    exit={{ opacity: 0, scale: 0.97, y: -2 }}
                    transition={{ duration: 0.16, ease: [0.32, 0.72, 0, 1] }}
                    style={
                      menuPos
                        ? { top: menuPos.top, left: menuPos.left }
                        : { top: "50%", left: "50%", transform: "translate(-50%, -50%)" }
                    }
                    className="glass-float-panel text-popover-foreground fixed z-[71] w-44 origin-top-right overflow-hidden rounded-xl shadow-xl shadow-foreground/10"
                  >
                    {menuItems.map((item) => (
                      <button
                        key={item.key}
                        type="button"
                        role="menuitem"
                        className={cn(
                          "hover:bg-secondary focus-visible:bg-secondary active:bg-secondary flex w-full items-center gap-2.5 px-3 py-3 text-left text-[13px] font-medium outline-none transition-colors",
                          item.danger ? "text-destructive hover:text-destructive" : "text-foreground/90",
                        )}
                        onClick={(e) => {
                          e.stopPropagation();
                          closeMenu();
                          item.run();
                        }}
                      >
                        <item.icon className="h-4 w-4 shrink-0" aria-hidden />
                        {item.label}
                      </button>
                    ))}
                  </motion.div>
                </>
              )}
            </AnimatePresence>,
            document.body,
          )}
      </div>
    </div>
  );
});

type ConversationView = "active" | "archived";

interface ConversationListProps {
  conversations: Conversation[];
  hiddenConversations: Conversation[];
  currentConversationId: string | null;
  isTemporaryMode: boolean;
  isLoading: boolean;
  onSelect: (id: string) => void;
  onDelete: (id: string) => void;
  onArchive: (id: string) => void;
  onUnarchive: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onNewChat: () => void;
  onTemporaryChat: () => void;
  onNavigate?: () => void;
  onLoadMore?: () => void;
}

// HYDRATION-SAFE media-query subscription (see usage below): the
// module-level listener is shared across every ConversationSidebar
// instance; React reads the live snapshot on the client and the server
// snapshot during SSR + hydration.
const DESKTOP_MQ = "(min-width: 768px)";
function subscribeDesktopMq(onChange: () => void) {
  const mq = window.matchMedia(DESKTOP_MQ);
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}
function readDesktopMq(): boolean {
  return window.matchMedia(DESKTOP_MQ).matches;
}

const ConversationList = memo(function ConversationList({
  conversations = [],
  hiddenConversations = [],
  currentConversationId,
  isTemporaryMode,
  isLoading,
  onSelect,
  onDelete,
  onArchive,
  onUnarchive,
  onRename,
  onNewChat,
  onTemporaryChat,
  onNavigate,
  onLoadMore,
}: ConversationListProps) {
  const t = useTranslations("chat");
  const [view, setView] = useState<ConversationView>("active");
  const [shareConversationId, setShareConversationId] = useState<string | null>(null);
  const [exportConversationId, setExportConversationId] = useState<string | null>(null);
  const [summarizeConversationId, setSummarizeConversationId] = useState<string | null>(null);
  const [moveProjectId, setMoveProjectId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [importingChat, setImportingChat] = useState(false);
  const importInputRef = useRef<HTMLInputElement>(null);
  const queryClient = useQueryClient();
  // SEMANTIC SEARCH (Task 2-b): opens the global message-content search dialog.
  const openGlobalSearch = useGlobalSearchStore((s) => s.openDialog);

  const handleImportChatFile = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? []);
      e.target.value = "";
      if (files.length === 0) return;
      const userId = useAuthStore.getState().user?.id;
      if (!userId) {
        toast.error("Sign in to import chats.");
        return;
      }
      setImportingChat(true);
      try {
        let totalConvs = 0;
        let totalMsgs = 0;
        let firstId: string | null = null;
        for (const file of files) {
          const res = await importChatFileToDb(file, userId);
          totalConvs += res.conversationsImported;
          totalMsgs += res.messagesImported;
          if (!firstId && res.firstConversationId) firstId = res.firstConversationId;
        }
        await queryClient.invalidateQueries();
        if (typeof window !== "undefined") {
          window.dispatchEvent(new Event(CONVERSATIONS_CHANGED_EVENT));
        }
        toast.success(
          `Imported ${totalConvs} chat${totalConvs === 1 ? "" : "s"} (${totalMsgs} message${totalMsgs === 1 ? "" : "s"}).`,
        );
        if (firstId) {
          onSelect(firstId);
          onNavigate?.();
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Could not import chat file.");
      } finally {
        setImportingChat(false);
      }
    },
    [onSelect, onNavigate, queryClient],
  );

  // (The `= []` destructuring default already guarantees a stable empty
  // array when the prop is undefined — no per-render fallback allocation,
  // so the useMemo dependencies below stay stable.)
  const all = conversations;
  // PERF (streaming PRD): these derivations previously ran as FOUR O(n)
  // passes + a date grouping on EVERY render of the sidebar — which fires
  // on auth changes, resize drags, link-registry ticks and search
  // keystrokes. Memoized on the actual inputs; `all` is the query-cached
  // array reference (stable between fetches).
  const { activeCount, archivedCount } = useMemo(() => {
    let a = 0;
    for (const c of all) if (!c.is_archived) a++;
    return { activeCount: a, archivedCount: all.length - a };
  }, [all]);
  const filtered = useMemo(
    () => all.filter((c) => (view === "active" ? !c.is_archived : c.is_archived)),
    [all, view],
  );
  const q = query.trim().toLowerCase();
  const visible = useMemo(
    () =>
      q
        ? filtered.filter((c) => (c.title || "").toLowerCase().includes(q))
        : filtered,
    [filtered, q],
  );

  // Date-grouped history (Terra spec): TODAY / YESTERDAY / THIS WEEK / OLDER.
  const groups = useMemo(() => groupByDate(visible), [visible]);

  const handleSelect = useCallback(
    (id: string) => {
      onSelect(id);
      onNavigate?.();
    },
    [onSelect, onNavigate],
  );

  // Stable per-row-callbacks (React.memo): every ConversationItem receives
  // the SAME references — the row threads its own conversation.id through.
  const handleShare = useCallback((id: string) => setShareConversationId(id), []);
  const handleExport = useCallback((id: string) => setExportConversationId(id), []);
  const handleSummarize = useCallback((id: string) => setSummarizeConversationId(id), []);
  const handleMoveToProject = useCallback((id: string) => setMoveProjectId(id), []);
  const moveTargetConv = useMemo(
    () => (moveProjectId ? all.find((c) => c.id === moveProjectId) ?? null : null),
    [all, moveProjectId],
  );

  const handleNewChat = () => {
    onNewChat();
    onNavigate?.();
  };

  const handleTemporaryChat = () => {
    onTemporaryChat();
    onNavigate?.();
  };

  const hiddenConversationIds = useMemo(
    () => new Set(hiddenConversations.map((c) => c.id)),
    [hiddenConversations],
  );

  const isArchivedView = view === "archived";

  return (
    <>
      {/* Terracotta "New conversation" button + Temporary Chat + compact "Import chat". */}
      <div className="flex items-center gap-1.5 px-3 pt-3 pb-2">
        <button
          type="button"
          onClick={handleNewChat}
          className="bg-primary text-primary-foreground hover:bg-brand-hover flex h-10 min-w-0 flex-1 items-center justify-between gap-2 rounded-xl px-3.5 text-sm font-medium shadow-sm transition-colors"
        >
          <span className="inline-flex min-w-0 items-center gap-2 truncate">
            <SquarePen className="h-4 w-4 shrink-0" />
            <span className="truncate">{t("newChat")}</span>
          </span>
          <kbd className="text-primary-foreground/70 shrink-0 font-mono text-[10px] tracking-wider">
            ⌘N
          </kbd>
        </button>
        <button
          type="button"
          onClick={handleTemporaryChat}
          title="Temporary Chat (not saved to history)"
          aria-label="Temporary Chat"
          aria-pressed={isTemporaryMode}
          className={cn(
            "flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border transition-colors",
            isTemporaryMode
              ? "border-primary/60 bg-primary/12 text-primary"
              : "border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground",
          )}
        >
          <MessageSquareDashed className="h-4 w-4" aria-hidden />
        </button>
        <button
          type="button"
          disabled={importingChat}
          onClick={() => importInputRef.current?.click()}
          title="Import chat (MD, PDF, DOCX, TXT, JSON)"
          aria-label="Import chat from MD, PDF, DOCX, or JSON"
          className="border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border transition-colors disabled:opacity-50"
        >
          <Upload className="h-4 w-4" aria-hidden />
        </button>
        <input
          ref={importInputRef}
          type="file"
          multiple
          accept={CHAT_IMPORT_ACCEPT}
          onChange={handleImportChatFile}
          className="hidden"
        />
      </div>

      {/* LIVE EXECUTIONS (spec §13): every running agent execution — they
          keep streaming no matter where the user navigates; clicking a row
          re-subscribes the chat UI to the execution's live store. */}
      <RunningExecutionsSection
        conversations={all}
        hiddenConversationIds={hiddenConversationIds}
        currentConversationId={currentConversationId}
        onSelect={(id) => handleSelect(id)}
      />

      {/* PROJECTS (PRD §3.2/§6.4): the collapsible projects area above the
          general chat history. Opening a project closes the enclosing mobile
          sheet via the shared onNavigate callback. */}
      <ProjectSection onNavigate={onNavigate} />

      {/* Search chats — the quick TITLE filter stays; the icon button opens
          the global message-content search (Task 2-b). */}
      <div className="px-3 pb-2">
        <div className="relative">
          <Search className="text-muted-foreground/60 pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search chats"
            aria-label="Search chats by title"
            className="border-border bg-background placeholder:text-muted-foreground/60 focus:border-primary/40 h-8.5 w-full rounded-lg border pr-9 pl-8 text-[13px] outline-none transition-colors sm:h-9"
          />
          <button
            type="button"
            onClick={() => openGlobalSearch("all")}
            title="Search all messages — Ctrl/Cmd+Shift+F"
            aria-label="Search all messages"
            className="text-muted-foreground/60 hover:text-foreground absolute top-1/2 right-1.5 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md transition-colors hover:bg-foreground/5"
          >
            <TextSearch className="h-3.5 w-3.5" aria-hidden />
          </button>
        </div>
      </div>

      <div className="px-3 pb-2">
        {/* HIDDEN CHATS live at the /hiddens route now (user directive
            2026-12-17, updated 2026-12-22) — no eye button here, no row-menu
            option: hiding is the picker on the /hiddens page, viewing is the
            route. */}
        {/* GLASS (PRD 2026-12-24 §6.3): the segmented control well is a
            recessed glass well; the active tab inside is a glass pill. */}
        <div className="flex rounded-lg border border-[var(--glass-border)] bg-[var(--glass-well-fill)] p-0.5">
          <ViewTab
            label="Active"
            count={activeCount}
            active={view === "active"}
            onClick={() => setView("active")}
          />
          <ViewTab
            label="Archived"
            count={archivedCount}
            active={view === "archived"}
            onClick={() => setView("archived")}
          />
        </div>
      </div>

      <div
        className="flex-1 scrollbar-thin overflow-y-auto px-3 pb-3"
        onScroll={(e) => {
          const el = e.currentTarget;
          if (!isLoading && el.scrollHeight - el.scrollTop - el.clientHeight < 100) {
            onLoadMore?.();
          }
        }}
      >
        {isLoading && conversations.length === 0 ? (
          <div className="space-y-2 py-2">
            {[1, 2, 3, 4].map((i) => (
              <Skeleton key={i} className="h-9 w-full rounded-md" />
            ))}
          </div>
        ) : visible.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-10 text-center">
            <span
              aria-hidden
              className="bg-muted text-muted-foreground mb-4 flex h-12 w-12 items-center justify-center rounded-full"
            >
              {isArchivedView ? (
                <Archive className="h-5 w-5" />
              ) : (
                <MessageSquare className="h-5 w-5" />
              )}
            </span>
            <p className="text-foreground text-sm font-medium">
              {isArchivedView ? "No archived conversations" : q ? "No matches" : t("noConversations")}
            </p>
            <p className="text-muted-foreground mt-1 text-xs">
              {isArchivedView
                ? "Conversations you archive will appear here."
                : q
                  ? "Try a different search."
                  : t("startNewChat")}
            </p>
            {/* Title filter came up empty — offer the message-content search
                (Task 2-b) as the natural next step. */}
            {!isArchivedView && q && (
              <button
                type="button"
                onClick={() => openGlobalSearch("all")}
                className="text-primary hover:text-primary/80 mt-3 inline-flex items-center gap-1 text-xs font-medium transition-colors"
              >
                Search message contents
                <ArrowRight className="h-3 w-3" aria-hidden />
              </button>
            )}
          </div>
        ) : (
          <div className="sheet-stagger">
            {GROUP_ORDER.map((label) => {
              const rows = groups.get(label);
              if (!rows || rows.length === 0) return null;
              return (
                <div key={label} className="pb-1">
                  {/* Tracked-caps date group header (Terra spec) */}
                  <p className="text-muted-foreground/70 px-2 pt-3 pb-1 font-mono text-[10px] font-medium tracking-[0.16em] uppercase">
                    {label}
                  </p>
                  <div className="space-y-0.5">
                    {rows.map((conversation) => (
                      <ConversationItem
                        key={conversation.id}
                        conversation={conversation}
                        isActive={conversation.id === currentConversationId}
                        onSelect={handleSelect}
                        onDelete={onDelete}
                        onArchive={onArchive}
                        onUnarchive={onUnarchive}
                                        onMoveToProject={handleMoveToProject}
                        onRename={onRename}
                        onShare={handleShare}
                        onExport={handleExport}
                        onSummarize={handleSummarize}
                      />
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
      <MoveToProjectDialog
        open={!!moveProjectId}
        onOpenChange={(open) => {
          if (!open) setMoveProjectId(null);
        }}
        conversationId={moveProjectId}
        conversationTitle={moveTargetConv?.title}
        currentProjectId={moveTargetConv?.project_id ?? null}
      />
      {shareConversationId && (
        <ShareDialog
          conversationId={shareConversationId}
          open={!!shareConversationId}
          onOpenChange={(open) => {
            if (!open) setShareConversationId(null);
          }}
        />
      )}
      {exportConversationId && (
        <ExportDialog
          conversationId={exportConversationId}
          open={!!exportConversationId}
          onOpenChange={(open) => {
            if (!open) setExportConversationId(null);
          }}
        />
      )}
      {/* SUMMARIZE THIS CHAT (2026-12-30): manual on-demand summary —
          current provider/model, read-only, never modifies the chat. */}
      {summarizeConversationId && (
        <SummarizeChatDialog
          conversationId={summarizeConversationId}
          conversationTitle={
            all.find((c) => c.id === summarizeConversationId)?.title || "Chat"
          }
          open={!!summarizeConversationId}
          onOpenChange={(open) => {
            if (!open) setSummarizeConversationId(null);
          }}
        />
      )}
    </>
  );
});

interface ConversationSidebarProps {
  className?: string;
}

export const ConversationSidebar = memo(function ConversationSidebar({ className }: ConversationSidebarProps) {
  const t = useTranslations("chat");
  const router = useRouter();
  const locale = useAppLocale();
  // Viewport gate: never mount a hidden duplicate desktop <ConversationList />
  // while on mobile (<768px), and never mount the mobile <Sheet /> on desktop.
  // HYDRATION-SAFE (2026-12-24 UI-stabilization PRD): useSyncExternalStore
  // with a SERVER SNAPSHOT — during SSR *and* the first client (hydration)
  // render React uses getServerSnapshot (true = desktop rail) on BOTH sides,
  // so the trees match byte-for-byte; right after hydration React
  // synchronously re-renders with the live client value (no mismatch, no
  // extra flash frame, no tree regeneration). The old lazy-useState
  // initializer read window.matchMedia during the first CLIENT render —
  // on a mobile viewport that returned false while SSR had rendered null
  // → hydration mismatch → React threw away the server HTML and rebuilt
  // the whole sidebar tree on every mobile load.
  const isDesktop = useSyncExternalStore(subscribeDesktopMq, readDesktopMq, () => true);
  // Collapse state lives in the chat-sidebar store (not local state) so the
  // workspace layout (ChatPage) can auto-collapse the rail to its icon form
  // when a right-hand panel needs the horizontal space. SELECTOR-based
  // subscriptions only — the old no-selector call re-rendered the whole
  // sidebar (every conversation row) on any chat-sidebar-store field change;
  // actions are stable references and never re-render.
  const isOpen = useChatSidebarStore((s) => s.isOpen);
  const close = useChatSidebarStore((s) => s.close);
  const expand = useChatSidebarStore((s) => s.expand);
  const collapse = useChatSidebarStore((s) => s.collapse);
  const isCollapsed = useChatSidebarStore((s) => s.collapsed);
  // FULL hide (md+): the whole pane — rail included — collapses to zero
  // width. Brought back by the workspace header button or Ctrl/Cmd+B.
  const isHidden = useChatSidebarStore((s) => s.hidden);
  const hideSidebar = useChatSidebarStore((s) => s.hide);
  const [convSidebarWidth, setConvSidebarWidth] = useResizableSidebar(
    "conversation-sidebar-width",
    CONV_SIDEBAR_DEFAULT_WIDTH,
    CONV_MIN_WIDTH,
    CONV_MAX_WIDTH,
  );
  const {
    hiddenConversations,
    currentConversationId,
    isLoading,
    fetchConversations,
    fetchMoreConversations,
    selectConversation,
    deleteConversation,
    archiveConversation,
    unarchiveConversation,
    renameConversation,
    startNewChat,
    startTemporaryChat,
  } = useConversations();
  const isTemporaryMode = useConversationStore((s) => s.isTemporaryMode);

  // Subscribe to the auth store's user ID so we can refetch conversations
  // when the user loads (the auth store initializes async — the user might
  // be null on first render, which prevents the React Query from running).
  const authUserId = useAuthStore((s) => s.user?.id);
  const user = useAuthStore((s) => s.user);

  useEffect(() => {
    fetchConversations();
  }, [fetchConversations]);

  // Refetch when the user ID becomes available (e.g. after auth init completes).
  useEffect(() => {
    if (authUserId) {
      fetchConversations();
    }
  }, [authUserId, fetchConversations]);

  // Conversations changed OUTSIDE React Query (a tool created a dedicated
  // chat) → refetch the list.
  useEffect(() => {
    const on = () => {
      void fetchConversations();
    };
    window.addEventListener(CONVERSATIONS_CHANGED_EVENT, on);
    return () => window.removeEventListener(CONVERSATIONS_CHANGED_EVENT, on);
  }, [fetchConversations]);

  // In-page conversation switch requests from outside the sidebar (tool
  // result cards' "Open chat" action).
  useEffect(() => {
    const on = (event: Event) => {
      const chatId = (event as CustomEvent<string>).detail;
      if (typeof chatId === "string" && chatId) {
        void selectConversation(chatId);
        close(); // dismiss the mobile Sheet when open
      }
    };
    window.addEventListener(OPEN_CONVERSATION_EVENT, on);
    return () => window.removeEventListener(OPEN_CONVERSATION_EVENT, on);
  }, [selectConversation, close]);

  // Legacy OnyxCode ("code") conversations are no longer listed — OnyxCode
  // was removed. Unstamped conversations count as normal agent chats.
  // PROJECTS (PRD §6.4): the general chat history shows ONLY conversations
  // with NO project — project chats live in their project's drawer. The
  // shared useGeneralConversations unions the React-Query cache (patched
  // instantly by the mutation handlers) with a project-scoped fetch so the
  // list stays complete when project chats dilute the paged shared cache.
  const generalConversations = useGeneralConversations();

  // SEMANTIC SEARCH (Task 2-b): delete/rename propagation into the message
  // search index — best-effort, never blocks the conversation action itself
  // (searchChats also lazily purges orphans as the safety net).
  const handleDelete = useCallback(
    (id: string) => {
      void deleteConversation(id);
      void removeConversationFromIndex(id).catch(() => {});
    },
    [deleteConversation],
  );
  const handleRename = useCallback(
    (id: string, title: string) => {
      void renameConversation(id, title);
      void updateConversationTitleCache(id, title).catch(() => {});
    },
    [renameConversation],
  );

  const listProps = useMemo(
    () => ({
      conversations: generalConversations,
      hiddenConversations,
      currentConversationId,
      isTemporaryMode,
      isLoading,
      onSelect: selectConversation,
      onDelete: handleDelete,
      onArchive: archiveConversation,
      onUnarchive: unarchiveConversation,
      onRename: handleRename,
      onNewChat: startNewChat,
      onTemporaryChat: startTemporaryChat,
      onLoadMore: fetchMoreConversations,
    }),
    [
      generalConversations,
      hiddenConversations,
      currentConversationId,
      isTemporaryMode,
      isLoading,
      selectConversation,
      handleDelete,
      archiveConversation,
      unarchiveConversation,
      handleRename,
      startNewChat,
      startTemporaryChat,
      fetchMoreConversations,
    ],
  );

  // ── ANIMATED COLLAPSE/EXPAND (user request: "the chat sidebar appears
  // suddenly — copy the other sidebars' animation"). Same motion language
  // as the right-hand docked panels: ONE persistent aside whose WIDTH
  // transitions between the icon-rail width and the persisted sidebar
  // width (250ms cubic-bezier(0.32, 0.72, 0, 1) — see .conv-sidebar in
  // globals.css). The full pane keeps a FIXED inner width (content never
  // reflows mid-animation) and cross-fades with the icon-rail overlay.
  // The two states used to be two SEPARATE DOM trees — the swap was an
  // instant jump with no transition at all.
  //
  // While collapsed (or mid-animation) the aside clips its content
  // (overflow hidden); at rest EXPANDED it returns to overflow visible so
  // the conversation rows' context menus can hang past the sidebar edge
  // exactly like before. The transient data-animating flag is written
  // DIRECTLY on the DOM node (no React state → no cascading renders).
  const asideRef = useRef<HTMLElement | null>(null);
  const [resizing, setResizing] = useState(false);
  const prevCollapsedRef = useRef(isCollapsed);
  useEffect(() => {
    if (prevCollapsedRef.current === isCollapsed) return;
    prevCollapsedRef.current = isCollapsed;
    const aside = asideRef.current;
    if (!aside) return;
    // Any collapse/expand — user chevron, auto-rail from ChatPage, anything
    // that flips the store flag — runs the width transition; clip for its
    // duration (320ms covers the 250ms curve + tail). Direct DOM mutation:
    // React does not manage this attribute, and no re-render is needed.
    aside.setAttribute("data-animating", "true");
    const t = window.setTimeout(() => {
      aside.setAttribute("data-animating", "false");
    }, 320);
    return () => window.clearTimeout(t);
  }, [isCollapsed]);

  return (
    <>
      <aside
        ref={asideRef}
        data-collapsed={isCollapsed}
        data-hidden={isHidden}
        data-resizing={resizing}
        aria-label={t("conversations")}
        className={cn(
          "conv-sidebar bg-secondary relative hidden shrink-0 border-r md:flex",
          isHidden && "pointer-events-none !border-r-0 overflow-hidden opacity-0",
          className,
        )}
        style={{ width: isHidden ? 0 : isCollapsed ? COLLAPSED_RAIL_WIDTH : convSidebarWidth }}
      >
        {/* Full sidebar pane — fixed inner width so nothing reflows while
            the outer aside animates; fades out while collapsed. */}
        <div
          className="conv-sidebar-pane flex h-full flex-col"
          style={{ width: convSidebarWidth }}
          inert={isCollapsed}
          aria-hidden={isCollapsed}
        >
          <div className="flex h-11 shrink-0 items-center justify-between px-4 pt-1">
            <h2 className="font-display text-[15px] font-semibold tracking-tight">{t("conversations")}</h2>
            <div className="flex items-center gap-0.5">
              {/* FULL hide — distinct from the rail collapse: the whole
                  sidebar goes away (Ctrl/Cmd+B or the header button brings
                  it back). */}
              <Button
                variant="ghost"
                size="sm"
                className="text-muted-foreground hover:text-foreground h-8 w-8 p-0"
                onClick={hideSidebar}
                title="Hide sidebar (Ctrl/Cmd+B)"
                aria-label="Hide conversations sidebar"
              >
                <PanelLeftClose className="h-4 w-4" aria-hidden />
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="h-8 w-8 p-0"
                onClick={collapse}
                aria-label="Collapse conversations sidebar to icon rail"
                title="Collapse to icon rail"
              >
                <ChevronLeft className="h-4 w-4" aria-hidden />
              </Button>
            </div>
          </div>
          {isDesktop !== false && <ConversationList {...listProps} />}
          {/* Account row pinned to the base (Terra spec): ink initial avatar +
              name + plan + gear. */}
          <div className="flex shrink-0 items-center gap-2.5 border-t px-3 py-2.5">
            <span
              aria-hidden
              className="bg-foreground text-background flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold"
            >
              {accountInitials(user)}
            </span>
            <div className="min-w-0 flex-1 leading-tight">
              <p className="truncate text-[13px] font-medium text-foreground">
                {user?.full_name || user?.email || "Guest"}
              </p>
              <p className="text-muted-foreground truncate text-[10px]">Free plan</p>
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground hover:text-foreground h-8 w-8 shrink-0 p-0"
              onClick={() => router.push(`/${locale}/settings`)}
              title="Settings"
              aria-label="Settings"
            >
              <Settings className="h-4 w-4" />
            </Button>
          </div>
        </div>

        {/* Icon rail overlay — expand + new chat only; fades in as the pane
            fades out (they are ordinary conversation rows, they
            are simply not listed while collapsed). */}
        <div
          className="conv-sidebar-rail absolute inset-y-0 left-0 z-10 flex w-12 flex-col items-center py-4"
          inert={!isCollapsed}
          aria-hidden={!isCollapsed}
        >
          <Button
            variant="ghost"
            size="sm"
            className="mb-4 h-10 w-10 p-0"
            onClick={expand}
            aria-label="Expand conversations sidebar"
          >
            <ChevronRight className="h-4 w-4" aria-hidden />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-10 w-10 p-0"
            onClick={startNewChat}
            title="New Chat"
            aria-label="New chat"
          >
            <SquarePen className="h-4 w-4" aria-hidden />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className={cn(
              "mt-1 h-10 w-10 p-0",
              isTemporaryMode && "bg-primary/12 text-primary",
            )}
            onClick={startTemporaryChat}
            title="Temporary Chat"
            aria-label="Temporary Chat"
          >
            <MessageSquareDashed className="h-4 w-4" aria-hidden />
          </Button>
          {/* Settings gear (audit: "no visible entry point to Settings" —
              the rail had expand/new/temporary only; the gear existed solely
              in the EXPANDED pane + mobile drawer). mt-auto pins it to the
              rail base like the account row does in the expanded pane. */}
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground hover:text-foreground mt-auto h-10 w-10 p-0"
            onClick={() => router.push(`/${locale}/settings`)}
            title="Settings"
            aria-label="Settings"
          >
            <Settings className="h-4 w-4" aria-hidden />
          </Button>
        </div>

        {/* Resize handle on the right edge — only while expanded (the rail
            has no resizable width). Pointer events: mouse, touch and pen all
            resize; double-click resets to the default width. */}
        {!isCollapsed && (
          <SidebarResizeHandle
            side="right"
            width={convSidebarWidth}
            minWidth={CONV_MIN_WIDTH}
            maxWidth={CONV_MAX_WIDTH}
            resetWidth={CONV_SIDEBAR_DEFAULT_WIDTH}
            onWidthChange={setConvSidebarWidth}
            onDragStateChange={setResizing}
            ariaLabel="Resize conversations sidebar"
          />
        )}
      </aside>

      {/* Mobile drawer — keepMountedOnceOpen: once the chat list has been
          opened on mobile it stays mounted (hidden) after every close, so
          re-opens are instant instead of remounting the whole conversation
          list + framer-motion rows on every tap. */}
      {isDesktop === false && (
      <Sheet open={isOpen} onOpenChange={close} keepMountedOnceOpen>
        <SheetContent side="left" className="w-80 p-0 flex flex-col">
          {/* no bg override — SheetContent's own bg-background/85 +
              .sheet-glass blur (press-glass.css) IS the drawer glass; the
              old bg-secondary here de-translucified it (universal glass
              PRD 2026-12-24 §6.3). */}
          <SheetHeader className="h-12 shrink-0 px-4">
            <SheetTitle className="font-display tracking-tight">{t("conversations")}</SheetTitle>
            <SheetClose onClick={close} />
          </SheetHeader>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <ConversationList {...listProps} onNavigate={close} />
          </div>
          {/* Account row pinned to the base */}
          <div className="flex shrink-0 items-center gap-2.5 border-t px-3 py-2.5">
            <span
              aria-hidden
              className="bg-foreground text-background flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold"
            >
              {accountInitials(user)}
            </span>
            <div className="min-w-0 flex-1 leading-tight">
              <p className="truncate text-[13px] font-medium text-foreground">
                {user?.full_name || user?.email || "Guest"}
              </p>
              <p className="text-muted-foreground truncate text-[10px]">Free plan</p>
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground hover:text-foreground h-8 w-8 shrink-0 p-0"
              onClick={() => { router.push(`/${locale}/settings`); close(); }}
              title="Settings"
              aria-label="Settings"
            >
              <Settings className="h-4 w-4" />
            </Button>
          </div>
        </SheetContent>
      </Sheet>
      )}
    </>
  );
});

function ViewTab({
  label,
  count,
  active,
  onClick,
}: {
  label: string;
  count: number;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        // TAB SCENARIO (PRD 2026-12-22): the switch rides the central
        // --dur-tab token via the .anim-tab utility (motion.css).
        // GLASS (PRD 2026-12-24 §6.3): active = glass-tab frosted pill.
        "anim-tab flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium",
        active
          ? "glass-tab text-foreground"
          : "text-muted-foreground hover:text-foreground",
      )}
    >
      {label}
      <span
        className={cn(
          "text-[10px] tabular-nums",
          active ? "text-foreground" : "text-muted-foreground/60",
        )}
      >
        {count}
      </span>
    </button>
  );
}
