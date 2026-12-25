/**
 * Direct Worker-level E2E for the 2026-12-25 bg-run fixes:
 *   A) an anonymous-Kilo provider job completes and emits a real event
 *      log (text_delta + done COMPLETED with content);
 *   B) a DEAD user provider falls back to the anonymous Kilo gateway
 *      (provider.fallback event) and STILL completes.
 *
 * Provisions a THROWAWAY worker (new bundle from cloudflare/dist) on the
 * test Cloudflare account, runs both jobs through the real queue
 * pipeline, prints the evidence, then tears everything down.
 *
 * Run from the repo root: bun scripts/worker-e2e-verify.ts
 */
import {
  CloudflareApiClient,
  callWorkerSigned,
  deployWorkerAndEnableUrl,
  ensureKvNamespace,
  ensureQueues,
  attachWorkerConsumerToQueue,
  generateResourceIds,
} from "../src/lib/cloudflare";

const CF_TOKEN = process.env.CF_E2E_TOKEN ?? "";
const CF_ACCOUNT = process.env.CF_E2E_ACCOUNT ?? "";
if (!CF_TOKEN || !CF_ACCOUNT) {
  console.error("Set CF_E2E_TOKEN and CF_E2E_ACCOUNT first.");
  process.exit(1);
}

const KILO_ANON = "https://ai-gateway.kilo.ai/api/v1/chat/completions";

interface WorkerJob {
  jobId: string;
  status: string;
  error: string | null;
}
interface WorkerEvent {
  seq?: number;
  type?: string;
  data?: Record<string, unknown>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitForTerminal(
  workerUrl: string,
  secret: string,
  jobId: string,
  timeoutMs: number,
): Promise<{ job: WorkerJob | null; events: WorkerEvent[] }> {
  const started = Date.now();
  let events: WorkerEvent[] = [];
  while (Date.now() - started < timeoutMs) {
    const res = await callWorkerSigned(workerUrl, secret, `/jobs/events?jobId=${jobId}&after=0`);
    const body = (await res.json()) as { job?: WorkerJob; events?: WorkerEvent[] };
    events = body.events ?? [];
    if (body.job && ["COMPLETED", "FAILED", "CANCELLED"].includes(body.job.status)) {
      return { job: body.job, events };
    }
    await sleep(2500);
  }
  return { job: null, events };
}

async function submitJob(
  workerUrl: string,
  secret: string,
  jobId: string,
  provider: { chatUrl: string; apiKey?: string; model: string; fallbackModels?: string[] },
  userMessage: string,
): Promise<void> {
  const res = await callWorkerSigned(workerUrl, secret, "/jobs/submit", {
    method: "POST",
    body: JSON.stringify({
      jobId,
      userId: "e2e-verify-user",
      deploymentId: "e2e",
      conversationId: "e2e-conv",
      workspaceId: "e2e-ws",
      executionMode: "background",
      userMessage,
      systemPrompt: "You are a helpful assistant. Answer concisely.",
      history: [],
      provider,
      toolsEnabled: true,
      maxRounds: 6,
      hfRepo: null,
    }),
  });
  if (!res.ok) throw new Error(`submit failed (${res.status}): ${await res.text()}`);
}

async function main(): Promise<void> {
  const client = new CloudflareApiClient(CF_TOKEN, CF_ACCOUNT);
  const ids = generateResourceIds(`e2e-verify-${Date.now()}`);
  console.log("── provisioning throwaway worker:", ids.workerName);

  const kvRes = await ensureKvNamespace(client, ids.kvTitle);
  const queuesRes = await ensureQueues(client, { queueName: ids.queueName, dlqName: ids.dlqName });
  // The signing secret we generate here is what deployWorkerAndEnableUrl
  // binds as the Worker's WORKER_AUTH_SECRET — every job call below is
  // signed with it.
  const workerSecret = "e2e-secret-" + Math.random().toString(36).slice(2);
  const deployed = await deployWorkerAndEnableUrl(client, {
    workerName: ids.workerName,
    kvNamespaceId: kvRes.namespace.id,
    queueName: ids.queueName,
    dlqName: ids.dlqName,
    workerAuthSecret: workerSecret,
    e2bApiKey: "e2b_dummy_key_for_gate",
  });
  await attachWorkerConsumerToQueue(client, {
    queueId: queuesRes.mainQueue.queue_id,
    dlqName: ids.dlqName,
    scriptName: ids.workerName,
  });
  console.log("── worker deployed:", deployed.workerUrl);

  // Health — confirm the NEW bundle (buildId from cloudflare/dist). The
  // fresh workers.dev URL can take a few seconds to answer — retry.
  let health: { status?: string; buildId?: string; bindings?: { e2bConfigured?: boolean } } = {};
  for (let i = 0; i < 10; i++) {
    try {
      const h = await fetch(`${deployed.workerUrl}/health`);
      if (h.ok) {
        health = (await h.json()) as typeof health;
        break;
      }
    } catch {
      /* retry */
    }
    await sleep(3000);
  }
  console.log("── health:", health.status, "| buildId:", health.buildId, "| e2b:", health.bindings?.e2bConfigured);

  let failures = 0;

  // ── Test A: anonymous Kilo provider end-to-end ─────────────────────────
  console.log("\n═══ TEST A: anonymous Kilo provider job ═══");
  const jobA = `e2e_a_${Date.now()}`;
  await submitJob(deployed.workerUrl, workerSecret, jobA, {
    chatUrl: KILO_ANON,
    model: "kilo-auto/free",
    fallbackModels: ["nvidia/nemotron-3.5-super-vl:free"],
  }, "What is 5+5? Answer with just the number.");
  const resA = await waitForTerminal(deployed.workerUrl, workerSecret, jobA, 240_000);
  const typesA = resA.events.map((e) => e.type);
  const doneA = resA.events.find((e) => e.type === "done");
  const contentA = ((doneA?.data as { content?: string })?.content ?? "").trim();
  console.log("   status:", resA.job?.status, "| events:", typesA.join(","));
  console.log("   final content:", JSON.stringify(contentA.slice(0, 120)));
  const okA =
    resA.job?.status === "COMPLETED" &&
    typesA.includes("text_delta") &&
    typesA.includes("thinking_delta") &&
    contentA.length > 0;
  console.log("   RESULT:", okA ? "PASS ✅" : "FAIL ❌");
  if (!okA) failures++;

  // ── Test B: DEAD user provider → anonymous Kilo fallback ───────────────
  console.log("\n═══ TEST B: dead provider falls back to anonymous Kilo ═══");
  const jobB = `e2e_b_${Date.now()}`;
  await submitJob(deployed.workerUrl, workerSecret, jobB, {
    // Port 9 (discard) — connection refused instantly on every attempt.
    chatUrl: "http://127.0.0.1:9/v1/chat/completions",
    apiKey: "nvfake-key-that-cannot-work",
    model: "moonshotai/kimi-fake",
    fallbackModels: [],
  }, "What is 6+6? Answer with just the number.");
  const resB = await waitForTerminal(deployed.workerUrl, workerSecret, jobB, 240_000);
  const typesB = resB.events.map((e) => e.type);
  const doneB = resB.events.find((e) => e.type === "done");
  const contentB = ((doneB?.data as { content?: string })?.content ?? "").trim();
  const fallbackEvents = resB.events.filter((e) => e.type === "provider.fallback");
  console.log("   status:", resB.job?.status, "| events:", typesB.join(","));
  console.log("   provider.fallback events:", fallbackEvents.length);
  console.log("   final content:", JSON.stringify(contentB.slice(0, 120)));
  const okB =
    resB.job?.status === "COMPLETED" &&
    fallbackEvents.length > 0 &&
    contentB.length > 0;
  console.log("   RESULT:", okB ? "PASS ✅" : "FAIL ❌");
  if (!okB) failures++;

  // ── Teardown ────────────────────────────────────────────────────────────
  console.log("\n── teardown");
  try {
    const consumers = await client.listQueueConsumers(queuesRes.mainQueue.queue_id).catch(() => []);
    for (const c of consumers) {
      await client.deleteQueueConsumer(queuesRes.mainQueue.queue_id, c.consumer_id).catch(() => {});
    }
    await client.deleteWorkerScript(ids.workerName);
    await client.deleteQueue(queuesRes.mainQueue.queue_id);
    await client.deleteQueue(queuesRes.dlq.queue_id);
    await client.deleteKvNamespace(kvRes.namespace.id);
    console.log("   cleaned: worker + queues + kv");
  } catch (err) {
    console.log("   teardown warning:", err instanceof Error ? err.message : err);
  }

  console.log(`\n${failures === 0 ? "ALL TESTS PASSED ✅" : `${failures} TEST(S) FAILED ❌`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("E2E crashed:", err);
  process.exit(1);
});
