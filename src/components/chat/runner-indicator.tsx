"use client";

/**
 * RUNNER INDICATOR — the small chip in the composer that shows WHERE new
 * jobs execute (Multi-Runner PRD §14 "Active runner indicator"):
 *   "Browser Runner"  — execute in the active browser session
 *   "VPS Runner · Connected" — persistent background execution on the VPS
 * Compact, never occupying excessive space; clicking opens
 * Settings → Execution → Runner Service.
 */

import { Server } from "lucide-react";
import { useRunnerStore } from "@/stores/runner-store";
import { cn } from "@/lib/utils";

export const OPEN_RUNNER_SETTINGS_EVENT = "onyx:open-runner-settings";

export function RunnerIndicator({
  mobileKeyboardOpen,
}: {
  mobileKeyboardOpen?: boolean;
}) {
  const mode = useRunnerStore((s) => s.mode);
  const vps = useRunnerStore((s) => s.vps);
  if (mode !== "vps" && !vps) return null; // Browser default needs no space

  const connected = mode === "vps" && vps?.runnerStatus === "connected";
  const label = connected ? "VPS Runner · Connected" : "VPS Runner";

  return (
    <button
      type="button"
      aria-hidden={mobileKeyboardOpen || undefined}
      onClick={() => {
        try {
          window.dispatchEvent(new Event(OPEN_RUNNER_SETTINGS_EVENT));
        } catch {
          /* best-effort */
        }
      }}
      title={`${label} — click to manage the Runner Service`}
      className={cn(
        "inline-flex min-w-0 shrink-0 items-center gap-1.5 overflow-hidden rounded-full border text-[10px] font-medium tracking-wide transition-all duration-250 ease-[cubic-bezier(0.22,1,0.36,1)]",
        connected
          ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
          : "border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400",
        mobileKeyboardOpen
          ? "pointer-events-none ml-0 max-w-0 border-0 px-0 opacity-0"
          : "ml-1 max-w-[130px] px-2 py-0.5 opacity-100",
      )}
    >
      <Server className="size-2.5 shrink-0" />
      <span className="truncate">{label}</span>
    </button>
  );
}
