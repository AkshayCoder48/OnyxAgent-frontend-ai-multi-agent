// @vitest-environment jsdom
/**
 * sanitizeSvgMarkup — the custom streaming cursor's security boundary
 * (user directive 2026-12-20: "add settings to choose … custom svg
 * cursor"). The user pastes ARBITRARY SVG markup that is later injected
 * at the streaming text tail — these tests pin the allowlist contract:
 * shapes/gradients survive, script/handlers/external refs never do.
 */
import { describe, expect, it } from "vitest";
import { sanitizeSvgMarkup } from "./sanitize-svg";

const TRIANGLE_SVG =
  '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="M12 2 L22 22 L2 22 Z"/></svg>';

describe("sanitizeSvgMarkup", () => {
  it("passes a clean shape SVG through (triangle cursor)", () => {
    const clean = sanitizeSvgMarkup(TRIANGLE_SVG);
    expect(clean).toBeTruthy();
    expect(clean).toContain("<path");
    expect(clean).toContain('fill="currentColor"');
    expect(clean).toContain('viewBox="0 0 24 24"');
  });

  it("keeps gradients + defs (a real custom cursor needs them)", () => {
    const clean = sanitizeSvgMarkup(
      '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">' +
        '<defs><linearGradient id="g"><stop offset="0%" stop-color="#f80"/><stop offset="100%" stop-color="#08f"/></linearGradient></defs>' +
        '<circle cx="12" cy="12" r="9" fill="url(#g)"/></svg>',
    );
    expect(clean).toBeTruthy();
    expect(clean).toContain("linearGradient");
    expect(clean).toContain('fill="url(#g)"');
  });

  it("strips <script> and its subtree", () => {
    const clean = sanitizeSvgMarkup(
      `<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect width="10" height="10"/></svg>`,
    );
    expect(clean).toBeTruthy();
    expect(clean).not.toContain("script");
    expect(clean).not.toContain("alert");
    expect(clean).toContain("rect");
  });

  it("strips every on* event handler attribute", () => {
    const clean = sanitizeSvgMarkup(
      `<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" onload="pwn()"><circle cx="12" cy="12" r="5" onclick="pwn()" fill="red"/></svg>`,
    );
    expect(clean).toBeTruthy();
    expect(clean).not.toMatch(/\son\w+=/);
    expect(clean).toContain("circle");
  });

  it("javascript: hrefs never survive; non-allowlisted elements (use) are dropped wholesale", () => {
    const clean = sanitizeSvgMarkup(
      `<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">` +
        `<use href="javascript:alert(1)"/><use href="#shape"/><path id="shape" d="M0 0"/></svg>`,
    );
    expect(clean).toBeTruthy();
    expect(clean).not.toContain("javascript");
    // <use> is not allowlisted at all — both instances are gone.
    expect(clean).not.toContain("<use");
    expect(clean).toContain("path");
  });

  it("strips style attributes carrying url() payloads", () => {
    const clean = sanitizeSvgMarkup(
      `<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4" style="background:url(https://evil.example/x)"/></svg>`,
    );
    expect(clean).toBeTruthy();
    expect(clean).not.toContain("url(");
    expect(clean).toContain("rect");
  });

  it("rejects non-SVG roots, garbage, empty input, and oversize payloads", () => {
    expect(sanitizeSvgMarkup("<div><p>not an svg</p></div>")).toBeNull();
    expect(sanitizeSvgMarkup("this is not markup at all")).toBeNull();
    expect(sanitizeSvgMarkup("")).toBeNull();
    expect(sanitizeSvgMarkup("<svg")).toBeNull();
    expect(sanitizeSvgMarkup(`${TRIANGLE_SVG.slice(0, 100)}${"A".repeat(21000)}`)).toBeNull();
  });

  it("caps pathological node counts (the tree is truncated, never the whole junk)", () => {
    const spam = `<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">${"<circle cx='1' cy='1' r='1'/>".repeat(
      900,
    )}</svg>`;
    const clean = sanitizeSvgMarkup(spam);
    // Either rejected or truncated — but never a 900-node tree.
    const nodeCount = clean ? (clean.match(/<circle/g) ?? []).length : 0;
    expect(nodeCount).toBeLessThanOrEqual(501);
  });
});
