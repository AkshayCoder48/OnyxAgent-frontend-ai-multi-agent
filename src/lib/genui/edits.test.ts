/**
 * GenUI edit persistence (View Code editor, PRD §5–7) — units.
 *
 * The message text is the single source of truth: a saved edit rewrites
 * exactly its block in the content, refreshes the parsed nodes, and records
 * the recoverable original + bounded history.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const storeUpdateMessage = vi.fn();
const serviceUpdateMessage = vi.fn().mockResolvedValue(undefined);

vi.mock("@/stores", () => ({
  useChatStore: { getState: () => ({ updateMessage: storeUpdateMessage }) },
}));
vi.mock("@/lib/services", () => ({
  conversationService: { updateMessage: serviceUpdateMessage },
}));

import type { ChatMessage } from "@/types";
import {
  blockSourceFor,
  loadEdits,
  parseBlockSource,
  resetBlockEdit,
  saveBlockEdit,
  MAX_HISTORY,
} from "./edits";
import { extractGenUIBlockSources } from "./stream-parser";

const SPEC = JSON.stringify({
  nodes: [{ type: "header", props: { title: "Original" } }],
});

function makeMessage(content: string, edits?: ChatMessage["genui_edits"]): ChatMessage {
  return {
    id: "msg_test",
    role: "assistant",
    content,
    createdAt: new Date().toISOString(),
    genui_edits: edits,
  } as unknown as ChatMessage;
}

beforeEach(() => {
  storeUpdateMessage.mockClear();
  serviceUpdateMessage.mockClear();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("parseBlockSource", () => {
  it("parses + validates a valid spec", () => {
    const r = parseBlockSource(SPEC);
    expect(r.error).toBeNull();
    expect(r.spec?.nodes[0]?.type).toBe("header");
  });

  it("reports the error for invalid JSON without throwing", () => {
    const r = parseBlockSource("{ not json !!!");
    expect(r.spec).toBeNull();
    expect(r.error).toBeTruthy();
  });

  it("rejects a spec with no nodes array", () => {
    const r = parseBlockSource('{"nope": 1}');
    expect(r.spec).toBeNull();
    expect(r.error).toBeTruthy();
  });
});

describe("saveBlockEdit", () => {
  it("rewrites the block source in the content and records the edit", async () => {
    const msg = makeMessage(`Before\n<<<genui>>>\n${SPEC}\n<<</genui>>>\nAfter`);
    const NEW = JSON.stringify({
      nodes: [{ type: "header", props: { title: "Edited" } }],
    });
    const r = await saveBlockEdit(msg, 0, NEW);
    expect(r.ok).toBe(true);

    // Store + service both got the patch with the rewritten content.
    const patch = storeUpdateMessage.mock.calls[0]![1] as (m: unknown) => unknown;
    const patched = patch({} as ChatMessage) as ChatMessage;
    expect(extractGenUIBlockSources(patched.content!)).toEqual([NEW]);
    expect(patched.content).toContain("Before\n<<<genui>>>");
    expect(patched.content).toContain("After");
    expect(patched.genui_edits?.[0]?.source).toBe(NEW);
    expect(patched.genui_edits?.[0]?.originalSource).toBe(SPEC);
    expect(serviceUpdateMessage).toHaveBeenCalledOnce();
  });

  it("refuses an invalid source and changes nothing", async () => {
    const msg = makeMessage(`<<<genui>>>${SPEC}<<</genui>>>`);
    const r = await saveBlockEdit(msg, 0, "{ broken");
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
    expect(storeUpdateMessage).not.toHaveBeenCalled();
    expect(serviceUpdateMessage).not.toHaveBeenCalled();
  });

  it("refuses a block index that does not exist", async () => {
    const msg = makeMessage(`<<<genui>>>${SPEC}<<</genui>>>`);
    const r = await saveBlockEdit(msg, 2, SPEC);
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
  });

  it("keeps the ORIGINAL originalSource across later saves (frozen)", async () => {
    const msg = makeMessage(`<<<genui>>>${SPEC}<<</genui>>>`);
    await saveBlockEdit(msg, 0, SPEC.replace("Original", "Edit1"));
    const edits = storeUpdateMessage.mock.calls.at(-1)![1] as (m: unknown) => unknown;
    const first = (edits({} as ChatMessage) as ChatMessage).genui_edits!;
    expect(first[0]!.originalSource).toBe(SPEC);

    // Second edit: the originalSource must STILL be the first-generated one.
    await saveBlockEdit(
      { ...msg, genui_edits: first },
      0,
      SPEC.replace("Original", "Edit2"),
    );
    const edits2 = storeUpdateMessage.mock.calls.at(-1)![1] as (m: unknown) => unknown;
    const second = (edits2({} as ChatMessage) as ChatMessage).genui_edits!;
    expect(second[0]!.originalSource).toBe(SPEC);
    expect(second[0]!.source).toContain("Edit2");
    expect(second[0]!.history.length).toBe(1);
  });

  it("bounds history at MAX_HISTORY entries", async () => {
    let msg = makeMessage(`<<<genui>>>${SPEC}<<</genui>>>`);
    for (let i = 0; i <= MAX_HISTORY + 4; i++) {
      const r = await saveBlockEdit(msg, 0, SPEC.replace("Original", `Edit${i}`));
      expect(r.ok).toBe(true);
      const fn = storeUpdateMessage.mock.calls.at(-1)![1] as (m: unknown) => unknown;
      msg = {
        ...msg,
        genui_edits: (fn({} as ChatMessage) as ChatMessage).genui_edits,
      };
    }
    const last = loadEdits(msg);
    expect(last.length).toBe(1);
    expect(last[0]!.history.length).toBeLessThanOrEqual(MAX_HISTORY);
  });
});

describe("blockSourceFor", () => {
  it("prefers the saved edit over the raw text", () => {
    const msg = makeMessage(`<<<genui>>>${SPEC}<<</genui>>>`, [
      {
        blockIndex: 0,
        source: SPEC.replace("Original", "Edited"),
        originalSource: SPEC,
        editedAt: new Date().toISOString(),
        history: [],
      },
    ]);
    const r = blockSourceFor(msg, 0);
    expect(r.isEdited).toBe(true);
    expect(r.source).toContain("Edited");
    expect(r.originalSource).toBe(SPEC);
  });

  it("returns the raw source when unedited", () => {
    const msg = makeMessage(`<<<genui>>>${SPEC}<<</genui>>>`);
    const r = blockSourceFor(msg, 0);
    expect(r.isEdited).toBe(false);
    expect(r.source).toBe(SPEC);
  });
});

describe("resetBlockEdit", () => {
  it("restores the original source and drops the edit record", async () => {
    const edited = SPEC.replace("Original", "Edited");
    const msg = makeMessage(`Intro <<<genui>>>${edited}<<</genui>>> outro`, [
      {
        blockIndex: 0,
        source: edited,
        originalSource: SPEC,
        editedAt: new Date().toISOString(),
        history: [{ source: SPEC, editedAt: new Date().toISOString() }],
      },
    ]);
    const r = await resetBlockEdit(msg, 0);
    expect(r.ok).toBe(true);
    const fn = storeUpdateMessage.mock.calls.at(-1)![1] as (m: unknown) => unknown;
    const patched = fn({} as ChatMessage) as ChatMessage;
    // Content restored to the frozen original…
    expect(extractGenUIBlockSources(patched.content!)).toEqual([SPEC]);
    expect(patched.content).toContain("Intro");
    expect(patched.content).toContain("outro");
    // …and the edit record is GONE (pristine state).
    expect(patched.genui_edits).toEqual([]);
  });

  it("refuses when there is no edit to reset", async () => {
    const msg = makeMessage(`<<<genui>>>${SPEC}<<</genui>>>`);
    const r = await resetBlockEdit(msg, 0);
    expect(r.ok).toBe(false);
    expect(storeUpdateMessage).not.toHaveBeenCalled();
  });
});
