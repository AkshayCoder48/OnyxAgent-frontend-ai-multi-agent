import { NextResponse } from "next/server";
import { verifyAndProvision } from "@/lib/vps/provisioner";
import type { VpsSshConfig } from "@/lib/runner/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /api/runner/connect — "Verify & Connect" (Multi-Runner PRD §3).
 *
 * Full ladder: SSH auth + host identity → OS → resources → Node runtime →
 * runner deployment → supervision → health → background execution. NEVER
 * reports success on SSH auth alone. The response carries the connection
 * info (masked host, pinned fingerprint…) the client persists
 * vault-encrypted; secrets are never echoed back.
 */
export async function POST(req: Request) {
  let body: { config?: VpsSshConfig; pinnedFingerprint?: string };
  try {
    body = (await req.json()) as { config?: VpsSshConfig; pinnedFingerprint?: string };
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid body" }, { status: 400 });
  }
  const config = body.config;
  if (
    !config ||
    typeof config.host !== "string" ||
    !config.host.trim() ||
    typeof config.username !== "string" ||
    !config.username.trim() ||
    !config.authMethod
  ) {
    return NextResponse.json(
      { ok: false, error: "Host, username and authentication method are required." },
      { status: 400 },
    );
  }
  if (config.authMethod === "private_key" && !config.privateKey?.trim()) {
    return NextResponse.json(
      { ok: false, error: "An SSH private key is required for key authentication." },
      { status: 400 },
    );
  }
  if (config.authMethod === "password" && !config.password) {
    return NextResponse.json(
      { ok: false, error: "The SSH password is required for password authentication." },
      { status: 400 },
    );
  }
  try {
    const result = await verifyAndProvision(
      { ...config, port: config.port || 22 },
      body.pinnedFingerprint,
    );
    return NextResponse.json(result, { status: result.ok ? 200 : 502 });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Connection failed";
    return NextResponse.json(
      { ok: false, steps: [], error: message, errorCode: "unexpected" },
      { status: 500 },
    );
  }
}
