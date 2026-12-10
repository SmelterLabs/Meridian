/** McRail: the attention summary integration (I-WIRE-U). Shared setup: McRail.fixture.tsx. */
import {
  invokeMock,
  walk,
  renderRail,
  rerenderRail,
  runEffects,
} from "./McRail.fixture";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { resetSeatRosterForTesting } from "./seatPresentation";
import { AttentionSummary as AttentionSummaryMock } from "./AttentionSummary";

describe("McRail attention summary integration (I-WIRE-U)", () => {
  const ATTENTION_PROJECTS = [
    {
      name: "Atlas",
      key: "atlas",
      folder: "C:\\dev\\Atlas",
      createdAt: "",
      lastActiveAt: "",
      layout: "sibling",
      workers: [
        // Identical display label to Bolt's seat on purpose.
        { id: "atlas-w1", harness: "claude", folder: "C:\\dev\\Atlas-claude", label: "Worker 1" },
      ],
    },
    {
      name: "Bolt",
      key: "bolt",
      folder: "C:\\dev\\Bolt",
      createdAt: "",
      lastActiveAt: "",
      layout: "nested",
      workers: [
        { id: "bolt-w1", harness: "codex", folder: "C:\\dev\\Bolt\\w1", label: "Worker 1" },
      ],
    },
  ] as any[];

  function installDomStubs() {
    (globalThis as { window?: EventTarget }).window = new EventTarget();
    const previousDocument = (globalThis as unknown as { document?: unknown }).document;
    (globalThis as unknown as { document: { visibilityState: string; addEventListener: () => void; removeEventListener: () => void } }).document = {
      visibilityState: "visible",
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    return () => {
      delete (globalThis as { window?: EventTarget }).window;
      (globalThis as unknown as { document?: unknown }).document = previousDocument;
    };
  }

  function attentionPropsOf(tree: any): any | null {
    let found: any = null;
    walk(tree, (node: any) => {
      if (!found && node.type === AttentionSummaryMock) found = node;
    });
    return found ? found.props : null;
  }

  beforeEach(() => {
    invokeMock.mockClear();
    resetSeatRosterForTesting();
  });

  it("builds attention rows from the validated PTY roster: registered identity routing, freeform folder routing, dead omitted, ids deduped", () => {
    const restore = installDomStubs();
    try {
      const onFocusAttention = vi.fn();
      const tree = renderRail({
        projects: ATTENTION_PROJECTS,
        fleetProject: ATTENTION_PROJECTS[0],
        ptySessions: [
          { id: "pty-atlas", folder: "C:\\dev\\Atlas-claude", alive: true, registeredSeat: { projectFolder: "C:\\dev\\Atlas", seatId: "atlas-w1" } },
          { id: "pty-bolt", folder: "C:\\dev\\Bolt\\w1", alive: true, registeredSeat: { projectFolder: "C:\\dev\\Bolt", seatId: "bolt-w1" } },
          { id: "pty-free", folder: "C:\\dev\\Atlas", alive: true, terminalKind: "freeform" },
          { id: "pty-dead", folder: "C:\\dev\\Atlas-claude", alive: false },
          // Duplicate id: dropped before it can double a row.
          { id: "pty-atlas", folder: "C:\\dev\\Atlas-claude", alive: true },
        ] as any[],
        onFocusAttentionSession: onFocusAttention,
      });
      const unmount = runEffects();
      unmount();

      const props = attentionPropsOf(tree);
      expect(props).toBeTruthy();
      expect(props.onFocus).toBe(onFocusAttention);
      expect(props.projects).toBe(ATTENTION_PROJECTS);
      const atlasKey = "c:\\dev\\atlas";
      const boltKey = "c:\\dev\\bolt";
      expect(props.sessionsByWorkspace.get(atlasKey).map((row: any) => row.id)).toEqual([
        "pty-atlas",
        "pty-free",
      ]);
      expect(props.sessionsByWorkspace.get(boltKey).map((row: any) => row.id)).toEqual([
        "pty-bolt",
      ]);
      // Identical seat labels across projects never merge: distinct worker ids
      // stay distinct rows under their own project keys.
      expect(props.sessionsByWorkspace.size).toBe(2);
    } finally {
      restore();
    }
  });

  it("does not mount the attention summary without the navigation callback", () => {
    const restore = installDomStubs();
    try {
      const tree = renderRail({ projects: ATTENTION_PROJECTS, fleetProject: ATTENTION_PROJECTS[0] });
      const unmount = runEffects();
      unmount();
      expect(attentionPropsOf(tree)).toBeNull();
    } finally {
      restore();
    }
  });

  it("renders the bounded attention notice line when supplied", () => {
    const restore = installDomStubs();
    try {
      const tree = renderRail({
        projects: ATTENTION_PROJECTS,
        fleetProject: ATTENTION_PROJECTS[0],
        onFocusAttentionSession: vi.fn(),
        attentionNotice: "That terminal has exited or is no longer listed.",
      });
      const unmount = runEffects();
      let notice: any;
      walk(tree, (node: any) => {
        if (node.props?.["data-testid"] === "mc-attention-notice") notice = node;
      });
      expect(notice).toBeTruthy();
      expect(notice.props.children).toContain("no longer listed");
      unmount();
    } finally {
      restore();
    }
  });

  it("tracks list coverage in the existing poll: unknown first, available on a valid read, unavailable with retained rows on failure", async () => {
    const restore = installDomStubs();
    const previousInvoke = invokeMock.mockImplementation;
    try {
      const rows = [
        { id: "pty-atlas", folder: "C:\\dev\\Atlas-claude", alive: true },
      ];
      invokeMock.mockImplementation((cmd: unknown) => {
        if (cmd === "pty_list_sessions") return Promise.resolve(rows);
        return Promise.resolve([]);
      });

      let tree = renderRail({ projects: ATTENTION_PROJECTS, fleetProject: ATTENTION_PROJECTS[0], onFocusAttentionSession: vi.fn() });
      const cleanups = [runEffects()];
      // Before any read lands, coverage is honestly unknown.
      expect(attentionPropsOf(tree).listCoverage).toEqual({
        status: "unknown",
        staleRows: false,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      tree = rerenderRail({ projects: ATTENTION_PROJECTS, fleetProject: ATTENTION_PROJECTS[0], onFocusAttentionSession: vi.fn() });
      cleanups.push(runEffects());
      expect(attentionPropsOf(tree).listCoverage).toEqual({
        status: "available",
        staleRows: false,
      });

      // A failed read keeps the rows and flags them as possibly stale.
      invokeMock.mockImplementation((cmd: unknown) => {
        if (cmd === "pty_list_sessions") return Promise.reject(new Error("bridge down"));
        return Promise.resolve([]);
      });
      tree = rerenderRail({ projects: ATTENTION_PROJECTS, fleetProject: ATTENTION_PROJECTS[0], onFocusAttentionSession: vi.fn() });
      cleanups.push(runEffects());
      await new Promise((resolve) => setTimeout(resolve, 0));
      tree = rerenderRail({ projects: ATTENTION_PROJECTS, fleetProject: ATTENTION_PROJECTS[0], onFocusAttentionSession: vi.fn() });
      cleanups.push(runEffects());
      expect(attentionPropsOf(tree).listCoverage).toEqual({
        status: "unavailable",
        staleRows: true,
      });

      // An authoritative empty successful read is available, not unavailable.
      invokeMock.mockImplementation((cmd: unknown) => {
        if (cmd === "pty_list_sessions") return Promise.resolve([]);
        return Promise.resolve([]);
      });
      tree = rerenderRail({ projects: ATTENTION_PROJECTS, fleetProject: ATTENTION_PROJECTS[0], onFocusAttentionSession: vi.fn() });
      cleanups.push(runEffects());
      await new Promise((resolve) => setTimeout(resolve, 0));
      tree = rerenderRail({ projects: ATTENTION_PROJECTS, fleetProject: ATTENTION_PROJECTS[0], onFocusAttentionSession: vi.fn() });
      cleanups.push(runEffects());
      expect(attentionPropsOf(tree).listCoverage).toEqual({
        status: "available",
        staleRows: false,
      });
      cleanups.forEach((cleanup) => cleanup());
    } finally {
      restore();
      invokeMock.mockImplementation(previousInvoke ?? (async () => undefined));
    }
  });

  it("a malformed list read is unavailable, never an authoritative empty", async () => {
    const restore = installDomStubs();
    const previousInvoke = invokeMock.mockImplementation;
    try {
      invokeMock.mockImplementation((cmd: unknown) => {
        if (cmd === "pty_list_sessions") return Promise.resolve([{ id: 7 }]);
        return Promise.resolve([]);
      });
      renderRail({ projects: ATTENTION_PROJECTS, fleetProject: ATTENTION_PROJECTS[0], onFocusAttentionSession: vi.fn() });
      const cleanups = [runEffects()];
      await new Promise((resolve) => setTimeout(resolve, 0));
      const next = rerenderRail({ projects: ATTENTION_PROJECTS, fleetProject: ATTENTION_PROJECTS[0], onFocusAttentionSession: vi.fn() });
      cleanups.push(runEffects());
      expect(attentionPropsOf(next).listCoverage.status).toBe("unavailable");
      cleanups.forEach((cleanup) => cleanup());
    } finally {
      restore();
      invokeMock.mockImplementation(previousInvoke ?? (async () => undefined));
    }
  });

  it("a successful PTY list with a failed registry read is an unavailable summary, not an all-clear", async () => {
    const restore = installDomStubs();
    const previousInvoke = invokeMock.mockImplementation;
    try {
      invokeMock.mockImplementation((cmd: unknown) => {
        if (cmd === "pty_list_sessions") {
          return Promise.resolve([
            { id: "pty-atlas", folder: "C:\\dev\\Atlas-claude", alive: true },
          ]);
        }
        return Promise.resolve([]);
      });
      renderRail({
        projects: ATTENTION_PROJECTS,
        fleetProject: ATTENTION_PROJECTS[0],
        projectsLoadError: { message: "Bridge unavailable" } as any,
        onFocusAttentionSession: vi.fn(),
      });
      const cleanups = [runEffects()];
      await new Promise((resolve) => setTimeout(resolve, 0));
      const next = rerenderRail({
        projects: ATTENTION_PROJECTS,
        fleetProject: ATTENTION_PROJECTS[0],
        projectsLoadError: { message: "Bridge unavailable" } as any,
        onFocusAttentionSession: vi.fn(),
      });
      cleanups.push(runEffects());
      const coverage = attentionPropsOf(next).listCoverage;
      // The terminal list itself read fine, but routing is unavailable: the
      // summary must not paint "Nothing needs you" over dropped rows.
      expect(coverage.status).toBe("unavailable");
      expect(coverage.staleRows).toBe(true);
      cleanups.forEach((cleanup) => cleanup());
    } finally {
      restore();
      invokeMock.mockImplementation(previousInvoke ?? (async () => undefined));
    }
  });

  it("a PENDING first registry read is not a success: coverage stays unknown even with a successful PTY read", async () => {
    const restore = installDomStubs();
    const previousInvoke = invokeMock.mockImplementation;
    try {
      invokeMock.mockImplementation((cmd: unknown) => {
        if (cmd === "pty_list_sessions") {
          return Promise.resolve([
            { id: "pty-atlas", folder: "C:\\dev\\Atlas-claude", alive: true },
          ]);
        }
        return Promise.resolve([]);
      });
      renderRail({
        projects: ATTENTION_PROJECTS,
        fleetProject: ATTENTION_PROJECTS[0],
        projectsPending: true,
        onFocusAttentionSession: vi.fn(),
      });
      const cleanups = [runEffects()];
      await new Promise((resolve) => setTimeout(resolve, 0));
      const next = rerenderRail({
        projects: ATTENTION_PROJECTS,
        fleetProject: ATTENTION_PROJECTS[0],
        projectsPending: true,
        onFocusAttentionSession: vi.fn(),
      });
      cleanups.push(runEffects());
      // The PTY read succeeded, but routing rides on a registry read that has
      // not settled: retained rows are not a proven all-clear.
      expect(attentionPropsOf(next).listCoverage.status).toBe("unknown");
      // Once the registry read settles, the same data becomes available.
      const settled = rerenderRail({
        projects: ATTENTION_PROJECTS,
        fleetProject: ATTENTION_PROJECTS[0],
        projectsPending: false,
        onFocusAttentionSession: vi.fn(),
      });
      cleanups.push(runEffects());
      expect(attentionPropsOf(settled).listCoverage.status).toBe("available");
      cleanups.forEach((cleanup) => cleanup());
    } finally {
      restore();
      invokeMock.mockImplementation(previousInvoke ?? (async () => undefined));
    }
  });

  it("mounting and re-rendering the attention section adds zero requests and zero timers beyond the existing poll", async () => {
    const restore = installDomStubs();
    const previousInvoke = invokeMock.mockImplementation;
    try {
      invokeMock.mockImplementation(async () => []);
      const intervalSpy = vi.spyOn(globalThis, "setInterval");

      const commandsWith = () => invokeMock.mock.calls.map((call) => String(call[0])).sort();

      renderRail({ projects: ATTENTION_PROJECTS, fleetProject: ATTENTION_PROJECTS[0] });
      const baseCleanups = [runEffects()];
      rerenderRail({ projects: ATTENTION_PROJECTS, fleetProject: ATTENTION_PROJECTS[0] });
      baseCleanups.push(runEffects());
      rerenderRail({ projects: ATTENTION_PROJECTS, fleetProject: ATTENTION_PROJECTS[0] });
      baseCleanups.push(runEffects());
      await new Promise((resolve) => setTimeout(resolve, 0));
      const baseCommands = commandsWith();
      const baseIntervals = intervalSpy.mock.calls.length;
      baseCleanups.forEach((cleanup) => cleanup());

      invokeMock.mockClear();
      intervalSpy.mockClear();
      const attentionCallback = vi.fn();
      renderRail({
        projects: ATTENTION_PROJECTS,
        fleetProject: ATTENTION_PROJECTS[0],
        onFocusAttentionSession: attentionCallback,
      });
      const cleanups = [runEffects()];
      rerenderRail({
        projects: ATTENTION_PROJECTS,
        fleetProject: ATTENTION_PROJECTS[0],
        onFocusAttentionSession: attentionCallback,
      });
      cleanups.push(runEffects());
      rerenderRail({
        projects: ATTENTION_PROJECTS,
        fleetProject: ATTENTION_PROJECTS[0],
        onFocusAttentionSession: attentionCallback,
      });
      cleanups.push(runEffects());
      await new Promise((resolve) => setTimeout(resolve, 0));
      cleanups.forEach((cleanup) => cleanup());

      // Same command set, same count: no second list_sessions, no
      // worker-activity poll, no new endpoint of any kind.
      expect(commandsWith()).toEqual(baseCommands);
      expect(intervalSpy.mock.calls.length).toBe(baseIntervals);
      expect(commandsWith()).not.toContain("worker-activity");
      intervalSpy.mockRestore();
    } finally {
      restore();
      invokeMock.mockImplementation(previousInvoke ?? (async () => undefined));
    }
  });
});
