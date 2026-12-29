// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent, cleanup } from "@testing-library/react";
import * as React from "react";
import { SidebarResizeHandle, useResizableSidebar } from "@/components/ui/resize-handle";

/**
 * SidebarResizeHandle — pointer-events (mouse + touch + pen) resize with
 * pointer capture. The previous three implementations were mouse-only, so
 * touch devices and tablets got an inert edge.
 */

describe("SidebarResizeHandle", () => {
  beforeEach(() => {
    // jsdom lacks pointer capture; the component wraps it in try/catch so
    // the drag still works through the React handlers.
    Element.prototype.setPointerCapture = Element.prototype.setPointerCapture ?? vi.fn();
    Element.prototype.releasePointerCapture = Element.prototype.releasePointerCapture ?? vi.fn();
  });
  afterEach(cleanup);

  const drag = (el: HTMLElement, from: number, to: number, pointerId = 1, pointerType = "mouse") => {
    fireEvent.pointerDown(el, {
      button: 0,
      pointerId,
      pointerType,
      clientX: from,
      clientY: 100,
    });
    fireEvent.pointerMove(el, { pointerId, clientX: to, clientY: 100 });
    fireEvent.pointerUp(el, { pointerId, clientX: to, clientY: 100 });
  };

  it("widens a LEFT sidebar when its right-edge handle is dragged right (mouse)", () => {
    const onWidthChange = vi.fn();
    const onDragStateChange = vi.fn();
    const { getByRole } = render(
      <SidebarResizeHandle
        side="right"
        width={300}
        minWidth={200}
        maxWidth={500}
        onWidthChange={onWidthChange}
        onDragStateChange={onDragStateChange}
      />,
    );
    const handle = getByRole("separator");
    drag(handle, 500, 560);
    // start 300 + delta 60 = 360 (clamped within 200..500).
    expect(onWidthChange).toHaveBeenLastCalledWith(360);
    expect(onDragStateChange).toHaveBeenNthCalledWith(1, true);
    expect(onDragStateChange).toHaveBeenLastCalledWith(false);
  });

  it("widens a RIGHT sidebar when its left-edge handle is dragged LEFT (touch)", () => {
    const onWidthChange = vi.fn();
    const { getByRole } = render(
      <SidebarResizeHandle
        side="left"
        width={300}
        minWidth={200}
        maxWidth={500}
        onWidthChange={onWidthChange}
      />,
    );
    const handle = getByRole("separator");
    drag(handle, 700, 620, 7, "touch");
    // left side: delta = startX - clientX = 700 - 620 = +80 → 380.
    expect(onWidthChange).toHaveBeenLastCalledWith(380);
  });

  it("clamps to the min/max bounds", () => {
    const onWidthChange = vi.fn();
    const { getByRole } = render(
      <SidebarResizeHandle
        side="right"
        width={300}
        minWidth={200}
        maxWidth={350}
        onWidthChange={onWidthChange}
      />,
    );
    drag(getByRole("separator"), 500, 900);
    expect(onWidthChange).toHaveBeenLastCalledWith(350);
  });

  it("double-click resets to the default width", () => {
    const onWidthChange = vi.fn();
    const { getByRole } = render(
      <SidebarResizeHandle
        side="right"
        width={300}
        minWidth={200}
        maxWidth={500}
        resetWidth={256}
        onWidthChange={onWidthChange}
      />,
    );
    fireEvent.doubleClick(getByRole("separator"));
    expect(onWidthChange).toHaveBeenCalledWith(256);
  });

  it("ignores moves that happen without a drag start", () => {
    const onWidthChange = vi.fn();
    const { getByRole } = render(
      <SidebarResizeHandle
        side="right"
        width={300}
        minWidth={200}
        maxWidth={500}
        onWidthChange={onWidthChange}
      />,
    );
    fireEvent.pointerMove(getByRole("separator"), { pointerId: 1, clientX: 900 });
    expect(onWidthChange).not.toHaveBeenCalled();
  });
});

describe("useResizableSidebar", () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  function Harness() {
    const [width, setWidth] = useResizableSidebar("test-sidebar-width", 256, 200, 450);
    return (
      <button type="button" data-testid="btn" onClick={() => setWidth(320)}>
        {width}
      </button>
    );
  }

  it("loads the persisted width on mount", () => {
    window.localStorage.setItem("test-sidebar-width", "320");
    const { getByTestId } = render(<Harness />);
    expect(getByTestId("btn").textContent).toBe("320");
  });

  it("persists after the drag settles (trailing debounce) and survives reload", async () => {
    const { getByTestId } = render(<Harness />);
    fireEvent.click(getByTestId("btn"));
    expect(getByTestId("btn").textContent).toBe("320");
    // NOT written immediately — the write trails the last move by 250ms…
    vi.advanceTimersByTime(100);
    expect(window.localStorage.getItem("test-sidebar-width")).toBe(null);
    // …then lands once (one write per drag, not one per pointermove).
    vi.advanceTimersByTime(200);
    expect(window.localStorage.getItem("test-sidebar-width")).toBe("320");
  });

  it("ignores an out-of-bounds persisted value", () => {
    window.localStorage.setItem("test-sidebar-width", "9999");
    const { getByTestId } = render(<Harness />);
    expect(getByTestId("btn").textContent).toBe("256");
  });
});
