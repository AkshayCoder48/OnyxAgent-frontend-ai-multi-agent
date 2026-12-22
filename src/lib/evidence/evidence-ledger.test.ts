import { describe, expect, it } from "vitest";
import {
  recordClaim,
  markVerified,
  buildCompletionReport,
  latestClaimOfType,
  resetLedger,
  VERIFICATION_METHODS,
} from "./evidence-ledger";

const TURN = "evidence-test-turn";

describe("evidence ledger (PRD §6.5/§6.6)", () => {
  it("claims start UNVERIFIED — narrative is not evidence", () => {
    resetLedger(TURN);
    const claim = recordClaim(TURN, {
      type: "build_succeeded",
      subject: "the app",
      claim: "the build passes",
      method: VERIFICATION_METHODS.build_succeeded,
      result: "",
    });
    expect(claim.status).toBe("unverified");
    const report = buildCompletionReport(TURN);
    expect(report.verdict).toBe("partially_backed");
    expect(report.summary).toContain("UNVERIFIED");
  });

  it("verified claims make an evidence-backed report", () => {
    resetLedger(TURN);
    const a = recordClaim(TURN, { type: "file_created", subject: "src/app.tsx", claim: "created app.tsx", method: "m", result: "" });
    markVerified(TURN, a.id, "verified", "os.path.exists in sandbox", "EXISTS 1204");
    const report = buildCompletionReport(TURN);
    expect(report.verdict).toBe("evidence_backed");
    expect(report.verified).toBe(1);
  });

  it("contradicted claims make the completion statement false as written", () => {
    resetLedger(TURN);
    const a = recordClaim(TURN, { type: "file_created", subject: "gone.ts", claim: "created gone.ts", method: "m", result: "" });
    markVerified(TURN, a.id, "contradicted", "os.path.exists", "MISSING");
    const report = buildCompletionReport(TURN);
    expect(report.verdict).toBe("unsupported");
    expect(report.summary).toContain("CONTRADICTED");
  });

  it("no claims at all = nothing can be claimed done", () => {
    resetLedger(TURN);
    const report = buildCompletionReport(TURN);
    expect(report.verdict).toBe("unsupported");
    expect(report.summary).toContain("No completion claims");
  });

  it("finds the latest claim of a type + every claim type names its method", () => {
    resetLedger(TURN);
    recordClaim(TURN, { type: "tests_passed", subject: "suite", claim: "tests pass", method: "m", result: "" });
    recordClaim(TURN, { type: "tests_passed", subject: "suite", claim: "tests pass again", method: "m", result: "" });
    expect(latestClaimOfType(TURN, "tests_passed")!.claim).toContain("again");
    for (const method of Object.values(VERIFICATION_METHODS)) {
      expect(method.length).toBeGreaterThan(5);
    }
  });
});
