"use client";

import { type ReactNode, useState } from "react";
import styles from "./ThinkingReasoning.module.css";
import { HorizontalReasoningStream } from "./horizontal-reasoning-stream";

/**
 * ThinkingReasoning — the reasoning presentation shell (AICSS "Thinking +
 * Reasoning" recipe) carrying the adaptive horizontal reasoning stream.
 * All thinking bars default to collapsed (both while streaming and after
 * settling) and expand smoothly on click/tap.
 */
export interface ThinkingReasoningProps {
  /** The reasoning sentences, in order — JOINED into the one stream. */
  sentences: readonly string[];
  /** "thinking" while streaming, "done" once the block settles. */
  phase: "thinking" | "done";
  /** Seconds to show in the settled summary ("Thought for Ns"). */
  elapsedSeconds: number;
  /** Verb for the settled summary — "Thought" or "Reasoned". */
  verb?: string;
  /** Label while streaming — "Thinking…" or "Reasoning…". */
  activeLabel?: string;
  /** Live header node shown while streaming instead of static label. */
  headerNode?: ReactNode;
  /** When true, skip the header button while streaming (panel owns header). */
  headerlessLive?: boolean;
  /** Optional opt-in default expansion (defaults to false — collapsed). */
  keepOpenOnDone?: boolean;
}

function joinStream(sentences: readonly string[]): string {
  return sentences.filter(Boolean).join(" ");
}

export function ThinkingReasoning({
  sentences,
  phase,
  elapsedSeconds,
  verb = "Thought",
  activeLabel = "Thinking…",
  headerNode,
  headerlessLive = false,
  keepOpenOnDone = false,
}: ThinkingReasoningProps) {
  const [open, setOpen] = useState(keepOpenOnDone);
  const [userToggled, setUserToggled] = useState(false);

  const expanded = userToggled ? open : keepOpenOnDone;
  const done = phase === "done";

  const toggle = () => {
    setUserToggled(true);
    setOpen(!expanded);
  };

  const elapsedS = Math.max(1, Math.round(elapsedSeconds));
  const streamText = joinStream(sentences);

  return (
    <div className={styles.tr}>
      {headerlessLive && !done ? null : (
        <button
          type="button"
          className={`${styles.trHeader} ${styles.isClickable}`}
          aria-expanded={expanded}
          aria-label="Toggle thought"
          onClick={toggle}
        >
          {done ? (
            <span className={styles.trLabel}>
              <span className={styles.trVerb}>{verb}</span> for {elapsedS}s
            </span>
          ) : headerNode !== undefined && headerNode !== null ? (
            <span className={styles.trLiveNode}>{headerNode}</span>
          ) : (
            <span className={styles.trLabel}>{activeLabel}</span>
          )}
          <svg
            className={styles.trChevron}
            viewBox="0 0 24 24"
            width="12"
            height="12"
            aria-hidden="true"
          >
            <path
              d="m6 9 6 6 6-6"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
      )}
      <div
        className={`${styles.trCollapsible}${expanded ? "" : ` ${styles.isCollapsed}`}`}
        aria-hidden={!expanded}
      >
        <div className={styles.trInner}>
          {expanded && streamText ? (
            <div className={styles.trStreamPad}>
              <HorizontalReasoningStream
                text={streamText}
                active={!done}
                ariaLabel={activeLabel}
              />
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
