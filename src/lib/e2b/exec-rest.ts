import type { NextRequest } from "next/server";
import { Sandbox } from "@e2b/code-interpreter";
import { resolveGatedApiKey } from "../server-key-gate";

/** The exec-REST facade's shared plumbing (see /api/executions/*).
 *  Deliberately THIN: the /api/sandbox action route stays the primary
 *  machinery (creation, quota recovery, caching); these endpoints expose
 *  the PRD's "normal request/response" surface over the SAME controller
 *  functions. `:id` routes address the sandbox by id (the client always
 *  knows it) — connect auto-resumes a paused sandbox, which IS the resume. */

export const ENV_KEY_SENTINEL = "env";

export function resolveApiKey(clientKey: unknown, req?: Request): string {
  // SERVER-KEY GATE (2026-12-21 hacker-audit): this used to return the
  // operator's E2B_API_KEY with ZERO checks — an anonymous POST to
  // /api/executions could connect/deploy into the operator-keyed sandbox
  // with an attacker-controlled runner config. The shared gate now hands
  // the env key only to same-origin / app-token / local callers; everyone
  // else must BYOK.
  return resolveGatedApiKey(clientKey, req ?? (null as unknown as Request), {
    envKey: process.env.E2B_API_KEY,
  });
}

export interface ExecRouteParams {
  apiKey: string;
  sandboxId: string | null;
}

/** Parse the shared params (query for GETs, body for POSTs). */
export function execRouteParams(req: NextRequest, body?: Record<string, unknown>): ExecRouteParams {
  const q = req.nextUrl.searchParams;
  const b = body ?? {};
  const pick = (...keys: string[]): string | null => {
    for (const k of keys) {
      const v = q.get(k) ?? (typeof b[k] === "string" ? (b[k] as string) : null);
      if (v) return v;
    }
    return null;
  };
  return {
    apiKey: resolveGatedApiKey(pick("apiKey", "api_key"), req, {
      envKey: process.env.E2B_API_KEY,
    }),
    sandboxId: pick("sandboxId", "sandbox_id"),
  };
}

/** Connect the addressed sandbox (auto-resumes a paused one). */
export async function connectSandbox(p: ExecRouteParams): Promise<Sandbox | null> {
  if (!p.apiKey || !p.sandboxId) return null;
  try {
    return await Sandbox.connect(p.sandboxId, { apiKey: p.apiKey });
  } catch {
    return null;
  }
}
