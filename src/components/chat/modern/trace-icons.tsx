"use client";

/**
 * TRACE ICONS — the Modern tool UI's SVG system.
 *
 * The first eight components (SummaryCheckListIcon, ThinkingSparkleIcon,
 * ReadFileDocIcon, EditFileDocIcon, GrepSearchIcon, BashTerminalIcon,
 * WebSearchIcon, ChevronIcon) are the supplied implementation's icons
 * (ZIP archive 2026-12-28), copied verbatim — same viewBox, stroke
 * weights, fills and proportions.
 *
 * The remainder extend the SAME visual system to every other registered
 * tool family (PRD "Modern Tool UI" §5 universal rendering): 18×18
 * viewBox, solid-fill bodies with intrinsic brand colors, crisp white
 * detail strokes (1.35–1.45 weight, round caps), rendered at the
 * reference's 17×17 size. No emoji, no Unicode glyph stand-ins — every
 * icon is a real SVG in the supplied design's language.
 */

import React from "react";
import type { TraceToolKind } from "./trace-grouping";

// ── The supplied implementation's icons (verbatim) ─────────────────────────

export const SummaryCheckListIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M2.75 5H13.75"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
    />
    <path
      d="M2.75 9H13.75"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
    />
    <path
      d="M2.75 13H8.25"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
    />
    <path
      d="M10.4 13.2L12.1 14.9L15.6 11.2"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

export const ThinkingSparkleIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    {/* Thought / cloud silhouette */}
    <path
      d="M11.6 13.6H6.1C4.1 13.6 2.6 12.15 2.6 10.25C2.6 8.65 3.7 7.35 5.15 6.95C5.55 5.15 7.1 3.85 9 3.85C9.65 3.85 10.25 4 10.8 4.25"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M14.3 9.7C14.75 10.25 15 10.9 15 11.6C15 12.75 14.1 13.6 12.9 13.6H11.5"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinecap="round"
    />
    {/* Tiny thought tail dots / curve at bottom left */}
    <circle cx="5.2" cy="15.3" r="0.65" fill="currentColor" />
    {/* 4-point sparkle at upper right */}
    <path
      d="M13.85 2.25L14.35 4.1L16.2 4.6L14.35 5.1L13.85 6.95L13.35 5.1L11.5 4.6L13.35 4.1L13.85 2.25Z"
      fill="currentColor"
    />
  </svg>
);

export const ReadFileDocIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    {/* Solid deep navy document with dog-ear corner */}
    <path
      d="M4.25 2.25C4.25 1.7 4.7 1.25 5.25 1.25H10.6L14.25 4.9V15.75C14.25 16.3 13.8 16.75 13.25 16.75H5.25C4.7 16.75 4.25 16.3 4.25 15.75V2.25Z"
      fill="#0F3F7E"
    />
    {/* Folded corner highlight */}
    <path
      d="M10.6 1.25V4.15C10.6 4.56 10.94 4.9 11.35 4.9H14.25L10.6 1.25Z"
      fill="#5B7FAE"
    />
    {/* Crisp white lines inside */}
    <rect x="6.25" y="7.75" width="6" height="1.35" rx="0.675" fill="#FFFFFF" />
    <rect x="6.25" y="10.85" width="4.4" height="1.35" rx="0.675" fill="#FFFFFF" />
  </svg>
);

export const EditFileDocIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M4.25 2.25C4.25 1.7 4.7 1.25 5.25 1.25H10.6L14.25 4.9V15.75C14.25 16.3 13.8 16.75 13.25 16.75H5.25C4.7 16.75 4.25 16.3 4.25 15.75V2.25Z"
      fill="#1A5FB4"
    />
    <path
      d="M10.6 1.25V4.15C10.6 4.56 10.94 4.9 11.35 4.9H14.25L10.6 1.25Z"
      fill="#76A4DB"
    />
    <path
      d="M6.6 11.8L7.2 10.1L10.8 6.5L12 7.7L8.4 11.3L6.6 11.8Z"
      fill="#FFFFFF"
    />
  </svg>
);

export const GrepSearchIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <rect x="2.25" y="2.25" width="13.5" height="13.5" rx="3.25" fill="#3B4963" />
    <circle cx="8.2" cy="8.2" r="2.7" stroke="#FFFFFF" strokeWidth="1.4" />
    <path
      d="M10.25 10.25L12.6 12.6"
      stroke="#FFFFFF"
      strokeWidth="1.45"
      strokeLinecap="round"
    />
  </svg>
);

export const BashTerminalIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <rect x="2.25" y="2.75" width="13.5" height="12.5" rx="2.75" fill="#232934" />
    <path
      d="M5.5 6.8L8 9L5.5 11.2"
      stroke="#FFFFFF"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M9.4 11.2H12.4"
      stroke="#FFFFFF"
      strokeWidth="1.4"
      strokeLinecap="round"
    />
  </svg>
);

export const WebSearchIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <circle cx="9" cy="9" r="6.5" fill="#0E639C" />
    <ellipse cx="9" cy="9" rx="2.9" ry="6.2" stroke="#FFFFFF" strokeWidth="1.15" />
    <path d="M2.8 9H15.2" stroke="#FFFFFF" strokeWidth="1.15" />
    <path d="M4.2 5.6H13.8" stroke="#FFFFFF" strokeWidth="1.05" />
    <path d="M4.2 12.4H13.8" stroke="#FFFFFF" strokeWidth="1.05" />
  </svg>
);

export const ChevronIcon: React.FC<{
  expanded?: boolean;
  className?: string;
}> = ({ expanded = false, className = "w-3.5 h-3.5" }) => (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={`${className} transition-transform duration-200 ease-out ${
      expanded ? "rotate-90" : "rotate-0"
    }`}
    aria-hidden="true"
  >
    <path
      d="M6 3.75L10.25 8L6 12.25"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

// ── The extended family — every icon below follows the supplied system ─────

/** Created file — navy document with a white plus (write/create). */
export const CreateFileDocIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M4.25 2.25C4.25 1.7 4.7 1.25 5.25 1.25H10.6L14.25 4.9V15.75C14.25 16.3 13.8 16.75 13.25 16.75H5.25C4.7 16.75 4.25 16.3 4.25 15.75V2.25Z"
      fill="#0F3F7E"
    />
    <path
      d="M10.6 1.25V4.15C10.6 4.56 10.94 4.9 11.35 4.9H14.25L10.6 1.25Z"
      fill="#5B7FAE"
    />
    <path
      d="M7.15 9.55H12.05M9.6 7.1V11.99"
      stroke="#FFFFFF"
      strokeWidth="1.4"
      strokeLinecap="round"
    />
  </svg>
);

/** Deleted file — muted crimson document with a white minus. */
export const DeleteFileDocIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M4.25 2.25C4.25 1.7 4.7 1.25 5.25 1.25H10.6L14.25 4.9V15.75C14.25 16.3 13.8 16.75 13.25 16.75H5.25C4.7 16.75 4.25 16.3 4.25 15.75V2.25Z"
      fill="#9F3B3B"
    />
    <path
      d="M10.6 1.25V4.15C10.6 4.56 10.94 4.9 11.35 4.9H14.25L10.6 1.25Z"
      fill="#C08484"
    />
    <path d="M6.9 9.9H11.8" stroke="#FFFFFF" strokeWidth="1.4" strokeLinecap="round" />
  </svg>
);

/** Folder — the supplied language's slate with a lighter face. */
export const FolderIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M2.25 4.75C2.25 3.9 2.9 3.25 3.75 3.25H6.4L8.1 5.25H14.25C15.1 5.25 15.75 5.9 15.75 6.75V13.25C15.75 14.1 15.1 14.75 14.25 14.75H3.75C2.9 14.75 2.25 14.1 2.25 13.25V4.75Z"
      fill="#3B4963"
    />
    <path
      d="M2.25 8.1H15.75V13.25C15.75 14.1 15.1 14.75 14.25 14.75H3.75C2.9 14.75 2.25 14.1 2.25 13.25V8.1Z"
      fill="#4C5C77"
    />
  </svg>
);

/** Python — the terminal body in deep green with a REPL prompt. */
export const PythonTerminalIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <rect x="2.25" y="2.75" width="13.5" height="12.5" rx="2.75" fill="#2E5E45" />
    <path
      d="M5.5 6.8L8 9L5.5 11.2"
      stroke="#FFFFFF"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M9.4 11.2H12.4"
      stroke="#FFFFFF"
      strokeWidth="1.4"
      strokeLinecap="round"
    />
  </svg>
);

/** Browser — teal window chrome with a URL bar. */
export const BrowserIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <rect x="2.25" y="2.75" width="13.5" height="12.5" rx="2.75" fill="#155E63" />
    <circle cx="5.1" cy="5.35" r="0.72" fill="#FFFFFF" />
    <circle cx="7.3" cy="5.35" r="0.72" fill="#FFFFFF" />
    <path
      d="M4.6 8.1H13.4"
      stroke="#FFFFFF"
      strokeWidth="1.3"
      strokeLinecap="round"
    />
    <circle cx="9" cy="11.9" r="1.55" stroke="#FFFFFF" strokeWidth="1.3" />
  </svg>
);

/** Image / media — amber frame with sun + mountains. */
export const ImageIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <rect x="2.25" y="2.75" width="13.5" height="12.5" rx="2.75" fill="#8A5A2A" />
    <circle cx="6.3" cy="6.7" r="1.2" fill="#FFFFFF" />
    <path
      d="M4.1 13.4L7.8 9.7L10.2 12.1L12.3 10L14.4 13.4H4.1Z"
      fill="#FFFFFF"
    />
  </svg>
);

/** Subagent — violet agent head: eyes + antenna. */
export const SubagentIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path d="M9 1.5V3.4" stroke="#5B3FA8" strokeWidth="1.3" strokeLinecap="round" />
    <circle cx="9" cy="1.5" r="0.85" fill="#5B3FA8" />
    <rect x="3.1" y="4.1" width="11.8" height="10.4" rx="3" fill="#5B3FA8" />
    <circle cx="6.6" cy="8.6" r="1.05" fill="#FFFFFF" />
    <circle cx="11.4" cy="8.6" r="1.05" fill="#FFFFFF" />
    <path
      d="M6.9 11.9C7.5 12.5 8.2 12.8 9 12.8C9.8 12.8 10.5 12.5 11.1 11.9"
      stroke="#FFFFFF"
      strokeWidth="1.3"
      strokeLinecap="round"
    />
  </svg>
);

/** Todo — teal checklist with ticked boxes. */
export const TodoIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <rect
      x="2.25"
      y="3.4"
      width="4.4"
      height="4.4"
      rx="1.1"
      fill="#0F766E"
    />
    <rect
      x="2.25"
      y="10.2"
      width="4.4"
      height="4.4"
      rx="1.1"
      fill="#0F766E"
    />
    <path
      d="M3.6 5.6L4.5 6.5L5.6 4.9"
      stroke="#FFFFFF"
      strokeWidth="1.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M3.6 12.4L4.5 13.3L5.6 11.7"
      stroke="#FFFFFF"
      strokeWidth="1.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M8.6 5.6H15.4"
      stroke="#0F766E"
      strokeWidth="1.4"
      strokeLinecap="round"
    />
    <path
      d="M8.6 12.4H13.6"
      stroke="#0F766E"
      strokeWidth="1.4"
      strokeLinecap="round"
    />
  </svg>
);

/** Skill — violet puzzle piece. */
export const SkillIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M4.4 3.6H7.35C7.35 2.7 8.05 2.1 9 2.1C9.95 2.1 10.65 2.7 10.65 3.6H13.6C14.15 3.6 14.6 4.05 14.6 4.6V7.55C15.5 7.55 16.1 8.25 16.1 9.2C16.1 10.15 15.5 10.85 14.6 10.85V13.8C14.6 14.35 14.15 14.8 13.6 14.8H10.65C10.65 15.7 9.95 16.3 9 16.3C8.05 16.3 7.35 15.7 7.35 14.8H4.4C3.85 14.8 3.4 14.35 3.4 13.8V4.6C3.4 4.05 3.85 3.6 4.4 3.6Z"
      fill="#7C3AED"
    />
  </svg>
);

/** MCP / integration — cyan plug-jack. */
export const PlugIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M6.1 2.4V5.5M11.9 2.4V5.5"
      stroke="#0E7490"
      strokeWidth="1.45"
      strokeLinecap="round"
    />
    <path
      d="M4.3 7.9C4.3 7.35 4.75 6.9 5.3 6.9H12.7C13.25 6.9 13.7 7.35 13.7 7.9V10.6C13.7 12.8 11.95 14.55 9.75 14.55H8.25C6.05 14.55 4.3 12.8 4.3 10.6V7.9Z"
      fill="#0E7490"
    />
    <path
      d="M9 14.55V16.4"
      stroke="#0E7490"
      strokeWidth="1.45"
      strokeLinecap="round"
    />
  </svg>
);

/** Database — slate cylinder. */
export const DatabaseIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M3.1 4.6C3.1 3.5 5.8 2.6 9 2.6C12.2 2.6 14.9 3.5 14.9 4.6V13.4C14.9 14.5 12.2 15.4 9 15.4C5.8 15.4 3.1 14.5 3.1 13.4V4.6Z"
      fill="#3B4963"
    />
    <ellipse cx="9" cy="4.6" rx="5.9" ry="2" fill="#4C5C77" />
    <path
      d="M3.1 9C3.1 10.1 5.8 11 9 11C12.2 11 14.9 10.1 14.9 9"
      stroke="#FFFFFF"
      strokeWidth="1.2"
      strokeLinecap="round"
    />
  </svg>
);

/** Git — the branch glyph in the family's warm rust. */
export const GitIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <circle cx="5.4" cy="4" r="1.9" fill="#C2410C" />
    <circle cx="5.4" cy="14" r="1.9" fill="#C2410C" />
    <circle cx="12.6" cy="7.4" r="1.9" fill="#C2410C" />
    <path
      d="M5.4 5.9V12.1"
      stroke="#C2410C"
      strokeWidth="1.4"
      strokeLinecap="round"
    />
    <path
      d="M12.6 9.3C12.6 11.5 10.6 12.1 8.9 12.1"
      stroke="#C2410C"
      strokeWidth="1.4"
      strokeLinecap="round"
    />
  </svg>
);

/** Chat — blue speech bubble. */
export const ChatIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M3.1 4.4C3.1 3.6 3.75 2.9 4.55 2.9H13.45C14.25 2.9 14.9 3.6 14.9 4.4V10.6C14.9 11.4 14.25 12.1 13.45 12.1H7.2L4.4 14.7V12.1H4.55C3.75 12.1 3.1 11.4 3.1 10.6V4.4Z"
      fill="#2563EB"
    />
    <path
      d="M5.9 6.6H12.1"
      stroke="#FFFFFF"
      strokeWidth="1.3"
      strokeLinecap="round"
    />
    <path
      d="M5.9 8.9H10.2"
      stroke="#FFFFFF"
      strokeWidth="1.3"
      strokeLinecap="round"
    />
  </svg>
);

/** Environment variables — the amber key. */
export const EnvKeyIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <circle cx="5.9" cy="6.4" r="3.15" fill="#B45309" />
    <circle cx="5.9" cy="6.4" r="1.1" fill="#FFFFFF" />
    <path
      d="M7.9 8.4L14.4 14.9"
      stroke="#B45309"
      strokeWidth="1.5"
      strokeLinecap="round"
    />
    <path
      d="M11.3 11.8L12.9 10.2"
      stroke="#B45309"
      strokeWidth="1.5"
      strokeLinecap="round"
    />
  </svg>
);

/** Shield — security / audit / captcha solving. */
export const ShieldIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M9 1.9L14.7 4.1V8.5C14.7 12.1 12.4 14.9 9 16.1C5.6 14.9 3.3 12.1 3.3 8.5V4.1L9 1.9Z"
      fill="#4A5568"
    />
    <path
      d="M6.4 8.9L8.3 10.8L11.8 7.1"
      stroke="#FFFFFF"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/** Clock — datetime. */
export const ClockIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <circle cx="9" cy="9" r="6.75" fill="#6D7077" />
    <path
      d="M9 5.6V9L11.5 10.6"
      stroke="#FFFFFF"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/** Chart — cyan bars. */
export const ChartIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <rect x="2.6" y="9.4" width="3" height="5.6" rx="0.9" fill="#0E7490" />
    <rect x="7.5" y="6.4" width="3" height="8.6" rx="0.9" fill="#0E7490" />
    <rect x="12.4" y="3.4" width="3" height="11.6" rx="0.9" fill="#0E7490" />
  </svg>
);

/** Memory — the violet stacked layers. */
export const MemoryIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M9 2.2L15.4 5.3L9 8.4L2.6 5.3L9 2.2Z"
      fill="#6D4FA8"
    />
    <path
      d="M2.6 9L9 12.1L15.4 9"
      stroke="#6D4FA8"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M2.6 12.2L9 15.3L15.4 12.2"
      stroke="#6D4FA8"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/** Workspace — the slate 2×2 grid. */
export const WorkspaceIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <rect x="2.5" y="2.5" width="5.6" height="5.6" rx="1.5" fill="#3B4963" />
    <rect x="9.9" y="2.5" width="5.6" height="5.6" rx="1.5" fill="#4C5C77" />
    <rect x="2.5" y="9.9" width="5.6" height="5.6" rx="1.5" fill="#4C5C77" />
    <rect x="9.9" y="9.9" width="5.6" height="5.6" rx="1.5" fill="#3B4963" />
  </svg>
);

/** Uploaded file — the navy doc with an inbound arrow. */
export const UploadDocIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M4.25 2.25C4.25 1.7 4.7 1.25 5.25 1.25H10.6L14.25 4.9V15.75C14.25 16.3 13.8 16.75 13.25 16.75H5.25C4.7 16.75 4.25 16.3 4.25 15.75V2.25Z"
      fill="#3E5E8A"
    />
    <path
      d="M10.6 1.25V4.15C10.6 4.56 10.94 4.9 11.35 4.9H14.25L10.6 1.25Z"
      fill="#7B9AC4"
    />
    <path
      d="M9.15 12.9V8.2M9.15 8.2L7.3 10.05M9.15 8.2L11 10.05"
      stroke="#FFFFFF"
      strokeWidth="1.35"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/** Document scan (OCR) — slate doc with text lines. */
export const DocScanIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M4.25 2.25C4.25 1.7 4.7 1.25 5.25 1.25H10.6L14.25 4.9V15.75C14.25 16.3 13.8 16.75 13.25 16.75H5.25C4.7 16.75 4.25 16.3 4.25 15.75V2.25Z"
      fill="#4A5568"
    />
    <path
      d="M10.6 1.25V4.15C10.6 4.56 10.94 4.9 11.35 4.9H14.25L10.6 1.25Z"
      fill="#8896AC"
    />
    <path
      d="M5.9 8.4H10.4"
      stroke="#FFFFFF"
      strokeWidth="1.35"
      strokeLinecap="round"
    />
    <path
      d="M5.9 11.2H12.6"
      stroke="#FFFFFF"
      strokeWidth="1.35"
      strokeLinecap="round"
    />
    <path
      d="M5.9 14H9.4"
      stroke="#FFFFFF"
      strokeWidth="1.35"
      strokeLinecap="round"
    />
  </svg>
);

/** ask_user — the blue person glyph. */
export const UserIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <circle cx="9" cy="5.6" r="2.9" fill="#2563EB" />
    <path
      d="M3.4 15.6C3.4 12.9 5.9 10.9 9 10.9C12.1 10.9 14.6 12.9 14.6 15.6H3.4Z"
      fill="#2563EB"
    />
  </svg>
);

/** Generic fallback — the slate wrench (never breaks on an unknown tool). */
export const GenericToolIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M13.2 3.1C11.7 2.5 9.9 2.9 8.8 4.2C7.9 5.2 7.5 6.6 7.8 7.9L2.6 13.1C2.2 13.5 2.2 14.1 2.6 14.5L3.5 15.4C3.9 15.8 4.5 15.8 4.9 15.4L10.1 10.2C11.4 10.5 12.8 10.1 13.8 9.2C15.1 8.1 15.5 6.3 14.9 4.8L12.5 7.2L10.8 5.5L13.2 3.1Z"
      fill="#6D7077"
    />
  </svg>
);

// ── The universal dispatcher — same switch shape as the supplied ToolIcon ──

/** AUTOMATIC CONTEXT COMPACTION (PRD 128K §4) — the stacked-layers glyph:
 *  three offset rounded squares, the layered "context compressed into one"
 *  shape (same 18×18 canvas + ink weights as the family above). */
export const LayersIcon: React.FC<{ className?: string }> = ({
  className = "w-[17px] h-[17px]",
}) => (
  <svg
    viewBox="0 0 18 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M9 2.4L15.2 5.5L9 8.6L2.8 5.5L9 2.4Z"
      fill="currentColor"
      opacity="0.85"
    />
    <path
      d="M2.8 9.1L9 12.2L15.2 9.1"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      opacity="0.65"
    />
    <path
      d="M2.8 12.4L9 15.5L15.2 12.4"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      opacity="0.45"
    />
  </svg>
);

/**
 * ToolIcon — the supplied implementation's dispatcher, extended to every
 * registered tool family. Unknown names fall back to the generic wrench
 * (same dimensions, same visual language — rendering never breaks).
 */
export const ToolIcon: React.FC<{
  kind: TraceToolKind;
  className?: string;
}> = ({ kind, className }) => {
  switch (kind) {
    case "read_file":
      return <ReadFileDocIcon className={className} />;
    case "edit_file":
      return <EditFileDocIcon className={className} />;
    case "create_file":
      return <CreateFileDocIcon className={className} />;
    case "delete_file":
      return <DeleteFileDocIcon className={className} />;
    case "folder":
      return <FolderIcon className={className} />;
    case "grep":
      return <GrepSearchIcon className={className} />;
    case "bash":
      return <BashTerminalIcon className={className} />;
    case "python":
      return <PythonTerminalIcon className={className} />;
    case "web_search":
      return <WebSearchIcon className={className} />;
    case "browser":
      return <BrowserIcon className={className} />;
    case "image":
      return <ImageIcon className={className} />;
    case "subagent":
      return <SubagentIcon className={className} />;
    case "todo":
      return <TodoIcon className={className} />;
    case "skill":
      return <SkillIcon className={className} />;
    case "mcp":
      return <PlugIcon className={className} />;
    case "database":
      return <DatabaseIcon className={className} />;
    case "git":
      return <GitIcon className={className} />;
    case "chat":
      return <ChatIcon className={className} />;
    case "env":
      return <EnvKeyIcon className={className} />;
    case "shield":
      return <ShieldIcon className={className} />;
    case "clock":
      return <ClockIcon className={className} />;
    case "chart":
      return <ChartIcon className={className} />;
    case "memory":
      return <MemoryIcon className={className} />;
    case "workspace":
      return <WorkspaceIcon className={className} />;
    case "upload":
      return <UploadDocIcon className={className} />;
    case "ocr":
      return <DocScanIcon className={className} />;
    case "ask_user":
      return <UserIcon className={className} />;
    case "compaction":
      // AUTOMATIC CONTEXT COMPACTION (PRD 128K §4): the layered-squares
      // glyph — the same shape the Activity-lane CompactionCard leads with.
      return <LayersIcon className={className} />;
    default:
      return <GenericToolIcon className={className} />;
  }
};
