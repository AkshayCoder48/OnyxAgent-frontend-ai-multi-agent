"use client";

import * as React from "react";

import { privacyLockIdleMs, usePrivacyLockStore } from "@/stores/privacy-lock-store";
import { executionHub } from "@/lib/agent/execution-hub";

/**
 * IDLE TIMER for the Privacy Lock (Security & Privacy Center, 2026-12-21).
 *
 * Mounted ONCE in the dashboard layout. Tracks real user activity
 * (pointer, key, touch, scroll, wheel) and flips the lock when the
 * configured idle window elapses. The timer is re-armed on every activity
 * tick and on preference changes; locking is deferred while a generation
 * is streaming so the cover never lands mid-run and hides live progress —
 * it engages the moment the turn settles + the idle window passes.
 */
export function usePrivacyLockIdle() {
  const enabled = usePrivacyLockStore((s) => s.enabled);
  const timeoutMinutes = usePrivacyLockStore((s) => s.timeoutMinutes);
  const lockNow = usePrivacyLockStore((s) => s.lockNow);

  React.useEffect(() => {
    const idleMs = privacyLockIdleMs({ enabled, timeoutMinutes });
    if (!idleMs) return;

    let timer: number | null = null;
    const arm = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        // Never cover a live turn — re-arm and check again instead.
        if (executionHub.listRunning().length > 0) {
          arm();
          return;
        }
        lockNow();
      }, idleMs);
    };

    const onActivity = () => arm();
    const events: (keyof WindowEventMap)[] = [
      "pointerdown",
      "keydown",
      "wheel",
      "touchstart",
      "scroll",
    ];
    for (const e of events) window.addEventListener(e, onActivity, { passive: true });
    arm();

    return () => {
      if (timer !== null) window.clearTimeout(timer);
      for (const e of events) window.removeEventListener(e, onActivity);
    };
  }, [enabled, timeoutMinutes, lockNow]);
}
