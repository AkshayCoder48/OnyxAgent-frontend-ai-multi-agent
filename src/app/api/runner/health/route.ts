import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { readVpsAuth } from "@/lib/vps/request-auth";
import {
  runnerHealth,
  runnerStats,
  runnerListJobs,
} from "@/lib/vps/runner-client";
import { connectionIdFor } from "@/lib/vps/ssh-manager";
import { maskHost } from "@/lib/runner/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/runner/health — the VPS management dashboard payload
 * (Multi-Runner PRD §10): connection info, runner status, resource
 * monitoring and the job list. Auth via the x-vps-auth BYOK header; no
 * secrets are returned (host masked).
 */
export async function GET(req: NextRequest) {
  const auth = readVpsAuth(req);
  if (!auth) {
    return NextResponse.json({ ok: false, error: "Missing VPS credentials" }, { status: 401 });
  }
  try {
    const [health, stats, jobs] = await Promise.all([
      runnerHealth(auth.config),
      runnerStats(auth.config).catch(() => null),
      runnerListJobs(auth.config).catch(() => null),
    ]);
    return NextResponse.json({
      ok: true,
      connection: {
        connectionId: connectionIdFor(auth.config),
        name: auth.config.name?.trim() || `${auth.config.username}@${maskHost(auth.config.host)}`,
        hostMasked: maskHost(auth.config.host),
        port: auth.config.port || 22,
        username: auth.config.username,
        hostFingerprint: auth.info?.hostFingerprint ?? "",
        os: auth.info?.os ?? "",
        arch: auth.info?.arch ?? "",
        runnerStatus: "connected",
        runnerVersion: health.version,
        lastHealthCheck: Date.now(),
      },
      runner: {
        status: "connected",
        version: health.version,
        uptimeSeconds: health.uptimeSeconds,
        startedAt: health.startedAt,
        supervised: health.supervised,
        jobs: health.jobs,
      },
      resources: stats?.resources ?? null,
      jobs: jobs?.jobs ?? [],
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Health check failed";
    return NextResponse.json(
      { ok: false, error: message },
      { status: 502 },
    );
  }
}
