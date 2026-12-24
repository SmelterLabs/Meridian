import { describe, it, expect, vi, beforeEach } from "vitest";
import { resetLaunchRosterForTesting } from "./launchRoster";

const listeners: Record<string, Function[]> = {};
let rafCallbacks: Array<() => void> = [];
let rafId = 0;

(globalThis as any).window = {
  location: { search: "" },
  addEventListener(event: string, cb: Function) {
    listeners[event] = listeners[event] || [];
    listeners[event].push(cb);
  },
  removeEventListener(event: string, cb: Function) {
    if (listeners[event]) {
      listeners[event] = listeners[event].filter((listener) => listener !== cb);
    }
  },
  dispatchEvent(event: any) {
    for (const cb of listeners[event.type] ?? []) {
      cb(event);
    }
    return true;
  },
};

(globalThis as any).CustomEvent = class CustomEvent {
  type: string;
  detail: any;
  constructor(type: string, init?: { detail?: any }) {
    this.type = type;
    this.detail = init?.detail;
  }
};

(globalThis as any).requestAnimationFrame = (cb: () => void) => {
  rafCallbacks.push(cb);
  return ++rafId;
};

(globalThis as any).cancelAnimationFrame = vi.fn();

const localStore = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (key: string) => localStore.get(key) ?? null,
  setItem: (key: string, value: string) => {
    localStore.set(key, value);
  },
  removeItem: (key: string) => {
    localStore.delete(key);
  },
  key: (index: number) => [...localStore.keys()][index] ?? null,
  get length() {
    return localStore.size;
  },
};

const invokeMock = vi.fn().mockResolvedValue([]);

const tauriListeners: Record<string, Function[]> = {};
vi.mock("../transport", () => ({
  getTransport: () => ({
    call: (...args: unknown[]) => invokeMock(...args),
    subscribe: vi.fn().mockImplementation(async (event: string, cb: Function) => {
      tauriListeners[event] = tauriListeners[event] || [];
      tauriListeners[event].push(cb);
      return () => {
        tauriListeners[event] = (tauriListeners[event] || []).filter((l) => l !== cb);
      };
    }),
  }),
}));

vi.mock("./McRail", () => ({
  McRail: (props: any) => ({ type: "McRailMock", props }),
}));

const terminalStageMock = vi.fn((props: any) => ({ type: "TerminalStageMock", props }));
vi.mock("./TerminalStage", () => ({
  TerminalStage: (props: any) => terminalStageMock(props),
}));

vi.mock("./reattach", () => ({
  reattachOnMount: vi.fn().mockResolvedValue([]),
}));

vi.mock("./resurrect", () => ({
  resurrectWorkspace: vi.fn().mockResolvedValue(undefined),
}));

const useTerminalLifecycleSpy = vi.fn();
vi.mock("./useTerminalLifecycle", () => ({
  useTerminalLifecycle: (props: any) => {
    useTerminalLifecycleSpy(props);
    return {
      sessions: [],
      setSessions: vi.fn(),
      activeId: null,
      setActiveId: vi.fn(),
      popoverOpen: false,
      setPopoverOpen: vi.fn(),
      recents: {},
      newWrapRef: { current: null },
      handleLaunch: vi.fn(),
      handleFocus: vi.fn(),
      handleClose: vi.fn(),
    };
  },
}));

const refreshStageTilesMock = vi.fn();
vi.mock("./refreshSeam", () => ({
  refreshStageTiles: (...args: unknown[]) => refreshStageTilesMock(...args),
}));

let stateCursor = 0;
let refCursor = 0;
let effectCursor = 0;
let memoCursor = 0;
let states: unknown[] = [];
let refs: Array<{ current: unknown }> = [];
let depsByEffect: Array<unknown[] | undefined> = [];
let depsByMemo: Array<unknown[] | undefined> = [];
let memoValues: unknown[] = [];
let pendingEffects: Array<() => void | (() => void)> = [];

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!next) return true;
  if (!prev) return true;
  if (prev.length !== next.length) return true;
  return next.some((dep, idx) => dep !== prev[idx]);
}

vi.mock("react", async (importOriginal) => {
  const original = await importOriginal<typeof import("react")>();
  return {
    ...original,
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
    useState: (initial: unknown) => {
      const idx = stateCursor++;
      if (states.length <= idx) {
        states[idx] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      }
      const setState = (next: unknown) => {
        states[idx] = typeof next === "function" ? (next as (prev: unknown) => unknown)(states[idx]) : next;
      };
      return [states[idx], setState];
    },
    useRef: (initial: unknown) => {
      const idx = refCursor++;
      if (!refs[idx]) refs[idx] = { current: initial };
      return refs[idx];
    },
    useCallback: (fn: Function) => fn,
    useMemo: (factory: () => unknown, deps?: unknown[]) => {
      const idx = memoCursor++;
      if (depsChanged(depsByMemo[idx], deps)) {
        depsByMemo[idx] = deps;
        memoValues[idx] = factory();
      }
      return memoValues[idx];
    },
    useEffect: (cb: () => void | (() => void), deps?: unknown[]) => {
      const idx = effectCursor++;
      if (depsChanged(depsByEffect[idx], deps)) {
        depsByEffect[idx] = deps;
        pendingEffects.push(cb);
      }
    },
  };
});

import { HttpTransportError } from "../transport/types";
import { MissionControl } from "./MissionControl";
const NOTES_FOLDER = "C:\\Projects\\Notes";
import { buildProjectRows } from "./projectRows";
import { normPath } from "./projectModel";
import { ProjectsSettings } from "../settings/ProjectsSettings";
import { SettingsWindow } from "../settings/SettingsWindow";
import { openSettings, settingsStoreForTests } from "../settings/settingsStore";

const MERIDIAN_FOLDER = "C:\\Projects\\Meridian";
const NEXT_FOLDER = "C:\\dev\\Next";

function updateProjects(list: Array<Record<string, unknown>>) {
  invokeMock.mockImplementation((cmd) => {
    if (cmd === "projects_list") return Promise.resolve(list);
    return Promise.resolve([]);
  });
}

function updateProjectsUndefined() {
  invokeMock.mockImplementation((cmd) => {
    if (cmd === "projects_list") return Promise.resolve(undefined);
    return Promise.resolve([]);
  });
}

function resetHooks() {
  stateCursor = 0;
  refCursor = 0;
  effectCursor = 0;
  memoCursor = 0;
  pendingEffects = [];
}

function stageFlags(tree: any): Array<{ key: string; active: unknown; hidden: unknown }> {
  const found: Array<{ key: string; active: unknown; hidden: unknown }> = [];
  walk(tree, (node) => {
    const stage = node.props?.children;
    if (stage && typeof stage.props?.stageRef === "function" && node.key) {
      found.push({
        key: String(node.key),
        active: stage.props.active,
        hidden: node.props?.["data-stage-hidden"],
      });
    }
  });
  return found;
}

function walk(node: any, visit: (node: any) => void) {
  if (!node) return;
  visit(node);
  const children = node.props?.children;
  if (Array.isArray(children)) {
    children.forEach((child) => walk(child, visit));
  } else {
    walk(children, visit);
  }
}

function attachStageHandles(tree: any, handles: Record<string, unknown>) {
  walk(tree, (node) => {
    if (typeof node.props?.children?.props?.stageRef === "function") {
      const folder = node.key as string;
      const stage = node.props.children;
      stage.props.stageRef(handles[folder] ?? null);
    }
  });
}

function runPendingEffects() {
  const toRun = pendingEffects;
  pendingEffects = [];
  toRun.forEach((effect) => effect());
}

function renderWithStages(handles: Record<string, unknown>) {
  resetHooks();
  const tree = MissionControl({ active: true, surfaceView: "projects" });
  attachStageHandles(tree, handles);
  runPendingEffects();
  return tree;
}

function railProps(tree: any) {
  let props: any = null;
  walk(tree, (node) => {
    if (node.props?.onResumeConversation) {
      props = node.props;
    }
  });
  return props;
}

function bootstrapFor(tree: any, folder: string): Function {
  let bootstrap: Function | null = null;
  walk(tree, (node: any) => {
    if (node.key === folder && typeof node.props?.children?.props?.bootstrap === "function") {
      bootstrap = node.props.children.props.bootstrap;
    }
  });
  if (!bootstrap) throw new Error(`no bootstrap for ${folder}`);
  return bootstrap;
}

describe("MissionControl workspace refresh seam", () => {
  beforeEach(() => {
    for (const key of Object.keys(listeners)) delete listeners[key];
    rafCallbacks = [];
    rafId = 0;
    states = [];
    refs = [];
    depsByEffect = [];
    pendingEffects = [];
    localStore.clear();
    localStore.set("meridian.activeWorkspace", MERIDIAN_FOLDER);
    for (const key of Object.keys(tauriListeners)) delete tauriListeners[key];
    invokeMock.mockReset();
    invokeMock.mockResolvedValue([]);
    refreshStageTilesMock.mockClear();
    terminalStageMock.mockClear();
    useTerminalLifecycleSpy.mockClear();
    resetLaunchRosterForTesting();
  });

  it("mounts the usage strip as a sibling after the stage container, not inside it", () => {
    const tree = renderWithStages({});
    let stage: any;
    walk(tree, (node) => {
      if (String(node.props?.className ?? "").split(/\s+/).includes("mc-stage-container")) {
        stage = node;
      }
    });
    expect(stage).toBeTruthy();
    let stripInsideStage = false;
    walk(stage, (node) => {
      if (node !== stage && node.key === "mc-usage-strip") {
        stripInsideStage = true;
      }
    });
    expect(stripInsideStage).toBe(false);

    let column: any;
    walk(tree, (node) => {
      if (String(node.props?.className ?? "").split(/\s+/).includes("mc-stage-column")) {
        column = node;
      }
    });
    expect(column).toBeTruthy();
    const kids = (Array.isArray(column.props.children)
      ? column.props.children
      : [column.props.children]
    ).filter(Boolean);
    const stageIndex = kids.findIndex((child: any) =>
      String(child.props?.className ?? "").split(/\s+/).includes("mc-stage-container"),
    );
    const stripIndex = kids.findIndex((child: any) => child.key === "mc-usage-strip");
    expect(stageIndex).toBeGreaterThanOrEqual(0);
    expect(stripIndex).toBeGreaterThan(stageIndex);
  });

  it("flushes the newly active workspace panels after the real switch event updates activeFolder", () => {
    const oldPanels = [{ params: { sessionId: "old-session" } }];
    const newPanels = [{ params: { sessionId: "new-session" } }];
    const handles = {
      [NOTES_FOLDER]: { getApi: () => ({ panels: [] }) },
      [MERIDIAN_FOLDER]: { getApi: () => ({ panels: oldPanels }) },
      [NEXT_FOLDER]: { getApi: () => ({ panels: newPanels }) },
    };

    renderWithStages(handles);
    expect(rafCallbacks.length).toBe(1);
    rafCallbacks.shift()?.();
    expect(refreshStageTilesMock).toHaveBeenLastCalledWith(oldPanels);
    refreshStageTilesMock.mockClear();

    window.dispatchEvent(new CustomEvent("meridian:switch-workspace", {
      detail: { folder: NEXT_FOLDER },
    }));

    renderWithStages(handles);
    expect(refreshStageTilesMock).not.toHaveBeenCalled();
    expect(rafCallbacks.length).toBe(1);

    rafCallbacks.shift()?.();
    expect(refreshStageTilesMock).toHaveBeenCalledTimes(1);
    expect(refreshStageTilesMock).toHaveBeenCalledWith(newPanels);
    expect(refreshStageTilesMock).not.toHaveBeenCalledWith(oldPanels);
  });

  describe("stage bootstrap", () => {
    it("reattaches live sessions and restores the manifest for a project", async () => {
      const { reattachOnMount } = await import("./reattach");
      const { resurrectWorkspace } = await import("./resurrect");
      const project = {
        name: "Meridian",
        folder: MERIDIAN_FOLDER,
      };
      vi.mocked(reattachOnMount).mockClear();
      vi.mocked(resurrectWorkspace).mockClear();
      updateProjects([project]);
      localStore.set("meridian.activeWorkspace", MERIDIAN_FOLDER);

      const addTerminal = vi.fn();
      const handle = { getApi: () => ({ panels: [] }), addTerminal };
      const tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });

      await bootstrapFor(tree, MERIDIAN_FOLDER)(handle, { isCurrent: () => true });

      expect(reattachOnMount).toHaveBeenCalledWith(
        handle,
        expect.any(Set),
        expect.any(Function),
        [project],
        MERIDIAN_FOLDER,
      );
      expect(resurrectWorkspace).toHaveBeenCalledWith(
        handle,
        MERIDIAN_FOLDER,
        [project],
        [],
        expect.any(Function),
      );
      // Boot opens nothing on its own: reattach and resurrect own the tiles.
      expect(addTerminal).not.toHaveBeenCalled();
    });

    it("Notes desk boots the same way", async () => {
      const { reattachOnMount } = await import("./reattach");
      const { resurrectWorkspace } = await import("./resurrect");
      const LEGACY_FOLDER = "C:\\dev\\Legacy";
      const project = {
        name: "Legacy",
        key: "notes",
        folder: LEGACY_FOLDER,
        permanent: true,
      };
      vi.mocked(reattachOnMount).mockClear();
      vi.mocked(resurrectWorkspace).mockClear();
      updateProjects([project]);
      localStore.set("meridian.activeWorkspace", LEGACY_FOLDER);

      const handle = { getApi: () => ({ panels: [] }), addTerminal: vi.fn() };
      const tree = renderWithStages({ [LEGACY_FOLDER]: handle });

      await bootstrapFor(tree, LEGACY_FOLDER)(handle, { isCurrent: () => true });

      expect(reattachOnMount).toHaveBeenCalledWith(
        handle,
        expect.any(Set),
        expect.any(Function),
        [project],
        LEGACY_FOLDER,
      );
      expect(resurrectWorkspace).toHaveBeenCalledWith(
        handle,
        LEGACY_FOLDER,
        [project],
        [],
        expect.any(Function),
      );
    });

    it("says so when the terminals that were open could not be restored", async () => {
      const { resurrectWorkspace } = await import("./resurrect");
      vi.mocked(resurrectWorkspace).mockRejectedValueOnce(
        new Error("The terminals that were open before could not be restored: the list of them could not be read."),
      );
      updateProjects([{ name: "Meridian", folder: MERIDIAN_FOLDER }]);
      localStore.set("meridian.activeWorkspace", MERIDIAN_FOLDER);
      const handle = { getApi: () => ({ panels: [] }), addTerminal: vi.fn() };
      let tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });

      await bootstrapFor(tree, MERIDIAN_FOLDER)(handle, { isCurrent: () => true });

      tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });
      expect(railProps(tree).railError).toMatch(/could not be restored/);
    });

    it("a superseded bootstrap stops after reattach", async () => {
      const { reattachOnMount } = await import("./reattach");
      const { resurrectWorkspace } = await import("./resurrect");
      vi.mocked(reattachOnMount).mockClear();
      vi.mocked(resurrectWorkspace).mockClear();
      updateProjects([{ name: "Meridian", folder: MERIDIAN_FOLDER }]);

      const handle = { getApi: () => ({ panels: [] }), addTerminal: vi.fn() };
      const tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });

      await bootstrapFor(tree, MERIDIAN_FOLDER)(handle, { isCurrent: () => false });

      expect(reattachOnMount).toHaveBeenCalledTimes(1);
      expect(resurrectWorkspace).not.toHaveBeenCalled();
    });
  });

  describe("Projects surface wiring", () => {
    it("the rail is projects-only: no surface view", () => {
      const tree = renderWithStages({});
      const props = railProps(tree);

      expect(props.surfaceView).toBeUndefined();
    });

    it("tidies the active project stage", () => {
      const mockMeridianTidy = vi.fn();
      const handles = {
        [MERIDIAN_FOLDER]: {
          getApi: () => ({ panels: [] }),
          addTerminal: vi.fn(),
          tidy: mockMeridianTidy,
        },
      };

      const tree = renderWithStages(handles);
      const props = railProps(tree);

      props.onTidy();

      expect(mockMeridianTidy).toHaveBeenCalledTimes(1);
    });
  });
  describe("Conversation history resume", () => {
    it("queues a resume spawn until a freshly opened project stage is mounted", () => {
      const mockNotesAddTerminal = vi.fn();
      const mockMeridianAddTerminal = vi.fn();
      const mockNextAddTerminal = vi.fn();
      const handles = {
        [NOTES_FOLDER]: { getApi: () => ({ panels: [] }), addTerminal: mockNotesAddTerminal },
        [MERIDIAN_FOLDER]: { getApi: () => ({ panels: [] }), addTerminal: mockMeridianAddTerminal },
      };

      const tree = renderWithStages(handles);
      const props = railProps(tree);
      expect(props.onResumeConversation).toBeDefined();

      props.onResumeConversation(NEXT_FOLDER, "claude-history-session");

      expect(mockNotesAddTerminal).not.toHaveBeenCalled();
      expect(mockMeridianAddTerminal).not.toHaveBeenCalled();
      expect(mockNextAddTerminal).not.toHaveBeenCalled();

      renderWithStages({
        ...handles,
        [NEXT_FOLDER]: { getApi: () => ({ panels: [] }), addTerminal: mockNextAddTerminal },
      });

      expect(mockNextAddTerminal).toHaveBeenCalledWith(
        "claude",
        NEXT_FOLDER,
        "claude-opus-5-6",
        { effort: "medium", resume: "claude-history-session" },
      );
    });
  });

  describe("No project open", () => {
    function emptyState(tree: any): string | null {
      let text: string | null = null;
      walk(tree, (node) => {
        if (node.key === "mc-no-workspace") {
          const parts: string[] = [];
          walk(node, (inner) => { if (typeof inner.props?.children === "string") parts.push(inner.props.children); });
          text = parts.join(" ");
        }
      });
      return text;
    }
    function stageCount(tree: any): number {
      return stageFlags(tree).length;
    }
    async function settled() {
      renderWithStages({});
      await new Promise((resolve) => setTimeout(resolve, 0));
      renderWithStages({});
      return renderWithStages({});
    }

    it("a new install with no projects shows an empty state and no workspace, built-in or otherwise", async () => {
      updateProjects([]);
      localStore.delete("meridian.activeWorkspace");
      const tree = await settled();
      const props = railProps(tree);
      expect(props.workspaceState).toEqual({ activeFolder: "", openFolders: [] });
      expect(props.activeProject).toBeUndefined();
      expect(stageCount(tree)).toBe(0);
      expect(emptyState(tree)).toContain("No project open");
      expect(emptyState(tree)).toContain("Add a project");
    });

    it("says nothing before the project list has been read", () => {
      updateProjects([]);
      localStore.delete("meridian.activeWorkspace");
      const tree = renderWithStages({});
      expect(emptyState(tree)).toBeNull();
    });

    it("with nothing stored, the first listed project is opened, not a fallback workspace", async () => {
      updateProjects([
        { name: "Hidden", key: "hidden", folder: "C:\\dev\\Hidden", hidden: true },
        { name: "Meridian", key: "meridian", folder: MERIDIAN_FOLDER },
      ]);
      localStore.delete("meridian.activeWorkspace");
      const tree = await settled();
      expect(railProps(tree).workspaceState).toEqual({ activeFolder: MERIDIAN_FOLDER, openFolders: [MERIDIAN_FOLDER] });
      expect(emptyState(tree)).toBeNull();
    });

    it("closing the last open project leaves the empty state, and New terminal has no project to open in", async () => {
      updateProjects([{ name: "Meridian", key: "meridian", folder: MERIDIAN_FOLDER }]);
      localStore.set("meridian.activeWorkspace", MERIDIAN_FOLDER);
      let tree = await settled();
      expect(stageCount(tree)).toBe(1);

      await railProps(tree).onCloseProject(MERIDIAN_FOLDER);
      tree = renderWithStages({});
      const props = railProps(tree);
      expect(props.workspaceState).toEqual({ activeFolder: "", openFolders: [] });
      expect(props.activeProject).toBeUndefined();
      expect(stageCount(tree)).toBe(0);
      expect(emptyState(tree)).toContain("Choose a project in the list");

      // Opening it again from the list brings its screen back.
      props.onSwitchWorkspace(MERIDIAN_FOLDER);
      tree = renderWithStages({});
      expect(railProps(tree).workspaceState.activeFolder).toBe(MERIDIAN_FOLDER);
      expect(emptyState(tree)).toBeNull();
    });

    it("a failed read of the project list leaves the open workspace alone", async () => {
      invokeMock.mockImplementation((cmd) =>
        cmd === "projects_list" ? Promise.reject(new Error("registry unavailable")) : Promise.resolve([]));
      localStore.set("meridian.activeWorkspace", MERIDIAN_FOLDER);
      const tree = await settled();
      expect(railProps(tree).workspaceState.activeFolder).toBe(MERIDIAN_FOLDER);
      expect(emptyState(tree)).toBeNull();
    });
  });

  describe("Lazy-mount project workspaces", () => {
    const PROJ_BASE = "C:\\dev\\Project-";
    const ELEVEN_PROJECTS = [
      { name: "Notes", folder: NOTES_FOLDER },
      { name: "Meridian", folder: MERIDIAN_FOLDER },
      ...Array.from({ length: 9 }, (_, i) => ({
        name: `Project ${i + 3}`,
        folder: `${PROJ_BASE}${i + 3}`,
      })),
    ];

    function openFoldersFromTree(tree: any): string[] {
      const props = railProps(tree);
      return props?.workspaceState?.openFolders ?? [];
    }

    function stageKeys(tree: any): string[] {
      const keys: string[] = [];
      walk(tree, (node) => {
        if (typeof node.props?.children?.props?.stageRef === "function" && node.key) {
          keys.push(String(node.key));
        }
      });
      return keys;
    }

    it("proves 11-project startup case: loads 11 projects into registry visibility but only mounts the active workspace", async () => {
      updateProjects(ELEVEN_PROJECTS);
      localStore.set("meridian.activeWorkspace", MERIDIAN_FOLDER);

      renderWithStages({});
      await new Promise((resolve) => setTimeout(resolve, 0));
      renderWithStages({});
      const tree = renderWithStages({});

      const props = railProps(tree);
      expect(props.projects).toHaveLength(11);
      expect(props.workspaceState.activeFolder).toBe(MERIDIAN_FOLDER);

      // The projects page never opens the Notes stage.
      const open = openFoldersFromTree(tree);
      expect(open).toEqual([MERIDIAN_FOLDER]);
      expect(open).toHaveLength(1);

      const keys = stageKeys(tree);
      expect(keys).toEqual([MERIDIAN_FOLDER]);
      expect(keys).toHaveLength(1);
      expect(stageFlags(tree)).toEqual([
        { key: MERIDIAN_FOLDER, active: true, hidden: undefined },
      ]);
    });

    it("forwards workspace and surface activity into each TerminalStage", async () => {
      updateProjects(ELEVEN_PROJECTS);
      localStore.set("meridian.activeWorkspace", MERIDIAN_FOLDER);
      renderWithStages({});
      await new Promise((resolve) => setTimeout(resolve, 0));
      renderWithStages({});
      let tree = renderWithStages({});
      const proj3 = `${PROJ_BASE}3`;
      railProps(tree).onSwitchWorkspace(proj3);
      tree = renderWithStages({});

      expect(stageFlags(tree)).toEqual([
        { key: MERIDIAN_FOLDER, active: false, hidden: "true" },
        { key: proj3, active: true, hidden: undefined },
      ]);

      resetHooks();
      tree = MissionControl({ active: false, surfaceView: "projects" });
      // Hidden follows the workspace, not the surface. The active workspace
      // stays unhidden while its stage receives active=false.
      expect(stageFlags(tree)).toEqual([
        { key: MERIDIAN_FOLDER, active: false, hidden: "true" },
        { key: proj3, active: false, hidden: undefined },
      ]);
    });

    it("proves click/open/close/reopen lifecycle for project workspaces", async () => {
      updateProjects(ELEVEN_PROJECTS);
      localStore.set("meridian.activeWorkspace", MERIDIAN_FOLDER);

      renderWithStages({});
      await new Promise((resolve) => setTimeout(resolve, 0));
      renderWithStages({});
      let tree = renderWithStages({});

      const proj3 = `${PROJ_BASE}3`;

      // 1. Open an unopened project (view-exclusive: Notes is never mounted)
      railProps(tree).onSwitchWorkspace(proj3);
      tree = renderWithStages({});

      expect(railProps(tree).workspaceState.activeFolder).toBe(proj3);
      expect(openFoldersFromTree(tree)).toEqual([MERIDIAN_FOLDER, proj3]);
      expect(stageKeys(tree)).toEqual([MERIDIAN_FOLDER, proj3]);

      // 2. Select an already-open project (focus without duplicating stage)
      railProps(tree).onSwitchWorkspace(MERIDIAN_FOLDER);
      tree = renderWithStages({});

      expect(railProps(tree).workspaceState.activeFolder).toBe(MERIDIAN_FOLDER);
      expect(openFoldersFromTree(tree)).toEqual([MERIDIAN_FOLDER, proj3]);
      expect(stageKeys(tree)).toEqual([MERIDIAN_FOLDER, proj3]);

      // 3. Close a project workspace
      railProps(tree).onCloseProject(proj3);
      tree = renderWithStages({});

      expect(openFoldersFromTree(tree)).toEqual([MERIDIAN_FOLDER]);
      expect(stageKeys(tree)).toEqual([MERIDIAN_FOLDER]);

      // 4. Reopen the closed project workspace
      railProps(tree).onSwitchWorkspace(proj3);
      tree = renderWithStages({});

      expect(railProps(tree).workspaceState.activeFolder).toBe(proj3);
      expect(openFoldersFromTree(tree)).toEqual([MERIDIAN_FOLDER, proj3]);
      expect(stageKeys(tree)).toEqual([MERIDIAN_FOLDER, proj3]);
    });

    it("focuses a session by switching to the project that owns it", () => {
      updateProjects(ELEVEN_PROJECTS);
      localStore.set("meridian.activeWorkspace", MERIDIAN_FOLDER);
      const proj3 = `${PROJ_BASE}3`;
      const nestedCwd = "C:\\Projects\\Meridian\\tools";
      const hiddenPanel = {
        id: "panel-hidden",
        params: { sessionId: "pty-hidden", folder: nestedCwd, persistent: false },
        api: { close: vi.fn(), setActive: vi.fn() },
      };
      const visiblePanel = {
        id: "panel-visible",
        params: { sessionId: "pty-visible", folder: `${proj3}\\tools`, persistent: false },
        api: { close: vi.fn(), setActive: vi.fn() },
      };
      const stageFor = (panel: typeof hiddenPanel) => ({
        getApi: () => ({
          getPanel: (id: string) => (panel.id === id ? panel : null),
          panels: [panel],
        }),
        tidy: vi.fn(),
        addTerminal: vi.fn(),
      });

      let tree = renderWithStages({ [MERIDIAN_FOLDER]: stageFor(hiddenPanel) });
      railProps(tree).onSwitchWorkspace(proj3);
      tree = renderWithStages({
        [MERIDIAN_FOLDER]: stageFor(hiddenPanel),
        [proj3]: stageFor(visiblePanel),
      });
      expect(railProps(tree).workspaceState.activeFolder).toBe(proj3);

      railProps(tree).onFocus("panel-hidden");
      tree = renderWithStages({
        [MERIDIAN_FOLDER]: stageFor(hiddenPanel),
        [proj3]: stageFor(visiblePanel),
      });
      expect(normPath(railProps(tree).workspaceState.activeFolder)).toBe(normPath(MERIDIAN_FOLDER));
      expect(normPath(railProps(tree).workspaceState.activeFolder)).not.toBe(normPath(nestedCwd));
      expect(hiddenPanel.api.setActive).toHaveBeenCalled();
      expect(visiblePanel.api.setActive).not.toHaveBeenCalled();
    });

    it.each(["onCloseProject", "onDeleteProject"] as const)("%s keeps a hidden workspace when a terminal refuses to close", async (action) => {
      updateProjects(ELEVEN_PROJECTS);
      localStore.set("meridian.activeWorkspace", MERIDIAN_FOLDER);
      const proj3 = `${PROJ_BASE}3`;
      const nestedCwd = "C:\\Projects\\Meridian\\tools";
      const hiddenPanel = {
        id: "panel-hidden",
        params: { sessionId: "pty-hidden", folder: nestedCwd, persistent: false },
        api: { close: vi.fn(), setActive: vi.fn() },
      };
      const stageFor = (panel: typeof hiddenPanel) => ({
        getApi: () => ({
          getPanel: (id: string) => (panel.id === id ? panel : null),
          panels: [panel],
        }),
        tidy: vi.fn(),
        addTerminal: vi.fn(),
      });
      let tree = renderWithStages({ [MERIDIAN_FOLDER]: stageFor(hiddenPanel) });
      railProps(tree).onSwitchWorkspace(proj3);
      tree = renderWithStages({
        [MERIDIAN_FOLDER]: stageFor(hiddenPanel),
        [proj3]: stageFor({
          id: "panel-visible",
          params: { sessionId: "pty-visible", folder: `${proj3}\\tools`, persistent: false },
          api: { close: vi.fn(), setActive: vi.fn() },
        }),
      });
      walk(tree, (node) => {
        if (node.key === MERIDIAN_FOLDER && node.props?.children?.props?.onSessionsChange) {
          node.props.children.props.onSessionsChange([
            { id: "panel-hidden", harness: "grok", folder: nestedCwd, status: "live" },
          ]);
        }
      });
      expect(railProps(tree).workspaceState.activeFolder).toBe(proj3);

      let rejectClose: (error: Error) => void = () => {};
      const commands: string[] = [];
      invokeMock.mockImplementation((cmd: string) => {
        commands.push(cmd);
        if (cmd === "pty_close") {
          return new Promise((_resolve, reject) => {
            rejectClose = reject;
          });
        }
        if (cmd === "projects_list") return Promise.resolve(ELEVEN_PROJECTS);
        return Promise.resolve({});
      });

      const pending = railProps(tree)[action](MERIDIAN_FOLDER);
      await Promise.resolve();
      await Promise.resolve();
      expect(commands).toContain("pty_close");
      expect(commands).not.toContain("projects_delete");
      tree = renderWithStages({
        [MERIDIAN_FOLDER]: stageFor(hiddenPanel),
        [proj3]: stageFor({
          id: "panel-visible",
          params: { sessionId: "pty-visible", folder: `${proj3}\\tools`, persistent: false },
          api: { close: vi.fn(), setActive: vi.fn() },
        }),
      });
      expect(openFoldersFromTree(tree)).toContain(MERIDIAN_FOLDER);
      expect(railProps(tree).workspaceState.activeFolder).toBe(proj3);

      rejectClose(new Error("runtime refused close"));
      const result = await pending;
      if (action === "onCloseProject") expect(result).toBe(false);
      expect(commands).not.toContain("projects_delete");
      expect(hiddenPanel.api.close).not.toHaveBeenCalled();
      tree = renderWithStages({
        [MERIDIAN_FOLDER]: stageFor(hiddenPanel),
        [proj3]: stageFor({
          id: "panel-visible",
          params: { sessionId: "pty-visible", folder: `${proj3}\\tools`, persistent: false },
          api: { close: vi.fn(), setActive: vi.fn() },
        }),
      });
      expect(openFoldersFromTree(tree)).toContain(MERIDIAN_FOLDER);
      expect(railProps(tree).workspaceState.activeFolder).toBe(proj3);
    });

    it("keeps a terminal open and shows a rail error when its process refuses to close", async () => {
      updateProjects(ELEVEN_PROJECTS);
      localStore.set("meridian.activeWorkspace", MERIDIAN_FOLDER);
      const panel = {
        id: "panel-stay",
        params: { sessionId: "pty-stay", folder: MERIDIAN_FOLDER, persistent: false },
        api: { close: vi.fn(), setActive: vi.fn() },
      };
      const stage = {
        getApi: () => ({
          getPanel: (id: string) => (panel.id === id ? panel : null),
          panels: [panel],
        }),
        tidy: vi.fn(),
        addTerminal: vi.fn(),
      };
      let tree = renderWithStages({ [MERIDIAN_FOLDER]: stage });
      walk(tree, (node) => {
        if (node.key === MERIDIAN_FOLDER && node.props?.children?.props?.onSessionsChange) {
          node.props.children.props.onSessionsChange([
            { id: "panel-stay", harness: "grok", folder: MERIDIAN_FOLDER, status: "live" },
          ]);
        }
      });
      invokeMock.mockImplementation((cmd: string) => {
        if (cmd === "pty_close") return Promise.reject(new Error("runtime refused close"));
        if (cmd === "projects_list") return Promise.resolve(ELEVEN_PROJECTS);
        return Promise.resolve([]);
      });
      await railProps(tree).onClose("panel-stay");
      expect(panel.api.close).not.toHaveBeenCalled();
      tree = renderWithStages({ [MERIDIAN_FOLDER]: stage });
      expect(railProps(tree).railError).toMatch(/Could not close this terminal/);
      expect(railProps(tree).railError).toMatch(/refused close/);
    });

    it("coalesces rail close clicks and leaves a replacement panel open", async () => {
      updateProjects(ELEVEN_PROJECTS);
      localStore.set("meridian.activeWorkspace", MERIDIAN_FOLDER);
      const oldPanel = {
        id: "rail-slow", params: { sessionId: "rail-old", folder: MERIDIAN_FOLDER },
        api: { close: vi.fn(), setActive: vi.fn() },
      };
      let panel = oldPanel;
      const stage = {
        getApi: () => ({ getPanel: (id: string) => id === panel.id ? panel : null, panels: [panel] }),
        tidy: vi.fn(), addTerminal: vi.fn(),
      };
      const tree = renderWithStages({ [MERIDIAN_FOLDER]: stage });
      let resolve!: () => void;
      const close = new Promise<void>((done) => { resolve = done; });
      invokeMock.mockImplementation((cmd: string) => cmd === "pty_close" ? close : Promise.resolve([]));
      invokeMock.mockClear();
      const first = railProps(tree).onClose("rail-slow");
      const second = railProps(tree).onClose("rail-slow");
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "pty_close")).toHaveLength(1);
      expect(oldPanel.api.close).not.toHaveBeenCalled();
      panel = { ...oldPanel, params: { ...oldPanel.params, sessionId: "rail-new" }, api: { close: vi.fn(), setActive: vi.fn() } };
      resolve();
      await Promise.all([first, second]);
      expect(oldPanel.api.close).not.toHaveBeenCalled();
      expect(panel.api.close).not.toHaveBeenCalled();
    });

    it("degrades an absent project list to the empty fallback instead of crashing", async () => {
      updateProjectsUndefined();

      renderWithStages({});
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(() => renderWithStages({})).not.toThrow();
    });
  });

  describe("the projects rail tells the truth when the registry is unavailable", () => {
    const REGISTRY_PATH = "C:\\Users\\dev\\.meridian\\projects.json";
    const MISSING_MESSAGE = `Project registry not found at ${REGISTRY_PATH}.`;

    function failProjectsList(error: unknown) {
      invokeMock.mockImplementation((cmd) => {
        if (cmd === "projects_list") return Promise.reject(error);
        return Promise.resolve([]);
      });
    }

    function missingRegistryError() {
      return new HttpTransportError(MISSING_MESSAGE, 503, {
        error: MISSING_MESSAGE,
        code: "project_registry_unavailable",
        failure: "missing",
        registryPath: REGISTRY_PATH,
      });
    }

    it("hands the rail the fail-closed error with the consulted path, not a fabricated row", async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      failProjectsList(missingRegistryError());

      renderWithStages({});
      await new Promise((resolve) => setTimeout(resolve, 0));
      const props = railProps(renderWithStages({}));

      // The rail takes the diagnostic — the consulted path named — and NO
      // list: not the single fabricated "Meridian" row, not the "Notes" pad.
      expect(props.projects).toEqual([]);
      expect(props.projectsLoadError).toEqual({
        message: MISSING_MESSAGE,
        failure: "missing",
        registryPath: REGISTRY_PATH,
      });
      consoleError.mockRestore();
    });

    it("keeps a genuinely empty registry an empty answer, not an error", async () => {
      updateProjects([]);

      renderWithStages({});
      await new Promise((resolve) => setTimeout(resolve, 0));
      const props = railProps(renderWithStages({}));

      expect(props.projects).toEqual([]);
      expect(props.projectsLoadError).toBeNull();
    });

    it("recovers without a reload when the registry comes back", async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      failProjectsList(missingRegistryError());

      let tree = renderWithStages({});
      await new Promise((resolve) => setTimeout(resolve, 0));
      tree = renderWithStages({});
      expect(railProps(tree).projectsLoadError).not.toBeNull();

      // The Bridge read is fresh and uncached — restoring the file and
      // re-reading (the rail's Try again) is the whole recovery.
      updateProjects([
        { name: "Meridian", folder: "C:\\Projects\\Meridian", key: "meridian" },
      ]);
      await railProps(tree).onRefreshProjects();
      tree = renderWithStages({});
      const props = railProps(tree);

      expect(props.projects).toEqual([
        { name: "Meridian", folder: "C:\\Projects\\Meridian", key: "meridian" },
      ]);
      expect(props.projectsLoadError).toBeNull();
      consoleError.mockRestore();
    });

    it("carries a plain transport error's message when no envelope exists", async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      failProjectsList(new Error("network down"));

      renderWithStages({});
      await new Promise((resolve) => setTimeout(resolve, 0));
      const props = railProps(renderWithStages({}));

      expect(props.projects).toEqual([]);
      expect(props.projectsLoadError).toEqual({ message: "network down" });
      consoleError.mockRestore();
    });
  });

  describe("project activity dots from live tile sessions", () => {
    function stageOnSessionsChange(tree: any, folder: string): ((s: any[]) => void) | null {
      let cb: ((s: any[]) => void) | null = null;
      walk(tree, (node: any) => {
        if (node.key === folder && typeof node.props?.children?.props?.onSessionsChange === "function") {
          cb = node.props.children.props.onSessionsChange;
        }
      });
      return cb;
    }

    function projectDot(
      tree: any,
      folder: string,
    ): "working" | "attention" | "idle" | "none" | undefined {
      const props = railProps(tree);
      const projects = props.projects ?? [];
      const sessionsByWorkspace = props.sessionsByWorkspace as Map<
        string,
        { id: string; label: string; status: string; folder: string }[]
      >;
      const rows = buildProjectRows(projects, sessionsByWorkspace, props.workspaceState);
      return rows.find((r) => normPath(r.folder) === normPath(folder))?.dot;
    }

    it("drives idle → working → idle on the project row from real stage session status", async () => {
      updateProjects([
        { name: "Meridian", folder: MERIDIAN_FOLDER, lastActiveAt: "2026-07-01T00:00:00Z" },
        { name: "Notes", folder: NOTES_FOLDER, permanent: true },
      ]);
      localStore.set("meridian.activeWorkspace", MERIDIAN_FOLDER);

      let tree = renderWithStages({});
      await new Promise((resolve) => setTimeout(resolve, 0));
      tree = renderWithStages({});

      const onSessionsChange = stageOnSessionsChange(tree, MERIDIAN_FOLDER);
      expect(onSessionsChange).toBeTruthy();

      onSessionsChange!([
        {
          id: "term-meridian-claude",
          harness: "claude",
          folder: MERIDIAN_FOLDER,
          status: "live",
        },
      ]);
      tree = renderWithStages({});
      expect(projectDot(tree, MERIDIAN_FOLDER)).toBe("idle");

      onSessionsChange!([
        {
          id: "term-meridian-claude",
          harness: "claude",
          folder: MERIDIAN_FOLDER,
          status: "working",
        },
      ]);
      tree = renderWithStages({});
      expect(projectDot(tree, MERIDIAN_FOLDER)).toBe("working");

      onSessionsChange!([
        {
          id: "term-meridian-claude",
          harness: "claude",
          folder: MERIDIAN_FOLDER,
          status: "live",
        },
      ]);
      tree = renderWithStages({});
      expect(projectDot(tree, MERIDIAN_FOLDER)).toBe("idle");
    });

    it("one working session among many is enough; quiet only after the last stops", async () => {
      updateProjects([
        { name: "Meridian", folder: MERIDIAN_FOLDER, lastActiveAt: "2026-07-01T00:00:00Z" },
      ]);
      localStore.set("meridian.activeWorkspace", MERIDIAN_FOLDER);

      let tree = renderWithStages({});
      await new Promise((resolve) => setTimeout(resolve, 0));
      tree = renderWithStages({});
      const onSessionsChange = stageOnSessionsChange(tree, MERIDIAN_FOLDER)!;

      onSessionsChange([
        { id: "a", harness: "claude", folder: MERIDIAN_FOLDER, status: "live" },
        { id: "b", harness: "codex", folder: MERIDIAN_FOLDER, status: "working" },
        { id: "c", harness: "grok", folder: MERIDIAN_FOLDER, status: "live" },
      ]);
      tree = renderWithStages({});
      expect(projectDot(tree, MERIDIAN_FOLDER)).toBe("working");

      onSessionsChange([
        { id: "a", harness: "claude", folder: MERIDIAN_FOLDER, status: "live" },
        { id: "b", harness: "codex", folder: MERIDIAN_FOLDER, status: "live" },
        { id: "c", harness: "grok", folder: MERIDIAN_FOLDER, status: "live" },
      ]);
      tree = renderWithStages({});
      expect(projectDot(tree, MERIDIAN_FOLDER)).toBe("idle");
    });

    it("aggregates workspace folder path variants to the same project", async () => {
      updateProjects([
        { name: "Meridian", folder: MERIDIAN_FOLDER, lastActiveAt: "2026-07-01T00:00:00Z" },
      ]);
      // Open-folder entry uses a case/slash variant of the registry folder.
      localStore.set("meridian.activeWorkspace", "c:/Projects/Meridian/");

      let tree = renderWithStages({});
      await new Promise((resolve) => setTimeout(resolve, 0));
      tree = renderWithStages({});

      // Stage is keyed by the open-folder string from workspace state.
      const openFolder =
        railProps(tree).workspaceState?.activeFolder ?? "c:/Projects/Meridian/";
      const onSessionsChange = stageOnSessionsChange(tree, openFolder);
      expect(onSessionsChange).toBeTruthy();

      onSessionsChange!([
        {
          id: "term-meridian-claude",
          harness: "claude",
          folder: "c:/Projects/Meridian/",
          status: "working",
        },
      ]);
      tree = renderWithStages({});
      expect(projectDot(tree, MERIDIAN_FOLDER)).toBe("working");
    });

    it("keeps attention above idle and below working", async () => {
      updateProjects([
        { name: "Meridian", folder: MERIDIAN_FOLDER, lastActiveAt: "2026-07-01T00:00:00Z" },
      ]);
      localStore.set("meridian.activeWorkspace", MERIDIAN_FOLDER);

      let tree = renderWithStages({});
      await new Promise((resolve) => setTimeout(resolve, 0));
      tree = renderWithStages({});
      const onSessionsChange = stageOnSessionsChange(tree, MERIDIAN_FOLDER)!;

      onSessionsChange([
        { id: "a", harness: "claude", folder: MERIDIAN_FOLDER, status: "attention" },
      ]);
      tree = renderWithStages({});
      expect(projectDot(tree, MERIDIAN_FOLDER)).toBe("attention");

      onSessionsChange([
        { id: "a", harness: "claude", folder: MERIDIAN_FOLDER, status: "attention" },
        { id: "b", harness: "codex", folder: MERIDIAN_FOLDER, status: "working" },
      ]);
      tree = renderWithStages({});
      expect(projectDot(tree, MERIDIAN_FOLDER)).toBe("working");
    });
  });
  describe("what mounts, and where", () => {
    const PROJECTS = [
      { name: "Meridian", key: "meridian", folder: MERIDIAN_FOLDER, createdAt: "", lastActiveAt: "" },
      { name: "Next", key: "next", folder: NEXT_FOLDER, createdAt: "", lastActiveAt: "" },
    ];

    it("holds back every terminal stage and the terminal socket until terminals are wanted", () => {
      const mount = (terminals?: boolean) => {
        resetHooks();
        useTerminalLifecycleSpy.mockClear();
        const tree = MissionControl({ active: false, surfaceView: "projects", ...(terminals === undefined ? {} : { terminals }) });
        runPendingEffects();
        return tree;
      };

      const held = mount(false);
      expect(stageFlags(held)).toEqual([]);
      expect(useTerminalLifecycleSpy.mock.calls[0][0]).toMatchObject({ enabled: false });
      // The rail and the rest of the cockpit still mount: Settings lives here.
      expect(railProps(held)).toBeTruthy();

      const opened = mount(true);
      expect(stageFlags(opened).map(({ key }) => key)).toEqual([MERIDIAN_FOLDER]);
      expect(useTerminalLifecycleSpy.mock.calls[0][0]).toMatchObject({ enabled: true });

      // A caller that says nothing gets its stages.
      expect(stageFlags(mount()).map(({ key }) => key)).toEqual([MERIDIAN_FOLDER]);
      expect(useTerminalLifecycleSpy.mock.calls[0][0]).toMatchObject({ enabled: true });
    });

    it("portals Settings to the document body and opens Projects first", async () => {
      const body = { nodeType: 1 };
      vi.stubGlobal("document", { body });
      settingsStoreForTests.reset();
      updateProjects(PROJECTS);
      try {
        renderWithStages({});
        await new Promise((resolve) => setTimeout(resolve, 0));
        openSettings();
        let portal: any;
        const tree = renderWithStages({});
        walk(tree, (node) => {
          if (node.children?.type === SettingsWindow) portal = node;
        });
        expect(portal?.containerInfo).toBe(body);
        expect(portal?.children.props.projects.type).toBe(ProjectsSettings);
        expect(portal?.children.props.projects.props.projects).toEqual(PROJECTS);
        expect(portal?.children.props.projects.props.activeFolder).toBe(MERIDIAN_FOLDER);

        expect(portal.children.props.projects.props.onCloseProject).toBe(railProps(tree).onCloseProject);
        const settingsTree = SettingsWindow(portal.children.props);
        let first: string | undefined;
        let current: string | undefined;
        // The section list is a mapped array inside its parent's children.
        const walkDeep = (node: any): void => {
          if (!node) return;
          if (Array.isArray(node)) return node.forEach(walkDeep);
          const section = node.props?.["data-settings-section"];
          if (section) first ??= section;
          if (node.props?.["aria-current"] === "true") current = section;
          walkDeep(node.props?.children);
        };
        walkDeep(settingsTree);
        expect(first).toBe("projects");
        expect(current).toBe("projects");
      } finally {
        settingsStoreForTests.reset();
        vi.unstubAllGlobals();
      }
    });
  });
});
