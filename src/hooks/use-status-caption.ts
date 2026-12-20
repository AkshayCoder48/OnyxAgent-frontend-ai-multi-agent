import type { ChatMessage } from "@/types";
import { resolveEffectiveToolCall } from "@/lib/agent/tool-umbrella";

/**
 * useStatusCaption — CAPTION GENERATION for the live status circle (user
 * directive: "re add it into that circle (caption) just like thinking").
 *
 * While a turn streams, the pulsing-dot circle's label is a GENERATED
 * caption describing what the agent is doing RIGHT NOW — derived
 * deterministically from the turn's own parts, so it is honest (it can
 * only narrate what actually happened) and instant (no API round-trip,
 * no hallucinated narration):
 *
 *   "Thinking"                    — a reasoning stream is open
 *   "Browsing example.com"         — use_browser running (URL host from args)
 *   "Searching the web"           — web/image/video search running
 *   "Reading example.com"         — web_fetch running
 *   "Running code"                — run_python / run_terminal
 *   "Writing"                     — the answer text is streaming at the tail
 *
 * The caption swaps with the same one-fade transition the "Thinking"
 * label uses (the ThinkingIndicator keys on its label) — static text,
 * no cycling animation.
 */

/** Pull a short host (sub-domain-stripped) from a URL-ish string. */
function hostOf(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const url = new URL(raw.includes("://") ? raw : `https://${raw}`);
    const host = url.hostname.replace(/^www\./, "");
    return host || null;
  } catch {
    return null;
  }
}

/** Short, single-line clamp for query-ish captions. */
function clamp(text: unknown, max = 26): string | null {
  if (typeof text !== "string") return null;
  const t = text.trim().replace(/\s+/g, " ");
  if (!t) return null;
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/** First present string among candidate arg keys. */
function firstArg(
  args: Record<string, unknown> | undefined,
  keys: string[],
): unknown {
  if (!args) return undefined;
  for (const k of keys) {
    const v = args[k];
    if (typeof v === "string" && v.trim()) return v;
  }
  return undefined;
}

/** Tool-specific captions — arg-aware where it reads naturally. */
function toolCaption(name: string, args: Record<string, unknown> | undefined): string {
  switch (name) {
    case "use_browser": {
      // Prefer the live URL the agent is driving at; non-navigate actions
      // (click/type/scroll) still say "Browsing the web".
      const host = hostOf(firstArg(args, ["url"]));
      return host ? `Browsing ${host}` : "Browsing the web";
    }
    case "web_search":
    case "image_search":
    case "video_search": {
      const q = clamp(firstArg(args, ["query", "q", "search", "keywords"]));
      return q ? `Searching “${q}”` : "Searching the web";
    }
    case "web_fetch":
    case "fetch_url": {
      const host = hostOf(firstArg(args, ["url"]));
      return host ? `Reading ${host}` : "Reading a page";
    }
    case "run_python":
    case "run_terminal":
      return "Running code";
    case "search_documents":
      return "Searching workspace documents";
    case "read_file":
    case "read_file_section":
    case "read_uploaded_file":
    case "list_folder":
    case "list_uploaded_files":
      return "Working with files";
    case "analyze_workspace":
      return "Scanning the workspace";
    case "list_skill":
      return "Listing available skills";
    case "local_ocr":
      // PRD §3.5: describe the ACTUAL operation, per the documented
      // example ("Extracting text from image").
      return "Extracting text from image";
    case "video_to_frames":
      return "Extracting video frames";
    case "video_tools": {
      // Ongoing labels name the real operation, not "PROCESS".
      const op = String(args?.operation ?? "");
      const V: Record<string, string> = {
        info: "Inspecting the video",
        trim: "Trimming the video",
        merge: "Merging videos",
        compress: "Compressing the video",
        convert: "Converting the video",
        resize: "Resizing the video",
        thumbnail: "Generating a thumbnail",
        extract_audio: "Extracting audio",
        remove_audio: "Removing audio",
        add_audio: "Adding audio",
        compare: "Comparing videos",
        contact_sheet: "Building a contact sheet",
      };
      return V[op] ?? "Processing the video";
    }
    case "image_tools": {
      const op = String(args?.operation ?? "");
      const I: Record<string, string> = {
        info: "Inspecting the image",
        convert: "Converting the image",
        compare: "Comparing images",
        contact_sheet: "Building a contact sheet",
      };
      if (I[op]) return I[op];
      if (op === "process") {
        const p = String(args?.op ?? "");
        const P: Record<string, string> = {
          resize: "Resizing the image",
          crop: "Cropping the image",
          rotate: "Rotating the image",
          flip: "Flipping the image",
          compress: "Compressing the image",
          thumbnail: "Generating a thumbnail",
          strip_metadata: "Removing image metadata",
          tile: "Tiling the image",
          split: "Splitting the image",
          merge: "Merging images",
        };
        return P[p] ?? "Processing the image";
      }
      return "Processing the image";
    }
    case "create_chart":
      return "Creating a chart";
    case "preview_image":
      return "Creating an image";
    case "media_generation": {
      const op = String(args?.operation ?? "");
      if (op.startsWith("generate_image")) return "Generating an image";
      if (op.startsWith("generate_video")) return "Generating a video";
      if (op.startsWith("generate_audio")) return "Generating audio";
      if (op.startsWith("generate_3d")) return "Generating a 3D model";
      if (op === "generate_text") return "Generating text";
      if (op === "check_pollen_balance") return "Checking Pollen balance";
      if (op.startsWith("list_models")) return "Listing Pollinations models";
      if (op === "publish_model" || op === "publish_agent") return "Publishing to Pollinations";
      return "Using Pollinations AI";
    }
    case "spawn_subagent":
      return "Spawning a subagent";
    case "query_subagent":
    case "poll_subagent":
    case "read_chat":
      return "Checking a subagent";
    case "ask_user":
      return "Waiting for your answer";
    case "manage_todo":
      return "Updating the todos";
    case "show_todo":
      return "Showing the todo list";
    case "manage_memory":
      return "Saving a memory";
    case "composio_execute_tool":
    case "mcp_call_tool":
      return "Running an integration";
    default: {
      // Honest generic: prettify the tool's own name ("send_file" →
      // "Using send file"). Every tool gets a caption, never a blank.
      const pretty = name.replace(/[_-]+/g, " ").trim();
      return pretty ? `Using ${pretty}` : "Working";
    }
  }
}

/**
 * SIMPLE STATUS WORDS ONLY (user directive: "simple words like synonyms of
 * continuing… not write current thinking texts and round numbers"). The
 * caption narrates the PHASE, never the model's private stream: no quoted
 * reasoning, no round numbers — just plain activity words.
 */
const SIMPLE_STATUS = {
  thinking: "Thinking…",
  continuing: "Continuing…",
  working: "Working…",
  writing: "Writing…",
} as const;

/**
 * Derive the CURRENT status caption for a streaming assistant message.
 * Settled messages (and non-assistant messages) return null — the caller
 * renders no live circle for them.
 *
 * Caption priority (all derived from REAL state — never a rotation):
 *   1. A tool call executing → the arg-aware tool caption ("Searching
 *      \"dragons\"", "Browsing example.com", "Running code").
 *   2. The reasoning stream open → "Working…" (user directive
 *      2026-12-20: the thinking bar's own "Thinking…" label narrates the
 *      reasoning run, so the status pill must NOT repeat "Thinking" right
 *      beside it — the pill keeps saying "Working…" for the whole turn).
 *   3. The answer tail streaming → "Writing…".
 *   4. Between rounds / opening round → "Continuing…" / "Working…" —
 *      simple synonyms, no round numbers.
 */
export function statusCaptionFor(message: ChatMessage): string | null {
  if (message.role !== "assistant" || !message.isStreaming) return null;
  const parts = message.parts ?? [];

  // 1. A tool call executing / awaiting its result → the tool caption.
  //    (Scan from the END — the newest running call narrates.)
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i];
    if (!p || p.type !== "tool" || !p.toolCall) continue;
    if (p.toolCall.status === "running" || p.toolCall.status === "pending") {
      // UMBRELLA RESOLUTION (tool consolidation): an umbrella call
      // (`files {action:"read_file"}`) narrates with the granular caption.
      const eff = resolveEffectiveToolCall(p.toolCall);
      return toolCaption(eff.name, eff.args);
    }
    break; // the LAST tool part is settled — no live tool
  }

  const last = parts[parts.length - 1];

  // 2. Reasoning stream open → "Working…" (never the model's own streamed
  //    reasoning text, never a round number — and never "Thinking…": the
  //    thinking bar itself carries that label right below the pill, so
  //    repeating it here would render TWO "Thinking" bars stacked close
  //    together — the user's "double thinking bar" bug).
  if (
    parts.length > 0 &&
    (last?.type === "thinking" || last?.type === "reasoning") &&
    (last as { reasoningEndedAt?: number }).reasoningEndedAt === undefined
  ) {
    return SIMPLE_STATUS.working;
  }

  // 3. The tail is answer text → Writing.
  if (last?.type === "text" && last.content) return SIMPLE_STATUS.writing;

  // 4. Between rounds / opening round → simple synonyms of continuing.
  return parts.length > 0 ? SIMPLE_STATUS.continuing : SIMPLE_STATUS.working;
}
