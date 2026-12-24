import type { CloudflareApiClient, CloudflareQueue } from "./client";

async function ensureSingleQueue(
  client: CloudflareApiClient,
  queueName: string,
): Promise<{ queue: CloudflareQueue; created: boolean }> {
  const existing = await client.listQueues();
  const found = existing.find((q) => q.queue_name === queueName);
  if (found) {
    return { queue: found, created: false };
  }
  const created = await client.createQueue(queueName);
  return { queue: created, created: true };
}

export async function ensureQueues(
  client: CloudflareApiClient,
  opts: { queueName: string; dlqName: string },
): Promise<{
  mainQueue: CloudflareQueue;
  dlq: CloudflareQueue;
  createdMain: boolean;
  createdDlq: boolean;
}> {
  const dlqRes = await ensureSingleQueue(client, opts.dlqName);
  const mainRes = await ensureSingleQueue(client, opts.queueName);
  return {
    mainQueue: mainRes.queue,
    dlq: dlqRes.queue,
    createdMain: mainRes.created,
    createdDlq: dlqRes.created,
  };
}

export async function attachWorkerConsumerToQueue(
  client: CloudflareApiClient,
  opts: { queueId: string; dlqName: string; scriptName: string },
): Promise<void> {
  try {
    await client.createQueueConsumer(opts.queueId, {
      scriptName: opts.scriptName,
      dlqName: opts.dlqName,
      maxRetries: 4,
      maxBatchSize: 5,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/already|exists|duplicate/i.test(msg)) {
      throw err;
    }
  }
}
