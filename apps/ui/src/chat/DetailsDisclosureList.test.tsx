import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHANGED_FILES_EXPANDED_KEY,
  COMMITS_EXPANDED_KEY,
  DetailsDisclosureList,
  UNCOMMITTED_EXPANDED_KEY,
} from "./DetailsDisclosureList";
import { findAll, findOne, findOptional, installTestDom, type TestNode } from "./testDom";

/* The "Commits (N)", "Changed files (N)" and "Uncommitted in copy (N)" blocks of the task details rail fold,
   and each remembers the user's choice per task on its own. */

let container: TestNode;
let root: Root | null = null;
const storageMap = new Map<string, string>();

type Kind = "commits" | "changed-files" | "uncommitted";
const KINDS: Record<Kind, { storageKey: string; title: string; emptyText?: string }> = {
  commits: { storageKey: COMMITS_EXPANDED_KEY, title: "Commits", emptyText: "No commits yet." },
  "changed-files": { storageKey: CHANGED_FILES_EXPANDED_KEY, title: "Changed files", emptyText: "None yet." },
  uncommitted: { storageKey: UNCOMMITTED_EXPANDED_KEY, title: "Uncommitted in copy" },
};

/** One list as the rail builds it: `count` rows, named after `prefix` so a re-render can bring new data. */
function block(kind: Kind, taskId: string, count: number, prefix = "row", emptyText = KINDS[kind].emptyText) {
  const { storageKey, title } = KINDS[kind];
  return (
    <DetailsDisclosureList
      key={kind}
      taskId={taskId}
      storageKey={storageKey}
      title={title}
      count={count}
      emptyText={emptyText}
      testId={kind}
    >
      {Array.from({ length: count }, (_, i) => <li key={i}>{`${prefix}-${i}`}</li>)}
    </DetailsDisclosureList>
  );
}

function renderBlocks(...blocks: React.ReactNode[]) {
  act(() => {
    root ??= createRoot(container as unknown as Element);
    root.render(<>{blocks}</>);
  });
}

function remount() {
  act(() => root?.unmount());
  root = null;
}

const byTestId = (id: string) => (n: TestNode) => n.getAttribute("data-testid") === id;
const toggle = (kind: Kind) => findOne(container, byTestId(`${kind}-toggle`));
const list = (kind: Kind) => findOne(container, byTestId(`${kind}-list`));
const expanded = (kind: Kind) => toggle(kind).getAttribute("aria-expanded");
const stored = (key: string) => JSON.parse(storageMap.get(key)!) as Record<string, boolean>;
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

describe.each(["commits", "changed-files", "uncommitted"] as const)("the %s list", (kind) => {
  const { storageKey, title } = KINDS[kind];
  const render = (taskId: string, count: number, prefix?: string) => renderBlocks(block(kind, taskId, count, prefix));

  it("starts expanded at 8 items and collapsed at 9, keeping the count in the heading either way", () => {
    render("task-a", 8);
    expect(expanded(kind)).toBe("true");
    expect(list(kind).hasAttribute("hidden")).toBe(false);
    expect(toggle(kind).textContent).toBe(`${title} (8)`);
    expect(findAll(list(kind), (n) => n.tagName === "LI")).toHaveLength(8);

    remount();
    render("task-b", 9);
    expect(expanded(kind)).toBe("false");
    expect(list(kind).hasAttribute("hidden")).toBe(true);
    expect(toggle(kind).textContent).toBe(`${title} (9)`);
  });

  it("is a real button, the whole heading, that names the list it controls", () => {
    render("task-a", 3);
    expect(toggle(kind).tagName).toBe("BUTTON");
    expect(toggle(kind).getAttribute("type")).toBe("button");
    expect(toggle(kind).parentNode?.tagName).toBe("H5");
    expect(toggle(kind).parentNode?.textContent).toBe(toggle(kind).textContent);
    expect(toggle(kind).getAttribute("aria-controls")).toBe(list(kind).getAttribute("id"));
    expect(list(kind).getAttribute("id")).toBeTruthy();
  });

  it("carries a chevron whose state follows expanded and collapsed", () => {
    // The stylesheet turns the chevron on the button's aria-expanded, so the icon and the list cannot disagree.
    render("task-a", 3);
    const chevron = () => findOne(toggle(kind), (n) => n.tagName.toLowerCase() === "svg");
    expect(chevron().getAttribute("aria-hidden")).toBe("true");
    expect(toggle(kind).getAttribute("class")).toBe("project-chat-details-disclosure");
    expect(expanded(kind)).toBe("true");
    expect(toggle(kind).getAttribute("title")).toBe("Collapse");

    click(toggle(kind));
    expect(chevron()).toBeTruthy();
    expect(expanded(kind)).toBe("false");
    expect(toggle(kind).getAttribute("title")).toBe("Expand");
  });

  it("toggles by click, Enter and Space, with aria-expanded following", () => {
    render("task-a", 3);
    click(toggle(kind));
    expect(expanded(kind)).toBe("false");
    expect(list(kind).hasAttribute("hidden")).toBe(true);

    pressKey(toggle(kind), "Enter");
    expect(expanded(kind)).toBe("true");
    expect(list(kind).hasAttribute("hidden")).toBe(false);

    pressKey(toggle(kind), " ");
    expect(expanded(kind)).toBe("false");
  });

  it("keeps the user's choice when a status refresh changes the list", () => {
    render("task-a", 3);
    click(toggle(kind));
    expect(expanded(kind)).toBe("false");

    // More rows arrive, then fewer: the default for either length would differ, the choice wins.
    render("task-a", 5, "other");
    expect(expanded(kind)).toBe("false");
    expect(toggle(kind).textContent).toBe(`${title} (5)`);

    click(toggle(kind));
    render("task-a", 20);
    expect(expanded(kind)).toBe("true");
    expect(findAll(list(kind), (n) => n.tagName === "LI")).toHaveLength(20);
  });

  it("remembers the choice per task across a remount and when switching tasks", () => {
    render("task-a", 20);
    click(toggle(kind));
    expect(expanded(kind)).toBe("true");
    expect(stored(storageKey)).toEqual({ "task-a": true });

    // Another task in the same rail still follows its own default, and its toggle does not disturb the first.
    render("task-b", 20);
    expect(expanded(kind)).toBe("false");
    render("task-c", 2);
    click(toggle(kind));
    expect(expanded(kind)).toBe("false");
    render("task-a", 20);
    expect(expanded(kind)).toBe("true");

    remount();
    render("task-a", 20);
    expect(expanded(kind)).toBe("true");
    render("task-c", 2);
    expect(expanded(kind)).toBe("false");
  });

  it("falls back to the default when the stored value is unreadable", () => {
    storageMap.set(storageKey, "{not json");
    render("task-a", 9);
    expect(expanded(kind)).toBe("false");
    click(toggle(kind));
    expect(expanded(kind)).toBe("true");
    expect(stored(storageKey)).toEqual({ "task-a": true });
  });
});

it("toggles the lists of one task independently, each under its own key", () => {
  const rail = () => renderBlocks(block("commits", "task-a", 3), block("changed-files", "task-a", 3), block("uncommitted", "task-a", 3));
  rail();
  click(toggle("commits"));
  expect(expanded("commits")).toBe("false");
  expect(expanded("changed-files")).toBe("true");
  expect(expanded("uncommitted")).toBe("true");
  expect(stored(COMMITS_EXPANDED_KEY)).toEqual({ "task-a": false });
  expect(storageMap.has(CHANGED_FILES_EXPANDED_KEY)).toBe(false);
  expect(storageMap.has(UNCOMMITTED_EXPANDED_KEY)).toBe(false);
  expect(toggle("commits").getAttribute("aria-controls")).not.toBe(toggle("changed-files").getAttribute("aria-controls"));

  click(toggle("changed-files"));
  click(toggle("commits"));
  expect(expanded("commits")).toBe("true");
  expect(expanded("changed-files")).toBe("false");

  remount();
  rail();
  expect(expanded("commits")).toBe("true");
  expect(expanded("changed-files")).toBe("false");
  expect(expanded("uncommitted")).toBe("true");
});

it("still honours changed-files choices stored before the lists shared a component", () => {
  // The key and its shape are unchanged, so a choice saved by an earlier build needs no migration.
  expect(CHANGED_FILES_EXPANDED_KEY).toBe("meridian.changedFilesExpanded");
  storageMap.set("meridian.changedFilesExpanded", JSON.stringify({ "task-a": true, "task-b": false }));
  renderBlocks(block("commits", "task-a", 20), block("changed-files", "task-a", 20));
  expect(expanded("changed-files")).toBe("true");
  expect(expanded("commits")).toBe("false"); // the old choice belongs to changed files only

  renderBlocks(block("commits", "task-b", 2), block("changed-files", "task-b", 2));
  expect(expanded("changed-files")).toBe("false");
  expect(expanded("commits")).toBe("true");

  // A new choice is added beside the old ones, not written over them.
  click(toggle("commits"));
  expect(stored("meridian.changedFilesExpanded")).toEqual({ "task-a": true, "task-b": false });
});

it.each([
  ["commits", "No commits yet."],
  ["commits", "Merged."],
  ["changed-files", "None yet."],
] as const)("shows the %s empty text %j and no toggle when the list is empty", (kind, emptyText) => {
  renderBlocks(block(kind, "task-a", 0, "row", emptyText));
  expect(findOptional(container, byTestId(`${kind}-toggle`))).toBeUndefined();
  expect(findOptional(container, (n) => n.tagName === "BUTTON")).toBeUndefined();
  expect(findOne(container, (n) => n.tagName === "H5").textContent).toBe(`${KINDS[kind].title} (0)`);
  expect(findOne(container, (n) => n.getAttribute("class") === "project-chat-details-muted").textContent).toBe(emptyText);
});

it("leaves the block out when it is empty and has no empty text", () => {
  renderBlocks(block("uncommitted", "task-a", 0));
  expect(findOptional(container, (n) => n.tagName === "H5")).toBeUndefined();
  expect(findOptional(container, (n) => n.tagName === "BUTTON")).toBeUndefined();
});
