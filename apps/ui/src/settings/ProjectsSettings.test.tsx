import type { ComponentProps, ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { Project } from "../mc/projectModel";

const hooks = vi.hoisted(() => ({
  cursor: 0,
  states: [] as unknown[],
  refs: [] as { current: unknown }[],
  refCursor: 0,
  call: vi.fn().mockResolvedValue([]),
}));

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = hooks.cursor++;
    if (index >= hooks.states.length) hooks.states[index] = typeof initial === "function" ? initial() : initial;
    return [hooks.states[index], (value: unknown) => {
      hooks.states[index] = typeof value === "function" ? value(hooks.states[index]) : value;
    }];
  },
  useRef: (value: unknown) => hooks.refs[hooks.refCursor++] ?? (hooks.refs[hooks.refCursor - 1] = { current: value }),
  useEffect: () => undefined,
  useMemo: (factory: () => unknown) => factory(),
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}));
vi.mock("../transport", () => ({ getTransport: () => ({ call: hooks.call }) }));

import { WorkerEligibility, resetPendingOrdersForTesting } from "../mc/WorkerEligibility";
import { ProjectsSettings } from "./ProjectsSettings";

const atlas = { name: "Atlas", folder: "C:\\dev\\Atlas", order: 0, createdAt: "", lastActiveAt: "" } satisfies Project;
const bolt = {
  name: "Bolt", folder: "C:\\dev\\Bolt", order: 1, createdAt: "", lastActiveAt: "",
  workers: [{ id: "bolt-w1", label: "Bolt worker", folder: "C:\\dev\\Bolt-w1", harness: "codex" }],
} satisfies Project;

function all(tree: ReactNode, predicate: (node: any) => boolean): any[] {
  if (Array.isArray(tree)) return tree.flatMap((child) => all(child, predicate));
  if (!tree || typeof tree !== "object" || !("props" in tree)) return [];
  return [...(predicate(tree) ? [tree] : []), ...all((tree.props as { children?: ReactNode }).children, predicate)];
}

function fixture() {
  const boltTile = { id: "bolt-tile", folder: bolt.workers[0]!.folder, harness: "codex", status: "live" as const };
  const props: ComponentProps<typeof ProjectsSettings> = {
    projects: [bolt, atlas],
    activeFolder: atlas.folder,
    sessionsByWorkspace: new Map([["c:\\dev\\bolt", [boltTile]]]),
    onRefreshProjects: vi.fn(),
    onCloseProject: vi.fn(),
    onDeleteProject: vi.fn(),
    onSaveEligibility: vi.fn().mockResolvedValue(undefined),
    onOpenWorker: vi.fn(),
    onWorkerRemoved: vi.fn(),
    onSeatAccountChange: vi.fn(),
  };
  function render() {
    hooks.cursor = hooks.refCursor = 0;
    const tree = ProjectsSettings(props);
    return {
      tree,
      rows: all(tree, (node) => node.props.className === "settings-project-row"),
      picks: all(tree, (node) => node.props.className === "settings-project-pick"),
      workers: all(tree, (node) => node.type === WorkerEligibility)[0],
      button: (name: string) => all(tree, (node) => node.type === "button" &&
        (node.props["aria-label"] === name || node.props.children === name))[0],
    };
  }
  return { render, props, boltTile };
}

beforeEach(() => {
  hooks.states = [];
  hooks.refs = [];
  hooks.call.mockClear();
  resetPendingOrdersForTesting();
});

it("lists projects in rail order and scopes inactive workers and standby saves to the picked project", () => {
  const { render, props, boltTile } = fixture();
  const first = render();
  expect(first.picks.map((node) => node.props.children[0].props.children)).toEqual(["Atlas", "Bolt"]);
  expect(first.workers.props.project).toBe(atlas);
  expect(first.workers.props.onOpenWorker).toBe(props.onOpenWorker);
  first.picks[1].props.onClick();

  const picked = render();
  expect(picked.workers.props.project).toBe(bolt);
  expect(picked.workers.props.rows).toEqual([boltTile]);
  expect(picked.workers.props.onOpenWorker).toBeUndefined();
  const eligibility = WorkerEligibility(picked.workers.props);
  const standby = all(eligibility, (node) => node.props.className === "mc-fleet-switch-input")[0];
  expect(standby.props.checked).toBe(true);
  standby.props.onChange();
  expect(props.onSaveEligibility).toHaveBeenCalledExactlyOnceWith(bolt.folder, [
    expect.objectContaining({ id: "bolt-w1", standby: true }),
  ]);
  expect(props.onOpenWorker).not.toHaveBeenCalled();
  expect(props.activeFolder).toBe(atlas.folder);
});

it("explains registry read failures and hides the Add control", () => {
  const { render, props } = fixture();
  render().button("Add project").props.onClick();
  props.loadError = "not found";
  const failed = render();
  const alert = all(failed.tree, (node) => node.props.role === "alert")[0];
  expect(alert.props.children[0].trim()).toBe("The project list could not be read.");
  expect(all(alert, (node) => node.type === "span")[0].props.children).toBe("not found");
  expect(failed.button("Add project")).toBeUndefined();
  expect(failed.button("Create new")).toBeUndefined();
});

it("reserves a pin slot for every project, including protected projects", () => {
  const { render, props } = fixture();
  props.projects = [{ ...atlas, permanent: true }, bolt];
  const slots = render().rows.map((row) => all(row, (node) => node.props.className === "settings-project-pin-slot"));
  expect(slots.map((row) => row.length)).toEqual([1, 1]);
  expect(slots[0]![0].props.children).toBe(false);
  expect(slots[1]![0].props.children.props.project).toBe(bolt);
});

it("uses the rail's registry commands for drag reorder and pin", async () => {
  const { render } = fixture();
  const [first, second] = render().rows;
  const event = { dataTransfer: { setData: vi.fn() }, preventDefault: vi.fn() };
  second.props.onDragStart(event);
  first.props.onDrop(event);
  await vi.waitFor(() => expect(hooks.call).toHaveBeenCalledWith("projects_set_order", { order: [bolt.folder, atlas.folder] }));
  all(render().tree, (node) => node.props.project?.folder === atlas.folder && node.props.onToggle)[0].props.onToggle();
  await vi.waitFor(() => expect(hooks.call).toHaveBeenCalledWith("projects_set_pinned", { folder: atlas.folder, pinned: true }));
});

it("closes directly and asks for confirmation before deleting the picked project", () => {
  const { render, props } = fixture();
  render().picks[1].props.onClick();
  render().button("Close project").props.onClick();
  expect(props.onCloseProject).toHaveBeenCalledExactlyOnceWith(bolt.folder);
  render().button("Delete project…").props.onClick();
  expect(props.onDeleteProject).not.toHaveBeenCalled();
  // The shared confirmation component is mounted inline under the project page.
  const confirmation = all(render().tree, (node) => node.type?.name === "ProjectDeleteConfirmation")[0];
  const dialog = confirmation.type(confirmation.props);
  expect(dialog.props["aria-label"]).toBe("Delete Bolt");
  all(dialog, (node) => node.props.children === "Delete permanently")[0].props.onClick({ stopPropagation() {} });
  expect(props.onDeleteProject).toHaveBeenCalledExactlyOnceWith(bolt.folder);
});
