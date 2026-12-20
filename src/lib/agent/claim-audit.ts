"use client";

/**
 * EVIDENCE-GROUNDED CLAIM AUDIT v2 (user PRD 2026-12-19 — "Fix Fabricated
 * Execution" + round-8 fake push report): the FINAL response's claims are
 * checked against the turn's REAL tool executions and the conversation's
 * real execution corpus. Narration is never execution.
 *
 * v2 closes the gaps the round-7 audit missed (the fabricated push-report
 * style: present-tense state claims, history/failure claims, invented
 * identifiers):
 *   · state claims    — "Files on disk: all correct", "the clone is
 *     present", "All JS files pass node --check" — current workspace
 *     state requires a read/write/command/retrieve execution THIS turn
 *     (conversation history is not proof of current disk state, PRD §2.3).
 *   · history claims  — "The push failed on blob verification again",
 *     "g1–g4 all failed and reverted" — a reported past operation must
 *     exist in this turn's executions OR the conversation's real tool
 *     history (knownTools).
 *   · identifier provenance — cited snapshot/blob IDs and long hex hashes
 *     must appear in real execution output (this turn's results, the
 *     conversation history, or the user's own message). Anything else is
 *     invented (PRD §2.1 "Inventing hashes, download links, results").
 *
 * Detection stays conservative: future promises, negations, and code
 * blocks never flag; failure claims are not flagged when matching real
 * executions exist; a failed execution never supports a success claim.
 */
export type ClaimCategory =
  | "read"
  | "write"
  | "command"
  | "browser"
  | "http"
  | "search"
  | "upload"
  | "workspace_push"
  | "workspace_retrieve"
  | "deployment"
  | "state"
  | "history"
  | "identifier";

export interface ClaimAuditVerdict {
  /** Every unsupported completion claim found in the final text. */
  unsupported: Array<{ sentence: string; category: ClaimCategory }>;
  /** The honest appended note (null when every claim is supported). */
  notice: string | null;
}

/** Real-execution corpus from the conversation (built by the runtime). */
export interface ClaimAuditCorpus {
  /** Identifiers that appeared in real execution output / user text. */
  knownIds: ReadonlySet<string>;
  /** Tool names that really ran at some point in this conversation. */
  knownTools: ReadonlySet<string>;
}

const EMPTY_CORPUS: ClaimAuditCorpus = { knownIds: new Set(), knownTools: new Set() };

/** Claim verb → the execution families that would support it. */
const CLAIM_VERBS: Record<string, ClaimCategory[]> = {
  inspected: ["read"], read: ["read"], checked: ["read"], reviewed: ["read"], examined: ["read"], found: ["read"],
  created: ["write"], wrote: ["write"], edited: ["write"], updated: ["write"], modified: ["write"], fixed: ["write"], deleted: ["write"], removed: ["write"], saved: ["write"],
  ran: ["command"], executed: ["command"], built: ["command"], compiled: ["command"], packaged: ["command"], zipped: ["command"], archived: ["command"],
  tested: ["browser", "http"],
  uploaded: ["upload"], published: ["upload"],
  pushed: ["workspace_push"], committed: ["workspace_push"],
  retrieved: ["workspace_retrieve"], restored: ["workspace_retrieve"],
  pulled: ["workspace_retrieve"],
  deployed: ["deployment"],
};

/** Noun-phrase completion forms — "the upload succeeded", "tests passed". */
const NOUN_CLAIMS: Array<{ re: RegExp; categories: ClaimCategory[] }> = [
  { re: /\b(?:the\s+)?upload\s+succeeded\b/i, categories: ["upload"] },
  { re: /\btests?\s+passed\b/i, categories: ["browser", "http"] },
  { re: /\b(?:the\s+)?build\s+succeeded\b/i, categories: ["command"] },
];

/** Current-workspace-state claims — need a state-verifying execution THIS
 *  turn (history is not proof of current disk state). */
const STATE_FAMILIES: ClaimCategory[] = ["read", "write", "command", "workspace_retrieve"];
const STATE_CLAIMS: RegExp[] = [
  /\bfiles?\s+on\s+disk\b[^.]{0,40}\ball\s+correct\b/i,
  /\b(?:workspace|extension|build|archive|clone|folder|directory|files?)\b[^.]{0,70}\b(?:is|are)\s+(?:fully\s+)?(?:intact|present|restored|rebuilt|recovered|correct)\b/i,
  /\b(?:clone|folder|directory|archive)s?\s+(?:is|are)?\s*(?:present|recovered|restored|in\s+place)\b/i,
  /\ball\s+\w+\s+files?\s+pas(?:s|ses)\b/i,
  /\bpas(?:s|ses|sed)\s+(?:node\s+--)?check\b/i,
  /\bnode\s+--check\b[^.]{0,40}\bpas(?:s|ses|sed)\b/i,
  /\bmatching\s+the\s+zip\b/i,
];

/** Reported-past-operation claims (usually failures) — the op family must
 *  exist in this turn's executions or the conversation's tool history. */
const HISTORY_CLAIMS: Array<{ re: RegExp; families: ClaimCategory[] }> = [
  { re: /\bpush(?:es|ed)?\b[^.]{0,90}\b(?:failed|failing|reverted|keeps?\s+failing)\b/i, families: ["workspace_push"] },
  { re: /\b(?:failed|reverted)\b[^.]{0,50}\b(?:active\s+)?snapshot\b/i, families: ["workspace_push"] },
  { re: /\bupload(?:s|ed)?\b[^.]{0,90}\b(?:failed|failing)\b/i, families: ["upload"] },
  { re: /\bdeploy(?:ment|ed)?\b[^.]{0,90}\b(?:failed|failing)\b/i, families: ["deployment"] },
  { re: /\bretriev(?:al|ed|es)?\b[^.]{0,90}\b(?:failed|failing)\b/i, families: ["workspace_retrieve"] },
  { re: /\bsame\s+(?:issue|error|failure)\s+as\s+before\b/i, families: ["workspace_push", "workspace_retrieve", "upload", "command"] },
];

/** Artifact-identifier shapes (snapshot IDs, blob hashes, long hex). */
const ID_PATTERNS: RegExp[] = [
  /\bsnap_[a-z0-9][a-z0-9_]{3,}\b/gi,
  /\bblob_[a-z0-9][a-z0-9_]{3,}\b/gi,
  /\b[0-9a-f]{24,64}\b/gi,
];

/** Tool name → execution family (null = no family mapping). */
export function familyOf(toolName: string): ClaimCategory | null {
  const n = toolName.toLowerCase();
  if (/run_(terminal|python|command)/.test(n)) return "command";
  if (/browser|navigate|click_|screenshot|web_vision/.test(n)) return "browser";
  if (/web_fetch|fetch_url|http_|api_test/.test(n)) return "http";
  if (/upload/.test(n)) return "upload";
  if (/push_workspace|workspace_push|publish|^git_commit$|^git_push$/.test(n)) return "workspace_push";
  if (/retrieve_workspace|workspace_retrieve|workspace_restore|^git_pull$|^git_checkout$/.test(n)) return "workspace_retrieve";
  if (/deploy/.test(n)) return "deployment";
  if (/(^|_)(read|inspect|verify_path)/.test(n)) return "read";
  if (/(^|_)(write|create|edit|delete|remove|apply_patch|save)/.test(n)) return "write";
  if (/search/.test(n)) return "search";
  return null;
}

/** Extract identifier-shaped tokens from real execution output / user text. */
export function collectIdentifiers(source: string): Set<string> {
  const out = new Set<string>();
  for (const re of ID_PATTERNS) {
    const rx = new RegExp(re.source, re.flags);
    for (const m of String(source || "").matchAll(rx)) out.add(m[0].toLowerCase());
  }
  return out;
}

interface ExecutionLike {
  name: string;
  status: string;
}

/** Strip fenced + inline code so quoted logs/code never count as claims. */
function stripCode(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/```[\s\S]*$/g, " ")
    .replace(/`[^`\n]*`/g, " ");
}

/** First-person past-tense claim: "I uploaded", "we have already tested". */
const ACTIVE_CLAIM_RE =
  /\b(?:i|we)\s+(?:have\s+|'ve\s+|already\s+)*(inspected|read|checked|reviewed|examined|found|created|wrote|edited|updated|modified|fixed|deleted|removed|saved|ran|executed|built|compiled|packaged|zipped|archived|tested|uploaded|published|pushed|committed|retrieved|restored|pulled|deployed)\b/i;

/** Passive completion: "the archive was uploaded successfully". */
const PASSIVE_CLAIM_RE =
  /\b(?:was|were)\s+(?:successfully\s+)?(uploaded|created|edited|updated|deleted|tested|built|packaged|pushed|retrieved|restored|deployed|executed|saved)\b/i;

const CATEGORY_LABELS: Record<ClaimCategory, string> = {
  read: "reading files",
  write: "creating or editing files",
  command: "running commands or builds",
  browser: "testing in the browser",
  http: "testing APIs",
  search: "searching",
  upload: "uploading artifacts",
  workspace_push: "pushing the workspace",
  workspace_retrieve: "retrieving the workspace",
  deployment: "deploying",
  state: "describing current workspace state",
  history: "reporting past operations",
  identifier: "citing artifact identifiers",
};

/**
 * Audit the final response text against the turn's real executions plus
 * the conversation's real execution corpus. Supported = matching family
 * completed this turn (or, for history claims, anywhere in the corpus).
 */
export function auditExecutionClaims(
  text: string,
  executions: ReadonlyArray<ExecutionLike>,
  corpus: ClaimAuditCorpus = EMPTY_CORPUS,
): ClaimAuditVerdict {
  const clean = stripCode(String(text || ""));
  if (!clean.trim()) return { unsupported: [], notice: null };

  // The completed execution families this turn.
  const completedFamilies = new Set<ClaimCategory>();
  for (const ex of executions) {
    if (ex && ex.status === "completed") {
      const fam = familyOf(ex.name);
      if (fam) completedFamilies.add(fam);
    }
  }
  // Real tool families from the conversation history.
  const historyFamilies = new Set<ClaimCategory>();
  for (const t of corpus.knownTools) {
    const fam = familyOf(String(t));
    if (fam) historyFamilies.add(fam);
  }
  const knownIds = new Set([...corpus.knownIds].map((i) => i.toLowerCase()));

  const unsupported: ClaimAuditVerdict["unsupported"] = [];
  const seen = new Set<string>();
  const flag = (sentence: string, category: ClaimCategory) => {
    const key = `${category}:${sentence.trim().slice(0, 80)}`;
    if (seen.has(key)) return;
    seen.add(key);
    unsupported.push({ sentence: sentence.trim(), category });
  };
  const turnSupports = (categories: ClaimCategory[]) =>
    categories.some((c) => completedFamilies.has(c));
  const anywhereSupports = (categories: ClaimCategory[]) =>
    turnSupports(categories) ||
    categories.some((c) => completedFamilies.has(c) || historyFamilies.has(c));

  for (const sentence of clean.split(/(?<=[.!?])\s+/)) {
    const s = sentence.trim();
    if (!s) continue;
    // One sentence can carry SEVERAL claim forms — flag them all.
    const active = ACTIVE_CLAIM_RE.exec(s);
    if (active && !turnSupports(CLAIM_VERBS[active[1]!.toLowerCase()] ?? [])) {
      flag(s, (CLAIM_VERBS[active[1]!.toLowerCase()] ?? ["read"])[0]!);
    }
    const passive = PASSIVE_CLAIM_RE.exec(s);
    if (passive) {
      const verb = passive[1]!.toLowerCase();
      const categories = CLAIM_VERBS[verb] ?? ["write"];
      if (!turnSupports(categories)) flag(s, categories[0]!);
    }
    for (const nc of NOUN_CLAIMS) {
      if (nc.re.test(s) && !turnSupports(nc.categories)) flag(s, nc.categories[0]!);
    }
    for (const st of STATE_CLAIMS) {
      if (st.test(s) && !turnSupports(STATE_FAMILIES)) flag(s, "state");
    }
    for (const hc of HISTORY_CLAIMS) {
      if (hc.re.test(s) && !anywhereSupports(hc.families)) flag(s, "history");
    }
    // Identifier provenance: cited IDs must exist in real execution output.
    for (const re of ID_PATTERNS) {
      const rx = new RegExp(re.source, re.flags);
      for (const m of s.matchAll(rx)) {
        if (!knownIds.has(m[0].toLowerCase())) flag(s, "identifier");
      }
    }
  }

  if (unsupported.length === 0) return { unsupported, notice: null };

  const label = (c: ClaimCategory) => CATEGORY_LABELS[c] ?? c;
  const summary = [...new Set(unsupported.map((u) => label(u.category)))]
    .map((l) => `“${l}”`)
    .join(", ");
  return {
    unsupported,
    notice: `_Execution note: parts of the report above lack execution evidence (${summary}) — treat them as unverified or not performed. Only the tool activity shown above actually ran._`,
  };
}
