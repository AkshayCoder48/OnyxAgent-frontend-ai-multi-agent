/**
 * EVIDENCE AND VERIFICATION LAYER (PRD §6.5 + §6.6) — every important
 * completion claim must carry evidence. The ledger records claims +
 * their verification, and the completion report distinguishes
 * verified / unverified / contradicted claims. Nothing is ever marked
 * verified from narrative alone: each verification method names HOW the
 * fact was checked (file listing, observed exit status, snapshot hash…).
 */

export type ClaimType =
  | "file_created" | "file_modified" | "package_installed"
  | "build_succeeded" | "tests_passed" | "website_working"
  | "snapshot_saved" | "deployment_verified" | "skill_executed"
  | "visual_verified" | "browser_tested" | "other";

export type VerificationStatus = "verified" | "unverified" | "contradicted";

export interface EvidenceClaim {
  id: string;
  type: ClaimType;
  subject: string;
  claim: string;
  method: string;
  result: string;
  status: VerificationStatus;
  at: string;
}

export interface CompletionReport {
  generatedAt: string;
  total: number;
  verified: number;
  unverified: number;
  contradicted: number;
  claims: EvidenceClaim[];
  verdict: "evidence_backed" | "partially_backed" | "unsupported";
  summary: string;
}

/** Per-turn ledger (module-level; the tool shell reads/writes it). */
const ledgers = new Map<string, EvidenceClaim[]>();

function ledgerOf(turnId: string): EvidenceClaim[] {
  let l = ledgers.get(turnId);
  if (!l) {
    l = [];
    ledgers.set(turnId, l);
  }
  return l;
}

export function recordClaim(
  turnId: string,
  input: { type: ClaimType; subject: string; claim: string; method: string; result: string; status?: VerificationStatus },
): EvidenceClaim {
  const ledger = ledgerOf(turnId);
  const claim: EvidenceClaim = {
    id: `claim_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    type: input.type,
    subject: input.subject,
    claim: input.claim,
    method: input.method,
    result: input.result,
    status: input.status ?? "unverified",
    at: new Date().toISOString(),
  };
  ledger.push(claim);
  return claim;
}

export function markVerified(
  turnId: string,
  claimId: string,
  status: VerificationStatus,
  method: string,
  result: string,
): EvidenceClaim | undefined {
  const ledger = ledgerOf(turnId);
  const claim = ledger.find((c) => c.id === claimId);
  if (!claim) return undefined;
  claim.status = status;
  claim.method = method;
  claim.result = result;
  return claim;
}

/** Find the latest claim of a type for ad-hoc verification results. */
export function latestClaimOfType(turnId: string, type: ClaimType): EvidenceClaim | undefined {
  const ledger = ledgerOf(turnId);
  for (let i = ledger.length - 1; i >= 0; i--) {
    if (ledger[i]!.type === type) return ledger[i]!;
  }
  return undefined;
}

export function buildCompletionReport(turnId: string): CompletionReport {
  const claims = ledgerOf(turnId);
  const verified = claims.filter((c) => c.status === "verified");
  const unverified = claims.filter((c) => c.status === "unverified");
  const contradicted = claims.filter((c) => c.status === "contradicted");
  const verdict: CompletionReport["verdict"] =
    contradicted.length > 0
      ? "unsupported"
      : claims.length === 0
        ? "unsupported"
        : unverified.length === 0 && verified.length > 0
          ? "evidence_backed"
          : "partially_backed";
  const summary =
    claims.length === 0
      ? "No completion claims were recorded — nothing can be claimed as done."
      : verdict === "evidence_backed"
        ? `All ${verified.length} recorded claim(s) are evidence-verified.`
        : verdict === "partially_backed"
          ? `${verified.length}/${claims.length} claim(s) verified; ${unverified.length} UNVERIFIED — do not present them as done.`
          : `${contradicted.length} claim(s) are CONTRADICTED by evidence — the completion statement is false as written.`;
  return {
    generatedAt: new Date().toISOString(),
    total: claims.length,
    verified: verified.length,
    unverified: unverified.length,
    contradicted: contradicted.length,
    claims,
    verdict,
    summary,
  };
}

export function resetLedger(turnId: string): void {
  ledgers.delete(turnId);
}

/** The verification METHODS the layer understands — each is executed by a
 * real check (never narrative), driven from the verify_evidence tool. */
export const VERIFICATION_METHODS: Readonly<Record<ClaimType, string>> = {
  file_created: "list/read the file in the workspace (list_folder/read_file)",
  file_modified: "read the file and confirm the change is present",
  package_installed: "inspect package state (package.json / pip list) — not just that a command ran",
  build_succeeded: "the build command's OBSERVED exit code 0",
  tests_passed: "the test runner's OBSERVED passing/failed counts",
  website_working: "opened in a browser and key states verified (use_browser/browser_intelligence)",
  snapshot_saved: "snapshot integrity verified by re-hashing stored files",
  deployment_verified: "the deployed URL fetched with HTTP 200 + key flows checked",
  skill_executed: "the skill's workflow actually ran + its output verified (skill_intelligence record)",
  visual_verified: "documented pixel comparison ran (visual_intelligence compare)",
  browser_tested: "browser session executed the workflow steps with observed results",
  other: "name the concrete check performed",
};
