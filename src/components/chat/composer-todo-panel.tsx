"use client";

import { BorderBeam } from "@/components/ui/border-beam";


import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ListChecks } from "lucide-react";
import { cn } from "@/lib/utils";
import { useResearchStore } from "@/stores";
import type { Todo } from "@/types";

/**
 * COMPOSER TODO PANEL — the connected "Todos" dock (user-uploaded design).
 *
 * The live todo list attaches DIRECTLY ABOVE the prompt box: a frosted
 * glass panel (the adaptive material tokens — never a hand-rolled glass)
 * that tucks under the composer with a negative margin so the two read as
 * ONE stack, exactly like the reference:
 *
 *   ┌─────────────────────────────┐
 *   │ ✓ Todos       2 of 5 done ⌄ │  ← this panel (z-1, border-b-0)
 *   │ ◐ Sync repo…                 │
 *   │ ◑ Fix python output          │  ← scrollable (max-h, thin bar)
 *   ├─────────────────────────────┤
 *   │ Reply to OnyxAgent…      ↑  │  ← composer-dock (z-2, overlaps 14px)
 *   └─────────────────────────────┘
 *
 * ONE data source (2026-11-14: "it's all todos, not a separate plan
 * thing"): the agent Todo system (`manage_todo` / `todo_event` snapshots)
 * — the same `byTurn[turnId].agentTodos` bucket the inline TodoPreview
 * tables read, rehydrated from Dexie across refreshes.
 *
 * AGENT-OWNED STATUSES (2026-11-14 directive: "remove manually ticking
 * option in todo — show a striped loading icon when the AI sets pending,
 * a tick when it sets completed"): rows are READ-ONLY — the agent flips
 * statuses through manage_todo. pending/not_planned → muted striped
 * spinner · in_progress → accent striped spinner · done → accent tick ·
 * not_done → destructive cross.
 *
 * VANISH ON CLEAR (2026-11-14 directive: clear_todo "clears from the ui
 * with a vanish animation, motion blur"): when the list transitions
 * non-empty → empty (clear_todo, manage_todo clear, or every todo
 * deleted), the panel plays `.mb-object-out` — the motion-blur vanish —
 * on a frozen snapshot of the last state, then unmounts.
 *
 * Settle contract (same as ToolStackGroup / "Thought for Ns"): the panel
 * auto-expands while any step is active and folds itself when the list
 * completes; a manual toggle between transitions always wins.
 */

/** The vanish exit duration — matches .mb-object-out's default 300ms. */
const VANISH_MS = 320;
/** How long a completed todo LINGERS (tick visible) before exiting. */
const DONE_LINGER_MS = 900;
/** The row-exit collapse duration — matches .todo-row-exit's 300ms. */
const DONE_EXIT_MS = 300;

/**
 * STABLE EMPTY LIST (the 2026-11-14 production crash, minified React #301 /
 * dev "Too many re-renders"): `turn?.agentTodos ?? []` allocates a NEW
 * array every render while the turn bucket is absent (the mobile chat loads
 * before any todo exists), so the render-time `items !== prevItems`
 * comparison never converged and the panel re-render looped until React
 * threw — mobile only, because the dock mounts just there. One shared
 * frozen reference lets the comparison settle on the first render.
 */
const NO_TODOS: Todo[] = Object.seal([]) as Todo[];

export function ComposerTodoPanel() {
  const currentTurnId = useResearchStore((s) => s.currentTurnId);
  const activeTurnId = currentTurnId ?? "default";
  const turn = useResearchStore((s) => s.byTurn[activeTurnId]);
  const items: Todo[] = turn?.agentTodos ?? NO_TODOS;

  const total = items.length;
  const doneCount = items.filter((t) => t.status === "done").length;
  const anyActive = doneCount < total;

  // ── DONE-ROW EXIT (user PRD 2026-12-20 §5.4: "completed todos disappear
  // smoothly from the active UI — never abrupt, never layout jumping").
  // A todo that turns `done` LINGERS (the tick lands visibly), then plays
  // the 300ms todo-row-exit collapse, then leaves the ACTIVE panel. The
  // store keeps the full list (persistence + history) — only the active
  // panel filters. If the agent re-opens a done todo (status flips back),
  // its row returns.
  // doneExiting = rows currently playing the exit animation (rendered,
  //   pointer-dead, collapsing).
  // doneHidden  = rows whose exit finished (removed from the panel).
  const [doneExiting, setDoneExiting] = useState<ReadonlySet<string>>(new Set());
  const [doneHidden, setDoneHidden] = useState<ReadonlySet<string>>(new Set());

  // Schedule the exit for every done row; revive rows the agent re-opened.
  useEffect(() => {
    const doneIds = items.filter((t) => t.status === "done").map((t) => t.id);
    // Revive: a hidden/exiting id that is no longer done returns.
    const revive = [...doneExiting, ...doneHidden].filter(
      (id) => !doneIds.includes(id),
    );
    if (revive.length > 0) {
      setDoneExiting((prev) => new Set([...prev].filter((id) => doneIds.includes(id))));
      setDoneHidden((prev) => new Set([...prev].filter((id) => doneIds.includes(id))));
    }
    const pending = doneIds.filter((id) => !doneExiting.has(id) && !doneHidden.has(id));
    if (pending.length === 0) return;
    const timers: number[] = [];
    for (const id of pending) {
      // Phase 1 — linger with the tick visible, then start the exit.
      timers.push(
        window.setTimeout(() => {
          setDoneExiting((prev) => new Set(prev).add(id));
        }, DONE_LINGER_MS),
      );
      // Phase 2 — the exit animation finished; remove the row.
      timers.push(
        window.setTimeout(() => {
          setDoneExiting((prev) => {
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
          setDoneHidden((prev) => new Set(prev).add(id));
        }, DONE_LINGER_MS + DONE_EXIT_MS),
      );
    }
    return () => {
      for (const t of timers) window.clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the effect
    // keys on the todo SNAPSHOT; interim set updates only remove ids.
  }, [items]);

  // The ACTIVE panel shows unfinished work + rows still lingering/exiting.
  // MEMOIZED for IDENTITY STABILITY (the prod #301 regression guard): the
  // vanish render-time adjustment below compares by reference — a fresh
  // [] or fresh filtered array per render re-triggers it every pass and
  // loops. `items` (store ref), `doneHidden` and `doneExiting` (state
  // refs) are all stable between real updates, so this memo holds its
  // reference across re-renders.
  const visibleItems = useMemo(
    () => items.filter((t) => t.status !== "done" || !doneHidden.has(t.id)),
    [items, doneHidden],
  );

  // ── VANISH SNAPSHOT — freeze the last non-empty state when the visible
  // list empties (clear_todo / manage_todo clear / every todo completed
  // and exited), play .mb-object-out on it, then unmount (render-time
  // adjust pattern; one timeout effect settles the snapshot).
  const [vanishing, setVanishing] = useState<Todo[] | null>(null);
  const [prevVisible, setPrevVisible] = useState<Todo[]>(visibleItems);
  if (visibleItems !== prevVisible) {
    setPrevVisible(visibleItems);
    if (visibleItems.length === 0 && prevVisible.length > 0) {
      setVanishing(prevVisible);
    }
  }
  useEffect(() => {
    if (!vanishing) return;
    const t = window.setTimeout(() => setVanishing(null), VANISH_MS);
    return () => window.clearTimeout(t);
  }, [vanishing]);

  // Auto-expand on activity, auto-fold on settle (render-time adjust —
  // no effect, no cascading renders; manual toggles in between persist).
  const [expanded, setExpanded] = useState(anyActive);
  const [prevActive, setPrevActive] = useState(anyActive);
  if (visibleItems.length > 0 && anyActive !== prevActive) {
    setPrevActive(anyActive);
    setExpanded(anyActive);
  }

  // No visible todos and nothing vanishing → no chrome above the composer
  // (an empty store OR every todo completed and exited).
  const listEmpty = visibleItems.length === 0;
  if (listEmpty && !vanishing) return null;

  // While vanishing, render the frozen snapshot with the exit class.
  const isVanishing = listEmpty && vanishing !== null;
  const shown = isVanishing ? vanishing! : visibleItems;

  const onHeaderKey = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      setExpanded((v) => !v);
    }
  };

  return (
    <section
      aria-label="Todos"
      aria-hidden={isVanishing || undefined}
      className={cn(
        "mb-object-in relative z-[1] mx-auto mb-[-14px] w-[calc(100%-24px)] rounded-t-[19px] rounded-b-[14px] border border-b-0 pb-[14px] pt-[2px] sm:w-[calc(100%-32px)]",
        isVanishing && "mb-object-out",
      )}
      style={{
        backgroundColor: "var(--glass-frost-fill)",
        borderColor: "var(--glass-border)",
        backdropFilter: "var(--glass-blur-frost)",
        WebkitBackdropFilter: "var(--glass-blur-frost)",
        boxShadow: "var(--glass-shadow-1)",
      }}
    >
      {/* BORDER BEAM — active todo/plan container (Magic UI PRD §5);
          settles off with the plan so the resting card keeps its normal
          glass border. */}
      {anyActive && <BorderBeam />}
      {/* HEADER — whole row toggles; progress reads "N of M complete" */}
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        onKeyDown={onHeaderKey}
        className="flex min-h-[46px] w-full items-center gap-2.5 px-4 text-left outline-none transition-colors hover:bg-foreground/[0.035] focus-visible:ring-2 focus-visible:ring-primary/40"
      >
        <ListChecks className="h-[18px] w-[18px] shrink-0 text-muted-foreground" />
        <span className="text-sm font-semibold tracking-tight text-foreground/90">Todos</span>
        <span className="ml-auto whitespace-nowrap text-xs text-muted-foreground">
          {/* TRUE list counts (user PRD 2026-12-20 §5.4): rows may exit the
              active panel when they complete, but the progress readout
              stays honest to the full list until the panel itself
              dismisses. */}
          {doneCount} of {total} complete
        </span>
        <ChevronDown
          aria-hidden
          className={cn(
            "h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-300 [transition-timing-function:cubic-bezier(.2,.8,.2,1)] motion-reduce:transition-none",
            expanded && "rotate-180",
          )}
        />
      </button>

      {/* EXPANDABLE LIST — grid-rows 0fr→1fr height animation. Rows are
          READ-ONLY status readouts (the agent owns the statuses). */}
      <div
        className={cn(
          "grid transition-[grid-template-rows] duration-300 [transition-timing-function:cubic-bezier(.2,.8,.2,1)] motion-reduce:transition-none",
          expanded ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
        )}
      >
        <div className="min-h-0 overflow-hidden">
        <ul className="scrollbar-thin max-h-[205px] list-none overflow-y-auto overscroll-contain px-3 pb-2">
          {shown.map((item) => {
            const isDone = item.status === "done";
            const isActive = item.status === "in_progress";
            const isFailed = item.status === "not_done";
            // DONE-ROW EXIT — a completed row in its exit phase collapses
            // smoothly (todo-row-exit: height + padding + fade + drift).
            const isExiting = isDone && doneExiting.has(item.id);
            return (
                <li
                  key={item.id}
                  className={cn(
                    "flex min-h-10 w-full items-center gap-2.5 rounded-lg px-2 py-1 text-left text-[13px] text-foreground/80",
                    isExiting && "todo-row-exit",
                  )}
                >
                  {/* STATUS GLYPH — done: accent tick · in_progress: accent
                      striped spinner · pending: muted striped spinner ·
                      not_done: destructive cross. Agent-driven only. */}
                  <span
                    aria-hidden
                    className={cn(
                      "grid h-[17px] w-[17px] shrink-0 place-items-center rounded-full border-[1.5px] transition-colors duration-200",
                      isDone
                        ? "border-primary bg-primary"
                        : isActive
                          ? "border-primary/60"
                          : isFailed
                            ? "border-destructive/50"
                            : "border-muted-foreground/30",
                    )}
                  >
                    {isDone ? (
                      <svg viewBox="0 0 10 6" className="h-[6px] w-[9px] fill-none" data-glyph="done">
                        <path
                          d="M1 3l2.6 2.4L9 1"
                          stroke="var(--button-foreground, #fff)"
                          strokeWidth="1.6"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    ) : isFailed ? (
                      <svg viewBox="0 0 10 10" className="h-[7px] w-[7px] fill-none" data-glyph="failed">
                        <path
                          d="M2 2l6 6M8 2l-6 6"
                          stroke="var(--color-destructive, #e5484d)"
                          strokeWidth="1.6"
                          strokeLinecap="round"
                        />
                      </svg>
                    ) : (
                      <span
                        role="img"
                        aria-label={isActive ? "In progress" : "Pending"}
                        className="striped-spinner block"
                        data-accent={isActive || undefined}
                        style={{ width: 10, height: 10 }}
                      />
                    )}
                  </span>
                  <span
                    className={cn(
                      "min-w-0 flex-1",
                      isDone && "text-muted-foreground/70 line-through",
                      isFailed && "text-muted-foreground/80",
                    )}
                  >
                    {item.title}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </section>
  );
}
