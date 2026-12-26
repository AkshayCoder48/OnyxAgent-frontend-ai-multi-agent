/**
 * Worker AUTO-UPGRADE tests (2026-12-26 follow-up: "1-minute answers +
 * no tools other than file tools in background jobs").
 *
 * The root cause was a STALE deployed Worker: the app never updated it
 * after initial setup, so streaming/tool fixes never reached it. These
 * tests pin the upgrade decision matrix:
 *   - fresh build → no-op (and cached for 10 min)
 *   - stale + full record + E2B key → auto-redeploy via the Settings flow
 *   - stale + missing record or key → flag only, never block the job
 *   - unreachable worker → no-op (the submit surfaces real errors)
 *   - concurrent stale submits share ONE redeploy
 *   - redeploy failure → proceeds flagged, not thrown
 *   - incomplete client records are rejected before any redeploy
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  ensureWorkerCurrent,
  workerRecordFromBody,
  expectedWorkerBuildId,
} from "./worker-auto-upgrade";

const USER = "u-upgrade-test";
const WORKER = { workerUrl: "https://w.example.workers.dev", workerAuthSecret: "s3cret" };
const RECORD = {
  accountId: "acc",
  apiToken: "tok",
  workerAuthSecret: "s3cret",
  workerName: "onyx-agent",
  workerUrl: "https://w.example.workers.dev",
  kvNamespaceId: "kv1",
  queueName: "q",
} as Record<string, unknown>;

function makeFetch(buildId: string | undefined) {
  return vi.fn(async () => ({
    ok: true,
    buildId,
  }));
}

describe("ensureWorkerCurrent", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllEnvs();
  });

  it("no-ops when the deployed build matches the app's bundle", async () => {
    const expected = expectedWorkerBuildId();
    const health = makeFetch(expected);
    const out = await ensureWorkerCurrent({
      userId: USER,
      worker: WORKER,
      record: RECORD as never,
      e2bApiKey: "key",
      healthFetch: health as never,
    });
    expect(out.upgraded).toBe(false);
    expect(out.needsUpgrade).toBe(false);
    expect(out.buildId).toBe(expected);
  });

  it("auto-redeploys a stale Worker when the full record + E2B key are present", async () => {
    const expected = expectedWorkerBuildId();
    // First health read = stale, second (post-redeploy verify) = fresh.
    const health = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, buildId: "ancient-build" })
      .mockResolvedValueOnce({ ok: true, buildId: expected });
    const redeploy = vi.fn(async () => ({ ok: true }));
    const out = await ensureWorkerCurrent({
      userId: USER + "-stale",
      worker: WORKER,
      record: RECORD as never,
      e2bApiKey: "e2b-key",
      healthFetch: health as never,
      redeploy: redeploy as never,
    });
    expect(out.upgraded).toBe(true);
    expect(out.needsUpgrade).toBe(false);
    expect(redeploy).toHaveBeenCalledTimes(1);
    // The Settings redeploy semantics: secret NOT rotated, key passed.
    expect(redeploy).toHaveBeenCalledWith(RECORD, "e2b-key");
  });

  it("flags without upgrading when the record or the E2B key is missing", async () => {
    const noRecord = await ensureWorkerCurrent({
      userId: USER + "-nr",
      worker: WORKER,
      record: null,
      e2bApiKey: "key",
      healthFetch: makeFetch("ancient-build") as never,
    });
    expect(noRecord.upgraded).toBe(false);
    expect(noRecord.needsUpgrade).toBe(true);

    const noKey = await ensureWorkerCurrent({
      userId: USER + "-nk",
      worker: WORKER,
      record: RECORD as never,
      e2bApiKey: null,
      healthFetch: makeFetch("ancient-build") as never,
    });
    expect(noKey.upgraded).toBe(false);
    expect(noKey.needsUpgrade).toBe(true);
  });

  it("no-ops when the Worker is unreachable — the submit itself surfaces transport errors", async () => {
    const out = await ensureWorkerCurrent({
      userId: USER + "-dead",
      worker: WORKER,
      record: RECORD as never,
      e2bApiKey: "key",
      healthFetch: vi.fn(async () => ({ ok: false })) as never,
    });
    expect(out.upgraded).toBe(false);
    expect(out.needsUpgrade).toBe(false);
  });

  it("proceeds flagged (never throws) when the redeploy fails to verify", async () => {
    const expected = expectedWorkerBuildId();
    const health = vi.fn(async () => ({ ok: true, buildId: "still-ancient" }));
    const redeploy = vi.fn(async () => ({ ok: false, error: "upload rejected" }));
    const out = await ensureWorkerCurrent({
      userId: USER + "-fail",
      worker: WORKER,
      record: RECORD as never,
      e2bApiKey: "e2b-key",
      healthFetch: health as never,
      redeploy: redeploy as never,
    });
    expect(out.upgraded).toBe(false);
    expect(out.needsUpgrade).toBe(true);
    expect(out.error).toBeTruthy();
  });

  it("shares ONE in-flight redeploy across concurrent submits", async () => {
    const expected = expectedWorkerBuildId();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let healthCalls = 0;
    const health = vi.fn(async () => {
      healthCalls += 1;
      // Stale on the first call (the worker is ancient), fresh after the
      // shared redeploy completes.
      return healthCalls <= 2 ? { ok: true, buildId: "ancient" } : { ok: true, buildId: expected };
    });
    const redeploy = vi.fn(async () => {
      await gate; // hold the first redeploy until both submits are pending
      return { ok: true };
    });
    const first = ensureWorkerCurrent({
      userId: USER + "-race",
      worker: WORKER,
      record: RECORD as never,
      e2bApiKey: "key",
      healthFetch: health as never,
      redeploy: redeploy as never,
    });
    const second = ensureWorkerCurrent({
      userId: USER + "-race",
      worker: WORKER,
      record: RECORD as never,
      e2bApiKey: "key",
      healthFetch: health as never,
      redeploy: redeploy as never,
    });
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(redeploy).toHaveBeenCalledTimes(1);
    expect(a.upgraded || b.upgraded).toBe(true);
  });
});

describe("workerRecordFromBody", () => {
  it("accepts a complete record and rejects partial ones", () => {
    expect(workerRecordFromBody(RECORD)).not.toBeNull();
    expect(workerRecordFromBody({ ...RECORD, apiToken: "" })).toBeNull();
    expect(workerRecordFromBody({ ...RECORD, queueName: undefined })).toBeNull();
    expect(workerRecordFromBody(null)).toBeNull();
    expect(workerRecordFromBody("not-an-object")).toBeNull();
  });
});
