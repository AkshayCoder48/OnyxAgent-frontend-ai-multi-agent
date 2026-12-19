"use client";

/**
 * EVIDENCE-GROUNDED CLAIM AUDIT (user PRD 2026-12-19 — "Fix Fabricated
 * Execution, Instant Consecutive Narration"): the FINAL response's
 * execution claims are checked against the turn's REAL tool executions.
 *
 *   · Narration is never execution — a past-tense claim ("I uploaded the
 *     archive") is only supported when a tool of the matching family
 *     actually completed this turn.
 *   · Unsupported claims do not rewrite the model's text; an honest
 *     execution note is APPENDED so the record states what actually ran.
 *   · Detection is deliberately conservative: only first-person past
 *     tense, passive "was/were <verb> successfully", and "<noun>
 *     succeeded" count. Future promises, negations, and code blocks
 *     never flag (they are not completion claims).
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
  | "deployment";

export interface ClaimAuditVerdict {
  /** Every unsupported completion claim found in the final text. */
  unsupported: Array<{ sentence: string; category: ClaimCategory }>;
  /** The honest appended note (null when every claim is supported). */
  notice: string | null;
}

/** Claim verb → the execution families that would support it. */
const CLAIM_VERBS: Record<string, ClaimCategory[]> = {
  inspected: ["read"], read: ["read"], checked: ["read"], reviewed: ["read"], examined: ["read"], found: ["read"],
  created: ["write"], wrote: ["write"], edited: ["write"], updated: ["write"], modified: ["write"], fixed: ["write"], deleted: ["write"], removed: ["write"], saved: ["write"],
  ran: ["command"], executed: ["command"], built: ["command"], compiled: ["command"], packaged: ["command"], zipped: ["command"], archived: ["command"],
  tested: ["browser", "http"],
  uploaded: ["upload"], published: ["upload"],
  pushed: ["workspace_push"],
  retrieved: ["workspace_retrieve"], restored: ["workspace_retrieve"],
  deployed: ["deployment"],
};

/** Noun-phrase completion forms — "the upload succeeded", "tests passed". */
const NOUN_CLAIMS: Array<{ re: RegExp; categories: ClaimCategory[] }> = [
  { re: /\b(?:the\s+)?upload\s+succeeded\b/i, categories: ["upload"] },
  { re: /\btests?\s+passed\b/i, categories: ["browser", "http"] },
  { re: /\b(?:the\s+)?build\s+succeeded\b/i, categories: ["command"] },
];

/** Tool name → execution family (null = no family mapping). */
export function familyOf(toolName: string): ClaimCategory | null {
  const n = toolName.toLowerCase();
  if (/run_(terminal|python|command)/.test(n)) return "command";
  if (/browser|navigate|click_|screenshot|web_vision/.test(n)) return "browser";
  if (/web_fetch|fetch_url|http_|api_test/.test(n)) return "http";
  if (/upload/.test(n)) return "upload";
  if (/push_workspace|workspace_push|publish/.test(n)) return "workspace_push";
  if (/retrieve_workspace|workspace_retrieve|workspace_restore/.test(n)) return "workspace_retrieve";
  if (/deploy/.test(n)) return "deployment";
  if (/(^|_)(read|inspect|verify_path)/.test(n)) return "read";
  if (/(^|_)(write|create|edit|delete|remove|apply_patch|save)/.test(n)) return "write";
  if (/search/.test(n)) return "search";
  return null;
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
  /\b(?:i|we)\s+(?:have\s+|'ve\s+|already\s+)*(inspected|read|checked|reviewed|examined|found|created|wrote|edited|updated|modified|fixed|deleted|removed|saved|ran|executed|built|compiled|packaged|zipped|archived|tested|uploaded|published|pushed|retrieved|restored|deployed)\b/i;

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
};

/**
 * Audit the final response text against the turn's real executions.
 * Supported = at least one tool in a matching family completed.
 */
export function auditExecutionClaims(
  text: string,
  executions: ReadonlyArray<ExecutionLike>,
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

  const unsupported: ClaimAuditVerdict["unsupported"] = [];
  const seen = new Set<string>();

  const flag = (sentence: string, categories: ClaimCategory[]) => {
    const supported = categories.some((c) => completedFamilies.has(c));
    if (supported) return;
    // Report the first unsatisfied family — the one the claim was about.
    const category = categories.find((c) => !completedFamilies.has(c)) ?? categories[0]!;
    const key = `${category}:${sentence.trim().slice(0, 80)}`;
    if (seen.has(key)) return;
    seen.add(key);
    unsupported.push({ sentence: sentence.trim(), category });
  };

  // Sentence walk (claim sentences are short spans; split on terminators).
  for (const sentence of clean.split(/(?<=[.!?])\s+/)) {
    const s = sentence.trim();
    if (!s) continue;
    // One sentence can carry SEVERAL claim forms ("the archive was
    // uploaded successfully and tests passed") — flag them all.
    const active = ACTIVE_CLAIM_RE.exec(s);
    if (active) {
      flag(s, CLAIM_VERBS[active[1]!.toLowerCase()] ?? []);
    }
    const passive = PASSIVE_CLAIM_RE.exec(s);
    if (passive) {
      const verb = passive[1]!.toLowerCase();
      const categories =
        verb in CLAIM_VERBS
          ? CLAIM_VERBS[verb]!
          : verb === "tested"
            ? (["browser", "http"] as ClaimCategory[])
            : (["write"] as ClaimCategory[]);
      flag(s, categories);
    }
    for (const nc of NOUN_CLAIMS) {
      if (nc.re.test(s)) flag(s, nc.categories);
    }
  }

  if (unsupported.length === 0) return { unsupported: [], notice: null };

  const label = (c: ClaimCategory) => CATEGORY_LABELS[c] ?? c;
  const summary = [...new Set(unsupported.map((u) => label(u.category)))]
    .map((l) => `“${l}”`)
    .join(", ");
  return {
    unsupported,
    notice: `_Execution note: parts of the report above claim operations (${summary}) that have no matching tool executions this turn — they were not performed. Only the tool activity shown above actually ran._`,
  };
}
