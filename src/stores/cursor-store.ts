"use client";

import { create } from "zustand";
import { persist } from "zustand/middleware";

/**
 * Streaming cursor settings (user directive 2026-12-20: "remove the circle
 * with eye cursor and add a nicer one okay or totally remove cursor, add
 * settings to choose remove cursor or use custom svg cursor").
 *
 * The old CompanionCursor — a blinking circle face riding the streamed
 * text — is RETIRED. Its replacement, StreamCursor, reads THIS store:
 *
 *   "off"    → no cursor at all (the streaming tail is bare text)
 *   "caret"  → the built-in sleek caret (default — the "nicer one": a slim
 *              brand-colored beam with a soft terminal-style blink)
 *   "custom" → the user's own SVG, pasted in Settings → Appearance →
 *              Streaming cursor, rendered SANITIZED at the text tail
 *
 * Persisted so the choice survives reloads (same pattern as the companion
 * store).
 */

export type CursorMode = "off" | "caret" | "custom";

export interface CursorState {
  /** Which cursor rides the streaming tail. */
  mode: CursorMode;
  /** The user's custom SVG markup (raw string; sanitized at render). */
  customSvg: string;
  setMode: (mode: CursorMode) => void;
  setCustomSvg: (svg: string) => void;
}

export const useCursorStore = create<CursorState>()(
  persist(
    (set) => ({
      mode: "caret",
      customSvg: "",
      setMode: (mode) => set({ mode }),
      setCustomSvg: (customSvg) => set({ customSvg }),
    }),
    { name: "cursor-storage-v1" },
  ),
);
