/** McRail: what the trimmed rail shows, and its workflow-first order. Shared setup: McRail.fixture.tsx. */
import {
  textOf,
  textContent,
  renderRail,
  rerenderRail,
  runEffects,
  findNode,
  findNodes,
  railChildren,
  activeProject,
} from "./McRail.fixture";
import { describe, it, expect, vi } from "vitest";
import { getProfiles } from "../transport/profiles";
import { getCachedLaunchRoster, resetLaunchRosterForTesting } from "./launchRoster";
import { ProjectsRail } from "./ProjectsRail";
import { NewTerminalDialog } from "./NewTerminalDialog";

describe("McRail keeps only what is used all day", () => {
  it("has no Accounts button and no Fast pills", () => {
    const tree = renderRail({ activeProject, onNewTerminal: vi.fn() });
    const testIds = findNodes(tree, (node) => typeof node.props?.["data-testid"] === "string")
      .map((node) => node.props["data-testid"]);
    expect(testIds).toEqual(["mc-rail-empty", "mc-new-terminal"]);
    expect(findNodes(tree, (node) => String(node.props?.className ?? "").includes("mc-fast-"))).toHaveLength(0);
    expect(textContent(tree)).not.toMatch(/Accounts/);
  });
});

describe("McRail workflow-first order", () => {
  const projectProps = {
    projects: [
      {
        name: "Atlas",
        folder: "C:\\dev\\Atlas",
        createdAt: "",
        lastActiveAt: "",
      },
    ],
    sessionsByWorkspace: new Map(),
    workspaceState: {
      activeFolder: "C:\\dev\\Atlas",
      openFolders: ["C:\\dev\\Atlas"],
    },
    onSwitchWorkspace: vi.fn(),
    onCloseProject: vi.fn(),
    onDeleteProject: vi.fn(),
    onRefreshProjects: vi.fn(),
    onResumeConversation: vi.fn(),
    activeProject,
  };

  it("runs top to bottom: projects, the error line, the action row, then Apps at the foot", () => {
    const tree = renderRail({
      ...projectProps,
      railError: "Could not open the terminal",
    });
    const kids = railChildren(tree);
    const at = (match: (child: any) => boolean) => kids.findIndex(match);
    const order = [
      at((child) => child.type === ProjectsRail),
      at((child) => child.props?.["data-testid"] === "mc-rail-error"),
      at((child) => child.props?.className === "mc-rail-actions"),
      at((child) => child.props?.className === "mc-apps-group"),
    ];
    // Nothing sits above the projects, and nothing else sits in the rail.
    expect(order).toEqual([0, 1, 2, 3]);
    expect(kids).toHaveLength(4);
    const apps = kids[order[3]!];
    expect(apps.props["aria-label"]).toBe("Apps");
    expect(findNodes(apps, (node) => node.type === "button").map(textOf)).toEqual([
      "Antigravity", "Claude", "Codex", "Cursor", "Grok",
    ]);
  });

  it("leads the action row with + New terminal, which opens the dialog for the active project", () => {
    const onNewTerminal = vi.fn();
    const props = { activeProject, onNewTerminal };
    let tree = renderRail(props);
    const actions = findNode(tree, (node) => node.props?.className === "mc-rail-actions");
    const buttons = findNodes(actions, (node) => node.type === "button").map(textOf);
    expect(buttons[0]).toBe("+ New terminal");
    expect(findNode(tree, (node) => node.type === NewTerminalDialog)).toBeUndefined();

    findNode(tree, (node) => node.props?.["data-testid"] === "mc-new-terminal").props.onClick();
    const body = { nodeType: 1 };
    vi.stubGlobal("document", { body });
    try {
      tree = rerenderRail(props);
    } finally {
      vi.unstubAllGlobals();
    }
    const portal = findNode(tree, (node) => node.containerInfo === body);
    const dialog = findNode(portal, (node) => node.type === NewTerminalDialog);
    expect(dialog.props.project).toBe(activeProject);
    expect(dialog.props.onOpen).toBe(onNewTerminal);

    dialog.props.onClose();
    tree = rerenderRail(props);
    expect(findNode(tree, (node) => node.type === NewTerminalDialog)).toBeUndefined();
  });

  it("offers no + New terminal until a project is showing and a launch handler is wired", () => {
    const shown = (props: Parameters<typeof renderRail>[0]) =>
      !!findNode(renderRail(props), (node) => node.props?.["data-testid"] === "mc-new-terminal");
    expect(shown({ activeProject })).toBe(false);
    expect(shown({ onNewTerminal: vi.fn() })).toBe(false);
    expect(shown({ activeProject, onNewTerminal: vi.fn() })).toBe(true);
  });

  it("Arrange grid calls tidy", () => {
    const onTidy = vi.fn();
    const tidyTree = renderRail({
      onTidy,
      rows: [
        {
          id: "s1",
          harness: "claude",
          folder: "C:\\dev\\Atlas",
          status: "idle",
        },
      ] as any,
    });
    const arrange = findNode(
      tidyTree,
      (node) => node.type === "button" && textOf(node) === "Arrange grid",
    );
    expect(arrange.props.disabled).toBe(false);
    expect(arrange.props.title).toMatch(/grid/i);
    arrange.props.onClick();
    expect(onTidy).toHaveBeenCalledTimes(1);
    expect(
      findNode(tidyTree, (node) => node.type === "button" && textOf(node) === "Tidy"),
    ).toBeUndefined();
  });

  it("empty and error rail states say what to do next", () => {
    const empty = findNode(
      renderRail({ rows: [] }),
      (node) => node.props?.["data-testid"] === "mc-rail-empty",
    );
    expect(textOf(empty)).toBe("No open terminals. Use + New terminal to open one.");

    const failed = findNode(
      renderRail({ railError: "Could not open the terminal" }),
      (node) => node.props?.["data-testid"] === "mc-rail-error",
    );
    expect(textContent(failed)).toBe("Could not open the terminal");
    expect(failed.props.role).toBe("alert");
    expect(findNode(renderRail({}), (node) => node.props?.["data-testid"] === "mc-rail-error")).toBeUndefined();
  });

  it("publishes a fetched profile's stored effort to the launch roster", async () => {
    (globalThis as { window?: EventTarget }).window = new EventTarget();
    const previousDocument = (globalThis as unknown as { document?: unknown }).document;
    (globalThis as unknown as { document: { visibilityState: string; addEventListener: () => void; removeEventListener: () => void } }).document = {
      visibilityState: "visible",
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    resetLaunchRosterForTesting();
    vi.mocked(getProfiles).mockResolvedValue({
      profiles: [{
        id: "codex-low",
        label: "Codex low",
        harness: "codex",
        model: "gpt-6-sol",
        effort: "low",
      }],
    } as never);
    renderRail();
    runEffects();
    await new Promise((resolve) => setTimeout(resolve, 0));
    rerenderRail();
    runEffects();
    expect(getCachedLaunchRoster().profiles).toEqual([
      { id: "codex-low", label: "Codex low", harness: "codex", model: "gpt-6-sol", effort: "low" },
    ]);
    delete (globalThis as { window?: EventTarget }).window;
    (globalThis as unknown as { document?: unknown }).document = previousDocument;
  });
});
