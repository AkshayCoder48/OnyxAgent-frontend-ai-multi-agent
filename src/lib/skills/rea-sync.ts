/**
 * REA REPOSITORY SYNCHRONIZER (PRD §8.10) — refreshes the skill manifest
 * from the ACTUAL upstream repository through the GitHub API, so new
 * SKILL.md files become discoverable without shipping an app update.
 *
 * Method:
 *   1. GET the upstream git tree (recursive) — one request that yields
 *      every path + git blob SHA (the same SHA the seed generator stores).
 *   2. Diff tree blobs against the Dexie `skill_registry` rows BY PATH.
 *   3. Fetch SKILL.md content only for added/changed paths (front-matter
 *      name/description extraction), capped per sync — the report says
 *      honestly how many stayed pending when the cap is hit.
 *   4. bulkPut new rows, delete removed rows. User enable/disable state
 *      lives in localStorage (unified-registry.ts) and is NEVER touched,
 *      so local modifications are preserved (PRD §8.10 rule 7).
 *
 * The sandbox-resident part of upstream sync (the maintained AkshayCoder48
 * fork) is automated by `.github/workflows/onyx-upstream-sync.yml` in the
 * fork itself; this module keeps the INDEX in sync.
 */

import { db, type SkillRegistryRow } from "@/lib/db";
import { REA_UPSTREAM } from "./rea-manifest-data";
import {
  ensureReaSeedMaterialized,
  getReaSyncState,
  invalidateSkillRegistry,
  setReaSyncState,
} from "./unified-registry";

const UPSTREAM_API = "https://api.github.com/repos/smartworldarafath/REA_Skill";
const UPSTREAM_RAW = "https://raw.githubusercontent.com/smartworldarafath/REA_Skill/main";

/** Hard cap on per-sync content fetches (rate-limit safety). */
const MAX_CONTENT_FETCHES = 40;

export interface ReaSyncReport {
  success: boolean;
  upstreamSha: string;
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
  /** Paths detected as changed but not yet refetched (cap hit). */
  pending: string[];
  /** GitHub reported a truncated tree — counts are partial (honest). */
  truncated: boolean;
  error?: string;
  syncedAt: string;
}

interface TreeEntry {
  path: string;
  type: string;
  sha: string;
}

function parseFrontmatter(text: string): { name?: string; description?: string } {
  const m = text.match(/^---\s*\n([\s\S]*?)\n---\s*\n/);
  if (!m || !m[1]) return {};
  const out: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const km = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (km && km[1] && km[2] !== undefined) {
      out[km[1].toLowerCase()] = km[2].trim().replace(/^["']|["']$/g, "");
    }
  }
  return { name: out["name"], description: out["description"] };
}

async function fetchTree(): Promise<{ entries: TreeEntry[]; sha: string; truncated: boolean }> {
  const res = await fetch(`${UPSTREAM_API}/git/trees/main?recursive=1`, {
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!res.ok) throw new Error(`GitHub trees API HTTP ${res.status}`);
  const json = (await res.json()) as { sha: string; tree: TreeEntry[]; truncated: boolean };
  return { entries: json.tree ?? [], sha: json.sha, truncated: Boolean(json.truncated) };
}

async function fetchSkillMd(path: string): Promise<{ name?: string; description?: string } | null> {
  try {
    const res = await fetch(`${UPSTREAM_RAW}/${path}`);
    if (!res.ok) return null;
    return parseFrontmatter((await res.text()).slice(0, 20000));
  } catch {
    return null;
  }
}

export async function syncReaSkills(): Promise<ReaSyncReport> {
  const syncedAt = new Date().toISOString();
  try {
    await ensureReaSeedMaterialized();
    const { entries, sha, truncated } = await fetchTree();
    const skillMdPaths = new Map<string, string>(); // path -> blob sha
    for (const e of entries) {
      if (e.type === "blob" && /^skills\/.*SKILL\.md$/.test(e.path)) {
        skillMdPaths.set(e.path, e.sha);
      }
    }
    const existing = await db.skill_registry.where("user_id").equals("global").toArray();
    const byPath = new Map(existing.map((r) => [r.path, r]));

    const addedPaths: string[] = [];
    const changedPaths: string[] = [];
    const removedPaths: string[] = [];
    let unchanged = 0;
    for (const [path, blobSha] of skillMdPaths) {
      const row = byPath.get(path);
      if (!row) addedPaths.push(path);
      else if (row.sha && row.sha !== blobSha) changedPaths.push(path);
      else unchanged += 1;
    }
    for (const row of existing) {
      if (!skillMdPaths.has(row.path)) removedPaths.push(row.path);
    }

    const toFetch = [...addedPaths, ...changedPaths].slice(0, MAX_CONTENT_FETCHES);
    const pending = [...addedPaths, ...changedPaths].slice(MAX_CONTENT_FETCHES);

    for (const path of toFetch) {
      const meta = await fetchSkillMd(path);
      if (!meta) continue; // leave for the next sync — honest, not fabricated
      const parts = path.split("/");
      const category = parts[1] ?? "misc";
      const dirName = parts[parts.length - 2] ?? "";
      const name = meta.name ?? dirName;
      const id = `rea:${category}/${name}`;
      const row: SkillRegistryRow = {
        id,
        user_id: "global",
        name,
        description: (meta.description ?? "").slice(0, 160),
        category,
        path,
        sha: skillMdPaths.get(path) ?? "",
        updated_at: syncedAt,
      };
      await db.skill_registry.put(row);
    }
    for (const path of removedPaths) {
      const row = byPath.get(path);
      if (row) await db.skill_registry.delete(row.id);
    }

    const report: ReaSyncReport = {
      success: true,
      upstreamSha: sha,
      added: toFetch.filter((p) => addedPaths.includes(p)).length,
      updated: toFetch.filter((p) => changedPaths.includes(p)).length,
      removed: removedPaths.length,
      unchanged,
      pending,
      truncated,
      syncedAt,
    };
    setReaSyncState({
      upstreamSha: sha,
      syncedAt,
      lastReport: { added: report.added, updated: report.updated, removed: report.removed, unchanged },
    });
    invalidateSkillRegistry();
    return report;
  } catch (err) {
    return {
      success: false,
      upstreamSha: getReaSyncState()?.upstreamSha ?? REA_UPSTREAM.importedSha,
      added: 0,
      updated: 0,
      removed: 0,
      unchanged: 0,
      pending: [],
      truncated: false,
      error: err instanceof Error ? err.message : String(err),
      syncedAt,
    };
  }
}
