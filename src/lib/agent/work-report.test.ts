/**
 * workReportPathFor — the per-conversation work report path scheme (user
 * directive 2026-12-20: "the work report should be chat wise too, not a
 * same one visible in all" — every chat owns its OWN report file under
 * reports/, never the shared legacy root WORKREPORT.md).
 */
import { describe, expect, it } from "vitest";
import { LEGACY_WORK_REPORT_PATH, workReportPathFor } from "./work-report";

describe("workReportPathFor", () => {
  it("scopes the report file to the conversation id", () => {
    expect(workReportPathFor("c-123")).toBe("reports/c-123.md");
    expect(workReportPathFor("00000000-0000-0000-0000-000000000001")).toBe(
      "reports/00000000-0000-0000-0000-000000000001.md",
    );
  });

  it("different conversations get DIFFERENT files (never one shared report)", () => {
    expect(workReportPathFor("chat-a")).not.toBe(workReportPathFor("chat-b"));
  });

  it("null/blank conversation ids fall back to the shared default file", () => {
    expect(workReportPathFor(null)).toBe("reports/default.md");
    expect(workReportPathFor(undefined as unknown as null)).toBe("reports/default.md");
    expect(workReportPathFor("   ")).toBe("reports/default.md");
  });

  it("the legacy root path stays fixed (fallback reads depend on it)", () => {
    expect(LEGACY_WORK_REPORT_PATH).toBe("WORKREPORT.md");
    // The new scheme never collides with the legacy root file.
    expect(workReportPathFor("WORKREPORT")).toBe("reports/WORKREPORT.md");
  });
});
