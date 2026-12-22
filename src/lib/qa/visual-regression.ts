/**
 * VISUAL REGRESSION TESTING (PRD §4.5) — baselines live in the sandbox at
 * /home/user/.onyx/baselines/<key>.png with their metadata in OPFS; a
 * comparison runs the SAME documented pixel-diff engine as the
 * reconstruction loop, then classifies the result honestly (no invented
 * thresholds-in-hiding — the decision thresholds are constants here).
 */

import type { VisualDiffReport } from "@/lib/visual/compare";

export const BASELINE_DIR = "/home/user/.onyx/baselines";

export interface VisualBaselineMeta {
  key: string;
  path: string;
  viewport?: string;
  savedAt: string;
  description?: string;
}

export type VisualChangeKind =
  | "unchanged"      // below noise threshold
  | "minor"          // small drift — report, usually fine
  | "unexpected_change" // layout/pixel drift beyond the intended change
  | "regression";    // explicitly flagged as a regression

/** Decision thresholds (documented, deterministic). */
export const UNCHANGED_SHARE = 0.005; // <0.5% changed pixels
export const MINOR_SHARE = 0.02; // <2% changed pixels

export function classifyVisualChange(report: VisualDiffReport, flaggedRegression = false): VisualChangeKind {
  const share = report.changedPixelShare;
  if (share < UNCHANGED_SHARE) return "unchanged";
  if (share < MINOR_SHARE) return flaggedRegression ? "regression" : "minor";
  return flaggedRegression ? "regression" : "unexpected_change";
}

export function baselineKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-|-$/g, "") || "baseline";
}

export function baselinePath(key: string): string {
  return `${BASELINE_DIR}/${key}.png`;
}

/** Baseline metadata store (OPFS JSON). */
export async function saveBaselineMeta(userId: string, meta: VisualBaselineMeta): Promise<void> {
  const { writeFile } = await import("@/lib/storage/opfs");
  await writeFile(userId, "baselines", `${meta.key}.json`, JSON.stringify(meta));
}

export async function loadBaselineMeta(userId: string, key: string): Promise<VisualBaselineMeta | null> {
  const { readTextFile } = await import("@/lib/storage/opfs");
  try {
    return JSON.parse(await readTextFile(`users/${userId}/baselines/${key}.json`)) as VisualBaselineMeta;
  } catch {
    return null;
  }
}

export async function listBaselines(userId: string): Promise<VisualBaselineMeta[]> {
  const { listDir } = await import("@/lib/storage/opfs");
  try {
    const files = await listDir(`users/${userId}/baselines`);
    const metas: VisualBaselineMeta[] = [];
    for (const f of files) {
      if (!f.name.endsWith(".json")) continue;
      const { readTextFile } = await import("@/lib/storage/opfs");
      try {
        metas.push(JSON.parse(await readTextFile(`users/${userId}/baselines/${f.name}`)) as VisualBaselineMeta);
      } catch {
        // skip corrupt baseline meta
      }
    }
    return metas;
  } catch {
    return [];
  }
}
