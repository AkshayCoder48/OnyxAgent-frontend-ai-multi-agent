#!/usr/bin/env node
/**
 * Uiverse glass-element discovery workflow (PRD 2026-12-23 §10).
 *
 * Queries the public Uiverse element API for the glass-family categories,
 * filters + dedupes candidates, and prints a ranked shortlist with the
 * source-page URLs where the ACTUAL HTML/CSS lives.
 *
 * IMPORTANT (per the PRD): the API returns METADATA ONLY — friendly ids,
 * types, themes, creators. It NEVER returns the element's HTML/CSS. Before
 * integrating anything this workflow surfaces, open the printed source URL
 * (https://uiverse.io/<username>/<friendlyId>), copy the complete source,
 * and adapt it following the AI Button pattern in
 * src/components/ui/ai-button.tsx (scoped classes, attribution comment,
 * disabled/loading states, light+dark canvas adaptation).
 *
 * Usage:
 *   node scripts/uiverse-discover.mjs            # default glass categories
 *   node scripts/uiverse-discover.mjs "liquid glass" glass-switch
 */

const SEARCHES = [
  "Glass 3d button",
  "Glass button",
  "Transparent button",
  "Liquid glass",
  "Frosted glass",
  "3d glass card",
  "Glass switch",
  "Glass loader",
];

import { readFile } from "node:fs/promises";

const API = "https://uiverse.io/elements?search=";

async function fetchSearch(query) {
  const url = `${API}${encodeURIComponent(query)}&_data=routes%2F%24category`;
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${query}`);
  return res.json();
}

/** Offline fallback: the API 403s datacenter IPs (Cloudflare). A saved
 *  response at scripts/uiverse-cache.json (paste any browser fetch there)
 *  keeps the workflow usable from CI/sandboxes. */
async function fetchSearchWithCache(query) {
  try {
    return await fetchSearch(query);
  } catch (err) {
    const cache = JSON.parse(await readFile(new URL("./uiverse-cache.json", import.meta.url), "utf8"));
    return cache;
  }
}

const wantedTypes = new Set(["button", "card", "switch", "toggle", "loader"]);
const seen = new Map();

for (const query of process.argv.length > 2 ? process.argv.slice(2) : SEARCHES) {
  const data = await fetchSearchWithCache(query);
  for (const post of data.posts ?? []) {
    if (!post?.friendlyId || !post?.user?.username) continue;
    const id = `${post.user.username}/${post.friendlyId}`;
    if (seen.has(id)) {
      seen.get(id).searches.push(query);
      continue;
    }
    seen.set(id, {
      id,
      type: post.type ?? "?",
      theme: post.theme ?? "?",
      version: post.version ?? 1,
      creator: post.user.username,
      backgroundColor: post.backgroundColor || null,
      searches: [query],
    });
  }
}

const ranked = [...seen.values()]
  // Priority per PRD §10: primary/secondary buttons, cards, toggles, loaders.
  .filter((c) => wantedTypes.has(c.type))
  .sort((a, b) => {
    const typeScore = (t) => (t === "button" ? 0 : t === "card" ? 1 : t === "switch" || t === "toggle" ? 2 : 3);
    return typeScore(a.type) - typeScore(b.type) || a.id.localeCompare(b.id);
  });

console.log(`\nUiverse glass discovery — ${ranked.length} candidates\n`);
console.log("type    theme  version  id                                        source");
console.log("──────  ─────  ───────  ─────────────────────────────────────────  ──────────────────────────────────────");
for (const c of ranked.slice(0, 40)) {
  const source = `https://uiverse.io/${c.id}`;
  console.log(
    `${c.type.padEnd(7)} ${c.theme.padEnd(6)} v${String(c.version).padEnd(7)} ${c.id.padEnd(41)} ${source}`,
  );
}
console.log(
  `\nNext steps: open a source URL, copy the COMPLETE HTML/CSS, then adapt it
following src/components/ui/ai-button.tsx (scoped classes + MIT attribution
comment + disabled/loading states + light/dark canvas adaptation).
The API never serves the source itself — metadata alone is not sufficient.`,
);
