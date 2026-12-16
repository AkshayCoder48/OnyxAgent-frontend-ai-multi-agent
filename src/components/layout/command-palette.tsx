"use client";

import { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Command } from "cmdk";
import {
  ArrowRight,
  BookOpen,
  Database,
  EyeOff,
  KeyRound,
  LayoutDashboard,
  LogOut,
  MessageSquare,
  Palette,
  Plus,
  Search,
  Settings,
  Shield,
  Slash,
  UserCircle,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

import { useAuth, useConversations } from "@/hooks";
import { ROUTES } from "@/lib/constants";
import { openHiddenChats } from "@/lib/chat-events";
import { startNewChatSession, startTemporaryChatSession } from "@/lib/chat/new-chat";
import { filterNormalConversations } from "@/lib/chat/privacy";

export function CommandPalette() {
  const router = useRouter();
  const pathname = usePathname();
  const t = useTranslations("nav");
  const { logout } = useAuth();
  const { conversations: rawConversations, selectConversation } = useConversations();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const conversations = filterNormalConversations(rawConversations);

  // Global ⌘K / Ctrl+K shortcut + a custom event so UI buttons can open it.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    const openHandler = () => setOpen(true);
    document.addEventListener("keydown", handler);
    window.addEventListener("command-palette:open", openHandler);
    return () => {
      document.removeEventListener("keydown", handler);
      window.removeEventListener("command-palette:open", openHandler);
    };
  }, []);

  const go = (href: string) => {
    setOpen(false);
    router.push(href);
  };

  return (
    <Command.Dialog
      open={open}
      onOpenChange={setOpen}
      label="Command palette"
      shouldFilter
      overlayClassName="fixed inset-0 z-[60] [background-color:var(--glass-scrim)]"
      contentClassName="border-foreground/15 bg-card text-foreground fixed left-1/2 top-[12vh] z-[61] flex w-[min(92vw,640px)] max-h-[calc(var(--vvh,100dvh)-14vh)] -translate-x-1/2 flex-col overflow-hidden rounded-2xl border shadow-2xl"
    >
      <div className="border-foreground/10 flex shrink-0 items-center gap-3 border-b px-4 py-3">
        <Search className="text-foreground/45 h-4 w-4" />
        <Command.Input
          autoFocus
          value={search}
          onValueChange={setSearch}
          placeholder="Search or jump to…"
          className="text-foreground placeholder:text-foreground/45 flex-1 bg-transparent text-sm outline-none"
        />
        <kbd className="border-foreground/15 text-foreground/55 hidden rounded-md border px-1.5 py-0.5 font-mono text-[10px] sm:inline-block">
          ESC
        </kbd>
      </div>

      <Command.List className="scrollbar-thin min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-2">
        <Command.Empty className="text-foreground/55 px-4 py-10 text-center text-sm">
          No matches.
        </Command.Empty>

        <Group heading="Quick actions">
          <PaletteItem
            icon={Plus}
            label="Start new chat"
            onSelect={() => {
              startNewChatSession();
              go(ROUTES.CHAT);
            }}
            shortcut="⌘N"
          />
          <PaletteItem
            icon={Shield}
            label="Start temporary chat"
            onSelect={() => {
              startTemporaryChatSession();
              go(ROUTES.CHAT);
            }}
          />
          <PaletteItem
            icon={EyeOff}
            label="Open hidden chats"
            onSelect={() => {
              setOpen(false);
              if (pathname?.startsWith(ROUTES.CHAT)) {
                openHiddenChats();
              } else {
                router.push(ROUTES.CHAT);
                window.setTimeout(() => openHiddenChats(), 250);
              }
            }}
          />
          <PaletteItem
            icon={Database}
            label="Upload to knowledge base"
            onSelect={() => go(ROUTES.RAG)}
          />
        </Group>

        {conversations.length > 0 && (
          <Group heading="Recent conversations">
            {conversations.slice(0, 8).map((c) => (
              <PaletteItem
                key={c.id}
                icon={MessageSquare}
                label={c.title?.trim() || "Untitled conversation"}
                onSelect={() => {
                  void selectConversation(c.id);
                  go(`${ROUTES.CHAT}?id=${c.id}`);
                }}
              />
            ))}
          </Group>
        )}

        <Group heading={t("navigate")}>
          <PaletteItem
            icon={LayoutDashboard}
            label={t("dashboard")}
            onSelect={() => go(ROUTES.DASHBOARD)}
          />
          <PaletteItem icon={MessageSquare} label={t("chat")} onSelect={() => go(ROUTES.CHAT)} />
          <PaletteItem icon={UserCircle} label={t("profile")} onSelect={() => go(ROUTES.PROFILE)} />
          <PaletteItem icon={Settings} label={t("settings")} onSelect={() => go(ROUTES.SETTINGS)} />
          <PaletteItem
            icon={BookOpen}
            label={t("apiDocs")}
            onSelect={() => {
              setOpen(false);
              window.open("/docs", "_blank");
            }}
          />
        </Group>

        <Group heading={t("settingsSection")}>
          <PaletteItem
            icon={UserCircle}
            label={t("profile")}
            onSelect={() => go(ROUTES.SETTINGS_PROFILE)}
          />
          <PaletteItem
            icon={Shield}
            label={t("account")}
            onSelect={() => go(ROUTES.SETTINGS_ACCOUNT)}
          />
          <PaletteItem
            icon={Palette}
            label={t("appearance")}
            onSelect={() => go(ROUTES.SETTINGS_APPEARANCE)}
          />
          <PaletteItem
            icon={KeyRound}
            label={t("apiKeys")}
            onSelect={() => go(ROUTES.SETTINGS_API_KEYS)}
          />
          <PaletteItem
            icon={Slash}
            label={t("slashCommands")}
            onSelect={() => go(ROUTES.SETTINGS_SLASH_COMMANDS)}
          />
        </Group>

        <Group heading={t("account")}>
          <PaletteItem
            icon={LogOut}
            label={t("logout")}
            onSelect={() => {
              setOpen(false);
              logout();
            }}
          />
        </Group>
      </Command.List>

      <div className="border-foreground/10 text-foreground/45 flex items-center justify-between border-t px-4 py-2 font-mono text-[10px] tracking-wider uppercase">
        <span className="inline-flex items-center gap-1.5">
          <kbd className="border-foreground/15 rounded border px-1 py-0.5">↑↓</kbd>
          Navigate
        </span>
        <span className="inline-flex items-center gap-1.5">
          <kbd className="border-foreground/15 rounded border px-1 py-0.5">↵</kbd>
          Open
        </span>
      </div>
    </Command.Dialog>
  );
}

function Group({ heading, children }: { heading: string; children: React.ReactNode }) {
  return (
    <Command.Group
      heading={heading}
      className="[&_[cmdk-group-heading]]:text-foreground/45 [&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pt-3 [&_[cmdk-group-heading]]:pb-1.5 [&_[cmdk-group-heading]]:font-mono [&_[cmdk-group-heading]]:text-[10px] [&_[cmdk-group-heading]]:tracking-wider [&_[cmdk-group-heading]]:uppercase"
    >
      {children}
    </Command.Group>
  );
}

function PaletteItem({
  icon: Icon,
  label,
  onSelect,
  shortcut,
}: {
  icon: LucideIcon;
  label: string;
  onSelect: () => void;
  shortcut?: string;
}) {
  return (
    <Command.Item
      onSelect={onSelect}
      className="text-foreground/85 hover:bg-foreground/5 data-[selected=true]:bg-foreground/8 data-[selected=true]:text-foreground flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-sm transition-colors"
    >
      <Icon className="h-4 w-4 shrink-0 opacity-70" />
      <span className="flex-1 truncate">{label}</span>
      {shortcut ? (
        <kbd className="border-foreground/15 text-foreground/55 rounded border px-1.5 py-0.5 font-mono text-[10px]">
          {shortcut}
        </kbd>
      ) : (
        <ArrowRight className="text-foreground/30 h-3.5 w-3.5 opacity-0 transition-opacity data-[selected=true]:opacity-100" />
      )}
    </Command.Item>
  );
}
