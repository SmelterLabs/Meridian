/** McRail: the app launcher buttons, the Fast badge and the action row. Shared setup: McRail.fixture.tsx. */
import {
  invokeMock,
  walk,
  textOf,
  textContent,
  renderRail,
  rerenderRail,
  findNode,
  findNodes,
  fleetProject,
} from "./McRail.fixture";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { WorkerRosterDialog } from "./WorkerRosterDialog";
import { writeFastMode } from "./fastMode";

describe("McRail app launchers", () => {
  beforeEach(() => {
    invokeMock.mockClear();
  });

  it("renders the Apps buttons", () => {
    const labels: string[] = [];
    walk(renderRail(), (node) => {
      if (node.type === "button") labels.push(textOf(node));
    });

    expect(labels).toContain("Antigravity");
    expect(labels).toContain("Claude");
    expect(labels).toContain("Codex");
    expect(labels).toContain("Cursor");
  });

  it("keeps worker management and eligibility available on a protected coding project", () => {
    const props = {
      fleetProject: { ...fleetProject, key: "meridian", name: "Meridian", permanent: true },
      onRefreshProjects: vi.fn(),
      onSeatEligibilityChange: vi.fn(),
    };
    let tree = renderRail(props);
    expect(findNodes(tree, (node) => node.props?.className?.includes("mc-fleet-prefs-row"))).toHaveLength(4);
    const add = findNode(tree, (node) => node.props?.["data-testid"] === "mc-add-worker");
    expect(add).toBeTruthy();
    add.props.onClick();
    tree = rerenderRail(props);
    expect(findNode(tree, (node) => node.type === WorkerRosterDialog)?.props.project).toBe(props.fleetProject);
  });

  it("offers a project-scoped + Add worker action", () => {
    const tree = renderRail({
      fleetProject,
      onRefreshProjects: vi.fn(),
    });
    const addWorker = findNode(
      tree,
      (node) => node.type === "button" && textOf(node) === "+ Add worker",
    );

    expect(addWorker).toBeTruthy();
    expect(addWorker.props.title).toMatch(/worker seat/i);
  });

  it("opens a worker roster dialog from the maintained harness registry without cmd", () => {
    const props = {
      fleetProject,
      onRefreshProjects: vi.fn(),
    };
    let tree = renderRail(props);
    const addWorker = findNode(
      tree,
      (node) => node.type === "button" && textOf(node) === "+ Add worker",
    );
    addWorker.props.onClick();

    tree = rerenderRail(props);
    const dialogElement = findNode(
      tree,
      (node) => node.type === WorkerRosterDialog,
    );
    expect(dialogElement).toBeTruthy();
    const dialog = WorkerRosterDialog(dialogElement.props);
    expect(
      findNode(
        dialog,
        (node) => node.type === "select" && node.props?.name === "worker-harness",
      ),
    ).toBeUndefined();
    expect(
      findNode(
        dialog,
        (node) => node.type === "button" && textContent(dialogElement) === "Add worker" || textContent(node) === "Add worker",
      ),
    ).toBeTruthy();
  });

  it("titles the default fleet button", () => {
    const tree = renderRail();
    expect(
      findNode(
        tree,
        (node) => node.type === "button" && node.props?.title === "Create the default seats (one per default-fleet profile) and open every eligible seat",
      ),
    ).toBeTruthy();
    expect(textContent(tree)).toContain("Default fleet");
  });

  it("shows a Fast badge on a seat row only while that harness has Fast armed, as soon as writeFastMode changes it", () => {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => {
        values.delete(key);
      },
    });
    try {
      const fleetOpts = {
        fleetProject,
        onSeatEligibilityChange: vi.fn(),
      };

      // Disarmed: no Fast badges on any seat.
      let tree = renderRail(fleetOpts);
      expect(
        findNodes(tree, (node) => String(node.props?.className ?? "").includes("mc-rail-fast-badge")),
      ).toHaveLength(0);

      // Arm Claude Fast (the settings window writes it) — badge appears on Claude's seat only.
      writeFastMode("claude", true);
      tree = rerenderRail(fleetOpts);

      const badges = findNodes(
        tree,
        (node) => String(node.props?.className ?? "").includes("mc-rail-fast-badge"),
      );
      expect(badges).toHaveLength(1);
      expect(String(badges[0].props.className)).toContain("mc-rail-fast-badge--claude");
      expect(textOf(badges[0])).toBe("Fast");

      const claudeRow = findNodes(
        tree,
        (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
      )[0];
      expect(
        findNode(claudeRow, (n) => String(n.props?.className ?? "").includes("mc-rail-fast-badge")),
      ).toBeTruthy();

      // Arm Codex too — both capable seats show a badge; Grok/Antigravity never do.
      writeFastMode("codex", true);
      tree = rerenderRail(fleetOpts);

      const both = findNodes(
        tree,
        (node) => String(node.props?.className ?? "").includes("mc-rail-fast-badge"),
      );
      expect(both).toHaveLength(2);
      expect(both.map((b) => String(b.props.className)).sort()).toEqual([
        "mc-rail-fast-badge mc-rail-fast-badge--claude",
        "mc-rail-fast-badge mc-rail-fast-badge--codex",
      ].sort());

      // Disarm Claude — its badge drops; Codex stays.
      writeFastMode("claude", false);
      tree = rerenderRail(fleetOpts);

      const afterDisarm = findNodes(
        tree,
        (node) => String(node.props?.className ?? "").includes("mc-rail-fast-badge"),
      );
      expect(afterDisarm).toHaveLength(1);
      expect(String(afterDisarm[0].props.className)).toContain("mc-rail-fast-badge--codex");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("lays out + Add worker, Default fleet and Arrange grid in one action row", () => {
    const tree = renderRail({ fleetProject });
    const actions = findNode(tree, (node) => node.props?.className === "mc-rail-actions");
    const actionClasses = (actions.props.children ?? [])
      .filter(Boolean)
      .map((child: any) => child.props?.className);

    expect(actionClasses).toEqual([
      "mc-new mc-add-worker",
      "mc-new mc-fleet-launch",
      "mc-tidy",
    ]);
    // A project without worker seats has nothing to add: Default fleet and Arrange grid remain.
    const bare = findNode(renderRail({}), (node) => node.props?.className === "mc-rail-actions");
    expect((bare.props.children ?? []).filter(Boolean).map((child: any) => child.props?.className)).toEqual([
      "mc-new mc-fleet-launch",
      "mc-tidy",
    ]);
  });

  it("launches each external app by id", () => {
    const buttons: Record<string, any> = {};
    walk(renderRail(), (node) => {
      if (node.type === "button") {
        const label = textOf(node);
        if (["Antigravity", "Claude", "Codex", "Cursor", "Grok"].includes(label)) {
          buttons[label] = node;
        }
      }
    });

    buttons.Antigravity.props.onClick();
    buttons.Claude.props.onClick();
    buttons.Codex.props.onClick();
    buttons.Cursor.props.onClick();
    buttons.Grok.props.onClick();

    expect(invokeMock).toHaveBeenNthCalledWith(1, "open_external_app", { app: "antigravity" });
    expect(invokeMock).toHaveBeenNthCalledWith(2, "open_external_app", { app: "claude" });
    expect(invokeMock).toHaveBeenNthCalledWith(3, "open_external_app", { app: "codex" });
    expect(invokeMock).toHaveBeenNthCalledWith(4, "open_external_app", { app: "cursor" });
    expect(invokeMock).toHaveBeenNthCalledWith(5, "open_external_app", { app: "grok" });
  });

  it("does not render Kill All, a destroyed banner, or a mass-stop control on the rail", () => {
    for (const tree of [renderRail({})]) {
      const labels = findNodes(tree, (node) => node.type === "button").map((node) =>
        textOf(node),
      );
      expect(labels.some((label) => /kill all/i.test(label))).toBe(false);
      expect(labels.some((label) => /terminals destroyed/i.test(label))).toBe(false);
      expect(labels.some((label) => /kill anyway/i.test(label))).toBe(false);
      expect(labels.some((label) => /stop all|destroy all|kill everything/i.test(label))).toBe(
        false,
      );
      expect(textContent(tree)).not.toMatch(/Kill All/i);
      expect(textContent(tree)).not.toMatch(/Terminals Destroyed/i);
      expect(textContent(tree)).not.toMatch(/This kills ALL terminals/i);
      expect(
        findNode(tree, (node) =>
          String(node.props?.className ?? "").split(/\s+/).includes("mc-kill-btn"),
        ),
      ).toBeUndefined();
      expect(
        findNode(tree, (node) =>
          String(node.props?.className ?? "").split(/\s+/).includes("mc-kill-notice"),
        ),
      ).toBeUndefined();
      expect(
        findNode(
          tree,
          (node) =>
            node.props?.role === "dialog" &&
            /kills ALL terminals|Restart the terminal daemon/i.test(textContent(node)),
        ),
      ).toBeUndefined();
    }

    expect(invokeMock).not.toHaveBeenCalledWith("daemon_shutdown", expect.anything());
  });
});
