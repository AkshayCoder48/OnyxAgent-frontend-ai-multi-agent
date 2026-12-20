"use client";

import { create } from "zustand";
import { persist } from "zustand/middleware";

/**
 * PRIVACY LOCK (2026-12-21 Security & Privacy Center feature).
 *
 * A screen-cover lock, deliberately NOT a key-dropping vault lock: the
 * app's default deployment is non-auth mode (logout is a no-op with a
 * fallback user), so evicting the vault key would brick the session
 * instead of protecting it. The privacy lock instead covers the whole
 * viewport after a configurable idle window so nobody glancing at an
 * unattended machine can read chats; one click (or any key) lifts it.
 *
 *   · enabled / timeoutMinutes: persisted user preference (0 = off)
 *   · locked: SESSION-ONLY state (never persisted — a reload must not
 *     inherit a stale lock from the previous session's storage snapshot;
 *     the idle timer simply re-arms)
 */
export interface PrivacyLockState {
  enabled: boolean;
  /** Idle minutes before the cover appears. 0 while disabled. */
  timeoutMinutes: number;
  /** True while the cover is showing (session state, not persisted). */
  locked: boolean;
  setEnabled: (enabled: boolean) => void;
  setTimeoutMinutes: (minutes: number) => void;
  lockNow: () => void;
  unlock: () => void;
}

export const PRIVACY_LOCK_PRESETS = [1, 5, 10, 30] as const;

/** Sane default: enabled at a gentle 10 minutes. */
export const DEFAULT_PRIVACY_LOCK_MINUTES = 10;

export const usePrivacyLockStore = create<PrivacyLockState>()(
  persist(
    (set) => ({
      enabled: true,
      timeoutMinutes: DEFAULT_PRIVACY_LOCK_MINUTES,
      locked: false,
      setEnabled: (enabled) => set({ enabled }),
      setTimeoutMinutes: (timeoutMinutes) => set({ timeoutMinutes }),
      lockNow: () => set({ locked: true }),
      unlock: () => set({ locked: false }),
    }),
    {
      name: "privacy-lock-v1",
      // `locked` is session state — strip it from every persistence pass.
      partialize: (s) => ({ enabled: s.enabled, timeoutMinutes: s.timeoutMinutes }),
    },
  ),
);

/** Idle milliseconds before lock, or null when the feature is off. */
export function privacyLockIdleMs(s: Pick<PrivacyLockState, "enabled" | "timeoutMinutes">): number | null {
  if (!s.enabled || s.timeoutMinutes <= 0) return null;
  return s.timeoutMinutes * 60_000;
}
