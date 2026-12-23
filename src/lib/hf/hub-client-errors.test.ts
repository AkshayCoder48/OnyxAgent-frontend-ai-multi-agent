// @vitest-environment node
/**
 * STRUCTURED Hub error parsing tests (PRD "Fix Hugging Face Snapshot Push
 * Failures and Incorrect AI Diagnosis", 2026-12-23 §5).
 *
 * The reported failure mode: the AI received a flattened "HTTP 400" and
 * invented "a pre-existing binary blob isn't accepted under the non-XET
 * push path — a platform-side constraint". These tests pin the parser that
 * guarantees every 400 carries the ACTUAL response: status, error body,
 * errorType, the rejected object/path, and the upload stage.
 */
import { describe, expect, it } from "vitest";
import {
  HfCommitError,
  parseHfErrorBody,
  describeHfCommitError,
} from "./hub-client";

const REPORTED_400_BODY = JSON.stringify({
  error:
    "Entry 'blobs/37/37f672a7a57a0a5b9f3a/part-0' is too large to be stored in Git. Use LFS or reduce the file size.",
  errorType: "TooLargeEntryError",
});

describe("parseHfErrorBody", () => {
  it("parses a JSON Hub error body (error + errorType + Entry path)", () => {
    const out = parseHfErrorBody(REPORTED_400_BODY, 400);
    expect(out.hubError).toContain("blobs/37/37f672a7a57a0a5b9f3a/part-0");
    expect(out.errorType).toBe("TooLargeEntryError");
    expect(out.rejectedPath).toBe("blobs/37/37f672a7a57a0a5b9f3a/part-0");
    expect(out.rawBody).toContain("TooLargeEntryError");
  });

  it("parses an NDJSON error body (first parseable line)", () => {
    const ndjson = [
      JSON.stringify({ error: { message: "nested message" } }),
      JSON.stringify({ errorType: "CommitError" }),
    ].join("\n");
    const out = parseHfErrorBody(ndjson, 400);
    expect(out.errorType).toBe("CommitError");
  });

  it("extracts the Entry path from a plain-text body when JSON parsing fails", () => {
    const out = parseHfErrorBody("Entry 'snapshots/s1/blobs/ab/abcdef/part-2' invalid.", 400);
    expect(out.rejectedPath).toBe("snapshots/s1/blobs/ab/abcdef/part-2");
    expect(out.rawBody).toContain("Entry 'snapshots/s1/blobs/ab/abcdef/part-2'");
  });

  it("empty body → only rawBody(undefined) — nothing invented", () => {
    const out = parseHfErrorBody("", 502);
    expect(out.hubError).toBeUndefined();
    expect(out.errorType).toBeUndefined();
    expect(out.rejectedPath).toBeUndefined();
    expect(out.rawBody).toBeUndefined();
  });

  it("truncates very long bodies (evidence, bounded)", () => {
    const out = parseHfErrorBody("x".repeat(5000), 400);
    expect((out.rawBody ?? "").length).toBeLessThanOrEqual(2049);
  });
});

describe("HfCommitError + describeHfCommitError", () => {
  it("carries the structured fields and renders them ALL in the one-liner", () => {
    const parsed = parseHfErrorBody(REPORTED_400_BODY, 400);
    const err = new HfCommitError("Commit failed (HTTP 400)", 400, {
      ...parsed,
      stage: "commit",
    });
    expect(err).toBeInstanceOf(HfCommitError);
    expect(err.status).toBe(400);
    expect(err.stage).toBe("commit");
    const line = describeHfCommitError(err);
    expect(line).toContain("HTTP 400");
    expect(line).toContain("commit failure");
    expect(line).toContain("errorType=TooLargeEntryError");
    expect(line).toContain("rejected=blobs/37/37f672a7a57a0a5b9f3a/part-0");
    expect(line).toContain("too large to be stored in Git");
  });

  it("a preupload-stage failure is distinguishable from a commit-stage one", () => {
    const err = new HfCommitError("Preupload probe failed (400)", 400, {
      hubError: "repo validation failed",
      stage: "preupload",
    });
    expect(describeHfCommitError(err)).toContain("preupload failure");
  });
});
