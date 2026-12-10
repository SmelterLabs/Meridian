import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stageHooks = vi.hoisted(() => ({
  cursor: 0,
  refs: [] as { current: unknown }[],
  transportCall: vi.fn().mockResolvedValue({}),
}));

vi.mock("../transport", () => ({
  getTransport: () => ({
    call: stageHooks.transportCall,
    subscribe: vi.fn().mockResolvedValue(() => {}),
  }),
}));
vi.mock("react", async (importOriginal) => {
  const original = await importOriginal<typeof import("react")>();
  return {
    ...original,
    useRef: (initialValue: unknown) => {
      const index = stageHooks.cursor++;
      if (!stageHooks.refs[index]) stageHooks.refs[index] = { current: initialValue };
      return stageHooks.refs[index];
    },
    useState: (initialValue: unknown) => [initialValue, vi.fn()],
    useEffect: () => {},
    useImperativeHandle: (
      ref: { current: unknown } | undefined,
      create: () => unknown,
    ) => {
      if (ref) ref.current = create();
    },
  };
});

import { TerminalStage, orderTilesBySeat, restartAnnounceLine, type TerminalStageHandle } from "./TerminalStage";
import { CHAT_HARNESS_IDS, isChatHarness } from "../settings/harnessTypes";
import { railLabel, type McSession } from "./railLabel";
import { HOME_BASE_FOLDER } from "./homeBase";
import { buildProjectRows } from "./projectRows";
import { publishSeatRoster, resetSeatRosterForTesting } from "./seatPresentation";
import {
  _clearRegistry,
  recordOutputBytes,
  registerTerminal,
  TERMINAL_OUTPUT_QUIET_MS,
} from "./terminalRegistry";
import {
  _resetWorkerActivityForTests,
  applyBridgeActivitySnapshot,
  getWorkerActivity,
} from "./workerActivity";

function renderStage(
  onSessionsChange?: (s: McSession[]) => void,
  onStageError?: (message: string) => void,
) {
  const stageRef: { current: TerminalStageHandle | null } = { current: null };
  const element = TerminalStage({ stageRef, onSessionsChange, onStageError });
  let dockviewProps: Record<string, unknown> | undefined;
  const visit = (node: any) => {
    if (!node || dockviewProps) return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (typeof node.props?.onReady === "function") {
      dockviewProps = node.props;
    } else {
      visit(node.props?.children);
    }
  };
  visit(element);
  if (!dockviewProps || !stageRef.current) throw new Error("stage did not render");
  return { dockviewProps, stage: stageRef.current };
}

function fakeApi() {
  const panels: any[] = [];
  const addCbs: Array<(panel: unknown) => void> = [];
  const removeCbs: Array<(panel: unknown) => void> = [];
  const api = {
    panels,
    onDidAddPanel: vi.fn((cb: (panel: unknown) => void) => {
      addCbs.push(cb);
      return { dispose: vi.fn() };
    }),
    onDidRemovePanel: vi.fn((cb: (panel: unknown) => void) => {
      removeCbs.push(cb);
      return { dispose: vi.fn() };
    }),
    onDidActivePanelChange: vi.fn(() => ({ dispose: vi.fn() })),
    getPanel: vi.fn((id: string) => panels.find((p) => p.id === id) ?? null),
    removePanel: vi.fn((panel: { id: string }) => {
      const index = panels.findIndex((item) => item.id === panel.id);
      if (index >= 0) panels.splice(index, 1);
      for (const cb of removeCbs) cb(panel);
    }),
    addFloatingGroup: vi.fn(),
    fireAddPanel: (panel: unknown) => {
      for (const cb of addCbs) cb(panel);
    },
    fireRemovePanel: (panel: unknown) => {
      for (const cb of removeCbs) cb(panel);
    },
    addPanel: vi.fn((options: any) => {
      const paramCbs: Array<() => void> = [];
      const panel: any = {
        id: options.id,
        component: options.component,
        params: { ...options.params },
        group: {
          id: `group:${options.id}`,
          api: {
            location: { type: "floating" },
            boundingBox: { left: 0, top: 0, width: 480, height: 800 },
          },
          element: { closest: vi.fn(() => null), querySelector: vi.fn(() => null) },
        },
        api: {
          width: 480,
          height: 800,
          isVisible: true,
          setActive: vi.fn(),
          close: vi.fn(),
          onDidDimensionsChange: vi.fn(() => ({ dispose: vi.fn() })),
          onDidParametersChange: vi.fn((cb: () => void) => {
            paramCbs.push(cb);
            return { dispose: vi.fn() };
          }),
          updateParameters: (next: Record<string, unknown>) => {
            panel.params = { ...panel.params, ...next };
            for (const cb of paramCbs) cb();
          },
        },
      };
      panels.push(panel);
      for (const cb of addCbs) cb(panel);
      return panel;
    }),
  };
  return api;
}

describe("TerminalStage live activity → sessions", () => {
  beforeEach(() => {
    stageHooks.cursor = 0;
    stageHooks.refs = [];
    stageHooks.transportCall.mockReset();
    stageHooks.transportCall.mockResolvedValue({});
    // Node vitest env has no DOM window; TerminalStage uses window timers.
    // Getters so vi.useFakeTimers() still routes through the faked globals.
    vi.stubGlobal("window", {
      get setTimeout() {
        return globalThis.setTimeout.bind(globalThis);
      },
      get clearTimeout() {
        return globalThis.clearTimeout.bind(globalThis);
      },
      requestAnimationFrame: vi.fn(() => 1),
      cancelAnimationFrame: vi.fn(),
    });
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    _clearRegistry();
    _resetWorkerActivityForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    _clearRegistry();
    _resetWorkerActivityForTests();
  });

  it("subscribes to panel parameter changes so param updates re-sync sessions", () => {
    const onSessionsChange = vi.fn();
    const { dockviewProps, stage } = renderStage(onSessionsChange);
    const api = fakeApi();
    (dockviewProps.onReady as (event: { api: unknown }) => void)({ api });

    stage.addTerminal("claude", "C:\\dev\\Atlas");
    const panel = api.panels[0];
    expect(panel.api.onDidParametersChange).toHaveBeenCalled();
  });

  it("addTerminal stamps the tile's identity and profile on the panel params", () => {
    const { dockviewProps, stage } = renderStage();
    const api = fakeApi();
    (dockviewProps.onReady as (event: { api: unknown }) => void)({ api });

    stage.addTerminal("codex", "C:\\dev\\Atlas-w2", "gpt-5.3-codex-spark", {
      profileId: "codex",
      effort: "high",
      fast: false,
    });

    expect(api.panels).toHaveLength(1);
    expect(api.panels[0].component).toBe("terminal");
    expect(api.panels[0].params).toEqual(
      expect.objectContaining({
        harness: "codex",
        folder: "C:\\dev\\Atlas-w2",
        model: "gpt-5.3-codex-spark",
        profileId: "codex",
        effort: "high",
        fast: false,
      }),
    );
    expect(typeof api.panels[0].params.sessionId).toBe("string");
  });

  it("attach-guard: a second addTerminal for the same pty session focuses the existing panel", () => {
    const { dockviewProps, stage } = renderStage();
    const api = fakeApi();
    (dockviewProps.onReady as (event: { api: unknown }) => void)({ api });

    stage.addTerminal("claude", "C:\\dev\\Atlas", "opus[1m]", { sessionId: "pty-shared", attach: true });
    stage.addTerminal("claude", "C:\\dev\\Atlas", "opus[1m]", { sessionId: "pty-shared", attach: true });

    expect(api.panels).toHaveLength(1);
    expect(api.panels[0].api.setActive).toHaveBeenCalled();
  });

  it("production boundary: recordOutputBytes pulses terminal session working then idle after quiet window", () => {
    vi.useFakeTimers();
    const onSessionsChange = vi.fn();
    const { dockviewProps } = renderStage(onSessionsChange);
    const api = fakeApi();
    (dockviewProps.onReady as (event: { api: unknown }) => void)({ api });

    // Real terminal panel shape: panel id ≠ pty sessionId.
    const ptyId = "pty-live-1";
    api.addPanel({
      id: "term-panel-1",
      params: {
        harness: "claude",
        folder: "C:\\dev\\Atlas",
        sessionId: ptyId,
      },
    });
    let last: McSession[] =
      onSessionsChange.mock.calls[onSessionsChange.mock.calls.length - 1]?.[0] ?? [];
    expect(last.find((s) => s.id === "term-panel-1")?.status).toBe("live");

    // Same function TerminalTile calls on live PTY data.
    recordOutputBytes(ptyId, 12);
    last = onSessionsChange.mock.calls[onSessionsChange.mock.calls.length - 1]?.[0] ?? [];
    expect(last.find((s) => s.id === "term-panel-1")?.status).toBe("working");

    // Continued output resets the quiet window.
    vi.advanceTimersByTime(TERMINAL_OUTPUT_QUIET_MS - 100);
    recordOutputBytes(ptyId, 3);
    last = onSessionsChange.mock.calls[onSessionsChange.mock.calls.length - 1]?.[0] ?? [];
    expect(last.find((s) => s.id === "term-panel-1")?.status).toBe("working");

    vi.advanceTimersByTime(TERMINAL_OUTPUT_QUIET_MS + 1);
    last = onSessionsChange.mock.calls[onSessionsChange.mock.calls.length - 1]?.[0] ?? [];
    expect(last.find((s) => s.id === "term-panel-1")?.status).toBe("live");
    expect(getWorkerActivity(ptyId).phase).toBe("idle");
    expect(getWorkerActivity(ptyId).readyEvidence).toBeNull();
  });

  it("does not turn silence, process death, or a reattach into ready for review", () => {
    vi.useFakeTimers();
    const onSessionsChange = vi.fn();
    const { dockviewProps, stage } = renderStage(onSessionsChange);
    const api = fakeApi();
    (dockviewProps.onReady as (event: { api: unknown }) => void)({ api });

    const ptyId = "pty-no-complete";
    stage.addTerminal("grok", "C:\\Projects\\Meridian\\w8", undefined, { sessionId: ptyId });
    const panel = api.panels[0];
    recordOutputBytes(ptyId, 8);
    // Status-truth contract (docs/specs/2026-10-03-worker-status-truth.md): terminal
    // bytes are not proof of model computation. Without a Bridge-established
    // execution the phase stays unknown, never Working.
    expect(getWorkerActivity(ptyId).phase).toBe("unknown");
    expect(getWorkerActivity(ptyId).outputActive).toBe(true);

    vi.advanceTimersByTime(TERMINAL_OUTPUT_QUIET_MS + 1);
    expect(getWorkerActivity(ptyId)).toMatchObject({ phase: "idle", readyEvidence: null });

    recordOutputBytes(ptyId, 4);
    panel.params.onStatusChange("dead");
    expect(getWorkerActivity(ptyId).phase).not.toBe("ready");
    expect(getWorkerActivity(ptyId).readyEvidence).toBeNull();
    expect(getWorkerActivity(ptyId).outputActive).toBe(false);

    stage.addTerminal("grok", "C:\\Projects\\Meridian\\w8", undefined, {
      sessionId: "pty-reattach",
      attach: true,
    });
    expect(getWorkerActivity("pty-reattach").phase).toBe("idle");
    expect(getWorkerActivity("pty-reattach").readyEvidence).toBeNull();
  });

  it("keeps an explicit slice ready after silence, and drops it when the tile is removed", () => {
    vi.useFakeTimers();
    const { dockviewProps } = renderStage();
    const api = fakeApi();
    (dockviewProps.onReady as (event: { api: unknown }) => void)({ api });

    const ptyId = "pty-ready";
    const panel = api.addPanel({
      id: "term-ready",
      params: { harness: "grok", folder: "C:\\Projects\\Meridian\\w8", sessionId: ptyId },
    });
    applyBridgeActivitySnapshot([
      { sessionId: ptyId, taskId: "t", kind: "ready", evidence: "PM task: worker activity" },
    ]);
    recordOutputBytes(ptyId, 2);
    // A Bridge ready report is a submission, not PM-confirmed Ready. The
    // evidence is preserved while the phase reports the unverified state, and
    // neither bytes nor silence change that.
    expect(getWorkerActivity(ptyId)).toMatchObject({
      phase: "unknown",
      reason: "Submitted · activity unverified",
      readyEvidence: "PM task: worker activity",
    });
    expect(getWorkerActivity(ptyId).outputActive).toBe(true);

    recordOutputBytes(ptyId, 9);
    expect(getWorkerActivity(ptyId).phase).toBe("unknown");

    vi.advanceTimersByTime(TERMINAL_OUTPUT_QUIET_MS + 1);
    expect(getWorkerActivity(ptyId).phase).toBe("unknown");
    expect(getWorkerActivity(ptyId).readyEvidence).toBe("PM task: worker activity");

    const idx = api.panels.indexOf(panel);
    if (idx >= 0) api.panels.splice(idx, 1);
    api.fireRemovePanel(panel);
    expect(getWorkerActivity(ptyId).phase).toBe("idle");
    expect(getWorkerActivity(ptyId).readyEvidence).toBeNull();
  });

  it("late quiet timer after panel removal does not resurrect a removed session", () => {
    vi.useFakeTimers();
    const onSessionsChange = vi.fn();
    const { dockviewProps } = renderStage(onSessionsChange);
    const api = fakeApi();
    (dockviewProps.onReady as (event: { api: unknown }) => void)({ api });

    const ptyId = "pty-removed";
    const panel = api.addPanel({
      id: "term-gone",
      params: { harness: "claude", folder: "C:\\dev\\Atlas", sessionId: ptyId },
    });
    recordOutputBytes(ptyId, 5);
    let last: McSession[] =
      onSessionsChange.mock.calls[onSessionsChange.mock.calls.length - 1]?.[0] ?? [];
    expect(last.some((s) => s.id === "term-gone" && s.status === "working")).toBe(true);

    // Remove panel (same path TerminalStage wires on onDidRemovePanel).
    const idx = api.panels.indexOf(panel);
    if (idx >= 0) api.panels.splice(idx, 1);
    api.fireRemovePanel(panel);
    const callsBefore = onSessionsChange.mock.calls.length;

    vi.advanceTimersByTime(TERMINAL_OUTPUT_QUIET_MS + 50);
    // Late timer must not re-add the session or flip phantom working state.
    expect(onSessionsChange.mock.calls.length).toBe(callsBefore);
    last = onSessionsChange.mock.calls[onSessionsChange.mock.calls.length - 1]?.[0] ?? [];
    expect(last.some((s) => s.id === "term-gone")).toBe(false);
  });

  it("integration regression: PTY output drives the project row status to working and back", () => {
    vi.useFakeTimers();
    let currentSessions: McSession[] = [];
    const onSessionsChange = vi.fn((sessions: McSession[]) => {
      currentSessions = sessions;
    });
    const { dockviewProps } = renderStage(onSessionsChange);
    const api = fakeApi();
    (dockviewProps.onReady as (event: { api: unknown }) => void)({ api });

    const atlasProject = { name: "Atlas", folder: "C:\\dev\\Atlas", createdAt: "", lastActiveAt: "" };
    const workspaceState = { activeFolder: "C:\\dev\\Atlas", openFolders: ["C:\\dev\\Atlas"] };

    // Build project rows without manually injecting status or sessionsByWorkspace
    const getRow = () => {
      const map = new Map<string, any[]>();
      map.set("c:\\dev\\atlas", currentSessions.map((s) => ({
        id: s.id,
        label: railLabel(s, currentSessions),
        status: s.status || "live",
        folder: s.folder,
      })));
      return buildProjectRows([atlasProject], map, workspaceState)[0];
    };

    const ptyId = "pty-term-123";
    api.addPanel({
      id: "term-1",
      params: { harness: "claude", folder: "C:\\dev\\Atlas-claude", sessionId: ptyId },
    });
    expect(getRow()?.dot).toBe("idle");

    recordOutputBytes(ptyId, 25);
    expect(getRow()?.dot).toBe("working");

    // Quiet window expires -> returns to idle
    vi.advanceTimersByTime(TERMINAL_OUTPUT_QUIET_MS + 10);
    expect(getRow()?.dot).toBe("idle");
  });
});

describe("isChatHarness (86akke6y6 rework)", () => {
  it("recognizes every native harness including muse", () => {
    expect([...CHAT_HARNESS_IDS]).toEqual([
      "claude",
      "codex",
      "grok",
      "antigravity",
      "opencode",
      "muse",
    ]);
    for (const harness of CHAT_HARNESS_IDS) {
      expect(isChatHarness(harness)).toBe(true);
    }
    expect(isChatHarness("cmd")).toBe(false);
    expect(isChatHarness(undefined)).toBe(false);
  });
});

describe("TerminalStage tiles", () => {
  beforeEach(() => {
    stageHooks.cursor = 0;
    stageHooks.refs = [];
    stageHooks.transportCall.mockReset();
    stageHooks.transportCall.mockResolvedValue({});
    _resetWorkerActivityForTests();
    vi.stubGlobal("window", {
      get setTimeout() {
        return globalThis.setTimeout.bind(globalThis);
      },
      get clearTimeout() {
        return globalThis.clearTimeout.bind(globalThis);
      },
      requestAnimationFrame: vi.fn(() => 1),
      cancelAnimationFrame: vi.fn(),
    });
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    _clearRegistry();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    _clearRegistry();
  });

  it("orderTilesBySeat: eligibility order first, then non-seat tiles in open order", () => {
    const tiles = [
      { params: { folder: "C:\\dev\\Atlas" } },
      { params: { folder: "C:\\dev\\Atlas-w3" } },
      { params: { folder: "c:/dev/atlas-w1/" } },
      { params: { folder: "C:\\tmp\\scratch" } },
      { params: { folder: "C:\\dev\\Atlas-w2" } },
    ];
    const order = ["C:\\dev\\Atlas-w1", "C:\\dev\\Atlas-w2", "C:\\dev\\Atlas-w3"];
    expect(orderTilesBySeat(tiles, order).map((t) => t.params.folder)).toEqual([
      "c:/dev/atlas-w1/",
      "C:\\dev\\Atlas-w2",
      "C:\\dev\\Atlas-w3",
      "C:\\dev\\Atlas",
      "C:\\tmp\\scratch",
    ]);
    expect(orderTilesBySeat(tiles, []).map((t) => t.params.folder)).toEqual(tiles.map((t) => t.params.folder));
  });

  it("restartTerminal with an override respawns the same session under the new identity", async () => {
    const { dockviewProps, stage } = renderStage();
    const api = fakeApi();
    (api as any).removePanel = vi.fn((panel: any) => {
      const idx = api.panels.indexOf(panel);
      if (idx >= 0) api.panels.splice(idx, 1);
    });
    (dockviewProps.onReady as (event: { api: unknown }) => void)({ api });
    stage.addTerminal("claude", "C:\\dev\\Atlas-w1", "opus[1m]", {
      profileId: "claude",
      effort: "high",
      title: "claude · Atlas-w1",
    });
    const first = api.panels[0];

    // Restart by the PANEL id (what the rail passes), not the pty id.
    await stage.restartTerminal(first.id, {
      harness: "codex",
      model: "gpt-6-sol-900k",
      effort: "medium",
      profileId: "codex",
      title: "codex · Atlas-w1",
    });

    expect((api as any).removePanel).toHaveBeenCalledWith(first);
    expect(api.panels).toHaveLength(1);
    const respawned = api.addPanel.mock.calls[1][0];
    expect(respawned.title).toBe("codex · Atlas-w1");
    expect(respawned.params).toEqual(
      expect.objectContaining({
        harness: "codex",
        model: "gpt-6-sol-900k",
        effort: "medium",
        profileId: "codex",
        folder: "C:\\dev\\Atlas-w1",
      }),
    );
    // A plain restart (no override) keeps the tile's harness, profile and
    // folder; a worker's model and effort come from the harness launch policy,
    // never re-applied from the previous process.
    await stage.restartTerminal(respawned.params.sessionId);
    const again = api.addPanel.mock.calls[2][0];
    expect(again.params).toEqual(
      expect.objectContaining({ harness: "codex", profileId: "codex", folder: "C:\\dev\\Atlas-w1" }),
    );
  });

  it("one session accepts one restart at a time, and a refused close keeps the original", async () => {
    const { dockviewProps, stage } = renderStage();
    const api = fakeApi();
    (dockviewProps.onReady as (event: { api: unknown }) => void)({ api });
    stage.addTerminal("codex", "C:\\dev\\Atlas-w1", "gpt-6-sol", { sessionId: "old" });

    const first = stage.restartTerminal("old");
    const second = stage.restartTerminal("old");
    await Promise.all([first, second]);
    expect(api.panels).toHaveLength(1);
    expect(api.panels[0].params.sessionId).not.toBe("old");
    expect(api.addPanel).toHaveBeenCalledTimes(2);

    stageHooks.cursor = 0;
    stageHooks.refs = [];
    const errors: string[] = [];
    const refused = renderStage(undefined, (message) => errors.push(message));
    const refusedApi = fakeApi();
    (refused.dockviewProps.onReady as (event: { api: unknown }) => void)({ api: refusedApi });
    refused.stage.addTerminal("codex", "C:\\dev\\Atlas-w1", "gpt-6-sol", { sessionId: "kept" });
    // Restart reads the project registry before it closes (UI-10), so refuse the close itself.
    stageHooks.transportCall.mockImplementation((cmd: string) =>
      cmd === "pty_close" ? Promise.reject(new Error("runtime refused close")) : Promise.resolve({}),
    );
    await expect(refused.stage.restartTerminal("kept")).rejects.toThrow(/refused close/);
    expect(refusedApi.panels).toHaveLength(1);
    expect(refusedApi.panels[0].params.sessionId).toBe("kept");
    expect(errors[0]).toMatch(/left the original terminal in place/);
  });

  it("does not close a panel that disappeared while resume was resolving", async () => {
    const { dockviewProps, stage } = renderStage();
    const api = fakeApi();
    (dockviewProps.onReady as (event: { api: unknown }) => void)({ api });
    stage.addTerminal("claude", HOME_BASE_FOLDER, "opus[1m]", { sessionId: "desk", seatRole: "desk" });
    let release: (value: unknown) => void = () => {};
    stageHooks.transportCall.mockImplementation((cmd: string) => {
      if (cmd === "seats_get_resume") {
        return new Promise((resolve) => {
          release = resolve;
        });
      }
      return Promise.resolve({});
    });
    const pending = stage.restartTerminal("desk");
    api.removePanel(api.panels[0]);
    release("");
    await pending;
    expect(stageHooks.transportCall.mock.calls.some((call) => call[0] === "pty_close")).toBe(false);
    expect(api.panels).toHaveLength(0);
  });

  it("a close that reports the pty is already gone can still respawn", async () => {
    const { dockviewProps, stage } = renderStage();
    const api = fakeApi();
    (dockviewProps.onReady as (event: { api: unknown }) => void)({ api });
    stage.addTerminal("codex", "C:\\dev\\Atlas-w1", "gpt-6-sol", { sessionId: "gone" });
    stageHooks.transportCall.mockRejectedValueOnce(new Error("pty not found"));
    await stage.restartTerminal("gone");
    expect(api.panels).toHaveLength(1);
    expect(api.panels[0].params.sessionId).not.toBe("gone");
  });

  it("output after a later render uses that render's session callback", () => {
    const first = vi.fn();
    const second = vi.fn();
    const stageRef: { current: TerminalStageHandle | null } = { current: null };
    const firstTree = TerminalStage({ stageRef, onSessionsChange: first });
    let onReady: ((event: { api: unknown }) => void) | undefined;
    const visit = (node: any) => {
      if (!node || onReady) return;
      if (Array.isArray(node)) return node.forEach(visit);
      if (typeof node.props?.onReady === "function") onReady = node.props.onReady;
      else visit(node.props?.children);
    };
    visit(firstTree);
    const api = fakeApi();
    onReady?.({ api });
    stageRef.current?.addTerminal("codex", "C:\\dev\\Atlas-w1", "gpt-6-sol", { sessionId: "pty-cb" });
    first.mockClear();
    stageHooks.cursor = 0;
    TerminalStage({ stageRef, active: false, onSessionsChange: second });
    recordOutputBytes("pty-cb", 4);
    expect(second).toHaveBeenCalled();
    expect(first).not.toHaveBeenCalled();
  });

  it("restartAnnounceLine: the local line for an account change, null when unchanged", () => {
    const accounts = [
      { id: "codex_personal", label: "Codex Personal", provider: "codex" },
      { id: "codex_work_1", label: "Codex Work 1", provider: "codex" },
    ];
    expect(restartAnnounceLine("codex_personal", "codex_work_1", accounts)).toBe(
      "── restarting under Codex Work 1 (was Codex Personal) ──",
    );
    expect(restartAnnounceLine("codex_personal", "codex_personal", accounts)).toBeNull();
    expect(restartAnnounceLine(null, "codex_work_1", accounts)).toBe(
      "── restarting under Codex Work 1 (was no account) ──",
    );
    expect(restartAnnounceLine("codex_personal", undefined, accounts)).toBeNull();
  });

  it("a restart that changes the account writes the local line into the replacement tile, before any pty byte", async () => {
    resetSeatRosterForTesting();
    const { dockviewProps, stage } = renderStage();
    const api = fakeApi();
    (api as any).removePanel = vi.fn((panel: any) => {
      const idx = api.panels.indexOf(panel);
      if (idx >= 0) api.panels.splice(idx, 1);
    });
    (dockviewProps.onReady as (event: { api: unknown }) => void)({ api });

    publishSeatRoster({
      workers: [
        { id: "meridian-w2", folder: "C:\\Projects\\Meridian\\w2", harness: "codex", lastProfileId: null },
      ] as any,
      profiles: [],
      accounts: [
        { id: "codex_personal", label: "Codex Personal", provider: "codex" },
        { id: "codex_work_1", label: "Codex Work 1", provider: "codex" },
      ],
      accountPolicy: {
        enabled: true,
        policies: [
          { provider: "codex", primary: "codex_work_1", fallbackOrder: ["codex_personal"], automaticFallback: true },
          { provider: "claude", primary: "claude_personal", fallbackOrder: [], automaticFallback: false },
        ],
      },
    });
    api.addPanel({
      id: "term-codex-w2",
      component: "terminal",
      params: {
        sessionId: "codex-pty-1",
        harness: "codex",
        folder: "C:\\Projects\\Meridian\\w2",
        model: "gpt-6",
        accountId: "codex_personal",
      },
    });

    await stage.restartTerminal("codex-pty-1");

    const respawned = api.addPanel.mock.calls[1][0];
    expect(respawned.params.accountId).toBe("codex_work_1");
    const newSessionId = respawned.params.sessionId as string;
    expect(typeof newSessionId).toBe("string");

    // The replacement xterm registers right before its pty can produce a
    // byte: the moment it does, the line is written locally (never pty_write).
    const write = vi.fn();
    registerTerminal(newSessionId, {
      serialize: () => "",
      layoutTile: () => {},
      flushLayout: () => {},
      write,
    });
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith("── restarting under Codex Work 1 (was Codex Personal) ──\r\n");
    resetSeatRosterForTesting();
  });

  it("a registered worker seat restarts on the Bridge's /seats/open answer, fast lane included (UI-9)", async () => {
    resetSeatRosterForTesting();
    const { dockviewProps, stage } = renderStage();
    const api = fakeApi();
    (api as any).removePanel = vi.fn((panel: any) => {
      const idx = api.panels.indexOf(panel);
      if (idx >= 0) api.panels.splice(idx, 1);
    });
    (dockviewProps.onReady as (event: { api: unknown }) => void)({ api });
    publishSeatRoster({
      workers: [{ id: "meridian-w2", folder: "C:\Projects\Meridian\w2", harness: "codex", lastProfileId: null }] as any,
      profiles: [],
      accounts: [
        { id: "codex_personal", label: "Codex Personal", provider: "codex" },
        { id: "codex_work_1", label: "Codex Work 1", provider: "codex" },
      ],
    });
    const asked: unknown[] = [];
    stageHooks.transportCall.mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === "seats_open") {
        asked.push(args);
        return Promise.resolve({
          ok: true,
          dryRun: true,
          seat: { projectFolder: "C:\Projects\Meridian", seatId: "meridian-w2", folder: "C:\Projects\Meridian\w2" },
          launch: { harness: "codex", model: "gpt-6.2-sol", effort: "medium", accountId: "codex_work_1", accountSource: "seat-choice", fast: true },
          resume: "",
        });
      }
      return Promise.resolve({});
    });
    api.addPanel({
      id: "term-codex-w2-bridge",
      component: "terminal",
      params: {
        sessionId: "codex-pty-bridge",
        harness: "codex",
        folder: "C:\Projects\Meridian\w2",
        model: "gpt-6",
        accountId: "codex_personal",
        registeredSeat: { projectFolder: "C:\Projects\Meridian", seatId: "meridian-w2" },
      },
    });

    await stage.restartTerminal("codex-pty-bridge");

    expect(asked).toEqual([{ seatId: "meridian-w2", projectFolder: "C:\Projects\Meridian", dryRun: true }]);
    const respawned = api.addPanel.mock.calls[1][0];
    expect(respawned.params).toMatchObject({
      harness: "codex",
      model: "gpt-6.2-sol",
      effort: "medium",
      accountId: "codex_work_1",
      fast: true,
      registeredSeat: { projectFolder: "C:\Projects\Meridian", seatId: "meridian-w2" },
    });
    stageHooks.transportCall.mockImplementation(() => Promise.resolve({}));
    resetSeatRosterForTesting();
  });

  it("a restart that keeps the same account writes no local line", async () => {
    resetSeatRosterForTesting();
    const { dockviewProps, stage } = renderStage();
    const api = fakeApi();
    (api as any).removePanel = vi.fn((panel: any) => {
      const idx = api.panels.indexOf(panel);
      if (idx >= 0) api.panels.splice(idx, 1);
    });
    (dockviewProps.onReady as (event: { api: unknown }) => void)({ api });

    publishSeatRoster({
      workers: [
        { id: "meridian-w2", folder: "C:\\Projects\\Meridian\\w2", harness: "codex", lastProfileId: null },
      ] as any,
      profiles: [],
      accounts: [
        { id: "codex_personal", label: "Codex Personal", provider: "codex" },
        { id: "codex_work_1", label: "Codex Work 1", provider: "codex" },
      ],
      accountPolicy: {
        enabled: true,
        policies: [
          { provider: "codex", primary: "codex_personal", fallbackOrder: ["codex_work_1"], automaticFallback: true },
          { provider: "claude", primary: "claude_personal", fallbackOrder: [], automaticFallback: false },
        ],
      },
    });
    api.addPanel({
      id: "term-codex-w2-same",
      component: "terminal",
      params: {
        sessionId: "codex-pty-same",
        harness: "codex",
        folder: "C:\\Projects\\Meridian\\w2",
        model: "gpt-6",
        accountId: "codex_personal",
      },
    });

    await stage.restartTerminal("codex-pty-same");

    const respawned = api.addPanel.mock.calls[1][0];
    expect(respawned.params.accountId).toBe("codex_personal");
    const write = vi.fn();
    registerTerminal(respawned.params.sessionId, {
      serialize: () => "",
      layoutTile: () => {},
      flushLayout: () => {},
      write,
    });
    expect(write).not.toHaveBeenCalled();
    resetSeatRosterForTesting();
  });
});
