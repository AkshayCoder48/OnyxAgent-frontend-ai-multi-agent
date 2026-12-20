/**
 * Per-conversation work report paths (user directive 2026-12-20: "the work
 * report should be chat wise too, not a same one visible in all" — the old
 * single root WORKREPORT.md was shared by EVERY chat of a shared-mode
 * workspace, so every conversation saw the same report).
 *
 * Each conversation now owns its OWN report file under `reports/`, named
 * by its conversation id:
 *
 *   reports/<conversationId>.md     ← the conversation's private report
 *   reports/default.md              ← detached/global fallback (no chat)
 *
 * The runtime injects the CURRENT chat's report content each turn (see
 * runtime.ts readWorkReportContext) and tells the model the exact path,
 * so the model can never edit another chat's report. The LEGACY root
 * WORKREPORT.md is still read as a fallback for chats that have not
 * written a per-chat report yet (old histories keep their continuity) —
 * and its content is shown to the model with a note to migrate it into the
 * per-chat file.
 */

/** The legacy shared report (pre-2026-12-20) — read as a fallback only. */
export const LEGACY_WORK_REPORT_PATH = "WORKREPORT.md";

/** The per-conversation report path for a conversation id. */
export function workReportPathFor(conversationId: string | null): string {
  const id = (conversationId ?? "").trim();
  return `reports/${id ? id : "default"}.md`;
}
