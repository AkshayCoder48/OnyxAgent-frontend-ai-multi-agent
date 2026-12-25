import { prisma } from "./client";

/**
 * Runtime bootstrap for the Cloudflare-orchestration tables.
 *
 * Self-hosted deployments (and Vercel instances whose DATABASE_URL was
 * created before the background-orchestration PRD) may never run
 * `prisma db push`, so the first provisioning attempt died with P2021
 * "The table `main.CloudflareDeployment` does not exist" — and because
 * that crash lands before the `generate_identifiers` progress event is
 * emitted, the UI showed the red X on "Validating Credentials" even
 * though the credentials themselves validated fine.
 *
 * Every statement is CREATE TABLE/INDEX IF NOT EXISTS — idempotent and
 * safe to run on every cold start. Best-effort by design: a read-only
 * database just logs and moves on, leaving the original query error to
 * surface through normal error handling.
 */
const DDL: string[] = [
  `CREATE TABLE IF NOT EXISTS "CloudflareDeployment" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "encryptedApiToken" TEXT NOT NULL,
    "workerName" TEXT NOT NULL,
    "workerUrl" TEXT NOT NULL,
    "kvNamespaceId" TEXT NOT NULL,
    "queueName" TEXT NOT NULL,
    "dlqName" TEXT NOT NULL DEFAULT '',
    "deploymentVersion" TEXT NOT NULL DEFAULT '1.0.0',
    "buildId" TEXT NOT NULL DEFAULT '',
    "deploymentStatus" TEXT NOT NULL DEFAULT 'PROVISIONING',
    "healthStatus" TEXT NOT NULL DEFAULT 'unknown',
    "encryptedWorkerSecret" TEXT NOT NULL,
    "encryptedHfToken" TEXT NOT NULL DEFAULT '',
    "hfRepo" TEXT NOT NULL DEFAULT '',
    "lastError" TEXT NOT NULL DEFAULT '',
    "lastDeployedAt" DATETIME,
    "lastHealthCheckAt" DATETIME,
    "lastSuccessfulJobAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "CloudflareDeployment_userId_key" ON "CloudflareDeployment"("userId")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "CloudflareDeployment_workerName_key" ON "CloudflareDeployment"("workerName")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "CloudflareDeployment_queueName_key" ON "CloudflareDeployment"("queueName")`,
  `CREATE TABLE IF NOT EXISTS "BackgroundJob" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "deploymentId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "executionMode" TEXT NOT NULL DEFAULT 'background',
    "objective" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'CREATED',
    "checkpointId" TEXT NOT NULL DEFAULT '',
    "checkpointSeq" INTEGER NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 5,
    "hfSnapshotBefore" TEXT NOT NULL DEFAULT '',
    "hfSnapshotAfter" TEXT NOT NULL DEFAULT '',
    "resultPayload" TEXT NOT NULL DEFAULT '',
    "error" TEXT NOT NULL DEFAULT '',
    "lastEventSeq" INTEGER NOT NULL DEFAULT 0,
    "lastProgressAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "completedAt" DATETIME
  )`,
  `CREATE INDEX IF NOT EXISTS "BackgroundJob_userId_conversationId_idx" ON "BackgroundJob"("userId", "conversationId")`,
  `CREATE INDEX IF NOT EXISTS "BackgroundJob_userId_status_idx" ON "BackgroundJob"("userId", "status")`,
  `CREATE TABLE IF NOT EXISTS "JobEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "jobId" TEXT NOT NULL,
    "sequence" INTEGER NOT NULL,
    "type" TEXT NOT NULL,
    "payload" TEXT NOT NULL DEFAULT '{}',
    "timestamp" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "JobEvent_jobId_sequence_key" ON "JobEvent"("jobId", "sequence")`,
  `CREATE INDEX IF NOT EXISTS "JobEvent_jobId_sequence_idx" ON "JobEvent"("jobId", "sequence")`,
];

let ready: Promise<void> | null = null;

export function ensureCloudflareSchema(): Promise<void> {
  ready ??= (async () => {
    for (const stmt of DDL) {
      try {
        await prisma.$executeRawUnsafe(stmt);
      } catch (err) {
        console.warn("[ensureCloudflareSchema] best-effort DDL failed:", err);
      }
    }
  })();
  return ready;
}
