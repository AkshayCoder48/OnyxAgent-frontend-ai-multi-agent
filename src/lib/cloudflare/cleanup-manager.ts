import type { CloudflareApiClient } from "./client";

export interface ProvisionedResourceTracker {
  createdKvNamespaceId?: string;
  createdMainQueueId?: string;
  createdDlqId?: string;
  createdWorkerName?: string;
}

/**
 * Tear down provisioned resources. Deletion order matters (verified against
 * the live Cloudflare API, 2026-12-25):
 *   1. Detach queue consumers FIRST — a Worker that is still a queue
 *      consumer cannot be deleted (error 10064), and a queue still bound
 *      in a Worker's bindings cannot be deleted either (error 11005).
 *   2. Delete the Worker script (unbinds every queue/KV binding).
 *   3. Delete the queues + DLQ.
 *   4. Delete the KV namespace.
 * Every step is independent + best-effort: one failure never blocks the
 * rest, and errors are reported honestly (never as "cleaned").
 */
export async function cleanupProvisionedResources(
  client: CloudflareApiClient,
  tracker: ProvisionedResourceTracker,
): Promise<{ cleaned: string[]; errors: string[] }> {
  const cleaned: string[] = [];
  const errors: string[] = [];

  // 1. Queue consumers — consumer_id is the consumer's OWN id (not the
  //    worker script name; passing the script name is a 10004 malformed
  //    parameter error).
  for (const [label, queueId] of [
    ["queue", tracker.createdMainQueueId],
    ["dlq", tracker.createdDlqId],
  ] as const) {
    if (!queueId) continue;
    try {
      const consumers = await client.listQueueConsumers(queueId).catch(() => []);
      for (const consumer of consumers) {
        try {
          await client.deleteQueueConsumer(queueId, consumer.consumer_id);
          cleaned.push(`consumer:${consumer.consumer_id}`);
        } catch (err) {
          errors.push(
            `${label} consumer cleanup (${consumer.consumer_id}): ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
    } catch (err) {
      errors.push(`${label} consumer listing: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 2. Worker script.
  if (tracker.createdWorkerName) {
    try {
      await client.deleteWorkerScript(tracker.createdWorkerName);
      cleaned.push(`worker:${tracker.createdWorkerName}`);
    } catch (err) {
      errors.push(`worker cleanup: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 3. Queues + DLQ.
  if (tracker.createdMainQueueId) {
    try {
      await client.deleteQueue(tracker.createdMainQueueId);
      cleaned.push(`queue:${tracker.createdMainQueueId}`);
    } catch (err) {
      errors.push(`queue cleanup: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (tracker.createdDlqId) {
    try {
      await client.deleteQueue(tracker.createdDlqId);
      cleaned.push(`dlq:${tracker.createdDlqId}`);
    } catch (err) {
      errors.push(`dlq cleanup: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 4. KV namespace.
  if (tracker.createdKvNamespaceId) {
    try {
      await client.deleteKvNamespace(tracker.createdKvNamespaceId);
      cleaned.push(`kv:${tracker.createdKvNamespaceId}`);
    } catch (err) {
      errors.push(`kv cleanup: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { cleaned, errors };
}
