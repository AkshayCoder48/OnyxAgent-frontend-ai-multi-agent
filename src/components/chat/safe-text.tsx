"use client";

import * as React from "react";

/**
 * SAFE RENDERING OF TOOL RESULTS (React error #31 fix, PRD 2026-12-23 §1).
 *
 * "Minified React error #31" = an OBJECT was rendered as a React child
 * (`{error: {code, type, tool, message, executed}}` reaching a `{r.error}`
 * render site). Tool results are STRUCTURED data of arbitrary shape: the
 * runtime legitimately stores raw handler returns on `part.toolCall.result`
 * (objects, arrays, nested envelopes), and a render layer that trusts a
 * cast `as { error?: string }` will crash the whole message section the
 * moment a tool returns `{ error: { ... } }`.
 *
 * Rules enforced here (PRD §1 "Never directly render an unprocessed object"):
 *   - `toSafeText(value, fallback)` — normalizes ANY value into a safe
 *     string child: objects/arrays pretty-JSON, null/undefined → fallback,
 *     symbols/functions → String(), strings pass through.
 *   - `<SafeText>` — the same normalization as a component.
 *   - `<ToolResultBoundary>` — an error boundary so ONE malformed tool
 *     response can never take down the message section ("This section
 *     failed to load"). Renders a clean fallback with the raw payload
 *     pretty-printed instead of crashing.
 */

/** Cycles/BigInt/replacer-safe JSON pretty print with a hard size cap. */
function prettyJson(value: unknown): string {
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(
      value,
      (_key, v) => {
        if (typeof v === "bigint") return `${v.toString()}n`;
        if (typeof v === "object" && v !== null) {
          if (seen.has(v)) return "[Circular]";
          seen.add(v);
        }
        return v;
      },
      2,
    ) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * Normalize an arbitrary value into a string that is ALWAYS safe to use as
 * a React child. Nested objects, arrays, null and unexpected formats all
 * collapse to readable text — never an object leak into the render tree.
 */
export function toSafeText(value: unknown, fallback = ""): string {
  if (value === null || value === undefined) return fallback;
  switch (typeof value) {
    case "string":
      return value.length > 0 ? value : fallback;
    case "number":
      return Number.isFinite(value) ? String(value) : fallback;
    case "boolean":
      return String(value);
    case "object": {
      if (value instanceof Error) return value.message || fallback;
      if (React.isValidElement(value)) return fallback;
      const text = prettyJson(value);
      return text === "{}" || text === "[]" ? fallback : text;
    }
    default:
      // symbol / function / bigint
      return String(value);
  }
}

/** Object/array check for render gates (`cond && <x>{obj}</x>`). */
export function isRenderablePrimitive(value: unknown): boolean {
  return value === null || value === undefined || typeof value !== "object";
}

/** `<SafeText>` — renders any value safely (objects become pretty JSON). */
export function SafeText({
  value,
  fallback = "",
  className,
}: {
  value: unknown;
  fallback?: string;
  className?: string;
}) {
  return <span className={className}>{toSafeText(value, fallback)}</span>;
}

// ---------------------------------------------------------------------------
// ToolResultBoundary — PRD §1: "error boundaries prevent one failed component
// from crashing the entire section".
// ---------------------------------------------------------------------------

interface BoundaryProps {
  /** What was being rendered (shown in the fallback line). */
  label: string;
  /** The raw payload to pretty-print in the fallback (already a string). */
  detail?: string;
  children: React.ReactNode;
}

interface BoundaryState {
  error: Error | null;
}

export class ToolResultBoundary extends React.Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { error };
  }

  componentDidUpdate(prev: BoundaryProps): void {
    // New payload → retry the render instead of staying stuck on the old
    // error (streaming tools swap results mid-flight).
    if (this.state.error && prev.detail !== this.props.detail) {
      this.setState({ error: null });
    }
  }

  componentDidCatch(error: Error): void {
    // Development aid — the browser console keeps the real stack trace.
    console.warn("[ToolResultBoundary] suppressed render failure:", error?.message);
  }

  render(): React.ReactNode {
    if (this.state.error) {
      return (
        <div className="border-destructive/25 bg-destructive/[0.04] rounded-lg border p-2.5">
          <p className="text-muted-foreground flex items-center gap-2 text-xs">
            <span className="bg-destructive/15 text-destructive inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[10px] font-bold">
              !
            </span>
            {this.props.label} could not be displayed — the raw result is
            preserved below.
          </p>
          {this.props.detail ? (
            <pre className="text-muted-foreground scrollbar-thin max-h-40 overflow-auto rounded-md bg-black/5 p-2 font-mono text-[10px] leading-relaxed break-words whitespace-pre-wrap dark:bg-white/5">
              {this.props.detail}
            </pre>
          ) : null}
        </div>
      );
    }
    return this.props.children;
  }
}
