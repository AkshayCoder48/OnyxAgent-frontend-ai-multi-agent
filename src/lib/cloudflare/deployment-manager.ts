import { createHash } from "node:crypto";
import { signWorkerRequestHeaders } from "./secret-manager";

// The deployment record itself lives in the BROWSER VAULT — see
// deployment-record.ts, which is the shared type surface (also re-exported
// from the package index). The server-side Prisma copy was removed:
// OnyxAgent is BYOK-first and the reference Vercel deployment runs without
// DATABASE_URL, so every server-side Prisma read of the deployment row
// crashed provisioning with "Environment variable not found: DATABASE_URL".

export function generateResourceIds(userId: string) {
  const shortHash = createHash("sha256")
    .update(`onyx-cf:${userId}`)
    .digest("hex")
    .slice(0, 6);
  return {
    deploymentTag: `onyx-user-${shortHash}`,
    workerName: `onyx-agent-${shortHash}`,
    kvTitle: `onyx-state-${shortHash}`,
    queueName: `onyx-jobs-${shortHash}`,
    dlqName: `onyx-dlq-${shortHash}`,
  };
}

/**
 * Signed request from the app server to the user's dedicated Worker.
 * The workerAuthSecret comes from the deployment record the client sent
 * with its request — nothing is read from a server-side database.
 */
export async function callWorkerSigned(
  workerUrl: string,
  workerAuthSecret: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const cleanUrl = workerUrl.replace(/\/+$/, "");
  const pathname = path.startsWith("/") ? path.split("?")[0]! : `/${path.split("?")[0]!}`;
  const method = (init.method ?? "GET").toUpperCase();
  const signedHeaders = signWorkerRequestHeaders(workerAuthSecret, method, pathname);

  const headers = new Headers(init.headers);
  for (const [k, v] of Object.entries(signedHeaders)) {
    headers.set(k, v);
  }
  if (init.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }

  return fetch(`${cleanUrl}${path}`, {
    ...init,
    method,
    headers,
    signal: init.signal ?? AbortSignal.timeout(25_000),
  });
}
