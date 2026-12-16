"use client";

import * as React from "react";
import Link from "next/link";
import { toast } from "sonner";
import {
  ArrowRight,
  Cloud,
  Copy,
  Database,
  Eye,
  LibraryBig,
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

import { PageHeader } from "@/components/dashboard/page-header";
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAuth } from "@/hooks";
import { useAuthStore } from "@/stores";
import { ROUTES } from "@/lib/constants";
import { cn } from "@/lib/utils";
import { formatBytes, type OnyxBaseUsage } from "@/lib/onyxbase/files-client";
import {
  kbDelete,
  kbGet,
  kbList,
  kbSpaces,
  kbSearch,
  resolveKBClients,
  subscribeKBChanged,
  type KBItemSummary,
  type KBClients,
  type KBSearchResult,
} from "@/lib/onyxbase/kb-store";
import { KBAddDialog } from "./kb-add-dialog";
import { KBItemDialog } from "./kb-item-dialog";
import { KBFilesView } from "./kb-files-view";
import {
  CitationMeta,
  DocGlyph,
  kbErrorMessage,
  timeAgo,
} from "./kb-shared";

/**
 * Knowledge Base tab — the user-facing manager for the workspace's persistent
 * OnyxBase-backed knowledge (AI-saved knowledge items + hosted files). This
 * is a workspace tool, NOT a chat: clean cards, filters, and detail/edit
 * dialogs over the kb-store API.
 */
export function KnowledgeBasePage() {
  // useAuth (not the raw store) — its mount effect runs authStore.init(),
  // avoiding the cold-navigation hydration race (same pattern as the Cloud
  // settings section). authResolved gates client resolution: until init()
  // settles, the transient "local-user" id is NOT authoritative.
  const { user } = useAuth();
  const authResolved = useAuthStore((s) => s.authResolved);
  const userId = user?.id ?? null;

  const [clients, setClients] = React.useState<KBClients | null>(null);
  const [resolving, setResolving] = React.useState(true);

  const [query, setQuery] = React.useState("");
  const [debounced, setDebounced] = React.useState("");

  const [allItems, setAllItems] = React.useState<KBItemSummary[]>([]);
  const [listLoading, setListLoading] = React.useState(true);
  const [listError, setListError] = React.useState<string | null>(null);
  const [searchResults, setSearchResults] = React.useState<KBSearchResult[] | null>(null);
  const [searchLoading, setSearchLoading] = React.useState(false);

  const [usage, setUsage] = React.useState<OnyxBaseUsage | null>(null);
  const [spaceCount, setSpaceCount] = React.useState<number | null>(null);

  const [view, setView] = React.useState<"knowledge" | "files">("knowledge");
  const [addOpen, setAddOpen] = React.useState(false);
  const [dialog, setDialog] = React.useState<{ itemId: string; edit: boolean } | null>(null);
  const [copyingId, setCopyingId] = React.useState<string | null>(null);
  const [refreshKey, setRefreshKey] = React.useState(0);

  const configured = clients !== null;
  const resolvingView = resolving || !authResolved || !userId;
  const searching = debounced.trim().length > 0;
  const busy = resolvingView || listLoading || searchLoading;

  const refresh = React.useCallback(() => setRefreshKey((k) => k + 1), []);

  // Debounce the search input (~300ms).
  React.useEffect(() => {
    const t = setTimeout(() => setDebounced(query), 300);
    return () => clearTimeout(t);
  }, [query]);

  // LIVE REFRESH: the AI's knowledge_base tool saves knowledge mid-chat
  // and fires the KB change event — re-fetch immediately instead of
  // showing stale data until the next manual refresh.
  React.useEffect(() => subscribeKBChanged(refresh), [refresh]);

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

  // Full knowledge list (newest first) — powers the browse list, the type
  // filter (client-side) and the storage strip's item count.
  React.useEffect(() => {
    if (!clients || !userId) return;
    let cancelled = false;
    setListLoading(true);
    setListError(null);
    (async () => {
      try {
        const list = await kbList(clients);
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
        // Hybrid (keyword+semantic) Recall retrieval — fresh every query
        // (the search box is the user's explicit intent).
        const results = await kbSearch(clients, {
          query: q,
          limit: 20,
          noCache: true,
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
  }, [clients, debounced, refreshKey]);

  // Storage strip — account usage (files + bytes) and the reachable Recall
  // spaces (one listSpaces request, cached server-side by the strip's cadence).
  React.useEffect(() => {
    if (!clients) {
      setUsage(null);
      setSpaceCount(null);
      return;
    }
    let cancelled = false;
    (async () => {
      const [statsRes, spacesRes] = await Promise.allSettled([
        clients.files.stats(),
        kbSpaces(clients),
      ]);
      if (cancelled) return;
      if (statsRes.status === "fulfilled") setUsage(statsRes.value);
      if (spacesRes.status === "fulfilled") setSpaceCount(spacesRes.value.length);
    })();
    return () => {
      cancelled = true;
    };
  }, [clients, refreshKey]);

  /** What the list shows: search hits when searching, else the catalog. */
  const displayed: KBItemSummary[] = searching ? (searchResults ?? []) : allItems;

  const dialogSummary = React.useMemo(
    () => (dialog ? (allItems.find((i) => i.id === dialog.itemId) ?? null) : null),
    [dialog, allItems],
  );

  const copyItem = React.useCallback(
    async (item: KBItemSummary) => {
      if (!clients || !userId) return;
      setCopyingId(item.id);
      try {
        const full = await kbGet(clients, item.id);
        if (!full) throw new Error("The item content could not be read.");
        await navigator.clipboard.writeText(full.content);
        toast.success("Copied to clipboard", { description: item.title });
      } catch (e) {
        toast.error("Copy failed", { description: kbErrorMessage(e) });
      } finally {
        setCopyingId(null);
      }
    },
    [clients, userId],
  );

  const deleteItem = React.useCallback(
    async (item: KBItemSummary) => {
      if (!clients || !userId) return;
      try {
        await kbDelete(clients, item.id);
        toast.success("Knowledge deleted", { description: item.title });
        refresh();
      } catch (e) {
        toast.error("Could not delete knowledge", { description: kbErrorMessage(e) });
      }
    },
    [clients, userId, refresh],
  );

  return (
    <div className="h-full overflow-y-auto px-3 py-4 sm:px-6 sm:py-8">
      <div className="mx-auto max-w-5xl space-y-6 pb-8">
        <PageHeader
          eyebrow="Workspace"
          title="Knowledge Base"
          description="Persistent knowledge and resources for this workspace."
          actions={
            configured ? (
              <>
                <Button
                  variant="outline"
                  onClick={refresh}
                  disabled={busy}
                  aria-label="Refresh the Knowledge Base"
                >
                  <RefreshCw aria-hidden className={cn(busy && "animate-spin")} />
                  Refresh
                </Button>
                <Button onClick={() => setAddOpen(true)}>
                  <Plus aria-hidden />
                  Add knowledge
                </Button>
              </>
            ) : undefined
          }
        />

        {resolvingView ? (
          <KBSkeleton />
        ) : !configured ? (
          <NotConfiguredCard />
        ) : (
          <>
            <StorageStrip itemCount={allItems.length} usage={usage} spaceCount={spaceCount} />

            <Tabs value={view} onValueChange={(v) => setView(v as typeof view)}>
              <TabsList className="inline-flex h-auto min-h-10 w-auto items-stretch gap-1 rounded-full border-0 bg-foreground/[0.05] p-1">
                <TabsTrigger
                  value="knowledge"
                  className="h-auto min-h-8 gap-1.5 rounded-full px-4 py-1.5 text-[12.5px] font-medium data-[state=active]:bg-card data-[state=active]:shadow-sm"
                >
                  <LibraryBig aria-hidden className="h-4 w-4" />
                  Knowledge
                  <span className="bg-foreground/[0.07] tabular-nums rounded-full px-1.5 py-px text-[10px] font-semibold">
                    {allItems.length}
                  </span>
                </TabsTrigger>
                <TabsTrigger
                  value="files"
                  className="h-auto min-h-8 gap-1.5 rounded-full px-4 py-1.5 text-[12.5px] font-medium data-[state=active]:bg-card data-[state=active]:shadow-sm"
                >
                  <Paperclip aria-hidden className="h-4 w-4" />
                  Files
                  <span className="bg-foreground/[0.07] tabular-nums rounded-full px-1.5 py-px text-[10px] font-semibold">
                    {usage?.files ?? "—"}
                  </span>
                </TabsTrigger>
              </TabsList>

              {/* forceMount keeps both views (and their state) alive across switches. */}
              <TabsContent
                value="knowledge"
                forceMount
                className="data-[state=inactive]:hidden mt-4 space-y-4"
              >
                {/* Search + type filter pills. */}
                <div className="space-y-3">
                  <div className="relative">
                    <Search
                      aria-hidden
                      className="pointer-events-none absolute top-1/2 left-4 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                    />
                    <Input
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="Hybrid search — keywords or meaning…"
                      aria-label="Search knowledge"
                      className="h-10 rounded-full border-transparent bg-foreground/[0.05] pr-10 pl-10 focus-visible:border-transparent focus-visible:bg-foreground/[0.07]"
                    />
                    {searchLoading ? (
                      <Loader2
                        aria-hidden
                        className="absolute top-1/2 right-3.5 h-4 w-4 -translate-y-1/2 animate-spin text-muted-foreground"
                      />
                    ) : query ? (
                      <button
                        type="button"
                        onClick={() => setQuery("")}
                        aria-label="Clear search"
                        className="hover:bg-foreground/10 absolute top-1/2 right-2.5 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground"
                      >
                        <X aria-hidden className="h-3.5 w-3.5" />
                      </button>
                    ) : null}
                  </div>
                  {searching && searchResults !== null ? (
                    <p className="text-muted-foreground text-xs">
                      {searchResults.length} {searchResults.length === 1 ? "match" : "matches"} ·
                      hybrid retrieval with citations
                    </p>
                  ) : null}
                </div>

                {listError ? (
                  <Alert variant="destructive">
                    <AlertTitle>Could not load the Knowledge Base</AlertTitle>
                    <AlertDescription>{listError}</AlertDescription>
                  </Alert>
                ) : listLoading && allItems.length === 0 ? (
                  <div className="space-y-3">
                    {[0, 1, 2, 3].map((i) => (
                      <Skeleton key={i} className="h-28 w-full rounded-xl" />
                    ))}
                  </div>
                ) : searching && searchResults === null ? (
                  // First search in flight (results not in yet) — skeletons,
                  // never a premature "no matches". Re-searches keep the
                  // previous results visible until the new ones land.
                  <div className="space-y-3" aria-busy="true" aria-label="Searching">
                    {[0, 1, 2].map((i) => (
                      <Skeleton key={i} className="h-28 w-full rounded-xl" />
                    ))}
                  </div>
                ) : displayed.length === 0 ? (
                  <KnowledgeEmptyState
                    searching={searching}
                    query={debounced.trim()}
                    onClearSearch={() => setQuery("")}
                    onAdd={() => setAddOpen(true)}
                  />
                ) : (
                  <div className="scrollbar-thin max-h-[65dvh] divide-y divide-border/60 overflow-y-auto pr-1">
                    {displayed.map((item, idx) => {
                      const hit: KBSearchResult | undefined = searching
                        ? (searchResults ?? [])[idx]
                        : undefined;
                      return (
                        <KnowledgeItemCard
                          key={`${item.id}-${hit?.chunkId ?? "doc"}`}
                          item={item}
                          hit={hit}
                          copying={copyingId === item.id}
                          onOpen={(i) => setDialog({ itemId: i.id, edit: false })}
                          onEdit={(i) => setDialog({ itemId: i.id, edit: true })}
                          onCopy={copyItem}
                          onDelete={deleteItem}
                        />
                      );
                    })}
                  </div>
                )}
              </TabsContent>

              <TabsContent
                value="files"
                forceMount
                className="data-[state=inactive]:hidden mt-4"
              >
                <KBFilesView clients={clients} refreshKey={refreshKey} onChanged={refresh} />
              </TabsContent>
            </Tabs>
          </>
        )}
      </div>

      {/* Dialogs (portalled) */}
      {clients && userId && (
        <>
          <KBAddDialog
            open={addOpen}
            onOpenChange={setAddOpen}
            clients={clients}
            onSaved={refresh}
          />
          <KBItemDialog
            open={dialog !== null}
            onOpenChange={(o) => {
              if (!o) setDialog(null);
            }}
            clients={clients}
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
// Knowledge card.
// ---------------------------------------------------------------------------

interface KnowledgeItemCardProps {
  item: KBItemSummary;
  /** The search hit (a Recall chunk) when this row came from a search. */
  hit?: KBSearchResult;
  copying: boolean;
  onOpen: (item: KBItemSummary) => void;
  onEdit: (item: KBItemSummary) => void;
  onCopy: (item: KBItemSummary) => void | Promise<void>;
  onDelete: (item: KBItemSummary) => void | Promise<void>;
}

function KnowledgeItemCard({
  item,
  hit,
  copying,
  onOpen,
  onEdit,
  onCopy,
  onDelete,
}: KnowledgeItemCardProps) {
  return (
    // Flat editorial row at page scale — the document glyph tile carries the
    // visual weight, the hover surface replaces a card border.
    <article className="group -mx-2 flex items-start gap-3.5 rounded-2xl px-2 py-3.5 transition-colors hover:bg-foreground/[0.03]">
      <DocGlyph className="h-10 w-10" />
      <div className="min-w-0 flex-1">
        {/* The whole title block opens the detail dialog (large touch target). */}
        <button
          type="button"
          onClick={() => onOpen(item)}
          aria-label={`Open “${item.title}”`}
          className="no-glass min-w-0 flex w-full cursor-pointer rounded-md text-left focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
        >
          <h3 className="flex items-center gap-1.5 truncate text-[15px] font-semibold text-foreground">
            <span className="truncate">{item.title}</span>
          </h3>
        </button>
        {hit?.excerpt ? (
          <p className="text-muted-foreground mt-1 line-clamp-2 text-[13px] leading-relaxed">
            {hit.excerpt}
          </p>
        ) : null}
        <p className="text-muted-foreground/80 mt-1.5 flex flex-wrap items-center gap-x-2 text-[11px]">
          {hit ? (
            <CitationMeta hit={hit} />
          ) : item.chunks != null ? (
            <span>{item.chunks} chunks</span>
          ) : null}
          <span>updated {timeAgo(item.updatedAt)}</span>
        </p>
      </div>

      {/* min-h/w-11 = 44px touch targets (spec); quiet hover-revealed
          actions that melt into the flat row. */}
      <div className="flex shrink-0 items-center gap-0.5 opacity-60 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
        <IconButton
          size="icon"
          className="text-muted-foreground hover:text-foreground hover:bg-foreground/8 min-h-11 min-w-11 rounded-lg"
          aria-label={`Open “${item.title}”`}
          onClick={() => onOpen(item)}
        >
          <Eye aria-hidden className="h-4 w-4" />
        </IconButton>
        <IconButton
          size="icon"
          className="text-muted-foreground hover:text-foreground hover:bg-foreground/8 min-h-11 min-w-11 rounded-lg"
          aria-label={`Edit “${item.title}”`}
          onClick={() => onEdit(item)}
        >
          <Pencil aria-hidden className="h-4 w-4" />
        </IconButton>
        <IconButton
          size="icon"
          className="text-muted-foreground hover:text-foreground hover:bg-foreground/8 min-h-11 min-w-11 rounded-lg"
          aria-label={`Copy content of “${item.title}”`}
          disabled={copying}
          onClick={() => void onCopy(item)}
        >
          {copying ? (
            <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
          ) : (
            <Copy aria-hidden className="h-4 w-4" />
          )}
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
// Storage strip.
// ---------------------------------------------------------------------------

function StorageStrip({
  itemCount,
  usage,
  spaceCount,
}: {
  itemCount: number;
  usage: OnyxBaseUsage | null;
  spaceCount: number | null;
}) {
  const tiles: { icon: typeof LibraryBig; value: string; label: string }[] = [
    {
      icon: LibraryBig,
      value: String(itemCount),
      label: itemCount === 1 ? "knowledge document" : "knowledge documents",
    },
    { icon: Paperclip, value: String(usage?.files ?? "—"), label: "hosted files" },
    { icon: Database, value: String(spaceCount ?? "—"), label: spaceCount === 1 ? "recall space" : "recall spaces" },
  ];
  return (
    <section
      aria-label="Knowledge Base storage"
      className="grid grid-cols-1 gap-2.5 sm:grid-cols-3"
    >
      {tiles.map((t) => (
        <div
          key={t.label}
          className="flex items-center gap-3 rounded-2xl border border-border/70 bg-card px-4 py-3"
        >
          <span className="bg-primary/10 text-primary inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl">
            <t.icon aria-hidden className="h-[18px] w-[18px]" />
          </span>
          <div className="min-w-0">
            <p className="text-foreground tabular-nums truncate text-lg font-semibold leading-tight">
              {t.value}
            </p>
            <p className="text-muted-foreground truncate text-[11.5px]">{t.label}</p>
          </div>
        </div>
      ))}
      <div className="flex items-center justify-between gap-2 sm:col-span-3">
        <span className="text-muted-foreground inline-flex items-center gap-1.5 text-xs">
          <Cloud aria-hidden className="h-3.5 w-3.5 shrink-0" />
          Persisted in OnyxBase Recall — hybrid search with citations
        </span>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Empty states.
// ---------------------------------------------------------------------------

function KnowledgeEmptyState({
  searching,
  query,
  onClearSearch,
  onAdd,
}: {
  searching: boolean;
  query: string;
  onClearSearch: () => void;
  onAdd: () => void;
}) {
  if (searching) {
    return (
      <EmptyState
        icon={<SearchX aria-hidden className="h-5 w-5 text-muted-foreground" />}
        title={`No matches for “${query}”`}
        hint="Recall's hybrid search found nothing — try different words, or clear the search to browse everything."
        action={
          <Button variant="outline" size="sm" onClick={onClearSearch}>
            Clear search
          </Button>
        }
      />
    );
  }
  return (
    <EmptyState
      icon={<LibraryBig aria-hidden className="h-5 w-5 text-muted-foreground" />}
      title="No knowledge yet"
      hint="The AI saves important workspace knowledge here automatically — decisions, conventions, research and memories that outlive the chat. You can add your own too."
      action={
        <Button size="sm" onClick={onAdd}>
          <Plus aria-hidden />
          Add knowledge
        </Button>
      }
    />
  );
}

function EmptyState({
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
    // New empty state: borderless — a soft gradient icon circle floats the
    // message (no dashed box-in-a-box).
    <div className="flex flex-col items-center justify-center px-6 py-16 text-center">
      <div className="from-foreground/[0.06] to-foreground/[0.02] mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br">
        {icon}
      </div>
      <h3 className="mt-4 font-display text-base font-semibold text-foreground">{title}</h3>
      {hint ? (
        <p className="text-muted-foreground mt-1.5 max-w-md text-sm leading-relaxed">{hint}</p>
      ) : null}
      {action ? <div className="mt-5">{action}</div> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Not-configured setup card + loading skeleton.
// ---------------------------------------------------------------------------

function NotConfiguredCard() {
  return (
    <section className="rounded-2xl border border-foreground/10 bg-card px-6 py-14 text-center sm:py-16">
      <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-primary/10">
        <LibraryBig aria-hidden className="h-6 w-6 text-primary" />
      </div>
      <h2 className="mt-5 font-display text-lg font-semibold tracking-tight text-foreground">
        Connect OnyxBase to enable the Knowledge Base
      </h2>
      <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-muted-foreground">
        The Knowledge Base persists workspace knowledge in your own OnyxBase account — it survives
        chats, sessions and restarts.
      </p>
      <Button asChild className="mt-6">
        <Link href={ROUTES.SETTINGS_API_KEYS}>
          Connect OnyxBase
          <ArrowRight aria-hidden />
        </Link>
      </Button>
    </section>
  );
}

function KBSkeleton() {
  return (
    <div className="space-y-6" aria-busy="true" aria-label="Loading the Knowledge Base">
      <div className="space-y-2">
        <Skeleton className="h-3.5 w-20" />
        <Skeleton className="h-8 w-72 max-w-full" />
        <Skeleton className="h-4 w-96 max-w-full" />
      </div>
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-[66px] w-full rounded-2xl" />
        ))}
      </div>
      <Skeleton className="h-10 w-64 rounded-full" />
      <Skeleton className="h-10 w-full max-w-md rounded-full" />
      <div className="divide-y divide-border/60">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="flex items-start gap-3.5 px-2 py-3.5">
            <Skeleton className="h-10 w-10 shrink-0 rounded-xl" />
            <div className="flex-1 space-y-2 py-0.5">
              <Skeleton className="h-4 w-2/5 rounded-md" />
              <Skeleton className="h-3 w-4/5 rounded-md" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
