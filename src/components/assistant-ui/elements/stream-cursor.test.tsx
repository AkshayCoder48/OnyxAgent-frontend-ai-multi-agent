// @vitest-environment jsdom
/**
 * StreamCursor — the streaming tail's cursor (user directive 2026-12-20:
 * "remove the circle with eye cursor and add a nicer one okay or totally
 * remove cursor, add settings to choose remove cursor or use custom svg
 * cursor"). The retired CompanionCursor's replacement, driven by the
 * cursor store: off → nothing, caret → the built-in beam, custom → the
 * user's SANITIZED SVG (invalid markup falls back to the caret so the
 * tail is never broken).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, cleanup } from "@testing-library/react";
import React from "react";
import { StreamCursor } from "./stream-cursor";
import { MorphGlyph } from "./morph-glyph";
import { useCursorStore } from "@/stores/cursor-store";

describe("StreamCursor (cursor modes)", () => {
  beforeEach(() => {
    cleanup();
    useCursorStore.setState({ mode: "caret", customSvg: "" });
  });
  afterEach(() => cleanup());

  it("caret (default): renders the built-in beam cursor", () => {
    const { container } = render(<StreamCursor />);
    const el = container.querySelector("[data-slot='stream-cursor']");
    expect(el).toBeTruthy();
    expect(el!.getAttribute("data-cursor-mode")).toBe("caret");
  });

  it("off: renders NOTHING — the tail is bare text (user's 'totally remove cursor' option)", () => {
    useCursorStore.setState({ mode: "off" });
    const { container } = render(<StreamCursor />);
    expect(container.querySelector("[data-slot='stream-cursor']")).toBeNull();
  });

  it("custom + valid SVG: renders the sanitized custom cursor", () => {
    useCursorStore.setState({
      mode: "custom",
      customSvg:
        '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="M12 2 L22 22 L2 22 Z"/></svg>',
    });
    const { container } = render(<StreamCursor />);
    const el = container.querySelector("[data-slot='stream-cursor']")!;
    expect(el.getAttribute("data-cursor-mode")).toBe("custom");
    expect(el.querySelector("svg path")).toBeTruthy();
  });

  it("custom + INVALID svg: falls back to the caret — the tail never breaks", () => {
    useCursorStore.setState({ mode: "custom", customSvg: "<div>not an svg</div>" });
    const { container } = render(<StreamCursor />);
    const el = container.querySelector("[data-slot='stream-cursor']")!;
    expect(el.getAttribute("data-cursor-mode")).toBe("caret");
  });

  it("custom + malicious svg: the sanitized render keeps the shape, drops the payload", () => {
    useCursorStore.setState({
      mode: "custom",
      customSvg:
        '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" onload="pwn()"><script>alert(1)</script><rect width="8" height="8" fill="red"/></svg>',
    });
    const { container } = render(<StreamCursor />);
    const html = container.innerHTML;
    expect(html).toContain("rect");
    expect(html).not.toContain("script");
    expect(html).not.toMatch(/\son\w+=/);
  });
});

describe("MorphGlyph (the status pill's morphing liveness glyph)", () => {
  beforeEach(() => cleanup());

  it("renders an inline SVG shape (circle → square → triangle morph carrier)", () => {
    const { container } = render(<MorphGlyph size={13} />);
    const svg = container.querySelector("svg[data-slot='morph-glyph']")!;
    expect(svg).toBeTruthy();
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.getAttribute("width")).toBe("13");
    expect(container.querySelector("path")!.getAttribute("d")).toMatch(/^M12 3 C/);
  });
});
