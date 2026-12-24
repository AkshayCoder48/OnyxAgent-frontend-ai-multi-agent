import type { CloudflareApiClient, CloudflareKvNamespace } from "./client";

export async function ensureKvNamespace(
  client: CloudflareApiClient,
  title: string,
): Promise<{ namespace: CloudflareKvNamespace; created: boolean }> {
  const existing = await client.listKvNamespaces();
  const found = existing.find((n) => n.title === title);
  if (found) {
    return { namespace: found, created: false };
  }
  const created = await client.createKvNamespace(title);
  return { namespace: created, created: true };
}
