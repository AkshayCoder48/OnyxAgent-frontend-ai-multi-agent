"use client";

import * as React from "react";
import { Check, Play, RotateCcw } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  STREAMING_ANIMATIONS,
  readPersistedStreamingAnim,
  selectStreamingAnim,
} from "@/lib/streaming-motion";

/**
 * STREAMING ANIMATION PICKER (uploaded "Streaming Motion Lab" spec) —
 * the Settings → Appearance control that selects which of the 24
 * word-by-word reveals the chat stream plays.
 *
 * - The PREVIEW pane renders a sample sentence with the real engine
 *   markup (`.wf` word spans, one-shot CSS animation at mount) inside a
 *   container carrying `data-stream-anim` — the exact selector path the
 *   live stream uses, so what you see is what streams.
 * - Selecting persists via @/lib/streaming-motion (localStorage + the
 *   html attribute swap — pure CSS, no React re-render of the chat).
 * - "Default" clears the override: the app's own mixed blur settle.
 */

const SAMPLE =
  "Every word arrives with clarity — a smooth, fluid reading experience.";

const PREVIEW_WORD_STAGGER_MS = 110;
const PREVIEW_WORD_DURATION_MS = 420;

/** The preview pane — REMOUNTS on playKey, so the cascade always starts
 *  fresh (state resets to 0 with the component, no effect-time resets). */
function PreviewWords({ words }: { words: string[] }) {
  const [revealed, setRevealed] = React.useState(0);

  // Staggered reveal — mount word i at i * STAGGER; all words end visible.
  // Timer callbacks only (never a synchronous setState in the effect).
  React.useEffect(() => {
    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const timers: ReturnType<typeof setTimeout>[] = [];
    if (reduced) {
      // Reduced motion: no cascade — show the sentence statically.
      timers.push(setTimeout(() => setRevealed(words.length), 0));
    } else {
      words.forEach((_, i) => {
        timers.push(setTimeout(() => setRevealed(i + 1), i * PREVIEW_WORD_STAGGER_MS));
      });
    }
    return () => {
      for (const t of timers) clearTimeout(t);
    };
  }, [words]);

  return (
    <>
      {words.slice(0, revealed).map((w, i) => (
        <span key={i}>
          <span className="wf" style={{ animationDuration: `${PREVIEW_WORD_DURATION_MS}ms` }}>
            {w}
          </span>{" "}
        </span>
      ))}
      {revealed < words.length && (
        <Play className="text-muted-foreground/50 inline size-3.5 animate-pulse" aria-hidden />
      )}
    </>
  );
}

/** Motion-character groups for display (UI-stabilization PRD §11.7): the
 *  old flat 25-chip row dumped every preset into dense rows with no
 *  structure. Grouping is presentational ONLY — ids, order of definition
 *  and the engine are untouched. */
const ANIM_GROUPS: readonly { label: string; ids: readonly string[] }[] = [
  {
    label: "Gentle fades",
    ids: ["a1", "a2", "a7", "a3", "a20", "a9"],
  },
  {
    label: "Slide & drift",
    ids: ["a5", "a6", "a10", "a16", "a22", "a15"],
  },
  {
    label: "Typewriter & scan",
    ids: ["a4", "a23"],
  },
  {
    label: "Pop & scale",
    ids: ["a13", "a18", "a21", "a11"],
  },
  {
    label: "Wave & glow",
    ids: ["a8", "a12", "a19", "a17", "a14", "a24"],
  },
];

export function StreamingAnimPicker() {
  // undefined = not read yet (SSR-safe placeholder); null = the default.
  const [selected, setSelected] = React.useState<string | null | undefined>(undefined);
  const [playKey, setPlayKey] = React.useState(0);
  const words = React.useMemo(() => SAMPLE.split(/\s+/), []);

  React.useEffect(() => {
    // Deferred one tick (SSR-safe mount read; never a sync cascade).
    const t = setTimeout(() => setSelected(readPersistedStreamingAnim()), 0);
    return () => clearTimeout(t);
  }, []);

  const choose = (id: string | null) => {
    setSelected(id);
    selectStreamingAnim(id);
    setPlayKey((k) => k + 1); // replay the preview with the new animation
  };

  const selectedLabel =
    selected === undefined
      ? "…"
      : selected === null
        ? "Default (mixed blur settle)"
        : (STREAMING_ANIMATIONS.find((a) => a.id === selected)?.label ?? "Default");

  return (
    <section className="space-y-3" aria-label="Streaming animation">
      <div>
        <h3 className="text-sm font-semibold">Streaming animation</h3>
        <p className="text-muted-foreground text-xs">
          How streamed words appear in chat answers and thinking. Applies instantly — pick one and watch the preview.
        </p>
      </div>

      {/* PREVIEW — the real engine markup (.wf spans) under the selected
          animation's attribute. key={playKey} remounts for a clean replay.
          The selected label + Replay ride an attached header row so they
          read as PART of the preview, not floating between sections. */}
      <div
        data-stream-anim={selected ?? undefined}
        className="bg-foreground/[0.03] overflow-hidden rounded-xl border border-dashed"
      >
        <div className="flex items-center justify-between gap-2 border-b rounded-lg bg-muted/30 px-3 py-2">
          <p className="text-muted-foreground text-xs" aria-live="polite">
            Preview · <span className="text-foreground font-medium">{selectedLabel}</span>
          </p>
          <button
            type="button"
            onClick={() => setPlayKey((k) => k + 1)}
            className="border-border hover:bg-accent/50 inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors"
          >
            <RotateCcw className="size-3" aria-hidden />
            Replay
          </button>
        </div>
        <div className="min-h-[86px] p-4 text-sm leading-[1.9] tracking-tight">
          <PreviewWords key={playKey} words={words} />
        </div>
      </div>

      {/* OPTIONS — Default + the lab's 24 reveals, grouped by motion
          character (PRD §11.7): labelled groups, roomier chips, an explicit
          Check on the selected preset. */}
      <div className="space-y-3" role="group" aria-label="Streaming animation options">
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            aria-pressed={selected === null}
            onClick={() => choose(null)}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs transition-colors",
              selected === null
                ? "border-primary/60 bg-primary/15 text-foreground font-medium"
                : "border-border text-muted-foreground hover:bg-accent/50 hover:text-foreground",
            )}
          >
            {selected === null && <Check className="size-3" aria-hidden />}
            Default
          </button>
        </div>
        {ANIM_GROUPS.map((group) => {
          const anims = group.ids
            .map((id) => STREAMING_ANIMATIONS.find((a) => a.id === id))
            .filter((a): a is (typeof STREAMING_ANIMATIONS)[number] => !!a);
          if (anims.length === 0) return null;
          return (
            <div key={group.label}>
              <p className="text-muted-foreground/70 mb-1.5 font-mono text-[10px] font-medium tracking-[0.14em] uppercase">
                {group.label}
              </p>
              <div className="flex flex-wrap gap-2">
                {anims.map((anim) => {
                  const isSelected = selected === anim.id;
                  return (
                    <button
                      key={anim.id}
                      type="button"
                      aria-pressed={isSelected}
                      title={anim.label}
                      onClick={() => choose(anim.id)}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs transition-colors",
                        isSelected
                          ? "border-primary/60 bg-primary/15 text-foreground font-medium"
                          : "border-border text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                      )}
                    >
                      {isSelected && <Check className="size-3" aria-hidden />}
                      {anim.label}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
