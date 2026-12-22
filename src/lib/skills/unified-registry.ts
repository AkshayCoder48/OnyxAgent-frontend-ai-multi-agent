/**
 * UNIFIED SKILL REGISTRY (PRD §8.3) — one discovery system over every
 * skill source, so the agent can find capabilities without any of them
 * being loaded into context.
 *
 * Sources (merged at index time — nothing is copied around):
 *   1. "master" — the bundled 55-skill master library (sandbox
 *      /home/user/skills, MASTER-INDEX.md).
 *   2. "user"   — user-installed skills (Dexie `skills` table + OPFS).
 *   3. "rea"    — the imported REA_Skill library (seed generated from the
 *      actual repository + runtime sync via the GitHub trees API).
 *
 * Adding a new SKILL.md anywhere requires NO manual system-prompt edit:
 * the registry (and the compact index the retrieval engine uses) is built
 * from the actual files/records.
 *
 * This module is INDEX-ONLY: it never loads skill contents into memory.
 * Loading is the retrieval engine's Stage E (retrieval-engine.ts).
 */

import { db, type SkillRegistryRow } from "@/lib/db";
import { skillService } from "@/lib/services";
import { MASTER_SKILLS } from "@/lib/agent/master-skills";
import { REA_SKILL_SEED, REA_UPSTREAM, type ReaSkillSeed } from "./rea-manifest-data";
import {
  classifySkillSecurity,
  isDiscoverable,
  type SkillSecurityClassification,
} from "./security-classify";

// ---------------------------------------------------------------------------
// Types.
// ---------------------------------------------------------------------------

export type SkillSource = "master" | "user" | "rea";

/** Suggested registry metadata (PRD §8.3). */
export interface UnifiedSkillRecord {
  /** Stable: "master:<name>" | "user:<name>" | "rea:<category>/<name>". */
  id: string;
  name: string;
  description: string;
  category: string;
  source: SkillSource;
  /** Where the SKILL.md lives: sandbox path, OPFS dir, or repo path. */
  path: string;
  version?: string;
  commitSha?: string;
  tags: string[];
  triggerPhrases: string[];
  capabilities: string[];
  security: SkillSecurityClassification;
  /** review-classified skills stay disabled until the user opts in. */
  enabled: boolean;
  requiredTools: string[];
  dependencies: string[];
  lastIndexed: string;
  /** For "rea": raw.githubusercontent fetch URL of the SKILL.md. */
  contentUrl?: string;
}

/** Compact index entry — derived once, kept separate from full records
 * (Stage A of the multi-stage retrieval, PRD §8.4). */
export interface SkillIndexEntry {
  record: UnifiedSkillRecord;
  /** Lowercased significant tokens from name+description+category. */
  tokens: ReadonlySet<string>;
  /** Derived capability tags used for capability matching. */
  capabilitySet: ReadonlySet<string>;
}

export interface SkillRegistryStats {
  total: number;
  bySource: Record<SkillSource, number>;
  bySecurity: Record<SkillSecurityClassification, number>;
  categories: number;
  /** REA provenance of the current manifest. */
  reaUpstream: { repo: string; url: string; sha: string; seedVersion: string };
  lastSyncedAt: string | null;
}

// ---------------------------------------------------------------------------
// Capability derivation (Stage A input).
// ---------------------------------------------------------------------------

/** Category → capability tags (used for Stage C capability matching). */
const CATEGORY_CAPABILITIES: Readonly<Record<string, readonly string[]>> = {
  "codebase-understanding": ["codebase", "architecture", "dependencies", "repository"],
  "design-taste": ["design", "ui", "frontend", "visual"],
  cicd: ["cicd", "build", "testing", "deployment"],
  api: ["api", "backend", "rest", "graphql"],
  auth: ["auth", "backend", "security"],
  "browser-automation": ["browser", "automation", "testing"],
  "agent-ecosystem": ["agents", "orchestration"],
  "agent-memory": ["memory", "agents"],
  cloud: ["cloud", "infrastructure", "deployment"],
  container: ["docker", "infrastructure", "deployment"],
  crypto: ["cryptography", "security"],
  infrastructure: ["infrastructure", "deployment", "devops"],
  iot: ["iot", "hardware"],
  mobile: ["mobile", "android", "ios"],
  performance: ["performance", "optimization"],
  forensics: ["forensics", "analysis"],
  fuzzing: ["fuzzing", "testing", "security"],
  "reverse-engineering": ["reverse-engineering", "binary", "analysis"],
  rea: ["reverse-engineering", "recovery", "analysis"],
};

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "your", "you", "are",
  "not", "but", "can", "will", "how", "into", "when", "what", "using", "use",
  "used", "its", "all", "any", "get", "set", "out", "new", "also", "more",
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9+#.-]+/)
    .map((t) => t.replace(/^[.-]+|[.-]+$/g, ""))
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t));
}

function capabilitiesFor(category: string, name: string): string[] {
  const tags = new Set<string>(CATEGORY_CAPABILITIES[category.toLowerCase()] ?? []);
  for (const t of tokenize(name)) {
    if (CATEGORY_CAPABILITIES[t]) tags.add(t);
  }
  if (/webpack|vite|bundle|sourcemap/.test(name)) tags.add("bundle");
  if (/electron/.test(name)) tags.add("electron");
  if (/wasm/.test(name)) tags.add("wasm");
  if (/android|apk/.test(name)) tags.add("mobile");
  if (/skill/.test(name)) tags.add("skill");
  return [...tags];
}

// ---------------------------------------------------------------------------
// Dexie persistence for the REA manifest + overrides.
// ---------------------------------------------------------------------------

/** localStorage keys (small, per-browser state — matches the codebase's
 * localStorage patterns for sandbox ids / bridge acks). */
const ENABLES_KEY = "onyx-skill-enables";
const REA_SEED_KEY = "onyx-rea-seed-version";
const REA_SYNC_KEY = "onyx-rea-sync-state";

export interface ReaSyncState {
  /** Upstream commit the manifest was synced from. */
  upstreamSha: string;
  syncedAt: string;
  /** Last sync report summary. */
  lastReport: { added: number; updated: number; removed: number; unchanged: number } | null;
}

export type { SkillRegistryRow };

export function getEnableOverrides(): Record<string, boolean> {
  if (typeof window === "undefined") return {};
  try {
    return JSON.parse(window.localStorage.getItem(ENABLES_KEY) ?? "{}") as Record<string, boolean>;
  } catch {
    return {};
  }
}

export function setSkillEnabled(skillId: string, enabled: boolean): void {
  if (typeof window === "undefined") return;
  const map = getEnableOverrides();
  map[skillId] = enabled;
  window.localStorage.setItem(ENABLES_KEY, JSON.stringify(map));
}

export function getReaSyncState(): ReaSyncState | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(REA_SYNC_KEY);
    return raw ? (JSON.parse(raw) as ReaSyncState) : null;
  } catch {
    return null;
  }
}

export function setReaSyncState(state: ReaSyncState): void {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(REA_SYNC_KEY, JSON.stringify(state));
}

/** Materialize the bundled REA seed into the Dexie table on first run
 * (or after a new seed version ships with the app). Idempotent. */
export async function ensureReaSeedMaterialized(): Promise<number> {
  const seeded =
    typeof window !== "undefined" ? window.localStorage.getItem(REA_SEED_KEY) : null;
  if (seeded === REA_UPSTREAM.seedVersion) {
    const rows = await db.skill_registry.where("user_id").equals("global").count();
    if (rows > 0) return rows;
  }
  const rows: SkillRegistryRow[] = REA_SKILL_SEED.map((s: ReaSkillSeed) => ({
    id: `rea:${s.id}`,
    user_id: "global",
    name: s.name,
    description: s.description,
    category: s.category,
    path: s.path,
    sha: s.sha,
    updated_at: REA_UPSTREAM.seedVersion,
  }));
  await db.skill_registry.bulkPut(rows);
  if (typeof window !== "undefined") {
    window.localStorage.setItem(REA_SEED_KEY, REA_UPSTREAM.seedVersion);
  }
  return rows.length;
}

// ---------------------------------------------------------------------------
// Registry build.
// ---------------------------------------------------------------------------

function buildIndexEntry(record: UnifiedSkillRecord): SkillIndexEntry {
  const tokens = new Set(tokenize(`${record.name} ${record.description} ${record.category}`));
  return { record, tokens, capabilitySet: new Set(record.capabilities) };
}

function masterRecords(): UnifiedSkillRecord[] {
  const now = new Date().toISOString();
  return MASTER_SKILLS.map((m) => ({
    id: `master:${m.name}`,
    name: m.name,
    description: m.description,
    category: m.category,
    source: "master" as const,
    path: `${m.category}/${m.name}/SKILL.md`,
    tags: tokenize(`${m.name} ${m.category}`),
    triggerPhrases: tokenize(m.description).slice(0, 8),
    capabilities: capabilitiesFor(m.category, m.name),
    security: classifySkillSecurity({ name: m.name, description: m.description, category: m.category }),
    enabled: true,
    requiredTools: [],
    dependencies: [],
    lastIndexed: now,
  }));
}

async function userRecords(userId: string): Promise<UnifiedSkillRecord[]> {
  const now = new Date().toISOString();
  const rows = await skillService.list(userId);
  return rows.map((r) => ({
    id: `user:${r.name}`,
    name: r.name,
    description: r.description ?? "",
    category: "user",
    source: "user" as const,
    path: `${r.dir_path}/SKILL.md`,
    tags: tokenize(r.name),
    triggerPhrases: tokenize(r.description ?? "").slice(0, 8),
    capabilities: capabilitiesFor("user", r.name),
    security: classifySkillSecurity({ name: r.name, description: r.description ?? "" }),
    enabled: true,
    requiredTools: [],
    dependencies: [],
    lastIndexed: now,
  }));
}

async function reaRecords(): Promise<UnifiedSkillRecord[]> {
  await ensureReaSeedMaterialized();
  const rows = await db.skill_registry.where("user_id").equals("global").toArray();
  const now = new Date().toISOString();
  return rows.map((r) => {
    const segs = r.id.replace(/^rea:/, "").split("/");
    const category = r.category || segs[0] || "misc";
    const fallbackName = segs[1] ?? "unnamed-skill";
    return {
      id: r.id,
      name: r.name || fallbackName,
      description: r.description,
      category,
      source: "rea" as const,
      path: r.path,
      commitSha: REA_UPSTREAM.importedSha,
      tags: tokenize(`${r.name} ${r.category}`),
      triggerPhrases: tokenize(r.description).slice(0, 8),
      capabilities: capabilitiesFor(r.category, r.name),
      security: classifySkillSecurity({ name: r.name, description: r.description, category: r.category }),
      enabled: true,
      requiredTools: [],
      dependencies: [],
      lastIndexed: now,
      contentUrl: `https://raw.githubusercontent.com/AkshayCoder48/REA_Skill/main/${r.path}`,
    };
  });
}

export interface UnifiedRegistry {
  /** All records (including blocked — for honest stats). */
  records: UnifiedSkillRecord[];
  /** The compact index — discoverable records only. */
  index: SkillIndexEntry[];
  stats: SkillRegistryStats;
}

let registryCache: UnifiedRegistry | null = null;
let registryCacheAt = 0;
const REGISTRY_TTL_MS = 60_000;

export function invalidateSkillRegistry(): void {
  registryCache = null;
  registryCacheAt = 0;
}

/** Build (or reuse a fresh cached copy of) the unified registry. */
export async function getUnifiedRegistry(userId: string): Promise<UnifiedRegistry> {
  if (registryCache && Date.now() - registryCacheAt < REGISTRY_TTL_MS) return registryCache;
  const enables = getEnableOverrides();
  const [master, user, rea] = await Promise.all([
    Promise.resolve(masterRecords()),
    userRecords(userId),
    reaRecords(),
  ]);
  const records = [...master, ...user, ...rea].map((r) => {
    const enabled = r.security === "safe" ? enables[r.id] !== false : enables[r.id] === true;
    return { ...r, enabled };
  });
  const index = records
    .filter((r) => isDiscoverable(r.security, r.enabled))
    .map(buildIndexEntry);
  const bySource = { master: 0, user: 0, rea: 0 } as Record<SkillSource, number>;
  const bySecurity = { safe: 0, review: 0, blocked: 0 } as Record<SkillSecurityClassification, number>;
  for (const r of records) {
    bySource[r.source] += 1;
    bySecurity[r.security] += 1;
  }
  const syncState = getReaSyncState();
  const registry: UnifiedRegistry = {
    records,
    index,
    stats: {
      total: records.length,
      bySource,
      bySecurity,
      categories: new Set(records.map((r) => r.category)).size,
      reaUpstream: {
        repo: REA_UPSTREAM.repo,
        url: REA_UPSTREAM.url,
        sha: syncState?.upstreamSha ?? REA_UPSTREAM.importedSha,
        seedVersion: REA_UPSTREAM.seedVersion,
      },
      lastSyncedAt: syncState?.syncedAt ?? null,
    },
  };
  registryCache = registry;
  registryCacheAt = Date.now();
  return registry;
}
