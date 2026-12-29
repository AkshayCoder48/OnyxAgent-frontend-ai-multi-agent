"use client";

/**
 * RUNNER PROVIDERS — which execution architecture owns the agent loop
 * (the "E2B as a Persistent Cloud Runner" PRD §2/§17).
 *
 * The AI model provider, the cloud runner and the sandbox execution
 * capability are SEPARATE configuration concepts, even when one service
 * performs two of them:
 *
 *   · cloudflare — the default ("existing"): the user's Cloudflare Worker
 *     orchestrates the loop and may use E2B for code execution,
 *   · oar        — the user's own Onyx Agent Runtime device,
 *   · e2b        — the E2B Cloud Runner: the FULL headless OnyxAgent
 *     runtime (LLM rounds, tools, todos, subagents) executes INSIDE the
 *     E2B sandbox as a detached process; the browser is only an observer
 *     and interaction surface.
 *
 * Every execution has exactly ONE authoritative runner — stamped into the
 * run config (`runner_provider`) at dispatch so the poll, the SSE bridge
 * and the reattach path all resolve the SAME lane for a run, regardless
 * of what the user selects for FUTURE turns.
 */

import type { ExecutionMode } from "@/lib/oar/oar-types";

/** The selectable runner provider (the execution-architecture choice). */
export type RunnerProvider = "cloudflare" | "oar" | "e2b";

/** Human-facing labels (Settings → Execution Architecture + toasts). */
export const RUNNER_PROVIDER_LABEL: Record<RunnerProvider, string> = {
  cloudflare: "Existing (Cloudflare)",
  oar: "OAR",
  e2b: "E2B Cloud Runner",
};

/**
 * The persisted settings mode → provider. "existing" means "no override"
 * and maps to the default cloudflare lane; any other value IS the
 * provider. Unknown/corrupt values fall back to the default — a settings
 * row from a future build must never break dispatch.
 */
export function executionModeToProvider(mode: ExecutionMode): RunnerProvider {
  if (mode === "oar" || mode === "e2b") return mode;
  return "cloudflare";
}

/** The provider → persisted settings mode. */
export function providerToExecutionMode(provider: RunnerProvider): ExecutionMode {
  return provider === "cloudflare" ? "existing" : provider;
}

/**
 * The lane a run's SERVER calls (exec_create / exec_get / the SSE bridge)
 * ride on. OAR runs carry their own event source (openEventStream is
 * injected by the dispatch path), so only two server lanes exist — the
 * workspace bridge (`/api/sandbox` → the Cloudflare Worker) and the E2B
 * bridge (`/api/e2b/sandbox` → the sandbox's own exec controller).
 */
export type RunnerLane = "workspace" | "e2b";

/** The server lane for a provider (OAR rows never poll the app's own
 *  bridges — they get openEventStream injected; their fallback lane is
 *  the workspace one for legacy rows). */
export function laneForProvider(provider: RunnerProvider): RunnerLane {
  return provider === "e2b" ? "e2b" : "workspace";
}

/**
 * The lane stamped into a run config (the authoritative per-execution
 * record). Anything that is not the explicit "e2b" stamp is the default
 * workspace lane — a config written before this field existed, an OAR
 * row, or a corrupt value all resolve to the long-standing behavior.
 */
export function laneFromRunConfig(config: unknown): RunnerLane {
  const lane = (config as { runner_provider?: unknown } | null | undefined)?.runner_provider;
  return lane === "e2b" ? "e2b" : "workspace";
}

/** True when the run config identifies the E2B Cloud Runner lane. */
export function isE2BRunnerConfig(config: unknown): boolean {
  return laneFromRunConfig(config) === "e2b";
}

/**
 * Read the user's selected provider (one Dexie read per turn, at dispatch
 * time — the same contract the OAR lane uses).
 */
export async function resolveRunnerProvider(userId: string): Promise<RunnerProvider> {
  const { settingsService } = await import("@/lib/services");
  try {
    return executionModeToProvider(await settingsService.getExecutionMode(userId));
  } catch {
    return "cloudflare";
  }
}
