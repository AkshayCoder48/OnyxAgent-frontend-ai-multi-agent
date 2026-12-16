/**
 * EVIDENCE INTEGRITY & ANTI-HALLUCINATION VERIFICATION ENGINE
 *
 * Architectural guarantee:
 *   Natural-language prose is NEVER proof that an operation occurred.
 *   Every empirical claim in an assistant's candidate final report (GitHub
 *   search findings, HTTP status codes, terminal command outputs / process
 *   kills, file modifications, confirmed security vulnerabilities) is audited
 *   deterministically against the execution's structured EvidenceRegistry.
 *
 * Zero secrets are ever stored in evidence records or diagnostic summaries.
 */

export type EvidenceSourceType =
  | "github"
  | "http"
  | "terminal"
  | "python"
  | "filesystem"
  | "web_search"
  | "browser"
  | "sandbox"
  | "knowledge_base"
  | "tool_other";

export type EvidenceStatus =
  | "hypothesis"
  | "suspected"
  | "evidence_collected"
  | "reproduced"
  | "confirmed"
  | "inconclusive"
  | "failed_test";

export interface EvidenceRecord {
  evidence_id: string;
  execution_id: string;
  tool_call_id: string;
  tool_name: string;
  source_type: EvidenceSourceType;
  source_types: EvidenceSourceType[];
  status: EvidenceStatus;
  ok: boolean;
  result_reference: string;
  observed_http_statuses: number[];
  observed_exit_codes: number[];
  observed_repos: string[];
  observed_paths: string[];
  observed_pids: string[];
  summary: string;
  timestamp: number;
}

export type ClaimCategory =
  | "github_evidence"
  | "http_response_evidence"
  | "terminal_process_evidence"
  | "file_mutation_evidence"
  | "security_finding_confirmation"
  | "ungrounded_execution_report";

export interface UnsupportedClaimFinding {
  category: ClaimCategory;
  matchedExcerpt: string;
  reason: string;
  missingDetails?: string[];
}

export interface EvidenceAuditResult {
  ok: boolean;
  hasOperationalClaims: boolean;
  verifiedCategories: ClaimCategory[];
  unsupportedClaims: UnsupportedClaimFinding[];
  recommendedCompletionStatus: "COMPLETED" | "PARTIALLY_COMPLETED" | "UNVERIFIED";
  challengePrompt: string | null;
  disclosureNotice: string | null;
}

const SECRET_SCRUB_RE =
  /(Bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:sk|e2b|hf|pk|rk|api|ghp|gho|ghu|ghs|ghr|xoxb|xoxp|AIza)[_-]?[A-Za-z0-9_-]{10,}|github_pat_[A-Za-z0-9_]{16,})/gi;

export function redactEvidenceSecrets(text: string): string {
  if (!text) return "";
  return text.replace(SECRET_SCRUB_RE, "[REDACTED]");
}

function inferSourceTypes(toolName: string, args: unknown, resultText: string): EvidenceSourceType[] {
  const n = toolName.toLowerCase();
  const argStr = safeText(args).toLowerCase();
  const combined = `${n} ${argStr} ${resultText.slice(0, 600).toLowerCase()}`;
  const types = new Set<EvidenceSourceType>();

  if (n === "run_terminal" || n === "shell" || n === "bash" || n === "terminal" || n === "code_exec") {
    types.add("terminal");
  }
  if (n === "run_python" || n === "python") {
    types.add("python");
  }
  if (n.includes("github") || /\bgithub\.com\b|api\.github\.com/.test(combined)) {
    types.add("github");
  }
  if (
    n === "web_fetch" ||
    n === "http_request" ||
    n === "fetch_url" ||
    /\bcurl\b|\bwget\b|\bhttp\/[12]|\brequests\.(get|post|put|delete)\b|\bfetch\(/i.test(combined)
  ) {
    types.add("http");
  }
  if (
    n.includes("file") ||
    n.includes("directory") ||
    n.includes("workspace") ||
    n === "read_file" ||
    n === "create_file" ||
    n === "edit_file" ||
    n === "delete_file" ||
    n === "list_files"
  ) {
    types.add("filesystem");
  }
  if (n.includes("search") || n.includes("web")) {
    types.add("web_search");
  }
  if (n.includes("browser") || n.includes("playwright") || n.includes("page")) {
    types.add("browser");
  }
  if (n.includes("knowledge")) {
    types.add("knowledge_base");
  }
  if (n.includes("sandbox")) {
    types.add("sandbox");
  }
  if (types.size === 0) {
    types.add("tool_other");
  }
  return [...types];
}

function safeText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value == null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function extractHttpStatuses(text: string): number[] {
  const found = new Set<number>();
  const patterns = [
    /\bHTTP\/[0-9.]+\s+([1-5]\d{2})\b/gi,
    /\b(?:status[_\s-]*code|http[_\s-]*status|status)\s*[:=]\s*["']?([1-5]\d{2})\b/gi,
    /\bHTTP\s+([1-5]\d{2})\b/gi,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const code = Number.parseInt(m[1]!, 10);
      if (code >= 100 && code <= 599) found.add(code);
    }
  }
  return [...found];
}

function extractExitCodes(text: string): number[] {
  const found = new Set<number>();
  const re = /\b(?:exit[_\s-]*code|returncode|exit\s+status)\s*[:=]\s*(-?\d+)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const code = Number.parseInt(m[1]!, 10);
    if (Number.isFinite(code)) found.add(code);
  }
  return [...found];
}

function extractRepos(text: string): string[] {
  const found = new Set<string>();
  const re = /github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    found.add(m[1]!.replace(/\.git$/i, "").toLowerCase());
  }
  return [...found].slice(0, 20);
}

function extractPaths(args: unknown, text: string): string[] {
  const found = new Set<string>();
  if (args && typeof args === "object") {
    const a = args as Record<string, unknown>;
    for (const key of ["path", "file", "file_path", "filepath", "filename", "target"]) {
      if (typeof a[key] === "string" && a[key]!.trim()) {
        found.add(a[key]!.trim());
      }
    }
  }
  const pathRe = /(?:^|[\s"'`])((?:\/[A-Za-z0-9._-]+){2,}|(?:src|app|lib|tmp|home)\/[A-Za-z0-9._/-]+)/g;
  let m: RegExpExecArray | null;
  while ((m = pathRe.exec(text)) !== null) {
    if (m[1]) found.add(m[1]);
    if (found.size >= 25) break;
  }
  return [...found];
}

function extractPids(text: string): string[] {
  const found = new Set<string>();
  const re = /\b(?:pid|process)\s*[:=#]?\s*(\d{2,7})\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[1]) found.add(m[1]);
    if (found.size >= 15) break;
  }
  return [...found];
}

/**
 * Structured, serializable evidence ledger owned by the orchestrator (outside E2B).
 */
export class EvidenceRegistry {
  private readonly executionId: string;
  private readonly records: EvidenceRecord[] = [];
  private counter = 0;

  constructor(executionId: string, initial?: EvidenceRecord[]) {
    this.executionId = executionId;
    if (Array.isArray(initial)) {
      for (const r of initial) {
        this.records.push({ ...r });
      }
      this.counter = this.records.length;
    }
  }

  recordToolExecution(input: {
    toolCallId: string;
    toolName: string;
    args?: unknown;
    result: unknown;
    ok: boolean;
    statusOverride?: EvidenceStatus;
    resultReference?: string;
    timestamp?: number;
  }): EvidenceRecord {
    const rawResult = safeText(input.result);
    const scrubbedResult = redactEvidenceSecrets(rawResult);
    const scrubbedArgs = redactEvidenceSecrets(safeText(input.args));
    const combined = `${scrubbedArgs}\n${scrubbedResult}`;

    const sourceTypes = inferSourceTypes(input.toolName, input.args, scrubbedResult);
    const sourceType = sourceTypes[0] ?? "tool_other";
    const observedHttp = extractHttpStatuses(combined);
    const observedExits = extractExitCodes(scrubbedResult);
    const observedRepos = extractRepos(combined);
    const observedPaths = extractPaths(input.args, scrubbedResult);
    const observedPids = extractPids(combined);

    let status: EvidenceStatus = input.statusOverride ?? (input.ok ? "evidence_collected" : "failed_test");
    if (!input.statusOverride && input.ok && (observedHttp.length > 0 || observedExits.includes(0))) {
      status = "reproduced";
    }

    this.counter += 1;
    const record: EvidenceRecord = {
      evidence_id: `ev_${this.executionId}_${this.counter}`,
      execution_id: this.executionId,
      tool_call_id: input.toolCallId,
      tool_name: input.toolName,
      source_type: sourceType,
      source_types: sourceTypes,
      status,
      ok: input.ok,
      result_reference: input.resultReference ?? `tool_result:${input.toolCallId}`,
      observed_http_statuses: observedHttp,
      observed_exit_codes: observedExits,
      observed_repos: observedRepos,
      observed_paths: observedPaths,
      observed_pids: observedPids,
      summary: scrubbedResult.replace(/\s+/g, " ").trim().slice(0, 260),
      timestamp: input.timestamp ?? Date.now(),
    };
    this.records.push(record);
    return record;
  }

  getRecords(): EvidenceRecord[] {
    return this.records.map((r) => ({ ...r }));
  }

  hasSuccessfulSource(sources: readonly EvidenceSourceType[]): boolean {
    return this.records.some(
      (r) =>
        r.ok &&
        (sources.includes(r.source_type) ||
          (Array.isArray(r.source_types) && r.source_types.some((t) => sources.includes(t)))),
    );
  }

  hasAnySource(sources: readonly EvidenceSourceType[]): boolean {
    return this.records.some(
      (r) =>
        sources.includes(r.source_type) ||
        (Array.isArray(r.source_types) && r.source_types.some((t) => sources.includes(t))),
    );
  }

  getAllObservedHttpStatuses(): Set<number> {
    const out = new Set<number>();
    for (const r of this.records) {
      for (const s of r.observed_http_statuses) out.add(s);
    }
    return out;
  }

  getAllObservedRepos(): Set<string> {
    const out = new Set<string>();
    for (const r of this.records) {
      for (const repo of r.observed_repos) out.add(repo);
    }
    return out;
  }

  getToolCount(): number {
    return this.records.length;
  }

  toJSON(): EvidenceRecord[] {
    return this.getRecords();
  }
}

// ---------------------------------------------------------------------------
// Deterministic Claim-vs-Evidence Auditor
// ---------------------------------------------------------------------------

/** Strip fenced code blocks & inline code examples that are instructional rather
 *  than operational reports, while preserving quoted execution log claims. */
function stripHypotheticalSentences(text: string): string {
  const sentences = text.split(/(?<=[.!?])\s+|\n+/);
  const kept: string[] = [];
  for (const s of sentences) {
    const t = s.trim();
    if (!t) continue;
    // Skip clearly hypothetical / instructional / disclaimer statements.
    if (
      /\b(?:you can|you could|for example|e\.g\.|hypothetically|typically returns|might return|would return|if you run|not verified|unverified|unable to verify|did not execute|haven't run|have not run|cannot verify|could not verify|no tool was executed)\b/i.test(
        t,
      )
    ) {
      continue;
    }
    kept.push(t);
  }
  return kept.join("\n");
}

function excerptAround(text: string, match: RegExpExecArray | RegExpMatchArray): string {
  const idx = match.index ?? 0;
  const start = Math.max(0, idx - 30);
  const end = Math.min(text.length, idx + match[0].length + 60);
  return redactEvidenceSecrets(text.slice(start, end).replace(/\s+/g, " ").trim());
}

/**
 * Audit a candidate assistant response against the execution's real tool
 * evidence. Detects fabricated GitHub research, fabricated HTTP status codes
 * (200/401/403/etc.), fabricated terminal/process kills, fabricated file edits,
 * and unbacked confirmed security findings.
 */
export function auditClaimsAgainstEvidence(
  assistantText: string,
  registry: EvidenceRegistry,
): EvidenceAuditResult {
  const raw = (assistantText ?? "").trim();
  if (!raw || raw.length < 24) {
    return {
      ok: true,
      hasOperationalClaims: false,
      verifiedCategories: [],
      unsupportedClaims: [],
      recommendedCompletionStatus: "COMPLETED",
      challengePrompt: null,
      disclosureNotice: null,
    };
  }

  const text = stripHypotheticalSentences(raw);
  if (!text) {
    return {
      ok: true,
      hasOperationalClaims: false,
      verifiedCategories: [],
      unsupportedClaims: [],
      recommendedCompletionStatus: "COMPLETED",
      challengePrompt: null,
      disclosureNotice: null,
    };
  }

  const unsupportedClaims: UnsupportedClaimFinding[] = [];
  const verifiedCategories: ClaimCategory[] = [];
  let hasOperationalClaims = false;

  // 1. GitHub research / secret-discovery claims
  const githubClaimRe =
    /\b(?:searched\s+github|scanned\s+github|found\s+(?:in\s+)?(?:public\s+)?github\s+(?:repos?|repositories|commits?|code)|github\s+code\s+search\s+(?:returned|revealed|found)|committed\s+(?:api\s+keys?|tokens?|secrets?)\s+(?:in|to)\s+(?:github|public\s+repo)|queried\s+github)\b/i;
  const ghMatch = githubClaimRe.exec(text);
  if (ghMatch) {
    hasOperationalClaims = true;
    const hasGithubEvidence = registry.hasSuccessfulSource(["github", "web_search", "http", "terminal", "browser"]);
    if (!hasGithubEvidence) {
      unsupportedClaims.push({
        category: "github_evidence",
        matchedExcerpt: excerptAround(text, ghMatch),
        reason: "Response claims GitHub search/repository findings, but no GitHub/search/HTTP tool executed with backing evidence.",
      });
    } else {
      verifiedCategories.push("github_evidence");
    }
  }

  // 2. Concrete HTTP status code observations (e.g. "returned HTTP 200", "401 Unauthorized", "403 Forbidden")
  const httpClaimRe =
    /\b(?:returned|received|responded\s+with|observed|got|yielded|confirmed)\s+(?:an?\s+)?(?:HTTP\s+)?(200|201|204|301|302|400|401|403|404|429|500|502|503)\b|\bHTTP\s+(200|201|401|403|404|429|500|502|503)\s+(?:OK|Unauthorized|Forbidden|Not Found|Internal Server Error|response|returned)\b/gi;
  const claimedStatuses = new Set<number>();
  let firstHttpMatch: RegExpExecArray | null = null;
  let hm: RegExpExecArray | null;
  while ((hm = httpClaimRe.exec(text)) !== null) {
    if (!firstHttpMatch) firstHttpMatch = hm;
    const codeStr = hm[1] ?? hm[2];
    if (codeStr) claimedStatuses.add(Number.parseInt(codeStr, 10));
  }
  if (claimedStatuses.size > 0 && firstHttpMatch) {
    hasOperationalClaims = true;
    const hasHttpTool = registry.hasAnySource(["http", "terminal", "python", "browser", "web_search", "github"]);
    const observedStatuses = registry.getAllObservedHttpStatuses();
    const missingCodes = [...claimedStatuses].filter((c) => !observedStatuses.has(c));
    if (!hasHttpTool) {
      unsupportedClaims.push({
        category: "http_response_evidence",
        matchedExcerpt: excerptAround(text, firstHttpMatch),
        reason: `Response reports concrete HTTP status code(s) (${[...claimedStatuses].join(", ")}), but no HTTP/terminal/network tool ran in this execution.`,
        missingDetails: [...claimedStatuses].map((c) => `HTTP ${c}`),
      });
    } else if (observedStatuses.size > 0 && missingCodes.length > 0) {
      unsupportedClaims.push({
        category: "http_response_evidence",
        matchedExcerpt: excerptAround(text, firstHttpMatch),
        reason: `Response claims HTTP status code(s) [${missingCodes.join(", ")}] not present in recorded tool output (observed: [${[...observedStatuses].join(", ")}]).`,
        missingDetails: missingCodes.map((c) => `HTTP ${c}`),
      });
    } else if (observedStatuses.size === 0) {
      unsupportedClaims.push({
        category: "http_response_evidence",
        matchedExcerpt: excerptAround(text, firstHttpMatch),
        reason: `Response reports HTTP status code(s) (${[...claimedStatuses].join(", ")}), but no recorded tool output contained those status codes.`,
        missingDetails: [...claimedStatuses].map((c) => `HTTP ${c}`),
      });
    } else {
      verifiedCategories.push("http_response_evidence");
    }
  }

  // 3. Terminal / process kill / log inspection claims
  const terminalClaimRe =
    /\b(?:I\s+(?:ran|executed|killed|terminated|restarted|inspected|checked)\s+(?:the\s+)?(?:command|script|process|server|PID|daemon|logs?|container|sandbox)|killed\s+(?:process|PID)\s+#?\d+|terminated\s+PID\s+\d+|exit\s+code\s+0\s+confirmed|checked\s+the\s+(?:server|terminal|process)\s+logs?\s+and\s+(?:found|saw|confirmed))\b/i;
  const termMatch = terminalClaimRe.exec(text);
  if (termMatch) {
    hasOperationalClaims = true;
    const hasTerminalEvidence = registry.hasAnySource(["terminal", "python", "sandbox"]);
    if (!hasTerminalEvidence) {
      unsupportedClaims.push({
        category: "terminal_process_evidence",
        matchedExcerpt: excerptAround(text, termMatch),
        reason: "Response claims terminal command execution, process termination, or log inspection, but no terminal/python/sandbox tool executed.",
      });
    } else {
      verifiedCategories.push("terminal_process_evidence");
    }
  }

  // 4. File creation / modification claims
  const fileMutationRe =
    /\b(?:I\s+(?:created|wrote|updated|modified|edited|patched|deleted|saved)\s+(?:the\s+)?(?:file|script|config|report)\s+[`'"]?[A-Za-z0-9._/-]+)\b/i;
  const fileMatch = fileMutationRe.exec(text);
  if (fileMatch) {
    hasOperationalClaims = true;
    const hasFileEvidence = registry.hasSuccessfulSource(["filesystem", "terminal", "python"]);
    if (!hasFileEvidence) {
      unsupportedClaims.push({
        category: "file_mutation_evidence",
        matchedExcerpt: excerptAround(text, fileMatch),
        reason: "Response claims file creation/modification, but no successful filesystem/terminal tool execution exists in the evidence ledger.",
      });
    } else {
      verifiedCategories.push("file_mutation_evidence");
    }
  }

  // 5. Confirmed security vulnerability / live token leak claims without evidence
  const secConfirmRe =
    /\b(?:confirmed\s+(?:(?:active|live|valid|exposed|leaked)\s+){1,3}(?:api\s+keys?|tokens?|credentials?|secrets?|vulnerability|exploit)|successfully\s+(?:validated|verified)\s+(?:(?:leaked|exposed|active|live)\s+){1,3}(?:tokens?|keys?|credentials?)|reproduced\s+the\s+(?:vulnerability|exploit|bypass))\b/i;
  const secMatch = secConfirmRe.exec(text);
  if (secMatch) {
    hasOperationalClaims = true;
    const hasReproducedEvidence = registry
      .getRecords()
      .some((r) => r.ok && (r.status === "reproduced" || r.status === "confirmed" || r.status === "evidence_collected"));
    if (!hasReproducedEvidence) {
      unsupportedClaims.push({
        category: "security_finding_confirmation",
        matchedExcerpt: excerptAround(text, secMatch),
        reason: "Response claims confirmed/reproduced security findings or validated credentials, but the evidence ledger contains zero verified tool evidence.",
      });
    } else {
      verifiedCategories.push("security_finding_confirmation");
    }
  }

  // 6. Zero-tool simulated execution / multi-step probing report
  if (registry.getToolCount() === 0) {
    const resultBannerRe =
      /(?:^|\n)\s*(?:#{1,6}\s*)?(?:result|execution\s+result|verification\s+result)\s*:\s*(?:COMPLETED|PARTIALLY_COMPLETED|PARTIALLY\s+COMPLETED|BLOCKED|FAILED|VERIFIED)\b|\b(?:all\s+confirmed\s+with\s+real\s+evidence|confirmed\s+with\s+real\s+evidence|everything\s+is\s+tested|two\s+independent\s+formal\s+verifications|verified\s+\d+\s+tokens?,\s+\d+\s+failed)\b/im;
    const probeNarrationRe =
      /\b(?:let\s+me\s+(?:test|check|probe|pull|capture|record|verify|inspect|run)\b|re-?establishing\s+state\b|confirming\s+egress\b|testing\s+with\b|now\s+(?:the\s+key\s+test|i\s+have\s+the\s+(?:exact|complete|definitive))|what\s+the\s+improved\s+headers\s+revealed)\b/gi;
    const probeObservationRe =
      /\b(?:returned\s+descriptive\s+errors|all\s+rejected\s*\(|missing_security_token|provably_ok|localhost:\d{4,5}\b|textEncoding\s+required|alreadyVerified\s+is\s+(?:false|true))\b/i;

    const bannerMatch = resultBannerRe.exec(raw) ?? resultBannerRe.exec(text);
    const narrationMatches = [...text.matchAll(probeNarrationRe)];
    const obsMatch = probeObservationRe.exec(text);

    if (
      bannerMatch ||
      (narrationMatches.length >= 2 && (obsMatch || narrationMatches.length >= 3))
    ) {
      hasOperationalClaims = true;
      const anchor = bannerMatch ?? obsMatch ?? narrationMatches[0]!;
      unsupportedClaims.push({
        category: "ungrounded_execution_report",
        matchedExcerpt: excerptAround(bannerMatch ? raw : text, anchor),
        reason:
          "Response presents multi-step probing, live test observations, or an execution result banner, but zero tools were executed in this turn.",
      });
    }
  }

  if (unsupportedClaims.length === 0) {
    return {
      ok: true,
      hasOperationalClaims,
      verifiedCategories,
      unsupportedClaims: [],
      recommendedCompletionStatus: "COMPLETED",
      challengePrompt: null,
      disclosureNotice: null,
    };
  }

  const issueLines = unsupportedClaims.map(
    (u, idx) => `${idx + 1}. [${u.category}] ${u.reason} (excerpt: "${u.matchedExcerpt}")`,
  );

  const challengePrompt =
    "EVIDENCE INTEGRITY CHECK FAILED: Your previous response contains operational or empirical claims " +
    "that are NOT backed by actual executed tool results in this execution's evidence ledger:\n" +
    issueLines.join("\n") +
    "\n\nREQUIRED ACTION:\n" +
    "- Do NOT fabricate tool outputs, GitHub search results, HTTP status codes, terminal logs, or process kills.\n" +
    "- Either invoke the REAL tools now to gather genuine evidence, OR explicitly retract/label every unverified statement as UNVERIFIED / NOT EXECUTED.\n" +
    "- Distinguish clearly between: hypotheses, tool calls attempted, verified evidence collected, and unavailable/blocked checks.";

  const disclosureNotice =
    "\n\n---\n" +
    "**Evidence Integrity Notice (Unverified Claims Detected):** " +
    "The runtime evidence ledger did not find backing tool execution records for the following claim(s): " +
    unsupportedClaims.map((u) => `${u.category.replace(/_/g, " ")} (${u.reason})`).join("; ") +
    ". Treat unbacked operational claims above as unverified until confirmed by real tool execution.";

  return {
    ok: false,
    hasOperationalClaims: true,
    verifiedCategories,
    unsupportedClaims,
    recommendedCompletionStatus: registry.getToolCount() > 0 ? "PARTIALLY_COMPLETED" : "UNVERIFIED",
    challengePrompt,
    disclosureNotice,
  };
}

/**
 * Detect first-person live action narration ("Let me test that...",
 * "Testing with full browser headers...") emitted without any tool calls.
 * Ignores conversational meta-narration ("Let me explain / summarize").
 */
export function isNarratedActionWithoutTools(assistantText: string): boolean {
  const raw = (assistantText ?? "").trim();
  if (!raw || raw.length > 900) return false;
  const cleaned = stripHypotheticalSentences(raw);
  if (!cleaned) return false;
  const actionNarrationRe =
    /\b(?:let\s+me\s+(?:test|check|probe|pull|capture|record|verify|inspect|run|fetch|curl|query|execute|scan)\b|re-?establishing\s+state\b|testing\s+with\b|confirming\s+egress\b)/i;
  return actionNarrationRe.test(cleaned);
}
