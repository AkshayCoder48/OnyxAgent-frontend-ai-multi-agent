"use client";

import * as React from "react";
import { toast } from "sonner";
import { Check, RotateCcw, Sparkles } from "lucide-react";

import { cn } from "@/lib/utils";
import {
  DEFAULT_BACKGROUND,
  DEFAULT_GLOW,
  DEFAULT_ORB_GLOW,
  FONT_KEY,
  readPersistedBackground,
  readPersistedGlow,
  readPersistedOrbGlow,
  resetAppearance,
  selectBackground,
  selectGlow,
  selectOrbGlow,
  clearBackground,
  clearGlow,
  relativeLuminance,
} from "@/lib/appearance";
import { Slider } from "@/components/ui/slider";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { StreamingAnimPicker } from "@/components/settings/streaming-anim-picker";
import { resetStreamingAnim } from "@/lib/streaming-motion";
import { useCursorStore } from "@/stores/cursor-store";
import { useChatHeaderStore } from "@/stores/chat-header-store";
import { sanitizeSvgMarkup } from "@/lib/sanitize-svg";
import { MorphGlyph } from "@/components/assistant-ui/elements/morph-glyph";
import { StreamCursor } from "@/components/assistant-ui/elements/stream-cursor";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

/**
 * Appearance — the ONE appearance surface (Appearance PRD §1 + 2026-12-23
 * PRD §7/§8).
 *
 *  · Background: the canvas color picker (§1.2) — default keeps the
 *    black + orange identity; every pick is contrast-validated by
 *    @/lib/appearance so text/icons/borders always read (§2). The app
 *    THEME now follows the background's luminance automatically (light
 *    canvas → light components; dark canvas → dark) — there is no
 *    separate theme picker anymore (2026-12-23 §7).
 *  · Background glow: the accent/glow-source color.
 *  · Orb glow intensity (§8): 0–100% slider scaling the background's
 *    ambient glow washes.
 *  · Reset appearance (§1.3): restores the default background, component
 *    colors and font size in place.
 *
 * The old brand-preset grid, the 50-scheme picker AND the light/dark/system
 * theme grid are gone.
 */

type FontSize = "sm" | "base" | "lg";

const FONT_SIZE_MAP: Record<FontSize, string> = {
  sm: "14px",
  base: "16px",
  lg: "18px",
};

/** Curated canvas swatches — the default identity first, then a few
 *  sensible warm/cool/neutral canvases (these are BACKGROUNDS, not accent
 *  themes; the accent stays orange regardless). */
const CANVAS_SWATCHES: { label: string; hex: string }[] = [
  { label: "Onyx (default)", hex: DEFAULT_BACKGROUND },
  { label: "Ember", hex: "#1a0a02" },
  { label: "Charcoal", hex: "#16161a" },
  { label: "Deep Sea", hex: "#04121c" },
  { label: "Forest", hex: "#0a1508" },
  { label: "Plum", hex: "#170a1c" },
  { label: "Wine", hex: "#1c070d" },
  { label: "Slate", hex: "#101418" },
  { label: "Paper", hex: "#f7f2ec" },
  { label: "Cloud", hex: "#eef1f4" },
];

/** Curated glow-source swatches — the brand orange first, then a few
 *  hues that read well as accents, then a row of LIGHT accents (2026-11-14
 *  directive: "add more light colors to select"). The glow color IS the
 *  accent: picking one retints the glow washes AND every accent-driven
 *  element (buttons, bubbles, switches, rings) — the canvas and component
 *  surfaces stay contrast-derived from the background. Light accents get
 *  dark ink on primary surfaces automatically (accentForeground picks by
 *  contrast ratio). */
const GLOW_SWATCHES: { label: string; hex: string }[] = [
  { label: "Onyx orange (default)", hex: DEFAULT_GLOW },
  { label: "Ember", hex: "#e5484d" },
  { label: "Magenta", hex: "#d6409f" },
  { label: "Violet", hex: "#8e4ec6" },
  { label: "Cyan", hex: "#0091ff" },
  { label: "Mint", hex: "#30a46c" },
  // Light accents — soft pastel glows for the dark canvases.
  { label: "Peach", hex: "#ffb26b" },
  { label: "Blush", hex: "#f7a4c4" },
  { label: "Lilac", hex: "#c9a6f5" },
  { label: "Sky", hex: "#8ecbff" },
  { label: "Seafoam", hex: "#7fe0bd" },
  { label: "Butter", hex: "#ffd98a" },
];

function isValidHex(v: string): boolean {
  return /^#?[0-9a-f]{6}$/i.test(v.trim());
}

function normalizeHex(v: string): string {
  const t = v.trim();
  return t.startsWith("#") ? t.toLowerCase() : `#${t.toLowerCase()}`;
}

export function SectionAppearance() {
  // Chat header visibility (PRD 2026-12-22) — persisted per browser.
  const chatHeaderHidden = useChatHeaderStore((st) => st.hidden);
  const setChatHeaderHidden = useChatHeaderStore((st) => st.setHidden);
  const [, setMounted] = React.useState(false);
  const [background, setBackground] = React.useState<string | null>(null);
  const [hexDraft, setHexDraft] = React.useState("");
  const [glow, setGlow] = React.useState<string | null>(null);
  const [glowDraft, setGlowDraft] = React.useState("");
  const [fontSize, setFontSize] = React.useState<FontSize>("base");
  const [orbGlow, setOrbGlow] = React.useState<number>(DEFAULT_ORB_GLOW);
  const [confirmReset, setConfirmReset] = React.useState(false);

  React.useEffect(() => {
    setMounted(true);
    // Seed from persistence — NORMALIZED (UI-stabilization PRD §11.5): the
    // persisted store may hold raw/un-normalized values (uppercase, no #)
    // from older writes; normalizing at the seed keeps the hex field, the
    // native picker and the live preview on ONE representation.
    const savedBg = readPersistedBackground();
    const bgSeed = savedBg ? normalizeHex(savedBg) : savedBg;
    setBackground(bgSeed);
    setHexDraft(bgSeed ?? DEFAULT_BACKGROUND);
    const savedGlow = readPersistedGlow();
    const glowSeed = savedGlow ? normalizeHex(savedGlow) : savedGlow;
    setGlow(glowSeed);
    setGlowDraft(glowSeed ?? DEFAULT_GLOW);
    const savedFont = (localStorage.getItem(FONT_KEY) as FontSize | null) ?? "base";
    setFontSize(savedFont);
    setOrbGlow(readPersistedOrbGlow());
    if (savedFont !== "base") {
      document.documentElement.style.fontSize = FONT_SIZE_MAP[savedFont];
    }
  }, []);

  function handleBackground(hex: string) {
    const normalized = normalizeHex(hex);
    setBackground(normalized);
    setHexDraft(normalized);
    selectBackground(normalized);
  }

  function handleDefaultBackground() {
    setBackground(null);
    setHexDraft(DEFAULT_BACKGROUND);
    clearBackground();
    toast.success("Default background restored");
  }

  function handleGlow(hex: string) {
    const normalized = normalizeHex(hex);
    setGlow(normalized);
    setGlowDraft(normalized);
    selectGlow(normalized);
  }

  function handleDefaultGlow() {
    setGlow(null);
    setGlowDraft(DEFAULT_GLOW);
    clearGlow();
    toast.success("Default glow restored");
  }

  function handleGlowDraftCommit() {
    // Blur/Enter: revert INVALID drafts (valid ones committed live).
    if (!isValidHex(glowDraft)) {
      setGlowDraft(glow ?? DEFAULT_GLOW);
      return;
    }
    if (glowDraft !== (glow ?? DEFAULT_GLOW)) {
      setGlowDraft(glow ?? DEFAULT_GLOW);
    }
  }

  function handleHexDraftCommit() {
    // Blur/Enter: revert INVALID drafts to the committed color (the valid
    // case already committed live in handleHexDraftChange).
    if (!isValidHex(hexDraft)) {
      setHexDraft(background ?? DEFAULT_BACKGROUND);
      return;
    }
    // Normalize the display of a committed value (e.g. "AB12CD" → #ab12cd).
    if (hexDraft !== (background ?? DEFAULT_BACKGROUND)) {
      setHexDraft(background ?? DEFAULT_BACKGROUND);
    }
  }

  // LIVE SYNC (UI-stabilization PRD §11.5): the moment the draft is a
  // COMPLETE valid hex, commit it — the native picker, the preview and the
  // applied theme all update in the same tick. The two controls can no
  // longer display different colors (the old commit-on-blur left the hex
  // field showing an uncommitted value while the picker showed the applied
  // one). Invalid intermediate input is simply not committed.
  function handleHexDraftChange(raw: string) {
    setHexDraft(raw);
    if (isValidHex(raw)) handleBackground(raw);
  }

  function handleGlowDraftChange(raw: string) {
    setGlowDraft(raw);
    if (isValidHex(raw)) handleGlow(raw);
  }

  function handleFont(value: string) {
    const size = value as FontSize;
    setFontSize(size);
    if (size === "base") {
      document.documentElement.style.removeProperty("font-size");
    } else {
      document.documentElement.style.fontSize = FONT_SIZE_MAP[size];
    }
    localStorage.setItem(FONT_KEY, size);
  }

  function handleReset() {
    if (!confirmReset) {
      setConfirmReset(true);
      return;
    }
    resetAppearance();
    resetStreamingAnim();
    setBackground(null);
    setHexDraft(DEFAULT_BACKGROUND);
    setGlow(null);
    setGlowDraft(DEFAULT_GLOW);
    setFontSize("base");
    setOrbGlow(DEFAULT_ORB_GLOW);
    setConfirmReset(false);
    toast.success("Appearance reset to defaults");
  }

  const isDefaultBg = background === null;
  const previewLuminance = relativeLuminance(isDefaultBg ? DEFAULT_BACKGROUND : background ?? DEFAULT_BACKGROUND);
  const previewInk = previewLuminance < 0.35 ? "#ffffff" : "#0b0200";

  return (
    <div className="space-y-8">
      {/* ── Background customization (PRD §1.2) ── */}
      <section className="space-y-3">
        <div>
          <h3 className="text-sm font-semibold">Background</h3>
          <p className="text-muted-foreground text-xs">
            The app canvas color. Text, icons and borders adapt automatically to stay readable.
          </p>
        </div>

        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          {/* Live preview chip — the canvas with its derived ink. */}
          <div
            aria-hidden
            className="flex h-11 w-full max-w-[220px] items-center gap-2.5 rounded-xl border px-3"
            style={{
              background: isDefaultBg ? DEFAULT_BACKGROUND : (background ?? DEFAULT_BACKGROUND),
              borderColor: "color-mix(in srgb, currentColor 14%, transparent)",
              color: previewInk,
            }}
          >
            <span className="text-xs font-semibold">Aa</span>
            <span className="bg-primary h-1.5 w-1.5 rounded-full" />
            <span className="text-[11px] opacity-70">
              {isDefaultBg ? "Default · Onyx" : background}
            </span>
          </div>

          <div className="flex items-center gap-2">
            {/* Native color picker — a compact swatch button, immediate
                apply. Rides ONE row with the hex input (no duplicate
                boxes): [swatch][hex]. */}
            <label
              className="relative inline-flex size-9 cursor-pointer items-center justify-center rounded-lg border border-border transition-colors hover:bg-accent/50"
              title="Pick a background color"
            >
              <span
                aria-hidden
                className="size-4 rounded-full border border-foreground/15 ring-1 ring-inset ring-border"
                style={{
                  background: isDefaultBg ? DEFAULT_BACKGROUND : (background ?? DEFAULT_BACKGROUND),
                }}
              />
              <input
                type="color"
                value={isDefaultBg ? DEFAULT_BACKGROUND : (background ?? DEFAULT_BACKGROUND)}
                onChange={(e) => handleBackground(e.target.value)}
                className="absolute inset-0 cursor-pointer opacity-0"
                aria-label="Background color picker"
              />
            </label>

            {/* Hex entry for exact colors. */}
            <input
              type="text"
              value={hexDraft}
              onChange={(e) => handleHexDraftChange(e.target.value)}
              onBlur={handleHexDraftCommit}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleHexDraftCommit();
                }
              }}
              spellCheck={false}
              maxLength={7}
              aria-label="Background hex color"
              className="border-input bg-background/40 h-9 w-[92px] rounded-lg border px-2.5 font-mono text-xs lowercase"
            />
          </div>
        </div>

        {/* Curated canvas swatches. */}
        <div className="flex flex-wrap gap-2">
          {CANVAS_SWATCHES.map((sw) => {
            const selected = !isDefaultBg && background === sw.hex;
            const isDefaultSwatch = sw.hex === DEFAULT_BACKGROUND && isDefaultBg;
            return (
              <button
                key={sw.hex}
                type="button"
                onClick={() =>
                  sw.hex === DEFAULT_BACKGROUND && isDefaultBg
                    ? handleDefaultBackground()
                    : handleBackground(sw.hex)
                }
                aria-label={sw.label}
                aria-pressed={selected || isDefaultSwatch}
                title={sw.label}
                className={cn(
                  "relative flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors",
                  selected || isDefaultSwatch
                    ? "border-primary text-foreground"
                    : "border-border hover:bg-accent/50",
                )}
              >
                <span
                  aria-hidden
                  className="size-4 rounded-full border border-foreground/15 ring-1 ring-inset ring-border"
                  style={{ background: sw.hex }}
                />
                {sw.label}
                {(selected || isDefaultSwatch) && <Check className="size-3.5" />}
              </button>
            );
          })}
        </div>

        <p className="text-muted-foreground/70 text-[11px] leading-relaxed">
          Applies instantly and persists across sessions. Components keep their own
          contrast-aware surfaces — your color never repaints buttons or icons.
        </p>
      </section>

      {/* ── Background glow (the glow-source color picker, 2026-11-14) ── */}
      <section className="space-y-3">
        <div>
          <h3 className="text-sm font-semibold">Background glow</h3>
          <p className="text-muted-foreground text-xs">
            The glow-source color — it tints the canvas glow washes AND every
            accent element (buttons, links, chat bubbles, switches, rings).
            Default: Onyx orange.
          </p>
        </div>

        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          {/* Live preview — the glow wash over the current canvas. */}
          <div
            aria-hidden
            className="relative flex h-14 w-full max-w-[220px] items-center gap-2.5 overflow-hidden rounded-xl border px-3"
            style={{
              /* UI-STABILIZATION PRD §11.6: the old 33%-alpha corner radial was
                  invisible on a 44px box ("almost completely flat") — a wider,
                  stronger wash keeps the glow legible in the preview. */
              background: `radial-gradient(150% 110% at 72% -10%, ${(glow ?? DEFAULT_GLOW) + "aa"}, transparent 65%), radial-gradient(90% 70% at 100% 100%, ${(glow ?? DEFAULT_GLOW) + "55"}, transparent 70%), ${isDefaultBg ? DEFAULT_BACKGROUND : background ?? DEFAULT_BACKGROUND}`,
              borderColor: "color-mix(in srgb, currentColor 14%, transparent)",
              color: previewInk,
            }}
          >
            <span className="text-xs font-semibold">Aa</span>
            <span className="text-[11px] opacity-70">
              {glow === null ? `Default · ${DEFAULT_GLOW}` : glow}
            </span>
          </div>

          <div className="flex items-center gap-2">
            {/* Native color picker — a compact swatch button, immediate
                apply. Rides ONE row with the hex input (no duplicate
                boxes): [swatch][hex]. */}
            <label
              className="relative inline-flex size-9 cursor-pointer items-center justify-center rounded-lg border border-border transition-colors hover:bg-accent/50"
              title="Pick a glow color"
            >
              <span
                aria-hidden
                className="size-4 rounded-full border border-foreground/15 ring-1 ring-inset ring-border"
                style={{ background: `radial-gradient(circle, #fff2 20%, transparent), ${glow ?? DEFAULT_GLOW}` }}
              />
              <input
                type="color"
                value={glow ?? DEFAULT_GLOW}
                onChange={(e) => handleGlow(e.target.value)}
                className="absolute inset-0 cursor-pointer opacity-0"
                aria-label="Glow color picker"
              />
            </label>

            {/* Hex entry for exact colors. */}
            <input
              type="text"
              value={glowDraft}
              onChange={(e) => handleGlowDraftChange(e.target.value)}
              onBlur={handleGlowDraftCommit}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleGlowDraftCommit();
                }
              }}
              spellCheck={false}
              maxLength={7}
              aria-label="Glow hex color"
              className="border-input bg-background/40 h-9 w-[92px] rounded-lg border px-2.5 font-mono text-xs lowercase"
            />
          </div>
        </div>

        {/* Curated glow swatches. */}
        <div className="flex flex-wrap gap-2">
          {GLOW_SWATCHES.map((sw) => {
            const selected = glow === sw.hex;
            const isDefaultSwatch = sw.hex === DEFAULT_GLOW && glow === null;
            return (
              <button
                key={sw.hex}
                type="button"
                onClick={() =>
                  isDefaultSwatch ? handleDefaultGlow() : handleGlow(sw.hex)
                }
                aria-label={sw.label}
                aria-pressed={selected || isDefaultSwatch}
                title={sw.label}
                className={cn(
                  "relative flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors",
                  selected || isDefaultSwatch
                    ? "border-primary text-foreground"
                    : "border-border hover:bg-accent/50",
                )}
              >
                <span
                  aria-hidden
                  className="size-4 rounded-full border border-foreground/15"
                  style={{ background: `radial-gradient(circle, #fff3 25%, transparent), ${sw.hex}` }}
                />
                {sw.label.replace(" (default)", "")}
                {(selected || isDefaultSwatch) && <Check className="size-3.5" />}
              </button>
            );
          })}
        </div>
      </section>

      {/* ── Orb glow intensity (PRD 2026-12-23 §8) ─────────────────────────
          Scales the BACKGROUND's ambient glow washes (the orb-like bloom
          behind the whole UI) — NOT the status pill. 0% = off, 100% = the
          full Orange Glass bloom. Applies instantly + persists. */}
      <section className="space-y-3">
        <div>
          <h3 className="flex items-center gap-1.5 text-sm font-semibold">
            <Sparkles className="text-primary size-3.5" aria-hidden />
            Orb glow intensity
            {/* Live value rides the header (UI-stabilization PRD §11.6): in
                the old justify-between label row it occupied a fixed
                mid-scale slot — at 100% it read as misaligned with the
                thumb (a thumb can never reach the track's extreme edge). */}
            <span className="text-muted-foreground ml-auto text-xs font-semibold tabular-nums">
              {orbGlow}%{orbGlow === DEFAULT_ORB_GLOW ? " · default" : ""}
            </span>
          </h3>
          <p className="text-muted-foreground text-xs">
            How strongly the background orb glows — its bloom, blur and ambient
            light across the app canvas. Applies instantly, persists across
            refreshes, works with every background color.
          </p>
        </div>

        <div className="sm:max-w-md space-y-3">
          <Slider
            value={[orbGlow]}
            min={0}
            max={100}
            step={1}
            onValueChange={(v) => {
              const next = v[0] ?? DEFAULT_ORB_GLOW;
              setOrbGlow(next);
              selectOrbGlow(next);
            }}
            aria-label="Orb glow intensity"
          />
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-muted-foreground">0% · off</span>
            <span className="text-muted-foreground">100% · max</span>
          </div>
          {/* Live bloom preview. The real canvas wash runs at 0.34 ×
              intensity (a subtle ambient); this box exaggerates 2.4× so the
              DIFFERENCE between 0/50/100 stays legible in a small preview
              (PRD §11.6 — the old 1:1 preview looked "almost completely
              flat"). */}
          <div
            aria-hidden
            className="relative h-14 overflow-hidden rounded-xl border"
            style={{
              borderColor: "color-mix(in srgb, currentColor 14%, transparent)",
              background:
                `radial-gradient(110% 130% at 50% 120%, color-mix(in srgb, ${glow ?? DEFAULT_GLOW} ${Math.min(85, Math.round(0.34 * orbGlow * 2.4))}%, transparent), transparent 75%), ` +
                (isDefaultBg ? DEFAULT_BACKGROUND : background ?? DEFAULT_BACKGROUND),
              color: previewInk,
            }}
          >
            <span className="absolute inset-x-0 bottom-1.5 text-center text-[10px] font-medium opacity-70">
              background bloom preview
            </span>
          </div>
        </div>
      </section>

      {/* ── Streaming animation (the motion-lab picker, 2026-11-14) ── */}
      <StreamingAnimPicker />

      {/* ── Streaming cursor (user directive 2026-12-20) ── */}
      <StreamingCursorSettings />

      {/* ── Chat header visibility (PRD 2026-12-22) ── */}
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div>
            <Label htmlFor="chat-header-hidden">Show chat header</Label>
            <p className="text-muted-foreground text-xs">
              The top bar with the chat title, menu and panels. Hide it for a
              maximized conversation view — the chat grows to fill the space
              and this setting applies to every chat.
            </p>
          </div>
          {/* Switch ON = header visible; the store's `hidden` is inverted. */}
          <Switch
            id="chat-header-hidden"
            checked={!chatHeaderHidden}
            onCheckedChange={(visible) => setChatHeaderHidden(!visible)}
          />
        </div>
      </section>

      {/* ── Font size (interface scaling) ── */}
      <section className="space-y-3">
        <div>
          <h3 className="text-sm font-semibold">Font size</h3>
          <p className="text-muted-foreground text-xs">
            Scales the entire interface. Defaults to <code>base</code> (16&nbsp;px).
          </p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="font-size">Size</Label>
          <Select value={fontSize} onValueChange={handleFont}>
            <SelectTrigger id="font-size" className="w-full sm:w-[200px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="sm">Small (14 px)</SelectItem>
              <SelectItem value="base">Base (16 px)</SelectItem>
              <SelectItem value="lg">Large (18 px)</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </section>

      {/* ── Reset appearance (PRD §1.3) ── */}
      <section className="space-y-3">
        <div>
          <h3 className="text-sm font-semibold">Reset appearance</h3>
          <p className="text-muted-foreground text-xs">
            Restore the default background, component colors and text size.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleReset}
            onBlur={() => setConfirmReset(false)}
            className={cn(
              "inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors",
              confirmReset
                ? "border-destructive/50 bg-destructive/10 text-destructive"
                : "border-border hover:bg-accent/50",
            )}
            aria-live="polite"
          >
            <RotateCcw className="size-3.5" aria-hidden />
            {confirmReset ? "Tap again to confirm" : "Reset appearance"}
          </button>
        </div>
      </section>

      {/* Orb customization removed (user directive 2026-11-14) — the orb
          keeps its default reactions everywhere; the settings block and its
          persisted key (onyx-orb-personality, wiped at boot) are gone. */}
    </div>
  );
}

/**
 * StreamingCursorSettings (user directive 2026-12-20: "remove the circle
 * with eye cursor and add a nicer one okay or totally remove cursor, add
 * settings to choose remove cursor or use custom svg cursor") — the
 * retired blinking-face CompanionCursor's replacement: choose what rides
 * the streaming text tail.
 *
 *   Off         — no cursor (bare text tail)
 *   Caret       — the slim brand-colored beam (default; the "nicer one")
 *   Custom SVG   — paste any SVG; it is rendered STRICTLY SANITIZED
 *                 (script / event handlers / external hrefs are stripped
 *                 before the markup ever reaches the DOM)
 *
 * Includes a live preview line so the choice is visible before closing
 * settings.
 */
const CURSOR_MODES = [
  { id: "off", label: "Off" },
  { id: "caret", label: "Caret" },
  { id: "custom", label: "Custom SVG" },
] as const;

function StreamingCursorSettings() {
  const mode = useCursorStore((s) => s.mode);
  const customSvg = useCursorStore((s) => s.customSvg);
  const setMode = useCursorStore((s) => s.setMode);
  const setCustomSvg = useCursorStore((s) => s.setCustomSvg);
  const [svgDraft, setSvgDraft] = React.useState<string | null>(null);
  const [mounted, setMounted] = React.useState(false);

  // Hydration-safe: the persisted choice only affects the client render.
  React.useEffect(() => setMounted(true), []);

  const draft = svgDraft ?? customSvg;
  const customValid = mounted && mode === "custom" && sanitizeSvgMarkup(draft) !== null;

  return (
    <section className="space-y-3">
      <div>
        <h3 className="text-sm font-semibold">Streaming cursor</h3>
        <p className="text-muted-foreground text-xs">
          What rides the answer while it streams — the old blinking-face cursor is
          gone. Pick a clean caret, nothing at all, or your own SVG (sanitized
          automatically).
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        {CURSOR_MODES.map((m) => {
          const active = mounted && mode === m.id;
          return (
            <button
              key={m.id}
              type="button"
              onClick={() => setMode(m.id)}
              aria-pressed={active}
              className={cn(
                "flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors",
                active
                  ? "border-primary text-foreground"
                  : "border-border hover:bg-accent/50",
              )}
            >
              {active && <Check className="size-3.5" />}
              {m.label}
            </button>
          );
        })}
      </div>

      {mounted && mode === "custom" ? (
        <div className="space-y-2">
          <Label htmlFor="cursor-svg">Your SVG</Label>
          <Textarea
            id="cursor-svg"
            value={draft}
            onChange={(e) => {
              setSvgDraft(e.target.value);
              setCustomSvg(e.target.value);
            }}
            placeholder={'<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="M12 2 L22 22 L2 22 Z"/></svg>'}
            rows={4}
            spellCheck={false}
            className="font-mono text-[11px]"
          />
          <p className="text-muted-foreground text-[11px]">
            {draft.trim() === ""
              ? "Paste a small SVG — it renders at text height, right after the latest streamed letter."
              : customValid
                ? "Valid SVG — script tags, event handlers and external links are stripped automatically."
                : "This doesn't parse as an SVG yet — while it's invalid the caret cursor is used instead."}
          </p>
        </div>
      ) : null}

      {/* Live preview — the tail of a streaming answer with the active
          cursor, plus the status pill's morphing glyph so the whole
          liveness language is visible in one place. */}
      <div className="border-border/70 bg-background/40 flex items-center gap-2.5 rounded-xl border px-3 py-2.5 text-sm">
        <MorphGlyph size={13} />
        <span className="text-muted-foreground">Working…</span>
        <span className="text-foreground/80 ml-2">
          Writing the answer
          {/* Preview caret — token color (bg-primary) + a smooth, always-on
              CSS blink (animate-pulse) so it stays clearly visible on every
              accent; width/shape come from StreamCursor (≥1.5px beam). */}
          {mounted ? <StreamCursor className="animate-pulse" /> : null}
        </span>
      </div>
    </section>
  );
}

export default SectionAppearance;
