/**
 * JAVASCRIPT BUNDLE ANALYZER (PRD §"JavaScript Bundle Intelligence") —
 * structural inspection of bundles the user OWNS or is authorized to
 * debug. Pure functions: deterministic, testable, no sandbox needed.
 *
 * Honesty rules baked into the report:
 *   - `source_recovered` is TRUE only when a source map with
 *     `sourcesContent` was actually present.
 *   - Without it, the report labels everything `reconstruction:
 *     "approximate-behavior"` — module boundaries from webpack module-map
 *     shape heuristics are INFERRED, not recovered.
 *   - Secrets are DETECTED but never printed — location + type only.
 */

export interface BundleFrameworkHit {
  name: string;
  confidence: "high" | "medium" | "low";
  evidence: string;
}

export interface BundleInventory {
  bytes: number;
  gzipHintKb: number | null;
  looksLike: "javascript" | "gzip" | "zip" | "wasm" | "unknown";
  minified: boolean;
  lineCount: number;
}

export interface SourceMapInfo {
  present: boolean;
  referencedInBundle: boolean;
  version?: number;
  sourcesCount?: number;
  hasSourcesContent: boolean;
  /** First N module paths — names only. */
  sampleSources: string[];
}

export interface BundleModuleBoundary {
  index: number;
  bytes: number;
  /** Heuristic name (webpack id / path-like string / "anonymous"). */
  hint: string;
}

export interface BundleAnalysisReport {
  file: string;
  inventory: BundleInventory;
  frameworks: BundleFrameworkHit[];
  sourceMap: SourceMapInfo;
  modules: { count: number; method: string; sample: BundleModuleBoundary[] };
  routes: string[];
  apiEndpoints: string[];
  assetRefs: string[];
  styling: { cssModulesHashes: boolean; tailwindUtilities: boolean; inlineStyleBlobs: number };
  /** Detected secret-like strings — TYPE + LOCATION ONLY, redacted. */
  secrets: { type: string; location: string }[];
  dependencies: string[];
  findings: string[];
  honesty: { source_recovered: boolean; reconstruction: "original-source" | "approximate-behavior"; note: string };
  security: { authorization_note: string };
}

// ---------------------------------------------------------------------------
// Inventory.
// ---------------------------------------------------------------------------

const MAGIC: Array<{ bytes: number[]; type: BundleInventory["looksLike"] }> = [
  { bytes: [0x1f, 0x8b], type: "gzip" },
  { bytes: [0x50, 0x4b, 0x03, 0x04], type: "zip" },
  { bytes: [0x00, 0x61, 0x73, 0x6d], type: "wasm" },
];

export function identifyBundle(bytes: Uint8Array, text: string): BundleInventory {
  let looksLike: BundleInventory["looksLike"] = "unknown";
  for (const m of MAGIC) {
    if (m.bytes.every((b, i) => bytes[i] === b)) {
      looksLike = m.type;
      break;
    }
  }
  const isJs = looksLike === "unknown" && /function|=>|var |let |const |import|export/.test(text.slice(0, 20000));
  if (isJs) looksLike = "javascript";
  const lineCount = text.split("\n").length;
  const avgLineLen = text.length / Math.max(lineCount, 1);
  return {
    bytes: bytes.length,
    // gzip hint only when we truly measured a gzip container — else null.
    gzipHintKb: looksLike === "gzip" ? Math.round(bytes.length / 1024) : null,
    looksLike,
    minified: isJs && lineCount > 0 && avgLineLen > 500,
    lineCount,
  };
}

// ---------------------------------------------------------------------------
// Framework signatures.
// ---------------------------------------------------------------------------

const SIGNATURES: Array<{ name: string; re: RegExp; confidence: BundleFrameworkHit["confidence"] }> = [
  { name: "react", re: /React\.createElement|react\.element|__REACT_DEVTOOLS|useState|useEffect|react-dom/i, confidence: "high" },
  { name: "react-dom/client", re: /createRoot\s*\(|react-dom\/client/i, confidence: "high" },
  { name: "next.js", re: /__NEXT_DATA__|\/_next\/static|next\/dist/i, confidence: "high" },
  { name: "vue", re: /__VUE__|createApp\s*\(|vue-runtime/i, confidence: "high" },
  { name: "svelte", re: /svelte-|svelte\./i, confidence: "medium" },
  { name: "angular", re: /ng[A-Z][a-z]|angular\.core|zone\.js/i, confidence: "medium" },
  { name: "jquery", re: /jQuery|jquery/i, confidence: "high" },
  { name: "lodash", re: /lodash|_\.debounce|_\.throttle/i, confidence: "medium" },
  { name: "axios", re: /axios/i, confidence: "high" },
  { name: "webpack", re: /__webpack_require__|webpackChunk|webpackBootstrap/i, confidence: "high" },
  { name: "vite", re: /__vite|vite\/preload/i, confidence: "high" },
  { name: "redux", re: /redux|dispatch\s*\(\s*\{\s*type/i, confidence: "medium" },
  { name: "three.js", re: /THREE\.|three\.module/i, confidence: "high" },
  { name: "tailwindcss", re: /tailwind|text-\[|bg-\[|--tw-/i, confidence: "medium" },
];

export function detectFrameworks(text: string): BundleFrameworkHit[] {
  const hits: BundleFrameworkHit[] = [];
  for (const sig of SIGNATURES) {
    const m = text.match(sig.re);
    if (m) {
      hits.push({
        name: sig.name,
        confidence: sig.confidence,
        // Evidence is a tiny verbatim snippet — never secrets (scan is separate).
        evidence: m[0].slice(0, 40),
      });
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------
// Source map detection + parsing.
// ---------------------------------------------------------------------------

export function detectSourceMapRef(text: string): string | null {
  const m = text.match(/sourceMappingURL=([^\s'"]+)/);
  return m ? m[1]! : null;
}

export interface ParsedSourceMap {
  version: number;
  sourcesCount: number;
  hasSourcesContent: boolean;
  sampleSources: string[];
}

export function parseSourceMap(json: string): ParsedSourceMap {
  const parsed = JSON.parse(json) as { version?: number; sources?: string[]; sourcesContent?: unknown[] };
  const sources = Array.isArray(parsed.sources) ? parsed.sources : [];
  return {
    version: parsed.version ?? 0,
    sourcesCount: sources.length,
    hasSourcesContent: Array.isArray(parsed.sourcesContent) && parsed.sourcesContent.length > 0,
    sampleSources: sources.slice(0, 25).map((s) => String(s).split("/").slice(-2).join("/")).filter(Boolean),
  };
}

// ---------------------------------------------------------------------------
// Module boundaries (webpack module-map shape heuristics — INFERRED).
// ---------------------------------------------------------------------------

export function findWebpackModules(text: string): { count: number; sample: BundleModuleBoundary[] } {
  const samples: BundleModuleBoundary[] = [];
  // webpack module map: {123:function(...){...},...} or ([function...,function...])
  const mapMatch = text.match(/\{\s*(\d+)\s*:\s*(?:function|\()/);
  if (!mapMatch) {
    // ESM: count import/export statements as module seams.
    const esm = (text.match(/(?:import|export)[^;]{0,120}(?:from\s*['"][^'"]+['"])?;/g) ?? []).length;
    return { count: esm, sample: samples };
  }
  // Count module starts: `NNN:function(` / `NNN:(e,t,n)=>` patterns.
  const starts = [...text.matchAll(/(\d{1,7})\s*:\s*(?:function\b|\()/g)];
  for (const m of starts.slice(0, 20)) {
    const idx = m.index ?? 0;
    // path-like string near the module (webpack source names often survive minification)
    const window = text.slice(idx, idx + 4000);
    const nameHint = window.match(/["']([^"']*(?:node_modules|src\/|\.js|\.tsx?|\.mjs)[^"']*)["']/);
    samples.push({
      index: Number(m[1]),
      bytes: Math.min(4000, window.length),
      hint: nameHint ? nameHint[1]!.slice(0, 80) : `module #${m[1]}`,
    });
  }
  return { count: starts.length, sample: samples };
}

// ---------------------------------------------------------------------------
// Routes, endpoints, assets, styling, secrets.
// ---------------------------------------------------------------------------

export function findRoutes(text: string): string[] {
  const routes = new Set<string>();
  const patterns = [
    /path\s*:\s*["']([^"']{2,80})["']/g,
    /route\s*:\s*["']([^"']{2,80})["']/g,
    /(?:to|href)\s*[:=]\s*["'](\/[a-z0-9\-_/:.[\]]{1,80})["']/gi,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) routes.add(m[1]!);
    if (routes.size >= 40) break;
  }
  return [...routes].slice(0, 40);
}

export function findApiEndpoints(text: string): string[] {
  const endpoints = new Set<string>();
  const patterns = [
    /["'](\/(?:api|v\d|graphql|rpc|auth|rest)\/[a-z0-9\-_/.{}[\]]{2,100})["']/gi,
    /(?:fetch|axios(?:\.\w+)?)\s*\(\s*["']([^"']{4,160})["']/gi,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) endpoints.add(m[1]!);
    if (endpoints.size >= 40) break;
  }
  return [...endpoints].slice(0, 40);
}

export function findAssetRefs(text: string): string[] {
  const assets = new Set<string>();
  const re = /["']([^"'\s]{4,200}\.(?:png|jpe?g|gif|svg|webp|avif|woff2?|ttf|otf|eot|mp4|webm|mp3|json|css))["']/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    assets.add(m[1]!);
    if (assets.size >= 60) break;
  }
  return [...assets].slice(0, 60);
}

export function detectStyling(text: string): BundleAnalysisReport["styling"] {
  return {
    cssModulesHashes: /[a-z]+_[a-zA-Z0-9]{5,8}__/.test(text),
    tailwindUtilities: /(?:flex|grid|hidden)\s+(?:items-|justify-|gap-|px-|py-)/.test(text) || /--tw-/.test(text),
    inlineStyleBlobs: (text.match(/style\s*:\s*\{/g) ?? []).length,
  };
}

const SECRET_PATTERNS: Array<{ type: string; re: RegExp }> = [
  { type: "aws-access-key", re: /AKIA[0-9A-Z]{16}/g },
  { type: "github-token", re: /gh[pousr]_[A-Za-z0-9]{20,}/g },
  { type: "openai-style-key", re: /sk-[A-Za-z0-9]{20,}/g },
  { type: "google-api-key", re: /AIza[0-9A-Za-z\-_]{35}/g },
  { type: "slack-token", re: /xox[baprs]-[0-9A-Za-z-]{10,}/g },
  { type: "jwt", re: /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { type: "private-key-block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
];

/** Secrets are DETECTED but REDACTED — the report records type + offset
 * only (PRD: "Never expose secrets discovered in bundles"). */
export function scanSecrets(text: string): { type: string; location: string }[] {
  const out: { type: string; location: string }[] = [];
  for (const { type, re } of SECRET_PATTERNS) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      out.push({ type, location: `offset ${m.index} (redacted)` });
      if (out.length >= 20) return out;
    }
  }
  return out;
}

export function detectDependencies(text: string, frameworks: BundleFrameworkHit[]): string[] {
  const deps = new Set(frameworks.map((f) => f.name));
  const pkgHints = text.matchAll(/node_modules\/([@a-z0-9-]+(?:\/[a-z0-9-]+)?)/g);
  for (const m of pkgHints) {
    deps.add(m[1]!);
    if (deps.size >= 30) break;
  }
  return [...deps];
}

// ---------------------------------------------------------------------------
// Report assembly.
// ---------------------------------------------------------------------------

export interface AnalyzeBundleInput {
  file: string;
  bytes: Uint8Array;
  text: string;
  sourceMapJson?: string | null;
}

export function analyzeBundle(input: AnalyzeBundleInput): BundleAnalysisReport {
  const inventory = identifyBundle(input.bytes, input.text);
  const frameworks = detectFrameworks(input.text);
  const mapRef = detectSourceMapRef(input.text);
  let sourceMap: SourceMapInfo = {
    present: false,
    referencedInBundle: Boolean(mapRef),
    hasSourcesContent: false,
    sampleSources: [],
  };
  let sourceRecovered = false;
  if (input.sourceMapJson) {
    try {
      const parsed = parseSourceMap(input.sourceMapJson);
      sourceMap = {
        present: true,
        referencedInBundle: Boolean(mapRef),
        version: parsed.version,
        sourcesCount: parsed.sourcesCount,
        hasSourcesContent: parsed.hasSourcesContent,
        sampleSources: parsed.sampleSources,
      };
      sourceRecovered = parsed.hasSourcesContent;
    } catch {
      sourceMap = { present: true, referencedInBundle: Boolean(mapRef), hasSourcesContent: false, sampleSources: [] };
    }
  }
  const modules = findWebpackModules(input.text);
  const secrets = scanSecrets(input.text);
  const findings: string[] = [];
  findings.push(
    sourceRecovered
      ? "Source map with sourcesContent present — ORIGINAL source paths (and contents) are recoverable."
      : mapRef || sourceMap.present
        ? "A source map is referenced but carries no sourcesContent — module NAMES only; reconstruction stays approximate."
        : "No source map found — all module boundaries are inferred from bundle shape (approximate behavior reconstruction).",
  );
  if (inventory.minified) findings.push("Bundle is minified (avg line >500 chars).");
  if (secrets.length > 0)
    findings.push(`${secrets.length} secret-like pattern(s) DETECTED — types and offsets recorded, values redacted. Rotate them if they are real.`);
  if (inventory.looksLike !== "javascript" && inventory.looksLike !== "gzip") {
    findings.push(`File looks like ${inventory.looksLike}, not JavaScript — decompress/extract first for JS analysis.`);
  }
  return {
    file: input.file,
    inventory,
    frameworks,
    sourceMap,
    modules: {
      count: modules.count,
      method: sourceRecovered
        ? "source-map sources (recovered names)"
        : "webpack module-map / ESM seam heuristics (inferred boundaries)",
      sample: modules.sample,
    },
    routes: findRoutes(input.text),
    apiEndpoints: findApiEndpoints(input.text),
    assetRefs: findAssetRefs(input.text),
    styling: detectStyling(input.text),
    secrets,
    dependencies: detectDependencies(input.text, frameworks),
    findings,
    honesty: {
      source_recovered: sourceRecovered,
      reconstruction: sourceRecovered ? "original-source" : "approximate-behavior",
      note: sourceRecovered
        ? "sourcesContent was present in a real source map."
        : "No verbatim original source is claimed — findings describe inferred/approximate behavior. Never present this as recovered source code.",
    },
    security: {
      authorization_note:
        "Authorized debugging of user-owned assets only. This analyzer inspects files inside the workspace; it does not attempt credential extraction — discovered secrets are redacted.",
    },
  };
}
