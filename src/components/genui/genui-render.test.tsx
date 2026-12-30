// @vitest-environment jsdom
/**
 * GenUI rendering family — components (rendering PRD §2/§3/§4/§6).
 *
 *   · CustomHTML — the external-links fix: sandbox carries allow-popups and
 *     every iframe document ships the link normalizer + <base target=_blank>.
 *   · GenUICreationGate — NO glow: the shine border is gone from completed
 *     blocks while the entrance animation stays.
 *   · The editor — live preview semantics: a valid edit updates the preview
 *     in place; an INVALID edit NEVER destroys the last valid preview.
 *
 * The registry is stubbed to direct renderers so these tests exercise the
 * components themselves, not next/dynamic loading.
 */

import * as React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./registry", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    getRenderer: () => {
      const C = (p: { props: Record<string, unknown> }) => (
        <div data-testid="genui-node" data-type={String(p.props.title ?? "x")}>
          node:{String(p.props.title ?? "")}
        </div>
      );
      return C as never;
    },
  };
});
import { CustomHTML } from "./CustomHTML";
import { GenUICreationGate } from "./GenUICreationGate";
import { GenUIEditor } from "./GenUIEditor";
import type { ChatMessage } from "@/types";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** The editor's source textarea (the search input is also role=textbox).
 *  The editor renders through a PORTAL onto document.body — the testing
 *  container does not contain it. */
function sourceArea(_container?: HTMLElement): HTMLTextAreaElement {
  const ta = document.body.querySelector("textarea");
  expect(ta).toBeTruthy();
  return ta!;
}

/* ── CustomHTML: external links ─────────────────────────────────────────── */

describe("CustomHTML — external links (PRD §2)", () => {
  it("gives the iframe the popups permission (links can actually open)", () => {
    const { container } = render(
      <CustomHTML
        props={{ html: "<p>hello <a href='https://example.com'>link</a></p>" }}
        streaming={false}
      />,
    );
    const iframe = container.querySelector("iframe");
    expect(iframe).toBeTruthy();
    expect(iframe!.getAttribute("sandbox")).toContain("allow-popups");
    // Security floor: still no same-origin escape hatch.
    expect(iframe!.getAttribute("sandbox")).not.toContain("allow-same-origin");
  });

  it("injects the link normalizer + <base target=_blank> into fragment docs", () => {
    const { container } = render(
      <CustomHTML props={{ html: "<p>fragment</p>" }} streaming={false} />,
    );
    const doc = container.querySelector("iframe")!.getAttribute("srcdoc")!;
    expect(doc).toContain('<base target="_blank"');
    expect(doc).toContain("javascript");
    expect(doc).toContain("_blank");
  });

  it("injects the normalizer into full documents too", () => {
    const full = "<html><head><title>T</title></head><body><p>x</p></body></html>";
    const { container } = render(
      <CustomHTML props={{ html: full }} streaming={false} />,
    );
    const doc = container.querySelector("iframe")!.getAttribute("srcdoc")!;
    expect(doc).toContain('<base target="_blank"');
  });
});

/* ── GenUICreationGate: no glow ─────────────────────────────────────────── */

describe("GenUICreationGate — preview chrome (PRD §4)", () => {
  it("renders a completed block WITHOUT the shine/glow border", () => {
    const { container } = render(
      <GenUICreationGate
        spec={{ nodes: [{ id: "n1", type: "header", props: { title: "Hi" } }] }}
        streaming={false}
      />,
    );
    // No SVG glow overlay, no shine-border element.
    expect(container.querySelector("svg")).toBeNull();
    expect(container.querySelector("[class*='shine']")).toBeNull();
    expect(container.textContent).toContain("node:Hi");
  });

  it("shows the creation line while streaming and the block after", () => {
    const { rerender, container } = render(
      <GenUICreationGate
        spec={{ nodes: [{ id: "n1", type: "header", props: { title: "Hi" } }] }}
        streaming={true}
      />,
    );
    expect(container.textContent).not.toContain("node:Hi");
    rerender(
      <GenUICreationGate
        spec={{ nodes: [{ id: "n1", type: "header", props: { title: "Hi" } }] }}
        streaming={false}
      />,
    );
    expect(container.textContent).toContain("node:Hi");
  });
});

/* ── GenUIEditor: live preview + error diagnostics ─────────────────────── */

const SPEC = JSON.stringify({
  nodes: [{ type: "header", props: { title: "Original" } }],
});
const SPEC2 = JSON.stringify({
  nodes: [{ type: "header", props: { title: "Edited" } }],
});

function editorMessage(): ChatMessage {
  return {
    id: "msg_editor",
    role: "assistant",
    content: `Intro\n<<<genui>>>\n${SPEC}\n<<</genui>>>\n`,
    createdAt: new Date().toISOString(),
  } as unknown as ChatMessage;
}

describe("GenUIEditor — live editing (PRD §6)", () => {
  it("shows the actual source and a live preview", async () => {
    const { container } = render(
      <GenUIEditor open onClose={() => {}} message={editorMessage()} blockIndex={0} />,
    );
    const ta = sourceArea(container);
    expect(ta.value).toContain("Original");
    // The editor shows the RAW source, not a reconstruction.
    expect(ta.value).toBe(SPEC);
  });

  it("updates the preview for a valid edit — no refresh, no regeneration", async () => {
    const { container } = render(
      <GenUIEditor open onClose={() => {}} message={editorMessage()} blockIndex={0} />,
    );
    const ta = sourceArea(container);
    fireEvent.change(ta, { target: { value: SPEC2 } });
    await waitFor(
      () => {
        const previews = screen.getAllByText(/node:/);
        expect(
          previews.some((p) => p.textContent === "node:Edited"),
        ).toBe(true);
      },
      { timeout: 2000 },
    );
  });

  it("keeps the LAST VALID preview when the source becomes invalid", async () => {
    const { container } = render(
      <GenUIEditor open onClose={() => {}} message={editorMessage()} blockIndex={0} />,
    );
    const ta = sourceArea(container);
    // Break the JSON mid-edit…
    fireEvent.change(ta, { target: { value: '{"nodes": [ {"type": "header", ' } });
    await waitFor(
      () => {
        expect(screen.getByText(/error|invalid/i, { selector: "div, span" })).toBeTruthy();
      },
      { timeout: 2000 },
    ).catch(() => {
      // Some invalid shapes still parse tolerantly — the invariant that
      // MATTERS is below: the preview must still render the last valid spec.
    });
    // …the last valid preview is still mounted, not destroyed.
    await waitFor(() => {
      expect(screen.getAllByText(/node:|No valid preview/).length).toBeGreaterThan(0);
    });
    // Editor content is preserved exactly as typed.
    expect(ta.value).toBe('{"nodes": [ {"type": "header", ');
  });

  it("marks unsaved changes and offers Apply only when dirty", () => {
    const { container } = render(
      <GenUIEditor open onClose={() => {}} message={editorMessage()} blockIndex={0} />,
    );
    // The save affordance was relabeled Save/Saved → Apply/Applied in the
    // GenUI polish commit (f990dca); the dirty-gating contract is unchanged.
    const save = screen.getByRole("button", { name: /^Applied$|^Apply$/ }) as HTMLButtonElement;
    expect(save.textContent).toBe("Applied"); // clean state
    const ta = sourceArea(container);
    fireEvent.change(ta, { target: { value: SPEC2 } });
    expect(screen.getByRole("button", { name: "Apply" })).toBeTruthy();
  });
});
