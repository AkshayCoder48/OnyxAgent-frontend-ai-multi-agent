"use client";

import { ArrowUpRight, Code2, FileSearch, Globe, Sparkles, Wrench, Brain } from "lucide-react";

import { useAuth } from "@/hooks";
import { PersonalityOrb } from "@/components/assistant-ui/elements";

const PROMPTS = [
  {
    icon: Code2,
    title: "Write some code",
    prompt: "Write a Python function that hashes a password with bcrypt and verifies it.",
    color: "text-blue-500",
  },
  {
    icon: FileSearch,
    title: "Analyze files",
    prompt: "List all files in my workspace and summarize what each one does.",
    color: "text-emerald-500",
  },
  {
    icon: Globe,
    title: "Search the web",
    prompt: "Search the web for the latest news about AI agents and summarize the top 3 results.",
    color: "text-primary",
  },
  {
    icon: Brain,
    title: "Brainstorm ideas",
    prompt: "Give me 5 ideas for an onboarding email sequence for a developer tool.",
    color: "text-primary",
  },
];

const FEATURES = [
  { icon: Wrench, label: "Code Runner" },
  { icon: FileSearch, label: "File System" },
  { icon: Globe, label: "Web Search" },
  { icon: Brain, label: "Memory" },
  { icon: Sparkles, label: "Workflows" },
];

interface ChatEmptyStateProps {
  onPick: (prompt: string) => void;
}

export function ChatEmptyState({ onPick }: ChatEmptyStateProps) {
  const { user } = useAuth();
  const firstName = user?.full_name?.split(" ")[0] || user?.email?.split("@")[0];

  return (
    /* SCROLLER + m-auto CENTERING (mobile logo-visibility fix): the old
       `justify-center` + `overflow-y-auto` combination CLIPS THE TOP when
       the content is taller than the viewport — flex centering overflows
       equally above and below, but scrollTop starts at 0, so the "Welcome
       to OnyxAgent" logo sat above the unreachable region and was never
       visible on phones. With an auto-margin wrapper the content centers
       when it fits and scrolls FROM THE TOP when it doesn't. */
    <div className="mx-auto flex h-full w-full max-w-2xl flex-col overflow-y-auto scrollbar-thin px-3 py-4 sm:px-4 sm:py-8">
      <div className="m-auto flex w-full flex-col items-center">
        {/* The orb's idle presence (PRD §10) — reacts to typing in the
            composer (user_typing state) and hidden entirely when the
            personality opts out of chat orbs. Decorative. */}
        <PersonalityOrb size={44} className="mb-3 sm:mb-4" />

        {/* Title — "Welcome to" + decorated OnyxAgent logo text. The
            trailing ", Name" is explicitly reset to the sans UI voice:
            without it the comma inherited the logo's serif styling and
            read as part of the wordmark (audit: typographic seam). */}
        <h2 className="text-center text-xl font-bold tracking-tight sm:text-2xl md:text-3xl">
          {firstName ? (
            <>
              Welcome to{" "}
              <span className="onyx-logo-text text-xl sm:text-2xl md:text-3xl">
                <span className="onyx-logo-o">O</span>nyx<span className="onyx-logo-agent">Agent</span>
              </span>
              <span className="font-sans not-italic">, {firstName}</span>
            </>
          ) : (
            <>
              Welcome to{" "}
              <span className="onyx-logo-text text-xl sm:text-2xl md:text-3xl">
                <span className="onyx-logo-o">O</span>nyx<span className="onyx-logo-agent">Agent</span>
              </span>
            </>
          )}
        </h2>

        {/* Subtitle */}
        <p className="mt-2 max-w-md text-center text-xs leading-relaxed text-muted-foreground sm:mt-3 sm:text-sm">
          Your AI-powered assistant with 22 tools (50+ actions), code
          execution, web search, file management, memory, and more. Start a
          conversation or pick a prompt below.
        </p>

        {/* Feature badges — informational chips, NOT buttons: no border,
          no card fill, no hover affordance — the old bordered pills read
          as clickable controls (audit). The "22 tools" count is already
          stated in the subtitle; the duplicate badge is gone. */}
        <div className="mt-3 flex flex-wrap items-center justify-center gap-1.5 sm:mt-6 sm:gap-2">
          {FEATURES.map((f) => (
            <div
              key={f.label}
              className="text-muted-foreground bg-muted/40 flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium sm:px-3 sm:py-1 sm:text-xs"
            >
              <f.icon className="h-3 w-3" />
              {f.label}
            </div>
          ))}
        </div>

        {/* Prompt cards — two-line descriptions on EVERY viewport
            (UI-stabilization PRD §13.2): the mobile cards are full-width
            (grid-cols-1) with plenty of room; line-clamp's own ellipsis
            marks the rare overflow.
            ICON/TITLE CENTERING (mobile "icons sit higher than their text"
            report): the icon used to be a fixed-margin sibling of the whole
            2-line text block (items-start + mt-0.5) — geometrically aligned
            with the title only at the DEFAULT font scale. At Android system
            font scales (WebView textZoom) the title's line height grows and
            the fixed margin pinned the icon visually HIGH. The icon rides
            INSIDE the title's own items-center row, so it is exactly
            centered with its title text at ANY font scale. */}
        <div className="stagger-in mt-3 grid w-full grid-cols-1 gap-2 sm:mt-6 sm:grid-cols-2 sm:gap-3">
          {PROMPTS.map((p) => (
            <button
              key={p.title}
              onClick={() => onPick(p.prompt)}
              className="glass-card hover-lift ripple-tap mb-press group flex items-center gap-2.5 rounded-xl border border-border p-2.5 text-left sm:p-3.5 sm:gap-3"
            >
              <div className="flex min-w-0 flex-1 flex-col gap-0.5 sm:gap-0">
                <div className="flex items-center gap-2.5 sm:gap-3">
                  <p.icon className={`h-4 w-4 shrink-0 ${p.color} group-hover:scale-110 transition-transform`} />
                  <div className="text-sm font-medium">{p.title}</div>
                </div>
                <div className="text-xs text-muted-foreground line-clamp-2">{p.prompt}</div>
              </div>
              <ArrowUpRight className="ml-auto h-4 w-4 shrink-0 self-center text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
            </button>
          ))}
        </div>
      </div>

      {/* Footer — ANCHORED to the bottom of the scroll area: sibling of the
          m-auto center block (mt-auto), so it sits at the end of the column
          when content fits instead of floating mid-screen under the cards. */}
      <div className="mt-auto flex shrink-0 items-center justify-center gap-2 pt-6 pb-2 text-[11px] text-muted-foreground sm:text-xs">
        <span>Powered by Onyx AI Framework</span>
      </div>
    </div>
  );
}
