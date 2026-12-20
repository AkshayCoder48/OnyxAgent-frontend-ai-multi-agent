/**
 * Multi-format Chat Importer & Full Local Backup Export/Import.
 *
 * Pure parsing helpers (zero DOM/Dexie dependencies, fully unit-testable):
 *   - parseMarkdownChat(text, filename)  — OnyxAgent MD exports, ChatGPT/Claude
 *                                          transcripts, and general Markdown/text.
 *   - extractDocxText(bytes)             — Unzips DOCX via fflate, decodes
 *                                          word/document.xml paragraphs & headings.
 *   - extractPdfText(bytes)              — Decompresses FlateDecode PDF streams
 *                                          via fflate, parses ToUnicode CMaps
 *                                          (beginbfchar / beginbfrange), and
 *                                          decodes BT..ET Tj/TJ/'/" text runs.
 *   - parseJsonChats(text, filename)     — OnyxAgent backups, single-chat JSON,
 *                                          raw message arrays, and ChatGPT
 *                                          conversations.json exports.
 *
 * Client persistence helpers (dynamic Dexie/OPFS imports):
 *   - exportAllLocalData(userId)         — Exports all Dexie tables + base64 OPFS
 *                                          workspace files into a chunked Blob.
 *   - importAllLocalData(raw, userId)    — Remaps user_id to active user, restores
 *                                          all tables + OPFS files safely.
 *   - importChatFileToDb(file, userId)   — Imports .md, .markdown, .pdf, .docx,
 *                                          .txt, or .json into Dexie.
 */

import { inflateSync, strFromU8, unzipSync, unzlibSync } from "fflate";

export const CHAT_IMPORT_ACCEPT =
  ".md,.markdown,.pdf,.docx,.txt,.json,text/markdown,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain,application/json";

export interface ParsedImportMessage {
  role: "user" | "assistant";
  content: string;
  timestamp?: string;
}

export interface ParsedImportConversation {
  title: string;
  messages: ParsedImportMessage[];
  createdAt?: string;
}

export interface ImportChatResult {
  conversationsImported: number;
  messagesImported: number;
  firstConversationId: string | null;
  title: string;
  isFullBackup?: boolean;
}

// ---------------------------------------------------------------------------
// Filename & Text Normalization Helpers
// ---------------------------------------------------------------------------

function titleFromFilename(filename?: string): string {
  if (!filename) return "Imported chat";
  const base = filename
    .replace(/^.*[\\/]/, "")
    .replace(/\.(md|markdown|pdf|docx|txt|json)$/i, "")
    .replace(/[_-]+/g, " ")
    .trim();
  return base || "Imported chat";
}

function normalizeNewlines(text: string): string {
  return text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function decodeXmlEntities(str: string): string {
  return str.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (m, code) => {
    switch (code) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        const num =
          code.startsWith("#x") || code.startsWith("#X")
            ? parseInt(code.slice(2), 16)
            : parseInt(code.slice(1), 10);
        if (Number.isFinite(num) && num >= 0 && num <= 0x10ffff) {
          try {
            return String.fromCodePoint(num);
          } catch {
            return m;
          }
        }
        return m;
      }
    }
  });
}

// ---------------------------------------------------------------------------
// 1. Markdown / Plain-Text Chat Parser
// ---------------------------------------------------------------------------

const USER_LABELS = "(?:user|human|you|prompt|me)";
const ASSISTANT_LABELS =
  "(?:assistant|ai|onyxagent|onyx|chatgpt|gpt|claude|gemini|model|bot|response)";

// Matches headings like:
//   ## USER
//   ## [001] USER — Dec 14, 2026
//   ### Assistant
//   **User:** hello
//   User: hello
//   [001] USER · 12:34
const SPEAKER_HEADING_RE = new RegExp(
  "^(?:#{1,6}\\s+)?(?:\\[\\d+\\]\\s*)?(?:\\*\\*|__)?(" +
    USER_LABELS +
    "|" +
    ASSISTANT_LABELS +
    ")(?:\\*\\*|__)?\\s*(?:(?:[—–·•|\\-]\\s*.+)?|:\\s*(.*))?$",
  "i",
);

const USER_LABEL_TEST = new RegExp("^" + USER_LABELS + "$", "i");

function matchSpeakerLine(
  line: string,
): { role: "user" | "assistant"; inlineContent: string } | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const isFormattedHeader =
    /^#{1,6}\s+/.test(trimmed) ||
    /^\*\*/.test(trimmed) ||
    /^__/.test(trimmed) ||
    /^\[\d+\]\s+/.test(trimmed) ||
    /^[A-Za-z][A-Za-z0-9 ]{0,15}:/.test(trimmed) ||
    /^(?:USER|ASSISTANT|HUMAN|ONYXAGENT|CHATGPT|CLAUDE|GEMINI)(?:\s*[—–·•|\-]\s*.+)?$/.test(
      trimmed,
    );
  if (!isFormattedHeader) return null;

  const m = SPEAKER_HEADING_RE.exec(trimmed);
  if (!m || !m[1]) return null;
  const role: "user" | "assistant" = USER_LABEL_TEST.test(m[1]) ? "user" : "assistant";
  const inlineContent = (m[2] ?? "").trim();
  return { role, inlineContent };
}

/**
 * Parse a Markdown or plain-text chat transcript (OnyxAgent exports, ChatGPT,
 * Claude, generic transcripts, or standalone notes) into a conversation.
 */
export function parseMarkdownChat(
  rawText: string,
  filename?: string,
): ParsedImportConversation {
  const text = normalizeNewlines(rawText).trim();
  let title = titleFromFilename(filename);
  if (!text) {
    return { title, messages: [] };
  }

  const lines = text.split("\n");
  const messages: ParsedImportMessage[] = [];
  let currentRole: "user" | "assistant" | null = null;
  let currentBuf: string[] = [];
  let inCodeFence = false;
  let inTocBlock = false;
  let sawFirstHeading = false;

  const flush = () => {
    if (!currentRole) return;
    const body = currentBuf
      .join("\n")
      .replace(/^(?:\s*---\s*\n)+/, "")
      .replace(/(?:\n\s*---\s*)+$/, "")
      .trim();
    if (body) {
      messages.push({ role: currentRole, content: body });
    }
    currentBuf = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (/^```/.test(trimmed) || /^~~~/.test(trimmed)) {
      inCodeFence = !inCodeFence;
      if (currentRole) currentBuf.push(line);
      continue;
    }

    if (!inCodeFence) {
      if (!currentRole && /^#{1,3}\s+table of contents$/i.test(trimmed)) {
        inTocBlock = true;
        continue;
      }
      if (inTocBlock) {
        if (/^---+$/.test(trimmed)) {
          inTocBlock = false;
          continue;
        }
        const speakerCheck = matchSpeakerLine(line);
        if (!speakerCheck) {
          continue;
        }
        inTocBlock = false;
      }

      if (!currentRole && !sawFirstHeading && /^#\s+(.+)$/.test(trimmed)) {
        const headingText = trimmed.replace(/^#\s+/, "").trim();
        if (headingText && !matchSpeakerLine(line)) {
          title = headingText;
          sawFirstHeading = true;
          continue;
        }
      }

      const speaker = matchSpeakerLine(line);
      if (speaker) {
        flush();
        currentRole = speaker.role;
        if (speaker.inlineContent) {
          currentBuf.push(speaker.inlineContent);
        }
        continue;
      }

      if (
        !currentRole &&
        (/^---+$/.test(trimmed) ||
          /^\*Exported\b/i.test(trimmed) ||
          /^>\s*\*\*(?:Project|Exported|Date|Messages):/i.test(trimmed))
      ) {
        continue;
      }
    }

    if (currentRole) {
      currentBuf.push(line);
    }
  }
  flush();

  if (messages.length === 0) {
    const cleaned = text.replace(/^#\s+[^\n]+\n+/, "").trim() || text;
    messages.push({ role: "user", content: cleaned });
  }

  return { title: title.slice(0, 120), messages };
}

// ---------------------------------------------------------------------------
// 2. DOCX Text Extractor (Pure JS via fflate)
// ---------------------------------------------------------------------------

/**
 * Extract structured Markdown-compatible text from a .docx file buffer.
 * Preserves headings (# / ## / ###) so speaker headings exported to DOCX
 * round-trip cleanly through `parseMarkdownChat`.
 */
export function extractDocxText(bytes: Uint8Array): string {
  const archive = unzipSync(bytes);
  const docEntry =
    archive["word/document.xml"] ??
    Object.entries(archive).find(([k]) => k.toLowerCase() === "word/document.xml")?.[1];
  if (!docEntry) {
    throw new Error("Invalid DOCX file: missing word/document.xml");
  }

  const xml = strFromU8(docEntry);
  const paragraphs: string[] = [];

  const pRegex = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
  let pm: RegExpExecArray | null;
  while ((pm = pRegex.exec(xml)) !== null) {
    const pInner = pm[1] ?? "";

    let headingPrefix = "";
    const styleMatch = /<w:pStyle\b[^>]*w:val="([^"]+)"/i.exec(pInner);
    if (styleMatch?.[1]) {
      const styleVal = styleMatch[1].toLowerCase();
      if (styleVal === "title" || styleVal === "heading1" || styleVal === "heading 1") {
        headingPrefix = "# ";
      } else if (styleVal === "heading2" || styleVal === "heading 2") {
        headingPrefix = "## ";
      } else if (styleVal === "heading3" || styleVal === "heading 3") {
        headingPrefix = "### ";
      }
    }

    let lineText = "";
    const tokenRegex =
      /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:(?:br|cr)\b[^>]*\/>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tokenRegex.exec(pInner)) !== null) {
      if (tm[1] !== undefined) {
        lineText += decodeXmlEntities(tm[1]);
      } else if (tm[0].startsWith("<w:tab")) {
        lineText += "\t";
      } else {
        lineText += "\n";
      }
    }

    const cleaned = lineText.trim();
    if (cleaned) {
      paragraphs.push(headingPrefix + cleaned);
    }
  }

  return paragraphs.join("\n\n").trim();
}

// ---------------------------------------------------------------------------
// 3. PDF Text Extractor (Pure JS via fflate + ToUnicode CMap decoder)
// ---------------------------------------------------------------------------

function latin1FromBytes(bytes: Uint8Array, start = 0, end = bytes.length): string {
  const CHUNK = 0x8000;
  let out = "";
  for (let i = start; i < end; i += CHUNK) {
    const slice = bytes.subarray(i, Math.min(end, i + CHUNK));
    out += String.fromCharCode(...slice);
  }
  return out;
}

function tryInflatePdfStream(raw: Uint8Array): Uint8Array | null {
  let s = 0;
  let e = raw.length;
  while (s < e && (raw[s] === 0x0d || raw[s] === 0x0a)) s++;
  while (e > s && (raw[e - 1] === 0x0d || raw[e - 1] === 0x0a)) e--;
  const trimmed = raw.subarray(s, e);
  if (trimmed.length === 0) return null;
  try {
    return unzlibSync(trimmed);
  } catch {
    try {
      return inflateSync(trimmed);
    } catch {
      return null;
    }
  }
}

function decodeHexToUtf16(hex: string): string {
  const clean = hex.replace(/\s+/g, "");
  if (clean.length === 0) return "";
  const padded = clean.length % 2 === 1 ? clean + "0" : clean;
  if (padded.length >= 4 && padded.length % 4 === 0) {
    let out = "";
    for (let i = 0; i < padded.length; i += 4) {
      const code = parseInt(padded.slice(i, i + 4), 16);
      if (Number.isFinite(code) && code !== 0xfeff) {
        out += String.fromCharCode(code);
      }
    }
    return out;
  }
  let out = "";
  for (let i = 0; i < padded.length; i += 2) {
    const code = parseInt(padded.slice(i, i + 2), 16);
    if (Number.isFinite(code)) out += String.fromCharCode(code);
  }
  return out;
}

function parseToUnicodeCMap(text: string, cmap: Map<string, string>): void {
  const bfCharBlockRe = /beginbfchar([\s\S]*?)endbfchar/g;
  let m: RegExpExecArray | null;
  while ((m = bfCharBlockRe.exec(text)) !== null) {
    const pairRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let pm: RegExpExecArray | null;
    while ((pm = pairRe.exec(m[1]!)) !== null) {
      const src = pm[1]!.toUpperCase();
      const dst = decodeHexToUtf16(pm[2]!);
      if (dst) cmap.set(src, dst);
    }
  }

  const bfRangeBlockRe = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((m = bfRangeBlockRe.exec(text)) !== null) {
    const lines = m[1]!.split(/\r?\n/);
    for (const line of lines) {
      const simpleRange = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/.exec(line);
      if (simpleRange) {
        const start = parseInt(simpleRange[1]!, 16);
        const end = parseInt(simpleRange[2]!, 16);
        const width = simpleRange[1]!.length;
        const dstCode = parseInt(simpleRange[3]!, 16);
        const count = Math.min(end - start + 1, 2048);
        for (let i = 0; i < count; i++) {
          const key = (start + i).toString(16).toUpperCase().padStart(width, "0");
          cmap.set(key, String.fromCodePoint(dstCode + i));
        }
        continue;
      }
      const arrayRange = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*\[([\s\S]*?)\]/.exec(line);
      if (arrayRange) {
        const start = parseInt(arrayRange[1]!, 16);
        const width = arrayRange[1]!.length;
        const hexItems = arrayRange[3]!.match(/<([0-9a-fA-F]+)>/g) ?? [];
        for (let i = 0; i < hexItems.length; i++) {
          const key = (start + i).toString(16).toUpperCase().padStart(width, "0");
          const val = decodeHexToUtf16(hexItems[i]!.slice(1, -1));
          if (val) cmap.set(key, val);
        }
      }
    }
  }
}

function decodePdfLiteralString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = raw[++i];
    if (next === undefined) break;
    switch (next) {
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      case "(":
      case ")":
      case "\\":
        out += next;
        break;
      case "\n":
        break;
      case "\r":
        if (raw[i + 1] === "\n") i++;
        break;
      default: {
        if (next >= "0" && next <= "7") {
          let oct = next;
          if (raw[i + 1] && raw[i + 1]! >= "0" && raw[i + 1]! <= "7") oct += raw[++i];
          if (raw[i + 1] && raw[i + 1]! >= "0" && raw[i + 1]! <= "7") oct += raw[++i];
          out += String.fromCharCode(parseInt(oct, 8) & 0xff);
        } else {
          out += next;
        }
      }
    }
  }
  return out;
}

function decodePdfHexString(hex: string, cmap: Map<string, string>): string {
  const clean = hex.replace(/\s+/g, "").toUpperCase();
  if (!clean) return "";
  const padded = clean.length % 2 === 1 ? clean + "0" : clean;

  if (cmap.size > 0) {
    if (padded.length % 4 === 0) {
      let hits = 0;
      let out = "";
      const total = padded.length / 4;
      for (let i = 0; i < padded.length; i += 4) {
        const key = padded.slice(i, i + 4);
        const mapped = cmap.get(key);
        if (mapped !== undefined) {
          out += mapped;
          hits++;
        } else {
          const code = parseInt(key, 16);
          if (code >= 32 && code < 0xd800) out += String.fromCharCode(code);
        }
      }
      if (hits > 0 && hits >= total * 0.3) return out;
    }
    let hits2 = 0;
    let out2 = "";
    const total2 = padded.length / 2;
    for (let i = 0; i < padded.length; i += 2) {
      const key = padded.slice(i, i + 2);
      const mapped = cmap.get(key);
      if (mapped !== undefined) {
        out2 += mapped;
        hits2++;
      } else {
        const code = parseInt(key, 16);
        if (code >= 32 && code < 127) out2 += String.fromCharCode(code);
      }
    }
    if (hits2 > 0 && hits2 >= total2 * 0.3) return out2;
  }

  if (padded.startsWith("FEFF")) {
    return decodeHexToUtf16(padded.slice(4));
  }
  if (padded.length >= 4 && padded.length % 4 === 0) {
    let zeroHighBytes = 0;
    for (let i = 0; i < padded.length; i += 4) {
      if (padded[i] === "0" && padded[i + 1] === "0") zeroHighBytes++;
    }
    if (zeroHighBytes >= padded.length / 8) {
      return decodeHexToUtf16(padded);
    }
  }

  let out = "";
  for (let i = 0; i < padded.length; i += 2) {
    const code = parseInt(padded.slice(i, i + 2), 16);
    if (code >= 9 && code !== 127) out += String.fromCharCode(code);
  }
  return out;
}

function extractTextFromPdfContentStream(streamText: string, cmap: Map<string, string>): string {
  const out: string[] = [];
  const btRe = /\bBT\b([\s\S]*?)\bET\b/g;
  let bm: RegExpExecArray | null;

  while ((bm = btRe.exec(streamText)) !== null) {
    const block = bm[1]!;
    let i = 0;
    const len = block.length;
    const operands: Array<
      | { kind: "str"; value: string }
      | { kind: "hex"; value: string }
      | { kind: "num"; value: number }
      | { kind: "arr"; items: Array<{ kind: "str" | "hex" | "num"; value: string | number }> }
    > = [];
    let lastY: number | null = null;
    let lineBuf = "";

    const flushLine = (doubleBreak = false) => {
      if (lineBuf.trim()) {
        out.push(lineBuf.trimEnd());
        if (doubleBreak) out.push("");
      }
      lineBuf = "";
    };

    const readLiteral = (): string => {
      i++;
      let depth = 1;
      let raw = "";
      while (i < len && depth > 0) {
        const c = block[i]!;
        if (c === "\\" && i + 1 < len) {
          raw += c + block[i + 1]!;
          i += 2;
          continue;
        }
        if (c === "(") depth++;
        else if (c === ")") {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
        raw += c;
        i++;
      }
      return decodePdfLiteralString(raw);
    };

    const readHex = (): string => {
      i++;
      const start = i;
      while (i < len && block[i] !== ">") i++;
      const hex = block.slice(start, i);
      if (i < len && block[i] === ">") i++;
      return decodePdfHexString(hex, cmap);
    };

    while (i < len) {
      const ch = block[i]!;
      if (/\s/.test(ch)) {
        i++;
        continue;
      }
      if (ch === "%") {
        while (i < len && block[i] !== "\n" && block[i] !== "\r") i++;
        continue;
      }
      if (ch === "(") {
        operands.push({ kind: "str", value: readLiteral() });
        continue;
      }
      if (ch === "<" && block[i + 1] !== "<") {
        operands.push({ kind: "hex", value: readHex() });
        continue;
      }
      if (ch === "[") {
        i++;
        const items: Array<{ kind: "str" | "hex" | "num"; value: string | number }> = [];
        while (i < len && block[i] !== "]") {
          const c = block[i]!;
          if (/\s/.test(c)) {
            i++;
          } else if (c === "(") {
            items.push({ kind: "str", value: readLiteral() });
          } else if (c === "<" && block[i + 1] !== "<") {
            items.push({ kind: "hex", value: readHex() });
          } else {
            const start = i;
            while (i < len && !/[\s\[\]()<>\/%]/.test(block[i]!)) i++;
            const num = Number(block.slice(start, i));
            if (Number.isFinite(num)) items.push({ kind: "num", value: num });
          }
        }
        if (i < len && block[i] === "]") i++;
        operands.push({ kind: "arr", items });
        continue;
      }
      if (ch === "/") {
        i++;
        while (i < len && !/[\s\[\]()<>\/%]/.test(block[i]!)) i++;
        continue;
      }

      const start = i;
      while (i < len && !/[\s\[\]()<>\/%]/.test(block[i]!)) i++;
      const tok = block.slice(start, i);
      if (!tok) {
        i++;
        continue;
      }
      if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(tok)) {
        operands.push({ kind: "num", value: Number(tok) });
        continue;
      }

      if (tok === "Tj") {
        const last = operands[operands.length - 1];
        if (last && (last.kind === "str" || last.kind === "hex")) {
          lineBuf += last.value;
        }
        operands.length = 0;
      } else if (tok === "TJ") {
        const last = operands[operands.length - 1];
        if (last && last.kind === "arr") {
          for (const it of last.items) {
            if (it.kind === "str" || it.kind === "hex") {
              lineBuf += String(it.value);
            } else if (it.kind === "num" && Number(it.value) <= -150) {
              if (lineBuf && !lineBuf.endsWith(" ")) lineBuf += " ";
            }
          }
        }
        operands.length = 0;
      } else if (tok === "'" || tok === '"') {
        flushLine(false);
        const last = operands[operands.length - 1];
        if (last && (last.kind === "str" || last.kind === "hex")) {
          lineBuf += last.value;
        }
        operands.length = 0;
      } else if (tok === "T*") {
        flushLine(false);
        operands.length = 0;
      } else if (tok === "Td" || tok === "TD") {
        const ty = operands[operands.length - 1];
        if (ty?.kind === "num" && Math.abs(ty.value) > 2) {
          flushLine(Math.abs(ty.value) > 20);
        } else if (lineBuf && !lineBuf.endsWith(" ")) {
          lineBuf += " ";
        }
        operands.length = 0;
      } else if (tok === "Tm") {
        const f = operands[operands.length - 1];
        if (f?.kind === "num") {
          if (lastY !== null && Math.abs(f.value - lastY) > 2) {
            flushLine(Math.abs(f.value - lastY) > 20);
          }
          lastY = f.value;
        }
        operands.length = 0;
      } else {
        operands.length = 0;
      }
    }

    flushLine(false);
  }

  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Extract readable text from a .pdf file buffer in pure JavaScript (supports
 * uncompressed and FlateDecode compressed streams + ToUnicode CMap fonts).
 */
export function extractPdfText(bytes: Uint8Array): string {
  const rawLatin1 = latin1FromBytes(bytes);
  if (!rawLatin1.includes("%PDF")) {
    throw new Error("Invalid PDF file: missing %PDF header");
  }

  const decodedStreams: string[] = [];
  const cmap = new Map<string, string>();

  const streamTokenRe = /stream\r?\n/g;
  let sm: RegExpExecArray | null;
  while ((sm = streamTokenRe.exec(rawLatin1)) !== null) {
    const headerSlice = rawLatin1.slice(Math.max(0, sm.index - 400), sm.index);
    const dataStart = sm.index + sm[0].length;
    const endIdx = rawLatin1.indexOf("endstream", dataStart);
    if (endIdx === -1) break;

    const isFlate = /\/FlateDecode\b/.test(headerSlice);
    const isImage = /\/Subtype\s*\/Image\b/.test(headerSlice);
    if (!isImage) {
      let contentText: string | null = null;
      if (isFlate) {
        const inflated = tryInflatePdfStream(bytes.subarray(dataStart, endIdx));
        if (inflated) {
          contentText = latin1FromBytes(inflated);
        }
      } else {
        contentText = rawLatin1.slice(dataStart, endIdx);
      }

      if (contentText) {
        if (
          contentText.includes("beginbfchar") ||
          contentText.includes("beginbfrange")
        ) {
          parseToUnicodeCMap(contentText, cmap);
        } else if (contentText.includes("BT") && contentText.includes("ET")) {
          decodedStreams.push(contentText);
        }
      }
    }

    streamTokenRe.lastIndex = endIdx + 9;
  }

  const chunks: string[] = [];
  for (const s of decodedStreams) {
    const extracted = extractTextFromPdfContentStream(s, cmap);
    if (extracted) chunks.push(extracted);
  }

  if (chunks.length === 0 && rawLatin1.includes("BT") && rawLatin1.includes("ET")) {
    const extracted = extractTextFromPdfContentStream(rawLatin1, cmap);
    if (extracted) chunks.push(extracted);
  }

  const fullText = chunks.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!fullText) {
    throw new Error(
      "Could not extract text from this PDF (it may be scanned images or encrypted).",
    );
  }
  return fullText;
}

// ---------------------------------------------------------------------------
// 4. JSON Chat Parser (OnyxAgent, ChatGPT, Generic)
// ---------------------------------------------------------------------------

function normalizeRole(raw: unknown): "user" | "assistant" | null {
  if (typeof raw !== "string") return null;
  const r = raw.toLowerCase().trim();
  if (r === "user" || r === "human") return "user";
  if (r === "assistant" || r === "model" || r === "ai" || r === "bot") return "assistant";
  return null;
}

function extractMessageContent(raw: unknown): string {
  if (typeof raw === "string") return raw.trim();
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.parts)) {
      return obj.parts
        .map((p) =>
          typeof p === "string"
            ? p
            : p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string"
              ? (p as { text: string }).text
              : "",
        )
        .filter(Boolean)
        .join("\n")
        .trim();
    }
    if (typeof obj.text === "string") return obj.text.trim();
  }
  return "";
}

function parseChatGptExport(items: unknown[]): ParsedImportConversation[] {
  const out: ParsedImportConversation[] = [];
  for (const entry of items) {
    if (!entry || typeof entry !== "object") continue;
    const conv = entry as {
      title?: unknown;
      create_time?: unknown;
      mapping?: Record<
        string,
        {
          parent?: string | null;
          children?: string[];
          message?: {
            author?: { role?: unknown };
            content?: unknown;
            create_time?: number | null;
          } | null;
        }
      >;
    };
    if (!conv.mapping || typeof conv.mapping !== "object") continue;

    const nodes: Array<{ role: "user" | "assistant"; content: string; ts: number; order: number }> = [];
    let order = 0;
    for (const node of Object.values(conv.mapping)) {
      order++;
      const msg = node?.message;
      if (!msg) continue;
      const role = normalizeRole(msg.author?.role);
      if (!role) continue;
      const content = extractMessageContent(msg.content);
      if (!content) continue;
      const ts = typeof msg.create_time === "number" ? msg.create_time * 1000 : order;
      nodes.push({ role, content, ts, order });
    }
    nodes.sort((a, b) => a.ts - b.ts || a.order - b.order);
    if (nodes.length === 0) continue;

    out.push({
      title:
        typeof conv.title === "string" && conv.title.trim()
          ? conv.title.trim()
          : "Imported ChatGPT conversation",
      createdAt:
        typeof conv.create_time === "number"
          ? new Date(conv.create_time * 1000).toISOString()
          : undefined,
      messages: nodes.map((n) => ({
        role: n.role,
        content: n.content,
        timestamp: n.ts > 1e11 ? new Date(n.ts).toISOString() : undefined,
      })),
    });
  }
  return out;
}

/**
 * Parse JSON chat exports from OnyxAgent, ChatGPT (conversations.json), or
 * generic `{ title, messages }` / `[{ role, content }]` formats.
 */
export function parseJsonChats(
  rawText: string,
  filename?: string,
): ParsedImportConversation[] {
  const parsed: unknown = JSON.parse(rawText);
  const fallbackTitle = titleFromFilename(filename);

  if (Array.isArray(parsed)) {
    if (
      parsed.some(
        (x) => x && typeof x === "object" && "mapping" in (x as Record<string, unknown>),
      )
    ) {
      return parseChatGptExport(parsed);
    }
    const msgs: ParsedImportMessage[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const role = normalizeRole(rec.role);
      const content = extractMessageContent(rec.content ?? rec.text);
      if (role && content) {
        msgs.push({
          role,
          content,
          timestamp: typeof rec.created_at === "string" ? rec.created_at : undefined,
        });
      }
    }
    return msgs.length > 0 ? [{ title: fallbackTitle, messages: msgs }] : [];
  }

  if (!parsed || typeof parsed !== "object") return [];
  const obj = parsed as Record<string, unknown>;

  if (Array.isArray(obj.conversations)) {
    const allMsgs = Array.isArray(obj.messages)
      ? (obj.messages as Array<Record<string, unknown>>)
      : [];
    const byConv = new Map<string, Array<Record<string, unknown>>>();
    for (const m of allMsgs) {
      const cid = typeof m.conversation_id === "string" ? m.conversation_id : "";
      if (!cid) continue;
      const list = byConv.get(cid) ?? [];
      list.push(m);
      byConv.set(cid, list);
    }
    const out: ParsedImportConversation[] = [];
    for (const c of obj.conversations as Array<Record<string, unknown>>) {
      const cid = typeof c.id === "string" ? c.id : "";
      const rawMessages = (byConv.get(cid) ?? []).sort((a, b) =>
        String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")),
      );
      const msgs: ParsedImportMessage[] = [];
      for (const m of rawMessages) {
        const role = normalizeRole(m.role);
        const content = extractMessageContent(m.content);
        if (role && content) {
          msgs.push({
            role,
            content,
            timestamp: typeof m.created_at === "string" ? m.created_at : undefined,
          });
        }
      }
      if (msgs.length > 0) {
        out.push({
          title:
            typeof c.title === "string" && c.title.trim() ? c.title.trim() : fallbackTitle,
          createdAt: typeof c.created_at === "string" ? c.created_at : undefined,
          messages: msgs,
        });
      }
    }
    return out;
  }

  const target =
    obj.conversation && typeof obj.conversation === "object"
      ? (obj.conversation as Record<string, unknown>)
      : obj;
  if (Array.isArray(target.messages)) {
    const msgs: ParsedImportMessage[] = [];
    for (const item of target.messages) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const role = normalizeRole(rec.role);
      const content = extractMessageContent(rec.content ?? rec.text);
      if (role && content) {
        msgs.push({
          role,
          content,
          timestamp:
            typeof rec.created_at === "string"
              ? rec.created_at
              : typeof rec.timestamp === "string"
                ? rec.timestamp
                : undefined,
        });
      }
    }
    if (msgs.length > 0) {
      return [
        {
          title:
            typeof target.title === "string" && target.title.trim()
              ? target.title.trim()
              : fallbackTitle,
          messages: msgs,
        },
      ];
    }
  }

  return [];
}

/** True when a parsed JSON payload is a full OnyxAgent workspace backup. */
export function isOnyxFullBackup(raw: unknown): raw is Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  return (
    "exportedAt" in obj ||
    Array.isArray(obj.aiProviders) ||
    Array.isArray(obj.userSettings) ||
    Array.isArray(obj.opfsFiles) ||
    Array.isArray(obj.skills)
  );
}

// ---------------------------------------------------------------------------
// 5. Base64 Binary Helpers (safe for large ArrayBuffers)
// ---------------------------------------------------------------------------

export function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + CHUNK)));
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 6. Full Local Backup Export & Import (Dexie + OPFS)
// ---------------------------------------------------------------------------

export interface BackupImportSummary {
  conversations: number;
  messages: number;
  opfsFiles: number;
  otherRecords: number;
}

/**
 * Export all user data (Dexie tables + base64 OPFS workspace files) as a
 * chunked JSON Blob — avoids single-string JSON.stringify RangeErrors on large
 * backups and preserves binary files without UTF-8 corruption.
 */
export async function exportAllLocalData(userId: string): Promise<{
  blob: Blob;
  filename: string;
  stats: { conversations: number; messages: number; opfsFiles: number };
}> {
  const { db } = await import("@/lib/db");
  const opfs = await import("@/lib/storage/opfs");

  const safeToArray = async <T,>(fn: () => Promise<T[]>): Promise<T[]> => {
    try {
      return await fn();
    } catch {
      return [];
    }
  };

  const conversations = await safeToArray(() =>
    db.conversations.where("user_id").equals(userId).toArray(),
  );
  const convIds = conversations.map((c) => c.id);
  const messages =
    convIds.length > 0
      ? await safeToArray(() =>
          db.messages.where("conversation_id").anyOf(convIds).toArray(),
        )
      : [];
  const msgIds = messages.map((m) => m.id);
  const toolCalls =
    msgIds.length > 0
      ? await safeToArray(() =>
          db.tool_calls.where("message_id").anyOf(msgIds).toArray(),
        )
      : [];

  const aiProviders = await safeToArray(() =>
    db.ai_providers.where("user_id").equals(userId).toArray(),
  );
  const userSettings = await safeToArray(() =>
    db.user_settings.where("user_id").equals(userId).toArray(),
  );
  const skills = await safeToArray(() =>
    db.skills.where("user_id").equals(userId).toArray(),
  );
  const files = await safeToArray(() =>
    db.chat_files.where("user_id").equals(userId).toArray(),
  );
  const mcpServers = await safeToArray(() =>
    db.mcp_servers.where("user_id").equals(userId).toArray(),
  );
  const customTools = await safeToArray(() =>
    db.custom_tools.where("user_id").equals(userId).toArray(),
  );
  const slashCommands = await safeToArray(() =>
    db.user_slash_commands.where("user_id").equals(userId).toArray(),
  );
  const projects = await safeToArray(() =>
    db.projects.where("user_id").equals(userId).toArray(),
  );
  const projectIds = projects.map((p) => p.id);
  const projectMemories =
    projectIds.length > 0
      ? await safeToArray(() =>
          db.project_memories.where("project_id").anyOf(projectIds).toArray(),
        )
      : [];
  const messageRatings = await safeToArray(() =>
    db.message_ratings.where("user_id").equals(userId).toArray(),
  );
  const scheduledTasks = await safeToArray(() =>
    db.scheduled_tasks.where("user_id").equals(userId).toArray(),
  );

  const parts: BlobPart[] = [];
  parts.push(
    '{"version":2,"exportedAt":' +
      JSON.stringify(new Date().toISOString()) +
      ',"userId":' +
      JSON.stringify(userId) +
      ',"conversations":' +
      JSON.stringify(conversations) +
      ',"messages":' +
      JSON.stringify(messages) +
      ',"toolCalls":' +
      JSON.stringify(toolCalls) +
      ',"aiProviders":' +
      JSON.stringify(aiProviders) +
      ',"userSettings":' +
      JSON.stringify(userSettings) +
      ',"skills":' +
      JSON.stringify(skills) +
      ',"files":' +
      JSON.stringify(files) +
      ',"mcpServers":' +
      JSON.stringify(mcpServers) +
      ',"customTools":' +
      JSON.stringify(customTools) +
      ',"slashCommands":' +
      JSON.stringify(slashCommands) +
      ',"projects":' +
      JSON.stringify(projects) +
      ',"projectMemories":' +
      JSON.stringify(projectMemories) +
      ',"messageRatings":' +
      JSON.stringify(messageRatings) +
      ',"scheduledTasks":' +
      JSON.stringify(scheduledTasks) +
      ',"opfsFiles":[',
  );

  let opfsCount = 0;
  if (opfs.isOPFSAvailable()) {
    try {
      const dir = await opfs.ensurePath(userId, "workspace");
      const walked = await opfs.walkFiles(dir);
      for (const f of walked) {
        try {
          const file = await f.handle.getFile();
          const buf = new Uint8Array(await file.arrayBuffer());
          const entry = {
            path: f.path,
            content: bytesToBase64(buf),
            isBase64: true,
            mimeType: file.type || "application/octet-stream",
          };
          if (opfsCount > 0) parts.push(",");
          parts.push(JSON.stringify(entry));
          opfsCount++;
        } catch {
          // Skip unreadable file handle cleanly
        }
      }
    } catch {
      // OPFS workspace empty or unavailable
    }
  }
  parts.push("]}");

  const blob = new Blob(parts, { type: "application/json" });
  const filename = `onyxagent-backup-${new Date().toISOString().slice(0, 10)}.json`;
  return {
    blob,
    filename,
    stats: {
      conversations: conversations.length,
      messages: messages.length,
      opfsFiles: opfsCount,
    },
  };
}

/**
 * Import a full OnyxAgent backup JSON into Dexie + OPFS, automatically remapping
 * `user_id` to the currently signed-in `userId` so imported data is visible
 * immediately even across browsers or accounts.
 */
export async function importAllLocalData(
  raw: Record<string, unknown>,
  userId: string,
): Promise<BackupImportSummary> {
  const { db } = await import("@/lib/db");
  const opfs = await import("@/lib/storage/opfs");

  const summary: BackupImportSummary = {
    conversations: 0,
    messages: 0,
    opfsFiles: 0,
    otherRecords: 0,
  };

  const withUserId = <T extends Record<string, unknown>>(row: T): T => ({
    ...row,
    user_id: userId,
  });

  if (Array.isArray(raw.conversations)) {
    for (const conv of raw.conversations) {
      if (!conv || typeof conv !== "object") continue;
      try {
        await db.conversations.put(withUserId(conv as Record<string, unknown>) as never);
        summary.conversations++;
      } catch {}
    }
  }

  if (Array.isArray(raw.messages)) {
    for (const msg of raw.messages) {
      if (!msg || typeof msg !== "object") continue;
      try {
        await db.messages.put(msg as never);
        summary.messages++;
      } catch {}
    }
  }

  if (Array.isArray(raw.toolCalls)) {
    for (const tc of raw.toolCalls) {
      if (!tc || typeof tc !== "object") continue;
      try {
        await db.tool_calls.put(tc as never);
        summary.otherRecords++;
      } catch {}
    }
  }

  if (Array.isArray(raw.aiProviders)) {
    for (const p of raw.aiProviders) {
      if (!p || typeof p !== "object") continue;
      try {
        await db.ai_providers.put(withUserId(p as Record<string, unknown>) as never);
        summary.otherRecords++;
      } catch {}
    }
  }

  if (Array.isArray(raw.userSettings) && raw.userSettings.length > 0) {
    const existing = await db.user_settings
      .where("user_id")
      .equals(userId)
      .first()
      .catch(() => undefined);
    for (const s of raw.userSettings) {
      if (!s || typeof s !== "object") continue;
      try {
        const mapped = withUserId(s as Record<string, unknown>);
        if (existing?.id) mapped.id = existing.id;
        await db.user_settings.put(mapped as never);
        summary.otherRecords++;
      } catch {}
    }
  }

  const userScopedTables: Array<[string, { put: (row: never) => PromiseLike<unknown> }]> = [
    ["skills", db.skills],
    ["files", db.chat_files],
    ["mcpServers", db.mcp_servers],
    ["customTools", db.custom_tools],
    ["slashCommands", db.user_slash_commands],
    ["projects", db.projects],
    ["messageRatings", db.message_ratings],
    ["scheduledTasks", db.scheduled_tasks],
  ];

  for (const [key, table] of userScopedTables) {
    const list = raw[key];
    if (!Array.isArray(list)) continue;
    for (const row of list) {
      if (!row || typeof row !== "object") continue;
      try {
        await table.put(withUserId(row as Record<string, unknown>) as never);
        summary.otherRecords++;
      } catch {}
    }
  }

  if (Array.isArray(raw.projectMemories)) {
    for (const mem of raw.projectMemories) {
      if (!mem || typeof mem !== "object") continue;
      try {
        await db.project_memories.put(mem as never);
        summary.otherRecords++;
      } catch {}
    }
  }

  if (Array.isArray(raw.opfsFiles) && opfs.isOPFSAvailable()) {
    for (const f of raw.opfsFiles) {
      if (!f || typeof f !== "object") continue;
      const entry = f as {
        path?: unknown;
        content?: unknown;
        isBase64?: unknown;
      };
      if (typeof entry.path !== "string" || typeof entry.content !== "string") continue;
      try {
        const cleanPath = entry.path.replace(/^\/+/, "");
        const segments = cleanPath.split("/").filter(Boolean);
        const filename = segments.pop() || "file";
        const subPath = segments.length > 0 ? `workspace/${segments.join("/")}` : "workspace";
        const payload: Blob | string = entry.isBase64
          ? new Blob([base64ToBytes(entry.content).slice().buffer as ArrayBuffer])
          : entry.content;
        await opfs.writeFile(userId, subPath, filename, payload);
        summary.opfsFiles++;
      } catch {}
    }
  }

  return summary;
}

// ---------------------------------------------------------------------------
// 7. Persist Imported Chat Files (.md / .pdf / .docx / .txt / .json) to Dexie
// ---------------------------------------------------------------------------

function makeUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `imp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export async function saveParsedConversationsToDb(
  parsedList: ParsedImportConversation[],
  userId: string,
): Promise<ImportChatResult> {
  const { db } = await import("@/lib/db");
  let firstConversationId: string | null = null;
  let firstTitle = "Imported chat";
  let conversationsImported = 0;
  let messagesImported = 0;

  for (const conv of parsedList) {
    if (!conv.messages || conv.messages.length === 0) continue;
    const convId = makeUuid();
    const baseMs = conv.createdAt ? Date.parse(conv.createdAt) || Date.now() : Date.now();
    const nowIso = new Date(baseMs).toISOString();
    const lastIso = new Date(baseMs + conv.messages.length * 1000).toISOString();

    await db.conversations.put({
      id: convId,
      user_id: userId,
      title: conv.title || "Imported chat",
      is_archived: false,
      is_demo: false,
      message_count: conv.messages.length,
      created_at: nowIso,
      updated_at: lastIso,
      last_message_at: lastIso,
    } as never);

    for (let idx = 0; idx < conv.messages.length; idx++) {
      const m = conv.messages[idx]!;
      const msgIso = m.timestamp ?? new Date(baseMs + (idx + 1) * 1000).toISOString();
      await db.messages.put({
        id: makeUuid(),
        conversation_id: convId,
        role: m.role,
        content: m.content,
        created_at: msgIso,
      } as never);
      messagesImported++;
    }

    if (!firstConversationId) {
      firstConversationId = convId;
      firstTitle = conv.title || "Imported chat";
    }
    conversationsImported++;
  }

  return {
    conversationsImported,
    messagesImported,
    firstConversationId,
    title: firstTitle,
  };
}

/**
 * Import a chat file (.md, .markdown, .pdf, .docx, .txt, or .json) directly
 * into the active user's local IndexedDB database.
 */
export async function importChatFileToDb(
  file: File,
  userId: string,
): Promise<ImportChatResult> {
  const ext = (file.name.split(".").pop() ?? "").toLowerCase();

  if (ext === "json" || file.type === "application/json") {
    const text = await file.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("Invalid JSON file");
    }
    if (isOnyxFullBackup(parsed)) {
      const res = await importAllLocalData(parsed, userId);
      const convs = Array.isArray(parsed.conversations)
        ? (parsed.conversations as Array<{ id?: string; title?: string }>)
        : [];
      return {
        conversationsImported: res.conversations,
        messagesImported: res.messages,
        firstConversationId: convs[0]?.id ?? null,
        title: convs[0]?.title || file.name,
        isFullBackup: true,
      };
    }
    const chats = parseJsonChats(text, file.name);
    if (chats.length === 0) {
      throw new Error("No chat messages found in this JSON file.");
    }
    return saveParsedConversationsToDb(chats, userId);
  }

  let extractedText = "";
  if (
    ext === "docx" ||
    file.type ===
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    extractedText = extractDocxText(bytes);
  } else if (ext === "pdf" || file.type === "application/pdf") {
    const bytes = new Uint8Array(await file.arrayBuffer());
    extractedText = extractPdfText(bytes);
  } else if (ext === "md" || ext === "markdown" || ext === "txt" || file.type.startsWith("text/")) {
    extractedText = await file.text();
  } else {
    throw new Error(
      `Unsupported file format ".${ext || "unknown"}". Supported formats: MD, PDF, DOCX, TXT, JSON.`,
    );
  }

  const parsed = parseMarkdownChat(extractedText, file.name);
  if (parsed.messages.length === 0) {
    throw new Error("No readable text content found in this file.");
  }
  return saveParsedConversationsToDb([parsed], userId);
}
