"use client";

/**
 * GenUI source-edit persistence (View Code editor, PRD §5–7).
 *
 * MODEL: the message text stays the single source of truth for rendering.
 * When the user saves a manual edit, the edited JSON is rewritten into the
 * message's `content` (replacing exactly the edited block — see
 * `replaceGenUIBlockSource`) and the parsed nodes are refreshed. Rendering
 * then flows through the normal pipeline, so the edit drives BOTH the live
 * preview and every reload / chat switch with zero special cases.
 *
 * RECOVERABILITY: the first time a block is edited, the original source is
 * frozen into `genui_edits[blockIndex].originalSource` and can never be
 * overwritten. Every save appends a bounded version-history entry. Reset
 * restores the frozen original.
 *
 * IDENTITY: edits are keyed by (message id, block ordinal). The block
 * ordinal is derived from the CURRENT message text at save time — because a
 * regenerated/branched message may have a different block count, `loadEdits`
 * only returns entries whose blockIndex still exists in the text.
 */

import type { ChatMessage } from "@/types";
import type { GenUIBlockEdit, GenUINode, GenUISpec } from "./types";
import { extractGenUIBlockSources, replaceGenUIBlockSource } from "./stream-parser";
import { validateSpec } from "./validate";
import { parseTolerant } from "./stream-parser";

/** Version history bound per block (newest last). */
export const MAX_HISTORY = 20;

/** The edits array for a message (empty when none). */
export function loadEdits(message: ChatMessage | undefined): GenUIBlockEdit[] {
  return Array.isArray(message?.genui_edits) ? message!.genui_edits! : [];
}

/** The edit record for a block, when it exists AND the block still exists
 *  in the current text (a re-generated message invalidates stale ordinals). */
export function getEditForBlock(
  message: ChatMessage | undefined,
  blockIndex: number,
): GenUIBlockEdit | undefined {
  const sources = extractGenUIBlockSources(message?.content ?? "");
  if (blockIndex >= sources.length) return undefined;
  return loadEdits(message).find((e) => e.blockIndex === blockIndex);
}

/** The editable source for a block: the saved edit if any, else the raw
 *  source from the message text. */
export function blockSourceFor(
  message: ChatMessage | undefined,
  blockIndex: number,
): { source: string; isEdited: boolean; originalSource: string | null } {
  const sources = extractGenUIBlockSources(message?.content ?? "");
  const raw = sources[blockIndex] ?? "";
  const edit = loadEdits(message).find((e) => e.blockIndex === blockIndex);
  return {
    source: edit?.source ?? raw,
    isEdited: Boolean(edit),
    originalSource: edit?.originalSource ?? (raw ? raw : null),
  };
}

/** Parse a source string into a validated spec (the exact live pipeline:
 *  tolerant parse → nodesFromRaw → validateSpec). Returns a diagnostic on
 *  failure. Used by the editor for its live preview. */
export function parseBlockSource(
  source: string,
): { spec: GenUISpec | null; error: string | null } {
  const trimmed = source.trim();
  if (!trimmed) return { spec: null, error: "The source is empty." };
  try {
    const raw = JSON.parse(trimmed) as unknown;
    return specFromValidated(raw);
  } catch (err) {
    // Fall through to the tolerant parser — it repairs the common partial
    // JSON the live stream produces; if even that fails, report the strict
    // error (most actionable for a human editor).
    const t = parseTolerant(trimmed);
    if (t !== null) return specFromValidated(t);
    return {
      spec: null,
      error: (err as Error)?.message
        ? `JSON error: ${(err as Error).message}`
        : "Invalid JSON source.",
    };
  }
}

function specFromValidated(raw: unknown): { spec: GenUISpec | null; error: string | null } {
  const rawNodes = (raw as { nodes?: unknown } | null)?.nodes;
  const nodes = Array.isArray(rawNodes) ? rawNodes : Array.isArray(raw) ? raw : null;
  if (!nodes || nodes.length === 0) {
    return { spec: null, error: "The spec has no `nodes` array." };
  }
  const spec = validateSpec({ nodes: nodes as GenUINode[] });
  if (!spec.nodes || spec.nodes.length === 0) {
    return { spec: null, error: "The spec parsed but produced no renderable nodes." };
  }
  return { spec, error: null };
}

export interface SaveEditResult {
  ok: boolean;
  error?: string;
}

/**
 * Persist a manual edit of one block: rewrite the message content (single
 * source of truth), refresh the parsed nodes, upsert the edit record with
 * history, write Dexie, and update the live store — one call, atomically
 * sequenced. Import from a component via `dynamic` or direct import.
 */
export async function saveBlockEdit(
  message: ChatMessage,
  blockIndex: number,
  newSource: string,
): Promise<SaveEditResult> {
  const { spec, error } = parseBlockSource(newSource);
  if (!spec) return { ok: false, error: error ?? "Invalid source." };

  const sources = extractGenUIBlockSources(message.content ?? "");
  if (blockIndex >= sources.length) {
    return { ok: false, error: "That block no longer exists in this message." };
  }

  const existing = loadEdits(message).find((e) => e.blockIndex === blockIndex);
  const now = new Date().toISOString();
  const history = [
    ...(existing?.history ?? []),
    ...(existing ? [{ source: existing.source, editedAt: existing.editedAt }] : []),
  ].slice(-MAX_HISTORY);

  const edit: GenUIBlockEdit = {
    blockIndex,
    source: newSource.trim(),
    originalSource: existing?.originalSource ?? sources[blockIndex]!,
    editedAt: now,
    history,
  };
  const edits = loadEdits(message).filter((e) => e.blockIndex !== blockIndex);
  edits.push(edit);

  const content = replaceGenUIBlockSource(message.content ?? "", blockIndex, newSource);
  // Re-derive the persisted nodes from the EDITED text so `message.genui`
  // (used when sentinels are absent) can never disagree with the content.
  const nodes: GenUINode[] = [];
  for (const src of extractGenUIBlockSources(content)) {
    const parsed = parseBlockSource(src);
    if (parsed.spec) nodes.push(...parsed.spec.nodes);
  }

  // Dexie row patch + live store update. The store write lands first so the
  // UI reflects the edit even if the DB write races a reload.
  const { useChatStore } = await import("@/stores");
  const patch: Partial<ChatMessage> = {
    content,
    genui: nodes.length > 0 ? nodes : undefined,
    genui_edits: edits,
  };
  useChatStore.getState().updateMessage(message.id, (m) => ({ ...m, ...patch }));
  const { conversationService } = await import("@/lib/services");
  await conversationService.updateMessage(message.id, patch as Record<string, unknown>);
  return { ok: true };
}

/**
 * Restore a block to its first-generated source: rewrite the content back,
 * DROP the edit record entirely (the block returns to its pristine,
 * unedited state), refresh nodes, persist. Refuses to reset if the frozen
 * original no longer parses (defensive — never destroys a working preview).
 */
export async function resetBlockEdit(
  message: ChatMessage,
  blockIndex: number,
): Promise<SaveEditResult> {
  const edit = loadEdits(message).find((e) => e.blockIndex === blockIndex);
  if (!edit) return { ok: false, error: "No edit to reset for that block." };
  const sources = extractGenUIBlockSources(message.content ?? "");
  if (blockIndex >= sources.length) {
    return { ok: false, error: "That block no longer exists in this message." };
  }
  const { spec } = parseBlockSource(edit.originalSource);
  if (!spec) {
    return { ok: false, error: "The original source no longer parses — reset refused." };
  }
  const content = replaceGenUIBlockSource(
    message.content ?? "",
    blockIndex,
    edit.originalSource,
  );
  const nodes: GenUINode[] = [];
  for (const src of extractGenUIBlockSources(content)) {
    const parsed = parseBlockSource(src);
    if (parsed.spec) nodes.push(...parsed.spec.nodes);
  }
  const edits = loadEdits(message).filter((e) => e.blockIndex !== blockIndex);
  const patch: Partial<ChatMessage> = {
    content,
    genui: nodes.length > 0 ? nodes : undefined,
    genui_edits: edits,
  };
  const { useChatStore } = await import("@/stores");
  useChatStore.getState().updateMessage(message.id, (m) => ({ ...m, ...patch }));
  const { conversationService } = await import("@/lib/services");
  await conversationService.updateMessage(message.id, patch as Record<string, unknown>);
  return { ok: true };
}

export interface GenUIBlockVersion {
  id: string;
  label: string;
  source: string;
  editedAt?: string;
  isOriginal: boolean;
  isCurrent: boolean;
}

/**
 * List inspectable versions for a GenUI block (PRD Part C §22):
 *   - Current saved version
 *   - Prior manual edits (newest first, preserved in edit.history)
 *   - Original generated version (never overwritten)
 */
export function listBlockVersions(
  message: ChatMessage | undefined,
  blockIndex: number,
): GenUIBlockVersion[] {
  const { source, isEdited, originalSource } = blockSourceFor(message, blockIndex);
  if (!source && !originalSource) return [];
  const edit = loadEdits(message).find((e) => e.blockIndex === blockIndex);
  const versions: GenUIBlockVersion[] = [];

  if (!isEdited || !edit) {
    versions.push({
      id: "original",
      label: "Original",
      source: source || originalSource || "",
      isOriginal: true,
      isCurrent: true,
    });
    return versions;
  }

  const priorHistory = Array.isArray(edit.history) ? edit.history : [];
  versions.push({
    id: "current",
    label: `Manual edit #${priorHistory.length + 1} (Current)`,
    source: edit.source,
    editedAt: edit.editedAt,
    isOriginal: false,
    isCurrent: true,
  });

  for (let i = priorHistory.length - 1; i >= 0; i--) {
    const entry = priorHistory[i]!;
    versions.push({
      id: `history-${i}`,
      label: `Manual edit #${i + 1}`,
      source: entry.source,
      editedAt: entry.editedAt,
      isOriginal: false,
      isCurrent: false,
    });
  }

  versions.push({
    id: "original",
    label: "Original",
    source: edit.originalSource,
    isOriginal: true,
    isCurrent: false,
  });

  return versions;
}
