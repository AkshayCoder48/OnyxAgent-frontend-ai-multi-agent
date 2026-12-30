"use client";

import { useState, useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CHAT_IMPORT_ACCEPT, importChatFileToDb } from "@/lib/import/chat-import";
import { useActivityBarStore } from "@/stores/activity-bar-store";
import { ChatContainer, ConversationSidebar } from "@/components/chat";
import { ExportDialog } from "@/components/export/export-dialog";
import { FileSidebar } from "@/components/chat/file-sidebar";
import { FilePreviewPanel } from "@/components/chat/file-preview-panel";
import { isSandboxPreview, useFilePreviewStore } from "@/stores/file-preview-store";
import { PlatformsSidebar } from "@/components/chat/platforms-sidebar";
import { DockedPanel } from "@/components/chat/docked-panel";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useChatSidebarStore, useConversationStore, useAuthStore, useChatStore } from "@/stores";
import { useChatHeaderStore } from "@/stores/chat-header-store";
import { summarizeChat } from "@/lib/chat/summarize-chat";
import { useProviders } from "@/hooks/use-data";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { MarkdownContent } from "@/components/chat/markdown-content";
import { useConversations } from "@/hooks";
import { startNewChatSession } from "@/lib/chat/new-chat";
import { useSettings } from "@/hooks/use-data";
import { useLogStore } from "@/stores/log-store";
// OnyxCode docked panels (audit fix 2026-12-20): the Database / Preview
// tool-result cards set useCodePanelStore, but NOTHING rendered it — the
// "Open database panel" / "Open preview panel" buttons were dead.
// ChatWorkspace subscribes here (the store's own contract) and docks the
// panels exactly like Files / Timeline / Logs.
import { useCodePanelStore } from "@/stores/code-panel-store";
import { DatabasePanel } from "@/components/code/database-panel";
import { PreviewPanel } from "@/components/code/preview-panel";
import { TimelineSidebar } from "@/components/chat/timeline-sidebar";
import { LogsViewer } from "@/components/dev/logs-viewer";
import { ExecutionProofPanel } from "@/components/dev/execution-proof-panel";
import {
  Blocks,
  Check,
  EllipsisVertical,
  EyeOff,
  FileDown,
  FileUp,
  FolderInput,
  FolderOpen,
  ListTree,
  Menu,
  MessageSquareDashed,
  PanelLeftOpen,
  Save,
  ScrollText,
  Settings,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { executionHub } from "@/lib/agent/execution-hub";
import { shouldProtectTemporaryDiscard } from "@/lib/chat/privacy";
import { useActiveProject } from "@/lib/projects/store";
import { useAppLocale } from "@/hooks/use-app-locale";
import {
  ProjectHeaderActions,
  ProjectHeaderBackButton,
  ProjectHeaderSubheader,
  useProjectActivity,
} from "@/components/projects/project-chrome";
import { accentAlpha, normalizeAccent } from "@/components/projects/project-identity";
import { MoveToProjectDialog } from "@/components/projects/move-to-project-dialog";
import { ProjectHistoryDrawer } from "@/components/projects/project-history-drawer";
import { useProjectSelectionSync } from "@/components/projects/project-conversations";
import { prewarmSandbox } from "@/lib/e2b/sandbox-rotation";
// SEMANTIC SEARCH (Task 2-b) — the global search dialog, mounted ONCE so it
// is reachable from anywhere in the chat UI (sidebar affordance, Ctrl/Cmd+
// Shift+F, drawer hits reuse its reveal helper).
import { GlobalSearchDialog } from "@/components/search/global-search-dialog";

type SidePanel = "platforms" | "files" | "timeline" | "logs" | null;

/* ------------------------------------------------------------------
 * SPLIT WORKSPACE GEOMETRY (PRD §7/§8/§20)
 *
 * From md (768px) up, the right-hand panels dock BESIDE the chat as real
 * layout columns. Two rules keep that split usable on every width:
 *
 *   1. PANEL FIT CLAMP — the DockedPanel renders at
 *      `min(userWidth, 100vw - 448px)` (CSS, live), so the chat column
 *      never drops below ~400px.
 *   2. AUTO RAIL — when the viewport cannot fit
 *      [conversation sidebar + 400px chat + the fitted panel], the
 *      conversation sidebar collapses to its 48px icon rail. Only a
 *      collapse THIS layout performed is reverted (on panel close or
 *      viewport growth); the user's own collapse/expand choice is never
 *      overridden.
 *
 * The prefs below must stay in sync with the DockedPanel props further
 * down (storage keys + default widths) and with the conversation
 * sidebar's own resizable-width key.
 * ------------------------------------------------------------------ */

/** Chat column floor (px) — panels may never starve the chat below this. */
const MIN_CHAT_WIDTH = 400;
/** Conversation sidebar width when collapsed to its icon rail (w-12). */
const COLLAPSED_RAIL_WIDTH = 48;
/** Conversation sidebar default width (matches its useResizableSidebar). */
const CONV_SIDEBAR_DEFAULT_WIDTH = 256;

/** Persisted width prefs of the docked panels — mirrors the DockedPanel
 * props below (storageKey/defaultWidth), used by the auto-rail math. */
const PANEL_WIDTH_PREFS = {
  platforms: { storageKey: "platforms-sidebar-width", defaultWidth: 380 },
  files: { storageKey: "file-sidebar-width", defaultWidth: 380 },
  timeline: { storageKey: "timeline-sidebar-width", defaultWidth: 380 },
  logs: { storageKey: "logs-sidebar-width", defaultWidth: 380 },
  preview: { storageKey: "file-preview-sidebar-width", defaultWidth: 460 },
} as const;

type DockedPanelId = keyof typeof PANEL_WIDTH_PREFS;

/** Live viewport width — re-renders on resize only.
 *  DEBOUNCED ~100ms trailing edge: a window-resize drag fires dozens of
 *  events per second and each one used to re-render the whole workspace
 *  (auto-rail math included). The initial read is synchronous, so the
 *  first render already has the correct width. */
function useViewportWidth() {
  const [width, setWidth] = useState(() =>
    typeof window === "undefined" ? 1280 : window.innerWidth,
  );
  useEffect(() => {
    let timer: number | null = null;
    const onResize = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        setWidth(window.innerWidth);
      }, 100);
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, []);
  return width;
}

/** Read a persisted resizable width (localStorage, same keys
 * useResizableSidebar writes) with its default as fallback. */
function readPersistedWidth(storageKey: string, fallback: number) {
  if (typeof window === "undefined") return fallback;
  const stored = parseInt(window.localStorage.getItem(storageKey) ?? "", 10);
  return Number.isFinite(stored) && stored > 0 ? stored : fallback;
}

/** No-op subscription for `useSyncExternalStore` hydration gates. */
const emptySubscribe = () => () => {};

/**
 * The full chat workspace — conversation sidebar + glass top bar + chat
 * column + right-hand docked panels (the OnyxAgent /chat experience).
 */
export function ChatWorkspace() {

  // PROJECTS (Task 1-b): the two-way selection ↔ project-context invariant
  // — selecting a project chat opens its project, selecting a general chat
  // leaves project context, a null selection keeps it (project empty state).
  useProjectSelectionSync();
  const activeProject = useActiveProject();
  const router = useRouter();
  const locale = useAppLocale();

  // Files / timeline panels — the user's last right-panel choice, closed by
  // default. The DockedPanel container renders each as a docked column on
  // md+ and a full-height drawer below, so this single state drives both.
  const [sidePanel, setSidePanel] = useState<SidePanel>(null);
  // Selector-only: `open` is a stable store ACTION — this subscription never
  // re-renders the workspace (the old no-selector call subscribed it to the
  // entire chat-sidebar store).
  const openChatSidebar = useChatSidebarStore((s) => s.open);
  // HIDE CHAT HEADER (PRD 2026-12-22): persisted appearance preference
  // (Settings → Appearance). Selector-only subscription — no workspace
  // re-render beyond the header itself collapsing.
  const headerHidden = useChatHeaderStore((s) => s.hidden);
  const currentConversationId = useConversationStore((s) => s.currentConversationId);
  const isTemporaryMode = useConversationStore((s) => s.isTemporaryMode);
  const {
    conversations,
    hiddenConversations,
    isLoading: conversationsLoading,
    selectConversation,
    startNewChat,
    // hideConversation / unhideConversation: NOT destructured here anymore —
    // the header menu's direct Hide/Unhide option was removed (user round
    // 12); hiding happens via the picker on the /hiddens page and management
    // lives there too (/hide command removed 2026-12-22).
    discardTemporaryConversation,
    saveTemporaryConversation,
  } = useConversations();
  const projectActive = useProjectActivity(activeProject?.id ?? null);
  const projectAccent = activeProject ? normalizeAccent(activeProject.accent_color) : null;
  const currentConversation = currentConversationId
    ? conversations.find((c) => c.id === currentConversationId) ?? null
    : null;
  const currentHiddenConversation = currentConversationId
    ? hiddenConversations.find((c) => c.id === currentConversationId) ?? null
    : null;

  // HIDDEN-ROUTE GUARD (user report 2026-12-22: "the chat I've hidden is
  // still in /chats route, not hiddens"): opening a hidden chat at
  // /hiddens/<chatId> selects it in the SHARED conversation store; simply
  // navigating back to /chat then rendered that hidden chat like a normal
  // one. Hidden chats live ONLY under /hiddens — when the route is /chat
  // but the current selection is hidden, fall back to the canonical
  // new-chat reset (same as ⌘N: clear thread, select nothing, strip ?id=)
  // instead of redirecting, so "Back to chats" never bounces the user
  // straight back into the hidden chat they were reading.
  const routeGuardPathname = usePathname();
  useEffect(() => {
    if (!currentHiddenConversation) return;
    const path = routeGuardPathname ?? "";
    const onHiddenRoute = /\/hiddens(\/|$)/.test(path);
    const onChatRoute = /\/chat\/?$/.test(path);
    if (onChatRoute && !onHiddenRoute) {
      startNewChatSession();
    }
  }, [currentHiddenConversation, routeGuardPathname]);
  const conversationTitle = isTemporaryMode
    ? "Temporary Chat"
    : (currentConversation?.title ??
        currentHiddenConversation?.title ??
        null);

  // Collapse any enlarged ActivityBar when switching conversations so the new
  // chat always opens cleanly folded.
  useEffect(() => {
    useActivityBarStore.getState().closeAll();
  }, [currentConversationId]);

  // Export & Move to project dialogs (opened from the chat top bar).
  const [exportOpen, setExportOpen] = useState(false);
  // ── SUMMARIZE THIS CHAT (PRD 1, 2026-12-30) ──────────────────────────
  // Runs on the CURRENTLY SELECTED provider through the app's own
  // chat-proxy relay — the same path every agent turn uses — so it can
  // never hit the old "failed to fetch" CORS wall.
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [summaryBusy, setSummaryBusy] = useState(false);
  const [summaryText, setSummaryText] = useState("");
  const { providers: providerRows } = useProviders();

  const handleSummarizeChat = useCallback(async () => {
    setSummaryOpen(true);
    setSummaryBusy(true);
    setSummaryText("");
    try {
      const store = useChatStore.getState();
      const summary = await summarizeChat({
        messages: store.messages,
        providers: providerRows,
        selectedProviderId: store.selectedProviderId,
        selectedModel: store.selectedModel,
      });
      setSummaryText(summary);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Summarization failed");
      setSummaryOpen(false);
    } finally {
      setSummaryBusy(false);
    }
  }, [providerRows]);
  const [moveProjectOpen, setMoveProjectOpen] = useState(false);
  const importChatInputRef = useRef<HTMLInputElement>(null);
  const queryClient = useQueryClient();

  const handleImportChat = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? []);
      e.target.value = "";
      if (files.length === 0) return;
      const userId = useAuthStore.getState().user?.id;
      if (!userId) {
        toast.error("Sign in to import chats.");
        return;
      }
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
        toast.success(
          `Imported ${totalConvs} chat${totalConvs === 1 ? "" : "s"} (${totalMsgs} message${totalMsgs === 1 ? "" : "s"}).`,
        );
        if (firstId) {
          void selectConversation(firstId);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Could not import chat file.");
      }
    },
    [queryClient, selectConversation],
  );

  // GLOBAL ⌘N / Ctrl+N — "New conversation" (the sidebar button and the
  // command palette both advertise the shortcut). Mounts with the chat
  // workspace only, so it never fires over dashboards or settings.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        void startNewChat();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [startNewChat]);

  // SANDBOX PREWARM (user directive 2026-11-28: "make the sandbox start in
  // chat start not the first message"): kick the user's E2B sandbox the
  // moment the chat workspace mounts — the cold create (or reconnect to the
  // persisted id / metadata lookup) runs while the user types their first
  // message, so the FIRST tool call no longer pays the whole sandbox start
  // inline (the 2–6 minute verify_path / list_folder / ls first-call
  // latency). Fire-and-forget + deduped inside prewarmSandbox (StrictMode
  // double-mount shares one kick); failures are swallowed there — the tools'
  // normal lazy path remains the fallback, so a failed prewarm never breaks
  // the chat.
  const prewarmUserId = useAuthStore((s) => s.user?.id);
  const prewarmAuthResolved = useAuthStore((s) => s.authResolved);
  useEffect(() => {
    if (!prewarmAuthResolved) return; // wait for auth — the key is per-user
    void prewarmSandbox({ userId: prewarmUserId });
  }, [prewarmAuthResolved, prewarmUserId]);

  // ── LEGACY GUARD ────────────────────────────────────────────────────────
  // OnyxCode (Code Mode) is gone. If the store still points at a legacy
  // "code" conversation (a stale pointer from before the removal), fall
  // back to the latest agent conversation (or a fresh new-chat state).
  useEffect(() => {
    const store = useConversationStore.getState();
    const curId = store.currentConversationId;
    const curConv = curId ? conversations.find((c) => c.id === curId) : undefined;
    if (curConv?.mode !== "code") return;
    if (conversationsLoading && conversations.length === 0) return; // wait for the list
    const latestAgent = [...conversations]
      .filter(
        (c) => (!c.mode || c.mode === "agent") && !c.is_archived && !c.project_id,
      )
      .sort((a, b) => (b.updated_at || b.created_at).localeCompare(a.updated_at || a.created_at))[0];
    if (latestAgent) {
      void selectConversation(latestAgent.id);
    } else {
      // The canonical full reset (same path as the New Chat button) — the
      // legacy pointer must not leave any of the previous chat's state.
      void startNewChat();
    }
  }, [conversations, conversationsLoading, selectConversation, startNewChat]);

  // HYDRATION-SAFE TITLE (fixes the "Hydration failed" mismatch on ?id=
  // reloads): the conversation store rehydrates SYNCHRONOUSLY from
  // sessionStorage on the client, so the first client render knows the
  // active conversation id while the SSR pass could not — the server frame
  // rendered the plain "New conversation" heading, the client frame the
  // shimmer/title → mismatch. `useSyncExternalStore` with a false SERVER
  // snapshot gives a lint-clean mounted gate: false during SSR AND the
  // hydration render (matching the server frame exactly), true afterwards.
  const titleHydrated = useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );

  // Composio gate — the Platforms chat sidebar exists ONLY while a Composio
  // API key is stored (Settings → Platforms). `composio_api_key_present`
  // is a non-secret flag on the settings row (the key itself is encrypted in
  // the vault and never leaves it except as the transient proxy header).
  const { settings } = useSettings();
  const composioConnected = !!settings?.composio_api_key_present;

  // Error-log badge: unseen error count on the Logs toggle (resets when any
  // logs surface is opened).
  const unseenErrors = useLogStore((s) => s.unseenErrors);
  const markLogsSeen = useLogStore((s) => s.markSeen);

  // File preview (opened from chat attachments, Files sidebar, or FilesFooter)
  // docks cleanly in the RIGHT sidebar instead of going full screen or
  // colliding with the Files panel.
  const previewFile = useFilePreviewStore((s) => s.file);
  const closePreview = useFilePreviewStore((s) => s.close);
  const previewOpen = Boolean(previewFile);

  // Only one right-hand panel VISIBLE at a time — fully DERIVED during
  // render (no state syncing, so it is React-Compiler-safe). When a file
  // preview is open it owns the right-hand dock cleanly.
  const platformsOpen = !previewOpen && sidePanel === "platforms" && composioConnected;
  const filesOpen = !previewOpen && sidePanel === "files";
  const timelineOpen = !previewOpen && sidePanel === "timeline";
  const logsOpen = !previewOpen && sidePanel === "logs";
  const codePanel = useCodePanelStore((s) => s.open);

  // The panel currently occupying the right-hand dock (drives the auto-rail
  // math below) — a "platforms" choice with the key absent closes the dock.
  const activeDockedPanel: DockedPanelId | null = previewOpen
    ? "preview"
    : platformsOpen
      ? "platforms"
      : sidePanel === "platforms"
        ? null
        : sidePanel;

  // Opening the docked logs panel counts as "seeing" the errors.
  useEffect(() => {
    if (logsOpen) markLogsSeen();
  }, [logsOpen, markLogsSeen]);

  // ── AUTO RAIL (split workspace, PRD §7/§20) ──
  // With a panel docked at md+, collapse the conversation sidebar to its
  // icon rail when the viewport cannot fit sidebar + chat floor + the
  // fitted panel. Revert when the last panel closes or the viewport grows
  // — but ONLY the collapse this layout performed; if the user collapses
  // or expands the sidebar themselves, their choice wins from then on.
  const viewportWidth = useViewportWidth();
  const convCollapsed = useChatSidebarStore((s) => s.collapsed);
  const collapseConv = useChatSidebarStore((s) => s.collapse);
  const expandConv = useChatSidebarStore((s) => s.expand);
  const autoCollapsedByPanelRef = useRef(false);

  useEffect(() => {
    if (!activeDockedPanel) {
      // Last panel closed — restore the sidebar if (and only if) the split
      // layout is what collapsed it.
      if (autoCollapsedByPanelRef.current) {
        autoCollapsedByPanelRef.current = false;
        expandConv();
      }
      return;
    }
    // The user manually expanded while a panel is docked — respect it and
    // stop managing the collapse state for this panel session.
    if (autoCollapsedByPanelRef.current && !convCollapsed) {
      autoCollapsedByPanelRef.current = false;
      return;
    }
    // Below md the panels are mobile drawers — the rail math is moot.
    if (viewportWidth < 768) return;

    const convWidth = readPersistedWidth(
      "conversation-sidebar-width",
      CONV_SIDEBAR_DEFAULT_WIDTH,
    );
    const pref = PANEL_WIDTH_PREFS[activeDockedPanel];
    const panelWidth = readPersistedWidth(pref.storageKey, pref.defaultWidth);
    // Same fit clamp the DockedPanel applies via CSS (100vw - 448px).
    const fitCap = viewportWidth - COLLAPSED_RAIL_WIDTH - MIN_CHAT_WIDTH;
    const effectivePanelWidth = Math.min(panelWidth, Math.max(fitCap, 0));
    const fitsExpanded =
      viewportWidth >= convWidth + MIN_CHAT_WIDTH + effectivePanelWidth;

    if (!fitsExpanded && !convCollapsed) {
      autoCollapsedByPanelRef.current = true;
      collapseConv();
    } else if (fitsExpanded && autoCollapsedByPanelRef.current && convCollapsed) {
      // Viewport grew (window maximized, panel switched to a narrower one) —
      // the rail is no longer needed.
      autoCollapsedByPanelRef.current = false;
      expandConv();
    }
  }, [activeDockedPanel, viewportWidth, convCollapsed, collapseConv, expandConv]);

  // ── HIDE SIDEBAR (user report: "you ignored the hide sidebar button") ──
  // Ctrl/Cmd+B toggles the FULL hide; the header button (rendered only
  // while hidden, md+) brings it back. Orthogonal to the icon-rail
  // collapse above: hidden = the whole pane is gone, collapsed = rail.
  const convHidden = useChatSidebarStore((s) => s.hidden);
  const showConv = useChatSidebarStore((s) => s.show);
  const toggleConvHidden = useChatSidebarStore((s) => s.toggleHidden);
  const toggleConvHiddenRef = useRef(toggleConvHidden);
  toggleConvHiddenRef.current = toggleConvHidden;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        toggleConvHiddenRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const closeSidePanel = useCallback(() => setSidePanel(null), []);

  const handleBackToFiles = useCallback(() => {
    closePreview();
    setSidePanel("files");
  }, [closePreview]);

  const toggleSidePanel = useCallback(
    (panel: Exclude<SidePanel, null>) => {
      const hadPreview = Boolean(useFilePreviewStore.getState().file);
      if (hadPreview) {
        closePreview();
        setSidePanel(panel);
        return;
      }
      setSidePanel((cur) => {
        const wasVisible =
          panel === "platforms" ? cur === "platforms" && composioConnected : cur === panel;
        return wasVisible ? null : panel;
      });
    },
    [composioConnected, closePreview],
  );

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      <ConversationSidebar />
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* Glass top bar (Terra spec): serif conversation title on the left,
            project subheader integrated cleanly inside the header when a
            project workspace is active, and panel toggles on the right.

            HIDE CHAT HEADER (PRD 2026-12-22): the toggle lives in Settings →
            Appearance; the state persists across chats (zustand persist).
            The workspace is a flex column (this bar shrink-0, chat area
            flex-1 min-h-0), so collapsing the bar to height 0 grows the
            chat viewport automatically — no fixed heights to recompute.
            The bar stays MOUNTED and animates height/opacity so the
            transition is seamless in BOTH directions. */}
        <div
          data-project-chrome={activeProject?.id}
          data-header-hidden={headerHidden || undefined}
          inert={headerHidden || undefined}
          className={cn(
            "glass-header flex shrink-0 items-center justify-between gap-2 border-b px-2 sm:px-4",
            activeProject ? "min-h-12 py-1.5" : "h-12",
            "transition-[height,min-height,max-height,opacity,padding] duration-[var(--dur-sidebar)] ease-[cubic-bezier(0.32,0.72,0,1)]",
            headerHidden &&
              "pointer-events-none h-0 max-h-0 min-h-0 overflow-hidden border-b-0 py-0 opacity-0",
          )}
          aria-hidden={headerHidden || undefined}
          style={
            projectAccent
              ? {
                  borderColor: accentAlpha(projectAccent, 0.28),
                  backgroundColor: accentAlpha(projectAccent, 0.05),
                }
              : undefined
          }
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              onClick={openChatSidebar}
              className="animate-press fluid-chip h-9 w-9 shrink-0 p-0 md:hidden"
              title="Open conversations"
              aria-label="Open conversations"
            >
              <Menu className="h-4 w-4" aria-hidden />
            </Button>
            {/* Hidden (fully) on desktop — the only way back besides Ctrl/
                Cmd+B, so it belongs in the header, always one click away. */}
            {convHidden && (
              <Button
                variant="ghost"
                size="sm"
                onClick={showConv}
                className="animate-press fluid-chip hidden h-8 w-8 shrink-0 p-0 md:inline-flex"
                title="Show conversations (Ctrl/Cmd+B)"
                aria-label="Show conversations sidebar"
              >
                <PanelLeftOpen className="h-4 w-4" />
              </Button>
            )}
            {activeProject && <ProjectHeaderBackButton />}
            <div className="flex min-w-0 flex-1 flex-col justify-center">
              {activeProject && (
                <ProjectHeaderSubheader project={activeProject} projectActive={projectActive} />
              )}
              {!titleHydrated ? (
                /* Pre-hydration frame: the deterministic server shape. */
                <h1 className="title-reveal font-display truncate text-[17px] leading-tight font-medium tracking-tight sm:text-lg">
                  {"New conversation"}
                </h1>
              ) : isTemporaryMode ? (
                <div className="flex min-w-0 items-center gap-2">
                  <MessageSquareDashed className="text-primary h-4 w-4 shrink-0" aria-hidden />
                  <h1 className="title-reveal font-display truncate text-[17px] leading-tight font-medium tracking-tight sm:text-lg">
                    Temporary Chat
                  </h1>
                  <span className="border-primary/35 bg-primary/10 text-primary hidden shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium sm:inline-flex">
                    Not saved
                  </span>
                </div>
              ) : currentConversationId && !conversationTitle ? (
                /* PRD §12 — the naming call is in flight: a shimmer skeleton
                   holds the empty title space (no layout jump when the title
                   lands). */
                <span
                  aria-hidden
                  className="shimmer mt-0.5 h-4 w-28 rounded-sm sm:h-5 sm:w-36"
                />
              ) : (
                /* The title reveals with a fade/slide/blur-to-sharp settle
                   (keyed on the text so the generated title, renames, and
                   chat switches all animate in seamlessly). */
                <div className="flex min-w-0 items-center gap-2">
                  <h1
                    key={conversationTitle ?? "new"}
                    className="title-reveal font-display truncate text-[17px] leading-tight font-medium tracking-tight sm:text-lg"
                  >
                    {conversationTitle || "New conversation"}
                  </h1>
                  {currentHiddenConversation && (
                    <span className="border-border bg-muted/80 text-muted-foreground inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium">
                      <EyeOff className="h-2.5 w-2.5" aria-hidden />
                      Hidden
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            {activeProject && <ProjectHeaderActions project={activeProject} />}

            {/* THE ONE HEADER OPTION (user directive 2026-10-21): every other
                chat-header button collapsed into a single ⋮ control that
                expands into the full list. Each entry toggles its panel; the
                open one carries a check so the state is readable in place.

                BUTTONIZED (PRD 2026-12-22): a real 36px-touch-target button
                with hover/active/focus-visible states + Radix keyboard
                handling (Enter/Space/Arrows); the dropdown itself animates
                open/closed (fade+zoom+slide via dropdown-menu.tsx). */}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className="animate-press text-muted-foreground hover:text-foreground hover:bg-foreground/5 relative h-9 w-9 p-0"
                  title="Chat options"
                  aria-label="Open chat options"
                  aria-haspopup="menu"
                >
                  <EllipsisVertical className="h-4 w-4" aria-hidden />
                  {unseenErrors > 0 && (
                    <span className="bg-destructive absolute top-1 right-1 h-2 w-2 rounded-full" aria-label={`${unseenErrors} unseen errors`} aria-hidden />
                  )}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52">
                {/* SUMMARIZE THIS CHAT (PRD 1, 2026-12-30) — runs on the
                    currently selected provider via the app's own relay. */}
                {currentConversationId && (
                  <DropdownMenuItem
                    onClick={() => void handleSummarizeChat()}
                    className="gap-2.5"
                  >
                    <ScrollText className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="flex-1">Summarize this chat</span>
                  </DropdownMenuItem>
                )}
                {/* Export conversation (only with a conversation to export). */}
                {currentConversationId && (
                  <DropdownMenuItem
                    onClick={() => setExportOpen(true)}
                    className="gap-2.5"
                  >
                    <FileDown className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="flex-1">Export conversation</span>
                  </DropdownMenuItem>
                )}
                {/* Move conversation to a project (or back to general chats). */}
                {currentConversationId && !isTemporaryMode && (
                  <DropdownMenuItem
                    onClick={() => setMoveProjectOpen(true)}
                    className="gap-2.5"
                  >
                    <FolderInput className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="flex-1">Move to project</span>
                  </DropdownMenuItem>
                )}
                {/* HIDE/UNHIDE CHAT — NO direct menu option (user round 12:
                    "Don't give direct option to hide chat"). Hiding is a
                    deliberate action on the Hidden page's picker (/hiddens),
                    and hidden chats remain managed there with its Unhide
                    control and the /unhide command inside a hidden chat. */}
                {/* SAVE TEMP → ALL CHATS (PRD 2026-12-22): convert this
                    temporary chat into a normal saved conversation — full
                    history intact, no duplicates. */}
                {isTemporaryMode && (
                  <DropdownMenuItem
                    onClick={() => {
                      if (!currentConversationId) return;
                      void (async () => {
                        try {
                          const saved = await saveTemporaryConversation(currentConversationId);
                          toast.success("Saved to All Chats", {
                            description: saved?.title
                              ? `“${saved.title}” is now in your chat history.`
                              : "This chat is now in your chat history.",
                          });
                        } catch (err) {
                          toast.error(err instanceof Error ? err.message : "Could not save the chat", {
                            description: "The temporary chat is unchanged.",
                          });
                        }
                      })();
                    }}
                    className="gap-2.5"
                  >
                    <Save className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="flex-1">Save to All Chats</span>
                  </DropdownMenuItem>
                )}
                {/* Close / discard Temporary Chat from the header menu. */}
                {isTemporaryMode && (
                  <DropdownMenuItem
                    onClick={() => {
                      const runningTemp = Boolean(
                        useChatStore.getState().isStreaming ||
                          (currentConversationId &&
                            executionHub.getFor(currentConversationId)?.status === "running"),
                      );
                      if (shouldProtectTemporaryDiscard(runningTemp)) {
                        toast.message("Stop the active temporary execution before discarding this chat.");
                        return;
                      }
                      void discardTemporaryConversation(currentConversationId);
                    }}
                    className="gap-2.5"
                  >
                    <X className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="flex-1">Close Temporary Chat</span>
                  </DropdownMenuItem>
                )}
                {/* Import chat from Markdown, PDF, DOCX, TXT, or JSON.
                    TWO-LINE ITEM: the formats are a muted subtitle on its
                    own line (top-aligned icon) instead of cramming them
                    into the label where they wrapped arbitrarily. */}
                <DropdownMenuItem
                  onClick={() => importChatInputRef.current?.click()}
                  className="flex-col items-start gap-0.5 py-2"
                >
                  <FileUp className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="flex-1">
                    <span className="block text-sm leading-tight">Import chat</span>
                    <span className="text-muted-foreground block text-[11px] leading-tight">MD / PDF / DOCX / TXT / JSON</span>
                  </span>
                </DropdownMenuItem>
                {/* Panels section — visually separated from the chat-level
                    actions above so the two groups never read as one list. */}
                <DropdownMenuSeparator className="bg-border" />
                {/* Composio Platforms — only while a Composio key is stored. */}
                {composioConnected && (
                  <DropdownMenuItem
                    onClick={() => toggleSidePanel("platforms")}
                    className="gap-2.5"
                  >
                    <Blocks className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="flex-1">Platforms</span>
                    {platformsOpen && <Check className="h-3.5 w-3.5 shrink-0" aria-hidden />}
                  </DropdownMenuItem>
                )}
                {/* Tool timeline — the whole working session, docked. */}
                <DropdownMenuItem
                  onClick={() => toggleSidePanel("timeline")}
                  className="gap-2.5"
                >
                  <ListTree className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="flex-1">Tool timeline</span>
                  {timelineOpen && <Check className="h-3.5 w-3.5 shrink-0" aria-hidden />}
                </DropdownMenuItem>
                {/* Error logs (unseen-error dot mirrors the menu badge). */}
                <DropdownMenuItem
                  onClick={() => toggleSidePanel("logs")}
                  className="gap-2.5"
                >
                  <ScrollText className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="flex-1">Error logs</span>
                  {unseenErrors > 0 ? (
                    <span className="bg-destructive h-1.5 w-1.5 shrink-0 rounded-full" aria-label={`${unseenErrors} unseen errors`} />
                  ) : logsOpen ? (
                    <Check className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  ) : null}
                </DropdownMenuItem>
                {/* Files. */}
                <DropdownMenuItem onClick={() => toggleSidePanel("files")} className="gap-2.5">
                  <FolderOpen className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="flex-1">Files</span>
                  {filesOpen && <Check className="h-3.5 w-3.5 shrink-0" aria-hidden />}
                </DropdownMenuItem>
                {/* SETTINGS — the ⋮ menu was a dead end for reaching
                    Settings (the rail gear only exists in the EXPANDED
                    sidebar); this closes the loop from an active chat. */}
                <DropdownMenuSeparator className="bg-border" />
                <DropdownMenuItem
                  onClick={() => router.push(`/${locale}/settings/config`)}
                  className="gap-2.5"
                >
                  <Settings className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="flex-1">Settings</span>
                </DropdownMenuItem>
                {/* DATABASE / LIVE PREVIEW — deliberately NOT in this menu
                    (user directive: "remove live preview and database
                    buttons from the three-dot modal"). The panels still
                    dock when the AI's tool cards open them; only the manual
                    menu entries are gone. */}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-hidden">
          <ChatContainer />
        </div>
      </div>

      {/* Right-hand docked panels (PRD §16/§17): in-flow columns on md+
          whose open/close is an animated width change (the main chat
          column shrinks seamlessly — no overlay, no backdrop, no blur),
          and full-height drawers below md. One at a time; each is
          resizable with the width persisted and CSS-fitted so the chat
          column never drops below ~400px. */}

      <DockedPanel
        id="platforms-panel"
        label="Platforms"
        open={platformsOpen}
        onClose={closeSidePanel}
        storageKey="platforms-sidebar-width"
        defaultWidth={380}
        minWidth={280}
        maxWidth={640}
        sheetClassName="w-[90vw] max-w-sm"
      >
        <PlatformsSidebar />
      </DockedPanel>

      <DockedPanel
        id="files-panel"
        label="Files"
        open={filesOpen}
        onClose={closeSidePanel}
        storageKey="file-sidebar-width"
        defaultWidth={380}
        minWidth={240}
        maxWidth={600}
        sheetClassName="w-[85vw] max-w-sm"
      >
        <FileSidebar />
      </DockedPanel>

      <DockedPanel
        id="file-preview-panel"
        label={previewFile?.filename ?? "File preview"}
        open={previewOpen}
        onClose={closePreview}
        storageKey="file-preview-sidebar-width"
        defaultWidth={460}
        minWidth={320}
        maxWidth={760}
        sheetClassName="w-[92vw] max-w-lg"
        // AUDIT FIX: keepAlive preserves the preview's iframe/editor/scroll
        // state across close/reopen — the panel's own docs promise this
        // ("the preview IFRAME would reload…"), but no caller passed it, so
        // every close/reopen remounted the preview from scratch.
        keepAlive
      >
        <FilePreviewPanel
          onBackToFiles={
            isSandboxPreview(previewFile) && previewFile.returnToPanel === "files"
              ? handleBackToFiles
              : undefined
          }
        />
      </DockedPanel>

      <DockedPanel
        id="logs-panel"
        label="Error logs"
        open={logsOpen}
        onClose={closeSidePanel}
        storageKey="logs-sidebar-width"
        defaultWidth={380}
        minWidth={320}
        maxWidth={720}
        sheetClassName="w-[92vw] sm:max-w-md"
      >
        {/* onClose: visible header X on every viewport (PRD §5.2/§6 — the
            panel previously had no visible close control). */}
        <LogsViewer onClose={closeSidePanel} />
      </DockedPanel>

      {/* OnyxCode DOCKED PANELS (audit fix): the Database / Preview panels
          the tool-result cards open — the same DockedPanel anatomy as the
          other right-hand panels, driven by useCodePanelStore instead of
          local SidePanel state so cards and routes can open them. */}
      <DockedPanel
        id="code-database-panel"
        label="Database"
        open={codePanel === "database"}
        onClose={() => useCodePanelStore.getState().setOpen(null)}
        storageKey="code-database-panel-width"
        defaultWidth={440}
        minWidth={320}
        maxWidth={720}
        sheetClassName="w-[92vw] sm:max-w-md"
      >
        <DatabasePanel />
      </DockedPanel>

      <DockedPanel
        id="code-preview-panel"
        label="Live preview"
        open={codePanel === "preview"}
        onClose={() => useCodePanelStore.getState().setOpen(null)}
        storageKey="code-preview-panel-width"
        defaultWidth={520}
        minWidth={360}
        maxWidth={900}
        sheetClassName="w-[95vw] sm:max-w-lg"
      >
        <PreviewPanel
          conversationId={currentConversationId}
          active={codePanel === "preview"}
        />
      </DockedPanel>

      {/* EXECUTION PROOF (dev only) — PRD §8 diagnostics: real runner
          telemetry (pid, heartbeat, provider stream state, token
          timestamps, tool dispatch keys) from the execution-proof store.
          Self-gates to NODE_ENV=development; renders nothing in prod. */}
      <ExecutionProofPanel />

      {/* Hidden multi-format chat file picker (top-bar ⋮ Import chat). */}
      <input
        ref={importChatInputRef}
        type="file"
        multiple
        accept={CHAT_IMPORT_ACCEPT}
        onChange={handleImportChat}
        className="hidden"
      />

      {/* SUMMARIZE THIS CHAT dialog (top-bar entry point). */}
      <Dialog open={summaryOpen} onOpenChange={setSummaryOpen}>
        <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Chat summary</DialogTitle>
            <DialogDescription>
              Generated with your currently selected provider.
            </DialogDescription>
          </DialogHeader>
          {summaryBusy ? (
            <p className="text-muted-foreground py-6 text-center text-sm">
              Summarizing this chat…
            </p>
          ) : (
            <div className="min-w-0">
              <MarkdownContent content={summaryText} />
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Export conversation dialog (top-bar entry point). */}
      <ExportDialog
        conversationId={currentConversationId}
        open={exportOpen}
        onOpenChange={setExportOpen}
      />

      {/* Move conversation to project dialog (top-bar entry point). */}
      <MoveToProjectDialog
        open={moveProjectOpen}
        onOpenChange={setMoveProjectOpen}
        conversationId={currentConversationId}
        conversationTitle={conversationTitle}
        currentProjectId={currentConversation?.project_id ?? activeProject?.id ?? null}
      />

      {/* Project chat-history drawer (PRD §6) — a portal dialog; renders
          nothing while closed. */}
      {activeProject && <ProjectHistoryDrawer />}

      {/* Global semantic search dialog (Task 2-b, PRD §11). */}
      <GlobalSearchDialog />

      <DockedPanel
        id="timeline-panel"
        label="Tool timeline"
        open={timelineOpen}
        onClose={closeSidePanel}
        storageKey="timeline-sidebar-width"
        defaultWidth={340}
        minWidth={280}
        maxWidth={600}
        sheetClassName="w-[85vw] max-w-sm"
      >
        <TimelineSidebar onClose={closeSidePanel} />
      </DockedPanel>

    </div>
  );
}
