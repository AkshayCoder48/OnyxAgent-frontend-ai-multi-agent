/**
 * WORKSPACE TIME MACHINE types (PRD §5) — persistent, verifiable snapshots
 * of the E2B workspace. Files live in OPFS under
 * `users/<uid>/snapshots/<snapshotId>/…`; manifests + metadata live in the
 * Dexie `workspace_snapshots` table (v11). Snapshots are content-addressed
 * per FILE (sha256) so integrity can be RE-VERIFIED at any time — a
 * snapshot is never claimed complete unless its contents were verified.
 */

import type { WorkspaceSnapshotRow } from "@/lib/db";

export type { WorkspaceSnapshotRow };

export type SnapshotKind =
  | "manual"
  | "auto"
  | "pre_change"
  | "post_change"
  | "failure_recovery"
  | "checkpoint"
  | "fusion";

export interface SnapshotFileMeta {
  /** Workspace-relative path. */
  path: string;
  size: number;
  sha256: string;
  /** Base64 marker for binary files (diff/search treat them opaque). */
  binary: boolean;
}

export type IntegrityStatus =
  | "unverified"
  | "verified"
  | "partial"
  | "mismatch";

export interface SnapshotIntegrity {
  status: IntegrityStatus;
  verifiedAt: string | null;
  filesChecked: number;
  mismatches: string[];
}

export interface SnapshotListEntry {
  id: string;
  name: string;
  kind: SnapshotKind;
  created_at: number;
  file_count: number;
  total_bytes: number;
  partial: boolean;
  integrity: SnapshotIntegrity;
  conversation_id: string | null;
  description: string;
}

/** Storage caps — a snapshot beyond them is captured PARTIAL (flagged). */
export const MAX_SNAPSHOT_FILES = 4000;
export const MAX_SNAPSHOT_TOTAL_BYTES = 80 * 1024 * 1024;

export function snapshotOpfsDir(userId: string, snapshotId: string): string {
  return `users/${userId}/snapshots/${snapshotId}`;
}

/** Base64 → bytes (browser-safe). */
export function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function sha256Bytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Text(text: string): Promise<string> {
  return sha256Bytes(new TextEncoder().encode(text));
}
