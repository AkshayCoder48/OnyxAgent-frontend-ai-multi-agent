/**
 * Agent worklog — the FORCED persistent progress record inside the agent's
 * workspace (user directive 2026-12-30).
 *
 * TWO layers, both maintained by the model itself with the runtime reading
 * and injecting them as turn context:
 *
 *   1. ROOT WORKLOG (PRD 1) — `worklog.md` at the workspace root: the
 *      shared, always-current record with the nine sections A–I below.
 *   2. CHAT WORKLOG (PRD 2) — `worklogs/<chat_id>/worklog.md`: the same
 *      nine-section record, ISOLATED per conversation so one chat's log can
 *      never bleed into another. The root log stays the global rollup.
 *
 * HONESTY RULE (non-negotiable): the worklog must NEVER contain fictional
 * progress. Sections record what verifiably happened — files that exist,
 * commands that ran, results that returned. Anything unverified is written
 * as such ("attempted — result unknown"). The injected instructions below
 * repeat this rule to the model every turn.
 */

// ---------------------------------------------------------------------------
// Paths.
// ---------------------------------------------------------------------------

/** The shared root worklog (PRD 1) — workspace root, one per workspace. */
export const WORKLOG_PATH = "worklog.md";

/** The per-chat worklog (PRD 2) — isolated by conversation id. */
export function worklogPathFor(conversationId: string | null): string {
  const id = (conversationId ?? "").trim();
  return `worklogs/${id ? id : "default"}/worklog.md`;
}

// ---------------------------------------------------------------------------
// The nine sections A–I (exact order — mirrors the summary structure).
// ---------------------------------------------------------------------------

export const WORKLOG_SECTIONS = [
  "A. Project Overview",
  "B. What Has Been Built",
  "C. What Has Been Completed",
  "D. Current Work",
  "E. What Needs To Be Done",
  "F. Technical Details",
  "G. Important User Instructions",
  "H. Future Roadmap",
  "I. Change History",
] as const;

/** Skeleton for a fresh worklog — created verbatim, never with invented content. */
export function worklogTemplate(kind: "root" | "chat", label: string): string {
  return `# ${kind === "root" ? "Agent Worklog" : `Worklog — ${label}`}

${
  kind === "root"
    ? "The shared, always-current record of work in this workspace. Update it as work happens — never fabricate progress.\n"
    : "This conversation's private worklog. Other chats cannot see or edit it. Update it as work happens — never fabricate progress.\n"
}
## A. Project Overview

(What this workspace is building and the overall goal.)

## B. What Has Been Built

(Artifacts that exist as a result of the work: files, features, UI, fixes — with concrete names.)

## C. What Has Been Completed

(Finished, verified items with dates. Only what actually happened.)

## D. Current Work

(What is in progress right now / where things stopped.)

## E. What Needs To Be Done

(Open items, known bugs, pending decisions.)

## F. Technical Details

(Stack, architecture decisions, endpoints, credentials setup, gotchas a developer resuming must know.)

## G. Important User Instructions

(Standing directives from the user, quoted or closely paraphrased. Write "None recorded." when there are none.)

## H. Future Roadmap

(Suggested next steps — clearly marked as suggestions.)

## I. Change History

(Dated, append-only entries: what changed and when. Newest last.)
`;
}

/**
 * The turn-context instructions for the worklog — injected with the system
 * prompt every turn (read/update rules + the no-fiction rule).
 */
export function worklogInstructions(
  rootWorklog: string | null,
  chatWorklog: string | null,
  rootPath: string,
  chatPath: string,
): string {
  const rules = `## Worklog Protocol (mandatory)
- The worklog files are your persistent progress record. They survive resets and context loss — what you write there is the ONLY memory future turns can rely on.
- CREATE: when a worklog file does not exist yet, create it (edit_file) with the nine sections A–I exactly as follows: ${WORKLOG_SECTIONS.join(" / ")}.
- READ: the current contents are injected below as reference context each turn — do not re-read them with tools unless you just changed them.
- UPDATE: after every significant unit of work, update the relevant sections and append a dated line to "I. Change History". Keep entries short and factual.
- NEVER FABRICATE PROGRESS: record only what verifiably happened (files that exist, commands that ran, results that returned). If something was attempted but unverified, write exactly that. An honest "not done" is always correct; invented progress is a critical failure.
- Do not delete or rewrite history in "I. Change History" — append only.`;

  const rootBlock = rootWorklog
    ? `### Root worklog (${rootPath}) — current contents\n${rootWorklog}`
    : `### Root worklog (${rootPath}) — EMPTY: create it with the nine sections at the end of your first significant task.`;
  const chatBlock = chatWorklog
    ? `### This chat's worklog (${chatPath}) — current contents\n${chatWorklog}`
    : `### This chat's worklog (${chatPath}) — EMPTY: create it (this conversation's private log; other chats must never see or edit it).`;

  return `${rules}\n\n${rootBlock}\n\n${chatBlock}`;
}
