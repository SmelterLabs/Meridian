/** The reorder helper, the rail's Add worker state, and the full eligibility list with its controls
 *  (order, standby and drag-reorder). Shared setup: McRail.fixture.tsx. */
import {
  walk,
  textOf,
  renderRail,
  rerenderRail,
  renderList,
  rerenderList,
  findNode,
  findNodes,
  fleetProject,
  seatList,
} from "./McRail.fixture";
import { describe, it, expect, vi } from "vitest";
import { reorderFleetHarness } from "./WorkerEligibility";

describe("McRail worker eligibility", () => {
  it("reorders a worker on exact before and after edges without mutating the input", () => {
    const order = ["claude", "codex", "grok", "antigravity"];
    expect(reorderFleetHarness(order, "grok", "claude", "before")).toEqual([
      "grok",
      "claude",
      "codex",
      "antigravity",
    ]);
    expect(reorderFleetHarness(order, "claude", "grok", "after")).toEqual([
      "codex",
      "grok",
      "claude",
      "antigravity",
    ]);
    expect(order).toEqual(["claude", "codex", "grok", "antigravity"]);
  });

  it("exposes the Add worker dialog state to assistive technology", () => {
    const props = { fleetProject, onRefreshProjects: vi.fn() };
    const find = (tree: any) =>
      findNode(tree, (node) => node.type === "button" && textOf(node) === "+ Add worker");
    const closed = find(renderRail(props));
    expect(closed.props["aria-expanded"]).toBe(false);
    closed.props.onClick();
    expect(find(rerenderRail(props)).props["aria-expanded"]).toBe(true);
    // The retired free-terminal launcher is gone from the rail.
    expect(
      findNode(renderRail(props), (node) => node.type === "button" && textOf(node) === "+ New agent"),
    ).toBeUndefined();
  });
});

// The full list with its controls is the settings window's; it renders WorkerEligibility directly.
describe("WorkerEligibility with its controls", () => {
  it("renders title-cased workers in fleet priority order, with no rank badges", () => {
    const tree = renderList({
      fleetProject,
      onSeatEligibilityChange: vi.fn(),
    });
    const rows = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    );

    expect(rows.map((row) => textOf(findNode(row, (node) => node.props?.className === "mc-fleet-name"))))
      .toEqual(["Claude", "Codex", "Grok", "Antigravity"]);
    // Row ORDER communicates priority — the 01/02/03/04 circles are gone.
    expect(findNodes(tree, (node) => node.props?.className === "mc-fleet-rank")).toHaveLength(0);
  });

  it("shows no Eligible / Standby caption and no hint paragraph", () => {
    const tree = renderList({
      fleetProject,
      onSeatEligibilityChange: vi.fn(),
    });

    // The toggle already shows the state; the caption was pure duplication.
    expect(findNodes(tree, (node) => node.props?.className === "mc-fleet-state")).toHaveLength(0);
    const header = findNode(tree, (node) => node.props?.className === "mc-fleet-prefs-header");
    expect(findNodes(header, (node) => node.type === "p")).toHaveLength(0);
    // No stray rendered copy of the retired hint anywhere in the rail.
    const allText: string[] = [];
    walk(tree, (node) => {
      const children = node.props?.children;
      if (typeof children === "string") allText.push(children);
    });
    expect(allText.join(" ")).not.toMatch(/Order controls who gets work first/);
    // But the headings the maintainer kept are still there.
    expect(allText).toContain("Default fleet order");
    expect(allText).toContain("Worker eligibility");
  });

  it("keeps every eligibility tooltip and accessible name after the declutter", () => {
    const tree = renderList({
      fleetProject,
      onSeatEligibilityChange: vi.fn(),
    });
    const toggles = findNodes(
      tree,
      (node) => node.type === "input" && node.props?.type === "checkbox",
    );

    expect(toggles.map((node) => node.props.title)).toEqual([
      "Spawns with ⚡ Fleet and receives dispatched work (slices)",
      "Spawns with ⚡ Fleet and receives dispatched work (slices)",
      "Not spawned by ⚡ Fleet, and receives no dispatched work",
      "Spawns with ⚡ Fleet and receives dispatched work (slices)",
    ]);
    expect(toggles.map((node) => node.props["aria-label"])).toEqual([
      "Claude: eligible for dispatch",
      "Codex: eligible for dispatch",
      "Grok: standby; not spawned by Fleet",
      "Antigravity: eligible for dispatch",
    ]);
    // The wrapping label carries the same tooltip for mouse users — one per
    // toggle: standby + review only on every row.
    expect(
      findNodes(
        tree,
        (node) =>
          typeof node.props?.className === "string" &&
          node.props.className.includes("mc-fleet-switch-label"),
      ).map((node) => node.props.title),
    ).toHaveLength(4);
  });

  it("makes every full worker card draggable with a quiet grip and no arrow buttons", () => {
    const tree = renderList({
      fleetProject,
      onSeatEligibilityChange: vi.fn(),
    });
    const rows = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    );

    expect(rows).toHaveLength(4);
    expect(rows.every((row) => row.props.draggable === true)).toBe(true);
    const grips = rows.map(
      (row) => findNode(row, (node) => node.props?.className === "mc-fleet-grip"),
    );
    expect(grips).toHaveLength(4);
    expect(grips.every(Boolean)).toBe(true);
    expect(
      findNodes(
        tree,
        (node) =>
          node.type === "button" &&
          (node.props?.["aria-label"]?.includes("earlier") ||
            node.props?.["aria-label"]?.includes("later")),
      ),
    ).toHaveLength(0);
  });

  it("toggles eligibility without changing the priority order", () => {
    const onSeatEligibilityChange = vi.fn();
    const tree = renderList({ fleetProject, onSeatEligibilityChange });
    const codexToggle = findNode(
      tree,
      (node) => node.type === "input" && node.props?.["aria-label"] === "Codex: eligible for dispatch",
    );

    codexToggle.props.onChange();

    expect(onSeatEligibilityChange).toHaveBeenCalledWith(seatList(["claude", "codex", "grok", "antigravity"], ["grok", "codex"]));
  });

  it("drops before and after with exact persisted order while preserving the disabled set", () => {
    const onSeatEligibilityChange = vi.fn();
    let tree = renderList({ fleetProject, onSeatEligibilityChange });
    let rows = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    );

    rows[2].props.onDragStart({
      dataTransfer: {
        effectAllowed: "",
        setData: vi.fn(),
      },
    });
    tree = rerenderList({ fleetProject, onSeatEligibilityChange });
    rows = findNodes(tree, (node) => node.props?.className?.includes("mc-fleet-prefs-row"));
    rows[0].props.onDragOver({
      preventDefault: vi.fn(),
      clientY: 11,
      currentTarget: {
        getBoundingClientRect: () => ({ top: 10, height: 40 }),
      },
      dataTransfer: { dropEffect: "" },
    });
    tree = rerenderList({ fleetProject, onSeatEligibilityChange });
    rows = findNodes(tree, (node) => node.props?.className?.includes("mc-fleet-prefs-row"));
    rows[0].props.onDrop({
      preventDefault: vi.fn(),
      clientY: 11,
      currentTarget: {
        getBoundingClientRect: () => ({ top: 10, height: 40 }),
      },
      dataTransfer: { getData: () => "grok" },
    });

    expect(onSeatEligibilityChange).toHaveBeenCalledWith(seatList(["grok", "claude", "codex", "antigravity"], ["grok"]));

    onSeatEligibilityChange.mockClear();
    tree = renderList({ fleetProject, onSeatEligibilityChange });
    rows = findNodes(tree, (node) => node.props?.className?.includes("mc-fleet-prefs-row"));
    rows[0].props.onDragStart({
      dataTransfer: {
        effectAllowed: "",
        setData: vi.fn(),
      },
    });
    tree = rerenderList({ fleetProject, onSeatEligibilityChange });
    rows = findNodes(tree, (node) => node.props?.className?.includes("mc-fleet-prefs-row"));
    rows[2].props.onDragOver({
      preventDefault: vi.fn(),
      clientY: 49,
      currentTarget: {
        getBoundingClientRect: () => ({ top: 10, height: 40 }),
      },
      dataTransfer: { dropEffect: "" },
    });
    tree = rerenderList({ fleetProject, onSeatEligibilityChange });
    rows = findNodes(tree, (node) => node.props?.className?.includes("mc-fleet-prefs-row"));
    rows[2].props.onDrop({
      preventDefault: vi.fn(),
      clientY: 49,
      currentTarget: {
        getBoundingClientRect: () => ({ top: 10, height: 40 }),
      },
      dataTransfer: { getData: () => "claude" },
    });

    expect(onSeatEligibilityChange).toHaveBeenCalledWith(seatList(["codex", "grok", "claude", "antigravity"], ["grok"]));
  });

  it("reorders on a drop that fires before any rerender commits drag state", () => {
    // No rerender between onDragStart and onDrop: the handler must read the
    // synchronous drag ref, not the not-yet-committed `draggedHarness` state.
    const onSeatEligibilityChange = vi.fn();
    const tree = renderList({ fleetProject, onSeatEligibilityChange });
    const rows = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    );

    rows[2].props.onDragStart({
      target: { closest: () => null },
      preventDefault: vi.fn(),
      dataTransfer: { effectAllowed: "", setData: vi.fn() },
    });
    // Straight to drop on the first card, top half → "before".
    rows[0].props.onDrop({
      preventDefault: vi.fn(),
      clientY: 11,
      currentTarget: { getBoundingClientRect: () => ({ top: 10, height: 40 }) },
      dataTransfer: { getData: () => "" },
    });

    expect(onSeatEligibilityChange).toHaveBeenCalledWith(seatList(["grok", "claude", "codex", "antigravity"], ["grok"]));
  });

  it("shows the reordered list immediately while persistence is still pending", () => {
    // A persist that never settles — the optimistic order must render right away.
    const onSeatEligibilityChange = vi.fn(() => new Promise<void>(() => {}));
    let tree = renderList({ fleetProject, onSeatEligibilityChange });
    let rows = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    );

    rows[2].props.onDragStart({
      target: { closest: () => null },
      preventDefault: vi.fn(),
      dataTransfer: { effectAllowed: "", setData: vi.fn() },
    });
    rows[0].props.onDrop({
      preventDefault: vi.fn(),
      clientY: 11,
      currentTarget: { getBoundingClientRect: () => ({ top: 10, height: 40 }) },
      dataTransfer: { getData: () => "grok" },
    });

    // fleetProject prop still holds the OLD order; the rail shows the new one.
    tree = rerenderList({ fleetProject, onSeatEligibilityChange });
    rows = findNodes(tree, (node) => node.props?.className?.includes("mc-fleet-prefs-row"));
    expect(
      rows.map((row) => textOf(findNode(row, (n) => n.props?.className === "mc-fleet-name"))),
    ).toEqual(["Grok", "Claude", "Codex", "Antigravity"]);
  });

  it("chains a rapid second reorder from the optimistic order instead of stale props", () => {
    const onSeatEligibilityChange = vi.fn(() => new Promise<void>(() => {}));
    let tree = renderList({ fleetProject, onSeatEligibilityChange });
    let rows = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    );

    // First: Grok before Claude.
    rows[2].props.onDragStart({
      target: { closest: () => null },
      dataTransfer: { effectAllowed: "", setData: vi.fn() },
    });
    rows[0].props.onDrop({
      preventDefault: vi.fn(),
      clientY: 11,
      currentTarget: { getBoundingClientRect: () => ({ top: 10, height: 40 }) },
      dataTransfer: { getData: () => "grok" },
    });

    tree = rerenderList({ fleetProject, onSeatEligibilityChange });
    rows = findNodes(tree, (node) => node.props?.className?.includes("mc-fleet-prefs-row"));
    expect(
      rows.map((row) => textOf(findNode(row, (n) => n.props?.className === "mc-fleet-name"))),
    ).toEqual(["Grok", "Claude", "Codex", "Antigravity"]);

    // Second: Codex before Grok. Against stale props this is an unchanged move
    // and gets dropped; against the displayed order it becomes the latest intent.
    rows[2].props.onDragStart({
      target: { closest: () => null },
      dataTransfer: { effectAllowed: "", setData: vi.fn() },
    });
    rows[0].props.onDrop({
      preventDefault: vi.fn(),
      clientY: 11,
      currentTarget: { getBoundingClientRect: () => ({ top: 10, height: 40 }) },
      dataTransfer: { getData: () => "codex" },
    });

    expect(onSeatEligibilityChange).toHaveBeenNthCalledWith(1, seatList(["grok", "claude", "codex", "antigravity"], ["grok"]));
    expect(onSeatEligibilityChange).toHaveBeenNthCalledWith(2, seatList(["codex", "grok", "claude", "antigravity"], ["grok"]));
  });

  it("snaps the optimistic order back to the prop when the persist rejects", async () => {
    let rejectPersist: (reason?: unknown) => void = () => {};
    const onSeatEligibilityChange = vi.fn(
      () => new Promise<void>((_, reject) => (rejectPersist = reject)),
    );
    let tree = renderList({ fleetProject, onSeatEligibilityChange });
    let rows = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    );

    rows[2].props.onDragStart({
      target: { closest: () => null },
      preventDefault: vi.fn(),
      dataTransfer: { effectAllowed: "", setData: vi.fn() },
    });
    rows[0].props.onDrop({
      preventDefault: vi.fn(),
      clientY: 11,
      currentTarget: { getBoundingClientRect: () => ({ top: 10, height: 40 }) },
      dataTransfer: { getData: () => "grok" },
    });

    // Optimistic order is showing...
    tree = rerenderList({ fleetProject, onSeatEligibilityChange });
    rows = findNodes(tree, (node) => node.props?.className?.includes("mc-fleet-prefs-row"));
    expect(
      rows.map((row) => textOf(findNode(row, (n) => n.props?.className === "mc-fleet-name"))),
    ).toEqual(["Grok", "Claude", "Codex", "Antigravity"]);

    // ...the persist fails, so the rail reverts to the prop's untouched order.
    rejectPersist(new Error("nope"));
    await Promise.resolve();
    await Promise.resolve();

    tree = rerenderList({ fleetProject, onSeatEligibilityChange });
    rows = findNodes(tree, (node) => node.props?.className?.includes("mc-fleet-prefs-row"));
    expect(
      rows.map((row) => textOf(findNode(row, (n) => n.props?.className === "mc-fleet-name"))),
    ).toEqual(["Claude", "Codex", "Grok", "Antigravity"]);
  });

  it("does not persist a self drop or an unchanged adjacent drop", () => {
    const onSeatEligibilityChange = vi.fn();
    let tree = renderList({ fleetProject, onSeatEligibilityChange });
    let rows = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    );

    rows[1].props.onDragStart({
      dataTransfer: { effectAllowed: "", setData: vi.fn() },
    });
    tree = rerenderList({ fleetProject, onSeatEligibilityChange });
    rows = findNodes(tree, (node) => node.props?.className?.includes("mc-fleet-prefs-row"));
    rows[1].props.onDrop({
      preventDefault: vi.fn(),
      clientY: 10,
      currentTarget: {
        getBoundingClientRect: () => ({ top: 0, height: 40 }),
      },
      dataTransfer: { getData: () => "codex" },
    });
    expect(onSeatEligibilityChange).not.toHaveBeenCalled();

    rows[0].props.onDragOver({
      preventDefault: vi.fn(),
      clientY: 39,
      currentTarget: {
        getBoundingClientRect: () => ({ top: 0, height: 40 }),
      },
      dataTransfer: { dropEffect: "" },
    });
    tree = rerenderList({ fleetProject, onSeatEligibilityChange });
    rows = findNodes(tree, (node) => node.props?.className?.includes("mc-fleet-prefs-row"));
    rows[0].props.onDrop({
      preventDefault: vi.fn(),
      clientY: 39,
      currentTarget: {
        getBoundingClientRect: () => ({ top: 0, height: 40 }),
      },
      dataTransfer: { getData: () => "codex" },
    });

    expect(onSeatEligibilityChange).not.toHaveBeenCalled();
  });

  it("uses the drop coordinates when the pointer crosses the midpoint after dragOver", () => {
    const onSeatEligibilityChange = vi.fn();
    let tree = renderList({ fleetProject, onSeatEligibilityChange });
    let rows = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    );

    rows[0].props.onDragStart({
      target: { closest: () => null },
      preventDefault: vi.fn(),
      dataTransfer: { effectAllowed: "", setData: vi.fn() },
    });
    tree = rerenderList({ fleetProject, onSeatEligibilityChange });
    rows = findNodes(tree, (node) => node.props?.className?.includes("mc-fleet-prefs-row"));
    rows[2].props.onDragOver({
      preventDefault: vi.fn(),
      clientY: 11,
      currentTarget: {
        getBoundingClientRect: () => ({ top: 10, height: 40 }),
      },
      dataTransfer: { dropEffect: "" },
    });
    tree = rerenderList({ fleetProject, onSeatEligibilityChange });
    rows = findNodes(tree, (node) => node.props?.className?.includes("mc-fleet-prefs-row"));
    rows[2].props.onDrop({
      preventDefault: vi.fn(),
      clientY: 49,
      currentTarget: {
        getBoundingClientRect: () => ({ top: 10, height: 40 }),
      },
      dataTransfer: { getData: () => "claude" },
    });

    expect(onSeatEligibilityChange).toHaveBeenCalledWith(seatList(["codex", "grok", "claude", "antigravity"], ["grok"]));
  });

  it("refuses a card drag that originates from the eligibility switch", () => {
    const tree = renderList({
      fleetProject,
      onSeatEligibilityChange: vi.fn(),
    });
    const row = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    )[0];
    const preventDefault = vi.fn();
    const setData = vi.fn();

    row.props.onDragStart({
      target: {
        closest: (selector: string) =>
          selector === ".mc-fleet-switch-label" ? {} : null,
      },
      preventDefault,
      dataTransfer: { effectAllowed: "", setData },
    });

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(setData).not.toHaveBeenCalled();
  });

  it("reorders from the keyboard through the same persistence path", () => {
    const onSeatEligibilityChange = vi.fn();
    const tree = renderList({ fleetProject, onSeatEligibilityChange });
    const rows = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    );
    const preventDefault = vi.fn();

    const rowTarget = {};
    rows[2].props.onKeyDown({
      key: "ArrowUp",
      ctrlKey: true,
      shiftKey: true,
      altKey: false,
      target: rowTarget,
      currentTarget: rowTarget,
      preventDefault,
    });

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onSeatEligibilityChange).toHaveBeenCalledWith(seatList(["claude", "grok", "codex", "antigravity"], ["grok"]));
  });

  it("ignores a reorder shortcut bubbled from the eligibility switch", () => {
    const onSeatEligibilityChange = vi.fn();
    const tree = renderList({ fleetProject, onSeatEligibilityChange });
    const row = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    )[2];
    const preventDefault = vi.fn();

    row.props.onKeyDown({
      key: "ArrowUp",
      ctrlKey: true,
      shiftKey: true,
      altKey: false,
      target: {},
      currentTarget: {},
      preventDefault,
    });

    expect(preventDefault).not.toHaveBeenCalled();
    expect(onSeatEligibilityChange).not.toHaveBeenCalled();
  });

  it("gives every toggle and draggable card a meaningful accessible label", () => {
    const tree = renderList({
      fleetProject,
      onSeatEligibilityChange: vi.fn(),
    });
    const toggles = findNodes(tree, (node) => node.type === "input" && node.props?.type === "checkbox");
    const draggableRows = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    );

    expect(toggles.map((node) => node.props["aria-label"])).toEqual([
      "Claude: eligible for dispatch",
      "Codex: eligible for dispatch",
      "Grok: standby; not spawned by Fleet",
      "Antigravity: eligible for dispatch",
    ]);
    expect(draggableRows.every((node) => node.props.tabIndex === 0)).toBe(true);
    // The row's name is "Worker N · harness · account" (the maintainer, 2026-09-23);
    // a legacy harness-keyed row without a seat number names its harness once,
    // and claude/codex carry their (default) account even before the store loads.
    expect(draggableRows.map((node) => node.props["aria-label"])).toEqual([
      "Claude · Personal, priority 1 of 4, Eligible. Drag to reorder, or press Control Shift Arrow Up or Arrow Down.",
      "Codex · Personal, priority 2 of 4, Eligible. Drag to reorder, or press Control Shift Arrow Up or Arrow Down.",
      "Grok, priority 3 of 4, Standby. Drag to reorder, or press Control Shift Arrow Up or Arrow Down.",
      "Antigravity, priority 4 of 4, Eligible. Drag to reorder, or press Control Shift Arrow Up or Arrow Down.",
    ]);
    expect(draggableRows.map((node) => node.props.title)).toEqual(["Claude · Personal", "Codex · Personal", "Grok", "Antigravity"]);
  });

});
