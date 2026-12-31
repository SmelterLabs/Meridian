import type { ComponentProps, ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { Project } from "../mc/projectModel";
import { PROJECTS_CHANGED_EVENT } from "../mc/workspaceStorage";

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

import { ConfirmDialog } from "../components/ConfirmDialog";
import { ProjectsSettings } from "./ProjectsSettings";
import { ProjectDefaults } from "./ProjectDefaults";
import { openProjectAutomation, settingsStoreForTests } from "./settingsStore";

const arbor = { name: "Arbor", folder: "C:\\dev\\Arbor", order: 0, createdAt: "", lastActiveAt: "" } satisfies Project;
const bolt = { name: "Bolt", folder: "C:\\dev\\Bolt", order: 1, createdAt: "", lastActiveAt: "" } satisfies Project;

function all(tree: ReactNode, predicate: (node: any) => boolean): any[] {
  if (Array.isArray(tree)) return tree.flatMap((child) => all(child, predicate));
  if (!tree || typeof tree !== "object" || !("props" in tree)) return [];
  return [...(predicate(tree) ? [tree] : []), ...all((tree.props as { children?: ReactNode }).children, predicate)];
}

function fixture() {
  const props: ComponentProps<typeof ProjectsSettings> = {
    projects: [bolt, arbor],
    activeFolder: arbor.folder,
    onRefreshProjects: vi.fn(),
    onCloseProject: vi.fn().mockResolvedValue(true),
    onDeleteProject: vi.fn(),
  };
  function render() {
    hooks.cursor = hooks.refCursor = 0;
    const tree = ProjectsSettings(props);
    return {
      tree,
      confirmation: all(tree, node => node.type === ConfirmDialog)[0]?.props,
      rows: all(tree, (node) => node.props.className === "settings-project-row"),
      picks: all(tree, (node) => node.props.className === "settings-project-pick"),
      heading: all(tree, (node) => node.type === "h3")[0],
      path: all(tree, (node) => node.props.className === "settings-project-path")[0],
      button: (name: string) => all(tree, (node) => node.type === "button" &&
        (node.props["aria-label"] === name || node.props.children === name))[0],
    };
  }
  return { render, props };
}

beforeEach(() => {
  hooks.states = [];
  hooks.refs = [];
  hooks.call.mockClear();
});

it("opens an isolated settings panel for the selected project on desktop and mobile", () => {
  const { render, props } = fixture();
  props.projects = props.projects.map(row => ({ ...row, key: row.name.toLowerCase() }));
  const panel = () => all(render().tree, node => node.type === ProjectDefaults)[0];
  expect(panel().props.projectKey).toBe("arbor");
  render().picks[1].props.onClick();
  expect(panel().key).toBe("bolt");
  all(render().tree, node => node.props.id === "settings-project-picker")[0].props.onChange({ currentTarget: { value: arbor.folder } });
  expect(panel().key).toBe("arbor");
});

it("opens on the Automation of the project a link asked for, and on Review for any other", () => {
  openProjectAutomation("bolt");
  try {
    const { render, props } = fixture();
    props.projects = props.projects.map(row => ({ ...row, key: row.name.toLowerCase() }));
    const panel = () => all(render().tree, node => node.type === ProjectDefaults)[0];
    expect(panel().props).toMatchObject({ projectKey: "bolt", initialSection: "Automation" });
    render().picks[0].props.onClick();
    expect(panel().props).toMatchObject({ projectKey: "arbor", initialSection: undefined });
  } finally {
    settingsStoreForTests.reset();
  }
});

it("lists projects in rail order and shows the picked project's page", () => {
  const { render, props } = fixture();
  const first = render();
  expect(first.picks.map((node) => node.props.children[0].props.children)).toEqual(["Arbor", "Bolt"]);
  expect(first.heading.props.children).toBe("Arbor");
  first.picks[1].props.onClick();

  const picked = render();
  expect(picked.heading.props.children).toBe("Bolt");
  expect(picked.path.props.children).toBe(bolt.folder);
  expect(props.activeFolder).toBe(arbor.folder);
});

it("shows the project's preview command and saves an edited or cleared one through the registry command", async () => {
  const { render, props } = fixture();
  props.projects = [{ ...arbor, preview_command: "pnpm dev --port {port}" }, bolt];
  const field = (tree: ReactNode) => all(tree, (node) => node.props.id === "settings-project-preview-command")[0];
  const form = (tree: ReactNode) => all(tree, (node) => node.props["data-testid"] === "settings-project-preview")[0];
  const save = (tree: ReactNode) => all(form(tree), (node) => node.type === "button")[0];

  const first = render();
  expect(field(first.tree).props.value).toBe("pnpm dev --port {port}");
  expect(save(first.tree).props.disabled).toBe(true);

  field(first.tree).props.onChange({ currentTarget: { value: "  npm start  " } });
  const edited = render();
  expect(field(edited.tree).props.value).toBe("  npm start  ");
  expect(save(edited.tree).props.disabled).toBe(false);
  form(edited.tree).props.onSubmit({ preventDefault: vi.fn() });
  await vi.waitFor(() => expect(hooks.call).toHaveBeenCalledWith(
    "projects_set_preview_command", { folder: arbor.folder, previewCommand: "npm start" }));
  await vi.waitFor(() => expect(props.onRefreshProjects).toHaveBeenCalled());
  const status = all(render().tree, (node) => node.props["data-testid"] === "settings-project-preview-status")[0];
  expect(status.props.children).toContain("Saved.");

  // Another project's page shows its own (empty) command, not the draft.
  render().picks[1].props.onClick();
  expect(field(render().tree).props.value).toBe("");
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
  props.projects = [{ ...arbor, permanent: true }, bolt];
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
  await vi.waitFor(() => expect(hooks.call).toHaveBeenCalledWith("projects_set_order", { order: [bolt.folder, arbor.folder] }));
  all(render().tree, (node) => node.props.project?.folder === arbor.folder && node.props.onToggle)[0].props.onToggle();
  await vi.waitFor(() => expect(hooks.call).toHaveBeenCalledWith("projects_set_pinned", { folder: arbor.folder, pinned: true }));
});

it("clears a failed pin's message once a later pin is saved", async () => {
  const { render } = fixture();
  const alert = () => all(render().tree, (node) => node.props.className === "settings-project-error")[0];
  const toggle = () =>
    all(render().tree, (node) => node.props.project?.folder === arbor.folder && node.props.onToggle)[0].props.onToggle();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  hooks.call.mockRejectedValueOnce(new Error("The project registry file is in use by another program."));

  toggle();
  await vi.waitFor(() => expect(alert()?.props.children).toBe(
    "Failed to pin Arbor: The project registry file is in use by another program.",
  ));

  toggle();
  await vi.waitFor(() => expect(alert()).toBeUndefined());
  expect(hooks.call).toHaveBeenLastCalledWith("projects_set_pinned", { folder: arbor.folder, pinned: true });
  vi.restoreAllMocks();
});

it("falls back to a listed project in both pickers when the active project is retired", () => {
  const { render, props } = fixture();
  props.projects = [{ ...arbor, hidden: true }, bolt];
  const view = render();
  expect(view.picks).toHaveLength(1);
  expect(view.path.props.children).toBe(bolt.folder);
  expect(all(view.tree, (node) => node.type === "option").map((node) => node.props.value)).toEqual([bolt.folder]);
  props.projects = [{ ...arbor, hidden: true }];
  const empty = render();
  expect(empty.heading).toBeUndefined();
  expect(empty.button("Remove from Meridian")).toBeUndefined();
  expect(empty.button("Delete repo from disk…")).toBeUndefined();
});

it("offers neither removal nor disk deletion for permanent projects", () => {
  const { render, props } = fixture();
  props.projects = [{ ...arbor, permanent: true }];
  const view = render();
  expect(view.heading.props.children).toBe(arbor.name);
  expect(view.button("Remove from Meridian")).toBeUndefined();
  expect(view.button("Delete repo from disk…")).toBeUndefined();
});

it("cancels removal without closing terminals or changing the registry", () => {
  const { render, props } = fixture();
  render().button("Remove from Meridian").props.onClick();
  const dialog = render().confirmation;
  expect(dialog.title).toContain(arbor.name);
  expect(dialog.path).toBe(arbor.folder);
  expect(dialog.detail).toContain("terminals");
  expect(dialog.tone).toBe("danger");
  dialog.onCancel();
  expect(render().confirmation).toBeUndefined();
  expect(props.onCloseProject).not.toHaveBeenCalled();
  expect(hooks.call).not.toHaveBeenCalled();
});

it("keeps the project registered if a terminal refuses to close", async () => {
  const { render, props } = fixture();
  vi.mocked(props.onCloseProject).mockResolvedValueOnce(false);
  render().button("Remove from Meridian").props.onClick();
  await render().confirmation.onConfirm();
  expect(props.onCloseProject).toHaveBeenCalledExactlyOnceWith(arbor.folder);
  expect(hooks.call).not.toHaveBeenCalled();
  expect(render().button("Remove from Meridian").props.disabled).toBe(false);
});

it("waits for the picked workspace to close before unregistering without deleting files", async () => {
  const { render, props } = fixture();
  const dispatchEvent = vi.fn();
  vi.stubGlobal("window", { dispatchEvent });
  try {
    render().picks[1].props.onClick();
    const view = render();
    let finish!: (closed: boolean) => void;
    vi.mocked(props.onCloseProject).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    view.button("Remove from Meridian").props.onClick();
    expect(props.onCloseProject).not.toHaveBeenCalled();
    const pending = render().confirmation.onConfirm();
    expect(props.onCloseProject).toHaveBeenCalledExactlyOnceWith(bolt.folder);
    expect(render().button("Remove from Meridian").props.disabled).toBe(true);
    expect(hooks.call).not.toHaveBeenCalled();
    finish(true);
    await pending;
    expect(hooks.call).toHaveBeenCalledExactlyOnceWith("projects_delete", { folder: bolt.folder, deleteFiles: false });
    await vi.waitFor(() => expect(dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ type: PROJECTS_CHANGED_EVENT })));
    expect(props.onDeleteProject).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("reports a refused removal and leaves the project selected", async () => {
  const { render } = fixture();
  hooks.call.mockRejectedValueOnce(new Error("Registry busy"));
  render().button("Remove from Meridian").props.onClick();
  await render().confirmation.onConfirm();
  await vi.waitFor(() => expect(all(render().tree, (node) => node.props.role === "alert")[0]?.props.children).toBe("Registry busy"));
  expect(render().path.props.children).toBe(arbor.folder);
});

it("shows the full repo path and worktree warning before deleting the picked project", () => {
  const { render, props } = fixture();
  render().picks[1].props.onClick();
  render().button("Delete repo from disk…").props.onClick();
  expect(props.onDeleteProject).not.toHaveBeenCalled();
  // The shared confirmation component is mounted inline under the project page.
  const confirmation = all(render().tree, (node) => node.type?.name === "ProjectDeleteConfirmation")[0];
  const dialog = confirmation.type(confirmation.props);
  expect(dialog.props["aria-label"]).toBe("Delete Bolt");
  expect(all(dialog, (node) => node.props.className === "mc-project-delete-detail")[0].props.children)
    .toContain("permanently delete the entire repository folder and all its linked Git worktrees from disk");
  expect(all(dialog, (node) => node.props.className === "mc-project-delete-path")[0].props.children).toBe(bolt.folder);
  expect(hooks.call).not.toHaveBeenCalled();
  all(dialog, (node) => node.props.children === "Delete permanently")[0].props.onClick({ stopPropagation() {} });
  expect(props.onDeleteProject).toHaveBeenCalledExactlyOnceWith(bolt.folder);
});
