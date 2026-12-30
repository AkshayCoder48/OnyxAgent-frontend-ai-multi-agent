"use client";

import { memo, useState, useRef, useEffect, useCallback, useMemo } from "react";
import { Button } from "@/components/ui";
import { ArrowUp, Loader2, Paperclip, Square } from "lucide-react";
import { type FileUploadResponse, uploadFile } from "@/lib/file-api";
import {
  BUILTIN_COMMANDS,
  matchTypedCommand,
  searchCommands,
  type SlashCommand,
  type SlashCommandContext,
} from "./slash-commands";
import { SlashCommandPalette } from "./slash-command-palette";
import { FileCard, FileCardImage } from "./file-card";
import { getFileUrl } from "@/lib/file-api";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import {
  ComposerQuotePreview,
  ComposerVoice,
  ComposerVoiceButton,
} from "@/components/assistant-ui/elements";
import { ChatControls } from "./chat-controls";
import { RunnerIndicator } from "./runner-indicator";
import { useDictation } from "@/hooks/use-dictation";
import { useMobileKeyboard } from "@/hooks/use-mobile-keyboard";
import { useQuoteStore } from "@/stores";
import { getPrivateKeyboardProps } from "@/lib/chat/privacy";

interface ChatInputProps {
  onSend: (message: string, fileIds?: string[], files?: FileUploadResponse[]) => void;
  disabled?: boolean;
  isProcessing?: boolean;
  /** When set, a stop control replaces the send button while processing. */
  onStop?: () => void;
  /** BACKGROUND EXECUTION PHASE: "running" → the primary submit morphs
   *  into the Stop square (the sandbox run can be cancelled from here).
   *  STOP ONLY (user directive): Pause/Resume are not in the prompt box —
   *  Settings → E2B owns the sandbox lifecycle controls. */
  bgExecutionPhase?: "running" | "paused";
  /** Local actions for slash commands. Wire from <ChatContainer>. */
  slashContext?: SlashCommandContext;
  /** Effective slash commands (built-ins + user customs, after overrides). */
  commands?: SlashCommand[];
  /** Live-connection state — surfaces an offline chip when disconnected. */
  isConnected?: boolean;
  /** Model routing (composer bottom bar). Provider is structurally the
   *  custom-provider row — at minimum its routing id. */
  onModelChange?: (model: string | null) => void;
  onProviderSelect?: (provider: { id: string } | null) => void;
  onTemperatureChange?: (value: number | null) => void;
  onThinkingEffortChange?: (value: "low" | "medium" | "high" | null) => void;
  /** P0 Keyboard Privacy: true in Hidden Chats and Temporary Chats to disable
   *  personalized keyboard learning / autocomplete / autocorrect / spellcheck.
   *  False/omitted in normal saved chats (existing behavior unchanged). */
  privateKeyboard?: boolean;
  /** Composer placeholder. "Message OnyxAgent…" on a brand-new empty chat,
   *  "Reply to OnyxAgent…" once a conversation exists. */
  placeholder?: string;
  /** CONTEXT FULL (user-directed context management): the projected context
   *  of the next request has reached 100% of the selected model's window.
   *  Sending is BLOCKED (the send button disables + Enter shows the
   *  explanation) — the user must Compress (the meter's button) or pick a
   *  larger-context model. Typing stays enabled so drafts survive. */
  contextBlocked?: boolean;
}

/**
 * Composer (PRD §5 — complete redesign):
 *
 *   ┌───────────────────────────────────────┐
 *   │ quote / attachment previews            │
 *   │ multiline textarea (auto-expand)       │
 *   ├───────────────────────────────────────┤
 *   │ [📎] [🎤]  …offline  ⟨model ▾⟩  [➤/⏹] │  ← bottom control bar
 *   └───────────────────────────────────────┘
 *
 *  · ONE unified container (the .composer-dock) — no nested borders, no
 *    white outline, no double focus rings; the dock owns the border + the
 *    acc focus glow.
 *  · The old bottom strip (Live pill · Context N% · ⏎ hint + its
 *    separator line) is REMOVED (§5.1) — controls live in the composer's
 *    own bottom bar now; the connection surfaces ONLY as an offline chip.
 *  · Textarea gets the full width; height animates (mb-height) between
 *    40px and 200px, internal scroll beyond.
 *  · Send ⇄ Stop morph through the icon-swap cross-fade (§5.4).
 *  · Attachment previews stagger in and animate out (§5.5).
 *
 * PERF (streaming PRD): memoized — ChatUI re-renders on every store flush
 * while a turn streams; with stable props (sendMessage, onStop, memoized
 * slashContext, query-cached commands) the composer skips per-token
 * re-renders entirely, so typing stays responsive during active streaming.
 * Its own local state (text, attachments) still updates normally.
 */
export const ChatInput = memo(function ChatInput({
  onSend,
  disabled,
  isProcessing,
  onStop,
  bgExecutionPhase,
  slashContext,
  commands,
  isConnected = true,
  onModelChange,
  onProviderSelect,
  onTemperatureChange,
  onThinkingEffortChange,
  privateKeyboard = false,
  placeholder = "Reply to OnyxAgent… or type / for commands",
  contextBlocked = false,
}: ChatInputProps) {
  const privateKeyboardProps = useMemo(
    () => getPrivateKeyboardProps(Boolean(privateKeyboard)),
    [privateKeyboard],
  );
  const [message, setMessage] = useState("");
  const [attachedFiles, setAttachedFiles] = useState<FileUploadResponse[]>([]);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [paletteIndex, setPaletteIndex] = useState(0);
  const [sendPulse, setSendPulse] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { isMobile, isKeyboardActive: mobileKeyboardOpen } = useMobileKeyboard(formRef);

  // QUOTED REPLY (assistant-ui "Quote" element flow): text quoted from an
  // assistant message rides above the composer until sent (or dismissed).
  const quote = useQuoteStore((s) => s.quote);
  const clearQuote = useQuoteStore((s) => s.clearQuote);

  // DICTATION (assistant-ui "Dictation" element, PRD §23): tapping the mic
  // swaps the textarea for a live waveform; the finalized transcript lands
  // as composer text after a brief "Transcribing" settle. `isProcessing`
  // deliberately does NOT gate the mic — users can compose the next message
  // while the AI works, same as typing.
  const handleDictationText = useCallback((text: string) => {
    setMessage((prev) => (prev ? `${prev} ${text}` : text));
    // The textarea remounts in the same commit — focus it once text lands.
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, []);
  const dictation = useDictation({ onFinalText: handleDictationText });

  const showPalette = !!slashContext && message.startsWith("/") && !message.includes("\n");
  const allCommands = commands ?? BUILTIN_COMMANDS;
  const filteredCommands = useMemo(
    () => (showPalette ? searchCommands(allCommands, message) : []),
    [showPalette, message, allCommands],
  );

  useEffect(() => {
    setPaletteIndex(0);
  }, [filteredCommands.length, message]);

  useEffect(() => {
    // Only auto-focus on desktop when a response finishes; on mobile, forcing
    // focus programmatically pops or churns the software keyboard unexpectedly.
    if (!isProcessing && !isMobile && textareaRef.current) {
      textareaRef.current.focus();
    }
  }, [isProcessing, isMobile]);

  // Auto-resize textarea — MEASURED HEIGHT, ANIMATED (PRD §20 seamless
  // motion: the resize must never snap). Two-phase write: restore the
  // previous px height, then flip to the newly measured one on the next
  // frame so the CSS height transition (.mb-height) interpolates between
  // the two instead of jumping (a direct auto→px flip can't transition).
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const prev = el.style.height;
    el.style.height = "auto";
    const next = `${Math.min(el.scrollHeight, 200)}px`;
    if (prev && prev !== next) {
      el.style.height = prev;
      const raf = requestAnimationFrame(() => {
        el.style.height = next;
      });
      return () => cancelAnimationFrame(raf);
    }
    el.style.height = next;
    // Re-measure also when dictation toggles, so a remounted textarea (voice
    // surface swapped out) regains the height its content needs.
  }, [message, dictation.active]);

  // Prompt-submission pulse (PRD §20): a subtle scale/blur breath on the
  // composer as the message leaves (.mb-send-pulse). Toggling the class
  // off→on across two frames restarts the one-shot animation on every send.
  const pulseComposer = useCallback(() => {
    setSendPulse(false);
    requestAnimationFrame(() => requestAnimationFrame(() => setSendPulse(true)));
  }, []);

  /** Extract the argument text after an argument-taking command token
   *  (`/image a red dragon` → "a red dragon"). Matches the command's name or
   *  one of its aliases as the first token of the current input. */
  const argsForCommand = useCallback(
    (cmd: SlashCommand, raw: string): string => {
      const tokens = raw.replace(/^\/+/, "").trim();
      const first = tokens.split(/\s+/)[0]?.toLowerCase() ?? "";
      const isMatch = [cmd.name, ...(cmd.aliases ?? [])].some(
        (s) => first === s.toLowerCase(),
      );
      if (!isMatch) return "";
      return tokens.slice(first.length).trim();
    },
    [],
  );

  /** Guarded send — the ONLY path to the AI. When the projected context of
   *  the next request has hit 100% of the selected model's window, every
   *  send-shaped action (message, slash-command prompt, /image shorthand)
   *  is blocked with the explanation; client-side commands (/clear, /new,
   *  settings…) still run — they never touch the context. Typing stays
   *  enabled so drafts survive. Returns false when blocked (the caller
   *  keeps its draft). */
  const guardedSend = useCallback(
    (outgoing: string, fileIds?: string[], files?: FileUploadResponse[]): boolean => {
      if (contextBlocked) {
        toast.error(
          "Context is full — compress the conversation (the Compress button above the composer) or switch to a larger-context model to continue.",
        );
        return false;
      }
      onSend(outgoing, fileIds, files);
      return true;
    },
    [contextBlocked, onSend],
  );

  const runSlashCommand = useCallback(
    (cmd: SlashCommand, argsOverride?: string) => {
      if (cmd.action.kind === "client") {
        // ARGUMENT-TAKING COMMANDS (e.g. /image): the remainder of the input
        // line rides along as ctx.args — either the TYPED remainder (from
        // matchTypedCommand, e.g. "/askbeforeexec on" → "on") or the
        // palette-derived one. With NO argument: commands where an empty
        // argument is meaningful (argsOptional, e.g. bare /askbeforeexec)
        // still run; the rest only show a hint (the user just typed
        // "/image").
        if (cmd.takesArgs) {
          const args = argsOverride !== undefined ? argsOverride : argsForCommand(cmd, message);
          if (!args && !cmd.argsOptional) {
            toast.info(
              `Add a prompt after the command — e.g. /${cmd.name} a red dragon on a cliff at sunset`,
            );
            return;
          }
          cmd.action.run({ ...slashContext!, args: args ?? "" });
          setMessage("");
          return;
        }
        cmd.action.run(slashContext!);
        setMessage("");
        return;
      }
      const fileIds = attachedFiles.length > 0 ? attachedFiles.map((f) => f.id) : undefined;
      const files = attachedFiles.length > 0 ? attachedFiles : undefined;
      if (!guardedSend(cmd.action.replaceWith, fileIds, files)) return;
      setMessage("");
      setAttachedFiles([]);
      pulseComposer();
    },
    [attachedFiles, guardedSend, slashContext, pulseComposer, argsForCommand, message],
  );

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (showPalette && filteredCommands[paletteIndex]) {
      runSlashCommand(filteredCommands[paletteIndex]);
      return;
    }
    const trimmed = message.trim();
    if (!trimmed && attachedFiles.length === 0) return;
    if (disabled) return;

    // TYPED SLASH COMMAND (user report 2026-12-23: "/askbeforeexec on" hit
    // Enter and fell through to the MODEL as a plain chat message — the
    // palette's prefix filter cannot match a query that includes arguments,
    // so the model "pretended" the feature while nothing actually toggled).
    // Parse the FIRST TOKEN exactly: if it names a real command (or alias),
    // run that command locally with the typed remainder as its args — the
    // raw command line NEVER reaches the model. Unknown /commands keep the
    // legacy behavior (sent as text) so user-defined prompts like /explain
    // with extra words still work as messages.
    const typed = matchTypedCommand(allCommands, trimmed);
    if (typed) {
      runSlashCommand(typed.command, typed.args);
      return;
    }

    // `/image <prompt>` typed WITHOUT picking from the palette (paste +
    // Enter, or the palette filtered out) still routes through the direct
    // generator — doSend's /image intercept owns the handling.
    const imageShorthand = trimmed.match(/^\/(?:image|img)\s+([\s\S]+)$/i);
    if (imageShorthand) {
      const fileIds = attachedFiles.length > 0 ? attachedFiles.map((f) => f.id) : undefined;
      const files = attachedFiles.length > 0 ? attachedFiles : undefined;
      if (!guardedSend(trimmed, fileIds, files)) return;
      setMessage("");
      setAttachedFiles([]);
      clearQuote();
      pulseComposer();
      return;
    }

    // A quoted reply carries the quoted assistant text as a markdown
    // blockquote prefix — the user bubble renders it as a styled quote
    // block, and the AI sees exactly what's being referenced.
    const quotedPrefix = quote
      ? `> ${quote.text.replace(/\n/g, "\n> ")}\n\n`
      : "";
    const outgoing = `${quotedPrefix}${trimmed || "Analyze the attached file(s)"}`;

    const fileIds = attachedFiles.length > 0 ? attachedFiles.map((f) => f.id) : undefined;
    const files = attachedFiles.length > 0 ? attachedFiles : undefined;
    if (!guardedSend(outgoing, fileIds, files)) return;
    setMessage("");
    setAttachedFiles([]);
    clearQuote();
    pulseComposer();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // IME COMPOSITION GUARD (2026-12-21 bug-hunt): with a Chinese/Japanese/
    // Korean IME, pressing Enter to CONFIRM THE CANDIDATE fires keydown with
    // isComposing === true (and keyCode 229). Without this guard the handler
    // preventDefault()ed the IME confirmation AND submitted the raw
    // romanization ("ni hao" instead of "你好") — broken message sending for
    // every CJK user, and ArrowUp/Down/Tab/Escape were hijacked mid-composition
    // as well. The key belongs to the IME, not the app.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (showPalette && filteredCommands.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setPaletteIndex((i) => (i + 1) % filteredCommands.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setPaletteIndex((i) => (i - 1 + filteredCommands.length) % filteredCommands.length);
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        const cmd = filteredCommands[paletteIndex];
        if (cmd) setMessage("/" + cmd.name + " ");
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMessage("");
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSubmit(e);
    }
  };

  // ATTACHMENT REMOVAL (PRD §5.5): the card first animates out (a 160ms
  // scale/fade), then leaves the list — the remaining cards reflow inside
  // the same layout transition instead of snapping.
  const [removingIds, setRemovingIds] = useState<Set<string>>(new Set());
  const removeFile = useCallback((fileId: string) => {
    setRemovingIds((prev) => new Set(prev).add(fileId));
    window.setTimeout(() => {
      setAttachedFiles((prev) => prev.filter((f) => f.id !== fileId));
      setRemovingIds((prev) => {
        const next = new Set(prev);
        next.delete(fileId);
        return next;
      });
    }, 170);
  }, []);

  const handleFileSelect = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileInput = e.target;
    const fileList = fileInput.files;
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    fileInput.value = "";

    setUploadingCount((c) => c + files.length);
    let success = 0;
    let failed = 0;
    for (const file of files) {
      try {
        const uploaded = await uploadFile(file);
        setAttachedFiles((prev) => [...prev, uploaded]);
        success++;
      } catch (err) {
        failed++;
        const msg = err instanceof Error ? err.message : "Unknown error";
        console.error("[chat-input] Failed to upload file:", file.name, err);
        toast.error(`Failed to attach ${file.name}: ${msg}`);
      } finally {
        setUploadingCount((c) => Math.max(0, c - 1));
      }
    }
    if (success > 0 && failed === 0) {
      toast.success(`Attached ${success} file${success !== 1 ? "s" : ""}`);
    } else if (failed > 0 && success > 0) {
      toast.message(`Attached ${success}, failed ${failed}`);
    }
  }, []);

  const canSend = (message.trim().length > 0 || attachedFiles.length > 0) && !contextBlocked;
  const isStopMode = Boolean((bgExecutionPhase === "running" || isProcessing) && onStop);

  return (
    <form
      ref={formRef}
      onSubmit={handleSubmit}
      autoComplete={privateKeyboard ? "off" : undefined}
      className={cn("prompt-rise-in relative", sendPulse && "mb-send-pulse")}
    >
      <input
        ref={fileInputRef}
        type="file"
        onChange={handleFileSelect}
        multiple
        className="sr-only"
        id="chat-attach-input"
      />
      {showPalette && (
        <SlashCommandPalette
          commands={filteredCommands}
          selectedIndex={paletteIndex}
          onSelectIndex={setPaletteIndex}
          onPick={runSlashCommand}
        />
      )}

      {/* QUOTE PREVIEW — quoted assistant text rides above the composer
          (assistant-ui "Quote" element) until sent or dismissed. */}
      {quote && <ComposerQuotePreview quote={quote} onDismiss={clearQuote} className="pb-2" />}

      {/* Attachment preview row — staggered entrance (PRD §5.5), animated
          removal, responsive wrap; never overflows the composer. */}
      {attachedFiles.length > 0 && (
        <div className="mb-stagger flex flex-wrap items-center gap-2 pb-2.5">
          {attachedFiles.map((file) => {
            const previewUrl = getFileUrl(file.id);
            const isImage = file.file_type === "image" && previewUrl;
            return (
              <div
                key={file.id}
                className={cn(
                  "mb-row-in transition-all duration-150",
                  removingIds.has(file.id) && "pointer-events-none scale-90 opacity-0",
                )}
              >
                {isImage ? (
                  <FileCardImage
                    filename={file.filename}
                    previewUrl={previewUrl}
                    size={file.size}
                    onRemove={() => removeFile(file.id)}
                  />
                ) : (
                  <FileCard
                    filename={file.filename}
                    size={file.size}
                    mimeType={file.mime_type}
                    onRemove={() => removeFile(file.id)}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* MAIN INPUT AREA — clean multiline text, full width (§5.3). The
          dock owns the border + focus glow; the textarea itself is bare.
          TYPING ANIMATION REMOVED (user directive 2026-11-28: "remove chat
          message box's typing animation and kill that auto far going
          cursor"): the mirror-overlay technique that animated each typed
          char (transparent textarea glyphs + a painted div behind) was
          also the ENTIRE source of the caret-drift class of bugs — an
          overlay can never be guaranteed pixel-identical to the
          textarea's internal layout (span shaping boundaries, scrollbar
          gutters, font rendering), and every divergence showed as the
          caret walking away from the text while typing. The composer is
          now a PLAIN NATIVE TEXTAREA: its own glyphs, its own caret —
          pixel-identical by construction, zero divergence possible.
          Everything else is untouched: measured-height animated resize,
          focus management, native placeholder, IME, mobile keyboards,
          border beam, glow, controls. */}
      {dictation.active ? (
        <ComposerVoice
          recording={dictation.recording}
          seconds={dictation.seconds}
          interim={dictation.interim}
        />
      ) : (
        <textarea
          ref={textareaRef}
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          disabled={disabled}
          rows={1}
          aria-label={placeholder}
          {...privateKeyboardProps}
          className="prompt-mirror-scroll relative mb-height placeholder:text-muted-foreground/60 min-h-[40px] w-full resize-none scrollbar-thin bg-transparent py-2.5 text-sm leading-relaxed text-foreground focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 sm:text-[15px]"
        />
      )}

      {/* BOTTOM CONTROL BAR (§5.3): attachments + voice on the left, model
          selector + send/stop on the right. On mobile keyboard focus, Upload &
          Send smoothly expand into labeled rounded rectangles while secondary
          controls softly fade out. */}
      <div className="flex items-center gap-1.5 pt-1.5">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onMouseDown={(e) => {
            if (mobileKeyboardOpen) e.preventDefault();
          }}
          onClick={() => fileInputRef.current?.click()}
          disabled={disabled || uploadingCount > 0}
          className={cn(
            "inline-flex shrink-0 items-center justify-center gap-0 overflow-hidden transition-all duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]",
            mobileKeyboardOpen
              ? "border-[var(--glass-border)] bg-[var(--glass-soft-fill)] text-foreground hover:bg-[var(--glass-soft-fill-hover)] h-9 min-w-9 rounded-xl border px-3 shadow-[inset_0_1px_0_var(--glass-rim-light)]"
              : "glass-ghost-hover text-muted-foreground hover:text-foreground h-8 min-w-8 rounded-lg px-2",
          )}
          title="Attach file"
          aria-label="Attach file"
        >
          {uploadingCount > 0 ? (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
          ) : (
            <Paperclip className="h-4 w-4 shrink-0" />
          )}
          <span
            className={cn(
              "overflow-hidden whitespace-nowrap text-xs font-medium tracking-tight transition-all duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]",
              mobileKeyboardOpen ? "ml-1.5 max-w-[64px] opacity-100" : "ml-0 max-w-0 opacity-0",
            )}
            aria-hidden={!mobileKeyboardOpen}
          >
            Upload
          </span>
        </Button>

        {dictation.supported && (
          <div
            aria-hidden={mobileKeyboardOpen || undefined}
            className={cn(
              "inline-flex shrink-0 items-center overflow-hidden transition-all duration-250 ease-[cubic-bezier(0.22,1,0.36,1)]",
              mobileKeyboardOpen
                ? "pointer-events-none max-w-0 scale-95 opacity-0"
                : "max-w-[44px] scale-100 opacity-100",
            )}
          >
            <ComposerVoiceButton
              active={dictation.active}
              onClick={dictation.active ? dictation.stop : dictation.start}
              disabled={(disabled && !dictation.active) || mobileKeyboardOpen}
              aria-label={dictation.active ? "Stop dictation" : "Start voice dictation"}
            />
          </div>
        )}

        {!isConnected && (
          <span
            role="status"
            aria-hidden={mobileKeyboardOpen || undefined}
            className={cn(
              "text-destructive inline-flex min-w-0 items-center gap-1.5 overflow-hidden rounded-full border border-destructive/30 bg-destructive/10 text-[10px] font-medium tracking-wide transition-all duration-250 ease-[cubic-bezier(0.22,1,0.36,1)]",
              mobileKeyboardOpen
                ? "pointer-events-none ml-0 max-w-0 border-0 px-0 opacity-0"
                : "ml-1 max-w-[100px] px-2 py-0.5 opacity-100",
            )}
          >
            <span className="bg-destructive inline-block h-1.5 w-1.5 shrink-0 animate-pulse rounded-full" />
            Offline
          </span>
        )}

        {/* ACTIVE RUNNER INDICATOR (Multi-Runner PRD §14): where new jobs
            execute — Browser (default, hidden) or VPS · Connected. */}
        <RunnerIndicator mobileKeyboardOpen={mobileKeyboardOpen} />

        <div className="ml-auto flex min-w-0 shrink items-center gap-1.5">
          <div
            aria-hidden={mobileKeyboardOpen || undefined}
            className={cn(
              "inline-flex min-w-0 items-center overflow-hidden transition-all duration-250 ease-[cubic-bezier(0.22,1,0.36,1)]",
              mobileKeyboardOpen
                ? "pointer-events-none max-w-0 scale-95 opacity-0"
                : "max-w-[240px] scale-100 opacity-100",
            )}
          >
            <ChatControls
              onModelChange={onModelChange}
              onProviderSelect={onProviderSelect}
              onTemperatureChange={onTemperatureChange}
              onThinkingEffortChange={onThinkingEffortChange}
            />
          </div>

          <span
            className={cn(
              "relative inline-flex h-9 shrink-0 items-center justify-center transition-all duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]",
              mobileKeyboardOpen && !isStopMode ? "min-w-[80px]" : "min-w-9",
            )}
          >
            {isStopMode ? (
              <Button
                key="stop"
                type="button"
                size="icon"
                onClick={onStop}
                className="icon-swap-in h-9 w-9 rounded-full"
                title="Stop generating"
                aria-label="Stop generating"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
              </Button>
            ) : (
              /* SEND — the app's basic Button (user directive 2026-12-24:
                 back off the Uiverse gradient port). Default variant = the
                 primary CTA; the glass system skins it (orange-glass.css
                 button.bg-primary) so it still carries the app identity,
                 ArrowUp affordance, and the mobile-keyboard "Send" expansion. */
              <Button
                key="send"
                type="submit"
                size="default"
                onMouseDown={(e) => {
                  if (mobileKeyboardOpen) e.preventDefault();
                }}
                disabled={disabled || !canSend}
                className={cn(
                  "icon-swap-in h-9 min-w-9 gap-0 transition-all duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]",
                  mobileKeyboardOpen ? "rounded-xl px-3.5" : "rounded-full px-2.5",
                  canSend && !disabled && "shadow-sm",
                )}
                title={contextBlocked ? "Context full — compress to continue" : "Send message"}
                aria-label={contextBlocked ? "Context full — compress to continue" : "Send message"}
              >
                <ArrowUp className="h-4 w-4 shrink-0" strokeWidth={2.5} />
                <span
                  className={cn(
                    "overflow-hidden whitespace-nowrap text-xs font-semibold tracking-tight transition-all duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]",
                    mobileKeyboardOpen ? "ml-1.5 max-w-[48px] opacity-100" : "ml-0 max-w-0 opacity-0",
                  )}
                  aria-hidden={!mobileKeyboardOpen}
                >
                  Send
                </span>
              </Button>
            )}
          </span>
        </div>
      </div>

      {/* Dictation failure hint — inline, auto-dismisses (~4s) */}
      {dictation.error && (
        <p role="alert" className="animate-fade-in text-muted-foreground/70 pt-1 text-[10px]">
          {dictation.error}
        </p>
      )}
    </form>
  );
});
