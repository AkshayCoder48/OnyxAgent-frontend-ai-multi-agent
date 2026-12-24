import type { WorkerEnv } from "./types";

function constantTimeEqual(a: string, b: string): boolean {
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i += 1) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

export async function signPayloadHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function verifyWorkerAuth(request: Request, env: WorkerEnv): Promise<boolean> {
  const secret = env.WORKER_AUTH_SECRET?.trim();
  if (!secret) return false;

  const authHeader = request.headers.get("authorization") ?? "";
  if (authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token && constantTimeEqual(token, secret)) {
      return true;
    }
  }

  const tsHeader = request.headers.get("x-onyx-timestamp") ?? "";
  const sigHeader = request.headers.get("x-onyx-signature") ?? "";
  if (tsHeader && sigHeader) {
    const ts = Number(tsHeader);
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 5 * 60_000) {
      return false;
    }
    const url = new URL(request.url);
    const expected = await signPayloadHex(secret, `${request.method.toUpperCase()}:${url.pathname}:${tsHeader}`);
    return constantTimeEqual(sigHeader, expected);
  }

  return false;
}

export function redactSecrets(input: string, env: WorkerEnv): string {
  let out = input;
  const secrets = [env.WORKER_AUTH_SECRET, env.HF_TOKEN].filter(
    (s): s is string => typeof s === "string" && s.trim().length > 4,
  );
  for (const s of secrets) {
    out = out.split(s.trim()).join("[REDACTED]");
  }
  return out;
}
