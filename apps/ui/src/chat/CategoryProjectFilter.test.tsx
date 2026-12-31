import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIN_SESSION, type ChatSessionSummary } from "./chatClient";
import {
  TASK_SIDEBAR_CATEGORY_PROJECTS_KEY, TASK_SIDEBAR_GROUP_BY_KEY,
  type RegisteredProject,
} from "./chatShared";
import { ProjectSidebar } from "./ProjectSidebar";
import { TestNode, findAll, findOptional, installTestDom, type TestDocument } from "./testDom";

vi.mock("./UpdatesIndicator", () => ({ UpdatesIndicator: () => null }));

const alpha: RegisteredProject = { key: "alpha", name: "Alpha", folder: "/projects/alpha" };
const beta: RegisteredProject = { key: "beta", name: "Beta", folder: "/projects/beta" };
const gamma: RegisteredProject = { key: "gamma", name: "Gamma", folder: "/projects/gamma" };
const projects = [alpha, beta, gamma];

function session(over: Partial<ChatSessionSummary> & { id: string; title: string }): ChatSessionSummary {
  return {
    model: "codex:gpt", provider: "codex", kind: "task", branch: null, folder: null, running: false, commits: 0,
    pr: null, landed: false, messageCount: 0, createdAt: "2026-01-05T10:00:00Z", updatedAt: "2026-01-05T10:00:00Z",
    ...over,
  } as unknown as ChatSessionSummary;
}

const main = session({ id: MAIN_SESSION, title: "Project chat", kind: "project-chat" });

const sessionsByProject: Record<string, ChatSessionSummary[]> = {
  alpha: [
    main,
    session({ id: "a-work", title: "Alpha working", running: true }),
    session({ id: "a-need", title: "Alpha needs you", commits: 2 }),
    session({ id: "a-draft", title: "Alpha draft", draft: true, draftPrompt: "Draft A" }),
    session({ id: "a-idle", title: "Alpha idle" }),
    session({ id: "a-merged", title: "Alpha merged", landed: true, done: false }),
    session({ id: "a-done", title: "Alpha done", done: true }),
  ],
  beta: [
    main,
    session({ id: "b-work", title: "Beta working", running: true }),
    session({ id: "b-need", title: "Beta needs you", commits: 1 }),
    session({ id: "b-draft", title: "Beta draft", draft: true, draftPrompt: "Draft B" }),
    session({ id: "b-idle", title: "Beta idle" }),
    session({ id: "b-merged", title: "Beta merged", landed: true, done: false }),
    session({ id: "b-done", title: "Beta done", done: true }),
  ],
  gamma: [main],
};

let container: TestNode;
let doc: TestDocument;
let root: Root | null = null;
let storage: Map<string, string>;
let onMarkTasksDone: ReturnType<typeof vi.fn<(items: ReadonlyArray<{ proj: RegisteredProject; row: ChatSessionSummary }>) => void>>;

beforeEach(() => {
  storage = new Map<string, string>();
  ({ container, doc } = installTestDom(storage));
  onMarkTasksDone = vi.fn<(items: ReadonlyArray<{ proj: RegisteredProject; row: ChatSessionSummary }>) => void>();
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const byClass = (name: string) => (node: TestNode) => (node.getAttribute("class") ?? "").split(" ").includes(name);
const fire = (node: TestNode, type: string) => {
  act(() => { node.dispatchEvent(new Event(type, { bubbles: true, cancelable: true })); });
};

function mount(opts?: {
  groupBy?: "status" | "date" | "project";
  sessions?: Record<string, ChatSessionSummary[]>;
  savedCategoryFilters?: Record<string, string>;
}) {
  storage.set(TASK_SIDEBAR_GROUP_BY_KEY, opts?.groupBy ?? "status");
  if (opts?.savedCategoryFilters) {
    storage.set(TASK_SIDEBAR_CATEGORY_PROJECTS_KEY, JSON.stringify(opts.savedCategoryFilters));
  }
  root = createRoot(container as unknown as Element);
  act(() => root!.render(
    <ProjectSidebar
      projects={projects}
      sessionsByProject={opts?.sessions ?? sessionsByProject}
      activeProject={alpha}
      activeSessionId={MAIN_SESSION}
      isViewingProjectChat={true}
      activeProjectChatKey="alpha"
      draftProjectKey={null}
      busy={null}
      startingDrafts={new Set()}
      error={null}
      sidebarWidth={272}
      chatAttention={new Map()}
      taskReadMap={{}}
      onResizeWidth={vi.fn()}
      onSelectTask={vi.fn()}
      onOpenNewTask={vi.fn()}
      onOpenQuickTask={vi.fn()}
      onRenameTask={vi.fn()}
      onPreviewTask={vi.fn()}
      onCopyTaskBranch={vi.fn()}
      onToggleTaskDone={vi.fn()}
      onMarkTasksDone={onMarkTasksDone}
      onCloseTask={vi.fn()}
      onStartDraft={vi.fn()}
      onHoldDraft={vi.fn()}
      onToggleProjectPin={vi.fn()}
      onMoveProjectBy={vi.fn()}
      onRemoveProject={vi.fn()}
      onOpenProjectTerminals={vi.fn()}
      onCopyProjectPath={vi.fn()}
      onAddProject={vi.fn()}
    />,
  ));
}

const filterButton = (category: string) => {
  const btn = findAll(container, byClass("project-chat-group-filter"))
    .find((node) => (node.getAttribute("aria-label") ?? "").startsWith(`Filter ${category} by project`));
  if (!btn) throw new Error(`no filter button for ${category}`);
  return btn;
};

const menu = () => findOptional(doc.body, (node) => node.getAttribute("role") === "menu");
const menuItems = () => (menu() ? findAll(menu()!, (node) => node.getAttribute("role") === "menuitem") : []);
const menuItem = (label: string) => {
  const item = menuItems().find((node) => findOptional(node, byClass("ctx-menu-label"))?.textContent === label);
  if (!item) throw new Error(`no menu item ${label}`);
  return item;
};

const section = (label: string) => {
  const node = findAll(container, (n) => n.tagName === "SECTION" && n.getAttribute("aria-label") === label)[0];
  if (!node) throw new Error(`no section ${label}`);
  return node;
};

const rowTitlesIn = (scope: TestNode) =>
  findAll(scope, byClass("project-chat-session-title")).map((node) => node.textContent);

const doneContainer = () => {
  const node = findOptional(container, byClass("project-chat-completed-flat"));
  if (!node) throw new Error("no done container");
  return node;
};

describe("per-category project filter", () => {
  it("renders a filter button on Working, Needs you, Drafts, Idle, Merged, and Done", () => {
    mount();
    for (const label of ["Working", "Needs you", "Drafts", "Idle", "Merged", "Done"]) {
      const btn = filterButton(label);
      expect(btn.getAttribute("aria-haspopup")).toBe("menu");
      expect(btn.getAttribute("data-active")).toBeNull();
    }
  });

  it("filters only the chosen category to a project and restores all projects when cleared", () => {
    mount();
    expect(rowTitlesIn(section("Working"))).toEqual(["Alpha working", "Beta working"]);
    expect(rowTitlesIn(section("Drafts"))).toEqual(["Alpha draft", "Beta draft"]);

    fire(filterButton("Working"), "click");
    expect(menu()).toBeDefined();
    expect(menuItems().map((n) => findOptional(n, byClass("ctx-menu-label"))?.textContent)).toEqual([
      "All projects", "Alpha", "Beta",
    ]);

    fire(menuItem("Alpha"), "click");
    expect(menu()).toBeUndefined();
    expect(rowTitlesIn(section("Working"))).toEqual(["Alpha working"]);
    // Other categories remain unfiltered.
    expect(rowTitlesIn(section("Drafts"))).toEqual(["Alpha draft", "Beta draft"]);
    expect(rowTitlesIn(section("Needs you"))).toEqual(["Alpha needs you", "Beta needs you"]);
    // Active indicator and filtered/total count.
    expect(filterButton("Working").getAttribute("data-active")).toBe("true");
    expect(filterButton("Working").textContent).toContain("Alpha");
    expect(findOptional(section("Working"), byClass("project-chat-group-count"))?.textContent).toBe("1/2");
    expect(JSON.parse(storage.get(TASK_SIDEBAR_CATEGORY_PROJECTS_KEY) ?? "{}")).toEqual({ "s:working": "alpha" });

    // Clear via "All projects".
    fire(filterButton("Working"), "click");
    fire(menuItem("All projects"), "click");
    expect(rowTitlesIn(section("Working"))).toEqual(["Alpha working", "Beta working"]);
    expect(filterButton("Working").getAttribute("data-active")).toBeNull();
    expect(findOptional(section("Working"), byClass("project-chat-group-count"))?.textContent).toBe("2");
    expect(storage.has(TASK_SIDEBAR_CATEGORY_PROJECTS_KEY)).toBe(false);
  });

  it("filters Done and auto-expands it when a project is selected", () => {
    mount();
    // Done starts collapsed.
    expect(findOptional(doneContainer(), byClass("project-chat-session-list-completed"))).toBeUndefined();

    fire(filterButton("Done"), "click");
    fire(menuItem("Beta"), "click");

    expect(rowTitlesIn(doneContainer())).toEqual(["Beta done"]);
    expect(filterButton("Done").getAttribute("data-active")).toBe("true");
    expect(findOptional(doneContainer(), byClass("project-chat-completed-toggle"))?.textContent).toContain("Done (1/2)");

    // Clicking the already-selected project clears the filter.
    fire(filterButton("Done"), "click");
    fire(menuItem("Beta"), "click");
    expect(rowTitlesIn(doneContainer())).toEqual(["Alpha done", "Beta done"]);
    expect(filterButton("Done").getAttribute("data-active")).toBeNull();
  });

  it("scopes Merged clear-all action and label to the filtered project", () => {
    mount();
    const unfilteredClearBtn = findOptional(section("Merged"), byClass("project-chat-group-clear-merged"))!;
    expect(unfilteredClearBtn.getAttribute("aria-label")).toBe("Mark all merged tasks done");
    expect(unfilteredClearBtn.getAttribute("title")).toBe("Clear all merged");

    fire(filterButton("Merged"), "click");
    fire(menuItem("Alpha"), "click");
    expect(rowTitlesIn(section("Merged"))).toEqual(["Alpha merged"]);

    const clearBtn = findOptional(section("Merged"), byClass("project-chat-group-clear-merged"))!;
    expect(clearBtn.getAttribute("aria-label")).toBe("Mark merged tasks in Alpha done");
    expect(clearBtn.getAttribute("title")).toBe("Clear merged in Alpha");
    fire(clearBtn, "click");
    expect(onMarkTasksDone).toHaveBeenCalledTimes(1);
    const cleared = onMarkTasksDone.mock.calls[0]![0] as Array<{ proj: RegisteredProject; row: ChatSessionSummary }>;
    expect(cleared.map((item) => item.row.id)).toEqual(["a-merged"]);
  });

  it("keeps status filter pills working alongside per-category project filters", () => {
    mount();
    fire(filterButton("Drafts"), "click");
    fire(menuItem("Beta"), "click");

    const draftPill = findAll(container, byClass("project-chat-filter-pill"))
      .find((node) => node.textContent.startsWith("Draft"))!;
    fire(draftPill, "click");

    expect(rowTitlesIn(section("Drafts"))).toEqual(["Beta draft"]);
    expect(findOptional(container, (n) => n.tagName === "SECTION" && n.getAttribute("aria-label") === "Working")).toBeUndefined();
  });

  it("shows an inline empty state with Show all when a saved filter matches 0 tasks in a category", () => {
    mount({ savedCategoryFilters: { "s:idle": "gamma" } });
    expect(rowTitlesIn(section("Idle"))).toEqual([]);
    expect(findOptional(section("Idle"), byClass("project-chat-bucket-empty"))?.textContent).toContain("No tasks in Gamma.");

    const showAll = findOptional(section("Idle"), byClass("project-chat-filter-empty-link"))!;
    fire(showAll, "click");
    expect(rowTitlesIn(section("Idle"))).toEqual(["Alpha idle", "Beta idle"]);
  });

  it("ignores saved filters for projects that are no longer registered", () => {
    mount({ savedCategoryFilters: { "s:working": "removed-project" } });
    expect(rowTitlesIn(section("Working"))).toEqual(["Alpha working", "Beta working"]);
    expect(filterButton("Working").getAttribute("data-active")).toBeNull();
  });
});
