import { getWorkspaceClient, type WorkspaceClient } from "./client";
import { CLOUDFLARE_CONNECTED_SENTINEL, isCloudflareInfrastructureConnected } from "./env-key";

export const ROTATION_CALL_TIMEOUT_MS = 10 * 60 * 1000;

export interface WorkspaceTarget {
  apiKey: string;
  conversationId: string | null;
  mode: "shared" | "separate";
}

export type SandboxTarget = WorkspaceTarget;

export interface ResolvedWorkspace extends WorkspaceTarget {
  client: WorkspaceClient;
  sandboxId: string;
}

export type ResolvedSandbox = ResolvedWorkspace;

export function targetWorkspaceClient(t: WorkspaceTarget): WorkspaceClient {
  return getWorkspaceClient(t.apiKey, t.conversationId, t.mode);
}

export const targetE2BClient = targetWorkspaceClient;

export async function resolveWorkspaceApiKey(_ctx?: { userId?: string }): Promise<string | null> {
  const connected = await isCloudflareInfrastructureConnected();
  return connected ? CLOUDFLARE_CONNECTED_SENTINEL : "local-workspace";
}

export const resolveSandboxApiKey = resolveWorkspaceApiKey;

export async function ensureFreshWorkspace(target: WorkspaceTarget): Promise<ResolvedWorkspace> {
  const client = targetWorkspaceClient(target);
  const sandboxId = await client.getSandboxId();
  return { ...target, client, sandboxId };
}

export const ensureFreshSandbox = ensureFreshWorkspace;

export async function ensureFreshWorkspaceForCtx(ctx: {
  userId?: string;
  conversationId?: string | null;
  mode?: "shared" | "separate";
}): Promise<ResolvedWorkspace> {
  const apiKey = (await resolveWorkspaceApiKey(ctx)) || CLOUDFLARE_CONNECTED_SENTINEL;
  return ensureFreshWorkspace({
    apiKey,
    conversationId: ctx.conversationId ?? null,
    mode: ctx.mode ?? "shared",
  });
}

export const ensureFreshSandboxForCtx = ensureFreshWorkspaceForCtx;

export async function chatWorkspaceForCtx(ctx: {
  userId?: string;
  conversationId?: string | null;
  mode?: "shared" | "separate";
}): Promise<ResolvedWorkspace> {
  return ensureFreshWorkspaceForCtx({ ...ctx, mode: ctx.mode ?? "shared" });
}

export const chatSandboxForCtx = chatWorkspaceForCtx;
export const codeSandboxForCtx = chatWorkspaceForCtx;

export async function prewarmWorkspace(_opts?: {
  userId?: string;
  conversationId?: string | null;
}): Promise<void> {
  // No-op: Cloudflare Workers + KV workspaces require zero cold VM prewarming.
}

export const prewarmSandbox = prewarmWorkspace;
