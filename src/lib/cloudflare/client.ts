import { redactSecrets } from "./secret-manager";

const CF_API_BASE = "https://api.cloudflare.com/client/v4";

export class CloudflareApiError extends Error {
  readonly status: number;
  readonly code?: number;

  constructor(message: string, status = 500, code?: number) {
    super(message);
    this.name = "CloudflareApiError";
    this.status = status;
    this.code = code;
  }
}

export interface CloudflareEnvelope<T> {
  success: boolean;
  errors?: Array<{ code: number; message: string }>;
  messages?: Array<{ code: number; message: string }>;
  result: T;
}

export interface CloudflareKvNamespace {
  id: string;
  title: string;
}

export interface CloudflareQueue {
  queue_id: string;
  queue_name: string;
}

export interface PermissionValidationResult {
  valid: boolean;
  accountName?: string;
  permissions: {
    accountRead: boolean;
    workersScriptsEdit: boolean;
    workersKvEdit: boolean;
    workersQueuesEdit: boolean;
  };
  missing: string[];
  error?: string;
}

export class CloudflareApiClient {
  private readonly apiToken: string;
  readonly accountId: string;

  constructor(apiToken: string, accountId: string) {
    const cleanToken = apiToken.trim();
    const cleanAccount = accountId.trim();
    if (!cleanToken) throw new CloudflareApiError("Cloudflare API token is required", 400);
    if (!/^[a-f0-9]{32}$/i.test(cleanAccount)) {
      throw new CloudflareApiError("Invalid Cloudflare Account ID format (expected 32 hex characters)", 400);
    }
    this.apiToken = cleanToken;
    this.accountId = cleanAccount.toLowerCase();
  }

  async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const url = `${CF_API_BASE}${path}`;
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${this.apiToken}`);
    if (!(init.body instanceof FormData) && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }

    const res = await fetch(url, {
      ...init,
      headers,
      signal: init.signal ?? AbortSignal.timeout(30_000),
    });

    const rawText = await res.text().catch(() => "");
    let parsed: CloudflareEnvelope<T> | null = null;
    try {
      parsed = rawText ? (JSON.parse(rawText) as CloudflareEnvelope<T>) : null;
    } catch {
      parsed = null;
    }

    if (!res.ok || !parsed?.success) {
      const cfErr = parsed?.errors?.[0];
      const msg = redactSecrets(
        cfErr?.message || `Cloudflare API error (${res.status})`,
        [this.apiToken],
      );
      throw new CloudflareApiError(msg, res.status, cfErr?.code);
    }

    return parsed.result;
  }

  async verifyToken(): Promise<{ id: string; status: string }> {
    return this.request<{ id: string; status: string }>("/user/tokens/verify");
  }

  /** Update (or create) ONE secret on an EXISTING Worker script. Creates a
   *  new script version with the secret bound — everything else (code, KV,
   *  queue bindings, other secrets) is preserved. This is the lightweight
   *  key-rotation path: no re-upload, no re-provision, no delete. */
  async putWorkerSecret(scriptName: string, name: string, text: string): Promise<void> {
    await this.request(
      `/accounts/${this.accountId}/workers/scripts/${scriptName}/secrets`,
      {
        method: "PUT",
        body: JSON.stringify({ name, text, type: "secret_text" }),
      },
    );
  }

  async getAccount(): Promise<{ id: string; name: string }> {
    return this.request<{ id: string; name: string }>(`/accounts/${this.accountId}`);
  }

  async listKvNamespaces(): Promise<CloudflareKvNamespace[]> {
    return this.request<CloudflareKvNamespace[]>(
      `/accounts/${this.accountId}/storage/kv/namespaces?per_page=100`,
    );
  }

  async createKvNamespace(title: string): Promise<CloudflareKvNamespace> {
    return this.request<CloudflareKvNamespace>(
      `/accounts/${this.accountId}/storage/kv/namespaces`,
      {
        method: "POST",
        body: JSON.stringify({ title }),
      },
    );
  }

  async deleteKvNamespace(namespaceId: string): Promise<void> {
    await this.request(`/accounts/${this.accountId}/storage/kv/namespaces/${namespaceId}`, {
      method: "DELETE",
    });
  }

  async listQueues(): Promise<CloudflareQueue[]> {
    return this.request<CloudflareQueue[]>(`/accounts/${this.accountId}/queues`);
  }

  async createQueue(queueName: string): Promise<CloudflareQueue> {
    return this.request<CloudflareQueue>(`/accounts/${this.accountId}/queues`, {
      method: "POST",
      body: JSON.stringify({ queue_name: queueName }),
    });
  }

  async createQueueConsumer(
    queueId: string,
    opts: { scriptName: string; dlqName?: string; maxRetries?: number; maxBatchSize?: number },
  ): Promise<void> {
    await this.request(`/accounts/${this.accountId}/queues/${queueId}/consumers`, {
      method: "POST",
      body: JSON.stringify({
        type: "worker",
        script_name: opts.scriptName,
        dead_letter_queue: opts.dlqName,
        settings: {
          batch_size: opts.maxBatchSize ?? 5,
          max_retries: opts.maxRetries ?? 4,
          max_wait_time_ms: 2000,
        },
      }),
    });
  }

  async deleteQueue(queueId: string): Promise<void> {
    await this.request(`/accounts/${this.accountId}/queues/${queueId}`, {
      method: "DELETE",
    });
  }

  /** List a queue's consumers (worker consumers expose their script +
   *  a distinct consumer_id). Needed before deleting a Worker that is a
   *  queue consumer — CF error 10064 otherwise blocks the deletion. */
  async listQueueConsumers(
    queueId: string,
  ): Promise<Array<{ consumer_id: string; script?: string; type?: string }>> {
    return this.request<
      Array<{ consumer_id: string; script?: string; type?: string }>
    >(`/accounts/${this.accountId}/queues/${queueId}/consumers`);
  }

  /** Detach a consumer from a queue. NOTE: `consumerId` is the consumer's
   *  own id from listQueueConsumers — NOT the worker script name. */
  async deleteQueueConsumer(queueId: string, consumerId: string): Promise<void> {
    await this.request(
      `/accounts/${this.accountId}/queues/${queueId}/consumers/${consumerId}`,
      { method: "DELETE" },
    );
  }

  async listWorkerScripts(): Promise<Array<{ id: string }>> {
    return this.request<Array<{ id: string }>>(`/accounts/${this.accountId}/workers/scripts`);
  }

  async getWorkersSubdomain(): Promise<{ subdomain: string }> {
    return this.request<{ subdomain: string }>(`/accounts/${this.accountId}/workers/subdomain`);
  }

  async uploadWorkerScript(
    scriptName: string,
    bundleCode: string,
    metadata: Record<string, unknown>,
  ): Promise<unknown> {
    const form = new FormData();
    form.set(
      "metadata",
      new Blob([JSON.stringify(metadata)], { type: "application/json" }),
    );
    form.set(
      "worker.js",
      new Blob([bundleCode], { type: "application/javascript+module" }),
      "worker.js",
    );

    return this.request(`/accounts/${this.accountId}/workers/scripts/${scriptName}`, {
      method: "PUT",
      body: form,
    });
  }

  async enableWorkerSubdomain(scriptName: string): Promise<void> {
    await this.request(`/accounts/${this.accountId}/workers/scripts/${scriptName}/subdomain`, {
      method: "POST",
      body: JSON.stringify({ enabled: true }),
    });
  }

  async deleteWorkerScript(scriptName: string): Promise<void> {
    await this.request(`/accounts/${this.accountId}/workers/scripts/${scriptName}`, {
      method: "DELETE",
    });
  }

  async verifyPermissions(): Promise<PermissionValidationResult> {
    const missing: string[] = [];
    let accountName: string | undefined;
    let accountRead = false;
    let workersScriptsEdit = false;
    let workersKvEdit = false;
    let workersQueuesEdit = false;

    try {
      const tokenCheck = await this.verifyToken();
      if (tokenCheck.status !== "active") {
        return {
          valid: false,
          permissions: { accountRead, workersScriptsEdit, workersKvEdit, workersQueuesEdit },
          missing: ["Active Cloudflare API Token"],
          error: `API token status is "${tokenCheck.status}"`,
        };
      }
    } catch (err) {
      return {
        valid: false,
        permissions: { accountRead, workersScriptsEdit, workersKvEdit, workersQueuesEdit },
        missing: ["Valid Cloudflare API Token"],
        error: err instanceof Error ? err.message : "Invalid API token",
      };
    }

    try {
      const acc = await this.getAccount();
      accountName = acc.name;
      accountRead = true;
    } catch {
      missing.push("Account Settings: Read");
    }

    try {
      await this.listWorkerScripts();
      workersScriptsEdit = true;
    } catch {
      missing.push("Workers Scripts: Edit");
    }

    try {
      await this.listKvNamespaces();
      workersKvEdit = true;
    } catch {
      missing.push("Workers KV Storage: Edit");
    }

    try {
      await this.listQueues();
      workersQueuesEdit = true;
    } catch {
      missing.push("Workers Queues: Edit");
    }

    return {
      valid: missing.length === 0,
      accountName,
      permissions: { accountRead, workersScriptsEdit, workersKvEdit, workersQueuesEdit },
      missing,
      ...(missing.length > 0 ? { error: `Missing permissions: ${missing.join(", ")}` } : {}),
    };
  }
}
