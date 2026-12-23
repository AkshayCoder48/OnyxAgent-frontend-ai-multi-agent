"use client";

import * as React from "react";
import styles from "./todo-list-beta.module.css";
import { cn } from "@/lib/utils";

/**
 * TodoListBeta — the GLASS to-do list (2026-12-23 redesign, recreated from
 * the user's "OnyxAgent Glass Todos" reference design).
 *
 * A collapsible glass panel: checklist header with a rolling `done/total`
 * counter and a chevron pill; the whole panel shrinks to a compact 145px
 * glass pill when collapsed while the drawer folds away (grid-rows
 * animation + blur + rise). One GLASS CARD per step with four states:
 *
 *   active   amber card + breathing border + rolling spinner ("doing")
 *   pending  quiet gray + plus-circle
 *   done     green card + check-circle + multiline-safe strikethrough
 *   failed   red card + cross-circle (app-specific 4th state)
 *
 * Extra glass beyond the reference: staggered card entrance (each card
 * rises + deblurs in 45ms apart), hover lift + glow on cards, theme-aware
 * glass (white-alpha dark / white-surface light), focus-visible ring.
 *
 * Scope: this renders the agent's todo TOOL OUTPUT (TodoPreview → the
 * tool-call card inline surface, and the assistant-ui element). The
 * PROMPT-BOX todo panel (composer-todo-panel.tsx) is a separate surface
 * and is intentionally untouched.
 */

export type TodoBetaStatus = "pending" | "active" | "done" | "failed";

export interface TodoBetaItem {
  id: string;
  text: string;
  status: TodoBetaStatus;
  /** Optional nesting depth (0 = root). Cards indent by depth × 0.75rem. */
  depth?: number;
}

// ---------------------------------------------------------------------------
// Glyphs (the reference design's SVGs).
// ---------------------------------------------------------------------------

/** Header checklist — three checked rows (reference design). */
const ChecklistIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m3 6 1.5 1.5L7 5" />
    <path d="M10 6h11" />
    <path d="m3 12 1.5 1.5L7 11" />
    <path d="M10 12h11" />
    <path d="m3 18 1.5 1.5L7 17" />
    <path d="M10 18h11" />
  </svg>
);

/** Doing — the reference's dashed-circle spinner. */
const SpinnerIcon = () => (
  <svg className={styles.spinner} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
    <circle cx="12" cy="12" r="9" strokeDasharray="42 15" />
  </svg>
);

/** Pending — quiet plus-circle. */
const PlusCircleIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} aria-hidden="true">
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7v10M7 12h10" />
  </svg>
);

/** Completed — check-circle. */
const CheckCircleIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
    <circle cx="12" cy="12" r="9" />
    <path d="m8 12 3 3 5-6" />
  </svg>
);

/** Failed — cross-circle (app-specific 4th state). */
const CrossCircleIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden="true">
    <circle cx="12" cy="12" r="9" />
    <path d="m14.5 9.5-5 5m0-5 5 5" />
  </svg>
);

const ChevronIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m6 9 6 6 6-6" />
  </svg>
);

// ---------------------------------------------------------------------------
// Rolling done/total counter (kept from the previous Beta — one character
// slot rolls the old glyph up and the new one in).
// ---------------------------------------------------------------------------

const RollDigit = ({ char }: { char: string }) => {
  const prev = React.useRef(char);
  const [roll, setRoll] = React.useState<{ from: string; to: string } | null>(null);
  const [up, setUp] = React.useState(false);

  React.useEffect(() => {
    if (char === prev.current) return;
    const from = prev.current;
    prev.current = char;
    setRoll({ from, to: char });
    setUp(false);
    const raf = requestAnimationFrame(() => requestAnimationFrame(() => setUp(true)));
    const done = setTimeout(() => setRoll(null), 380);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(done);
    };
  }, [char]);

  if (!roll) return <span className={styles.rollDigit}>{char}</span>;
  return (
    <span className={styles.rollDigit}>
      <span className={cn(styles.rollInner, up && styles.on)}>
        <span>{roll.from}</span>
        <span>{roll.to}</span>
      </span>
    </span>
  );
};

const RollingCount = ({ value }: { value: string }) => (
  <span className={styles.rollCount} aria-label={value}>
    {value.split("").map((c, i) => (
      <RollDigit key={i} char={c} />
    ))}
  </span>
);

// ---------------------------------------------------------------------------
// The panel.
// ---------------------------------------------------------------------------

export function TodoListBeta({
  items,
  title = "To-dos",
  defaultCollapsed = false,
  className,
}: {
  items: readonly TodoBetaItem[];
  title?: string;
  defaultCollapsed?: boolean;
  className?: string;
}) {
  const [collapsed, setCollapsed] = React.useState(defaultCollapsed);
  const contentId = React.useId();
  const n = items.length;

  const doneCount = items.filter((i) => i.status === "done").length;
  const allDone = n > 0 && doneCount === n;
  const running = n > 0 && !allDone;

  return (
    <div
      className={cn(styles.todo, collapsed && styles.collapsed, className)}
      data-slot="todo-list-beta"
    >
      <button
        type="button"
        className={styles.todoHeader}
        aria-expanded={!collapsed}
        aria-controls={contentId}
        onClick={() => setCollapsed((c) => !c)}
      >
        <span className={styles.headerLeft}>
          <span
            className={cn(
              styles.headerIcon,
              running && styles.headerIconRunning,
              allDone && styles.headerIconDone,
            )}
          >
            <ChecklistIcon />
          </span>
          <span className={styles.headerTitle}>{title}</span>
        </span>
        <span className={styles.headerRight}>
          <span className={styles.progressText}>
            <RollingCount value={`${Math.min(doneCount, n)}/${n}`} />
          </span>
          <span className={styles.chevron}>
            <ChevronIcon />
          </span>
        </span>
      </button>
      <div className={styles.contentShell} id={contentId}>
        <div className={styles.contentInner}>
          <ul className={styles.todoContent}>
            {items.map((item, i) => {
              const statusClass =
                item.status === "active"
                  ? styles.doingItem
                  : item.status === "done"
                    ? styles.completedItem
                    : item.status === "failed"
                      ? styles.failedItem
                      : styles.pendingItem;
              return (
                <li
                  key={item.id}
                  className={cn(styles.todoItem, statusClass)}
                  style={
                    {
                      "--i": i,
                      marginLeft: item.depth ? `${item.depth * 0.75}rem` : undefined,
                    } as React.CSSProperties
                  }
                >
                  <span className={styles.itemIcon}>
                    {item.status === "active" && <SpinnerIcon />}
                    {item.status === "pending" && <PlusCircleIcon />}
                    {item.status === "done" && <CheckCircleIcon />}
                    {item.status === "failed" && <CrossCircleIcon />}
                  </span>
                  <span className={styles.itemText}>{item.text}</span>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </div>
  );
}
