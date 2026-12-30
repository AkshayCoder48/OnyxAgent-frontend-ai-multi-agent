// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import React from "react";
import { FileCard, FileCardImage } from "./file-card";

describe("FileCard rich thumbnails", () => {
  beforeEach(() => {
    cleanup();
  });

  it.each([
    ["report.pdf", undefined, "document", "PDF"],
    ["metrics.csv", undefined, "spreadsheet", "CSV"],
    ["handler.ts", undefined, "code", "TS"],
    ["bundle.zip", undefined, "archive", "ZIP"],
    ["voice.mp3", undefined, "audio", "MP3"],
    ["clip.mp4", undefined, "video", "MP4"],
    ["attachment", "application/pdf", "document", "FILE"],
  ])(
    "renders SVG category thumbnail for %s",
    (filename, mimeType, expectedCategory, expectedRibbon) => {
      render(
        React.createElement(FileCard, {
          filename,
          mimeType,
          size: 2048,
        }),
      );
      const thumb = screen.getByTestId("file-thumbnail");
      expect(thumb.getAttribute("data-category")).toBe(expectedCategory);
      expect(thumb.querySelector("svg")).toBeTruthy();
      expect(thumb.textContent).toContain(expectedRibbon);
    },
  );

  it("renders enhanced PDF preview motif for PDF files", () => {
    render(React.createElement(FileCard, { filename: "architecture.pdf", size: 4096 }));
    expect(screen.getByTestId("pdf-preview-motif")).toBeTruthy();
  });

  it("falls back gracefully to a styled image thumbnail when image preview fails to load", () => {
    render(
      React.createElement(FileCardImage, {
        filename: "diagram.png",
        previewUrl: "https://invalid.local/broken.png",
        size: 12000,
      }),
    );
    const img = screen.getByAltText("diagram.png");
    fireEvent.error(img);
    const fallback = screen.getByTestId("file-image-fallback");
    expect(fallback.getAttribute("data-category")).toBe("image");
    expect(fallback.textContent).toContain("PNG");
  });
});
