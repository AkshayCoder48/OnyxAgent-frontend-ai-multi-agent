// @vitest-environment jsdom
/**
 * TodoListBeta — the GLASS to-do panel (2026-12-23 redesign from the user's
 * "OnyxAgent Glass Todos" reference). This pins the structural contract the
 * two consumers (TodoPreview in the tool-call card + the assistant-ui
 * element) rely on: the collapsible glass panel (header button + drawer),
 * the four status cards, the rolling counter, and the collapse-to-pill
 * behavior. Purely presentational — data flow is TodoPreview's job.
 */
import { describe, it, expect, afterEach } from "vitest";
import { render, cleanup, fireEvent } from "@testing-library/react";
import * as React from "react";
import { TodoListBeta, type TodoBetaItem } from "./todo-list-beta";
import styles from "./todo-list-beta.module.css";

afterEach(cleanup);

const items: TodoBetaItem[] = [
  { id: "a", text: "Survey workspace artifacts", status: "active" },
  { id: "b", text: "Analyze the discovered structure", status: "pending" },
  { id: "c", text: "Inspect the initial workspace", status: "done" },
  { id: "d", text: "Fix the failing build", status: "failed" },
];

describe("TodoListBeta — the glass todo panel", () => {
  it("renders the header with the rolling done/total counter", () => {
    const { getByText, container } = render(<TodoListBeta items={items} />);
    expect(getByText("To-dos")).toBeTruthy();
    // 1/4 done — the counter shows the done count over the total.
    const counter = container.querySelector(`.${styles.rollCount}`);
    expect(counter?.getAttribute("aria-label")).toBe("1/4");
  });

  it("renders one glass card per item with the right status class", () => {
    const { container } = render(<TodoListBeta items={items} />);
    const cards = container.querySelectorAll(`.${styles.todoItem}`);
    expect(cards.length).toBe(4);
    expect(cards[0]!.className).toContain(styles.doingItem);
    expect(cards[1]!.className).toContain(styles.pendingItem);
    expect(cards[2]!.className).toContain(styles.completedItem);
    expect(cards[3]!.className).toContain(styles.failedItem);
    // The DOING card carries the spinner, DONE the check glyph.
    expect(cards[0]!.querySelector(`.${styles.spinner}`)).toBeTruthy();
  });

  it("starts expanded and collapses to the pill on header click", () => {
    const { container } = render(<TodoListBeta items={items} />);
    const panel = container.querySelector(`.${styles.todo}`)!;
    const header = container.querySelector(`.${styles.todoHeader}`) as HTMLElement;

    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(panel.className).not.toContain(styles.collapsed);

    fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(panel.className).toContain(styles.collapsed);

    fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(panel.className).not.toContain(styles.collapsed);
  });

  it("wires aria-controls between the header and the drawer", () => {
    const { container } = render(<TodoListBeta items={items} />);
    const header = container.querySelector(`.${styles.todoHeader}`) as HTMLElement;
    const drawer = container.querySelector(`.${styles.contentShell}`) as HTMLElement;
    const controlled = header.getAttribute("aria-controls");
    expect(controlled).toBeTruthy();
    expect(drawer.id).toBe(controlled);
  });

  it("stagger-indices every card (entrance delay slot) and indents depth", () => {
    const nested: TodoBetaItem[] = [
      { id: "a", text: "root", status: "pending" },
      { id: "b", text: "child", status: "pending", depth: 2 },
    ];
    const { container } = render(<TodoListBeta items={nested} />);
    const cards = container.querySelectorAll(`.${styles.todoItem}`);
    expect((cards[0]! as HTMLElement).style.getPropertyValue("--i")).toBe("0");
    expect((cards[1]! as HTMLElement).style.getPropertyValue("--i")).toBe("1");
    expect((cards[1]! as HTMLElement).style.marginLeft).toBe("1.5rem");
  });

  it("renders an empty plan without crashing", () => {
    const { container } = render(<TodoListBeta items={[]} />);
    expect(container.querySelector(`.${styles.todoItem}`)).toBeNull();
  });
});
