// @vitest-environment jsdom
/**
 * GenerativeToolPayload — THE centralized generative-result mapping (user
 * PRD 2026-12-20 §2 + round 12). ONE resolver answers "what generative
 * CONTENT card does this completed tool call produce?" — and the card
 * renders INSIDE the expanded disclosure (round 12: "make these all these
 * ui visible when expanded tool call not when not expanded"), NEVER
 * beneath the collapsed row. The search family resolves by PAYLOAD SHAPE
 * so renamed/umbrella-proxied tools still get their card.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, cleanup, fireEvent } from "@testing-library/react";
import React from "react";
import { GenerativeToolPayload, hasGenerativePayload, parseSearchResultShape } from "./generative-tool-payload";
import { ToolCallCard } from "./tool-call-card";
import { useToolDisplayStore } from "@/stores/tool-display-store";
import { useActivityExpansionStore } from "@/stores/activity-expansion-store";
import type { ToolCall } from "@/types";

const ddgWebResult = JSON.stringify({
  success: true,
  output: {
    query: "rust async",
    type: "web",
    provider: "ddg",
    count: 2,
    results: [
      { title: "Tokio", url: "https://tokio.rs", description: "Async runtime" },
      { title: "Rust book", url: "https://doc.rust-lang.org", description: "Learn Rust" },
    ],
  },
});

const ddgImageResult = JSON.stringify({
  success: true,
  output: {
    query: "cats",
    type: "image",
    provider: "ddg",
    count: 1,
    results: [{ imageUrl: "https://img.example/cat.jpg", title: "A cat", url: "https://cats.example", width: 640, height: 480 }],
  },
});

// The USER'S exact payload (2026-12-20 report) — a video search envelope
// with the full DDG field set (videoUrl, thumbUrl, channelTitle, duration,
// viewCount…). Truncated to 3 hits; the shape is what matters.
const userVideoPayload = JSON.stringify({
  success: true,
  output: {
    query: "AI agents 2026 latest news",
    type: "video",
    results: [
      {
        title: "Spies, hacks and existential threats: A year of AI chaos | BBC News",
        url: "https://www.youtube.com/watch?v=xFG7gZWL8tA",
        domain: "youtube.com",
        description: "2026 was the year AI changed everything.",
        imageUrl: "https://tse2.mm.bing.net/th/id/OVF.oEBR27OwRN4OyMV4KK4NUA?pid=Api",
        thumbnail: "https://tse2.mm.bing.net/th/id/OVF.oEBR27OwRN4OyMV4KK4NUA?pid=Api",
        thumbUrl: "https://tse2.mm.bing.net/th/id/OVF.oEBR27OwRN4OyMV4KK4NUA?pid=Api",
        videoUrl: "https://www.youtube.com/watch?v=xFG7gZWL8tA",
        duration: "24:56",
        source: "BBC News",
        channelTitle: "BBC News",
        viewCount: "115471",
        provider: "ddg",
      },
      {
        title: "Researchers Warn of AI Deception & Loss of Human Control | WION News",
        url: "https://www.youtube.com/watch?v=1XaYJLqgnvQ",
        domain: "youtube.com",
        description: "Warnings escalated sharply in 2026.",
        videoUrl: "https://www.youtube.com/watch?v=1XaYJLqgnvQ",
        duration: "11:17",
        source: "WION",
        channelTitle: "WION News",
        viewCount: "3959",
        provider: "ddg",
      },
    ],
  },
});

const fileDownloadResult = JSON.stringify({
  success: true,
  output: {
    kind: "file_download",
    item_type: "file",
    name: "report.pdf",
    path: "report.pdf",
    size: 1024,
    size_human: "1.0 KB",
    download_url: "blob:x",
  },
});

const completed = (name: string, result: unknown, args: Record<string, unknown> = {}): ToolCall =>
  ({
    id: `tc-${name}`,
    name,
    args,
    status: "completed",
    result,
    startedAt: 1000,
    endedAt: 1500,
  }) as unknown as ToolCall;

describe("GenerativeToolPayload (centralized mapping, expanded-only rendering)", () => {
  beforeEach(() => {
    cleanup();
    useToolDisplayStore.setState({ mode: "simple" });
    // The shared expansion machine is GLOBAL — reset between tests (the
    // fixtures reuse the same tool-call ids, and a manual-open from one
    // test must never leak into the next).
    useActivityExpansionStore.getState().resetExpansion();
  });
  afterEach(() => cleanup());

  it("web_search → the website results rectangle renders (the 'already in code but never visible' fix)", () => {
    const { container } = render(
      React.createElement(GenerativeToolPayload, { toolCall: completed("web_search", ddgWebResult, { query: "rust async" }) }),
    );
    const payload = container.querySelector("[data-slot='generative-tool-payload']");
    expect(payload).toBeTruthy();
    // LinkPreview rectangles for BOTH http(s) hits.
    expect(payload!.querySelectorAll("a").length).toBeGreaterThanOrEqual(2);
    expect(container.textContent).toContain("2 web results");
    expect(container.textContent).toContain("tokio.rs");
  });

  it("video_search → the USER'S EXACT payload renders the video card (not raw JSON)", () => {
    const { container } = render(
      React.createElement(GenerativeToolPayload, {
        toolCall: completed("video_search", userVideoPayload, { query: "AI agents 2026 latest news" }),
      }),
    );
    const payload = container.querySelector("[data-slot='generative-tool-payload']");
    expect(payload).toBeTruthy();
    expect(container.textContent).toContain("2 videos");
    // The video card carries the channel + duration metadata, NOT the raw envelope.
    expect(container.textContent).toContain("BBC News");
    expect(container.textContent).toContain("24:56");
    expect(container.textContent).not.toContain('"success"');
  });

  it("image_search → the image results card renders", () => {
    const { container } = render(
      React.createElement(GenerativeToolPayload, { toolCall: completed("image_search", ddgImageResult, { query: "cats" }) }),
    );
    const payload = container.querySelector("[data-slot='generative-tool-payload']");
    expect(payload).toBeTruthy();
    expect((payload!.textContent ?? "").toLowerCase()).toContain("image");
  });

  // ── SHAPE-DRIVEN FALLBACK (round 12) ────────────────────────────────────
  it("SHAPE-DRIVEN: a tool with an UNMATCHED name but the video envelope still gets the video card", () => {
    const { container } = render(
      React.createElement(GenerativeToolPayload, {
        toolCall: completed("search_multimedia", userVideoPayload, { query: "AI agents 2026" }),
      }),
    );
    expect(container.querySelector("[data-slot='generative-tool-payload']")).toBeTruthy();
    expect(container.textContent).toContain("2 videos");
    expect(hasGenerativePayload(completed("search_multimedia", userVideoPayload))).toBe(true);
  });

  it("SHAPE-DRIVEN: object results (not JSON strings) parse too, and type inference works without the type field", () => {
    const asObject = {
      success: true,
      output: {
        query: "cats",
        results: [{ imageUrl: "https://img.example/cat.jpg", title: "A cat", width: 640, height: 480 }],
      },
    };
    const spec = parseSearchResultShape(asObject);
    expect(spec).toEqual({ kind: "image", results: [asObject.output.results[0]] });
    const { container } = render(
      React.createElement(GenerativeToolPayload, {
        toolCall: completed("future_image_tool", asObject),
      }),
    );
    expect(container.textContent).toContain("1 image");
  });

  it("SHAPE-DRIVEN: run_terminal's non-search output never becomes a search card", () => {
    const { container } = render(
      React.createElement(GenerativeToolPayload, {
        toolCall: completed("run_terminal", { output: { exit_code: 0 } }, { command: "ls" }),
      }),
    );
    expect(container.querySelector("[data-slot='generative-tool-payload']")).toBeNull();
  });

  // ── TRUNCATED PAYLOAD REPAIR (user round 15: "image search and video
  //    search output … cutting a bit causing rendering to failed and show
  //    raw"). The old sandbox runner capped tool.result events at 4000
  //    chars, so search envelopes arrived CUT mid-string — JSON.parse threw
  //    and the raw, truncated JSON dumped into the chat. The lenient repair
  //    parses the complete prefix and drops the partial tail item.
  it("TRUNCATED: a cut-off image envelope still renders the image card (lenient repair)", () => {
    const full = JSON.stringify({
      success: true,
      output: {
        query: "AI agents 2026 latest news",
        type: "image",
        results: [
          { title: "A", imageUrl: "https://img.example/a.jpg", url: "https://a.example", width: 1200, height: 630, source: "a" },
          { title: "B", imageUrl: "https://img.example/b.jpg", url: "https://b.example", width: 800, height: 400, source: "b" },
          { title: "C", imageUrl: "https://img.example/c.jpg", url: "https://c.example", width: 640, height: 320, source: "c" },
        ],
        count: 3,
        provider: "ddg",
      },
    });
    const cut = full.slice(0, 260); // cut mid-JSON, inside the 3rd item
    expect(() => JSON.parse(cut)).toThrow(); // genuinely truncated
    const shape = parseSearchResultShape(cut);
    expect(shape).not.toBeNull();
    expect(shape!.kind).toBe("image");
    expect(shape!.results.length).toBeGreaterThanOrEqual(1);
    expect(shape!.results.length).toBeLessThan(3); // the partial tail item drops
    const { container } = render(
      React.createElement(GenerativeToolPayload, {
        toolCall: completed("image_search", cut, { query: "AI agents" }),
      }),
    );
    expect(container.querySelector("[data-slot='generative-tool-payload']")).toBeTruthy();
    expect(container.textContent).not.toContain('"success"'); // no raw dump
  });

  it("TRUNCATED: a cut-off video envelope still renders the video card", () => {
    const full = JSON.stringify({
      success: true,
      output: {
        query: "AI agents 2026 latest news",
        type: "video",
        results: [
          { title: "BBC", videoUrl: "https://www.youtube.com/watch?v=xFG7gZWL8tA", duration: "24:56", channelTitle: "BBC News" },
          { title: "WION", videoUrl: "https://www.youtube.com/watch?v=1XaYJLqgnvQ", duration: "11:17", channelTitle: "WION" },
        ],
        count: 2,
        provider: "ddg",
      },
    });
    const cut = full.slice(0, full.length - 90); // cut inside the 2nd item
    expect(() => JSON.parse(cut)).toThrow(); // genuinely truncated
    const { container } = render(
      React.createElement(GenerativeToolPayload, {
        toolCall: completed("video_search", cut, { query: "AI agents" }),
      }),
    );
    expect(container.querySelector("[data-slot='generative-tool-payload']")).toBeTruthy();
    // The card RENDERS from the repaired envelope — every complete field
    // survives (BBC's duration is intact, WION's cut videoUrl dropped with
    // its partial tail) and the raw JSON never dumps.
    expect(container.textContent).toContain("videos");
    expect(container.textContent).toContain("24:56");
    expect(container.textContent).not.toContain('"success"');
    expect(container.textContent).not.toContain("1XaYJLqgnvQ");
  });

  // ── RAW TEXT RESULT LISTS (user report 2026-12-20: "it's still raw looking
  //    code … I want it to appear as real cards") — a tool whose output is
  //    the raw echo format (numbered domain/description/URL lines), not JSON.
  it("TEXT SHAPE: the user's exact raw yahoo list becomes the web results card", () => {
    const rawText = [
      "Result",
      "",
      "1. rd.search.yahoo.com",
      "   1 day ago ·   Artificial intelligence made giant leaps in capability in 2026, with leading labs releasing ever more powerful models and new tools, including widely popular AI agents.",
      "   https://rd.search.yahoo.com/_ylt=A2RRJqRgTidrkgIA8TpXNyoA/RV=2/RE=1798947680/RU=https%3a%2f%2fapnews.com%2farticle%2fai-2026/RK=0/RS=xDM",
      "2. rd.search.yahoo.com",
      "   Aug 4, 2026 ·   Eight trends reshaping enterprise AI in 2026.",
      "   https://rd.search.yahoo.com/_ylt=A2RRJqRgTidrkgIA.zpXNyoA/RV=2/RE=1798947680/RU=https%3a%2f%2fwww.salesforce.com%2fblog%2fai-agent-trends-2026%2f/RK=0/RS=Hbnn",
    ].join("\n");
    // Parser level: web kind + synthetic envelope.
    const shape = parseSearchResultShape(rawText);
    expect(shape).not.toBeNull();
    expect(shape?.kind).toBe("web");
    expect(shape?.synthetic).toBeTruthy();
    expect(shape?.results.length).toBe(2);
    // Render level: the website results card (not the raw text).
    const { container } = render(
      React.createElement(GenerativeToolPayload, {
        toolCall: completed("research_web", rawText, { query: "AI agents 2026" }),
      }),
    );
    expect(container.textContent).toContain("web results");
    expect(container.textContent).not.toContain("rd.search.yahoo.com/_ylt=");
  });

  it("TEXT SHAPE: a numbered youtube list becomes the clickable VIDEO card", () => {
    const rawVideoText = [
      "1. Spies, hacks and existential threats | BBC News",
      "   24:56 · BBC News",
      "   https://www.youtube.com/watch?v=xFG7gZWL8tA",
      "2. Researchers Warn of AI Deception | WION News",
      "   11:17 · WION",
      "   https://www.youtube.com/watch?v=1XaYJLqgnvQ",
    ].join("\n");
    const shape = parseSearchResultShape(rawVideoText);
    expect(shape?.kind).toBe("video");
    const { container } = render(
      React.createElement(GenerativeToolPayload, {
        toolCall: completed("video_lookup", rawVideoText, { query: "AI chaos" }),
      }),
    );
    // The video card renders with a link to the video page.
    const link = container.querySelector("a[href='https://www.youtube.com/watch?v=xFG7gZWL8tA']");
    expect(link).not.toBeNull();
    expect(container.textContent).toContain("2 videos");
  });

  it("TEXT SHAPE: prose without bare URL lines is NOT mistaken for results", () => {
    const prose = "1. First we tried the cache\n2. Then we cleared the index\n3. Nothing worked";
    expect(parseSearchResultShape(prose)).toBeNull();
  });

  // ── OCR CARDS (round 12: "the ones that look addable") ───────────────
  it("ocr_document → the extracted-text reading card renders", () => {
    const ocrResult = JSON.stringify({
      success: true,
      output: { text: "Invoice #2041\nTotal: $1,250.00\nDue: Jan 15", char_count: 41 },
    });
    const { container } = render(
      React.createElement(GenerativeToolPayload, {
        toolCall: completed("ocr_document", ocrResult, { url: "https://x.test/invoice.png" }),
      }),
    );
    expect(container.textContent).toContain("characters extracted");
    expect(container.textContent).toContain("Invoice #2041");
  });

  it("removed media tools (local_ocr) no longer render name-gated cards (Tool-Consolidation PRD)", () => {
    // local_ocr was removed as a standalone AI tool — its name-gated card
    // is gone; a legacy call result falls through to the shape-driven
    // fallbacks (no OCR reading card, no crash).
    const ocrResult = JSON.stringify({
      success: true,
      output: { results: [{ image: "workspace/scan1.png", page: 1, text: "First page text" }] },
    });
    const { container } = render(
      React.createElement(GenerativeToolPayload, {
        toolCall: completed("local_ocr", ocrResult, { images: ["scan1.png"] }),
      }),
    );
    expect(container.textContent).not.toContain("Extracted text");
  });

  it("send_file → the file delivery card renders", () => {
    const { container } = render(
      React.createElement(GenerativeToolPayload, { toolCall: completed("send_file", fileDownloadResult, { path: "report.pdf" }) }),
    );
    const payload = container.querySelector("[data-slot='generative-tool-payload']");
    expect(payload).toBeTruthy();
    expect(payload!.textContent ?? "").toContain("report.pdf");
  });

  it("RUNNING tools render nothing (the card appears on completion)", () => {
    const running = {
      id: "tc-run",
      name: "web_search",
      args: { query: "x" },
      status: "running",
      startedAt: 1000,
    } as unknown as ToolCall;
    const { container } = render(React.createElement(GenerativeToolPayload, { toolCall: running }));
    expect(container.querySelector("[data-slot='generative-tool-payload']")).toBeNull();
  });

  it("hasGenerativePayload flags exactly the generative families (incl. git_* + database)", () => {
    expect(hasGenerativePayload(completed("web_search", ddgWebResult))).toBe(true);
    expect(hasGenerativePayload(completed("git_pull", { ok: true }))).toBe(true);
    expect(hasGenerativePayload(completed("git_commit", { ok: true }))).toBe(true);
    expect(
      hasGenerativePayload(completed("manage_storage", { kind: "database", ok: true, op: "get" })),
    ).toBe(true);
    expect(hasGenerativePayload(completed("run_terminal", "done"))).toBe(false);
  });

  // ── BOTH TOOL UI TYPES — EXPANDED-ONLY VISIBILITY (round 12) ───────────
  for (const mode of ["simple", "technical"] as const) {
    it(`ToolCallCard (${mode} mode): COLLAPSED row renders NO generative card`, () => {
      useToolDisplayStore.setState({ mode });
      const { container } = render(
        React.createElement(ToolCallCard, {
          toolCall: completed("web_search", ddgWebResult, { query: "rust async" }),
          turnId: "c1",
        }),
      );
      // Nothing beneath the collapsed line.
      expect(container.querySelector("[data-slot='generative-tool-payload']")).toBeNull();
      expect(container.textContent).not.toContain("tokio.rs");
    });

    it(`ToolCallCard (${mode} mode): EXPANDING the row reveals the generative card`, () => {
      useToolDisplayStore.setState({ mode });
      const { container } = render(
        React.createElement(ToolCallCard, {
          toolCall: completed("web_search", ddgWebResult, { query: "rust async" }),
          turnId: "c1",
        }),
      );
      // The whole row is the disclosure trigger.
      const row = container.querySelector("[role='button']");
      expect(row).toBeTruthy();
      fireEvent.click(row!);
      const payload = container.querySelector("[data-slot='generative-tool-payload']");
      expect(payload).toBeTruthy();
      expect(container.textContent).toContain("tokio.rs");
      // ROUND 14 contract ("proper formatted cards, not cards that contain
      // those raw output"): the raw result blob never renders alongside
      // the card — no "Result"/"Output" raw header, no raw pre dump.
      expect(container.querySelector("pre")).toBeNull();
      expect(container.textContent).not.toContain('"success": true');
    });

    it(`ToolCallCard (${mode} mode): EXPANDING send_file reveals the delivery card`, () => {
      useToolDisplayStore.setState({ mode });
      const { container } = render(
        React.createElement(ToolCallCard, {
          toolCall: completed("send_file", fileDownloadResult, { path: "report.pdf" }),
          turnId: "c1",
        }),
      );
      expect(container.querySelector("[data-slot='generative-tool-payload']")).toBeNull();
      const row = container.querySelector("[role='button']");
      fireEvent.click(row!);
      const payload = container.querySelector("[data-slot='generative-tool-payload']");
      expect(payload).toBeTruthy();
      expect(container.textContent).toContain("report.pdf");
    });
  }
});
