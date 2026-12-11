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
  fleetProject,
} from "./McRail.fixture";
import { describe, it, expect, vi } from "vitest";
import { getProfiles } from "../transport/profiles";
import { resolveSeatLaunch } from "./seatLaunch";
import { resetSeatRosterForTesting } from "./seatPresentation";
import { ProjectsRail } from "./ProjectsRail";
import { NewTerminalDialog } from "./NewTerminalDialog";

describe("McRail keeps only what is used all day", () => {
  it("has no Fleet configuration, no Accounts button and no Fast pills, even with the old props", () => {
    const tree = renderRail({
      fleetProject,
      onSeatEligibilityChange: vi.fn(),
      onOpenAccounts: vi.fn(),
      accountsOpen: true,
    });
    const testIds = findNodes(tree, (node) => typeof node.props?.["data-testid"] === "string")
      .map((node) => node.props["data-testid"]);
    expect(testIds.filter((id: string) => id.startsWith("mc-fleet-config") || id === "rail-accounts-button")).toEqual([]);
    expect(findNodes(tree, (node) => String(node.props?.className ?? "").includes("mc-fast-"))).toHaveLength(0);
    expect(textContent(tree)).not.toMatch(/Fleet configuration|Accounts/);
  });

  it("lists each worker with its name and badges but no switch, grip, Role menu, reorder or reviewer note", () => {
    const onOpenWorker = vi.fn();
    const tree = renderRail({ fleetProject, onOpenWorker, onSeatEligibilityChange: vi.fn() });
    const list = findNode(tree, (node) => node.props?.["aria-label"] === "Workers");
    expect(list.props.className).toBe("mc-fleet-prefs mc-fleet-prefs--plain");
    expect(textOf(findNode(list, (node) => node.props?.className === "mc-fleet-prefs-title"))).toBe("Workers");
    const rows = findNodes(list, (node) => String(node.props?.className ?? "").includes("mc-fleet-prefs-row"));
    expect(rows.map((row) => textOf(findNode(row, (node) => node.props?.className === "mc-fleet-name")))).toEqual([
      "Claude", "Codex", "Grok", "Antigravity",
    ]);
    expect(findNodes(list, (node) => node.type === "input")).toHaveLength(0);
    expect(findNodes(list, (node) => String(node.props?.className ?? "").includes("mc-fleet-grip"))).toHaveLength(0);
    expect(findNodes(list, (node) => node.props?.["aria-haspopup"] === "menu")).toHaveLength(0);
    expect(findNode(list, (node) => node.props?.className === "mc-fleet-reviewer-note")).toBeUndefined();
    expect(findNode(list, (node) => node.props?.className === "mc-fleet-prefs-eyebrow")).toBeUndefined();
    for (const row of rows) {
      expect(row.props.draggable).toBeUndefined();
      expect(row.props.onDragStart).toBeUndefined();
      expect(row.props.onKeyDown).toBeUndefined();
      expect(row.props.tabIndex).toBeUndefined();
    }
  });

  it("a standby worker is dimmed and reads Standby; the others do not", () => {
    const tree = renderRail({ fleetProject, onSeatEligibilityChange: vi.fn() });
    const rows = findNodes(tree, (node) => String(node.props?.className ?? "").includes("mc-fleet-prefs-row"));
    const standbyTags = (row: any) => findNodes(row, (node) => node.props?.className === "mc-fleet-standby-tag");
    const grok = rows[2];
    expect(grok.props.className).toContain(" standby");
    expect(standbyTags(grok).map(textOf)).toEqual(["Standby"]);
    expect(grok.props["aria-label"]).toMatch(/, Standby$/);
    for (const row of [rows[0], rows[1], rows[3]]) {
      expect(standbyTags(row)).toHaveLength(0);
      expect(row.props.className).toContain(" eligible");
    }
  });

  it("a closed worker reopens from the Workers list, by its Reopen button or the row", () => {
    const onOpenWorker = vi.fn();
    // Codex has an open tile; the other three are closed.
    const rows = [{ id: "t1", harness: "codex", folder: "C:\\dev\\Atlas-codex", model: "" }] as any;
    const tree = renderRail({ fleetProject, rows, onOpenWorker });
    const listRows = findNodes(tree, (node) => String(node.props?.className ?? "").includes("mc-fleet-prefs-row"));
    const reopen = (row: any) => findNode(row, (node) => node.props?.className === "mc-fleet-reopen-btn");
    expect(reopen(listRows[1])).toBeUndefined();
    reopen(listRows[0]).props.onClick({ stopPropagation: vi.fn() });
    expect(onOpenWorker).toHaveBeenLastCalledWith(expect.objectContaining({ id: "claude" }));
    listRows[2].props.onClick({ target: { closest: () => null } });
    expect(onOpenWorker).toHaveBeenLastCalledWith(expect.objectContaining({ id: "grok" }));
    listRows[1].props.onClick({ target: { closest: () => null } });
    expect(onOpenWorker).toHaveBeenCalledTimes(2);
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
    fleetProject,
    onSeatEligibilityChange: vi.fn(),
  };

  it("runs top to bottom: projects, Attention, the error line, the action row, Workers, then Apps at the foot", () => {
    const tree = renderRail({
      ...projectProps,
      onFocusAttentionSession: vi.fn(),
      railError: "Could not open Worker 2",
    } as any);
    const kids = railChildren(tree);
    const at = (match: (child: any) => boolean) => kids.findIndex(match);
    const order = [
      at((child) => child.type === ProjectsRail),
      at((child) => child.props?.["data-testid"] === "mc-attention-wrap"),
      at((child) => child.props?.["data-testid"] === "mc-rail-error"),
      at((child) => child.props?.className === "mc-rail-actions"),
      at((child) => child.props?.["aria-label"] === "Workers"),
      at((child) => child.props?.className === "mc-apps-group"),
    ];
    // Nothing sits above the projects: the old sticky + Add worker pin is gone.
    expect(order[0]).toBe(0);
    expect(order.every((index, n) => index >= 0 && (n === 0 || index > order[n - 1]!))).toBe(true);
    const apps = kids[order[5]!];
    expect(apps.props["aria-label"]).toBe("Apps");
    expect(findNodes(apps, (node) => node.type === "button").map(textOf)).toEqual([
      "Antigravity", "Claude", "Codex", "Cursor", "Grok",
    ]);
  });

  it("puts Add worker beside Default fleet under the projects, never clipped or pinned", () => {
    // History: in a 2-column utility cell at height:30px the label clipped, so
    // it became a sticky full-width pin above the projects. It now takes the
    // retired + New agent slot (the same 2-column cell that label fitted in at
    // min-height 34px), and the projects start at the top of the rail.
    const tree = renderRail({
      fleetProject,
      onSeatEligibilityChange: vi.fn(),
    });
    expect(findNode(tree, (node) => node.props?.["data-testid"] === "mc-rail-pin")).toBeUndefined();
    const actions = findNode(tree, (node) => node.props?.className === "mc-rail-actions");
    expect(
      findNode(
        actions,
        (node) => node.type === "button" && textOf(node) === "+ Add worker",
      ),
    ).toBeTruthy();
    expect(findNodes(tree, (node) => node.type === "button" && textOf(node) === "+ Add worker")).toHaveLength(1);
  });

  it("leads the action row with + New terminal, which opens the dialog for the active project", () => {
    const onNewTerminal = vi.fn();
    const props = { fleetProject, onNewTerminal };
    let tree = renderRail(props);
    const actions = findNode(tree, (node) => node.props?.className === "mc-rail-actions");
    const buttons = findNodes(actions, (node) => node.type === "button").map(textOf);
    expect(buttons[0]).toBe("+ New terminal");
    expect(findNode(tree, (node) => node.type === NewTerminalDialog)).toBeUndefined();

    findNode(tree, (node) => node.props?.["data-testid"] === "mc-new-terminal").props.onClick();
    tree = rerenderRail(props);
    const dialog = findNode(tree, (node) => node.type === NewTerminalDialog);
    expect(dialog.props.project).toBe(fleetProject);
    expect(dialog.props.onOpen).toBe(onNewTerminal);

    dialog.props.onClose();
    tree = rerenderRail(props);
    expect(findNode(tree, (node) => node.type === NewTerminalDialog)).toBeUndefined();
  });

  it("offers + New terminal on a project that has no registered folders of its own", () => {
    const tree = renderRail({
      fleetProject: { ...fleetProject, workers: [], seat_eligibility: [] },
      onNewTerminal: vi.fn(),
    });
    expect(findNode(tree, (node) => node.props?.["data-testid"] === "mc-new-terminal")).toBeTruthy();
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

    const noWorkers = renderRail({
      fleetProject: { ...fleetProject, workers: [], seat_eligibility: [] },
      onSeatEligibilityChange: vi.fn(),
    });
    expect(textOf(findNode(noWorkers, (node) => node.props?.["data-testid"] === "mc-fleet-empty"))).toMatch(
      /Add worker/,
    );
  });

  it("renders railNotice and disables Default fleet button with updated label when busy", () => {
    const tree = renderRail({
      railNotice: "Default fleet: creating Worker 2 · Grok (2 of 5)…",
      defaultFleetBusy: true,
    });
    const noticeNode = findNode(tree, (node) => node.props?.["data-testid"] === "mc-rail-notice");
    expect(noticeNode).toBeDefined();
    expect(textContent(noticeNode)).toBe("Default fleet: creating Worker 2 · Grok (2 of 5)…");
    expect(noticeNode.props.className).toContain("mc-rail-error--notice");
    expect(noticeNode.props.role).toBe("status");

    const fleetBtn = findNode(tree, (node) => node.props?.className?.includes("mc-fleet-launch"));
    expect(fleetBtn).toBeDefined();
    expect(fleetBtn.props.disabled).toBe(true);
    expect(textContent(fleetBtn)).toBe("Creating fleet…");
  });

  it("prioritizes railError over railNotice when both are supplied", () => {
    const tree = renderRail({
      railError: "Meridian could not finish creating the default fleet: failed",
      railNotice: "Default fleet: creating Worker 2 · Grok (2 of 5)…",
      defaultFleetBusy: true,
    });
    const errorNode = findNode(tree, (node) => node.props?.["data-testid"] === "mc-rail-error");
    expect(errorNode).toBeDefined();
    expect(textContent(errorNode)).toBe("Meridian could not finish creating the default fleet: failed");
    expect(findNode(tree, (node) => node.props?.["data-testid"] === "mc-rail-notice")).toBeUndefined();
  });

  it("publishes a fetched profile's stored effort into the seat launch", async () => {
    (globalThis as { window?: EventTarget }).window = new EventTarget();
    const previousDocument = (globalThis as unknown as { document?: unknown }).document;
    (globalThis as unknown as { document: { visibilityState: string; addEventListener: () => void; removeEventListener: () => void } }).document = {
      visibilityState: "visible",
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    resetSeatRosterForTesting();
    vi.mocked(getProfiles).mockResolvedValue({
      profiles: [{
        id: "codex-low",
        label: "Codex low",
        harness: "codex",
        model: "gpt-6-sol",
        effort: "low",
      }],
    } as never);
    const worker = {
      id: "atlas-w1",
      folder: "C:\\dev\\Atlas-w1",
      number: 1,
      label: "Worker 1",
      lastProfileId: "codex-low",
      harness: "codex",
      model: "gpt-6-sol",
    };
    const project = {
      name: "Atlas",
      folder: "C:\\dev\\Atlas",
      createdAt: "",
      lastActiveAt: "",
      workers: [worker],
    };
    renderRail({ fleetProject: project as never });
    runEffects();
    await new Promise((resolve) => setTimeout(resolve, 0));
    rerenderRail({ fleetProject: project as never });
    runEffects();
    expect(resolveSeatLaunch(worker, project as never)?.effort).toBe("low");
    delete (globalThis as { window?: EventTarget }).window;
    (globalThis as unknown as { document?: unknown }).document = previousDocument;
  });
});
