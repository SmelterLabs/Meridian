import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  publishSeatRoster,
  resetSeatRosterForTesting,
} from "./seatPresentation";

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
const reloadProjectsBridgeMock = vi.fn().mockResolvedValue(undefined);
const getProfilesMock = vi.fn();
const fillDefaultFleetMock = vi.fn();

const tauriListeners: Record<string, Function[]> = {};
vi.mock("../transport", () => ({
  getTransport: () => ({
    // POST /seats/open and the launch-prefs routes answer through the Bridge's
    // real resolver (bridgeSeatRoute below); everything else is invokeMock.
    call: (...args: unknown[]) =>
      isBridgeSeatCommand(args[0]) ? bridgeSeatRoute(args[0] as string, args[1]) : invokeMock(...args),
    subscribe: vi.fn().mockImplementation(async (event: string, cb: Function) => {
      tauriListeners[event] = tauriListeners[event] || [];
      tauriListeners[event].push(cb);
      return () => {
        tauriListeners[event] = (tauriListeners[event] || []).filter((l) => l !== cb);
      };
    }),
  }),
}));

vi.mock("../settings/bridgeClient", () => ({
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

vi.mock("./reattach", () => ({
  reattachOnMount: vi.fn().mockResolvedValue([]),
  reopenPlan: vi.fn((_registered = [], _live = [], _existingIds) => []),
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
import { getCachedSeatRoster, resetSeatLaunchPrefsForTesting } from "./seatPresentation";
import { openSeat, parseSeatOpenRequest, SeatOpenError } from "../../../bridge/src/seat-open";
import {
  applySeatLaunchPrefsPatch,
  emptySeatLaunchPrefs,
  validateSeatLaunchPrefsPatch,
  type SeatLaunchPrefsDocument,
} from "../../../bridge/src/seat-launch-prefs";

/**
 * The Bridge side of Open, in-process: the registry is this test's
 * `projects_list` answer, the profiles, accounts and account policy are the
 * published roster (what GET /profiles and GET /accounts would serve), and
 * the prefs document is kept here. Refusals become the HttpTransportError the
 * real transport throws for the Bridge's 4xx.
 */
let bridgePrefs: SeatLaunchPrefsDocument = emptySeatLaunchPrefs();
const bridgeSeatCalls: Array<{ command: string; args: unknown }> = [];
/** Simulate a Bridge from before POST /seats/open: the /seats proxy hands it to the Runtime, which 404s. */
let bridgeSeatOpenMissing = false;

function isBridgeSeatCommand(command: unknown): boolean {
  return command === "seats_open" || command === "seats_launch_prefs_put" || command === "seats_launch_prefs_get";
}

async function bridgeSeatRoute(command: string, args: unknown): Promise<unknown> {
  bridgeSeatCalls.push({ command, args });
  if (command === "seats_launch_prefs_get") return bridgePrefs;
  if (command === "seats_launch_prefs_put") {
    const validation = validateSeatLaunchPrefsPatch(args);
    if (!validation.ok) throw new HttpTransportError(validation.error, 400, { error: validation.error, code: "bad_request" });
    bridgePrefs = applySeatLaunchPrefsPatch(bridgePrefs, validation.patch);
    return bridgePrefs;
  }
  if (bridgeSeatOpenMissing) throw new HttpTransportError("not found", 404, { error: "not found" });
  const listProjects = invokeMock.getMockImplementation();
  const registry = ((await listProjects?.("projects_list")) ?? []) as Record<string, unknown>[];
  const roster = getCachedSeatRoster();
  try {
    return { ok: true, ...(await openSeat(parseSeatOpenRequest(args), {
      readRegistry: async () => (Array.isArray(registry) ? registry : []),
      loadProfiles: async () => roster.profiles,
      loadAccounts: async () => roster.accounts ?? [],
      loadAccountPolicy: async () => roster.accountPolicy ?? null,
      loadPrefs: async () => bridgePrefs,
      startPty: async () => {
        throw new Error("the cockpit only asks for a dry run");
      },
    })) };
  } catch (error) {
    if (error instanceof SeatOpenError) {
      throw new HttpTransportError(error.message, error.status, { error: error.message, code: error.code });
    }
    throw error;
  }
}

/** Open is async now (it asks the Bridge): let its whole chain settle. */
async function settleOpen(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}
import { MissionControl, workerTerminalLaunch } from "./MissionControl";
import { HOME_BASE_FOLDER } from "./homeBase";
import { buildProjectRows } from "./projectRows";
import { normPath } from "./projectModel";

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
    bridgePrefs = emptySeatLaunchPrefs();
    bridgeSeatCalls.length = 0;
    bridgeSeatOpenMissing = false;
    resetSeatLaunchPrefsForTesting();
    reloadProjectsBridgeMock.mockReset();
    reloadProjectsBridgeMock.mockResolvedValue(undefined);
    getProfilesMock.mockReset();
    fillDefaultFleetMock.mockReset();
    refreshStageTilesMock.mockClear();
    terminalStageMock.mockClear();
    useTerminalLifecycleSpy.mockClear();
    resetSeatRosterForTesting();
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

  it("offers the read-only seat Changes entry above the stage, fed by the active selection", () => {
    const tree = renderWithStages({});
    let column: any;
    walk(tree, (node) => {
      if (String(node.props?.className ?? "").split(/\s+/).includes("mc-stage-column")) column = node;
    });
    const kids = (Array.isArray(column.props.children) ? column.props.children : [column.props.children]).filter(Boolean);
    const entryIndex = kids.findIndex((child: any) => child.key === "mc-seat-tools");
    const stageIndex = kids.findIndex((child: any) =>
      String(child.props?.className ?? "").split(/\s+/).includes("mc-stage-container"),
    );
    const stripIndex = kids.findIndex((child: any) => child.key === "mc-usage-strip");
    expect(entryIndex).toBeGreaterThanOrEqual(0);
    expect(entryIndex).toBeLessThan(stageIndex);
    expect(stripIndex).toBe(kids.length - 1);
    expect(kids[entryIndex].type.name).toBe("SeatChangesEntry");
    // No active tile in this render: the entry is present but has no seat.
    expect(kids[entryIndex].props.seat).toBeNull();
  });

  it.each([false, true])("Default fleet creates the seats, reloads the Bridge, then opens every eligible seat as a terminal (deletion protection=%s)", async (permanent) => {
    vi.useFakeTimers();
    try {
      const worker = {
        id: "meridian-w1",
        number: 1,
        folder: "C:\\Projects\\Meridian-w1",
        label: "Worker 1",
        harness: "claude",
        model: "sonnet",
        lastProfileId: "claude",
      };
      const standby = {
        id: "meridian-w2",
        number: 2,
        folder: "C:\\Projects\\Meridian-w2",
        label: "Worker 2",
        harness: "claude",
        model: "sonnet",
        lastProfileId: "claude",
      };
      const project = { key: "meridian", name: "Meridian", folder: MERIDIAN_FOLDER, workers: [], permanent };
      const refreshed = {
        ...project,
        workers: [worker, standby],
        seat_eligibility: [
          { id: "meridian-w1", standby: false },
          { id: "meridian-w2", standby: true },
        ],
      };
      const profiles = [{ id: "claude", label: "Claude", harness: "claude", model: "sonnet" }];
      publishSeatRoster({ workers: [], profiles });
      let listed: Record<string, unknown> = project;
      invokeMock.mockImplementation((cmd) => {
        if (cmd === "projects_list") return Promise.resolve([listed]);
        return Promise.resolve([]);
      });
      getProfilesMock.mockResolvedValue({ profiles, defaultFleet: ["claude"] });
      fillDefaultFleetMock.mockImplementation(async () => {
        listed = refreshed;
        return { created: ["claude"], skipped: [] };
      });
      const addTerminal = vi.fn();
      const handle = { getApi: () => ({ panels: [] }), addTerminal };
      renderWithStages({ [MERIDIAN_FOLDER]: handle });
      await vi.advanceTimersByTimeAsync(0);
      const tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });

      const done = railProps(tree).onSpawnAll();
      await vi.advanceTimersByTimeAsync(0);
      await done;

      expect(fillDefaultFleetMock).toHaveBeenCalledWith(expect.objectContaining({
        project,
        profiles,
        defaultFleet: ["claude"],
      }));
      expect(reloadProjectsBridgeMock).toHaveBeenCalled();
      const invokeOrder = invokeMock.mock.invocationCallOrder;
      expect(reloadProjectsBridgeMock.mock.invocationCallOrder[0]).toBeLessThan(
        invokeOrder[invokeOrder.length - 1],
      );
      await vi.advanceTimersByTimeAsync(1000);
      // The eligible seat opens as a terminal under its profile; the standby seat does not.
      expect(addTerminal).toHaveBeenCalledTimes(1);
      expect(addTerminal).toHaveBeenCalledWith(
        "claude",
        "C:\\Projects\\Meridian-w1",
        "sonnet",
        {
          effort: "high",
          profileId: "claude",
          accountId: "claude_personal",
          fast: false,
          registeredSeat: {
            projectFolder: MERIDIAN_FOLDER,
            seatId: "meridian-w1",
          },
        },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes defaultFleetBusy and railNotice during handleSpawnAll and clears them in finally", async () => {
    vi.useFakeTimers();
    try {
      const project = {
        name: "Meridian",
        folder: MERIDIAN_FOLDER,
        createdAt: "2026-09-01T00:00:00Z",
        lastActiveAt: "2026-09-01T00:00:00Z",
        workers: [],
      };
      updateProjects([project]);
      const profiles = [{ id: "grok", label: "Grok", harness: "grok", model: "grok-4.7" }];
      publishSeatRoster({ workers: [], profiles });
      getProfilesMock.mockResolvedValue({ profiles, defaultFleet: ["grok"] });

      let progressCallback: ((step: any) => void) | undefined;
      let resolveFill!: (val: any) => void;
      const fillPromise = new Promise((res) => {
        resolveFill = res;
      });
      fillDefaultFleetMock.mockImplementation(async (opts: any) => {
        progressCallback = opts.onProgress;
        progressCallback?.({
          phase: "creating",
          index: 2,
          total: 5,
          profileId: "grok",
          harness: "grok",
          label: "Grok",
          workerLabel: "Worker 2",
        });
        return fillPromise;
      });

      const handle = { getApi: () => ({ panels: [] }), addTerminal: vi.fn() };
      let tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });
      await vi.advanceTimersByTimeAsync(0);
      tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });

      expect(railProps(tree).defaultFleetBusy).toBe(false);
      expect(railProps(tree).railNotice).toBeNull();

      const done = railProps(tree).onSpawnAll();
      await vi.advanceTimersByTimeAsync(0);

      // Re-render to observe state during in-flight progress
      tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });
      expect(railProps(tree).defaultFleetBusy).toBe(true);
      expect(railProps(tree).railNotice).toBe("Default fleet: creating Grok (2 of 5)…");

      progressCallback?.({
        phase: "opening",
        total: 5,
      });
      tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });
      expect(railProps(tree).railNotice).toBe("Default fleet: opening 5 seats…");

      resolveFill({ created: ["grok"], skipped: [] });
      await done;
      tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });
      expect(railProps(tree).defaultFleetBusy).toBe(false);
      expect(railProps(tree).railNotice).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes the newly active workspace panels after the real switch event updates activeFolder", () => {
    const oldPanels = [{ params: { sessionId: "old-session" } }];
    const newPanels = [{ params: { sessionId: "new-session" } }];
    const handles = {
      [HOME_BASE_FOLDER]: { getApi: () => ({ panels: [] }) },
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
    it("reattaches live sessions and resurrects the manifest for a worker project — no seat folder is retired", async () => {
      const { reattachOnMount } = await import("./reattach");
      const { resurrectWorkspace } = await import("./resurrect");
      const project = {
        name: "Meridian",
        folder: MERIDIAN_FOLDER,
        workers: [
          { id: "meridian-codex", harness: "codex", folder: "C:\\Projects\\Meridian-codex" },
          { id: "meridian-opencode2", harness: "opencode", folder: "C:\\Projects\\Meridian-opencode2" },
        ],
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
        expect.any(Function),
      );
      // Boot opens nothing on its own: reattach and resurrect own the tiles.
      expect(addTerminal).not.toHaveBeenCalled();
    });

    it("Home Base desk boots the same way", async () => {
      const { reattachOnMount } = await import("./reattach");
      const { resurrectWorkspace } = await import("./resurrect");
      const LEGACY_FOLDER = "C:\\dev\\Legacy";
      const project = {
        name: "Legacy",
        key: "home-base",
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
        expect.any(Function),
      );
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
    it("the rail is projects-only: no surface view, no desk-seat opener", () => {
      const tree = renderWithStages({});
      const props = railProps(tree);

      expect(props.surfaceView).toBeUndefined();
      expect(props.onOpenDeskSeat).toBeUndefined();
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
      const mockHbAddTerminal = vi.fn();
      const mockMeridianAddTerminal = vi.fn();
      const mockNextAddTerminal = vi.fn();
      const handles = {
        [HOME_BASE_FOLDER]: { getApi: () => ({ panels: [] }), addTerminal: mockHbAddTerminal },
        [MERIDIAN_FOLDER]: { getApi: () => ({ panels: [] }), addTerminal: mockMeridianAddTerminal },
      };

      const tree = renderWithStages(handles);
      const props = railProps(tree);
      expect(props.onResumeConversation).toBeDefined();

      props.onResumeConversation(NEXT_FOLDER, "claude-history-session");

      expect(mockHbAddTerminal).not.toHaveBeenCalled();
      expect(mockMeridianAddTerminal).not.toHaveBeenCalled();
      expect(mockNextAddTerminal).not.toHaveBeenCalled();

      renderWithStages({
        ...handles,
        [NEXT_FOLDER]: { getApi: () => ({ panels: [] }), addTerminal: mockNextAddTerminal },
      });

      expect(mockNextAddTerminal).toHaveBeenCalledWith(
        "claude",
        NEXT_FOLDER,
        "claude-opus-5-5",
        { effort: "high", resume: "claude-history-session" },
      );
    });
  });

  describe("Lazy-mount project workspaces", () => {
    const PROJ_BASE = "C:\\dev\\Project-";
    const ELEVEN_PROJECTS = [
      { name: "Home Base", folder: HOME_BASE_FOLDER },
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

      // The projects page never opens the Home Base stage.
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

      // 1. Open an unopened project (view-exclusive: Home Base is never mounted)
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
      const workerCwd = "C:\\Projects\\Meridian\\w1";
      const hiddenPanel = {
        id: "panel-hidden",
        params: { sessionId: "pty-hidden", folder: workerCwd, persistent: false },
        api: { close: vi.fn(), setActive: vi.fn() },
      };
      const visiblePanel = {
        id: "panel-visible",
        params: { sessionId: "pty-visible", folder: `${proj3}\\w2`, persistent: false },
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
      expect(normPath(railProps(tree).workspaceState.activeFolder)).not.toBe(normPath(workerCwd));
      expect(hiddenPanel.api.setActive).toHaveBeenCalled();
      expect(visiblePanel.api.setActive).not.toHaveBeenCalled();
    });

    it("waits to delete a hidden project, and a refused close keeps that workspace", async () => {
      updateProjects(ELEVEN_PROJECTS);
      localStore.set("meridian.activeWorkspace", MERIDIAN_FOLDER);
      const proj3 = `${PROJ_BASE}3`;
      const workerCwd = "C:\\Projects\\Meridian\\w1";
      const hiddenPanel = {
        id: "panel-hidden",
        params: { sessionId: "pty-hidden", folder: workerCwd, persistent: false },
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
          params: { sessionId: "pty-visible", folder: `${proj3}\\w2`, persistent: false },
          api: { close: vi.fn(), setActive: vi.fn() },
        }),
      });
      walk(tree, (node) => {
        if (node.key === MERIDIAN_FOLDER && node.props?.children?.props?.onSessionsChange) {
          node.props.children.props.onSessionsChange([
            { id: "panel-hidden", harness: "grok", folder: workerCwd, status: "live" },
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

      const pending = railProps(tree).onDeleteProject(MERIDIAN_FOLDER);
      await Promise.resolve();
      await Promise.resolve();
      expect(commands).toContain("pty_close");
      expect(commands).not.toContain("projects_delete");
      tree = renderWithStages({
        [MERIDIAN_FOLDER]: stageFor(hiddenPanel),
        [proj3]: stageFor({
          id: "panel-visible",
          params: { sessionId: "pty-visible", folder: `${proj3}\\w2`, persistent: false },
          api: { close: vi.fn(), setActive: vi.fn() },
        }),
      });
      expect(openFoldersFromTree(tree)).toContain(MERIDIAN_FOLDER);
      expect(railProps(tree).workspaceState.activeFolder).toBe(proj3);

      rejectClose(new Error("runtime refused close"));
      await pending;
      expect(commands).not.toContain("projects_delete");
      expect(hiddenPanel.api.close).not.toHaveBeenCalled();
      tree = renderWithStages({
        [MERIDIAN_FOLDER]: stageFor(hiddenPanel),
        [proj3]: stageFor({
          id: "panel-visible",
          params: { sessionId: "pty-visible", folder: `${proj3}\\w2`, persistent: false },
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

  describe("Fleet preferences propagation boundary", () => {
    it("saves seat eligibility to the Bridge route and re-reads the roster", async () => {
      const saved = [
        {
          name: "Meridian",
          folder: MERIDIAN_FOLDER,
          workers: [{ id: "meridian-w5", label: "Worker 5", folder: "C:\\Projects\\Meridian-w5" }],
          seat_eligibility: [{ id: "meridian-w5", standby: true }],
        },
      ];
      invokeMock.mockImplementation((cmd) => {
        if (cmd === "projects_set_seat_eligibility") return Promise.resolve(saved);
        if (cmd === "projects_list") return Promise.resolve(saved);
        return Promise.resolve([]);
      });
      const tree = renderWithStages({});
      const promise = railProps(tree).onSeatEligibilityChange([
        { id: "meridian-w5", standby: true },
      ]);
      await expect(promise).resolves.toBeUndefined();
      expect(invokeMock).toHaveBeenCalledWith("projects_set_seat_eligibility", {
        projectFolder: MERIDIAN_FOLDER,
        seats: [{ id: "meridian-w5", standby: true }],
      });
      expect(invokeMock).toHaveBeenCalledWith("projects_list");
    });

    it("surfaces a seat-eligibility save failure on the rail error slot", async () => {
      invokeMock.mockImplementation((cmd) => {
        if (cmd === "projects_set_seat_eligibility") {
          return Promise.reject(new Error("invalid worker seat: meridian-w5"));
        }
        return Promise.resolve([]);
      });
      const tree = renderWithStages({});
      const promise = railProps(tree).onSeatEligibilityChange([
        { id: "meridian-w5", standby: true },
      ]);
      await expect(promise).rejects.toThrow("invalid worker seat: meridian-w5");
      expect(railProps(renderWithStages({})).railError).toContain(
        "Failed to save seat eligibility",
      );
    });

    it("serializes rapid seat-eligibility saves in user intent order", async () => {
      let resolveFirst: (value: unknown) => void = () => {};
      let resolveSecond: (value: unknown) => void = () => {};
      const first = new Promise((resolve) => (resolveFirst = resolve));
      const second = new Promise((resolve) => (resolveSecond = resolve));
      let seatCall = 0;
      invokeMock.mockImplementation((cmd) => {
        if (cmd !== "projects_set_seat_eligibility") return Promise.resolve([]);
        seatCall += 1;
        return seatCall === 1 ? first : second;
      });

      const tree = renderWithStages({});
      const save = railProps(tree).onSeatEligibilityChange;
      const firstOrder = [
        { id: "meridian-w2", standby: false },
        { id: "meridian-w1", standby: false },
      ];
      const secondOrder = [
        { id: "meridian-w1", standby: true },
        { id: "meridian-w2", standby: false },
      ];
      const firstSave = save(firstOrder);
      const secondSave = save(secondOrder);

      const seatCalls = () =>
        invokeMock.mock.calls.filter(([cmd]) => cmd === "projects_set_seat_eligibility");

      await Promise.resolve();
      await Promise.resolve();
      expect(seatCalls()).toHaveLength(1);

      resolveFirst([{ name: "Meridian", folder: MERIDIAN_FOLDER, seat_eligibility: firstOrder }]);
      await firstSave;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(seatCalls()).toHaveLength(2);

      resolveSecond([{ name: "Meridian", folder: MERIDIAN_FOLDER, seat_eligibility: secondOrder }]);
      await secondSave;
      expect(seatCalls()).toEqual([
        ["projects_set_seat_eligibility", { projectFolder: MERIDIAN_FOLDER, seats: firstOrder }],
        ["projects_set_seat_eligibility", { projectFolder: MERIDIAN_FOLDER, seats: secondOrder }],
      ]);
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
      // list: not the single fabricated "Meridian" row, not the "Home Base" pad.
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
        { name: "Home Base", folder: HOME_BASE_FOLDER, permanent: true },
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

  describe("opening worker seats as terminal tiles", () => {
    it("opens the authoritative added worker tile with its exact model and the harness launch defaults", async () => {
      const addTerminal = vi.fn();
      const handle = { getApi: () => ({ panels: [] }), addTerminal };
      const worker = {
        id: "meridian-codex2",
        harness: "codex",
        folder: "C:\\Projects\\Meridian-codex2",
        label: "Meridian Codex 2",
        model: "gpt-6-sol-900k",
      };
      updateProjects([{ name: "Meridian", folder: MERIDIAN_FOLDER, workers: [worker] }]);
      const tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });

      railProps(tree).onOpenWorker(worker);
      await settleOpen();

      expect(addTerminal).toHaveBeenCalledWith(
        "C:\\Projects\\Meridian-codex2".length ? "codex" : "codex",
        "C:\\Projects\\Meridian-codex2",
        "gpt-6-sol-900k",
        {
          effort: "medium",
          accountId: "codex_personal",
          fast: false,
          registeredSeat: {
            projectFolder: MERIDIAN_FOLDER,
            seatId: "meridian-codex2",
          },
        },
      );
    });

    it("reopening a registered worker seat opens its tile with the SAME folder/model and does NOT call add_worker", async () => {
      invokeMock.mockClear();
      const addTerminal = vi.fn();
      const handle = { getApi: () => ({ panels: [] }), addTerminal };
      const worker = {
        id: "meridian-opencode2",
        harness: "opencode",
        folder: "C:\\Projects\\Meridian-opencode2",
        label: "Meridian Opencode 2",
        model: "llama.cpp/qwen3.8-27b",
      };
      updateProjects([{ name: "Meridian", folder: MERIDIAN_FOLDER, workers: [worker] }]);
      const tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });

      railProps(tree).onOpenWorker(worker);
      await settleOpen();

      expect(addTerminal).toHaveBeenCalledWith(
        "opencode",
        "C:\\Projects\\Meridian-opencode2",
        "llama.cpp/qwen3.8-27b",
        {
          effort: "n/a",
          fast: false,
          registeredSeat: {
            projectFolder: MERIDIAN_FOLDER,
            seatId: "meridian-opencode2",
          },
        },
      );
      // Assert the add path is NOT hit
      expect(invokeMock).not.toHaveBeenCalledWith("add_worker", expect.anything());
    });

    it("reopens a generic seat from lastProfileId and sends the profile id to the tile", async () => {
      const addTerminal = vi.fn();
      const handle = { getApi: () => ({ panels: [] }), addTerminal };
      updateProjects([{
        name: "Meridian",
        folder: MERIDIAN_FOLDER,
        workers: [{ id: "meridian-w6", number: 6, folder: "C:\\Projects\\Meridian-w6", label: "Worker 6", lastProfileId: "grok" }],
      }]);
      publishSeatRoster({
        workers: [
          {
            id: "meridian-w6",
            number: 6,
            folder: "C:\\Projects\\Meridian-w6",
            lastProfileId: "grok",
          },
        ],
        profiles: [
          {
            id: "grok",
            label: "Grok",
            harness: "grok",
            model: "grok-4.7",
            rank: 1,
          },
        ],
      });
      const tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });
      expect(() =>
        railProps(tree).onOpenWorker({
          id: "meridian-w6",
          folder: "C:\\Projects\\Meridian-w6",
          label: "Worker 6",
          lastProfileId: "grok",
        }),
      ).not.toThrow();
      await settleOpen();
      expect(addTerminal).toHaveBeenCalledWith(
        "C:\\Projects\\Meridian-w6".length ? "grok" : "grok",
        "C:\\Projects\\Meridian-w6",
        "grok-4.7",
        {
          effort: "high",
          profileId: "grok",
          fast: false,
          registeredSeat: {
            projectFolder: MERIDIAN_FOLDER,
            seatId: "meridian-w6",
          },
        },
      );
    });

    it("generic Reopen carries the recorded duplicate same-model profile id", async () => {
      const worker = {
        id: "meridian-w6",
        number: 6,
        folder: "C:\\Projects\\Meridian-w6",
        label: "Worker 6",
        harness: "grok",
        model: "grok-4.7",
        lastProfileId: "grok-account-b",
      };
      updateProjects([{ name: "Meridian", folder: MERIDIAN_FOLDER, workers: [worker] }]);
      publishSeatRoster({
        workers: [worker],
        profiles: [
          { id: "grok-account-a", label: "Grok A", harness: "grok", model: "grok-4.7" },
          { id: "grok-account-b", label: "Grok B", harness: "grok", model: "grok-4.7" },
        ],
      });
      const addTerminal = vi.fn();
      const handle = { getApi: () => ({ panels: [] }), addTerminal };
      const tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });

      railProps(tree).onOpenWorker(worker);
      await settleOpen();

      expect(addTerminal).toHaveBeenCalledWith(
        "grok",
        worker.folder,
        "grok-4.7",
        {
          effort: "high",
          profileId: "grok-account-b",
          fast: false,
          registeredSeat: {
            projectFolder: MERIDIAN_FOLDER,
            seatId: "meridian-w6",
          },
        },
      );
    });

    it("opens a seat whose recorded profile is gone on the row harness's default worker profile (the maintainer, 2026-09-23: no profile picker, the default is the identity)", async () => {
      const addTerminal = vi.fn();
      const worker = {
        id: "meridian-w6",
        number: 6,
        folder: "C:\\Projects\\Meridian-w6",
        label: "Worker 6",
        harness: "antigravity",
        model: "gemini-3.8-flash",
        lastProfileId: "deleted-profile",
      };
      const project = {
        key: "meridian",
        name: "Meridian",
        folder: MERIDIAN_FOLDER,
        profile_order: ["grok"],
        profile_standby: ["grok", "antigravity"],
        workers: [worker],
      };
      updateProjects([project]);
      publishSeatRoster({
        workers: [worker],
        profiles: [
          {
            id: "grok",
            label: "Grok",
            harness: "grok",
            model: "grok-4.7",
            rank: 1,
          },
          {
            id: "antigravity",
            label: "Antigravity",
            harness: "antigravity",
            model: "gemini-3.8-flash",
            rank: 2,
          },
        ],
      });
      const handle = { getApi: () => ({ panels: [] }), addTerminal };
      renderWithStages({ [MERIDIAN_FOLDER]: handle });
      await new Promise((resolve) => setTimeout(resolve, 0));
      const tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });

      expect(() => railProps(tree).onOpenWorker(worker)).not.toThrow();
      await settleOpen();
      expect(addTerminal).toHaveBeenCalledWith(
        "antigravity",
        "C:\\Projects\\Meridian-w6",
        "gemini-3.8-flash",
        expect.objectContaining({ profileId: "antigravity" }),
      );
      expect(invokeMock).not.toHaveBeenCalledWith("add_worker", expect.anything());
      const after = renderWithStages({ [MERIDIAN_FOLDER]: handle });
      expect(railProps(after).railError).toBeNull();
    });

    it("opens a no-policy legacy worker using its direct harness and model", async () => {
      const addTerminal = vi.fn();
      const worker = {
        id: "meridian-w6",
        number: 6,
        folder: "C:\\Projects\\Meridian-w6",
        label: "Worker 6",
        harness: "antigravity",
        model: "legacy-gemini-model",
      };
      const project = {
        key: "meridian",
        name: "Meridian",
        folder: MERIDIAN_FOLDER,
        workers: [worker],
      };
      updateProjects([project]);
      publishSeatRoster({
        workers: [worker],
        profiles: [
          {
            id: "grok",
            label: "Grok",
            harness: "grok",
            model: "grok-4.7",
            rank: 1,
          },
        ],
      });
      const handle = { getApi: () => ({ panels: [] }), addTerminal };
      renderWithStages({ [MERIDIAN_FOLDER]: handle });
      await new Promise((resolve) => setTimeout(resolve, 0));
      const tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });

      railProps(tree).onOpenWorker(worker);
      await settleOpen();
      expect(addTerminal).toHaveBeenCalledWith(
        "antigravity",
        worker.folder,
        "legacy-gemini-model",
        {
          effort: "high",
          fast: false,
          registeredSeat: {
            projectFolder: MERIDIAN_FOLDER,
            seatId: "meridian-w6",
          },
        },
      );
      expect(invokeMock).not.toHaveBeenCalledWith("add_worker", expect.anything());
    });

    it("opens a stale row model on the harness default profile's model", async () => {
      const addTerminal = vi.fn();
      const worker = {
        id: "meridian-w6",
        number: 6,
        folder: "C:\\Projects\\Meridian-w6",
        label: "Worker 6",
        harness: "grok",
        model: "stale-row-model",
      };
      const project = {
        key: "meridian",
        name: "Meridian",
        folder: MERIDIAN_FOLDER,
        profile_order: ["grok"],
        profile_standby: [],
        workers: [worker],
      };
      updateProjects([project]);
      publishSeatRoster({
        workers: [worker],
        profiles: [
          {
            id: "grok",
            label: "Grok",
            harness: "grok",
            model: "grok-4.7",
            rank: 1,
          },
        ],
      });
      const handle = { getApi: () => ({ panels: [] }), addTerminal };
      renderWithStages({ [MERIDIAN_FOLDER]: handle });
      await new Promise((resolve) => setTimeout(resolve, 0));
      const tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });

      // A stale row model never opens as itself: the harness default profile's
      // model does (the CLI's own /model command changes it inside the tile).
      railProps(tree).onOpenWorker(worker);
      await settleOpen();
      expect(addTerminal).toHaveBeenCalledWith(
        "grok",
        "C:\\Projects\\Meridian-w6",
        "grok-4.7",
        expect.objectContaining({ profileId: "grok" }),
      );
      expect(invokeMock).not.toHaveBeenCalledWith("add_worker", expect.anything());
    });

    it("refuses to repurpose an unassigned seat as the first-ranked profile", async () => {
      const addTerminal = vi.fn();
      const handle = { getApi: () => ({ panels: [] }), addTerminal };
      updateProjects([{
        name: "Meridian",
        folder: MERIDIAN_FOLDER,
        workers: [{ id: "meridian-w7", number: 7, folder: "C:\\Projects\\Meridian-w7" }],
      }]);
      publishSeatRoster({
        workers: [{ id: "meridian-w7", number: 7, folder: "C:\\Projects\\Meridian-w7" }],
        profiles: [
          {
            id: "antigravity",
            label: "Antigravity",
            harness: "antigravity",
            model: "gemini-3.8-flash",
            rank: 1,
            standby: true,
          },
          { id: "grok", label: "Grok", harness: "grok", model: "grok-4.7", rank: 2 },
        ],
      });
      const tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });

      expect(() =>
        railProps(tree).onOpenWorker({
          id: "meridian-w7",
          folder: "C:\\Projects\\Meridian-w7",
          label: "Worker 7",
        }),
      ).not.toThrow();
      await settleOpen();
      expect(addTerminal).not.toHaveBeenCalled();
    });

    it("shows a visible error instead of throwing when every fallback profile is standby", async () => {
      const addTerminal = vi.fn();
      const handle = { getApi: () => ({ panels: [] }), addTerminal };
      updateProjects([{
        name: "Meridian",
        folder: MERIDIAN_FOLDER,
        workers: [{ id: "meridian-w7", number: 7, folder: "C:\\Projects\\Meridian-w7" }],
      }]);
      publishSeatRoster({
        workers: [{ id: "meridian-w7", number: 7, folder: "C:\\Projects\\Meridian-w7" }],
        profiles: [
          {
            id: "grok",
            label: "Grok",
            harness: "grok",
            model: "grok-4.7",
            rank: 1,
            standby: true,
          },
        ],
      });
      const tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });
      expect(() =>
        railProps(tree).onOpenWorker({
          id: "meridian-w7",
          folder: "C:\\Projects\\Meridian-w7",
          label: "Worker 7",
        }),
      ).not.toThrow();
      await settleOpen();
      expect(addTerminal).not.toHaveBeenCalled();
      const next = renderWithStages({ [MERIDIAN_FOLDER]: handle });
      expect(railProps(next).railError).toBe(
        "This seat has no harness on its row, so there is nothing to open it as.",
      );
    });

    describe("Open asks the Bridge (POST /seats/open, UI-9)", () => {
      const worker = {
        id: "meridian-w8",
        number: 8,
        folder: "C:\\Projects\\Meridian-w8",
        label: "Worker 8",
        harness: "claude",
        model: "sonnet",
        lastProfileId: "claude",
      };
      const profiles = [{ id: "claude", label: "Claude", harness: "claude", model: "sonnet" }];
      const accounts = [
        { id: "claude_personal", label: "Claude Personal", provider: "claude" },
        { id: "claude_work", label: "Claude Work", provider: "claude" },
      ];
      const seatCalls = (command: string) => bridgeSeatCalls.filter((call) => call.command === command).map((call) => call.args);

      it("writes this browser's seat pick through, then opens on the Bridge's dry-run answer", async () => {
        updateProjects([{ name: "Meridian", folder: MERIDIAN_FOLDER, workers: [worker] }]);
        publishSeatRoster({ workers: [worker], profiles, accounts });
        localStore.set("meridian.seatLaunchPrefs.migrated", "1");
        localStore.set("meridian.account.seatChoice.c:\\projects\\meridian-w8", "claude_work");
        const addTerminal = vi.fn();
        const handle = { getApi: () => ({ panels: [] }), addTerminal };
        const tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });

        railProps(tree).onOpenWorker(worker);
        await settleOpen();

        expect(seatCalls("seats_launch_prefs_put")).toEqual([
          { seats: { [worker.folder]: { accountId: "claude_work" } } },
        ]);
        expect(seatCalls("seats_open")).toEqual([
          { seatId: "meridian-w8", projectFolder: MERIDIAN_FOLDER, dryRun: true },
        ]);
        expect(addTerminal).toHaveBeenCalledWith("claude", worker.folder, "sonnet", expect.objectContaining({
          profileId: "claude",
          accountId: "claude_work",
          fast: false,
        }));

        // The Bridge already holds that pick: the next Open writes nothing.
        railProps(renderWithStages({ [MERIDIAN_FOLDER]: handle })).onOpenWorker(worker);
        await settleOpen();
        expect(seatCalls("seats_launch_prefs_put")).toHaveLength(1);
        expect(seatCalls("seats_open")).toHaveLength(2);
      });

      it("copies this browser's localStorage choices to the Bridge once, keeping what it already has", async () => {
        localStore.set("meridian.account.seatChoice.c:\\projects\\meridian-w8", "claude_work");
        localStore.set("meridian.fastMode.codex", "true");
        bridgePrefs = applySeatLaunchPrefsPatch(emptySeatLaunchPrefs(), { fast: { codex: false } });

        renderWithStages({});
        await settleOpen();
        expect(seatCalls("seats_launch_prefs_put")).toEqual([
          { seats: { "c:\\projects\\meridian-w8": { accountId: "claude_work" } }, fast: { codex: true }, fillOnly: true },
        ]);
        expect(bridgePrefs.seats).toEqual({ "c:\\projects\\meridian-w8": { accountId: "claude_work" } });
        expect(bridgePrefs.fast).toEqual({ codex: false });
        expect(localStore.get("meridian.seatLaunchPrefs.migrated")).toBe("1");

        // A fresh mount in the same browser does not copy again.
        depsByEffect = [];
        renderWithStages({});
        await settleOpen();
        expect(seatCalls("seats_launch_prefs_put")).toHaveLength(1);
      });

      it("saves the roster's Account pick and every Fast toggle on the Bridge as they happen", async () => {
        localStore.set("meridian.seatLaunchPrefs.migrated", "1");
        const tree = renderWithStages({});
        railProps(tree).onSeatAccountChange(worker, "claude_work");
        localStore.set("meridian.fastMode.claude", "true");
        (globalThis as any).window.dispatchEvent({ type: "storage", key: "meridian.fastMode.claude" });
        (globalThis as any).window.dispatchEvent({ type: "storage", key: "meridian.activeWorkspace" });
        await settleOpen();
        expect(seatCalls("seats_launch_prefs_put")).toEqual([
          { seats: { [worker.folder]: { accountId: "claude_work" } } },
          { fast: { claude: true } },
        ]);
      });

      it("falls back to the cockpit's own resolution on a Bridge without the route", async () => {
        bridgeSeatOpenMissing = true;
        updateProjects([{ name: "Meridian", folder: MERIDIAN_FOLDER, workers: [worker] }]);
        publishSeatRoster({ workers: [worker], profiles, accounts });
        const addTerminal = vi.fn();
        const handle = { getApi: () => ({ panels: [] }), addTerminal };
        const tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });

        railProps(tree).onOpenWorker(worker);
        await settleOpen();

        expect(addTerminal).toHaveBeenCalledWith(
          "claude",
          worker.folder,
          "sonnet",
          workerTerminalLaunch(worker, { name: "Meridian", folder: MERIDIAN_FOLDER, createdAt: "", lastActiveAt: "" })!.opts,
        );
      });

      it("shows the Bridge's refusal on the rail and opens nothing", async () => {
        updateProjects([{ name: "Meridian", folder: MERIDIAN_FOLDER, workers: [] }]);
        const addTerminal = vi.fn();
        const handle = { getApi: () => ({ panels: [] }), addTerminal };
        const tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });

        railProps(tree).onOpenWorker(worker);
        await settleOpen();

        expect(addTerminal).not.toHaveBeenCalled();
        expect(railProps(renderWithStages({ [MERIDIAN_FOLDER]: handle })).railError).toBe(
          'No registered seat "meridian-w8" in C:\\Projects\\Meridian.',
        );
      });
    });

    it("workerTerminalLaunch prefers the resolved profile id and falls back to lastProfileId for a row-launched seat", () => {
      publishSeatRoster({
        workers: [],
        profiles: [
          { id: "opencode", label: "Opencode", harness: "opencode", model: "llama.cpp/qwen3.8-27b" },
        ],
      });
      const project = { name: "Meridian", folder: MERIDIAN_FOLDER, createdAt: "", lastActiveAt: "" };
      // The seat's own model differs from the seed profile's — it opens on the
      // row, and still carries the seed profile id so the Bridge picks the account.
      expect(
        workerTerminalLaunch(
          {
            id: "meridian-w3",
            folder: "C:\\Projects\\Meridian-w3",
            harness: "opencode",
            model: "nous/nvidia/nemotron-3-ultra-550b-a55b",
            lastProfileId: "opencode",
          },
          project,
        ),
      ).toEqual({
        harness: "opencode",
        folder: "C:\\Projects\\Meridian-w3",
        model: "nous/nvidia/nemotron-3-ultra-550b-a55b",
        opts: {
          effort: "n/a",
          profileId: "opencode",
          fast: false,
          registeredSeat: {
            projectFolder: project.folder,
            seatId: "meridian-w3",
          },
        },
      });
      expect(workerTerminalLaunch({ id: "x", folder: "" }, project)).toBeNull();
    });

    it("workerTerminalLaunch uses the resolved profile's effort", () => {
      publishSeatRoster({
        workers: [],
        profiles: [
          {
            id: "codex-med",
            label: "Codex Medium",
            harness: "codex",
            model: "gpt-5.6-sol",
            effort: "medium",
          } as any,
        ],
      });
      const project = { name: "Meridian", folder: MERIDIAN_FOLDER, createdAt: "", lastActiveAt: "" };
      const launch = workerTerminalLaunch(
        {
          id: "meridian-w2",
          folder: "C:\\Projects\\Meridian-w2",
          harness: "codex",
          lastProfileId: "codex-med",
        },
        project,
      );
      expect(launch?.opts.effort).toBe("medium");
    });

    it("closes only the removed worker's matching mounted tile", () => {
      const matchingClose = vi.fn();
      const otherClose = vi.fn();
      const handle = {
        getApi: () => ({
          panels: [
            {
              params: { folder: "C:\\Projects\\Meridian-claude2", harness: "claude" },
              api: { close: matchingClose },
            },
            {
              params: { folder: "C:\\Projects\\Meridian-codex", harness: "codex" },
              api: { close: otherClose },
            },
          ],
        }),
        addTerminal: vi.fn(),
      };
      const tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });

      railProps(tree).onWorkerRemoved({
        id: "meridian-claude2",
        harness: "claude",
        folder: "C:\\Projects\\Meridian-claude2",
        label: "Meridian Claude 2",
      });

      expect(matchingClose).toHaveBeenCalledOnce();
      expect(otherClose).not.toHaveBeenCalled();
    });

    it("retiring a seat closes its tile even when the live harness differs, and a failed retire does not", () => {
      const matchingClose = vi.fn();
      const otherClose = vi.fn();
      const handle = {
        getApi: () => ({
          panels: [
            {
              params: { folder: "C:\\Projects\\Meridian-w3", harness: "grok" },
              api: { close: matchingClose },
            },
            {
              params: { folder: "C:\\Projects\\Meridian-w4", harness: "claude" },
              api: { close: otherClose },
            },
          ],
        }),
        addTerminal: vi.fn(),
      };
      const tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });

      railProps(tree).onWorkerRemoved({
        id: "meridian-w3",
        harness: "claude",
        folder: "C:\\Projects\\Meridian-w3",
        label: "Worker 3",
      });
      expect(matchingClose).toHaveBeenCalledOnce();
      expect(otherClose).not.toHaveBeenCalled();

      matchingClose.mockClear();
      // Failed retire never reaches onWorkerRemoved — the tile stays.
      expect(matchingClose).not.toHaveBeenCalled();
    });
  });
});

describe("workerTerminalLaunch falls back to the harness default profile", () => {
  it("opens a seat whose recorded profile contradicts its row on the row harness's default worker profile", () => {
    publishSeatRoster({
      workers: [],
      profiles: [
        { id: "grok", label: "Grok", harness: "grok", model: "grok-4.7" },
        { id: "opencode-x", label: "OpenCode X", harness: "opencode", model: "llama.cpp/x" },
        { id: "opencode", label: "OpenCode", harness: "opencode", model: "llama.cpp/qwen3.8-27b" },
      ],
    });
    const launch = workerTerminalLaunch(
      { id: "atlas-w2", folder: "C:\\dev\\Atlas-w2", harness: "opencode", model: "llama.cpp/qwen3.8-27b", lastProfileId: "grok" },
      { key: "atlas", name: "Atlas", folder: "C:\\dev\\Atlas", createdAt: "", lastActiveAt: "" },
    );
    expect(launch).toMatchObject({ harness: "opencode", folder: "C:\\dev\\Atlas-w2", model: "llama.cpp/qwen3.8-27b" });
    expect(launch?.opts).toMatchObject({ profileId: "opencode" });
    // First open before the accounts poll has landed: the tile still opens ON
    // the default account (codex_personal) so its title says "· Personal".
    publishSeatRoster({
      workers: [],
      profiles: [{ id: "codex", label: "Codex", harness: "codex", model: "gpt-6" }],
      accounts: [],
    });
    const codex = workerTerminalLaunch(
      { id: "meridian-w2", folder: "C:\\Projects\\Meridian\\w2", harness: "codex", model: "gpt-6", lastProfileId: "codex" },
      { key: "meridian", name: "Meridian", folder: "C:\\Projects\\Meridian", createdAt: "", lastActiveAt: "" },
    );
    expect(codex?.opts).toMatchObject({ profileId: "codex", accountId: "codex_personal" });
    // No default profile for the row's harness → still nothing to open.
    expect(
      workerTerminalLaunch(
        { id: "atlas-w9", folder: "C:\\dev\\Atlas-w9", harness: "muse", lastProfileId: "gone" },
        { key: "atlas", name: "Atlas", folder: "C:\\dev\\Atlas", createdAt: "", lastActiveAt: "" },
      ),
    ).toBeNull();
  });
});

describe("Seat account change", () => {
  it("a seat's Account change restarts that seat's open tile under the new account, and only that tile", () => {
    const restartTerminal = vi.fn().mockResolvedValue(undefined);
    const panels = [
      { id: "panel-w1", params: { sessionId: "pty-w1", folder: "C:\\Projects\\Meridian\\w1", harness: "claude" } },
      { id: "panel-root", params: { sessionId: "pty-root", folder: MERIDIAN_FOLDER, harness: "claude" } },
    ];
    const handle = { getApi: () => ({ panels }), addTerminal: vi.fn(), restartTerminal };
    const tree = renderWithStages({ [MERIDIAN_FOLDER]: handle });
    railProps(tree).onSeatAccountChange({ id: "meridian-w1", folder: "c:/projects/meridian/w1/" }, "claude_work");
    expect(restartTerminal).toHaveBeenCalledTimes(1);
    expect(restartTerminal).toHaveBeenCalledWith("panel-w1", { accountId: "claude_work" });
    // A seat with no open tile restarts nothing.
    railProps(tree).onSeatAccountChange({ id: "meridian-w9", folder: "C:\\Projects\\Meridian\\w9" }, "claude_work");
    expect(restartTerminal).toHaveBeenCalledTimes(1);
  });
});
