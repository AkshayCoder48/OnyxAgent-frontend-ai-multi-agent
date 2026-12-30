"use client";

import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { RunnerMode, VpsConnectionInfo } from "@/lib/runner/types";

/**
 * RUNNER STORE — the selected Runner mode + VPS connection mirror
 * (Multi-Runner PRD §2 / §11).
 *
 * `mode` is what the send path reads to route a NEW job: "browser"
 * (default — execute in the active browser session) or "vps" (execute on
 * the user's VPS, persistent background). The SSH credentials themselves
 * live vault-encrypted in Dexie (settingsService), never here — this
 * store holds only the non-secret connection mirror for instant UI paint
 * plus the per-conversation live job pointers for reconnect.
 *
 * Switching modes NEVER touches in-flight jobs (PRD §11): existing VPS
 * jobs keep running independently and stay reachable through their job
 * pointers until they land.
 *
 * SINGLETON GUARD (same fix as the auth/detached-run stores): one
 * instance on globalThis across HMR reloads.
 */
interface RunnerState {
  /** Which runner executes NEW jobs. Persisted per browser. */
  mode: RunnerMode;
  /** Non-secret VPS connection mirror (masked host, status, version…). */
  vps: VpsConnectionInfo | null;
  /** Live VPS job pointers per conversation — the reattach path uses
   * these (plus the durable Dexie rows) to find in-flight jobs. */
  jobs: Record<string, { jobId: string; updatedAt: number }>;
  setMode: (mode: RunnerMode) => void;
  setVpsConnection: (info: VpsConnectionInfo | null) => void;
  patchVpsConnection: (patch: Partial<VpsConnectionInfo>) => void;
  setJob: (conversationId: string, jobId: string) => void;
  clearJob: (conversationId: string) => void;
}

function createRunnerStore() {
  return create<RunnerState>()(
    persist(
      (set) => ({
        mode: "browser" as RunnerMode,
        vps: null,
        jobs: {},
        setMode: (mode) => set({ mode }),
        setVpsConnection: (vps) => set({ vps }),
        patchVpsConnection: (patch) =>
          set((s) => (s.vps ? { vps: { ...s.vps, ...patch } } : s)),
        setJob: (conversationId, jobId) =>
          set((s) => ({
            jobs: { ...s.jobs, [conversationId]: { jobId, updatedAt: Date.now() } },
          })),
        clearJob: (conversationId) =>
          set((s) => {
            if (!(conversationId in s.jobs)) return s;
            const jobs = { ...s.jobs };
            delete jobs[conversationId];
            return { jobs };
          }),
      }),
      {
        name: "onyx:runner-store",
        version: 1,
        partialize: (s) => ({ mode: s.mode, vps: s.vps, jobs: s.jobs }) as RunnerState,
      },
    ),
  );
}

export const useRunnerStore: ReturnType<typeof createRunnerStore> = (() => {
  const scope = globalThis as typeof globalThis & {
    __onyxRunnerStoreSingleton?: ReturnType<typeof createRunnerStore>;
  };
  return (scope.__onyxRunnerStoreSingleton ??= createRunnerStore());
})();

/** Imperative access for non-React call sites (the send path). */
export function runnerStoreState() {
  return useRunnerStore.getState();
}
