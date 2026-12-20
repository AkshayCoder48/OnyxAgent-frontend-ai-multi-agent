"use client";

import * as React from "react";
import { Lock } from "lucide-react";

import { usePrivacyLockIdle } from "@/hooks/use-privacy-lock";
import { usePrivacyLockStore } from "@/stores/privacy-lock-store";
import { Button } from "@/components/ui/button";

/**
 * PRIVACY LOCK — the single mount point for the dashboard layout: arms the
 * idle timer and renders the cover overlay when it flips. A component (not
 * a bare hook call) so the SERVER dashboard layout can render it directly
 * — the "use client" boundary lives here.
 */
export function PrivacyLock() {
  usePrivacyLockIdle();
  return <PrivacyLockScreen />;
}

/**
 * PRIVACY LOCK SCREEN — the idle cover for the Security & Privacy Center
 * (see privacy-lock-store.ts for why this is a cover, not a key lock).
 *
 * Renders nothing until `locked` flips. The cover is a full-viewport
 * overlay (fixed, z-max, opaque) that hides every chat surface behind it;
 * any click, tap, or keypress lifts it immediately.
 */
export function PrivacyLockScreen() {
  const locked = usePrivacyLockStore((s) => s.locked);
  const unlock = usePrivacyLockStore((s) => s.unlock);

  // A keypress unlocks too — keyboard users should never have to hunt for
  // the button after walking back to their desk.
  React.useEffect(() => {
    if (!locked) return;
    const onKey = () => unlock();
    window.addEventListener("keydown", onKey, { once: true });
    return () => window.removeEventListener("keydown", onKey);
  }, [locked, unlock]);

  if (!locked) return null;

  return (
    <div
      className="page-enter fixed inset-0 z-[9999] flex flex-col items-center justify-center gap-5 bg-background"
      role="alertdialog"
      aria-label="Session locked for privacy"
    >
      <div className="flex h-16 w-16 items-center justify-center rounded-2xl border border-border/70 bg-card/40 backdrop-blur">
        <Lock className="h-7 w-7 text-muted-foreground" aria-hidden />
      </div>
      <div className="space-y-1 text-center">
        <p className="font-display text-lg tracking-tight text-foreground">
          Session paused for privacy
        </p>
        <p className="max-w-xs text-[13px] leading-relaxed text-muted-foreground">
          Your screen locked after a period of inactivity. Unlock to continue
          where you left off — nothing was closed.
        </p>
      </div>
      <Button onClick={unlock} size="lg" variant="default">
        Unlock
      </Button>
    </div>
  );
}
