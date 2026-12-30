/**
 * VPS REQUEST AUTH — BYOK header decoding (Multi-Runner PRD §12).
 *
 * The browser owns the SSH credentials (vault-encrypted in Dexie — the
 * same trust model as the E2B key) and submits them per call via the
 * `x-vps-auth` header: base64(JSON {config, pinnedFingerprint}). The
 * server uses them in-memory only — never persisted, never logged, never
 * echoed back in responses.
 */

import type { NextRequest } from "next/server";
import type { VpsSshConfig, VpsStoredConfig } from "@/lib/runner/types";

export interface VpsAuthBag {
  config: VpsSshConfig;
  pinnedFingerprint?: string;
  info?: VpsStoredConfig["info"];
}

export function readVpsAuth(req: NextRequest): VpsAuthBag | null {
  const raw =
    req.headers.get("x-vps-auth") ??
    req.nextUrl.searchParams.get("auth") ??
    "";
  if (!raw.trim()) return null;
  try {
    const decoded = JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as VpsAuthBag;
    if (!decoded?.config || typeof decoded.config.host !== "string" || !decoded.config.host.trim()) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}
