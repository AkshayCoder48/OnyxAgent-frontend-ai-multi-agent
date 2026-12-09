"use client";

/**
 * MESSAGE WINDOW REGISTRY — the coordination point between the app's
 * message-level navigation (global search's revealMessageAnchor, the
 * project-history drawer) and the VIRTUALIZED message list.
 *
 * A virtualized list only renders a window of rows, so an anchor poll that
 * waits for `#msg-<id>` to appear would time out for any message outside
 * the window. Navigators call scrollToMessageInActiveWindow(id) FIRST —
 * the active virtualizer mounts the target row, scrolls to it and reports
 * success — and fall back to the legacy DOM poll only when no window is
 * registered (e.g. the list is not mounted).
 */

export interface MessageWindowController {
  /** Force-mount the row for `messageId`, scroll it to center. */
  scrollToMessage: (messageId: string) => Promise<boolean>;
}

let activeController: MessageWindowController | null = null;

/** The virtualized MessageList registers itself on mount, clears on
 *  unmount. Only one chat thread is live at a time. */
export function registerMessageWindowController(
  controller: MessageWindowController | null,
): void {
  activeController = controller;
}

/** True when a virtualized list is currently mounted (its window can be
 *  steered); false means callers should use their own fallback. */
export function scrollToMessageInActiveWindow(
  messageId: string,
): Promise<boolean> {
  if (!activeController) return Promise.resolve(false);
  return activeController.scrollToMessage(messageId);
}
