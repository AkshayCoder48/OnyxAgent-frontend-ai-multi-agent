/**
 * UNIVERSAL SKILL ROUTER (Autonomous Cloud Agent PRD Parts 1–3).
 *
 * The master library ships 56 skills, but the model "frequently ignores
 * available capabilities and fails to select appropriate tools" (PRD §1)
 * when nothing connects THIS task to THAT skill at the moment of decision.
 * The router closes that gap deterministically:
 *
 *   task text ──▶ token/phrase scoring over the TRIGGER REGISTRY ──▶
 *   ranked primary/supporting skills ──▶ injected into the system prompt
 *   ("TASK-MATCHED SKILLS") so the model starts the turn already knowing
 *   which SKILL.md files to read — while `manage_skill` / `list_skill`
 *   remain the full discovery surface (including user-installed + live
 *   directory skills, which the router can also receive as extra input).
 *
 * Registry rules from the PRD:
 *  · every master-library skill has an explicit trigger list (§3);
 *  · multiple skills CAN and should be composed (§2.4, §4.2) — the router
 *    returns a primary + supporting set, never a single winner;
 *  · Mental Wellbeing skills are EXCLUDED from automatic activation
 *    (§3.G) — they only activate on explicit user request;
 *  · user-installed skills are first-class: callers pass them as `extra`
 *    and they score identically (§4.4);
 *  · irrelevant skills are never forced (§2.2) — a weak match is dropped,
 *    the router returns [] rather than noise.
 *
 * Pure data + pure functions — no I/O, safe in any client/server context.
 */

import { MASTER_SKILLS, type MasterSkillMeta } from "@/lib/agent/master-skills";

export interface SkillTriggerEntry {
  /** skill name — matches the /home/user/skills/<name>/SKILL.md folder. */
  name: string;
  /** phrases that should activate the skill (lowercase, plain words). */
  triggers: string[];
  /** skills that pair well with this one (composition hints, PRD §2.4). */
  related?: string[];
}

/**
 * THE TRIGGER REGISTRY — one entry per master skill (PRD §3 A–H).
 * Sources: the PRD's own trigger lists + each skill's shipped description.
 * Keep in sync with the library (master-skills.ts is generated; if the
 * library grows, unmatched skills still score via their description —
 * see scoreSkill()).
 */
export const SKILL_TRIGGERS: readonly SkillTriggerEntry[] = [
  // ── A. 3D, Games & Web ────────────────────────────────────────────────
  { name: "threejs-game-webdev",
    triggers: ["three.js game", "threejs game", "3d game", "browser game", "web game", "gameplay", "game loop", "3d website", "interactive 3d", "3d scene", "r3f", "react three fiber", "product showcase", "3d configurator", "scroll-driven 3d", "webgl game", "procedural 3d", "physics game", "platformer", "shooter game", "racing game"],
    related: ["frontend-design", "silk-design", "webapp-testing"] },
  // ── B. Agent Toolbox ──────────────────────────────────────────────────
  { name: "agent-browser",
    triggers: ["headless browser", "browser automation cli", "accessibility tree", "element ref", "automate website", "browser workflow", "inspect a11y"],
    related: ["webapp-testing", "cloak-browser"] },
  { name: "cloak-browser",
    triggers: ["real browser", "login flow", "log in to", "anti-bot", "screenshot page", "browser form", "javascript site", "browser session", "scrape js site", "browser render"],
    related: ["agent-browser", "webapp-testing"] },
  { name: "elite-longterm-memory",
    triggers: ["long-term memory", "persistent context", "cross-session", "never lose context", "git-based memory", "wal protocol", "durable memory"],
    related: ["everything-ai"] },
  { name: "excel-xlsx",
    triggers: ["excel", "workbook", "xlsx", "xlsm", "spreadsheet formula", "preserve formatting", "recalculate formulas", "excel template"],
    related: ["xlsx"] },
  { name: "humanizer",
    triggers: ["sounds too ai", "humanize", "ai-generated writing", "remove ai patterns", "natural tone", "rewrite to sound human", "less robotic"],
    related: [] },
  { name: "local-tts",
    triggers: ["text to speech", "tts", "speech synthesis", "voice clone", "generate speech", "offline voice", "narration audio"],
    related: ["video-editing", "remotion-video-toolkit"] },
  { name: "nano-pdf",
    triggers: ["edit pdf", "modify pdf", "pdf edit", "natural language pdf", "targeted pdf change"],
    related: ["pdf"] },
  { name: "pdf-generation",
    triggers: ["generate pdf", "markdown to pdf", "white paper", "professional pdf", "eisvogel", "pandoc pdf", "formatted report pdf", "pdf document"],
    related: ["pdf"] },
  { name: "ppt",
    triggers: ["powerpoint", "pptx", "presentation", "slides", "speaker notes", "deck", "slide layout", "beamer"],
    related: ["pptx", "frontend-slides"] },
  { name: "remotion-best-practices",
    triggers: ["remotion best practices", "remotion timing", "remotion transition", "remotion performance", "remotion debugging"],
    related: ["remotion-video-toolkit", "remotion-video-creation"] },
  { name: "remotion-video-toolkit",
    triggers: ["remotion", "programmatic video", "react video", "video pipeline", "render video", "video generation system", "captions remotion", "remotion render"],
    related: ["remotion-best-practices", "remotion-video-creation"] },
  { name: "self-improving-agent",
    triggers: ["command failed", "unexpected error", "learn from mistake", "record learning", "capture failure", "improvement note", "corrected me"],
    related: ["self-improving-proactive-agent"] },
  { name: "self-improving-proactive-agent",
    triggers: ["self-improvement", "self-criticism", "self-reflection", "evaluate own work", "recurring failure", "rejected implementation"],
    related: ["self-improving-agent"] },
  { name: "ui-design",
    triggers: ["ui design", "interface hierarchy", "wireframe", "prototype design", "visual direction", "navigation design", "design system", "layout decisions"],
    related: ["frontend-design", "silk-design", "make-interfaces-feel-better"] },
  { name: "video-editing",
    triggers: ["edit video", "cut footage", "vlog", "video editing pipeline", "descript", "capcut", "assemble footage", "add captions to video"],
    related: ["video-frames", "video-transcript-downloader"] },
  { name: "video-frames",
    triggers: ["extract frames", "video thumbnail", "frame at timestamp", "clip from video", "inspect video frames"],
    related: ["video-prompt-reverse-engineer", "video-editing"] },
  { name: "video-prompt-reverse-engineer",
    triggers: ["replicate video style", "reverse engineer video", "camera movement analysis", "video style prompt", "reproduce this video", "prompt from video"],
    related: ["video-frames"] },
  { name: "video-transcript-downloader",
    triggers: ["download video", "yt-dlp", "youtube transcript", "download subtitles", "rip audio", "video transcript", "save this clip"],
    related: ["video-frames", "video-editing"] },
  { name: "word-docx",
    triggers: ["word document", "docx", "tracked changes", "word template", "document formatting", "redline document"],
    related: ["docx"] },
  // ── C. Agent Tooling ──────────────────────────────────────────────────
  { name: "everything-ai",
    triggers: ["do everything", "handle the rest", "end to end", "take ownership", "figure it out", "complete the whole", "autonomous", "full project"],
    related: ["frontend-design", "webapp-testing"] },
  // ── D. Anthropic Official ─────────────────────────────────────────────
  { name: "academy-guide",
    triggers: ["claude academy", "how to learn claude", "claude tutorial", "training for claude", "onboarding claude", "claude course"],
    related: [] },
  { name: "algorithmic-art",
    triggers: ["generative art", "p5.js", "particle system", "flow field", "procedural art", "creative coding"],
    related: ["canvas-design"] },
  { name: "brand-guidelines",
    triggers: ["anthropic brand", "anthropic colors", "anthropic typography", "official brand", "brand identity"],
    related: ["theme-factory"] },
  { name: "canvas-design",
    triggers: ["poster", "static artwork", "design a png", "art piece", "visual composition", "pdf art print"],
    related: ["algorithmic-art", "theme-factory"] },
  { name: "discernment-nudge",
    triggers: ["check my assumptions", "review this recommendation", "sanity check advice", "probe reasoning"],
    related: [] },
  { name: "doc-coauthoring",
    triggers: ["co-author documentation", "write a proposal", "technical spec", "decision document", "documentation workflow", "write docs"],
    related: ["docx", "pdf-generation"] },
  { name: "docx",
    triggers: ["word", "docx", "dotx", "document", "memo", "letter", "report docx", "microsoft word"],
    related: ["word-docx", "doc-coauthoring"] },
  { name: "frontend-design",
    triggers: ["landing page", "build a website", "make a website", "create a website", "premium website", "beautiful website", "website that looks", "web ui", "frontend design", "interface design", "component system", "distinctive design", "restyle website", "redesign page", "make it look premium", "web app design"],
    related: ["silk-design", "make-interfaces-feel-better", "webapp-testing"] },
  { name: "internal-comms",
    triggers: ["internal announcement", "status update", "incident report", "leadership update", "company newsletter", "internal faq", "team comms"],
    related: [] },
  { name: "mcp-builder",
    triggers: ["mcp server", "model context protocol", "build an mcp", "mcp integration", "mcp tool", "custom mcp"],
    related: ["skill-creator"] },
  { name: "pdf",
    triggers: ["pdf", "merge pdf", "split pdf", "pdf ocr", "extract from pdf", "fill pdf form", "read pdf", "pdf watermark"],
    related: ["nano-pdf", "pdf-generation"] },
  { name: "pptx",
    triggers: ["pptx", "potx", "powerpoint", "slide deck", "pitch deck", "presentation file", "edit slides", "extract slides"],
    related: ["ppt", "frontend-slides"] },
  { name: "skill-creator",
    triggers: ["create a skill", "new skill", "edit skill", "optimize skill", "skill eval", "benchmark skill", "improve triggering"],
    related: ["mcp-builder"] },
  { name: "slack-gif-creator",
    triggers: ["slack gif", "animated gif", "gif for slack", "make a gif"],
    related: [] },
  { name: "theme-factory",
    triggers: ["apply a theme", "color palette", "typography system", "theme the deck", "consistent styling", "design tokens"],
    related: ["frontend-design", "canvas-design"] },
  { name: "web-artifacts-builder",
    triggers: ["html artifact", "multi-component app", "stateful artifact", "complex artifact", "react artifact", "tailwind artifact"],
    related: ["frontend-design"] },
  { name: "webapp-testing",
    triggers: ["test the app", "test the website", "playwright", "verify the frontend", "browser test", "ui testing", "screenshot the app", "test locally", "e2e test", "click through"],
    related: ["agent-browser", "cloak-browser"] },
  { name: "xlsx",
    triggers: ["spreadsheet", "csv", "tsv", "xlsx", "workbook", "excel file", "formulas", "data cleanup", "pivot", "tabular data"],
    related: ["excel-xlsx"] },
  // ── E. Design & UI ────────────────────────────────────────────────────
  { name: "silk-design",
    triggers: ["buttery animation", "smooth scroll", "parallax", "micro-interaction", "page transition", "motion design", "animated landing", "premium feel", "gsap", "framer motion", "scroll animation", "marquee", "hover effect"],
    related: ["frontend-design", "make-interfaces-feel-better"] },
  // ── F. Design, UI & Video ─────────────────────────────────────────────
  { name: "frontend-slides",
    triggers: ["html presentation", "web slides", "convert ppt to html", "animated slides", "pitch deck web", "slide experience"],
    related: ["ppt", "silk-design"] },
  { name: "liquid-glass-design",
    triggers: ["liquid glass", "ios 26", "swiftui glass", "widgetkit", "uikit glass", "glass morphism ios"],
    related: ["make-interfaces-feel-better"] },
  { name: "make-interfaces-feel-better",
    triggers: ["polish the ui", "spacing", "typography", "refine borders", "shadows", "polish buttons", "interaction states", "hit area", "make it feel polished", "design details"],
    related: ["frontend-design", "silk-design"] },
  { name: "remotion-video-creation",
    triggers: ["remotion video", "react video", "remotion captions", "remotion 3d", "remotion chart", "video in react"],
    related: ["remotion-best-practices", "remotion-video-toolkit"] },
  // ── G. Mental Wellbeing — NEVER auto-activated (PRD §3.G) ─────────────
  { name: "2-beers", triggers: [], related: [] },
  { name: "anxiety", triggers: [], related: [] },
  { name: "dissociation", triggers: [], related: [] },
  { name: "doubt", triggers: [], related: [] },
  { name: "fury", triggers: [], related: [] },
  { name: "impostor-syndrome", triggers: [], related: [] },
  { name: "insomnia", triggers: [], related: [] },
  { name: "melancholy", triggers: [], related: [] },
  { name: "paranoia", triggers: [], related: [] },
  { name: "psychotic-decompensation", triggers: [], related: [] },
  // ── H. Web & Data ─────────────────────────────────────────────────────
  { name: "api-anything",
    triggers: ["scrape", "scraping", "turn this site into an api", "extract data from website", "website data", "automate the website", "undocumented api", "frontend api", "get data without browser", "crawl", "monitor page", "product information"],
    related: ["just-scrape"] },
  { name: "just-scrape",
    triggers: ["scrapegraph", "search websites", "scrape page", "web crawl", "structured extraction", "extract json from site", "scrape history", "scrape docs"],
    related: ["api-anything"] },
];

/** Mental-wellbeing skills — excluded from AUTOMATIC routing entirely
 * (PRD §3.G: only on explicit, appropriate user request). */
const MENTAL_WELLBEING = new Set(SKILL_TRIGGERS.filter((s) => s.triggers.length === 0 && isMentalWellbeingName(s.name)).map((s) => s.name));

function isMentalWellbeingName(name: string): boolean {
  return [
    "2-beers", "anxiety", "dissociation", "doubt", "fury", "impostor-syndrome",
    "insomnia", "melancholy", "paranoia", "psychotic-decompensation",
  ].includes(name);
}

// Fast lookups over the registry.
const TRIGGER_MAP: ReadonlyMap<string, SkillTriggerEntry> = new Map(
  SKILL_TRIGGERS.map((s) => [s.name, s]),
);
const DESCRIPTION_MAP: ReadonlyMap<string, MasterSkillMeta> = new Map(
  MASTER_SKILLS.map((s) => [s.name, s]),
);

/** An extra (user-installed) skill the router should also consider. */
export interface ExtraSkill {
  name: string;
  description: string;
}

export interface SkillMatch {
  name: string;
  score: number;
  /** the phrases that matched, for the "why" in the prompt injection. */
  matched: string[];
  /** read path in the sandbox (master library) or null (user skill → manage_skill read). */
  path: string | null;
  related: string[];
  source: "master_library" | "user";
}

const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "with", "is",
  "are", "be", "my", "me", "you", "your", "it", "this", "that", "i", "we",
  "please", "can", "could", "would", "should", "do", "does", "did", "make",
  "want", "need", "some", "any", "all", "use", "using", "as", "at", "by",
  "from", "into", "then", "than", "there", "here", "what", "which", "how",
  "add", "fix", "new", "get", "set",
]);

function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9][a-z0-9.+#-]*/g) ?? []).filter(
    (t) => t.length > 2 && !STOPWORDS.has(t),
  );
}

/** Score one skill against the task text.
 *  Multi-word trigger phrases: full-phrase hit (weight 6) is the strongest
 *  signal; single-token description/category hits add smaller weights so a
 *  skill with no registry entry still surfaces when genuinely relevant. */
function scoreSkill(
  skill: SkillTriggerEntry & { description?: string; category?: string },
  lower: string,
  tokens: Set<string>,
): SkillMatch {
  let score = 0;
  const matched: string[] = [];
  for (const trig of skill.triggers) {
    if (!trig) continue;
    if (lower.includes(trig)) {
      score += 6;
      matched.push(trig);
      continue; // phrase hit subsumes token hits for this trigger
    }
    const trigTokens = trig.split(/\s+/).filter(Boolean);
    if (trigTokens.length > 1) {
      const hits = trigTokens.filter((t) => tokens.has(t)).length;
      // Partial phrase match (≥ half the tokens, min 1 for 2-word phrases)
      if (hits >= Math.max(1, Math.ceil(trigTokens.length / 2))) {
        score += 2;
        matched.push(trig);
      }
    }
  }
  const haystack = `${skill.description ?? ""} ${skill.category ?? ""}`.toLowerCase();
  if (haystack) {
    let descHits = 0;
    for (const t of tokens) {
      if (haystack.includes(t)) descHits++;
    }
    // Weight 1.0/hit, capped at 3: description relevance alone can reach
    // the extra-skill threshold (user-installed skills have no trigger
    // registry) but never outweighs a real trigger-phrase match.
    score += Math.min(3, descHits);
  }
  // The skill's own NAME matching (e.g. "remotion", "playwright") is a
  // strong direct signal.
  const nameCore = skill.name.replace(/[-_]/g, " ").toLowerCase();
  if (lower.includes(nameCore)) {
    score += 5;
    matched.push(skill.name);
  }
  return {
    name: skill.name,
    score,
    matched: matched.slice(0, 4),
    path: null,
    related: skill.related ?? [],
    source: "master_library",
  };
}

export interface RouteOptions {
  /** user-installed skills to consider alongside the master library. */
  extraSkills?: ExtraSkill[];
  /** cap on returned matches (default 5). */
  max?: number;
  /** minimum score to return a skill at all (default 4 — one solid
   *  trigger-phrase hit or several weaker signals). */
  minScore?: number;
}

export interface SkillRoute {
  /** best-matching skills, ranked (primary first). */
  skills: SkillMatch[];
  /** matched-and-boosted companions from `related` lists (composition). */
  supporting: string[];
}

/** Route a task description to the skills that should be READ for it. */
export function routeSkills(taskText: string, opts: RouteOptions = {}): SkillRoute {
  const max = opts.max ?? 5;
  const minScore = opts.minScore ?? 4;
  const lower = ` ${taskText.toLowerCase()} `;
  const tokens = new Set(tokenize(taskText));

  const scored: SkillMatch[] = [];
  for (const entry of SKILL_TRIGGERS) {
    // PRD §3.G: mental-wellbeing skills NEVER auto-activate.
    if (MENTAL_WELLBEING.has(entry.name)) continue;
    const meta = DESCRIPTION_MAP.get(entry.name);
    const m = scoreSkill(
      { ...entry, description: meta?.description, category: meta?.category },
      lower,
      tokens,
    );
    if (m.score >= minScore) scored.push(m);
  }
  // User-installed skills score on description only (no trigger registry).
  for (const extra of opts.extraSkills ?? []) {
    if (!extra?.name) continue;
    const m = scoreSkill(
      { name: extra.name, triggers: [], description: extra.description, related: [] },
      lower,
      tokens,
    );
    m.source = "user";
    m.path = null;
    if (m.score >= 3) scored.push(m); // lower bar — see the threshold note below
  }

  scored.sort((a, b) => b.score - a.score);
  // Threshold: library skills need a real signal (phrase hit / name hit /
  // trigger partials); user-installed extras score on DESCRIPTION only, so
  // their bar is lower (≥3 content-token overlap) — the PRD (§4.4) requires
  // installed skills to be discoverable, not buried.
  const skills = scored
    .filter((m) => (m.source === "user" ? m.score >= 3 : m.score >= minScore))
    .slice(0, max)
    .map((m) => ({
      ...m,
      path: m.source === "master_library" ? `/home/user/skills/${m.name}/SKILL.md` : null,
    }));

  // Composition pass (PRD §2.4/§4.2): pull in strong companions.
  const chosen = new Set(skills.map((s) => s.name));
  const supporting: string[] = [];
  for (const s of skills) {
    for (const rel of s.related) {
      if (!chosen.has(rel) && !supporting.includes(rel) && TRIGGER_MAP.has(rel)) {
        supporting.push(rel);
      }
    }
  }
  return { skills, supporting: supporting.slice(0, 3) };
}

/** Render the compact prompt block for a route (kept under ~900 chars). */
export function formatSkillRouteBlock(route: SkillRoute): string {
  if (route.skills.length === 0) return "";
  const lines = route.skills.map(
    (s) =>
      `- ${s.name}${s.matched.length ? ` (matched: ${s.matched.slice(0, 3).join("; ")})` : ""}${s.path ? ` — read_file ${s.path}` : ' — manage_skill action "read"'}`,
  );
  const supp =
    route.supporting.length > 0
      ? `\nAlso compose when relevant: ${route.supporting.join(", ")} (read them the same way before applying).`
      : "";
  return `## TASK-MATCHED SKILLS (router — read BEFORE implementing)
The skill router matched this task against the master library. Before writing code, read_file each matched SKILL.md and FOLLOW it (reading ≠ using — apply its workflow, then verify):
${lines.join("\n")}${supp}
Other skills remain discoverable: list_skill / manage_skill (user skills + the live directory). If nothing here genuinely fits, proceed without forcing them.`;
}
