import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isContextMenuDivider, type ContextMenuAction, type ContextMenuItem } from "../components/ContextMenu";
import { MAIN_SESSION, type ChatSessionSummary } from "./chatClient";
import { TASK_SIDEBAR_GROUP_BY_KEY, type RegisteredProject } from "./chatShared";
import { clearPlanStepSelection } from "./planStepSelection";
import { ProjectSidebar } from "./ProjectSidebar";
import {
  canPreviewFromSidebar, draftMenuItems, projectMenuItems, sidebarRowMenuItems, sidebarRowMenuLabel, taskMenuItems,
  type SidebarMenuHandlers,
} from "./sidebarMenus";
import { TestNode, findAll, findOptional, installTestDom, type TestDocument } from "./testDom";

/* The sidebar's right-click menus: first the item lists (which items a row gets, their labels, and the handler
   each one calls), then the mounted sidebar (a right-click opens the list and does nothing else to the row). */

vi.mock("./UpdatesIndicator", () => ({ UpdatesIndicator: () => null }));

const alpha: RegisteredProject = { key: "alpha", name: "Alpha", folder: "/projects/alpha" };
const beta: RegisteredProject = { key: "beta", name: "Beta", folder: "/projects/beta" };
const gamma: RegisteredProject = { key: "gamma", name: "Gamma", folder: "/projects/gamma" };
const projects = [alpha, beta, gamma];

function session(over: Partial<ChatSessionSummary> & { id: string; title: string }): ChatSessionSummary {
  return {
    model: "codex:gpt", provider: "codex", kind: "task", branch: null, folder: null, running: false, commits: 0,
    pr: null, landed: false, messageCount: 0, createdAt: null, updatedAt: null, ...over,
  } as unknown as ChatSessionSummary;
}

const main = session({ id: MAIN_SESSION, title: "Project chat", kind: "project-chat" } as never);
const task = session({ id: "task-1", title: "Fix header", branch: "task/fix-header", folder: "/tasks/fix-header" });
const draft = session({ id: "draft-1", title: "Tidy footer", draft: true, draftPrompt: "Tidy the footer" });

type MockHandlers = { [K in keyof SidebarMenuHandlers]: ReturnType<typeof vi.fn<SidebarMenuHandlers[K]>> };

function makeHandlers(): MockHandlers {
  return {
    onOpenQuickTask: vi.fn(), onOpenNewTask: vi.fn(), onSelectTask: vi.fn(), onOpenProjectTerminals: vi.fn(),
    onToggleProjectPin: vi.fn(), onMoveProjectBy: vi.fn(), onCopyProjectPath: vi.fn(), onOpenProjectSettings: vi.fn(),
    onRemoveProject: vi.fn(), onRenameTask: vi.fn(), onPreviewTask: vi.fn(), onCopyTaskBranch: vi.fn(),
    onToggleTaskDone: vi.fn(), onCloseTask: vi.fn(), onStartDraft: vi.fn(),
    onHoldDraft: vi.fn(), onOpenProjectAutomation: vi.fn(),
  };
}

const actions = (items: ContextMenuItem[]) => items.filter((item): item is ContextMenuAction => !isContextMenuDivider(item));
const labels = (items: ContextMenuItem[]) => actions(items).map((item) => item.label);
const pick = (items: ContextMenuItem[], label: string) => {
  const found = actions(items).find((item) => item.label === label);
  if (!found) throw new Error(`no item ${label}`);
  return found;
};
/** Every handler that was called, by name. */
const called = (handlers: MockHandlers) =>
  Object.entries(handlers).filter(([, fn]) => fn.mock.calls.length > 0).map(([name]) => name);

function expectTidyDividers(items: ContextMenuItem[]) {
  expect(isContextMenuDivider(items[0]!)).toBe(false);
  expect(isContextMenuDivider(items[items.length - 1]!)).toBe(false);
  items.forEach((item, index) => {
    if (index > 0 && isContextMenuDivider(item)) expect(isContextMenuDivider(items[index - 1]!)).toBe(false);
  });
}

describe("project row items", () => {
  it("lists the project's actions, with the Quick Task shortcut as a hint", () => {
    const items = projectMenuItems(beta, { projects }, makeHandlers());
    expect(labels(items)).toEqual([
      "Quick Task", "New task", "Open Project Chat", "Open Terminals",
      "Pin to top", "Move up", "Move down",
      "Copy folder path", "Project settings…",
      "Remove from Meridian…",
    ]);
    expect(pick(items, "Quick Task").shortcut).toBe("Ctrl+Q");
    expect(actions(items).filter((item) => item.danger).map((item) => item.label)).toEqual(["Remove from Meridian…"]);
    expect(actions(items).some((item) => item.disabled)).toBe(false);
    expectTidyDividers(items);
  });

  it("calls the handler the row's own controls call", () => {
    const handlers = makeHandlers();
    const items = projectMenuItems(beta, { projects }, handlers);
    const expectOnly = (label: string, name: keyof SidebarMenuHandlers, ...args: unknown[]) => {
      vi.clearAllMocks();
      pick(items, label).onSelect();
      expect(called(handlers)).toEqual([name]);
      expect(handlers[name]).toHaveBeenCalledWith(...args);
    };
    expectOnly("Quick Task", "onOpenQuickTask", "beta");
    expectOnly("New task", "onOpenNewTask", "beta");
    expectOnly("Open Project Chat", "onSelectTask", "beta", MAIN_SESSION, "/projects/beta");
    expectOnly("Open Terminals", "onOpenProjectTerminals", beta);
    expectOnly("Pin to top", "onToggleProjectPin", beta);
    expectOnly("Move up", "onMoveProjectBy", beta, -1);
    expectOnly("Move down", "onMoveProjectBy", beta, 1);
    expectOnly("Copy folder path", "onCopyProjectPath", beta);
    expectOnly("Project settings…", "onOpenProjectSettings");
    expectOnly("Remove from Meridian…", "onRemoveProject", beta);
  });

  it("labels the pin by the project's state", () => {
    const pinned = { ...beta, pinned: true };
    const items = projectMenuItems(pinned, { projects: [alpha, pinned, gamma] }, makeHandlers());
    expect(labels(items)).toContain("Unpin");
    expect(labels(items)).not.toContain("Pin to top");
  });

  it("offers a move only where there is somewhere to move", () => {
    expect(labels(projectMenuItems(alpha, { projects }, makeHandlers()))).not.toContain("Move up");
    expect(labels(projectMenuItems(alpha, { projects }, makeHandlers()))).toContain("Move down");
    expect(labels(projectMenuItems(gamma, { projects }, makeHandlers()))).toContain("Move up");
    expect(labels(projectMenuItems(gamma, { projects }, makeHandlers()))).not.toContain("Move down");
    const only = labels(projectMenuItems(alpha, { projects: [alpha] }, makeHandlers()));
    expect(only).not.toContain("Move up");
    expect(only).not.toContain("Move down");
  });

  it("offers moves only within each pin group, including unpinned projects without a pin flag", () => {
    const first = { ...alpha, pinned: true };
    const last = { ...beta, pinned: true };
    const next = { key: "delta", name: "Delta", folder: "/projects/delta", pinned: false };
    const moves = (project: RegisteredProject, list: RegisteredProject[]) =>
      labels(projectMenuItems(project, { projects: list }, makeHandlers())).filter(label => label.startsWith("Move "));
    const list = [first, last, gamma, next];
    expect(moves(last, list)).toEqual(["Move up"]);
    expect(moves(gamma, list)).toEqual(["Move down"]);
    expect(moves(first, [first, gamma])).toEqual([]);
    expect(moves(gamma, [first, gamma])).toEqual([]);
  });

  it("leaves out pinning and removal for a protected project", () => {
    const fixed = { ...alpha, protected: true };
    const items = projectMenuItems(fixed, { projects: [fixed] }, makeHandlers());
    expect(labels(items)).toEqual([
      "Quick Task", "New task", "Open Project Chat", "Open Terminals", "Copy folder path", "Project settings…",
    ]);
    expectTidyDividers(items);
  });
});

describe("task row items", () => {
  const withPreview = { ...alpha, previewCommand: "pnpm dev" };

  it("lists the task's actions, ending in the danger item", () => {
    const items = taskMenuItems(withPreview, task, { busy: false }, makeHandlers());
    expect(labels(items)).toEqual(["Rename", "Preview", "Copy branch name", "Mark done", "Close task"]);
    expect(actions(items).filter((item) => item.danger).map((item) => item.label)).toEqual(["Close task"]);
    expect(actions(items).some((item) => item.disabled)).toBe(false);
    expectTidyDividers(items);
  });

  it("calls the handler the task's own controls call", () => {
    const handlers = makeHandlers();
    const items = taskMenuItems(withPreview, task, { busy: false }, handlers);
    const expectOnly = (label: string, name: keyof SidebarMenuHandlers) => {
      vi.clearAllMocks();
      pick(items, label).onSelect();
      expect(called(handlers)).toEqual([name]);
      expect(handlers[name]).toHaveBeenCalledWith(withPreview, task);
    };
    expectOnly("Rename", "onRenameTask");
    expectOnly("Preview", "onPreviewTask");
    expectOnly("Copy branch name", "onCopyTaskBranch");
    expectOnly("Mark done", "onToggleTaskDone");
    expectOnly("Close task", "onCloseTask");
  });

  it("shows Preview only when the project has a preview command and the task still has a copy", () => {
    expect(canPreviewFromSidebar(withPreview, task)).toBe(true);
    expect(canPreviewFromSidebar(alpha, task)).toBe(false);
    expect(canPreviewFromSidebar({ ...alpha, previewCommand: "   " }, task)).toBe(false);
    expect(canPreviewFromSidebar(withPreview, { ...task, branch: null })).toBe(false);
    expect(canPreviewFromSidebar(withPreview, { ...task, landed: true })).toBe(false);
    expect(canPreviewFromSidebar(withPreview, { ...task, pr: { number: 7, state: "merged" } } as ChatSessionSummary)).toBe(false);
    expect(labels(taskMenuItems(alpha, task, { busy: false }, makeHandlers()))).not.toContain("Preview");
  });

  it("shows Copy branch name only for a task with a branch", () => {
    const items = taskMenuItems(alpha, { ...task, branch: null }, { busy: false }, makeHandlers());
    expect(labels(items)).toEqual(["Rename", "Mark done", "Close task"]);
  });

  it("labels the done item by the task's state", () => {
    const handlers = makeHandlers();
    const finished = { ...task, done: true };
    const items = taskMenuItems(alpha, finished, { busy: false }, handlers);
    expect(labels(items)).toContain("Reopen");
    expect(labels(items)).not.toContain("Mark done");
    pick(items, "Reopen").onSelect();
    expect(handlers.onToggleTaskDone).toHaveBeenCalledWith(alpha, finished);
  });

  it("disables done and close where the row's checkbox and close button are disabled", () => {
    const disabled = (row: ChatSessionSummary, busy: boolean) =>
      actions(taskMenuItems(alpha, row, { busy }, makeHandlers())).filter((item) => item.disabled).map((item) => item.label);
    expect(disabled(task, true)).toEqual(["Mark done", "Close task"]);
    expect(disabled({ ...task, running: true }, false)).toEqual(["Mark done", "Close task"]);
    expect(disabled({ ...task, merging: true }, false)).toEqual(["Mark done", "Close task"]);
    expect(disabled(task, false)).toEqual([]);
  });
});

describe("draft row items", () => {
  it("lists start, edit and the danger item", () => {
    const items = draftMenuItems(alpha, draft, { busy: false }, makeHandlers());
    expect(labels(items)).toEqual(["Start draft", "Edit", "Discard draft"]);
    expect(actions(items).filter((item) => item.danger).map((item) => item.label)).toEqual(["Discard draft"]);
    expect(actions(items).some((item) => item.disabled)).toBe(false);
    expectTidyDividers(items);
  });

  it("calls the handler the draft's own controls call", () => {
    const handlers = makeHandlers();
    const items = draftMenuItems(alpha, draft, { busy: false }, handlers);
    pick(items, "Start draft").onSelect();
    expect(called(handlers)).toEqual(["onStartDraft"]);
    expect(handlers.onStartDraft).toHaveBeenCalledWith(alpha, draft);
    vi.clearAllMocks();
    // Opening the draft's row is how a draft is edited.
    pick(items, "Edit").onSelect();
    expect(called(handlers)).toEqual(["onSelectTask"]);
    expect(handlers.onSelectTask).toHaveBeenCalledWith("alpha", "draft-1", "/projects/alpha");
    vi.clearAllMocks();
    // The close handler asks before it deletes a draft.
    pick(items, "Discard draft").onSelect();
    expect(called(handlers)).toEqual(["onCloseTask"]);
    expect(handlers.onCloseTask).toHaveBeenCalledWith(alpha, draft);
  });

  it("disables start and discard while the draft is starting or the sidebar is busy", () => {
    const disabled = (state: { busy: boolean; startingDraft?: boolean }) =>
      actions(draftMenuItems(alpha, draft, state, makeHandlers())).filter((item) => item.disabled).map((item) => item.label);
    expect(disabled({ busy: false, startingDraft: true })).toEqual(["Start draft", "Discard draft"]);
    expect(disabled({ busy: true })).toEqual(["Start draft", "Discard draft"]);
  });
});

describe("which list a row gets", () => {
  it("a Project Chat row is its project, a draft a draft, anything else a task", () => {
    const state = { projects, busy: false };
    const handlers = makeHandlers();
    expect(labels(sidebarRowMenuItems(alpha, main, state, handlers))).toEqual(labels(projectMenuItems(alpha, state, handlers)));
    expect(labels(sidebarRowMenuItems(alpha, draft, state, handlers))).toEqual(["Start draft", "Edit", "Discard draft"]);
    expect(labels(sidebarRowMenuItems(alpha, task, state, handlers))).toEqual(["Rename", "Copy branch name", "Mark done", "Close task"]);
    expect(sidebarRowMenuLabel(alpha, main)).toBe("Alpha actions");
    expect(sidebarRowMenuLabel(alpha, task)).toBe("Fix header actions");
  });
});

/* ---------- The mounted sidebar ---------- */

describe("right-click in the sidebar", () => {
  let root: Root | null = null;
  let doc: TestDocument;
  let handlers: MockHandlers;
  const others = {
    onResizeWidth: vi.fn(), onMarkTasksDone: vi.fn(), onReorderPinnedProject: vi.fn(), onAddProject: vi.fn(),
  };

  function mount(groupBy: "project" | "status", over: { busy?: string | null; projects?: RegisteredProject[]; alphaSessions?: ChatSessionSummary[]; activeTask?: string } = {}) {
    const mounted = installTestDom(new Map([[TASK_SIDEBAR_GROUP_BY_KEY, groupBy]]));
    doc = mounted.doc;
    handlers = makeHandlers();
    root = createRoot(mounted.container as unknown as HTMLElement);
    const list = over.projects ?? [alpha, beta];
    act(() => root!.render(
      <ProjectSidebar
        projects={list}
        sessionsByProject={{ alpha: over.alphaSessions ?? [main, task, draft], beta: [main] }}
        activeProject={over.activeTask ? list[0]! : list[1]!}
        activeSessionId={over.activeTask ?? MAIN_SESSION}
        isViewingProjectChat={!over.activeTask}
        activeProjectChatKey={null}
        draftProjectKey={null}
        busy={over.busy ?? null}
        startingDrafts={new Set()}
        error={null}
        sidebarWidth={280}
        chatAttention={new Map()}
        taskReadMap={{}}
        {...others}
        {...handlers}
      />,
    ));
  }

  beforeEach(() => vi.clearAllMocks());

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    vi.unstubAllGlobals();
  });

  function fire(node: EventTarget, type: string, props: Record<string, unknown> = {}): Event {
    const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), props);
    act(() => { node.dispatchEvent(event); });
    return event;
  }
  /** What a browser sends for a right-click: the press, then contextmenu. */
  const rightClick = (node: TestNode, props: Record<string, unknown> = {}) => {
    fire(node, "pointerdown", { button: 2 });
    return fire(node, "contextmenu", { clientX: 40, clientY: 60, button: 2, ...props });
  };
  const all = (predicate: (node: TestNode) => boolean) => findAll(doc.documentElement, predicate);
  const byClass = (name: string) => (node: TestNode) => (node.getAttribute("class") ?? "").split(" ").includes(name);
  const menu = () => findOptional(doc.documentElement, (n) => n.getAttribute("role") === "menu");
  const menuLabels = () => all((n) => n.getAttribute("role") === "menuitem")
    .map((n) => findOptional(n, byClass("ctx-menu-label"))!.textContent);
  const menuItem = (label: string) => {
    const node = all((n) => n.getAttribute("role") === "menuitem")
      .find((n) => findOptional(n, byClass("ctx-menu-label"))!.textContent === label);
    if (!node) throw new Error(`no item ${label}`);
    return node;
  };
  const projectHead = (name: string) => {
    const section = all((n) => n.tagName === "SECTION" && n.getAttribute("aria-label") === name)[0]!;
    return findOptional(section, byClass("project-chat-group-head"))!;
  };
  /** The row's own button: where a right-click on the row lands. */
  const rowButton = (title: string) => {
    const node = all(byClass("project-chat-session"))
      .find((n) => findOptional(n, byClass("project-chat-session-title"))?.textContent === title);
    if (!node) throw new Error(`no row ${title}`);
    return node;
  };
  const toggleOf = (name: string) => findOptional(projectHead(name), byClass("project-chat-group-toggle"))!;

  it.each(["project", "status"] as const)("shows the full task title on hover when grouped by %s", (groupBy) => {
    mount(groupBy);
    expect(rowButton(task.title).getAttribute("title")).toBe(task.title);
  });

  it("opens the project's list on its row, without selecting or folding it", () => {
    mount("project");
    const event = rightClick(toggleOf("Alpha"));
    expect(event.defaultPrevented).toBe(true);
    expect(menu()!.getAttribute("aria-label")).toBe("Alpha actions");
    expect(menuLabels()).toEqual([
      "Quick Task", "New task", "Open Project Chat", "Open Terminals", "Pin to top", "Move down",
      "Copy folder path", "Project settings…", "Remove from Meridian…",
    ]);
    expect(toggleOf("Alpha").getAttribute("aria-expanded")).toBe("true");
    expect(called(handlers)).toEqual([]);

    fire(menuItem("Quick Task"), "click");
    expect(called(handlers)).toEqual(["onOpenQuickTask"]);
    expect(handlers.onOpenQuickTask).toHaveBeenCalledWith("alpha");
    expect(menu()).toBeUndefined();
    // Choosing an item is not a click on the row underneath.
    expect(toggleOf("Alpha").getAttribute("aria-expanded")).toBe("true");
  });

  it("still folds the project on a click of its name", () => {
    mount("project");
    fire(toggleOf("Alpha"), "click");
    expect(toggleOf("Alpha").getAttribute("aria-expanded")).toBe("false");
    expect(menu()).toBeUndefined();
    expect(called(handlers)).toEqual([]);
  });

  it("opens the same list from the project's actions button, and closes it on a second click", () => {
    mount("project");
    rightClick(toggleOf("Alpha"));
    const fromRightClick = menuLabels();
    fire(doc, "pointerdown");
    expect(menu()).toBeUndefined();

    const button = all((n) => n.tagName === "BUTTON" && n.getAttribute("aria-label") === "Alpha actions")[0]!;
    expect(button.getAttribute("aria-expanded")).toBe("false");
    fire(button, "click");
    expect(menuLabels()).toEqual(fromRightClick);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    // A browser sends the press before the click: the press must leave the menu to the button.
    fire(button, "pointerdown");
    expect(menu()).toBeDefined();
    fire(button, "click");
    expect(menu()).toBeUndefined();
    expect(button.getAttribute("aria-expanded")).toBe("false");
  });

  it("opens the task's list on a task row, without opening the task", () => {
    mount("project", { projects: [{ ...alpha, previewCommand: "pnpm dev" }, beta] });
    const event = rightClick(rowButton("Fix header"));
    expect(event.defaultPrevented).toBe(true);
    expect(menu()!.getAttribute("aria-label")).toBe("Fix header actions");
    expect(menuLabels()).toEqual(["Rename", "Preview", "Copy branch name", "Mark done", "Close task"]);
    expect(menuItem("Close task").getAttribute("data-danger")).toBe("true");
    expect(called(handlers)).toEqual([]);

    fire(menuItem("Close task"), "click");
    expect(called(handlers)).toEqual(["onCloseTask"]);
    expect(handlers.onCloseTask.mock.calls[0]![1]).toBe(task);
  });

  it("opens the draft's list on a draft row, without opening the draft", () => {
    mount("project");
    rightClick(rowButton("Tidy footer"));
    expect(menuLabels()).toEqual(["Start draft", "Edit", "Discard draft"]);
    expect(called(handlers)).toEqual([]);
    fire(menuItem("Start draft"), "click");
    expect(called(handlers)).toEqual(["onStartDraft"]);
    expect(handlers.onStartDraft).toHaveBeenCalledWith(alpha, draft);
  });

  it("an unavailable item is disabled and does nothing", () => {
    mount("project", { busy: "alpha:task-1" });
    rightClick(rowButton("Fix header"));
    expect(menuItem("Close task").getAttribute("aria-disabled")).toBe("true");
    fire(menuItem("Close task"), "click");
    expect(called(handlers)).toEqual([]);
    expect(menu()).toBeDefined();
  });

  it("opens the project's list on a Project Chats row when tasks are grouped by status", () => {
    mount("status");
    rightClick(rowButton("Alpha"));
    expect(menu()!.getAttribute("aria-label")).toBe("Alpha actions");
    expect(menuLabels()).toContain("Quick Task");
    expect(menuLabels()).toContain("Open Project Chat");
    expect(called(handlers)).toEqual([]);
    fire(menuItem("Open Project Chat"), "click");
    expect(handlers.onSelectTask).toHaveBeenCalledWith("alpha", MAIN_SESSION, "/projects/alpha");
  });

  it("opens a plan step from the task's step drawer: the task, and that step's view in its pane", () => {
    const planned = session({
      id: "plan-1", title: "Grouped feature", branch: "task/grouped", folder: "/tasks/grouped",
      plan: {
        state: "failed", currentStepIndex: 1,
        steps: [
          { id: "step-1", title: "Build schema", prompt: "Create contract", status: "done" },
          { id: "step-2", title: "Wire UI", prompt: "Render progress", status: "failed", error: "It broke." },
        ],
      },
    });
    const showSteps = () => fire(all((n) => n.getAttribute("aria-label") === "Show plan steps for Grouped feature")[0]!, "click");
    mount("project", { alphaSessions: [main, planned], activeTask: "plan-1" });
    act(() => clearPlanStepSelection());
    showSteps();
    const steps = all(byClass("project-chat-plan-drawer-step"));
    expect(steps.map((n) => n.tagName)).toEqual(["BUTTON", "BUTTON"]);
    expect(steps.map((n) => n.getAttribute("aria-label"))).toEqual([
      "Step 1 of 2: Build schema (Done)", "Step 2 of 2: Wire UI (Failed)",
    ]);
    expect(steps.some((n) => n.getAttribute("aria-current") === "true")).toBe(false);

    fire(steps[1]!, "click");
    expect(handlers.onSelectTask).toHaveBeenCalledWith("alpha", "plan-1", "/projects/alpha");
    const after = all(byClass("project-chat-plan-drawer-step"));
    expect(after.map((n) => n.getAttribute("aria-current"))).toEqual([null, "true"]);
    expect((after[1]!.getAttribute("class") ?? "")).toContain("is-selected");

    // With another chat on screen the step is not marked: the highlight says what the pane shows.
    act(() => root?.unmount());
    mount("project", { alphaSessions: [main, planned] });
    showSteps();
    expect(all(byClass("project-chat-plan-drawer-step")).map((n) => n.getAttribute("aria-current"))).toEqual([null, null]);
    act(() => clearPlanStepSelection());
  });

  describe("a plan's own row", () => {
    const plan = {
      state: "failed", currentStepIndex: 1,
      steps: [
        { id: "step-1", title: "Build schema", prompt: "Create contract", status: "done" },
        { id: "step-2", title: "Wire UI", prompt: "Render progress", status: "failed", error: "It broke." },
      ],
    } as NonNullable<ChatSessionSummary["plan"]>;
    // Titled as one of a series, so the row also carries the series' step chip.
    const planned = session({ id: "plan-1", title: "Launch 1/2: Grouped feature", branch: "task/grouped", folder: "/tasks/grouped", plan });
    const sibling = session({ id: "task-2", title: "Launch 2/2: Follow-up", branch: "task/follow-up", folder: "/tasks/follow-up" });
    const sessions = [main, planned, sibling];
    const labelled = (label: string) => all((n) => n.getAttribute("aria-label") === label)[0]!;
    const stepRows = () => all(byClass("project-chat-plan-drawer-step"));
    const current = (node: TestNode) => node.getAttribute("aria-current");
    const planRow = () => rowButton("Launch: Grouped feature");

    afterEach(() => act(() => clearPlanStepSelection()));

    for (const groupBy of ["project", "status"] as const) {
      it(`opens the plan itself, closing its open step, with tasks grouped by ${groupBy}`, () => {
        mount(groupBy, { alphaSessions: sessions, activeTask: "plan-1" });
        act(() => clearPlanStepSelection());
        fire(labelled("Show plan steps for Launch 1/2: Grouped feature"), "click");
        // The plan is open: its own row is the highlighted one.
        expect(current(planRow())).toBe("true");
        expect(stepRows().map(current)).toEqual([null, null]);

        // A step is open: its row is the highlighted one, the plan's is not.
        fire(stepRows()[1]!, "click");
        expect(stepRows().map(current)).toEqual([null, "true"]);
        expect(current(planRow())).toBeNull();

        // The row's other controls keep their own jobs and leave the step open.
        fire(labelled("Show steps for Launch, step 1/2"), "click");
        fire(labelled("Show steps for Launch, step 1/2"), "click");
        fire(labelled("Close Launch 1/2: Grouped feature"), "click");
        expect(handlers.onCloseTask).toHaveBeenCalledWith(alpha, planned);
        expect(stepRows().map(current)).toEqual([null, "true"]);
        // Folding the steps away hides the open step's row, so the plan's row carries the highlight for it.
        fire(labelled("Hide plan steps for Launch 1/2: Grouped feature"), "click");
        expect(current(planRow())).toBe("true");
        fire(labelled("Show plan steps for Launch 1/2: Grouped feature"), "click");
        expect(stepRows().map(current)).toEqual([null, "true"]);
        expect(current(planRow())).toBeNull();

        // The row itself opens the plan: the step closes and the highlight moves back to the row.
        handlers.onSelectTask.mockClear();
        fire(planRow(), "click");
        expect(handlers.onSelectTask).toHaveBeenCalledWith("alpha", "plan-1", "/projects/alpha");
        expect(stepRows().map(current)).toEqual([null, null]);
        expect(current(planRow())).toBe("true");
      });
    }

    it("does not bring an old step back when another row was opened in between", () => {
      mount("project", { alphaSessions: sessions, activeTask: "plan-1" });
      act(() => clearPlanStepSelection());
      fire(labelled("Show plan steps for Launch 1/2: Grouped feature"), "click");
      fire(stepRows()[0]!, "click");
      expect(stepRows().map(current)).toEqual(["true", null]);

      // Another task, or another project's chat, is opened: the plan is no longer on a step.
      fire(rowButton("Launch: Follow-up"), "click");
      expect(handlers.onSelectTask).toHaveBeenLastCalledWith("alpha", "task-2", "/projects/alpha");
      expect(stepRows().map(current)).toEqual([null, null]);

      fire(stepRows()[0]!, "click");
      rightClick(toggleOf("Beta"));
      fire(menuItem("Open Project Chat"), "click");
      expect(handlers.onSelectTask).toHaveBeenLastCalledWith("beta", MAIN_SESSION, "/projects/beta");
      expect(stepRows().map(current)).toEqual([null, null]);
      expect(current(planRow())).toBe("true");
    });

    it("opens the plan itself, or a sibling, from the series chip's list: picking a task there closes the step", () => {
      mount("project", { alphaSessions: sessions, activeTask: "plan-1" });
      act(() => clearPlanStepSelection());
      fire(labelled("Show plan steps for Launch 1/2: Grouped feature"), "click");
      const pickFromChip = (index: number) => {
        fire(labelled("Show steps for Launch, step 1/2"), "click");
        const list = all((n) => n.getAttribute("role") === "dialog" && n.getAttribute("aria-label") === "Steps for Launch")[0]!;
        fire(findAll(list, (n) => n.tagName === "BUTTON")[index]!, "click");
      };

      fire(stepRows()[1]!, "click");
      expect(stepRows().map(current)).toEqual([null, "true"]);
      pickFromChip(0);
      expect(handlers.onSelectTask).toHaveBeenLastCalledWith("alpha", "plan-1", "/projects/alpha");
      expect(stepRows().map(current)).toEqual([null, null]);
      expect(current(planRow())).toBe("true");

      fire(stepRows()[1]!, "click");
      pickFromChip(1);
      expect(handlers.onSelectTask).toHaveBeenLastCalledWith("alpha", "task-2", "/projects/alpha");
      expect(stepRows().map(current)).toEqual([null, null]);
    });
  });

  it("keeps a draft plan's steps as plain text: there is no step view to open before it starts", () => {
    const draftPlan = session({
      id: "draft-plan", title: "Planned later", draft: true,
      plan: {
        state: "idle", currentStepIndex: 0,
        steps: [
          { id: "step-1", title: "Build schema", prompt: "Create contract", status: "pending" },
          { id: "step-2", title: "Wire UI", prompt: "Render progress", status: "pending" },
        ],
      },
    });
    mount("project", { alphaSessions: [main, draftPlan] });
    act(() => clearPlanStepSelection());
    fire(all((n) => n.getAttribute("aria-label") === "Show plan steps for Planned later")[0]!, "click");
    const steps = all(byClass("project-chat-plan-drawer-step"));
    expect(steps.map((n) => n.tagName)).toEqual(["LI", "LI"]);
    expect(steps.map((n) => n.textContent)).toEqual(["○1/2Build schema", "○2/2Wire UI"]);
    fire(steps[0]!, "click");
    expect(called(handlers)).toEqual([]);
    expect(all(byClass("project-chat-plan-drawer-step")).some((n) => n.getAttribute("aria-current") === "true")).toBe(false);
  });

  it("leaves Shift+Right-click to the browser on every kind of row", () => {
    mount("project");
    for (const node of [toggleOf("Alpha"), rowButton("Fix header"), rowButton("Tidy footer"), rowButton("Project chat")]) {
      const event = rightClick(node, { shiftKey: true });
      expect(event.defaultPrevented).toBe(false);
      expect(menu()).toBeUndefined();
    }
    expect(called(handlers)).toEqual([]);
  });
});
