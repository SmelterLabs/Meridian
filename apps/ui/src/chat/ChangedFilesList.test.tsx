import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CHANGED_FILES_EXPANDED_KEY, ChangedFilesList } from "./ChangedFilesList";
import { findAll, findOne, findOptional, installTestDom, type TestNode } from "./testDom";

/* The "Changed files (N)" block of the task details rail folds, and remembers the user's choice per task. */

let container: TestNode;
let root: Root | null = null;
const storageMap = new Map<string, string>();

const files = (count: number, prefix = "src/file") =>
  Array.from({ length: count }, (_, i) => ({ status: "M", path: `${prefix}-${i}.ts` }));

function render(taskId: string, list: { status: string; path: string }[], emptyText = "None yet.") {
  act(() => {
    root ??= createRoot(container as unknown as Element);
    root.render(<ChangedFilesList taskId={taskId} files={list} emptyText={emptyText} />);
  });
}

function remount() {
  act(() => root?.unmount());
  root = null;
}

const toggle = () => findOne(container, (n) => n.getAttribute("data-testid") === "changed-files-toggle");
const list = () => findOne(container, (n) => n.getAttribute("data-testid") === "changed-files-list");
const expanded = () => toggle().getAttribute("aria-expanded");
const click = (node: TestNode) => act(() => { node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); });
const keyEvent = (type: "keydown" | "keyup", key: string) =>
  Object.assign(new Event(type, { bubbles: true, cancelable: true }), { key });
function pressKey(node: TestNode, key: string) {
  act(() => {
    node.focus();
    node.dispatchEvent(keyEvent("keydown", key));
    node.dispatchEvent(keyEvent("keyup", key));
  });
}

beforeEach(() => {
  storageMap.clear();
  ({ container } = installTestDom(storageMap));
});

afterEach(() => {
  remount();
  vi.unstubAllGlobals();
});

it("starts expanded at 8 files and collapsed at 9, keeping the count in the heading either way", () => {
  render("task-a", files(8));
  expect(expanded()).toBe("true");
  expect(list().hasAttribute("hidden")).toBe(false);
  expect(toggle().textContent).toBe("Changed files (8)");
  expect(findAll(list(), (n) => n.tagName === "LI")).toHaveLength(8);

  remount();
  render("task-b", files(9));
  expect(expanded()).toBe("false");
  expect(list().hasAttribute("hidden")).toBe(true);
  expect(toggle().textContent).toBe("Changed files (9)");
});

it("is a real button that names the list it controls", () => {
  render("task-a", files(3));
  expect(toggle().tagName).toBe("BUTTON");
  expect(toggle().getAttribute("type")).toBe("button");
  expect(toggle().parentNode?.tagName).toBe("H5");
  expect(toggle().getAttribute("aria-controls")).toBe(list().getAttribute("id"));
  expect(list().getAttribute("id")).toBeTruthy();
});

it("toggles by click, Enter and Space, with aria-expanded following", () => {
  render("task-a", files(3));
  click(toggle());
  expect(expanded()).toBe("false");
  expect(list().hasAttribute("hidden")).toBe(true);

  pressKey(toggle(), "Enter");
  expect(expanded()).toBe("true");
  expect(list().hasAttribute("hidden")).toBe(false);

  pressKey(toggle(), " ");
  expect(expanded()).toBe("false");
});

it("keeps the user's choice when a status refresh changes the file list", () => {
  render("task-a", files(3));
  click(toggle());
  expect(expanded()).toBe("false");

  // More files arrive, then fewer: the default for either length would differ, the choice wins.
  render("task-a", files(5, "src/other"));
  expect(expanded()).toBe("false");
  expect(toggle().textContent).toBe("Changed files (5)");

  click(toggle());
  render("task-a", files(20));
  expect(expanded()).toBe("true");
  expect(findAll(list(), (n) => n.tagName === "LI")).toHaveLength(20);
});

it("remembers the choice per task across a remount and when switching tasks", () => {
  render("task-a", files(20));
  click(toggle());
  expect(expanded()).toBe("true");
  expect(JSON.parse(storageMap.get(CHANGED_FILES_EXPANDED_KEY)!)).toEqual({ "task-a": true });

  // Another task in the same rail still follows its own default, and its toggle does not disturb the first.
  render("task-b", files(20));
  expect(expanded()).toBe("false");
  render("task-c", files(2));
  click(toggle());
  expect(expanded()).toBe("false");
  render("task-a", files(20));
  expect(expanded()).toBe("true");

  remount();
  render("task-a", files(20));
  expect(expanded()).toBe("true");
  render("task-c", files(2));
  expect(expanded()).toBe("false");
});

it("falls back to the default when the stored value is unreadable", () => {
  storageMap.set(CHANGED_FILES_EXPANDED_KEY, "{not json");
  render("task-a", files(9));
  expect(expanded()).toBe("false");
  click(toggle());
  expect(expanded()).toBe("true");
  expect(JSON.parse(storageMap.get(CHANGED_FILES_EXPANDED_KEY)!)).toEqual({ "task-a": true });
});

it("shows the empty text and no toggle when nothing changed", () => {
  render("task-a", [], "None yet.");
  expect(findOptional(container, (n) => n.getAttribute("data-testid") === "changed-files-toggle")).toBeUndefined();
  expect(findOptional(container, (n) => n.tagName === "BUTTON")).toBeUndefined();
  expect(findOne(container, (n) => n.tagName === "H5").textContent).toBe("Changed files (0)");
  expect(findOne(container, (n) => n.getAttribute("class") === "project-chat-details-muted").textContent).toBe("None yet.");
});
