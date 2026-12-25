import { PrismaClient } from "@prisma/client";
import { ensureCloudflareSchema } from "./ensure-cloudflare-schema";

/**
 * Server-side Prisma client (SQLite) — the Prisma REST surface
 * (/api/sync, /api/code/database) uses this. NOTE: the app's canonical
 * client-side data layer is the Dexie db at `src/lib/db/index.ts`
 * (`@/lib/db`); this module exists so SERVER routes that want Prisma have a
 * non-colliding import path (a Prisma stub at `src/lib/db.ts` used to shadow
 * the Dexie db and broke the whole app).
 */
const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: ["error", "warn"],
  });

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;

// Best-effort cold-start bootstrap for the Cloudflare-orchestration tables
// (idempotent CREATE TABLE IF NOT EXISTS — see ensure-cloudflare-schema.ts).
// Fire-and-forget here so every import gets it cheap; the provisioning and
// deployment-status paths additionally AWAIT it, so the user-facing flows
// are deterministic regardless of cold-start timing.
if (!globalForPrisma.prisma) void ensureCloudflareSchema().catch(() => {});
