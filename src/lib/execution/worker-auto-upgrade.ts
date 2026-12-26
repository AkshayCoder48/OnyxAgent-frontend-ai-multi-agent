/**
 * WORKER AUTO-UPGRADE (2026-12-26 follow-up — "1 min answers + no tools
 * other than file tools in background jobs").
 *
 * The measured root cause of BOTH reports: the user's deployed Cloudflare
 * Worker was still running a bundle from BEFORE the streaming + full-tool
 * builds. The app deploys the Worker once at setup and then never updates
 * it — every later fix shipped in `cloudflare/dist/worker-bundle.js` sat on
 * the app server unused while the user's Worker served the original code:
 * non-streaming model calls (a full generation arriving as one batch),
 * the old KV-cache visibility latency, and the file-tools-only tool set.
 *
 * This module closes that gap permanently: every background job submit
 * first compares the deployed Worker's buildId (GET /health) with the
 * bundle the app itself carries. On mismatch the Worker is REDEPLOYED
 * automatically (the exact Settings → Redeploy flow, same bindings and
 * secrets — `rotateWorkerSecret: false` so the client's stored context
 * stays valid), then the job is submitted to the fresh code.
 *
 * Guarantees:
 *   - Never blocks or fails the job: an upgrade failure proceeds on the
 *     stale Worker and only flags the response.
 *   - Fresh checks are cached 10 min per user; concurrent submits share
 *     one in-flight redeploy.
 *   - No upgrade without the full deployment record + E2B key (the
 *     redeploy re-sends every binding — a missing key would strip the
 *     Worker's E2B secret).
 */
import { readBuiltWorkerBundle } from "@/lib/cloudflare/worker-deployer";
import {
  parseDeploymentRecord,
  redeployUserWorker,
  type CloudflareDeploymentRecord,
} from "@/lib/cloudflare";

/** Module-cached expected build — the bundle file does not change within
 * a running app instance; reading it once avoids per-submit disk I/O. */
let expectedBuildIdCache: { buildId: string } | null = null;

export function expectedWorkerBuildId(): string {
  if (!expectedBuildIdCache) {
    try {
      expectedBuildIdCache = { buildId: readBuiltWorkerBundle().buildId };
    } catch {
      expectedBuildIdCache = { buildId: "" };
    }
  }
  return expectedBuildIdCache.buildId;
}

/** Freshly-verified workers per user (10 min TTL — the check adds one
 * HTTP round-trip to every submit, so repeat submits skip it). */
const freshUntil = new Map<string, number>();
const FRESH_TTL_MS = 10 * 60 * 1000;

/** One shared redeploy per user — concurrent submits never race a
 * double upload. */
const inflightUpgrade = new Map<string, Promise<void>>();

export interface WorkerUpgradeOutcome {
  /** The Worker was stale and the auto-redeploy completed successfully. */
  upgraded: boolean;
  /** The Worker is stale but could NOT be auto-upgraded (missing record /
   * E2B key, or the redeploy failed). The job still proceeds on the old
   * code; the client can surface "Redeploy Worker" guidance. */
  needsUpgrade: boolean;
  buildId?: string;
  error?: string;
}

export interface WorkerUpgradeInputs {
  userId: string;
  worker: { workerUrl: string; workerAuthSecret: string } | null;
  /** The FULL browser-vault deployment record (CF token + account +
   * namespace/queue ids) — sent by the client on exec_create. */
  record: CloudflareDeploymentRecord | null;
  /** The E2B key rides with every job (cfg.e2b_api_key). */
  e2bApiKey: string | null | undefined;
  /** Test seam: fixed health fetch. */
  healthFetch?: (url: string, secret: string) => Promise<{ ok: boolean; buildId?: string }>;
  /** Test seam: fixed redeploy. */
  redeploy?: (record: CloudflareDeploymentRecord, e2bApiKey: string) => Promise<{ ok: boolean; error?: string }>;
}

async function defaultHealthFetch(
  url: string,
  secret: string,
): Promise<{ ok: boolean; buildId?: string }> {
  try {
    const res = await fetch(`${url.replace(/\/+$/, "")}/health`, {
      headers: { authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return { ok: false };
    const body = (await res.json()) as { buildId?: string };
    return { ok: true, buildId: body.buildId };
  } catch {
    return { ok: false };
  }
}

export async function ensureWorkerCurrent(
  inputs: WorkerUpgradeInputs,
): Promise<WorkerUpgradeOutcome> {
  const expected = expectedWorkerBuildId();
  if (!expected || !inputs.worker?.workerUrl) {
    return { upgraded: false, needsUpgrade: false };
  }

  const cached = freshUntil.get(inputs.userId);
  if (cached && cached > Date.now()) {
    return { upgraded: false, needsUpgrade: false };
  }

  const healthFetch = inputs.healthFetch ?? defaultHealthFetch;
  const health = await healthFetch(inputs.worker.workerUrl, inputs.worker.workerAuthSecret);
  // Unreachable Worker / no buildId reported: don't guess — the submit
  // itself will surface any real transport problem.
  if (!health.ok || !health.buildId) {
    return { upgraded: false, needsUpgrade: false, buildId: health.buildId };
  }
  if (health.buildId === expected) {
    freshUntil.set(inputs.userId, Date.now() + FRESH_TTL_MS);
    return { upgraded: false, needsUpgrade: false, buildId: health.buildId };
  }

  // STALE. Auto-upgrade needs the full record + the E2B key — a redeploy
  // without the key would strip the Worker's E2B secret (secrets can't be
  // read back from Cloudflare), and without the record the app has no
  // CF credentials to upload with. The Settings redeploy flow is the
  // manual fallback.
  if (!inputs.record || !inputs.e2bApiKey?.trim()) {
    return { upgraded: false, needsUpgrade: true, buildId: health.buildId };
  }

  const existing = inflightUpgrade.get(inputs.userId);
  if (existing) {
    await existing;
    const recheck = await healthFetch(inputs.worker.workerUrl, inputs.worker.workerAuthSecret);
    if (recheck.ok && recheck.buildId === expected) {
      freshUntil.set(inputs.userId, Date.now() + FRESH_TTL_MS);
      return { upgraded: true, needsUpgrade: false, buildId: recheck.buildId };
    }
    return { upgraded: false, needsUpgrade: true, buildId: recheck.buildId };
  }

  const run = (async () => {
    const redeployFn =
      inputs.redeploy ??
      (async (record: CloudflareDeploymentRecord, key: string) => {
        const result = await redeployUserWorker({ record, newE2BApiKey: key, rotateWorkerSecret: false });
        return { ok: result.ok, error: result.error };
      });
    await redeployFn(inputs.record!, inputs.e2bApiKey!.trim());
  })();
  inflightUpgrade.set(inputs.userId, run);
  try {
    await run;
  } finally {
    inflightUpgrade.delete(inputs.userId);
  }

  const verify = await healthFetch(inputs.worker.workerUrl, inputs.worker.workerAuthSecret);
  if (verify.ok && verify.buildId === expected) {
    freshUntil.set(inputs.userId, Date.now() + FRESH_TTL_MS);
    return { upgraded: true, needsUpgrade: false, buildId: verify.buildId };
  }
  // Upgrade failed — the job proceeds on the stale Worker.
  return { upgraded: false, needsUpgrade: true, error: "auto-redeploy did not verify", buildId: verify.buildId };
}

/** Accept the raw client body (exec_create) and produce the record for
 * the upgrade check. Returns null when the record is incomplete — a
 * partial record cannot drive a redeploy. */
export function workerRecordFromBody(
  raw: unknown,
): CloudflareDeploymentRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const { rec, missing } = parseDeploymentRecord(raw as Record<string, unknown>);
  return missing.length === 0 ? rec : null;
}
