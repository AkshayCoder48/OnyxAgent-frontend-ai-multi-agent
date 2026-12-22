"use client";

/**
 * VERIFY_EVIDENCE tool (PRD §6.5/§6.6) — the evidence ledger's shell:
 * record a completion claim, attach a REAL verification result, and build
 * the evidence-based completion report before finishing any task. The
 * verdict distinguishes verified / unverified / contradicted claims.
 */

import { registerTool } from "./registry";
import { chatSandboxForCtx } from "@/lib/e2b/sandbox-rotation";
import {
  recordClaim,
  markVerified,
  buildCompletionReport,
  resetLedger,
  VERIFICATION_METHODS,
  type ClaimType,
  type VerificationStatus,
} from "@/lib/evidence/evidence-ledger";

const DESCRIPTION = `Evidence-based completion (PRD §6.5–§6.6). Actions: "claim" (record a completion claim: file_created, build_succeeded, tests_passed, website_working, snapshot_saved, deployment_verified, skill_executed…), "verify" (attach the OBSERVED verification result for a claim — e.g. the real exit code, the file listing, the fetched status; unverified claims are never presented as done), "verify_file" (VERIFIES a file_created/file_modified claim by actually listing/reading the file in the workspace), "report" (the completion report: verified/unverified/contradicted claims + verdict), "reset". Call "report" before declaring ANY task complete.`;

interface EvidenceArgs {
  action: "claim" | "verify" | "verify_file" | "report" | "reset";
  claim_type?: ClaimType;
  subject?: string;
  claim?: string;
  claim_id?: string;
  status?: VerificationStatus;
  method?: string;
  result?: string;
  path?: string;
  expected_content?: string;
}

export function registerVerifyEvidenceTool(): void {
  registerTool(
    "verify_evidence",
    DESCRIPTION,
    {
      type: "object",
      properties: {
        action: { type: "string", enum: ["claim", "verify", "verify_file", "report", "reset"], description: "Evidence operation." },
        claim_type: { type: "string", enum: Object.keys(VERIFICATION_METHODS), description: "claim: the claim type." },
        subject: { type: "string", description: "claim: what the claim is about (file path, package name, URL…)." },
        claim: { type: "string", description: "claim: the completion statement being made." },
        claim_id: { type: "string", description: "verify: the claim id to attach a result to." },
        status: { type: "string", enum: ["verified", "unverified", "contradicted"], description: "verify: the OBSERVED status." },
        method: { type: "string", description: "verify: how it was checked (the concrete method)." },
        result: { type: "string", description: "verify: the observed evidence (exit code, listing, status…)." },
        path: { type: "string", description: "verify_file: workspace path to verify." },
        expected_content: { type: "string", description: "verify_file: substring expected in the file (optional)." },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async (args, ctx) => {
      const a = args as unknown as EvidenceArgs;
      const turnId = ctx.conversationId ?? "adhoc";
      switch (a.action) {
        case "claim": {
          if (!a.claim_type || !a.claim) return { error: "claim requires `claim_type` and `claim`" };
          const claim = recordClaim(turnId, {
            type: a.claim_type,
            subject: a.subject ?? "",
            claim: a.claim,
            method: VERIFICATION_METHODS[a.claim_type],
            result: "",
          });
          return {
            success: true,
            output: {
              claim,
              note: `Claim recorded as UNVERIFIED. Verify it with action "verify" (or "verify_file") before presenting it as done.`,
            },
          };
        }
        case "verify": {
          if (!a.claim_id) return { error: "verify requires `claim_id`" };
          const status = a.status ?? "verified";
          if (status === "verified" && !a.result) {
            return { error: "marking a claim VERIFIED requires `result` — the observed evidence" };
          }
          const claim = markVerified(turnId, a.claim_id, status, a.method ?? "", a.result ?? "");
          if (!claim) return { error: `unknown claim: ${a.claim_id}` };
          return { success: true, output: { claim } };
        }
        case "verify_file": {
          if (!a.path) return { error: "verify_file requires `path`" };
          const sbx = await chatSandboxForCtx(ctx);
          if (!sbx) return { error: "sandbox not available" };
          const res = await sbx.client.runPython(
            `import os\np = "/home/user/" + ${JSON.stringify(a.path.replace(/^\/+/, "").replace(/^home\/user\//, ""))}\nif not os.path.exists(p):\n    print("MISSING")\nelse:\n    sz = os.path.getsize(p)\n    data = open(p, encoding="utf-8", errors="replace").read(200000) if sz < 200000 else ""\n    print("EXISTS", sz)`,
            { timeout: 30 },
          );
          const exists = res.exit_code === 0 && res.stdout.startsWith("EXISTS");
          const claimType: ClaimType = "file_created";
          const claim = recordClaim(turnId, {
            type: claimType,
            subject: a.path,
            claim: `file ${a.path} exists in the workspace`,
            method: "os.path.exists + getsize in the sandbox",
            result: exists ? res.stdout.trim() : res.stdout.trim() || "missing",
            status: exists ? "verified" : "contradicted",
          });
          if (exists && a.expected_content) {
            const read = await sbx.client.runPython(
              `p = "/home/user/" + ${JSON.stringify(a.path.replace(/^\/+/, "").replace(/^home\/user\//, ""))}\ntry:\n    data = open(p, encoding="utf-8", errors="replace").read(500000)\n    print("CONTAINS" if ${JSON.stringify(a.expected_content)} in data else "ABSENT")\nexcept Exception as e:\n    print("ERROR", e)`,
              { timeout: 30 },
            );
            const contains = read.stdout.startsWith("CONTAINS");
            markVerified(
              turnId,
              claim.id,
              contains ? "verified" : "contradicted",
              "read the file and searched for the expected content",
              read.stdout.trim(),
            );
          }
          return { success: claim.status === "verified", output: { claim } };
        }
        case "report": {
          const report = buildCompletionReport(turnId);
          return {
            success: report.verdict !== "unsupported",
            output: {
              completion_report: report,
              note:
                report.verdict === "evidence_backed"
                  ? "Every claim is backed by evidence — you may state completion."
                  : "Adjust your completion statement to match the evidence exactly.",
            },
          };
        }
        case "reset": {
          resetLedger(turnId);
          return { success: true, output: { reset: true } };
        }
        default:
          return { error: `unknown action: ${String(a.action)}` };
      }
    },
    false,
    "general",
  );
}

registerVerifyEvidenceTool();
