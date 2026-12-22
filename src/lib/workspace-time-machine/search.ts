/**
 * SNAPSHOT SEARCH (PRD §5.3) — the dedicated search subtool across
 * historical snapshots. Modes: filename / folder / extension / exact text /
 * content (substring) / semantic (keyword-frequency scoring — a DOCUMENTED
 * method, not claimed embeddings). Results carry snapshot id, name, path,
 * excerpt and match type.
 */

import type { WorkspaceSnapshotRow } from "@/lib/db";

export type SnapshotSearchMode =
  | "filename"
  | "folder"
  | "extension"
  | "exact"
  | "content"
  | "semantic";

export interface SnapshotSearchResult {
  snapshotId: string;
  snapshotName: string;
  path: string;
  excerpt: string;
  matchType: SnapshotSearchMode;
  score: number;
}

export interface SnapshotSearchOptions {
  mode: SnapshotSearchMode;
  query: string;
  /** Cap on files scanned per snapshot (content modes) — reported honestly. */
  maxFilesPerSnapshot?: number;
  maxResults?: number;
}

/** Text reader over ONE snapshot's stored files (injected — OPFS in prod). */
export type HistoricalTextReader = (snapshotId: string, path: string) => Promise<string>;

const STOP = new Set(["the", "and", "for", "with", "that", "this", "from", "into", "your", "you"]);

function tokens(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z0-9._-]+/)
    .filter((t) => t.length >= 3 && !STOP.has(t));
}

export async function searchSnapshots(
  rows: WorkspaceSnapshotRow[],
  reader: HistoricalTextReader,
  opts: SnapshotSearchOptions,
): Promise<SnapshotSearchResult[]> {
  const query = opts.query.trim();
  if (!query) return [];
  const maxResults = opts.maxResults ?? 30;
  const maxFiles = opts.maxFilesPerSnapshot ?? 400;
  const results: SnapshotSearchResult[] = [];
  const qLower = query.toLowerCase();
  const qTokens = tokens(query);

  for (const row of rows) {
    const manifest = row.manifest.slice(0, maxFiles);
    switch (opts.mode) {
      case "filename": {
        for (const m of manifest) {
          const base = m.path.split("/").pop() ?? m.path;
          if (base.toLowerCase().includes(qLower)) {
            results.push({
              snapshotId: row.id,
              snapshotName: row.name,
              path: m.path,
              excerpt: `file (${m.size} bytes)`,
              matchType: "filename",
              score: base.toLowerCase() === qLower ? 1 : 0.7,
            });
          }
        }
        break;
      }
      case "folder": {
        for (const m of manifest) {
          const dir = m.path.split("/").slice(0, -1).join("/");
          if (dir.toLowerCase().includes(qLower)) {
            results.push({
              snapshotId: row.id,
              snapshotName: row.name,
              path: m.path,
              excerpt: `inside ${dir}/`,
              matchType: "folder",
              score: 0.6,
            });
          }
        }
        break;
      }
      case "extension": {
        const ext = query.replace(/^\./, "").toLowerCase();
        for (const m of manifest) {
          const base = m.path.split("/").pop() ?? "";
          if (base.toLowerCase().endsWith(`.${ext}`)) {
            results.push({
              snapshotId: row.id,
              snapshotName: row.name,
              path: m.path,
              excerpt: `.${ext} file (${m.size} bytes)`,
              matchType: "extension",
              score: 0.6,
            });
          }
        }
        break;
      }
      case "exact":
      case "content":
      case "semantic": {
        let scanned = 0;
        for (const m of manifest) {
          if (m.binary || m.size > 512 * 1024) continue;
          scanned++;
          let text: string;
          try {
            text = await reader(row.id, m.path);
          } catch {
            continue;
          }
          const lower = text.toLowerCase();
          if (opts.mode === "exact" || opts.mode === "content") {
            const idx = lower.indexOf(qLower);
            if (idx >= 0) {
              results.push({
                snapshotId: row.id,
                snapshotName: row.name,
                path: m.path,
                excerpt: text.slice(Math.max(0, idx - 60), idx + 120).replace(/\n/g, " ⏎ "),
                matchType: opts.mode,
                score: opts.mode === "exact" ? 1 : 0.8,
              });
            }
          } else {
            // semantic: documented keyword-frequency scoring
            const textTokens = tokens(text);
            if (textTokens.length === 0) continue;
            const counts = new Map<string, number>();
            for (const t of textTokens) counts.set(t, (counts.get(t) ?? 0) + 1);
            let score = 0;
            let matchedTokens = 0;
            for (const t of qTokens) {
              const c = counts.get(t) ?? 0;
              if (c > 0) matchedTokens++;
              score += Math.min(c / Math.sqrt(textTokens.length), 0.5);
            }
            if (matchedTokens >= Math.min(qTokens.length, 2) && score > 0) {
              const first = qTokens.find((t) => (counts.get(t) ?? 0) > 0);
              const idx = first ? lower.indexOf(first) : -1;
              results.push({
                snapshotId: row.id,
                snapshotName: row.name,
                path: m.path,
                excerpt:
                  idx >= 0
                    ? text.slice(Math.max(0, idx - 60), idx + 120).replace(/\n/g, " ⏎ ")
                    : `keyword match (${matchedTokens}/${qTokens.length} terms)`,
                matchType: "semantic",
                score: Math.min(0.95, score),
              });
            }
          }
          if (results.length >= maxResults * 3) break;
        }
        if (scanned >= maxFiles) {
          // honest note: capped scan
          results.push({
            snapshotId: row.id,
            snapshotName: `${row.name} (scan capped at ${maxFiles} files)`,
            path: "",
            excerpt: "search scanned a capped subset of this snapshot",
            matchType: opts.mode,
            score: 0,
          });
        }
        break;
      }
    }
    if (results.length >= maxResults * 3) break;
  }
  return results.sort((a, b) => b.score - a.score).slice(0, maxResults);
}
