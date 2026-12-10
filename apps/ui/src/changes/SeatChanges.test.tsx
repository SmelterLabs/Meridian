import { describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

let stateCursor = 0;
let states: unknown[] = [];
// Effects are recorded, never run, so `runEffects` mounts the latest render.
let effects: Array<() => void | (() => void)> = [];

vi.mock("react", async (importOriginal) => {
  const original = await importOriginal<typeof import("react")>();
  return {
    ...original,
    useEffect: (effect: () => void | (() => void)) => {
      effects.push(effect);
    },
    useState: (initial: unknown) => {
      const idx = stateCursor++;
      if (states.length <= idx) {
        states[idx] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      }
      const setState = (next: unknown) => {
        states[idx] =
          typeof next === "function" ? (next as (prev: unknown) => unknown)(states[idx]) : next;
      };
      return [states[idx], setState];
    },
  };
});

import { SeatChanges, type SeatChangesProps } from "./SeatChanges";
import type { SeatChangesResponse } from "../transport/seatChanges";

function resetHooks() {
  stateCursor = 0;
  states = [];
  effects = [];
}

function renderChanges(overrides: Partial<SeatChangesProps> = {}) {
  resetHooks();
  return SeatChanges({
    data: null,
    loading: false,
    error: null,
    stale: false,
    selectedPath: null,
    onSelectPath: () => {},
    ...overrides,
  });
}

function rerenderChanges(overrides: Partial<SeatChangesProps> = {}) {
  stateCursor = 0;
  effects = [];
  return SeatChanges({
    data: null,
    loading: false,
    error: null,
    stale: false,
    selectedPath: null,
    onSelectPath: () => {},
    ...overrides,
  });
}

/** Run every effect the latest render recorded. */
function runEffects(): void {
  for (const effect of effects) effect();
}

function walk(node: ReactNode, visit: (node: any) => void) {
  if (node == null || typeof node === "boolean") return;
  if (Array.isArray(node)) {
    node.forEach((child) => walk(child, visit));
    return;
  }
  if (typeof node !== "object") return;
  visit(node);
  walk((node as any).props?.children, visit);
}

function textContent(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "";
  const children = (node as any).props?.children;
  if (Array.isArray(children)) return children.map(textContent).join("");
  return textContent(children);
}

function findNode(tree: ReactNode, predicate: (node: any) => boolean) {
  let match: any;
  walk(tree, (node) => {
    if (!match && predicate(node)) match = node;
  });
  return match;
}

function findNodes(tree: ReactNode, predicate: (node: any) => boolean) {
  const matches: any[] = [];
  walk(tree, (node) => {
    if (predicate(node)) matches.push(node);
  });
  return matches;
}

function fixtureResponse(overrides: Partial<SeatChangesResponse> = {}): SeatChangesResponse {
  return {
    schema: "meridian-seat-changes/v1",
    folder: "C:\\dev\\test-project-w3",
    projectFolder: "C:\\dev\\test-project",
    seatId: "test-project-w3",
    branch: "slot/w3",
    detachedHead: false,
    headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    base: { ref: "main", sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
    ahead: 2,
    behind: 1,
    counts: { dirty: 3, untracked: 1, ignored: 2 },
    files: [
      {
        path: "src/a.ts",
        oldPath: null,
        status: "modified",
        staged: false,
        unstaged: true,
        additions: 3,
        deletions: 1,
        binary: false,
      },
      {
        path: "src/new.ts",
        oldPath: "src/old.ts",
        status: "renamed",
        staged: true,
        unstaged: false,
        additions: 0,
        deletions: 0,
        binary: false,
      },
      {
        path: "assets/img.png",
        oldPath: null,
        status: "modified",
        staged: true,
        unstaged: false,
        additions: null,
        deletions: null,
        binary: true,
      },
      {
        path: "notes.txt",
        oldPath: null,
        status: "untracked",
        staged: false,
        unstaged: true,
        additions: null,
        deletions: null,
        binary: false,
      },
    ],
    sharedPaths: [{ path: "src/a.ts", seats: ["test-project-w5"] }],
    file: null,
    generatedAt: "2026-10-03T12:00:00.000Z",
    coverage: { scope: "worktree-vs-head", partial: false, notes: [] },
    truncation: { filesCapped: false, totalFiles: 4, fileCap: 200 },
    ...overrides,
  };
}

function keyDown(tree: ReactNode, key: string) {
  const listbox = findNode(tree, (node) => node.props?.role === "listbox");
  expect(listbox).toBeTruthy();
  listbox.props.onKeyDown({ key, preventDefault: vi.fn() });
}

describe("SeatChanges states", () => {
  it("shows loading, error with retry, and unavailable states explicitly", () => {
    expect(textContent(renderChanges({ loading: true }))).toContain("Loading seat changes");

    const onRetry = vi.fn();
    const errorTree = renderChanges({ error: "seat has no commits yet", onRetry });
    expect(textContent(errorTree)).toContain("seat has no commits yet");
    const retry = findNode(errorTree, (node) => node.props?.["data-testid"] === "seat-changes-retry");
    expect(retry).toBeTruthy();
    retry.props.onClick();
    expect(onRetry).toHaveBeenCalledTimes(1);

    expect(textContent(renderChanges({}))).toContain("Seat changes unavailable.");
  });

  it("renders the seat identity, base, and ahead/behind from the response", () => {
    const text = textContent(renderChanges({ data: fixtureResponse() }));
    expect(text).toContain("test-project-w3");
    expect(text).toContain("slot/w3");
    expect(text).toContain("base main @ aaaaaaa");
    expect(text).toContain("HEAD bbbbbbb");
    expect(text).toContain("2 ahead · 1 behind");
    expect(text).toContain("3 dirty · 1 untracked · 2 ignored");
  });

  it("names a detached HEAD instead of showing a branch as normal", () => {
    const text = textContent(
      renderChanges({ data: fixtureResponse({ branch: "HEAD", detachedHead: true }) }),
    );
    expect(text).toContain("HEAD (detached)");
  });

  it("celebrates a clean tree against the named base", () => {
    const text = textContent(
      renderChanges({
        data: fixtureResponse({
          files: [],
          counts: { dirty: 0, untracked: 0, ignored: 0 },
          truncation: { filesCapped: false, totalFiles: 0, fileCap: 200 },
        }),
      }),
    );
    expect(text).toContain("Working tree clean — no changes against main.");
  });

  it("flags stale data with its generation time", () => {
    const text = textContent(renderChanges({ data: fixtureResponse(), stale: true }));
    expect(text).toContain("Showing cached data from 2026-10-03T12:00:00.000Z.");
  });

  it("marks file-list truncation with shown and total counts", () => {
    const data = fixtureResponse({
      truncation: { filesCapped: true, totalFiles: 350, fileCap: 200 },
    });
    expect(textContent(renderChanges({ data }))).toContain("Showing 4 of 350 files.");
  });

  it("lists shared paths as information with the seats that share them", () => {
    const text = textContent(renderChanges({ data: fixtureResponse() }));
    expect(text).toContain("Also changed in other seats");
    expect(text).toContain("src/a.ts");
    expect(text).toContain("test-project-w5");
    expect(text).toContain("Shared paths are informational only.");
  });

  it("renders coverage notes and the partial marker", () => {
    const text = textContent(
      renderChanges({
        data: fixtureResponse({
          coverage: {
            scope: "worktree-vs-head",
            partial: true,
            notes: ["shared-path scan capped at 10 of 12 seats"],
          },
        }),
      }),
    );
    expect(text).toContain("Coverage (partial)");
    expect(text).toContain("shared-path scan capped at 10 of 12 seats");
  });
});

describe("SeatChanges file list", () => {
  it("renders every file with status, counts, rename source, and binary/untracked notes", () => {
    const tree = renderChanges({ data: fixtureResponse() });
    const options = findNodes(tree, (node) => node.props?.role === "option");
    expect(options).toHaveLength(4);
    const text = textContent(tree);
    expect(text).toContain("Modified");
    expect(text).toContain("+3 / -1");
    expect(text).toContain("Renamed");
    expect(text).toContain("from src/old.ts");
    expect(text).toContain("binary");
    expect(text).toContain("Untracked");
    expect(text).toContain("staged");
    expect(text).toContain("unstaged");
  });

  it("selects a file on click and marks it selected", () => {
    const onSelectPath = vi.fn();
    const props = { data: fixtureResponse(), onSelectPath };
    let tree = renderChanges(props);
    const row = findNode(
      tree,
      (node) => node.props?.["data-testid"] === "seat-changes-file-src/a.ts",
    );
    expect(row).toBeTruthy();
    row.props.onClick();
    expect(onSelectPath).toHaveBeenCalledWith("src/a.ts");

    tree = rerenderChanges({ ...props, selectedPath: "src/a.ts" });
    const selected = findNode(
      tree,
      (node) => node.props?.["data-testid"] === "seat-changes-file-src/a.ts",
    );
    expect(selected.props["aria-selected"]).toBe(true);
    expect(String(selected.props.className)).toContain("is-selected");
  });
});

describe("SeatChanges keyboard navigation", () => {
  it("moves the active file with arrows, clamped at both ends", () => {
    const props = { data: fixtureResponse(), onSelectPath: vi.fn() };
    let tree = renderChanges(props);
    const activeId = (current: ReactNode) =>
      findNode(current, (node) => node.props?.role === "listbox").props["aria-activedescendant"];

    expect(activeId(tree)).toBe("seat-changes-file-0");
    keyDown(tree, "ArrowDown");
    tree = rerenderChanges(props);
    expect(activeId(tree)).toBe("seat-changes-file-1");
    keyDown(tree, "End");
    tree = rerenderChanges(props);
    expect(activeId(tree)).toBe("seat-changes-file-3");
    keyDown(tree, "ArrowDown");
    tree = rerenderChanges(props);
    expect(activeId(tree)).toBe("seat-changes-file-3");
    keyDown(tree, "Home");
    tree = rerenderChanges(props);
    expect(activeId(tree)).toBe("seat-changes-file-0");
    keyDown(tree, "ArrowUp");
    tree = rerenderChanges(props);
    expect(activeId(tree)).toBe("seat-changes-file-0");
  });

  it("selects the active file on Enter and clears the selection on Escape", () => {
    const onSelectPath = vi.fn();
    const props = { data: fixtureResponse(), onSelectPath };
    let tree = renderChanges(props);
    keyDown(tree, "ArrowDown");
    tree = rerenderChanges(props);
    keyDown(tree, "Enter");
    expect(onSelectPath).toHaveBeenCalledWith("src/new.ts");
    keyDown(tree, "Escape");
    expect(onSelectPath).toHaveBeenCalledWith(null);
  });

  it("starts active on the externally selected path", () => {
    const tree = renderChanges({ data: fixtureResponse(), selectedPath: "assets/img.png" });
    const listbox = findNode(tree, (node) => node.props?.role === "listbox");
    expect(listbox.props["aria-activedescendant"]).toBe("seat-changes-file-2");
  });

  it("clicking a row moves the active index, so Enter selects that row", () => {
    const onSelectPath = vi.fn();
    const props = { data: fixtureResponse(), onSelectPath };
    let tree = renderChanges(props);
    const row = findNode(
      tree,
      (node) => node.props?.["data-testid"] === "seat-changes-file-src/new.ts",
    );
    row.props.onClick();
    expect(onSelectPath).toHaveBeenCalledWith("src/new.ts");
    // The parent has not re-rendered with the new selection yet; Enter must
    // still target the clicked row, not the stale active row.
    tree = rerenderChanges(props);
    const listbox = findNode(tree, (node) => node.props?.role === "listbox");
    expect(listbox.props["aria-activedescendant"]).toBe("seat-changes-file-1");
    keyDown(tree, "Enter");
    expect(onSelectPath).toHaveBeenLastCalledWith("src/new.ts");
  });

  it("follows an externally changed selection", () => {
    const props = {
      data: fixtureResponse(),
      selectedPath: "src/a.ts",
      onSelectPath: vi.fn(),
    };
    const activeId = (current: ReactNode) =>
      findNode(current, (node) => node.props?.role === "listbox").props["aria-activedescendant"];
    let tree = renderChanges(props);
    expect(activeId(tree)).toBe("seat-changes-file-0");
    tree = rerenderChanges({ ...props, selectedPath: "assets/img.png" });
    runEffects();
    tree = rerenderChanges({ ...props, selectedPath: "assets/img.png" });
    expect(activeId(tree)).toBe("seat-changes-file-2");
  });
});

describe("SeatChanges diff panel", () => {
  const DIFF =
    "diff --git a/src/a.ts b/src/a.ts\n" +
    "--- a/src/a.ts\n" +
    "+++ b/src/a.ts\n" +
    "@@ -1,2 +1,4 @@\n" +
    " context\n" +
    "-old\n" +
    "+new\n" +
    "\n";

  it("invites selection when nothing is selected, and names a missing diff", () => {
    expect(textContent(renderChanges({ data: fixtureResponse() }))).toContain(
      "Select a file to view its diff.",
    );
    const missing = renderChanges({ data: fixtureResponse(), selectedPath: "src/a.ts" });
    expect(textContent(missing)).toContain("Diff for this path is not in this response.");
  });

  it("renders the diff with per-line added, removed, and hunk classes", () => {
    const tree = renderChanges({
      data: fixtureResponse({
        file: {
          path: "src/a.ts",
          available: true,
          binary: false,
          untracked: false,
          diff: DIFF,
          truncated: false,
          byteCap: 65536,
        },
      }),
      selectedPath: "src/a.ts",
    });
    // The mocked tree holds DiffBlock uninvoked (a component element, not
    // host nodes); render it the way McRail tests render sub-components.
    const diffElement = findNode(tree, (node) => typeof node.type === "function");
    expect(diffElement).toBeTruthy();
    const diffTree = diffElement.type(diffElement.props);
    const added = findNodes(
      diffTree,
      (node) => String(node.props?.className ?? "").includes("is-added"),
    );
    const removed = findNodes(
      diffTree,
      (node) => String(node.props?.className ?? "").includes("is-removed"),
    );
    const hunks = findNodes(
      diffTree,
      (node) => String(node.props?.className ?? "").includes("is-hunk"),
    );
    expect(added.map(textContent).join("")).toContain("+new");
    expect(removed.map(textContent).join("")).toContain("-old");
    expect(hunks.map(textContent).join("")).toContain("@@ -1,2 +1,4 @@");
    expect(textContent(tree)).not.toContain("truncated");
  });

  it("states binary, untracked, empty, and truncated diffs explicitly", () => {
    const binary = renderChanges({
      data: fixtureResponse({
        file: {
          path: "assets/img.png",
          available: true,
          binary: true,
          untracked: false,
          diff: "Binary files a/assets/img.png and b/assets/img.png differ\n",
          truncated: false,
          byteCap: 65536,
        },
      }),
      selectedPath: "assets/img.png",
    });
    expect(textContent(binary)).toContain("Binary file — showing git's summary line only.");

    const untracked = renderChanges({
      data: fixtureResponse({
        file: {
          path: "notes.txt",
          available: false,
          binary: false,
          untracked: true,
          diff: "",
          truncated: false,
          byteCap: 65536,
        },
      }),
      selectedPath: "notes.txt",
    });
    expect(textContent(untracked)).toContain("Untracked files have no diff");

    const empty = renderChanges({
      data: fixtureResponse({
        file: {
          path: "src/a.ts",
          available: true,
          binary: false,
          untracked: false,
          diff: "",
          truncated: false,
          byteCap: 65536,
        },
      }),
      selectedPath: "src/a.ts",
    });
    expect(textContent(empty)).toContain("No differences for this path.");

    const truncated = renderChanges({
      data: fixtureResponse({
        file: {
          path: "src/a.ts",
          available: true,
          binary: false,
          untracked: false,
          diff: DIFF,
          truncated: true,
          byteCap: 48,
        },
      }),
      selectedPath: "src/a.ts",
    });
    expect(textContent(truncated)).toContain("Diff truncated at 48 bytes.");
  });
});
