"use client";

/**
 * ViewCodeButton — the small "View Code" affordance on each GenUI preview
 * (PRD §5). Opens the GenUI source editor for ITS block only — identity is
 * the block ordinal inside the hosting message, supplied by the caller.
 *
 * Visibility: always visible on touch devices; on pointer devices it
 * appears on hover/focus of the preview container (group/genui).
 */

import * as React from "react";
import { cn } from "@/lib/utils";

export function ViewCodeButton({
  onClick,
  edited,
}: {
  onClick: () => void;
  edited?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      aria-label="View GenUI code"
      className={cn(
        "border-border bg-background/90 text-muted-foreground hover:text-foreground absolute -top-2.5 right-2 z-20 flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold shadow-sm backdrop-blur transition-all",
        "opacity-100 md:opacity-0 md:pointer-events-none md:group-hover/genui:opacity-100 md:group-hover/genui:pointer-events-auto md:group-focus-within/genui:opacity-100 md:group-focus-within/genui:pointer-events-auto",
      )}
    >
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <polyline points="16 18 22 12 16 6" />
        <polyline points="8 6 2 12 8 18" />
      </svg>
      View Code
      {edited ? (
        <span className="bg-primary/15 text-primary rounded-full px-1.5 py-px text-[9.5px] font-bold">
          edited
        </span>
      ) : null}
    </button>
  );
}

export default ViewCodeButton;
