/**
 * Auth suite (PRD §13) — both trust levels plus the viewer-token lane:
 *  · bearer presentation of the shared secret (accept / reject / scheme)
 *  · HMAC app requests: roundtrip, tamper, replay window
 *  · job-scoped viewer tokens: mint/verify, wrong job, wrong audience,
 *    expiry
 */
import { describe, expect, it } from "vitest";
import {
  mintViewerToken,
  signAppRequest,
  verifyAppRequest,
  verifyBearerToken,
  verifyViewerToken,
} from "../src/server/auth.js";

const SECRET = "s3cret-shared";

describe("bearer auth (local streaming proxy model)", () => {
  it("accepts the shared secret as a Bearer token", () => {
    expect(verifyBearerToken(`Bearer ${SECRET}`, SECRET)).toBe(true);
  });

  it("rejects a wrong token, a wrong scheme and a missing header", () => {
    expect(verifyBearerToken("Bearer nope", SECRET)).toBe(false);
    expect(verifyBearerToken(`Basic ${SECRET}`, SECRET)).toBe(false);
    expect(verifyBearerToken(undefined, SECRET)).toBe(false);
    expect(verifyBearerToken("", SECRET)).toBe(false);
  });

  it("handles array headers (node http quirk)", () => {
    expect(verifyBearerToken([`Bearer ${SECRET}`], SECRET)).toBe(true);
    expect(verifyBearerToken(["Bearer nope"], SECRET)).toBe(false);
  });
});

describe("HMAC app auth (server-to-server)", () => {
  it("roundtrips a signed request", () => {
    const body = JSON.stringify({ a: 1 });
    const ts = Date.now();
    const sig = signAppRequest(SECRET, "POST", "/oar/jobs", body, ts);
    expect(
      verifyAppRequest({ secret: SECRET, method: "POST", path: "/oar/jobs", rawBody: body, timestamp: ts, signature: sig }),
    ).toBe(true);
  });

  it("rejects a tampered body (signature no longer matches)", () => {
    const ts = Date.now();
    const sig = signAppRequest(SECRET, "POST", "/oar/jobs", '{"a":1}', ts);
    expect(
      verifyAppRequest({ secret: SECRET, method: "POST", path: "/oar/jobs", rawBody: '{"a":2}', timestamp: ts, signature: sig }),
    ).toBe(false);
  });

  it("rejects timestamps outside the ±5 min replay window", () => {
    const body = "{}";
    const stale = Date.now() - 6 * 60_000;
    const sig = signAppRequest(SECRET, "POST", "/oar/jobs", body, stale);
    expect(
      verifyAppRequest({ secret: SECRET, method: "POST", path: "/oar/jobs", rawBody: body, timestamp: stale, signature: sig }),
    ).toBe(false);
  });
});

describe("viewer tokens (job-scoped browser SSE auth)", () => {
  it("mints and verifies for the right job + audience", () => {
    const token = mintViewerToken(SECRET, { userId: "u1", jobId: "job_1", aud: "sse", exp: Date.now() + 60_000 });
    const res = verifyViewerToken(SECRET, token, { jobId: "job_1", aud: "sse" });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.claims.userId).toBe("u1");
      expect(res.claims.jobId).toBe("job_1");
    }
  });

  it("a viewer token for job A does not authorize job B", () => {
    const token = mintViewerToken(SECRET, { userId: "u1", jobId: "job_A", aud: "sse", exp: Date.now() + 60_000 });
    const res = verifyViewerToken(SECRET, token, { jobId: "job_B", aud: "sse" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("job mismatch");
  });

  it("rejects the wrong audience and expired tokens", () => {
    const sseToken = mintViewerToken(SECRET, { userId: "u1", jobId: "job_1", aud: "sse", exp: Date.now() + 60_000 });
    expect(verifyViewerToken(SECRET, sseToken, { jobId: "job_1", aud: "job-read" }).ok).toBe(false);

    const expired = mintViewerToken(SECRET, { userId: "u1", jobId: "job_1", aud: "sse", exp: Date.now() - 1 });
    const res = verifyViewerToken(SECRET, expired, { jobId: "job_1", aud: "sse" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("token expired");
  });

  it("rejects garbage and foreign-signature tokens", () => {
    expect(verifyViewerToken(SECRET, "not-a-token", { jobId: "job_1", aud: "sse" }).ok).toBe(false);
    const forged = mintViewerToken("other-secret", { userId: "u1", jobId: "job_1", aud: "sse", exp: Date.now() + 60_000 });
    expect(verifyViewerToken(SECRET, forged, { jobId: "job_1", aud: "sse" }).ok).toBe(false);
  });
});
