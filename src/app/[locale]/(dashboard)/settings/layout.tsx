"use client";

import { useEffect, useRef, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  ArrowLeft,
  Braces,
  Flower2,
  KeyRound,
  Layers,
  Palette,
  Plug,
  Settings,
  Shield,
  Slash,
  Wrench,
} from "lucide-react";

import { cn } from "@/lib/utils";
import { useActiveRoute } from "@/lib/active-route";
import { ROUTES } from "@/lib/constants";
import { PageHeader } from "@/components/dashboard/page-header";
import type { PageTab } from "@/components/dashboard/page-tabs";

/**
 * Settings consolidated into three groups ("sort all similar settings into
 * one and make it less messy" — Terra redesign). Routes are unchanged so
 * existing links keep working; the nav just presents them grouped with
 * tracked-caps section labels.
 *
 * 2026-11-14: the Sandbox (E2B) / Cloud / Schedules tabs are GONE — their
 * key + connection surfaces live in the ONE API Keys tab, so the separate
 * tabs were three ways to reach the same credentials. Their /settings/*
 * routes redirect to /settings/api-keys (see those page files).
 * "Env vars" was renamed to "Environment" (professional naming).
 *
 * UI-STABILIZATION PRD §8.2 (2026-12-24): the nav used `flex-wrap` +
 * `overflow-x-auto`, which WRAPPED groups into stacked rows on narrow
 * viewports — the second row's group label collided with tabs and the
 * wide Workspace group (6 tabs, shrink-0 children that could not shrink)
 * overflowed its row and clipped mid-word at the right edge ("Security &
 * pri"). The bar is now ONE non-wrapping, horizontally scrollable row
 * (group labels inline on ≥sm, hidden on phones) with edge fade hints;
 * nothing can collide and every tab stays reachable.
 */
const SETTINGS_GROUPS: { id: string; label: string; tabs: PageTab[] }[] = [
  {
    id: "agent",
    label: "Agent",
    tabs: [
      { label: "Config", href: ROUTES.SETTINGS_CONFIG, icon: Settings },
      // Pollinations AI — the dedicated media-generation hub (connection,
      // Pollen balance, model defaults, generation prefs, activity logs).
      { label: "Pollinations AI", href: ROUTES.SETTINGS_POLLINATIONS, icon: Flower2 },
      { label: "Slash commands", href: ROUTES.SETTINGS_SLASH_COMMANDS, icon: Slash },
    ],
  },
  {
    id: "extensions",
    label: "Extensions",
    tabs: [
      { label: "Skills", href: ROUTES.SETTINGS_SKILLS, icon: Wrench },
      { label: "Tools", href: ROUTES.SETTINGS_TOOLS, icon: Wrench },
    ],
  },
  {
    id: "workspace",
    label: "Workspace",
    tabs: [
      // Environment gets `Braces` (its ${VAR} syntax) so the adjacent API
      // Keys tab can own the KeyRound glyph without the two reading as one.
      { label: "Environment", href: ROUTES.SETTINGS_ENV, icon: Braces },
      { label: "API Keys", href: ROUTES.SETTINGS_API_KEYS, icon: KeyRound },
      // Snapshots & blobs (2026-12-23, user directive): the workspace
      // time-machine control room — list/verify/restore/merge/delete
      // snapshots, clean orphan blobs, stop auto-push.
      { label: "Snapshots & blobs", href: ROUTES.SETTINGS_SNAPSHOTS, icon: Layers },
      { label: "Platforms", href: ROUTES.SETTINGS_INTEGRATIONS, icon: Plug },
      { label: "Appearance", href: ROUTES.SETTINGS_APPEARANCE, icon: Palette },
      // Security & Privacy Center (2026-12-21): protection posture,
      // privacy lock screen, data controls.
      { label: "Security & privacy", href: ROUTES.SETTINGS_SECURITY, icon: Shield },
    ],
  },
];

/** Grouped tab bar — one horizontally scrollable row, tracked-caps group
 *  labels inline on ≥sm, edge fade hints on both sides. */
function GroupedSettingsTabs() {
  const isActive = useActiveRoute();
  const pathname = usePathname();
  const navRef = useRef<HTMLElement>(null);

  // Keep the ACTIVE tab in view (UI-stabilization PRD §8.2): on a narrow
  // viewport the 13-tab row scrolls, and the browser's anchor-into-view
  // for aria-current links could clip the first group label off the left
  // edge. Centering the active tab on mount AND on every route change
  // keeps both the label and the tab readable from the first paint.
  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const active = nav.querySelector('[aria-current="page"]');
    if (active instanceof HTMLElement) {
      active.scrollIntoView({ block: "nearest", inline: "center", behavior: "instant" });
    }
  }, [pathname]);

  return (
    <div className="relative sticky top-0 z-20 border-b border-border bg-background pb-1">
      {/* Edge fades — subtle scroll cues (PRD §8.2); the scroll bar itself
          is hidden, so these are the only affordance. */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-y-0 left-0 z-10 w-8 bg-gradient-to-r from-background to-transparent"
      />
      <div
        aria-hidden
        className="pointer-events-none absolute inset-y-0 right-0 z-10 w-8 bg-gradient-to-l from-background to-transparent"
      />
      <nav
        ref={navRef}
        aria-label="Settings sections"
        className="flex w-full items-end gap-x-5 overflow-x-auto overscroll-x-contain [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden"
      >
        {SETTINGS_GROUPS.map((group, groupIndex) => (
          <div key={group.id} className="flex shrink-0 items-end">
            {/* Thin vertical divider between groups — separates AGENT /
                EXTENSIONS / WORKSPACE visually without extra chrome. */}
            {groupIndex > 0 && (
              <span
                aria-hidden
                className="mx-1 hidden h-4 w-px self-center bg-border sm:block"
              />
            )}
            <span className="text-muted-foreground/80 mr-2.5 mb-2.5 hidden select-none font-mono text-[9px] font-medium tracking-[0.16em] uppercase sm:inline-block">
              {group.label}
              <span className="text-border mx-1.5">·</span>
            </span>
            {group.tabs.map((tab) => {
              const active = isActive(tab.href, tab.exact);
              return (
                <Link
                  key={tab.href}
                  href={tab.href}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2.5 text-sm font-medium transition-colors",
                    active
                      ? "border-primary text-foreground"
                      : "text-muted-foreground hover:text-foreground border-transparent",
                  )}
                >
                  {tab.icon && (
                    <tab.icon className={cn("h-4 w-4", active && "text-primary")} />
                  )}
                  {tab.label}
                </Link>
              );
            })}
          </div>
        ))}
      </nav>
    </div>
  );
}

export default function SettingsLayout({ children }: { children: ReactNode }) {
  return (
    <div className="settings-scope h-full overflow-y-auto px-3 py-4 sm:px-6 sm:py-8">
      <div className="mx-auto max-w-4xl space-y-6 pb-8">
        {/* BACK TO CHAT (UI-stabilization PRD §8.3): the routed settings
            pages had no dedicated way back to conversations on mobile — the
            header's "Chat" nav link is hidden below lg. One consistent
            control, works on every viewport, returns to the chat
            workspace. */}
        <div className="flex items-center justify-between">
          <Link
            href={ROUTES.CHAT}
            className="text-muted-foreground hover:text-foreground hover:bg-accent inline-flex h-8 items-center gap-1.5 rounded-lg px-2 text-sm font-medium transition-colors"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden />
            Back to chat
          </Link>
        </div>
        <PageHeader
          title="Settings"
          description="Manage your agent, extensions, and workspace — grouped so similar settings live together."
        />
        <GroupedSettingsTabs />
        <div className="min-w-0">{children}</div>
      </div>
    </div>
  );
}
