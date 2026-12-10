import { beforeEach, describe, expect, it, vi } from "vitest";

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

import { TerminalStage, type TerminalStageHandle } from "./TerminalStage";
import type { McSession } from "./railLabel";
import type { TermParams } from "./TerminalPanel";
import type { RegisteredStartResult } from "./registeredSeat";
import { mapDaemonPtySessions } from "./seatPresentation";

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
    addPanel: vi.fn((options: any) => {
      const paramCbs: Array<() => void> = [];
      const panel: any = {
        id: options.id,
        component: options.component,
        title: options.title,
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
          setTitle: vi.fn((t: string) => {
            panel.title = t;
          }),
          close: vi.fn(() => api.removePanel(panel)),
          onDidDimensionsChange: vi.fn(() => ({ dispose: vi.fn() })),
          onDidParametersChange: vi.fn((cb: () => void) => {
            paramCbs.push(cb);
            return { dispose: vi.fn() };
          }),
          updateParameters: (next: Record<string, unknown>) => {
            panel.params = { ...panel.params, ...next };
            for (const cb of paramCbs) cb();
          },
          getParameters: () => ({ ...panel.params }),
        },
      };
      panels.push(panel);
      for (const cb of addCbs) cb(panel);
      return panel;
    }),
  };
  return api;
}

function renderStage(
  onSessionsChange?: (s: McSession[]) => void,
  onStageError?: (message: string) => void,
  checkOtherWorkspaceCollision?: (sessionId: string) => boolean,
) {
  const stageRef: { current: TerminalStageHandle | null } = { current: null };
  const element = TerminalStage({ stageRef, onSessionsChange, onStageError, checkOtherWorkspaceCollision });
  let dockviewProps: Record<string, unknown> | undefined;
  const visit = (node: any) => {
    if (!node || dockviewProps) return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (typeof node?.props?.onReady === "function") {
      dockviewProps = node.props;
    } else {
      visit(node?.props?.children);
    }
  };
  visit(element);
  if (!dockviewProps || !stageRef.current) throw new Error("stage did not render");
  return { dockviewProps, stage: stageRef.current };
}

describe("TerminalStage admission, collision, adoption and roster discrimination", () => {
  beforeEach(() => {
    stageHooks.cursor = 0;
    stageHooks.refs = [];
    stageHooks.transportCall.mockReset();
    stageHooks.transportCall.mockResolvedValue({});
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
  });

  it("handles collision: when provisional A resolves to existing B, focuses B and removes A without pty_close", () => {
    let latestSessions: McSession[] = [];
    const { dockviewProps, stage } = renderStage((s) => {
      latestSessions = s;
    });
    const api = fakeApi();
    (dockviewProps.onReady as (e: { api: unknown }) => void)({ api });

    // Step 1: Add existing panel for session B
    stage.addTerminal("codex", "C:/Projects/Meridian/w7", "gpt-6", {
      sessionId: "session-b",
      registeredSeat: { projectFolder: "C:/Projects/Meridian", seatId: "w7" },
    });
    expect(api.panels.length).toBe(1);
    const existingPanel = api.panels[0];

    // Step 2: Add provisional panel requesting w7 (creates panel with provisional session-a)
    stage.addTerminal("codex", "C:/Projects/Meridian/w7", "gpt-6", {
      sessionId: "session-a",
      registeredSeat: { projectFolder: "C:/Projects/Meridian", seatId: "w7" },
    });
    expect(api.panels.length).toBe(2);
    const provisionalPanel = api.panels[1];

    // Step 3: Trigger adoption callback on provisional panel resolving to session-b (collision)
    const adoptResult: RegisteredStartResult = {
      id: "session-b",
      reused: true,
      generation: "gen-1",
      registered_seat: { project_folder: "C:/Projects/Meridian", seat_id: "w7" },
      launch: {
        harness: "codex",
        folder: "C:/Projects/Meridian/w7",
        model: "gpt-6",
        effort: "high",
        permissionMode: "full",
        resume: "",
        fast: true,
        profileId: "codex-fast",
        accountId: "acc-1",
        seatRole: null,
      },
    };

    const provParams = provisionalPanel.params as TermParams;
    expect(provParams.onAdoptSession).toBeDefined();
    provParams.onAdoptSession!(adoptResult);

    // Existing panel was focused
    expect(existingPanel.api.setActive).toHaveBeenCalled();

    // Provisional panel was removed
    expect(api.panels.length).toBe(1);
    expect(api.panels[0].id).toBe(existingPanel.id);

    // Zero backend close calls were sent!
    const closeCalls = stageHooks.transportCall.mock.calls.filter(
      (c) => c[0] === "pty_close" || c[0] === "pty_kill",
    );
    expect(closeCalls.length).toBe(0);

    // Latest sessions contains only existing panel B
    expect(latestSessions.length).toBe(1);
    expect(latestSessions[0].id).toBe(existingPanel.id);
  });

  it("handles in-place adoption: updates params, titles, and positions while removing provisional ID from snapshots", () => {
    let latestSessions: McSession[] = [];
    const { dockviewProps, stage } = renderStage((s) => {
      latestSessions = s;
    });
    const api = fakeApi();
    (dockviewProps.onReady as (e: { api: unknown }) => void)({ api });

    stage.addTerminal("codex", "C:/Projects/Meridian/w7", "gpt-6", {
      sessionId: "session-provisional-a",
      registeredSeat: { projectFolder: "C:/Projects/Meridian", seatId: "w7" },
    });
    expect(api.panels.length).toBe(1);
    const panel = api.panels[0];

    const adoptResult: RegisteredStartResult = {
      id: "session-winner-b",
      reused: true,
      generation: "gen-99",
      registered_seat: { project_folder: "C:/Projects/Meridian", seat_id: "w7" },
      launch: {
        harness: "codex",
        folder: "C:/Projects/Meridian/w7",
        model: "gpt-6",
        effort: "high",
        permissionMode: "full",
        resume: "",
        fast: true,
        profileId: "profile-fast",
        accountId: "account-winner",
        seatRole: null,
      },
    };

    const provParams = panel.params as TermParams;
    provParams.onAdoptSession!(adoptResult);

    // Panel updated in place
    expect(panel.params.sessionId).toBe("session-winner-b");
    expect(panel.params.generation).toBe("gen-99");
    expect(panel.params.attach).toBe(true);
    expect(panel.params.attachmentIntent).toBe("observe");
    expect(panel.params.profileId).toBe("profile-fast");
    expect(panel.params.accountId).toBe("account-winner");
    expect(panel.params.serialized).toBeUndefined();

    // Parent session snapshot reflects winning metadata and stable panel ID
    expect(latestSessions.length).toBe(1);
    expect(latestSessions[0].id).toBe(panel.id);
    expect(latestSessions[0].accountId).toBe("account-winner");
    expect(latestSessions[0].profileId).toBe("profile-fast");
    expect(panel.params.sessionId).toBe("session-winner-b");
  });

  it("handles late adoption response after panel disposal without reopening or closing backend", () => {
    const { dockviewProps, stage } = renderStage();
    const api = fakeApi();
    (dockviewProps.onReady as (e: { api: unknown }) => void)({ api });

    stage.addTerminal("codex", "C:/Projects/Meridian/w7", "gpt-6", {
      sessionId: "session-provisional-a",
      registeredSeat: { projectFolder: "C:/Projects/Meridian", seatId: "w7" },
    });
    const panel = api.panels[0];
    const onAdoptSession = (panel.params as TermParams).onAdoptSession;

    // Panel is removed before pty_start returns
    api.removePanel(panel);
    expect(api.panels.length).toBe(0);

    // Late adoption result arrives
    const adoptResult: RegisteredStartResult = {
      id: "session-winner-b",
      reused: true,
      generation: "gen-99",
      registered_seat: { project_folder: "C:/Projects/Meridian", seat_id: "w7" },
      launch: {
        harness: "codex",
        folder: "C:/Projects/Meridian/w7",
        model: "gpt-6",
        effort: "high",
        permissionMode: "full",
        resume: "",
        fast: true,
        profileId: null,
        accountId: null,
        seatRole: null,
      },
    };

    expect(() => onAdoptSession!(adoptResult)).not.toThrow();
    // Did NOT recreate the panel
    expect(api.panels.length).toBe(0);
    // Did NOT close backend process
    const closeCalls = stageHooks.transportCall.mock.calls.filter(
      (c) => c[0] === "pty_close" || c[0] === "pty_kill",
    );
    expect(closeCalls.length).toBe(0);
  });

  it("preserves registered identity across restart and does not falsely announce if reused", async () => {
    stageHooks.transportCall.mockResolvedValue({});
    const { dockviewProps, stage } = renderStage();
    const api = fakeApi();
    (dockviewProps.onReady as (e: { api: unknown }) => void)({ api });

    stage.addTerminal("codex", "C:/Projects/Meridian/w7", "gpt-6", {
      sessionId: "session-original",
      registeredSeat: { projectFolder: "C:/Projects/Meridian", seatId: "w7" },
      accountId: "acc-old",
    });

    await stage.restartTerminal("session-original", { accountId: "acc-requested" });

    // New panel was added preserving registeredSeat
    expect(api.panels.length).toBe(1);
    const restartedPanel = api.panels[0];
    expect(restartedPanel.params.registeredSeat).toEqual({
      projectFolder: "C:/Projects/Meridian",
      seatId: "w7",
    });
  });

  it("discriminates between dead B, registered seat, and freeform in shared roster mapping", () => {
    const rawSessions = [
      {
        id: "sess-dead",
        alive: false,
        folder: "C:/Projects/Meridian/w7",
        generation: "g-1",
        registeredSeat: { projectFolder: "C:/Projects/Meridian", seatId: "w7" },
      },
      {
        id: "sess-live-registered",
        alive: true,
        folder: "C:/Projects/Meridian/w7",
        generation: "g-2",
        registeredSeat: { projectFolder: "C:/Projects/Meridian", seatId: "w7" },
      },
      {
        id: "sess-live-freeform",
        alive: true,
        folder: "C:/Projects/Meridian/w7",
        generation: "g-3",
        terminalKind: "freeform",
      },
    ];

    const mapped = mapDaemonPtySessions(rawSessions);
    expect(mapped).toBeDefined();
    expect(mapped!.length).toBe(3);

    // sess-dead is alive: false
    expect(mapped![0].alive).toBe(false);
    expect(mapped![0].registeredSeat).toEqual({
      projectFolder: "C:/Projects/Meridian",
      seatId: "w7",
    });

    // sess-live-registered is alive: true with registeredSeat
    expect(mapped![1].alive).toBe(true);
    expect(mapped![1].registeredSeat).toEqual({
      projectFolder: "C:/Projects/Meridian",
      seatId: "w7",
    });

    // sess-live-freeform is alive: true with terminalKind freeform
    expect(mapped![2].alive).toBe(true);
    expect(mapped![2].terminalKind).toBe("freeform");
    expect(mapped![2].registeredSeat).toBeUndefined();
  });

  it("handles cross-workspace collision: rejects unexpected copy in sibling stage with visible conflict and removes provisional shell", () => {
    const onStageError = vi.fn();
    const checkOtherWorkspaceCollision = vi.fn((sessionId: string) => sessionId === "session-winner-b");

    const { dockviewProps, stage } = renderStage(
      undefined,
      onStageError,
      checkOtherWorkspaceCollision,
    );
    const api = fakeApi();
    (dockviewProps.onReady as (e: { api: unknown }) => void)({ api });

    stage.addTerminal("codex", "C:/Projects/Meridian/w7", "gpt-6", {
      sessionId: "session-provisional-a",
      registeredSeat: { projectFolder: "C:/Projects/Meridian", seatId: "w7" },
    });
    expect(api.panels.length).toBe(1);
    const panel = api.panels[0];
    const onAdoptSession = (panel.params as TermParams).onAdoptSession;

    onAdoptSession!({
      id: "session-winner-b",
      reused: true,
      generation: "gen-99",
      registered_seat: { project_folder: "C:/Projects/Meridian", seat_id: "w7" },
      launch: {
        harness: "codex",
        folder: "C:/Projects/Meridian/w7",
        model: "gpt-6",
        effort: "high",
        permissionMode: "full",
        resume: "",
        fast: false,
        profileId: null,
        accountId: null,
        seatRole: null,
      },
    });

    // Conflict surfaced
    expect(onStageError).toHaveBeenCalledWith(
      expect.stringContaining("is already open in another workspace"),
    );
    // Provisional panel removed
    expect(api.panels.length).toBe(0);
    // No backend kill
    const closes = stageHooks.transportCall.mock.calls.filter((c) => c[0] === "pty_close");
    expect(closes.length).toBe(0);
  });

  it("fences onAutoClose so adopted session exit closes matching panel while obsolete provisional callback is ignored", async () => {
    const { dockviewProps, stage } = renderStage();
    const api = fakeApi();
    (dockviewProps.onReady as (e: { api: unknown }) => void)({ api });

    stage.addTerminal("codex", "C:/Projects/Meridian/w7", "gpt-6", {
      sessionId: "session-provisional-a",
      registeredSeat: { projectFolder: "C:/Projects/Meridian", seatId: "w7" },
      autoClose: true,
    });
    expect(api.panels.length).toBe(1);
    const panel = api.panels[0];
    const provAutoClose = (panel.params as TermParams).onAutoClose;
    const onAdoptSession = (panel.params as TermParams).onAdoptSession;

    // Adopt B
    onAdoptSession!({
      id: "session-winner-b",
      reused: true,
      generation: "gen-99",
      registered_seat: { project_folder: "C:/Projects/Meridian", seat_id: "w7" },
      launch: {
        harness: "codex",
        folder: "C:/Projects/Meridian/w7",
        model: "gpt-6",
        effort: "high",
        permissionMode: "full",
        resume: "",
        fast: false,
        profileId: null,
        accountId: null,
        seatRole: null,
      },
    });

    // 1. Obsolete A exit callback arrives (sessionId: session-provisional-a)
    provAutoClose!(Promise.resolve(), "session-provisional-a", "gen-old");
    // Obsolete callback must NOT close adopted panel B!
    expect(api.panels.length).toBe(1);

    // 2. Adopted B exit callback arrives (sessionId: session-winner-b)
    const adoptedAutoClose = (panel.params as TermParams).onAutoClose;
    expect(adoptedAutoClose).toBe(provAutoClose);
    adoptedAutoClose!(Promise.resolve(), "session-winner-b", "obsolete-generation");
    expect(api.panels.length).toBe(1);
    adoptedAutoClose!(Promise.resolve(), "session-winner-b", "gen-99");
    await new Promise((r) => setTimeout(r, 10));
    // Adopted B exit closes the panel
    expect(api.panels.length).toBe(0);
  });

  it("adopts CREATED registered result in place, recording generation and winning launch snapshot while preserving creator ownership", () => {
    const { dockviewProps, stage } = renderStage();
    const api = fakeApi();
    (dockviewProps.onReady as (e: { api: unknown }) => void)({ api });

    stage.addTerminal("codex", "C:/Projects/Meridian/w7", "losing-model", {
      sessionId: "session-created-1",
      autoClose: true,
      registeredSeat: { projectFolder: "C:/Projects/Meridian", seatId: "w7" },
    });
    const panel = api.panels[0];
    const originalAutoClose = panel.params.onAutoClose;
    const onAdoptSession = (panel.params as TermParams).onAdoptSession;

    onAdoptSession!({
      id: "session-created-1",
      reused: false,
      generation: "gen-created-1",
      registered_seat: { project_folder: "C:/Projects/Meridian", seat_id: "w7" },
      launch: {
        harness: "codex",
        folder: "C:/Projects/Meridian/w7",
        model: "winning-model",
        effort: "high",
        permissionMode: "bypass",
        resume: "res-1",
        fast: true,
        profileId: "prof-win",
        accountId: "acct-win",
        seatRole: "worker",
      },
    });

    expect(panel.params.sessionId).toBe("session-created-1");
    expect(panel.params.generation).toBe("gen-created-1");
    expect(panel.params.onAutoClose).toBe(originalAutoClose);
    expect(panel.params.model).toBe("winning-model");
    expect(panel.params.profileId).toBe("prof-win");
    expect(panel.params.accountId).toBe("acct-win");
    // Preserves creator ownership (attach is false, attachmentIntent is normal)
    expect(panel.params.attach).toBe(false);
    expect(panel.params.attachmentIntent).toBe("normal");
  });

  it("assigns explicit freeform intent to ordinary fresh terminals while preserving desk/router untagged behavior", () => {
    const { dockviewProps, stage } = renderStage();
    const api = fakeApi();
    (dockviewProps.onReady as (e: { api: unknown }) => void)({ api });

    // 1. Fresh ordinary terminal (launched without registered seat or seatRole)
    stage.addTerminal("claude", "C:/Projects/Meridian/w7", "claude-3-7-sonnet");
    const freshPanel = api.panels.find((p) => p.params.harness === "claude");
    expect(freshPanel).toBeDefined();
    expect(freshPanel!.params.terminalKind).toBe("freeform");
    expect(freshPanel!.params.registeredSeat).toBeUndefined();

    // 2. Desk terminal (has seatRole: "desk")
    stage.addTerminal("claude", "C:\Users\dev/Home Base", "opus", { seatRole: "desk" });
    const deskPanel = api.panels.find((p) => p.params.seatRole === "desk");
    expect(deskPanel).toBeDefined();
    expect(deskPanel!.params.terminalKind).toBeUndefined();

    // 3. Registered worker terminal (has registeredSeat)
    stage.addTerminal("codex", "C:/Projects/Meridian/w7", "gpt-6", {
      registeredSeat: { projectFolder: "C:/Projects/Meridian", seatId: "w7" },
    });
    const workerPanel = api.panels.find((p) => p.params.registeredSeat !== undefined);
    expect(workerPanel).toBeDefined();
    expect(workerPanel!.params.terminalKind).toBeUndefined();
    expect(workerPanel!.params.registeredSeat).toEqual({
      projectFolder: "C:/Projects/Meridian",
      seatId: "w7",
    });
  });
});
