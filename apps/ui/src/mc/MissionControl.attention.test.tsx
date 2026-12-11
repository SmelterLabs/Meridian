/**
 * I-WIRE-U: mounted attention navigation integration. The rail summary is a
 * stub (its rows are covered by McRail/AttentionSummary suites); these tests
 * exercise MissionControl's navigation contract with deliberately DIFFERENT
 * panel ids and PTY ids (panel-A vs pty-B), synthetic stage handles and the
 * mocked transport, proving: click = navigation only (no pty_start, no claim,
 * no worker-activity mutation), cross-project focus by session id, the single
 * pending intent for cold workspaces with observation-only bootstrap and no
 * resurrect, supersession by ordinary navigation, and revalidation when the
 * target exits while awaiting.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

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
    for (const cb of listeners[event.type] ?? []) cb(event);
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
  setItem: (key: string, value: string) => void localStore.set(key, value),
  removeItem: (key: string) => void localStore.delete(key),
};

const invokeMock = vi.fn().mockResolvedValue([]);
const reloadProjectsBridgeMock = vi.fn().mockResolvedValue(undefined);
const getProfilesMock = vi.fn();
const fillDefaultFleetMock = vi.fn();

vi.mock("../transport", () => ({
  getTransport: () => ({
    call: (...args: unknown[]) => invokeMock(...args),
    subscribe: vi.fn(async () => () => {}),
  }),
}));

vi.mock("../settings/bridgeClient", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../settings/bridgeClient")
  >()),
  reloadProjectsBridge: (...args: unknown[]) => reloadProjectsBridgeMock(...args),
}));

vi.mock("../transport/profiles", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../transport/profiles")>()),
  getProfiles: (...args: unknown[]) => getProfilesMock(...args),
}));

vi.mock("./defaultFleet", () => ({
  fillDefaultFleet: (...args: unknown[]) => fillDefaultFleetMock(...args),
}));

vi.mock("./McRail", () => ({
  McRail: (props: any) => ({ type: "McRailMock", props }),
}));

const terminalStageMock = vi.fn((props: any) => ({ type: "TerminalStageMock", props }));
vi.mock("./TerminalStage", () => ({
  TerminalStage: (props: any) => terminalStageMock(props),
}));

const reattachMock = vi.fn().mockResolvedValue([]);
vi.mock("./reattach", () => ({
  reattachOnMount: (...args: unknown[]) => reattachMock(...args),
  reopenPlan: vi.fn(() => []),
}));

const resurrectMock = vi.fn().mockResolvedValue(undefined);
vi.mock("./resurrect", () => ({
  resurrectWorkspace: (...args: unknown[]) => resurrectMock(...args),
}));

const terminalLifecycleMock = vi.fn((_options: any) => ({
  sessions: [],
  setSessions: vi.fn(),
  activeId: null,
  setActiveId: vi.fn(),
}));
vi.mock("./useTerminalLifecycle", () => ({
  useTerminalLifecycle: (options: any) => terminalLifecycleMock(options),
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

import { MissionControl } from "./MissionControl";
import { ProjectsSettings } from "../settings/ProjectsSettings";
import { SettingsWindow } from "../settings/SettingsWindow";
import { openSettings, settingsStoreForTests } from "../settings/settingsStore";
import { HOME_BASE_FOLDER } from "./homeBase";
import {
  publishSeatRoster,
  resetSeatRosterForTesting,
} from "./seatPresentation";

const ATLAS_FOLDER = "C:\\dev\\Atlas";
const BOLT_FOLDER = "C:\\dev\\Bolt";
const HOME_FOLDER = "C:\\Users\\dev\\HomeBase";

const PROJECTS = [
  {
    name: "Atlas",
    key: "atlas",
    folder: ATLAS_FOLDER,
    createdAt: "",
    lastActiveAt: "",
    layout: "sibling",
    workers: [{ id: "atlas-w1", harness: "claude", folder: "C:\\dev\\Atlas-claude", label: "Worker 1" }],
  },
  {
    name: "Bolt",
    key: "bolt",
    folder: BOLT_FOLDER,
    createdAt: "",
    lastActiveAt: "",
    layout: "nested",
    workers: [{ id: "bolt-w1", harness: "codex", folder: "C:\\dev\\Bolt\\w1", label: "Worker 1" }],
  },
];

function resetHooks() {
  stateCursor = 0;
  refCursor = 0;
  effectCursor = 0;
  memoCursor = 0;
  pendingEffects = [];
}

function walk(node: any, visit: (node: any) => void) {
  if (!node) return;
  if (Array.isArray(node)) {
    node.forEach((child) => walk(child, visit));
    return;
  }
  visit(node);
  walk(node.props?.children, visit);
}

function attachStageHandles(tree: any, handles: Record<string, unknown>) {
  walk(tree, (node) => {
    if (typeof node.props?.children?.props?.stageRef === "function") {
      const folder = node.key as string;
      node.props.children.props.stageRef(handles[folder] ?? null);
    }
  });
}

function runPendingEffects() {
  const toRun = pendingEffects;
  pendingEffects = [];
  toRun.forEach((effect) => effect());
}

function render(handles: Record<string, unknown> = {}) {
  resetHooks();
  const tree = MissionControl({ active: true, surfaceView: "projects" });
  attachStageHandles(tree, handles);
  runPendingEffects();
  return tree;
}

function railProps(tree: any): any {
  let props: any = null;
  walk(tree, (node) => {
    if (node.props?.onFocusAttentionSession) props = node.props;
  });
  return props;
}

function stagePropsFor(tree: any, folder: string): any {
  let found: any = null;
  walk(tree, (node) => {
    if (node.key === folder && node.props?.children?.props?.onSessionsChange) {
      found = node.props.children.props;
    }
  });
  return found;
}

function panelWithSession(sessionId: string, panelId: string, generation?: string) {
  const setActive = vi.fn();
  return {
    panel: {
      id: panelId,
      api: { setActive },
      params: { sessionId, folder: sessionId, ...(generation ? { generation } : {}) },
    },
    setActive,
  };
}

function stageHandle(panels: any[]) {
  return {
    addTerminal: vi.fn(),
    tidy: vi.fn(),
    getApi: () => ({ panels, getPanel: (id: string) => panels.find((p) => p.id === id) }),
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function transportCommands(): string[] {
  return invokeMock.mock.calls.map((call) => String(call[0]));
}

describe("MissionControl attention navigation (I-WIRE-U)", () => {
  beforeEach(() => {
    for (const key of Object.keys(listeners)) delete listeners[key];
    rafCallbacks = [];
    rafId = 0;
    states = [];
    refs = [];
    depsByEffect = [];
    depsByMemo = [];
    memoValues = [];
    localStore.clear();
    localStore.set("meridian.activeWorkspace", ATLAS_FOLDER);
    invokeMock.mockReset();
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "projects_list") return Promise.resolve(PROJECTS as any);
      return Promise.resolve([]);
    });
    reattachMock.mockReset();
    reattachMock.mockResolvedValue([]);
    resurrectMock.mockReset();
    resurrectMock.mockResolvedValue(undefined);
    resetSeatRosterForTesting();
  });

  it("holds back every terminal stage and the terminal socket until terminals are wanted", async () => {
    const stages = (tree: any) => {
      const found: any[] = [];
      walk(tree, (node) => {
        if (typeof node.props?.children?.props?.stageRef === "function") found.push(node);
      });
      return found;
    };
    const mount = (terminals?: boolean) => {
      resetHooks();
      terminalLifecycleMock.mockClear();
      const tree = MissionControl({ active: false, surfaceView: "projects", ...(terminals === undefined ? {} : { terminals }) });
      runPendingEffects();
      return tree;
    };

    const held = mount(false);
    expect(stages(held)).toEqual([]);
    expect(terminalLifecycleMock.mock.calls[0][0]).toMatchObject({ enabled: false });
    // The rail and the rest of the cockpit still mount: Settings lives here.
    expect(railProps(held)).toBeTruthy();

    const opened = mount(true);
    expect(stages(opened).map((node) => node.key)).toEqual([ATLAS_FOLDER]);
    expect(terminalLifecycleMock.mock.calls[0][0]).toMatchObject({ enabled: true });

    // A caller that says nothing (the desktop cockpit before this prop existed) gets its stages.
    expect(stages(mount()).map((node) => node.key)).toEqual([ATLAS_FOLDER]);
    expect(terminalLifecycleMock.mock.calls[0][0]).toMatchObject({ enabled: true });
  });

  it("portals Settings to the document body and opens Projects first", async () => {
    const body = { nodeType: 1 };
    vi.stubGlobal("document", { body });
    settingsStoreForTests.reset();
    try {
      render();
      await flush();
      openSettings();
      let portal: any;
      walk(render(), (node) => {
        if (node.children?.type === SettingsWindow) portal = node;
      });
      expect(portal?.containerInfo).toBe(body);
      expect(portal?.children.props.projects.type).toBe(ProjectsSettings);
      expect(portal?.children.props.projects.props.projects).toEqual(PROJECTS);

      const window = SettingsWindow(portal.children.props);
      let first: string | undefined;
      walk(window, (node) => {
        if (node.props?.["data-settings-section"]) first ??= node.props["data-settings-section"];
      });
      expect(first).toBe("projects");
      let active: string | undefined;
      walk(window, (node) => {
        if (node.props?.["aria-current"] === "true") active = node.props["data-settings-section"];
      });
      expect(active).toBe("projects");
      const seats = [{ id: "bolt-w1", standby: true }];
      await portal.children.props.projects.props.onSaveEligibility(BOLT_FOLDER, seats);
      expect(invokeMock).toHaveBeenCalledWith("projects_set_seat_eligibility", { projectFolder: BOLT_FOLDER, seats });
    } finally {
      settingsStoreForTests.reset();
      vi.unstubAllGlobals();
    }
  });

  it("focuses the exact PTY session's panel in the owning other project, without any start or claim", async () => {
    publishSeatRoster({
      workers: [],
      profiles: [],
      ptySessions: [
        {
          id: "pty-B",
          folder: "C:\\dev\\Bolt\\w1",
          alive: true,
          registeredSeat: { projectFolder: BOLT_FOLDER, seatId: "bolt-w1" },
        },
      ],
    } as any);
    let tree = render();
    await flush();
    // Open Bolt's workspace, then return to Atlas: Bolt's stage stays mounted
    // while Atlas is active — the cross-project click scenario.
    railProps(tree).onSwitchWorkspace(BOLT_FOLDER);
    tree = render();
    // A panel whose PANEL id differs from the PTY id: focus must resolve by
    // params.sessionId, never by Dockview panel id.
    const { panel, setActive } = panelWithSession("pty-B", "panel-A");
    const boltStage = stageHandle([panel]);
    tree = render({ [BOLT_FOLDER]: boltStage });
    railProps(tree).onSwitchWorkspace(ATLAS_FOLDER);
    tree = render({ [BOLT_FOLDER]: boltStage });

    railProps(tree).onFocusAttentionSession("pty-B");

    expect(setActive).toHaveBeenCalledTimes(1);
    // The navigation switched back to the owning workspace.
    expect(invokeMock.mock.calls.some((call) => call[0] === "projects_touch" && call[1]?.folder === BOLT_FOLDER)).toBe(true);
    // Navigation only: no PTY start, no claim, no worker-activity mutation.
    expect(transportCommands()).toEqual(
      expect.not.arrayContaining(["pty_start", "pty_claim", "worker-activity"]),
    );
    expect(reattachMock).not.toHaveBeenCalled();
  });

  it("a click for an unmounted cross-project target stores one intent: observe-only bootstrap, no resurrect, fulfillment on registration", async () => {
    publishSeatRoster({
      workers: [],
      profiles: [],
      ptySessions: [
        {
          id: "pty-B",
          folder: "C:\\dev\\Bolt\\w1",
          alive: true,
          registeredSeat: { projectFolder: BOLT_FOLDER, seatId: "bolt-w1" },
        },
      ],
    } as any);
    let tree = render();
    await flush();
    tree = render();
    railProps(tree).onFocusAttentionSession("pty-B");
    expect(transportCommands()).toEqual(
      expect.not.arrayContaining(["pty_start", "pty_claim", "worker-activity"]),
    );

    // The workspace switch landed; Bolt's stage now exists and bootstraps.
    tree = render();
    const { panel, setActive } = panelWithSession("pty-B", "panel-B");
    const boltStage = stageHandle([panel]);
    tree = render({ [BOLT_FOLDER]: boltStage });
    const boltStageProps = stagePropsFor(tree, BOLT_FOLDER);
    expect(boltStageProps).toBeTruthy();
    // The daemon's live answer carries the exact target, so the intent
    // survives the bootstrap for its staggered observer mount.
    reattachMock.mockResolvedValue([
      { id: "pty-B", harness: "codex", folder: "C:\\dev\\Bolt\\w1", model: "", bufferB64: "", alive: true, registeredSeat: { projectFolder: BOLT_FOLDER, seatId: "bolt-w1" } },
    ]);
    await boltStageProps.bootstrap(boltStage, { isCurrent: () => true });

    // Attention-originated cold bootstrap: observation-only attach, and no
    // resurrect manufacturing a replacement process.
    expect(reattachMock).toHaveBeenCalledTimes(1);
    expect(reattachMock.mock.calls[0][5]).toBe("observe");
    expect(resurrectMock).not.toHaveBeenCalled();

    // Stage registration (onSessionsChange) fulfills the pending intent.
    boltStageProps.onSessionsChange([{ id: "pty-B", folder: "C:\\dev\\Bolt\\w1" } as any]);
    expect(setActive).toHaveBeenCalledTimes(1);
    expect(transportCommands()).toEqual(
      expect.not.arrayContaining(["pty_start", "pty_claim", "worker-activity"]),
    );
  });

  it("ordinary navigation supersedes the intent: a late bootstrap from the other project cannot steal focus", async () => {
    publishSeatRoster({
      workers: [],
      profiles: [],
      ptySessions: [
        {
          id: "pty-B",
          folder: "C:\\dev\\Bolt\\w1",
          alive: true,
          registeredSeat: { projectFolder: BOLT_FOLDER, seatId: "bolt-w1" },
        },
      ],
    } as any);
    let tree = render();
    await flush();
    tree = render();
    railProps(tree).onFocusAttentionSession("pty-B");

    // The user navigates elsewhere (Atlas → back) before Bolt resolves.
    tree = render();
    railProps(tree).onSwitchWorkspace(ATLAS_FOLDER);

    // Bolt's stage completes late; its panel exists but must NOT activate.
    // The panel asserted against is the SAME one mounted on the stage.
    const late = panelWithSession("pty-B", "panel-late");
    const boltStage = stageHandle([late.panel]);
    tree = render({ [BOLT_FOLDER]: boltStage });
    const boltStageProps = stagePropsFor(tree, BOLT_FOLDER);
    await boltStageProps.bootstrap(boltStage, { isCurrent: () => true });
    boltStageProps.onSessionsChange([{ id: "pty-B", folder: "C:\\dev\\Bolt\\w1" } as any]);
    expect(late.setActive).not.toHaveBeenCalled();
  });

  it("a target that exits while awaiting is reported honestly, never focused as a different process", async () => {
    publishSeatRoster({
      workers: [],
      profiles: [],
      ptySessions: [
        {
          id: "pty-B",
          folder: "C:\\dev\\Bolt\\w1",
          alive: true,
          registeredSeat: { projectFolder: BOLT_FOLDER, seatId: "bolt-w1" },
        },
      ],
    } as any);
    let tree = render();
    await flush();
    tree = render();
    railProps(tree).onFocusAttentionSession("pty-B");

    // The target dies while the workspace bootstraps.
    publishSeatRoster({
      workers: [],
      profiles: [],
      ptySessions: [
        {
          id: "pty-B",
          folder: "C:\\dev\\Bolt\\w1",
          alive: false,
          registeredSeat: { projectFolder: BOLT_FOLDER, seatId: "bolt-w1" },
        },
      ],
    } as any);
    const gone = panelWithSession("pty-B", "panel-gone");
    const boltStage = stageHandle([gone.panel]);
    tree = render({ [BOLT_FOLDER]: boltStage });
    const boltStageProps = stagePropsFor(tree, BOLT_FOLDER);
    await boltStageProps.bootstrap(boltStage, { isCurrent: () => true });
    boltStageProps.onSessionsChange([{ id: "pty-B", folder: "C:\\dev\\Bolt\\w1" } as any]);
    expect(gone.setActive).not.toHaveBeenCalled();

    // The bounded notice surfaces through the rail: the daemon's empty live
    // answer settles the intent honestly during the cold bootstrap.
    const after = render({ [BOLT_FOLDER]: boltStage });
    expect(String(railProps(after).attentionNotice ?? "")).toContain("could not be focused");
    expect(transportCommands()).toEqual(
      expect.not.arrayContaining(["pty_start", "pty_claim", "worker-activity"]),
    );
  });

  it("a cold bootstrap whose live answer does not carry the target settles honestly — a stale roster row cannot keep the intent alive", async () => {
    // The shared roster still lists the target as alive (an older snapshot)…
    publishSeatRoster({
      workers: [],
      profiles: [],
      ptySessions: [
        {
          id: "pty-B",
          folder: "C:\\dev\\Bolt\\w1",
          alive: true,
          registeredSeat: { projectFolder: BOLT_FOLDER, seatId: "bolt-w1" },
        },
      ],
    } as any);
    let tree = render();
    await flush();
    tree = render();
    railProps(tree).onFocusAttentionSession("pty-B");

    // …but the daemon's authoritative live answer for the bootstrap names a
    // DIFFERENT session: no staggered mount can carry the target.
    reattachMock.mockResolvedValue([
      { id: "pty-OTHER", harness: "codex", folder: "C:\\dev\\Bolt\\w1", model: "", bufferB64: "", alive: true, registeredSeat: { projectFolder: BOLT_FOLDER, seatId: "bolt-w1" } },
    ]);
    const other = panelWithSession("pty-OTHER", "panel-other");
    const boltStage = stageHandle([other.panel]);
    tree = render({ [BOLT_FOLDER]: boltStage });
    const boltStageProps = stagePropsFor(tree, BOLT_FOLDER);
    await boltStageProps.bootstrap(boltStage, { isCurrent: () => true });

    const after = render({ [BOLT_FOLDER]: boltStage });
    expect(String(railProps(after).attentionNotice ?? "")).toContain("could not be focused");
    // The intent is cleared: a later registration of the target's panel can
    // no longer activate anything (and a different panel never did).
    boltStageProps.onSessionsChange([{ id: "pty-OTHER", folder: "C:\\dev\\Bolt\\w1" } as any]);
    expect(other.setActive).not.toHaveBeenCalled();
    expect(transportCommands()).toEqual(
      expect.not.arrayContaining(["pty_start", "pty_claim", "worker-activity"]),
    );
  });

  it("a same-id different-generation incarnation does not satisfy the intent: no focus, bounded notice", async () => {
    // Clicked incarnation carries generation g1.
    publishSeatRoster({
      workers: [],
      profiles: [],
      ptySessions: [
        {
          id: "pty-B",
          folder: "C:\\dev\\Bolt\\w1",
          alive: true,
          generation: "g1",
          registeredSeat: { projectFolder: BOLT_FOLDER, seatId: "bolt-w1" },
        },
      ],
    } as any);
    let tree = render();
    await flush();
    tree = render();
    railProps(tree).onFocusAttentionSession("pty-B");

    // The daemon's authoritative answer carries the SAME id under a NEW
    // generation: a replacement incarnation, not the clicked process.
    reattachMock.mockResolvedValue([
      { id: "pty-B", harness: "codex", folder: "C:\\dev\\Bolt\\w1", model: "", bufferB64: "", alive: true, generation: "g2" },
    ]);
    const replacement = panelWithSession("pty-B", "panel-replacement");
    const boltStage = stageHandle([replacement.panel]);
    tree = render({ [BOLT_FOLDER]: boltStage });
    const boltStageProps = stagePropsFor(tree, BOLT_FOLDER);
    await boltStageProps.bootstrap(boltStage, { isCurrent: () => true });

    const after = render({ [BOLT_FOLDER]: boltStage });
    expect(String(railProps(after).attentionNotice ?? "")).toContain("could not be focused");
    expect(replacement.setActive).not.toHaveBeenCalled();
    expect(transportCommands()).toEqual(
      expect.not.arrayContaining(["pty_start", "pty_claim", "worker-activity"]),
    );
  });

  it("an attention cold bootstrap passes its exact target and token guard to the shared reattach helper", async () => {
    publishSeatRoster({
      workers: [],
      profiles: [],
      ptySessions: [
        {
          id: "pty-B",
          folder: "C:\\dev\\Bolt\\w1",
          alive: true,
          generation: "g1",
          registeredSeat: { projectFolder: BOLT_FOLDER, seatId: "bolt-w1" },
        },
      ],
    } as any);
    let tree = render();
    await flush();
    tree = render();
    railProps(tree).onFocusAttentionSession("pty-B");
    // The authoritative answer carries the exact incarnation, so the intent
    // stays alive after the bootstrap.
    reattachMock.mockResolvedValue([
      { id: "pty-B", harness: "codex", folder: "C:\\dev\\Bolt\\w1", model: "", bufferB64: "", alive: true, generation: "g1", registeredSeat: { projectFolder: BOLT_FOLDER, seatId: "bolt-w1" } },
    ]);
    tree = render({ [BOLT_FOLDER]: stageHandle([]) });
    const boltStageProps = stagePropsFor(tree, BOLT_FOLDER);
    await boltStageProps.bootstrap(stageHandle([]), { isCurrent: () => true });

    // The parent bound the helper to the exact clicked incarnation with a
    // token guard; the real filtering is proven by the reattach suite.
    expect(reattachMock).toHaveBeenCalledTimes(1);
    const only = reattachMock.mock.calls[0][6] as
      | { sessionId: string; generation?: string; registeredSeat?: { projectFolder: string; seatId: string } | null; stillWanted: () => boolean }
      | undefined;
    expect(only).toBeTruthy();
    expect(only?.sessionId).toBe("pty-B");
    expect(only?.generation).toBe("g1");
    expect(only?.registeredSeat).toEqual({ projectFolder: BOLT_FOLDER, seatId: "bolt-w1" });
    expect(only?.stillWanted()).toBe(true);
    // Clearing the intent flips the guard: late attention work stops.
    railProps(tree).onSwitchWorkspace(ATLAS_FOLDER);
    expect(only?.stillWanted()).toBe(false);
  });

  it("a panel of the same id but a different mounted generation never receives focus", async () => {
    publishSeatRoster({
      workers: [],
      profiles: [],
      ptySessions: [
        {
          id: "pty-B",
          folder: "C:\\dev\\Bolt\\w1",
          alive: true,
          generation: "g1",
          registeredSeat: { projectFolder: BOLT_FOLDER, seatId: "bolt-w1" },
        },
      ],
    } as any);
    // Open Bolt, mount a panel of pty-B under generation g2 (a replacement),
    // then return to Atlas so the click arrives cross-project.
    const replacement = panelWithSession("pty-B", "panel-replaced", "g2");
    const boltStage = stageHandle([replacement.panel]);
    let tree = render();
    await flush();
    railProps(tree).onSwitchWorkspace(BOLT_FOLDER);
    tree = render({ [BOLT_FOLDER]: boltStage });
    railProps(tree).onSwitchWorkspace(ATLAS_FOLDER);
    tree = render({ [BOLT_FOLDER]: boltStage });
    railProps(tree).onFocusAttentionSession("pty-B");

    expect(replacement.setActive).not.toHaveBeenCalled();
    const after = render({ [BOLT_FOLDER]: boltStage });
    expect(String(railProps(after).attentionNotice ?? "")).toContain("no longer the same process");
    expect(transportCommands()).toEqual(
      expect.not.arrayContaining(["pty_start", "pty_claim", "worker-activity"]),
    );
  });

  it("reports the registry read as pending until the first read settles", async () => {
    let releaseProjects!: (value: unknown) => void;
    const gate = new Promise<unknown>((resolve) => {
      releaseProjects = resolve;
    });
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "projects_list") return gate as any;
      return Promise.resolve([]);
    });
    let tree = render();
    expect(railProps(tree).projectsPending).toBe(true);
    releaseProjects(PROJECTS as any);
    await flush();
    tree = render();
    expect(railProps(tree).projectsPending).toBe(false);
  });

  it("a live target absent from an already-bootstrapped current workspace settles immediately instead of dangling", async () => {
    // Bolt is the ACTIVE workspace and has bootstrapped once (empty stage).
    localStore.set("meridian.activeWorkspace", BOLT_FOLDER);
    let tree = render();
    await flush();
    tree = render({ [BOLT_FOLDER]: stageHandle([]) });
    await stagePropsFor(tree, BOLT_FOLDER).bootstrap(stageHandle([]), { isCurrent: () => true });

    publishSeatRoster({
      workers: [],
      profiles: [],
      ptySessions: [
        {
          id: "pty-B",
          folder: "C:\\dev\\Bolt\\w1",
          alive: true,
          registeredSeat: { projectFolder: BOLT_FOLDER, seatId: "bolt-w1" },
        },
      ],
    } as any);
    const boltStage = stageHandle([]);
    tree = render({ [BOLT_FOLDER]: boltStage });
    railProps(tree).onFocusAttentionSession("pty-B");

    const after = render({ [BOLT_FOLDER]: boltStage });
    const notice = String(railProps(after).attentionNotice ?? "");
    expect(notice).toContain("not mounted");
    expect(transportCommands()).toEqual(
      expect.not.arrayContaining(["pty_start", "pty_claim", "worker-activity"]),
    );
  });

  it("a superseded attention bootstrap keeps observation-only attachment and resurrect suppression for its whole run", async () => {
    // Hold the projects promise: the bootstrap is still awaiting it when the
    // superseding navigation lands.
    let releaseProjects!: (value: unknown) => void;
    const projectsGate = new Promise<unknown>((resolve) => {
      releaseProjects = resolve;
    });
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "projects_list") return projectsGate as any;
      return Promise.resolve([]);
    });
    // A freeform target routes to the Home Base workspace even while the
    // registry read is still pending, so the click can precede it.
    publishSeatRoster({
      workers: [],
      profiles: [],
      ptySessions: [{ id: "pty-free", folder: "D:\\Loose", alive: true, terminalKind: "freeform" }],
    } as any);
    let tree = render();
    railProps(tree).onFocusAttentionSession("pty-free");
    // The Home Base stage mounts and its bootstrap STARTS (capturing the
    // attention origin synchronously) while the projects read is pending…
    tree = render({ [HOME_BASE_FOLDER]: stageHandle([]) });
    const homeStageProps = stagePropsFor(tree, HOME_BASE_FOLDER);
    const bootstrapRun = homeStageProps.bootstrap(stageHandle([]), { isCurrent: () => true });
    // …and the user navigates away DURING that await: the pending intent is
    // superseded, but the already-started attention bootstrap must not
    // degrade into an ordinary ownership-claiming/resurrecting one.
    railProps(tree).onSwitchWorkspace(ATLAS_FOLDER);
    releaseProjects(PROJECTS as any);
    await bootstrapRun;

    expect(reattachMock).not.toHaveBeenCalled();
    expect(resurrectMock).not.toHaveBeenCalled();
  });

  it.each(["older-first", "newer-first"])("only the current registry refresh publishes (%s)", async (order) => {
    let tree = render();
    await flush();
    tree = render();
    const releases: Array<(value: unknown) => void> = [];
    invokeMock.mockImplementation((cmd: string) => cmd === "projects_list"
      ? new Promise((resolve) => releases.push(resolve)) : Promise.resolve([]));
    const older = railProps(tree).onRefreshProjects();
    const newer = railProps(tree).onRefreshProjects();
    expect(railProps(render()).projectsPending).toBe(true);
    if (order === "older-first") {
      releases[0]([]);
      await older;
      await flush();
      const pending = railProps(render());
      expect(pending.projectsPending).toBe(true);
      expect(pending.projects).toEqual(PROJECTS);
      releases[1]([PROJECTS[0]]);
      await newer;
    } else {
      releases[1]([PROJECTS[0]]);
      await newer;
      releases[0]([]);
      await older;
    }
    await flush();
    const settled = railProps(render());
    expect(settled.projectsPending).toBe(false);
    expect(settled.projects).toEqual([PROJECTS[0]]);
  });

  it.each([
    { workspace: ATLAS_FOLDER, generation: "g1" },
    { workspace: BOLT_FOLDER, generation: undefined },
  ])("rejects a panel missing a known generation or in the wrong workspace ($workspace/$generation)", async ({ workspace, generation }) => {
    localStore.set("meridian.activeWorkspace", workspace);
    publishSeatRoster({ workers: [], profiles: [], ptySessions: [{
      id: "pty-B", folder: "C:\\dev\\Bolt\\w1", alive: true, generation: "g1",
      registeredSeat: { projectFolder: BOLT_FOLDER, seatId: "bolt-w1" },
    }] } as any);
    let tree = render();
    await flush();
    const target = panelWithSession("pty-B", "wrong-panel", generation);
    const stage = stageHandle([target.panel]);
    tree = render({ [workspace]: stage });
    railProps(tree).onFocusAttentionSession("pty-B");
    expect(target.setActive).not.toHaveBeenCalled();
    expect(railProps(render({ [workspace]: stage })).attentionNotice).toContain("no longer the same process");
  });

  it("an older bootstrap cannot overwrite the newer same-workspace navigation outcome", async () => {
    publishSeatRoster({ workers: [], profiles: [], ptySessions: [
      { id: "pty-B", folder: BOLT_FOLDER, alive: true, generation: "g1", terminalKind: "freeform" },
      { id: "pty-C", folder: BOLT_FOLDER, alive: true, generation: "g2", terminalKind: "freeform" },
    ] } as any);
    let tree = render();
    await flush();
    tree = render();
    railProps(tree).onFocusAttentionSession("pty-B");
    const stage = stageHandle([]);
    tree = render({ [BOLT_FOLDER]: stage });
    let release!: (rows: unknown[]) => void;
    reattachMock.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    const oldBootstrap = stagePropsFor(tree, BOLT_FOLDER).bootstrap(stage, { isCurrent: () => true });
    await flush();
    railProps(tree).onFocusAttentionSession("pty-C");
    const notice = railProps(render({ [BOLT_FOLDER]: stage })).attentionNotice;
    expect(notice).toContain("not mounted");
    release([]);
    await oldBootstrap;
    expect(railProps(render({ [BOLT_FOLDER]: stage })).attentionNotice).toBe(notice);
    const later = panelWithSession("pty-C", "later-panel", "g2");
    tree = render({ [BOLT_FOLDER]: stageHandle([later.panel]) });
    stagePropsFor(tree, BOLT_FOLDER).onSessionsChange([{ id: "pty-C", folder: BOLT_FOLDER }]);
    expect(later.setActive).not.toHaveBeenCalled();
  });

  it("a click for a session no longer listed leaves an honest notice and routes nothing", async () => {
    let tree = render();
    await flush();
    tree = render();
    railProps(tree).onFocusAttentionSession("pty-missing");
    const after = render();
    expect(String(railProps(after).attentionNotice ?? "")).toContain("no longer listed");
    expect(transportCommands()).toEqual(
      expect.not.arrayContaining(["pty_start", "pty_claim", "worker-activity"]),
    );
  });

  it("a freeform terminal in no project routes to the Home Base workspace", async () => {
    publishSeatRoster({
      workers: [],
      profiles: [],
      ptySessions: [{ id: "pty-free", folder: "D:\\Loose", alive: true, terminalKind: "freeform" }],
    } as any);
    let tree = render();
    await flush();
    tree = render();
    const before = localStore.get("meridian.activeWorkspace");
    railProps(tree).onFocusAttentionSession("pty-free");
    // Ordinary navigation happened (workspace switch recorded), no process started.
    expect(localStore.get("meridian.activeWorkspace")).not.toBe(before);
    expect(transportCommands()).toEqual(
      expect.not.arrayContaining(["pty_start", "pty_claim", "worker-activity"]),
    );
  });
});

describe("MissionControl project overlaps entry integration (I-WIRE-U)", () => {
  beforeEach(() => {
    states = [];
    refs = [];
    depsByEffect = [];
    depsByMemo = [];
    memoValues = [];
    localStore.clear();
    localStore.set("meridian.activeWorkspace", ATLAS_FOLDER);
    invokeMock.mockReset();
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "projects_list") return Promise.resolve(PROJECTS as any);
      return Promise.resolve([]);
    });
    resetSeatRosterForTesting();
  });

  function findOverlapsEntry(tree: any): any {
    let found: any = null;
    walk(tree, (node) => {
      if (node.props && "projectKey" in node.props && "projectLabel" in node.props && node.props.onClose === undefined) {
        if (!found) found = node;
      }
    });
    return found;
  }

  it("selects the routing key of the registered active project, independent of any terminal", async () => {
    let tree = render();
    await flush();
    tree = render();
    const entry = findOverlapsEntry(tree);
    expect(entry).toBeTruthy();
    expect(entry.props.projectKey).toBe("atlas");
    expect(entry.props.projectLabel).toBe("Atlas");
  });

  it("an unregistered active workspace gets a disabled entry that sends no request", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "projects_list") {
        // A registry row WITHOUT a routing key: the active workspace stays
        // registered-but-legacy, so the entry is disabled and sends nothing.
        return Promise.resolve([
          { name: "Legacy", folder: HOME_FOLDER, createdAt: "", lastActiveAt: "" },
        ]);
      }
      return Promise.resolve([]);
    });
    localStore.set("meridian.activeWorkspace", HOME_FOLDER);
    let tree = render();
    await flush();
    tree = render();
    const entry = findOverlapsEntry(tree);
    expect(entry.props.projectKey).toBeNull();
    expect(
      transportCommands().filter((cmd) => cmd === "project_overlaps"),
    ).toEqual([]);
  });
});
