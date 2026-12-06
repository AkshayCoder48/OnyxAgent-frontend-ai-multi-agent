"use client";

import * as React from "react";
import Link from "next/link";
import { toast } from "sonner";
import {
  ArrowRight,
  ExternalLink,
  FileText,
  LibraryBig,
  Link2,
  Loader2,
  Paperclip,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  SearchX,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAuth } from "@/hooks";
import { useAuthStore } from "@/stores";
import { ROUTES } from "@/lib/constants";
import { cn } from "@/lib/utils";
import {
  formatBytes,
  type OnyxBaseFile,
  type OnyxBaseFileLink,
} from "@/lib/onyxbase/files-client";
import {
  kbDelete,
  kbList,
  kbSearch,
  resolveKBClients,
  type KBClients,
  type KBItemSummary,
  type KBItemType,
  type KBSearchResult,
} from "@/lib/onyxbase/kb-store";
import { KBAddDialog } from "./kb-add-dialog";
import { KBItemDialog } from "./kb-item-dialog";
import {
  KB_TYPE_DOT_CLASS,
  KB_TYPE_FILTERS,
  KB_TYPE_META,
  KBTypeGlyph,
  TagChips,
  kbErrorMessage,
  timeAgo,
} from "./kb-shared";

type KBView = "knowledge" | "files";

/**
 * KnowledgeBasePanel — the compact, panel-adapted sibling of the Knowledge
 * Base page (knowledge-base-page.tsx), built for the ~300–640px docked
 * right-hand column of the chat workspace. Same data contract (resolveKBClients
 * + kbList/kbSearch + the OnyxBase files API) and the same dialogs
 * (KBItemDialog / KBAddDialog), condensed to a fixed header, a segmented
 * Knowledge/Files switcher, search + type pills and compact rows with 44px
 * touch targets. Not the page: no PageHeader, no max-w-5xl, no page-scale
 * empty states.
 */
export function KnowledgeBasePanel() {
  // useAuth (not the raw store) — its mount effect runs authStore.init(),
  // avoiding the cold-navigation hydration race (same pattern as the KB page
  // and the Cloud settings section). authResolved gates client resolution.
  const { user } = useAuth();
  const authResolved = useAuthStore((s) => s.authResolved);
  const userId = user?.id ?? null;

  const [clients, setClients] = React.useState<KBClients | null>(null);
  const [resolving, setResolving] = React.useState(true);

  const [view, setView] = React.useState<KBView>("knowledge");
  const [query, setQuery] = React.useState("");
  const [debounced, setDebounced] = React.useState("");
  const [typeFilter, setTypeFilter] = React.useState<KBItemType | "all">("all");

  const [allItems, setAllItems] = React.useState<KBItemSummary[]>([]);
  const [listLoading, setListLoading] = React.useState(true);
  const [listError, setListError] = React.useState<string | null>(null);
  const [searchResults, setSearchResults] = React.useState<KBSearchResult[] | null>(null);
  const [searchLoading, setSearchLoading] = React.useState(false);

  /** Hosted-file count for the Files tab badge (fed by the files view). */
  const [fileCount, setFileCount] = React.useState<number | null>(null);

  const [addOpen, setAddOpen] = React.useState(false);
  const [dialog, setDialog] = React.useState<{ itemId: string; edit: boolean } | null>(null);
  const [refreshKey, setRefreshKey] = React.useState(0);

  const configured = clients !== null;
  const resolvingView = resolving || !authResolved || !userId;
  const searching = debounced.trim().length > 0;
  const busy = resolvingView || listLoading || searchLoading;

  const refresh = React.useCallback(() => setRefreshKey((k) => k + 1), []);

  // Debounce the search input (~300ms), same cadence as the page.
  React.useEffect(() => {
    const t = setTimeout(() => setDebounced(query), 300);
    return () => clearTimeout(t);
  }, [query]);

  // Resolve the OnyxBase clients once auth has settled (null = not configured).
  React.useEffect(() => {
    if (!authResolved || !userId) return;
    let cancelled = false;
    setResolving(true);
    (async () => {
      const resolved = await resolveKBClients(userId);
      if (!cancelled) {
        setClients(resolved);
        setResolving(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [authResolved, userId]);

  // Full knowledge list (newest first) — powers the browse list and the
  // Knowledge tab badge. The panel mounts with each open, so this doubles as
  // the "refresh on open" behaviour.
  React.useEffect(() => {
    if (!clients || !userId) return;
    let cancelled = false;
    setListLoading(true);
    setListError(null);
    (async () => {
      try {
        const list = await kbList(clients.kv, userId);
        if (!cancelled) setAllItems(list);
      } catch (e) {
        const msg = kbErrorMessage(e);
        if (!cancelled) {
          setListError(msg);
          toast.error("Could not load the Knowledge Base", { description: msg });
        }
      } finally {
        if (!cancelled) setListLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [clients, userId, refreshKey]);

  // Search (debounced query + active type filter). Empty query clears results.
  React.useEffect(() => {
    if (!clients || !userId) return;
    const q = debounced.trim();
    if (!q) {
      setSearchResults(null);
      setSearchLoading(false);
      return;
    }
    let cancelled = false;
    setSearchLoading(true);
    (async () => {
      try {
        const results = await kbSearch(clients.kv, userId, {
          query: q,
          type: typeFilter === "all" ? undefined : typeFilter,
          limit: 50,
        });
        if (!cancelled) setSearchResults(results);
      } catch (e) {
        if (!cancelled) {
          setSearchResults([]);
          toast.error("Search failed", { description: kbErrorMessage(e) });
        }
      } finally {
        if (!cancelled) setSearchLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [clients, userId, debounced, typeFilter, refreshKey]);

  const filteredItems = React.useMemo(
    () => (typeFilter === "all" ? allItems : allItems.filter((i) => i.type === typeFilter)),
    [allItems, typeFilter],
  );

  /** What the list shows: search hits when searching, else the filtered list. */
  const displayed: KBItemSummary[] = searching ? (searchResults ?? []) : filteredItems;

  const dialogSummary = React.useMemo(
    () => (dialog ? (allItems.find((i) => i.id === dialog.itemId) ?? null) : null),
    [dialog, allItems],
  );

  const deleteItem = React.useCallback(
    async (item: KBItemSummary) => {
      if (!clients || !userId) return;
      // OPTIMISTIC DELETE (2026-11-14 directive — instant UI, background
      // work): the item disappears from the list immediately; the OnyxBase
      // delete runs behind it; on failure it is restored.
      setAllItems((prev) => prev.filter((i) => i.id !== item.id));
      try {
        await kbDelete(clients.kv, userId, item.id);
        toast.success("Knowledge deleted", { description: item.title });
        refresh();
      } catch (e) {
        setAllItems((prev) => (prev.some((i) => i.id === item.id) ? prev : [...prev, item]));
        toast.error("Could not delete knowledge", { description: kbErrorMessage(e) });
      }
    },
    [clients, userId, refresh],
  );

  return (
    <div className="bg-card flex h-full min-h-0 flex-col">
      {/* Header — fixed (never scrolls away). New design: a tinted brand
          tile, a live count subtitle, and the primary action promoted to a
          compact pill button instead of a bare icon. */}
      <div className="fluid-bar flex h-14 shrink-0 items-center justify-between gap-1.5 border-b border-border/70 px-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            aria-hidden
            className="from-primary/15 to-primary/5 text-primary inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br"
          >
            <LibraryBig className="h-4 w-4" />
          </span>
          <div className="min-w-0">
            <h3 className="truncate text-[13px] font-semibold leading-tight text-foreground">
              Knowledge Base
            </h3>
            <p className="text-muted-foreground truncate text-[10.5px] leading-tight">
              {configured
                ? `${allItems.length} ${allItems.length === 1 ? "item" : "items"} · saved across chats`
                : "Persistent workspace memory"}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            asChild
            variant="ghost"
            size="icon"
            className="text-muted-foreground hover:text-foreground hover:bg-foreground/5 h-8 w-8 rounded-lg"
          >
            <Link
              href={ROUTES.KNOWLEDGE_BASE}
              title="Open the full Knowledge Base page"
              aria-label="Open the full Knowledge Base page"
            >
              <ExternalLink aria-hidden className="h-4 w-4" />
            </Link>
          </Button>
          {configured && (
            <>
              <Button
                variant="ghost"
                size="icon"
                onClick={refresh}
                disabled={busy}
                className="text-muted-foreground hover:text-foreground hover:bg-foreground/5 h-8 w-8 rounded-lg"
                title="Refresh"
                aria-label="Refresh the Knowledge Base"
              >
                <RefreshCw aria-hidden className={cn("h-4 w-4", busy && "animate-spin")} />
              </Button>
              <Button
                variant="default"
                size="sm"
                onClick={() => setAddOpen(true)}
                className="h-8 gap-1 rounded-lg px-2.5 text-[11.5px] font-semibold"
                title="Add knowledge"
              >
                <Plus aria-hidden className="h-3.5 w-3.5" />
                Add
              </Button>
            </>
          )}
        </div>
      </div>

      {/* Controls — segmented Knowledge/Files switcher (+ search + type pills
          on the Knowledge view), fixed above the scrolling list. */}
      {configured && (
        <div className="space-y-2.5 border-b border-border/70 bg-muted/25 px-3 py-2.5">
          <Tabs value={view} onValueChange={(v) => setView(v as KBView)}>
            <TabsList className="h-9 grid w-full grid-cols-2 gap-1 rounded-full border-0 bg-foreground/[0.05] p-1">
              <TabsTrigger
                value="knowledge"
                className="gap-1.5 rounded-full text-[11.5px] font-medium data-[state=active]:bg-card data-[state=active]:shadow-sm"
              >
                <LibraryBig aria-hidden className="h-3.5 w-3.5" />
                Knowledge
                <span className="bg-foreground/[0.07] tabular-nums rounded-full px-1.5 py-px text-[10px] font-semibold">
                  {allItems.length}
                </span>
              </TabsTrigger>
              <TabsTrigger
                value="files"
                className="gap-1.5 rounded-full text-[11.5px] font-medium data-[state=active]:bg-card data-[state=active]:shadow-sm"
              >
                <Paperclip aria-hidden className="h-3.5 w-3.5" />
                Files
                <span className="bg-foreground/[0.07] tabular-nums rounded-full px-1.5 py-px text-[10px] font-semibold">
                  {fileCount ?? "—"}
                </span>
              </TabsTrigger>
            </TabsList>
          </Tabs>

          {view === "knowledge" && (
            <>
              <div className="relative">
                <Search
                  aria-hidden
                  className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search titles, tags, content…"
                  aria-label="Search knowledge"
                  className="h-9 rounded-full border-transparent bg-foreground/[0.05] pr-9 pl-9.5 text-[12.5px] focus-visible:border-transparent focus-visible:bg-foreground/[0.07]"
                />
                {searchLoading ? (
                  <Loader2
                    aria-hidden
                    className="absolute top-1/2 right-3 h-4 w-4 -translate-y-1/2 animate-spin text-muted-foreground"
                  />
                ) : query ? (
                  <button
                    type="button"
                    onClick={() => setQuery("")}
                    aria-label="Clear search"
                    className="hover:bg-foreground/10 absolute top-1/2 right-2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground"
                  >
                    <X aria-hidden className="h-3.5 w-3.5" />
                  </button>
                ) : null}
              </div>
              {searching && searchResults !== null ? (
                <p className="text-muted-foreground px-1 text-[10.5px]">
                  {searchResults.length} {searchResults.length === 1 ? "match" : "matches"}
                </p>
              ) : null}
              <div
                className="scrollbar-thin -mx-3 flex items-center gap-1.5 overflow-x-auto px-3 pb-0.5"
                role="group"
                aria-label="Filter knowledge by type"
              >
                {KB_TYPE_FILTERS.map((f) => {
                  const active = typeFilter === f.value;
                  return (
                    <button
                      key={f.value}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setTypeFilter(f.value)}
                      className={cn(
                        "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[11px] font-medium transition-colors",
                        active
                          ? "bg-primary/15 text-primary"
                          : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground",
                      )}
                    >
                      {f.value !== "all" ? (
                        <span
                          aria-hidden
                          className={cn(
                            "h-1.5 w-1.5 shrink-0 rounded-full",
                            KB_TYPE_DOT_CLASS[f.value as keyof typeof KB_TYPE_DOT_CLASS],
                          )}
                        />
                      ) : null}
                      {f.label}
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}

      {/* The fixed scroll area — rows scroll inside this bounded container
          (the panel never grows unboundedly), styled scrollbar. */}
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {resolvingView ? (
          <PanelSkeleton />
        ) : !configured ? (
          <NotConfiguredCard />
        ) : (
          <>
            {/* Knowledge view — kept mounted (hidden) while Files is shown,
                so switches are instant and the search state survives. */}
            <div className={cn(view !== "knowledge" && "hidden")}>
              {listError ? (
                <Alert variant="destructive">
                  <AlertTitle>Could not load the Knowledge Base</AlertTitle>
                  <AlertDescription>{listError}</AlertDescription>
                </Alert>
              ) : listLoading && allItems.length === 0 ? (
                <ListSkeleton />
              ) : searching && searchResults === null ? (
                // First search in flight — skeletons, never a premature
                // "no matches" (re-searches keep the stale results visible).
                <div aria-busy="true" aria-label="Searching">
                  <ListSkeleton />
                </div>
              ) : displayed.length === 0 ? (
                <KnowledgeEmptyState
                  searching={searching}
                  query={debounced.trim()}
                  typeFilter={typeFilter}
                  onClearSearch={() => setQuery("")}
                  onAdd={() => setAddOpen(true)}
                />
              ) : (
                <div className="divide-y divide-border/60">
                  {displayed.map((item) => {
                    const result = searching
                      ? searchResults?.find((r) => r.id === item.id)
                      : undefined;
                    return (
                      <KnowledgeRow
                        key={item.id}
                        item={item}
                        excerpt={result?.excerpt}
                        matchedOn={result?.matchedOn}
                        onOpen={(i) => setDialog({ itemId: i.id, edit: false })}
                        onEdit={(i) => setDialog({ itemId: i.id, edit: true })}
                        onDelete={deleteItem}
                      />
                    );
                  })}
                </div>
              )}
            </div>

            {/* Files view — loads its own list, reports the count up for the
                tab badge, stays mounted (hidden) while Knowledge is shown. */}
            <div className={cn(view !== "files" && "hidden")}>
              <KBFilesCompact
                clients={clients}
                refreshKey={refreshKey}
                onChanged={refresh}
                onCount={setFileCount}
              />
            </div>
          </>
        )}
      </div>

      {/* Dialogs (portalled) — the same ones the full page uses. */}
      {clients && userId && (
        <>
          <KBAddDialog
            open={addOpen}
            onOpenChange={setAddOpen}
            kv={clients.kv}
            userId={userId}
            onSaved={refresh}
          />
          <KBItemDialog
            open={dialog !== null}
            onOpenChange={(o) => {
              if (!o) setDialog(null);
            }}
            kv={clients.kv}
            userId={userId}
            itemId={dialog?.itemId ?? null}
            summary={dialogSummary}
            initialEdit={dialog?.edit ?? false}
            onSaved={refresh}
            onDeleted={refresh}
          />
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Compact knowledge row.
// ---------------------------------------------------------------------------

interface KnowledgeRowProps {
  item: KBItemSummary;
  excerpt?: string;
  matchedOn?: string[];
  onOpen: (item: KBItemSummary) => void;
  onEdit: (item: KBItemSummary) => void;
  onDelete: (item: KBItemSummary) => void | Promise<void>;
}

function KnowledgeRow({ item, excerpt, matchedOn, onOpen, onEdit, onDelete }: KnowledgeRowProps) {
  return (
    // New row design: flat editorial row — no card border; a soft hover
    // surface + the type glyph tile carry the visual weight instead.
    <article className="group -mx-1.5 flex items-start gap-2.5 rounded-xl px-1.5 py-2.5 transition-colors hover:bg-foreground/[0.035]">
      <KBTypeGlyph type={item.type} />
      <div className="min-w-0 flex-1">
        {/* The whole text block opens the detail dialog (large touch target). */}
        <button
          type="button"
          onClick={() => onOpen(item)}
          aria-label={`Open “${item.title}”`}
          className="min-w-0 flex w-full cursor-pointer rounded-md text-left focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
        >
          <h4 className="flex items-center gap-1.5 truncate text-[13px] font-semibold text-foreground">
            <span className="truncate">{item.title}</span>
            {item.source === "ai" ? (
              <Sparkles
                aria-label="Saved by the AI"
                className="text-primary h-3 w-3 shrink-0"
              />
            ) : null}
          </h4>
          {excerpt ? (
            <p className="mt-0.5 line-clamp-1 text-[11.5px] leading-relaxed text-muted-foreground">
              {excerpt}
            </p>
          ) : null}
          <p className="text-muted-foreground/80 mt-0.5 flex items-center gap-1.5 truncate text-[10.5px]">
            {matchedOn && matchedOn.length > 0 ? (
              <span className="text-primary/80 truncate">matched in {matchedOn.join(" · ")}</span>
            ) : (
              <>
                <span>{KB_TYPE_META[item.type]}</span>
                <span aria-hidden>·</span>
              </>
            )}
            <span>updated {timeAgo(item.updatedAt)}</span>
          </p>
        </button>
        {item.tags.length > 0 ? (
          <div className="mt-1">
            <TagChips tags={item.tags} max={2} />
          </div>
        ) : null}
      </div>
        {/* min-h/w-11 = 44px touch targets (spec); quiet hover-revealed
            actions that melt into the flat row. */}
        <div className="flex shrink-0 items-center gap-0.5 opacity-60 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
          <IconButton
            size="icon"
            className="text-muted-foreground hover:text-foreground hover:bg-foreground/8 min-h-11 min-w-11 rounded-lg"
            aria-label={`Edit “${item.title}”`}
            onClick={() => onEdit(item)}
          >
            <Pencil aria-hidden className="h-4 w-4" />
          </IconButton>
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <IconButton
                size="icon"
                className="text-muted-foreground hover:text-destructive hover:bg-destructive/10 min-h-11 min-w-11 rounded-lg"
                aria-label={`Delete “${item.title}”`}
              >
                <Trash2 aria-hidden className="h-4 w-4" />
              </IconButton>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Delete this knowledge?</AlertDialogTitle>
                <AlertDialogDescription>
                  “{item.title}” will be permanently removed from the workspace Knowledge Base.
                  This cannot be undone.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                  onClick={() => void onDelete(item)}
                >
                  <Trash2 aria-hidden />
                  Delete
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
    </article>
  );
}

// ---------------------------------------------------------------------------
// Compact hosted-files view.
// ---------------------------------------------------------------------------

/** The file's human-facing name (label first, then original name). */
function fileLabel(f: OnyxBaseFile): string {
  return f.label || f.name || f.fileId || f.id;
}

/** Hosted-file share URL — proxyUrl preferred, made absolute when relative. */
function shareUrl(link: OnyxBaseFileLink, baseUrl: string): string {
  const url = link.proxyUrl || link.url;
  if (/^https?:\/\//i.test(url)) return url;
  return `${baseUrl.replace(/\/+$/, "")}${url.startsWith("/") ? "" : "/"}${url}`;
}

interface KBFilesCompactProps {
  clients: KBClients;
  /** Bumped by the parent's refresh / after mutations. */
  refreshKey: number;
  /** Notify the parent so the knowledge list / badges re-sync. */
  onChanged: () => void;
  /** Reports the hosted-file count up (Files tab badge). */
  onCount: (count: number) => void;
}

/** Compact Files tab — name + size rows, "Get link" (mint + copy) and a
 *  confirmed delete, per the kb-files-view logic in panel proportions. */
function KBFilesCompact({ clients, refreshKey, onChanged, onCount }: KBFilesCompactProps) {
  const [files, setFiles] = React.useState<OnyxBaseFile[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [mintingFor, setMintingFor] = React.useState<string | null>(null);
  const [deleteFile, setDeleteFile] = React.useState<OnyxBaseFile | null>(null);
  const [deleting, setDeleting] = React.useState(false);

  const reload = React.useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      setError(null);
      try {
        const listing = await clients.files.list();
        setFiles(listing.files);
        onCount(listing.files.length);
      } catch (e) {
        setError(kbErrorMessage(e));
      } finally {
        setLoading(false);
      }
    },
    [clients, onCount],
  );

  React.useEffect(() => {
    void reload();
  }, [reload, refreshKey]);

  async function copyLink(file: OnyxBaseFile) {
    setMintingFor(file.id);
    try {
      const fresh = await clients.files.mintLink(file.id);
      await navigator.clipboard.writeText(shareUrl(fresh, clients.baseUrl));
      toast.success("Link copied", {
        description: "Fresh signed link — expires in about 55 minutes.",
      });
    } catch (e) {
      toast.error("Could not copy the link", { description: kbErrorMessage(e) });
    } finally {
      setMintingFor(null);
    }
  }

  async function handleDelete() {
    if (!deleteFile) return;
    setDeleting(true);
    try {
      await clients.files.deleteFile(deleteFile.id);
      toast.success("File deleted", { description: fileLabel(deleteFile) });
      setDeleteFile(null);
      await reload(true);
      onChanged();
    } catch (e) {
      toast.error("Could not delete the file", { description: kbErrorMessage(e) });
    } finally {
      setDeleting(false);
    }
  }

  if (error) {
    return (
      <Alert variant="destructive">
        <AlertTitle>Could not list hosted files</AlertTitle>
        <AlertDescription>{error}</AlertDescription>
      </Alert>
    );
  }

  if (loading && files.length === 0) {
    return <ListSkeleton rowHeight="h-20" />;
  }

  if (files.length === 0) {
    return (
      <PanelEmptyState
        icon={<FileText aria-hidden className="h-5 w-5 text-muted-foreground" />}
        title="No files hosted yet"
        hint="The AI can host important files here via the Knowledge Base tool — they outlive the sandbox."
      />
    );
  }

  return (
    <div className="divide-y divide-border/60">
      {files.map((f) => (
        <div
          key={f.id}
          className="group -mx-1.5 flex items-start gap-2.5 rounded-xl px-1.5 py-2.5 transition-colors hover:bg-foreground/[0.035]"
        >
          <span
            aria-hidden
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-foreground/[0.05] text-foreground/70"
          >
            <FileText aria-hidden className="h-[18px] w-[18px]" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-[13px] font-semibold text-foreground">{fileLabel(f)}</p>
            <p className="text-muted-foreground/80 mt-0.5 truncate text-[10.5px]">
              {formatBytes(f.size)}
              {" · "}
              uploaded {timeAgo(f.uploadedAt ?? f.createdAt)}
            </p>
            {/* 44px touch targets (spec): "Get link" as a compact pill, delete
                a quiet ghost — actions live inside the row, not below it. */}
            <div className="mt-1.5 flex items-center gap-1.5">
              <Button
                variant="outline"
                size="sm"
                className="h-8 rounded-full border-border/70 px-3 text-[11.5px] font-medium"
                disabled={mintingFor === f.id}
                onClick={() => void copyLink(f)}
              >
                {mintingFor === f.id ? (
                  <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Link2 aria-hidden className="h-3.5 w-3.5" />
                )}
                Get link
              </Button>
              <IconButton
                size="icon"
                className="text-muted-foreground hover:text-destructive hover:bg-destructive/10 min-h-11 min-w-11 rounded-lg"
                aria-label={`Delete ${fileLabel(f)}`}
                onClick={() => setDeleteFile(f)}
              >
                <Trash2 aria-hidden className="h-4 w-4" />
              </IconButton>
            </div>
          </div>
        </div>
      ))}

      <AlertDialog open={deleteFile !== null} onOpenChange={(o) => !o && setDeleteFile(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this file?</AlertDialogTitle>
            <AlertDialogDescription>
              “{deleteFile ? fileLabel(deleteFile) : "This file"}” will be permanently removed from
              OnyxBase storage. Existing links will stop working. This cannot be undone.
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
    </div>
  );
}

// ---------------------------------------------------------------------------
// Empty states, setup card, skeletons.
// ---------------------------------------------------------------------------

function KnowledgeEmptyState({
  searching,
  query,
  typeFilter,
  onClearSearch,
  onAdd,
}: {
  searching: boolean;
  query: string;
  typeFilter: KBItemType | "all";
  onClearSearch: () => void;
  onAdd: () => void;
}) {
  if (searching) {
    return (
      <PanelEmptyState
        icon={<SearchX aria-hidden className="h-5 w-5 text-muted-foreground" />}
        title={`No matches for “${query}”`}
        hint="Try different keywords, or clear the search to browse everything."
        action={
          <Button variant="outline" size="sm" onClick={onClearSearch}>
            Clear search
          </Button>
        }
      />
    );
  }
  if (typeFilter !== "all") {
    const label = KB_TYPE_META[typeFilter].toLowerCase();
    return (
      <PanelEmptyState
        icon={<LibraryBig aria-hidden className="h-5 w-5 text-muted-foreground" />}
        title={`No ${label} items yet`}
        hint="Items the AI saves with this type will appear here — or add one yourself."
        action={
          <Button variant="outline" size="sm" onClick={onAdd}>
            <Plus aria-hidden />
            Add knowledge
          </Button>
        }
      />
    );
  }
  return (
    <PanelEmptyState
      icon={<LibraryBig aria-hidden className="h-5 w-5 text-muted-foreground" />}
      title="No knowledge yet"
      hint="The AI saves important workspace knowledge here automatically — you can add your own too."
      action={
        <Button size="sm" onClick={onAdd}>
          <Plus aria-hidden />
          Add knowledge
        </Button>
      }
    />
  );
}

function PanelEmptyState({
  icon,
  title,
  hint,
  action,
}: {
  icon: React.ReactNode;
  title: string;
  hint?: string;
  action?: React.ReactNode;
}) {
  return (
    // New empty state: borderless and calm — a soft gradient icon circle
    // floats the message; no dashed box-in-a-box.
    <div className="flex flex-col items-center justify-center px-4 py-12 text-center">
      <div className="from-foreground/[0.06] to-foreground/[0.02] mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br">
        {icon}
      </div>
      <h4 className="mt-3.5 font-display text-[13px] font-semibold text-foreground">{title}</h4>
      {hint ? (
        <p className="text-muted-foreground mt-1.5 max-w-xs text-xs leading-relaxed">{hint}</p>
      ) : null}
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}

function NotConfiguredCard() {
  return (
    <section className="flex flex-col items-center justify-center rounded-xl border border-dashed px-5 py-10 text-center">
      <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-primary/10">
        <LibraryBig aria-hidden className="text-primary h-6 w-6" />
      </div>
      <h3 className="mt-3.5 font-display text-sm font-semibold tracking-tight text-foreground">
        Connect OnyxBase to use the Knowledge Base
      </h3>
      <p className="mt-1.5 max-w-xs text-xs leading-relaxed text-muted-foreground">
        Knowledge is persisted in your own OnyxBase account — it survives chats, sessions and
        restarts.
      </p>
      <Button asChild size="sm" className="mt-4">
        <Link href={ROUTES.SETTINGS_API_KEYS}>
          Connect OnyxBase
          <ArrowRight aria-hidden />
        </Link>
      </Button>
    </section>
  );
}

function ListSkeleton({ rowHeight = "h-16" }: { rowHeight?: string }) {
  // Flat row-shaped skeletons — they mirror the new divided list (glyph +
  // two text lines) so loading → loaded never jumps.
  return (
    <div className="divide-y divide-border/60" aria-busy="true" aria-label="Loading">
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="flex items-start gap-2.5 px-1.5 py-2.5">
          <Skeleton className="h-9 w-9 shrink-0 rounded-xl" />
          <div className="flex-1 space-y-2 py-0.5">
            <Skeleton className={cn("w-full rounded-md", rowHeight === "h-20" ? "h-4" : "h-3.5")} />
            <Skeleton className="h-3 w-3/5 rounded-md" />
          </div>
        </div>
      ))}
    </div>
  );
}

function PanelSkeleton() {
  return (
    <div className="space-y-3" aria-busy="true" aria-label="Loading the Knowledge Base">
      <Skeleton className="h-9 w-full rounded-full" />
      <Skeleton className="h-9 w-full rounded-full" />
      <Skeleton className="h-7 w-2/3 rounded-full" />
      <ListSkeleton />
    </div>
  );
}
