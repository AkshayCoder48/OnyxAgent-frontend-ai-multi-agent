import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { CloudflareApiClient } from "./client";

export interface BuiltWorkerBundle {
  code: string;
  version: string;
  buildId: string;
}

export function readBuiltWorkerBundle(): BuiltWorkerBundle {
  const bundlePath = resolve(process.cwd(), "cloudflare", "dist", "worker-bundle.js");
  const metaPath = resolve(process.cwd(), "cloudflare", "dist", "worker-meta.json");

  if (!existsSync(bundlePath)) {
    throw new Error(
      "Compiled Worker bundle not found at cloudflare/dist/worker-bundle.js. Run bun run build:cloudflare first.",
    );
  }

  const code = readFileSync(bundlePath, "utf8");
  let version = "1.0.0";
  let buildId = "dev";
  if (existsSync(metaPath)) {
    try {
      const meta = JSON.parse(readFileSync(metaPath, "utf8")) as {
        version?: string;
        buildId?: string;
      };
      if (meta.version) version = meta.version;
      if (meta.buildId) buildId = meta.buildId;
    } catch {
      // ignore invalid meta JSON
    }
  }
  return { code, version, buildId };
}

export function buildWorkerMetadata(opts: {
  workerName: string;
  kvNamespaceId: string;
  queueName: string;
  dlqName?: string;
  workerAuthSecret: string;
  hfToken?: string;
  /** E2B sandbox key — the Worker's code-execution engine (follow-up PRD:
   *  Cloudflare orchestrates, E2B executes). */
  e2bApiKey?: string;
  version: string;
  buildId: string;
}): Record<string, unknown> {
  const bindings: Array<Record<string, unknown>> = [
    {
      type: "kv_namespace",
      name: "AGENT_STATE",
      namespace_id: opts.kvNamespaceId,
    },
    {
      type: "queue",
      name: "AGENT_QUEUE",
      queue_name: opts.queueName,
    },
    {
      type: "secret_text",
      name: "WORKER_AUTH_SECRET",
      text: opts.workerAuthSecret,
    },
    {
      type: "plain_text",
      name: "ONYX_VERSION",
      text: opts.version,
    },
    {
      type: "plain_text",
      name: "ONYX_BUILD_ID",
      text: opts.buildId,
    },
    {
      type: "plain_text",
      name: "WORKER_NAME",
      text: opts.workerName,
    },
  ];

  if (opts.dlqName) {
    bindings.push({
      type: "queue",
      name: "AGENT_DLQ",
      queue_name: opts.dlqName,
    });
  }

  if (opts.hfToken?.trim()) {
    bindings.push({
      type: "secret_text",
      name: "HF_TOKEN",
      text: opts.hfToken.trim(),
    });
  }

  if (opts.e2bApiKey?.trim()) {
    bindings.push({
      type: "secret_text",
      name: "E2B_API_KEY",
      text: opts.e2bApiKey.trim(),
    });
  }

  return {
    main_module: "worker.js",
    compatibility_date: "2024-11-01",
    compatibility_flags: ["nodejs_compat"],
    bindings,
  };
}

export async function deployWorkerAndEnableUrl(
  client: CloudflareApiClient,
  opts: {
    workerName: string;
    kvNamespaceId: string;
    queueName: string;
    dlqName?: string;
    workerAuthSecret: string;
    hfToken?: string;
    e2bApiKey?: string;
  },
): Promise<{ workerUrl: string; version: string; buildId: string }> {
  const bundle = readBuiltWorkerBundle();
  const metadata = buildWorkerMetadata({
    ...opts,
    version: bundle.version,
    buildId: bundle.buildId,
  });

  await client.uploadWorkerScript(opts.workerName, bundle.code, metadata);
  await client.enableWorkerSubdomain(opts.workerName);
  const { subdomain } = await client.getWorkersSubdomain();
  const workerUrl = `https://${opts.workerName}.${subdomain}.workers.dev`;

  return { workerUrl, version: bundle.version, buildId: bundle.buildId };
}
