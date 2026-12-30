"use client";

/**
 * MCP-Market catalog + the SkillsMP skill-directory metadata.
 *
 * A STATIC, always-available registry of the curated MCPMarket servers
 * with REAL connection configs bundled as local files under
 * `public/mcp-market/index.json` (extracted from each server's marketplace
 * page + GitHub README): remote HTTP endpoints are registered directly via
 * Settings → MCPs (Add server); stdio/npx/uvx servers run inside the E2B sandbox via
 * an MCP client script.
 *
 * SKILL REPOSITORIES (restored 2026-12-20): the repository registry was
 * dropped from this module in the master-library migration while
 * repo-browser.ts (browse_repository / install_from_repository) and the
 * Settings → Skills repositories panel still imported it — both were left
 * with dangling exports (TS2305) and the panel crashed on open. The
 * registry below is restored so those surfaces compile and work again; the
 * master library (MASTER-INDEX.md, src/lib/agent/master-skills.ts,
 * scripts/build_master_skill.py) remains the PRIMARY skill source. Beyond
 * that built-in library, the LIVE
 * skill directory the app supports is SkillsMP (skillsmp.com/skills — the
 * same directory Settings → Skills renders): the agent browses/searches it
 * with `manage_skill` action `search_marketplace` and installs from it with
 * action `install_from_marketplace` (user request: list/fetch skills must
 * default to the skills directory, not a static handful).
 */

// ---------------------------------------------------------------------------
// The LIVE skill directory beyond the built-in library — SkillsMP.
// ---------------------------------------------------------------------------

/** Metadata about the SkillsMP skill directory (no I/O — live browse happens
 *  through manage_skill search_marketplace / the Settings → Skills page). */
export interface SkillMarketplaceInfo {
  /** Stable id. */
  id: string;
  /** Display name. */
  name: string;
  /** The public directory URL (browse it in a browser). */
  url: string;
  /** How the agent searches it (the live tool action). */
  search_action: string;
  /** How the agent installs from it (the live tool action). */
  install_action: string;
  /** Install identifier field (the directory's unique slug). */
  install_key: string;
  description: string;
}

export const SKILL_MARKETPLACE: SkillMarketplaceInfo = {
  id: "skillsmp",
  name: "SkillsMP Skill Directory",
  url: "https://skillsmp.com/skills",
  search_action: 'manage_skill action "search_marketplace"',
  install_action: 'manage_skill action "install_from_marketplace"',
  install_key: "slug",
  description:
    "The LIVE skill directory beyond the built-in master library — hundreds of community skills (searchable by keyword, browsable by top stars). Same directory the Settings → Skills page renders. Omit the query to browse the top; install by slug, then read the skill before applying it.",
};

/** Compact directory summary for `analyze_workspace` (metadata-only). */
export function summarizeSkillMarketplace(): SkillMarketplaceInfo {
  return SKILL_MARKETPLACE;
}

// ---------------------------------------------------------------------------
// Skill repositories (restored) — consumed by repo-browser.ts and the
// Settings → Skills repositories panel. The bundles ship as local files
// under public/skill-repos/<id>/ (manifest.json + skills/…).
// ---------------------------------------------------------------------------

export type RepositoryKind = "skill-collection" | "npm-cli";

/** Metadata-only entry for one skill inside a repository. */
export interface RepoSkillMeta {
  /** Skill name (kebab-case — the name it installs under). */
  name: string;
  /** One-line description (from the skill's front-matter / the PRD). */
  description: string;
  /** Repo-relative directory containing the SKILL.md ("" = repo root). */
  dir: string;
}

/** How to install + run an npm-cli repository inside the E2B sandbox. */
export interface SandboxUsage {
  /** Install commands (run inside the sandbox via run_terminal). */
  install: string;
  /** How to invoke once installed. */
  run: string;
  /** A concrete example invocation. */
  example?: string;
  /** Security / correctness requirement from the PRD. */
  caution?: string;
}

export interface SkillRepository {
  /** Stable id used by manage_skill (repository parameter). */
  id: string;
  /** Display name. */
  name: string;
  kind: RepositoryKind;
  owner: string;
  repo: string;
  /** Subdirectory holding the skills ("" = whole repo). */
  subpath: string;
  /** Fallback branch when the GitHub API default-branch lookup fails. */
  branch?: string;
  /** Public repository URL. */
  url: string;
  description: string;
  /** Static per-skill metadata index. [] → browse the bundled manifest / live. */
  skills: RepoSkillMeta[];
  /** Present for npm-cli / hybrid repositories. */
  sandboxUsage?: SandboxUsage;
  /**
   * True when the repository's skills are bundled as local files under
   * `public/skill-repos/<id>/` (manifest.json + skills/…). Bundled files are
   * fetched same-origin — no GitHub API, no jsDelivr, no rate limits.
   */
  bundled?: boolean;
}

const addhumanitySkills: RepoSkillMeta[] = [
  { name: "doubt", description: "Companion guidance for working through persistent self-doubt.", dir: "doubt" },
  { name: "anxiety", description: "Grounding techniques and support framing for anxious states.", dir: "anxiety" },
  { name: "psychotic-decompensation", description: "Calm, safe-response guidance for acute distress episodes.", dir: "psychotic-decompensation" },
  { name: "2-beers", description: "Honest-talk framing for tipsy late-night conversations.", dir: "2-beers" },
  { name: "paranoia", description: "Reality-anchoring support for paranoid thinking.", dir: "paranoia" },
  { name: "melancholy", description: "Gentle presence and reflection for melancholic moods.", dir: "melancholy" },
  { name: "insomnia", description: "Wind-down and sleep-hygiene companion guidance.", dir: "insomnia" },
  { name: "impostor-syndrome", description: "Evidence-based reframing for impostor feelings.", dir: "impostor-syndrome" },
  { name: "fury", description: "De-escalation and venting structure for anger.", dir: "fury" },
  { name: "dissociation", description: "Reconnection and grounding for dissociative moments.", dir: "dissociation" },
];

const threejsSkills: RepoSkillMeta[] = [
  { name: "threejs-game-director", description: "Game design direction: scope, loop, pillars for Three.js games.", dir: "threejs-game-director" },
  { name: "threejs-gameplay-systems", description: "Gameplay systems: input, physics, state machines, game loops.", dir: "threejs-gameplay-systems" },
  { name: "threejs-aaa-graphics-builder", description: "High-end rendering: materials, lighting, post-processing pipelines.", dir: "threejs-aaa-graphics-builder" },
  { name: "threejs-game-ui-designer", description: "In-game UI/HUD design systems for Three.js projects.", dir: "threejs-game-ui-designer" },
  { name: "threejs-debug-profiler", description: "Debugging and profiling Three.js scenes (draw calls, memory, FPS).", dir: "threejs-debug-profiler" },
  { name: "threejs-qa-release", description: "QA passes and release readiness checklists for Three.js games.", dir: "threejs-qa-release" },
  { name: "threejs-3d-generator", description: "Procedural 3D asset and scene generation workflows.", dir: "threejs-3d-generator" },
  { name: "threejs-image-generator", description: "Texture and concept image generation workflows for 3D projects.", dir: "threejs-image-generator" },
  { name: "threejs-audio-generator", description: "Sound and music generation pipelines for games.", dir: "threejs-audio-generator" },
];

/** affaan-m/ecc — the four user-requested skills (2026-10-18), bundled. */
const eccSkills: RepoSkillMeta[] = [
  { name: "remotion-video-creation", description: "Best practices for Remotion — video creation in React. 29 domain-specific rules covering 3D, animations, audio, captions, charts, transitions.", dir: "skills/remotion-video-creation" },
  { name: "make-interfaces-feel-better", description: "Concrete design-engineering details that make interfaces feel polished — spacing, typography, borders, shadows, motion, hit areas, interaction states.", dir: "skills/make-interfaces-feel-better" },
  { name: "frontend-slides", description: "Create stunning, animation-rich HTML presentations from scratch or by converting PowerPoint files.", dir: "skills/frontend-slides" },
  { name: "liquid-glass-design", description: "iOS 26 Liquid Glass design system — dynamic glass material with blur, reflection, and interactive morphing for SwiftUI, UIKit, and WidgetKit.", dir: "skills/liquid-glass-design" },
];

/** The user's uploaded Skills.zip (zip-of-zips) — extracted + bundled. */
const uploadedSkills: RepoSkillMeta[] = [
  { name: "agent-browser", description: "Headless browser automation CLI for AI agents with accessibility-tree snapshots.", dir: "agent-browser" },
  { name: "agent-browser-2", description: "Browser automation CLI for AI agents — interact with websites, fill forms, screenshot.", dir: "agent-browser-2" },
  { name: "elite-longterm-memory", description: "AI agent memory system with WAL protocol + vector recall.", dir: "elite-longterm-memory" },
  { name: "excel-xlsx", description: "Create, inspect, and edit Excel workbooks and XLSX files with reliable formulas.", dir: "excel-xlsx" },
  { name: "frontend-design", description: "Distinctive, intentional visual design guidance for new UI or reshaping existing UI.", dir: "frontend-design" },
  { name: "humanizer", description: "Rewrite AI-sounding text into natural human prose.", dir: "humanizer" },
  { name: "local-tts", description: "Local text-to-speech using Qwen3-TTS with mlx_audio / qwen-tts.", dir: "local-tts" },
  { name: "nano-pdf", description: "Edit PDFs with natural-language instructions using the nano-pdf CLI.", dir: "nano-pdf" },
  { name: "pdf-generation", description: "Professional PDF generation from markdown using Pandoc with the Eisvogel template.", dir: "pdf-generation" },
  { name: "ppt", description: "Presentation creation, editing, and analysis for .pptx files.", dir: "ppt" },
  { name: "remotion-best-practices", description: "Best practices for Remotion — video creation in React.", dir: "remotion-best-practices" },
  { name: "remotion-video-toolkit", description: "Complete toolkit for programmatic video creation with Remotion + React.", dir: "remotion-video-toolkit" },
  { name: "self-improving-agent", description: "Captures learnings, errors, and corrections for continuous improvement.", dir: "self-improving-agent" },
  { name: "self-improving-proactive-agent", description: "Self-reflection + self-criticism + self-learning + self-organizing memory.", dir: "self-improving-proactive-agent" },
  { name: "ui-design", description: "Visual direction, interface hierarchy, layout decisions, design specifics.", dir: "ui-design" },
  { name: "video-editing", description: "AI-assisted video editing workflows for cutting, structuring, augmenting footage.", dir: "video-editing" },
  { name: "video-frames", description: "Extract frames or short clips from videos using ffmpeg.", dir: "video-frames" },
  { name: "video-prompt-reverse-engineer", description: "Reverse-engineer AI video prompts from any video or screenshot.", dir: "video-prompt-reverse-engineer" },
  { name: "video-transcript-downloader", description: "Download videos, audio, subtitles, and clean transcripts from YouTube.", dir: "video-transcript-downloader" },
  { name: "webapp-testing", description: "Interact with and test local web applications using Playwright.", dir: "webapp-testing" },
  { name: "word-docx", description: "Create, inspect, and edit Word documents and DOCX files.", dir: "word-docx" },
];

export const SKILL_REPOSITORIES: readonly SkillRepository[] = [
  {
    id: "ecc",
    name: "ECC Skills",
    kind: "skill-collection",
    owner: "affaan-m",
    repo: "ecc",
    subpath: "skills",
    url: "https://github.com/affaan-m/ecc",
    description:
      "Affaan's ECC collection — the four requested skills: remotion-video-creation (29 React-video rules), make-interfaces-feel-better (polish details), frontend-slides (HTML presentations), liquid-glass-design (iOS 26 glass UI). Bundled as local files.",
    skills: eccSkills,
    bundled: true,
  },
  {
    id: "api-anything",
    name: "API Anything",
    kind: "skill-collection",
    owner: "goodnight000",
    repo: "api-anything",
    subpath: "skills/api-anything",
    url: "https://github.com/goodnight000/api-anything",
    description:
      "Turn any website into callable operations. Hybrid: a bundled SKILL.md (+ the sites/ service-reference docs for exact service/action identifiers) AND a sandbox CLI.",
    skills: [
      {
        name: "api-anything",
        description: "Turn a site that only has a GUI into operations you can call directly — learn requests from the site's frontend, replay them fast, auto-repair drift.",
        dir: "skills/api-anything",
      },
    ],
    bundled: true,
    sandboxUsage: {
      install:
        'git clone https://github.com/goodnight000/api-anything.git && cd api-anything && npm ci && npm install -g "$(npm pack --silent)"',
      run: "api-anything call <service> <action> [key=value ...]",
      example: "api-anything call hacker-news search query=sqlite",
      caution:
        "Discover the EXACT service and action identifiers before invoking — read the bundled sites/*.md references (installed with the skill) or search the docs (web_fetch / web_search) instead of guessing.",
    },
  },
  {
    id: "silk-design",
    name: "Silk Design",
    kind: "skill-collection",
    owner: "bendrape1-byte",
    repo: "silk-design",
    subpath: "",
    branch: "main",
    url: "https://github.com/bendrape1-byte/silk-design",
    description:
      "Design-craft skill collection (silk-smooth UI/design guidance with a rich component-asset library). Installs into OnyxAgent's own skill registry — never the upstream Claude-specific path. Bundled as local files.",
    skills: [
      {
        name: "silk-design",
        description: "Design fundamentals and tasteful UI guidance (the whole repo is one skill).",
        dir: "",
      },
    ],
    bundled: true,
  },
  {
    id: "everything-ai",
    name: "Everything AI",
    kind: "skill-collection",
    owner: "mitunmanav",
    repo: "everything-ai",
    subpath: "skills/everything-ai",
    url: "https://github.com/mitunmanav/everything-ai",
    description:
      "End-to-end autonomous task ownership ('do everything'). Hybrid: a bundled SKILL.md collection AND an npx-runnable toolkit for the sandbox.",
    skills: [
      {
        name: "everything-ai",
        description: "Infer full scope, choose defaults, act safely, report proof — autonomous end-to-end task ownership without asking the user to pick process options.",
        dir: "skills/everything-ai",
      },
    ],
    bundled: true,
    sandboxUsage: {
      install: "npx --yes github:mitunmanav/everything-ai -- --dry-run",
      run: "npx --yes github:mitunmanav/everything-ai",
      caution:
        "ALWAYS dry-run first and review the package and its proposed actions before allowing real execution.",
    },
  },
  {
    id: "addhumanity",
    name: "Addhumanity",
    kind: "skill-collection",
    owner: "olivierlesnicki",
    repo: "addhumanity",
    subpath: "skills",
    url: "https://github.com/olivierlesnicki/addhumanity",
    description: "Human-support companion skills for difficult emotional states. Bundled as local files.",
    skills: addhumanitySkills,
    bundled: true,
  },
  {
    id: "threejs-game-skills",
    name: "Three.js Game Skills",
    kind: "skill-collection",
    owner: "majidmanzarpour",
    repo: "threejs-game-skills",
    subpath: "skills",
    url: "https://github.com/majidmanzarpour/threejs-game-skills",
    description: "Full Three.js game-production skill set (design → graphics → audio → QA). Bundled as local files.",
    skills: threejsSkills,
    bundled: true,
  },
  {
    id: "mengto-skills",
    name: "MengTo Agent Skills",
    kind: "skill-collection",
    owner: "MengTo",
    repo: "Skills",
    subpath: "agent-skills",
    branch: "main",
    url: "https://github.com/MengTo/Skills/tree/main/agent-skills",
    description:
      "MengTo's agent-skills collection (design/3D/dev focused, 177 skills by category). Bundled metadata + SKILL.md bodies; supporting files fetch live on install.",
    skills: [], // indexed from the bundled manifest (177 skills) at runtime
    bundled: true,
  },
  {
    id: "uploaded-skills",
    name: "Uploaded Skills (Skills.zip)",
    kind: "skill-collection",
    owner: "",
    repo: "",
    subpath: "",
    url: "",
    description:
      "The user's uploaded Skills.zip — 21 extracted skills (agent tooling, video/Remotion, documents, design, testing). Bundled as local files.",
    skills: uploadedSkills,
    bundled: true,
  },
];

// ---------------------------------------------------------------------------
// MCP Market catalog (offline fallback — the bundled
// public/mcp-market/index.json with REAL connection configs is the runtime
// source of truth; these static entries mirror it).
// ---------------------------------------------------------------------------

export interface McpMarketServer {
  /** Stable id. */
  id: string;
  name: string;
  /** Marketplace detail page. */
  url: string;
  description: string;
  /**
   * Connection hint — how the server is deployed. The bundled
   * public/mcp-market/index.json carries the exact commands/URLs.
   */
  hint?: string;
}

export const MCP_MARKET_SERVERS: readonly McpMarketServer[] = [
  {
    id: "chrome-devtools",
    name: "Chrome DevTools",
    url: "https://mcpmarket.com/server/chrome-devtools-1",
    description: "Drive Chrome via CDP: navigate, screenshot, read console + network, capture performance traces. 24 tools.",
    hint: "stdio npm — npx -y chrome-devtools-mcp (run inside the E2B sandbox as the MCP client).",
  },
  {
    id: "serena",
    name: "Serena",
    url: "https://mcpmarket.com/server/serena",
    description: "Semantic code intelligence: LSP-powered symbols, references, edits and refactors over codebases.",
    hint: "stdio Python — uv tool install -p 3.13 serena-agent, then serena start-mcp-server (inside the sandbox; upstream says NOT to use marketplace install commands).",
  },
  {
    id: "2ools",
    name: "2ools",
    url: "https://mcpmarket.com/server/2ools",
    description: "Build, version, review and export websites/web apps/games from chat. Free tool: create_public_preview. 43 tools.",
    hint: "REMOTE streamable-HTTP — https://2ools.app/mcp (register it in Settings → MCPs; OAuth sign-in once in the browser).",
  },
  {
    id: "superpowers",
    name: "Superpowers",
    url: "https://mcpmarket.com/server/superpowers",
    description: "Extended agent-capabilities toolkit (brainstorming, writing-plans, executing-plans, parallel agents, git worktrees).",
    hint: "NOT an MCP stdio server — a per-harness skills/hook plugin collection (npm package 'superpowers' exists; read its README in the sandbox).",
  },
  {
    id: "tubealfred-youtube",
    name: "TubeAlfred YouTube",
    url: "https://mcpmarket.com/server/tubealfred-youtube",
    description: "YouTube automation through TubeAlfred (search, playlists, channel actions).",
    hint: "stdio npm — npx -y @tubealfred/mcp (inside the sandbox).",
  },
  {
    id: "chatgpt-redis",
    name: "ChatGPT Redis",
    url: "https://mcpmarket.com/server/chatgpt-redis",
    description: "Redis-backed memory/context store for conversational agents (memory_query, memory_store, …).",
    hint: "REMOTE streamable-HTTP — https://freebase.cloud/api/mcp/<TOKEN> (free signup → token in the URL path; register it in Settings → MCPs).",
  },
  {
    id: "youtube-search-download",
    name: "YouTube Search & Download",
    url: "https://mcpmarket.com/server/youtube-search-download",
    description: "Search YouTube and download videos/audio programmatically.",
    hint: "stdio Python — uvx youtube-search-mcp (or pip install youtube-search-mcp) inside the sandbox.",
  },
  {
    id: "pdf-generator",
    name: "PDF Generator",
    url: "https://mcpmarket.com/server/pdf-generator-1",
    description: "Generate PDF documents from HTML, plain text, or any URL (3 tools; free tier 50 PDFs/month).",
    hint: "stdio Python — git clone rumblingb/pdf-generator-mcp, pip install -r requirements.txt, python3 server.py (inside the sandbox).",
  },
  {
    id: "free-proxy-list",
    name: "Free Proxy List",
    url: "https://mcpmarket.com/server/free-proxy-list",
    description: "Fetch rotating lists of free proxy servers.",
    hint: "REMOTE streamable-HTTP — https://mcp.hproxy.com/mcp, no auth (register it in Settings → MCPs).",
  },
  {
    id: "site-shot",
    name: "Site Shot",
    url: "https://mcpmarket.com/server/site-shot",
    description: "Capture website screenshots on demand.",
    hint: "stdio npm — SITESHOT_API_KEY=<key> npx -y site-shot-mcp@1.2.0 (API key REQUIRED — sign up at site-shot.com; run inside the sandbox).",
  },
];

// ---------------------------------------------------------------------------
// Lookup + summary helpers.
// ---------------------------------------------------------------------------

export function getSkillRepository(id: string): SkillRepository | null {
  return SKILL_REPOSITORIES.find((r) => r.id === id) ?? null;
}

// ---------------------------------------------------------------------------
// Lookup + summary helpers.
// ---------------------------------------------------------------------------

export function getMcpMarketServer(id: string): McpMarketServer | null {
  return MCP_MARKET_SERVERS.find((s) => s.id === id) ?? null;
}

/** MCP-Market summary for `analyze_workspace` (id + name + URL only). */
export function summarizeMcpMarket(): Array<Pick<McpMarketServer, "id" | "name" | "url">> {
  return MCP_MARKET_SERVERS.map((s) => ({ id: s.id, name: s.name, url: s.url }));
}
