import type { TextareaHTMLAttributes, InputHTMLAttributes } from "react";
import type { Conversation } from "@/types";

/**
 * Pure privacy & visibility helpers for Hidden Chats and Temporary Chats.
 *
 * Security / privacy honesty contract:
 *  - Hidden Chats are hidden from regular chat history, search, and recent
 *    activity, while remaining saved locally so they can be unhidden later
 *    with their original conversation ID intact. Hidden does NOT imply
 *    automatic encryption or deletion.
 *  - Temporary Chats are session-scoped conversations that do not appear in
 *    regular history or Hidden Chats, do not convert to permanent chats, and
 *    are cleared when discarded (with active-execution protection).
 *  - Keyboard Privacy (P0): both Hidden Chats and Temporary Chats disable
 *    personalized keyboard learning / autocomplete / autocorrect / spellcheck
 *    on supported devices while leaving normal saved chats completely untouched.
 */

export type ChatPrivacyMode = "normal" | "hidden" | "temporary";

export function isHiddenConversation(
  conversation: Pick<Conversation, "is_hidden" | "is_temporary"> | null | undefined,
): boolean {
  return Boolean(conversation?.is_hidden) && !conversation?.is_temporary;
}

export function isTemporaryConversation(
  conversation: Pick<Conversation, "is_temporary"> | null | undefined,
): boolean {
  return Boolean(conversation?.is_temporary);
}

export function getChatPrivacyMode(opts: {
  conversation?: Pick<Conversation, "is_hidden" | "is_temporary"> | null;
  isTemporaryMode?: boolean;
}): ChatPrivacyMode {
  if (opts.isTemporaryMode || isTemporaryConversation(opts.conversation)) {
    return "temporary";
  }
  if (isHiddenConversation(opts.conversation)) {
    return "hidden";
  }
  return "normal";
}

/**
 * P0 Keyboard Privacy gate: returns true for Hidden Chats and Temporary Chats,
 * and false for regular saved chats.
 */
export function isPrivateKeyboardChat(opts: {
  isHidden?: boolean;
  isTemporary?: boolean;
}): boolean {
  return Boolean(opts.isHidden || opts.isTemporary);
}

export type PrivateKeyboardTextareaProps = Pick<
  TextareaHTMLAttributes<HTMLTextAreaElement>,
  "autoComplete" | "autoCorrect" | "autoCapitalize" | "spellCheck" | "aria-autocomplete" | "name"
> & {
  "data-private-keyboard"?: "true";
  "data-lpignore"?: "true";
  "data-1p-ignore"?: "true";
  "data-bwignore"?: "true";
  "data-form-type"?: "other";
};

export type PrivateKeyboardInputProps = Pick<
  InputHTMLAttributes<HTMLInputElement>,
  "autoComplete" | "autoCorrect" | "autoCapitalize" | "spellCheck" | "aria-autocomplete" | "name"
> & {
  "data-private-keyboard"?: "true";
  "data-lpignore"?: "true";
  "data-1p-ignore"?: "true";
  "data-bwignore"?: "true";
  "data-form-type"?: "other";
};

/**
 * Returns browser/mobile-keyboard privacy attributes when `isPrivate` is true,
 * and an empty object when `isPrivate` is false so normal chats keep their
 * exact default keyboard behavior.
 */
export function getPrivateKeyboardProps(
  isPrivate: boolean,
  fieldName = "private-chat-input",
): PrivateKeyboardTextareaProps {
  if (!isPrivate) return {};
  return {
    autoComplete: "off",
    autoCorrect: "off",
    autoCapitalize: "off",
    spellCheck: false,
    "aria-autocomplete": "none",
    name: fieldName,
    "data-private-keyboard": "true",
    "data-lpignore": "true",
    "data-1p-ignore": "true",
    "data-bwignore": "true",
    "data-form-type": "other",
  };
}

/**
 * Filter normal visible conversations — excludes BOTH hidden and temporary chats.
 */
export function filterNormalConversations<
  T extends Pick<Conversation, "is_hidden" | "is_temporary">,
>(conversations: T[]): T[] {
  return conversations.filter((c) => !c.is_hidden && !c.is_temporary);
}

/**
 * Filter hidden conversations (never includes temporary chats) and optionally
 * apply a case-insensitive title filter for the Hidden Chats section.
 */
export function filterHiddenConversations<
  T extends Pick<Conversation, "title" | "is_hidden" | "is_temporary">,
>(conversations: T[], query = ""): T[] {
  const hiddenOnly = conversations.filter((c) => Boolean(c.is_hidden) && !c.is_temporary);
  const q = query.trim().toLowerCase();
  if (!q) return hiddenOnly;
  return hiddenOnly.filter((c) => (c.title || "Untitled conversation").toLowerCase().includes(q));
}

/**
 * Closing/leaving a temporary chat while an execution is running must NEVER
 * silently terminate the execution — require explicit user confirmation.
 */
export function shouldProtectTemporaryDiscard(hasRunningExecution: boolean): boolean {
  return Boolean(hasRunningExecution);
}

/**
 * Compact last-activity label for the Hidden Chats manager.
 */
export function formatHiddenActivity(iso?: string | null, nowMs = Date.now()): string {
  if (!iso) return "No recent activity";
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return "No recent activity";
  const diffMs = Math.max(0, nowMs - parsed);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  try {
    return new Date(parsed).toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
    });
  } catch {
    return `${days}d ago`;
  }
}
