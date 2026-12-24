import type { CloudflareApiClient } from "./client";

export interface ProvisionedResourceTracker {
  createdKvNamespaceId?: string;
  createdMainQueueId?: string;
  createdDlqId?: string;
  createdWorkerName?: string;
}

export async function cleanupProvisionedResources(
  client: CloudflareApiClient,
  tracker: ProvisionedResourceTracker,
): Promise<{ cleaned: string[]; errors: string[] }> {
  const cleaned: string[] = [];
  const errors: string[] = [];

  if (tracker.createdWorkerName) {
    try {
      await client.deleteWorkerScript(tracker.createdWorkerName);
      cleaned.push(`worker:${tracker.createdWorkerName}`);
    } catch (err) {
      errors.push(`worker cleanup: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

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
