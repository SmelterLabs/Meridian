import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const invokeMock = vi.fn();
vi.mock("../transport", () => ({
  getTransport: () => ({
    call: (...a: unknown[]) => invokeMock(...a),
  }),
}));

import { reattachPlan, reattachOnMount, resolveSessionProject, scheduleStaggered } from "./reattach";
const NOTES_FOLDER = "C:\\Projects\\Notes";
import { rememberTerminalPlace } from "./terminalPlaces";

describe("scheduleStaggered", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("runs the first item synchronously and defers the rest (no synchronous burst)", () => {
    vi.useFakeTimers();
    const ran: number[] = [];
    const items = [0, 1, 2].map((n) => () => ran.push(n));

    scheduleStaggered(items);
    // Only the first item paints immediately; the rest are still queued.
    expect(ran).toEqual([0]);

    vi.runAllTimers();
    expect(ran).toEqual([0, 1, 2]);
  });

  it("preserves order across the whole list", () => {
    vi.useFakeTimers();
    const ran: number[] = [];
    scheduleStaggered([0, 1, 2, 3, 4].map((n) => () => ran.push(n)));
    vi.runAllTimers();
    expect(ran).toEqual([0, 1, 2, 3, 4]);
  });

  it("isolates a throwing item so later items still run", () => {
    vi.useFakeTimers();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const ran: number[] = [];
    scheduleStaggered([
      () => ran.push(0),
      () => {
        throw new Error("boom");
      },
      () => ran.push(2),
    ]);
    vi.runAllTimers();
    expect(ran).toEqual([0, 2]);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("cancel() drops all not-yet-run work", () => {
    vi.useFakeTimers();
    const ran: number[] = [];
    const handle = scheduleStaggered([0, 1, 2, 3].map((n) => () => ran.push(n)));
    expect(ran).toEqual([0]);
    handle.cancel();
    vi.runAllTimers();
    expect(ran).toEqual([0]);
  });

  it("stops the remainder as soon as shouldRun turns false", () => {
    vi.useFakeTimers();
    const ran: number[] = [];
    let alive = true;
    scheduleStaggered(
      [0, 1, 2, 3].map((n) => () => ran.push(n)),
      () => alive,
    );
    expect(ran).toEqual([0]);
    alive = false; // e.g. a superseding remount / disposed stage
    vi.runAllTimers();
    expect(ran).toEqual([0]);
  });

  it("does not run even the first item when shouldRun is already false", () => {
    vi.useFakeTimers();
    const ran: number[] = [];
    scheduleStaggered([0, 1].map((n) => () => ran.push(n)), () => false);
    vi.runAllTimers();
    expect(ran).toEqual([]);
  });

  it("is a no-op for an empty list", () => {
    expect(() => scheduleStaggered([])).not.toThrow();
  });

  it("uses requestIdleCallback with a bounded timeout when available", () => {
    const pending: Array<() => void> = [];
    const requestIdleCallback = vi.fn((cb: () => void, opts?: { timeout: number }) => {
      expect(opts?.timeout).toBe(200);
      pending.push(cb);
      return pending.length;
    });
    vi.stubGlobal("requestIdleCallback", requestIdleCallback);

    const ran: number[] = [];
    scheduleStaggered([0, 1, 2].map((n) => () => ran.push(n)));
    // First item is synchronous; the next is scheduled via requestIdleCallback.
    expect(ran).toEqual([0]);
    expect(requestIdleCallback).toHaveBeenCalledTimes(1);

    // Drain the idle queue in order.
    while (pending.length) {
      pending.shift()!();
    }
    expect(ran).toEqual([0, 1, 2]);
  });
});

describe("reattachPlan", () => {
  it("returns only sessions not already mounted", () => {
    const live = [
      { id: "a", harness: "claude", folder: "C:/x", model: "opus", bufferB64: "" },
      { id: "b", harness: "cmd", folder: "C:/y", model: "", bufferB64: "" },
    ];

    expect(reattachPlan(live, new Set(["a"])).map((s) => s.id)).toEqual(["b"]);
  });
});

describe("reattachOnMount generation guard and partitioning", () => {
  const projects = [
    { name: "Project X", folder: "C:/x", createdAt: "", lastActiveAt: "" },
    { name: "Project Y", folder: "C:/y", createdAt: "", lastActiveAt: "" },
  ];

  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue([
      { id: "a", harness: "claude", folder: "C:/x", model: "opus", bufferB64: "" },
      { id: "b", harness: "cmd", folder: "C:/y", model: "", bufferB64: "" },
    ]);
  });

  it("adds tiles when this mount is still current and folder matches project", async () => {
    const stage = { addTerminal: vi.fn() };
    await reattachOnMount(stage, new Set(), () => true, projects, "C:/x");
    expect(stage.addTerminal).toHaveBeenCalledTimes(1);
    const opts = stage.addTerminal.mock.calls[0][3];
    expect(opts).toMatchObject({
      sessionId: "a",
      attach: true,
      terminalRole: undefined,
    });
    expect(opts.serialized).toBeUndefined();
  });

  it("threads terminalRole through reattach so router dedup sees the reattached router", async () => {
    const stage = { addTerminal: vi.fn() };
    invokeMock.mockResolvedValue([
      { id: "router-1", harness: "claude", folder: "C:/x", model: "opus", bufferB64: "", terminalRole: "router" },
    ]);

    await reattachOnMount(stage, new Set(), () => true, projects, "C:/x");

    const opts = stage.addTerminal.mock.calls[0][3];
    expect(opts).toMatchObject({
      sessionId: "router-1",
      attach: true,
      terminalRole: "router",
    });
    expect(opts.serialized).toBeUndefined();
  });

  it("carries a daemon session profileId through reattach", async () => {
    const stage = { addTerminal: vi.fn() };
    invokeMock.mockResolvedValue([
      {
        id: "profiled",
        harness: "claude",
        folder: "C:/x",
        model: "opus",
        profileId: "claude-account-b",
        bufferB64: "",
      },
    ]);

    await reattachOnMount(stage, new Set(), () => true, projects, "C:/x");

    expect(stage.addTerminal.mock.calls[0][3]).toMatchObject({
      sessionId: "profiled",
      profileId: "claude-account-b",
    });
  });

  it("carries the runtime's accountId through reattach, and names none when the runtime has none", async () => {
    const withRuntime = { addTerminal: vi.fn() };
    invokeMock.mockResolvedValue([
      { id: "with", harness: "claude", folder: "C:/x", model: "opus", accountId: "claude_work", bufferB64: "" },
    ]);
    await reattachOnMount(withRuntime, new Set(), () => true, projects, "C:/x");
    expect(withRuntime.addTerminal.mock.calls[0][3]).toMatchObject({ sessionId: "with", accountId: "claude_work" });

    const withoutRuntime = { addTerminal: vi.fn() };
    invokeMock.mockResolvedValue([
      { id: "without", harness: "claude", folder: "C:/x", model: "opus", bufferB64: "" },
    ]);
    await reattachOnMount(withoutRuntime, new Set(), () => true, projects, "C:/x");
    expect(withoutRuntime.addTerminal.mock.calls[0][3]).toMatchObject({ sessionId: "without" });
    expect(withoutRuntime.addTerminal.mock.calls[0][3]).not.toHaveProperty("accountId");
  });

  it("leaves replay to WebSocket even when HTTP lists a non-empty buffer", async () => {
    const stage = { addTerminal: vi.fn() };
    const b64 = btoa("history");
    invokeMock.mockResolvedValue([
      { id: "a", harness: "claude", folder: "C:/x", model: "opus", bufferB64: b64 },
    ]);

    await reattachOnMount(stage, new Set(), () => true, projects, "C:/x");

    const opts = stage.addTerminal.mock.calls[0][3];
    expect(opts.serialized).toBeUndefined();
  });

  it("excludes a naturally exited session from live attach", async () => {
    const stage = { addTerminal: vi.fn() };
    invokeMock.mockResolvedValue([
      { id: "dead", harness: "claude", folder: "C:/x", model: "opus", bufferB64: "", alive: false },
    ]);
    const known = await reattachOnMount(stage, new Set(), () => true, projects, "C:/x");
    // It is still named, as ended, so that a restore can tell it from a terminal the Runtime lost.
    expect(known).toEqual([expect.objectContaining({ id: "dead", alive: false })]);
    expect(stage.addTerminal).not.toHaveBeenCalled();
  });

  it("never passes a kickoff or prompt during reattach", async () => {
    const stage = { addTerminal: vi.fn() };
    await reattachOnMount(stage, new Set(), () => true, projects, "C:/x");
    expect(stage.addTerminal).toHaveBeenCalledTimes(1);
    const lastCallArgs = stage.addTerminal.mock.calls[0];
    const opts = lastCallArgs[3];
    expect(opts).toBeDefined();
    expect((opts as any).kickoff).toBeUndefined();
    expect((opts as any).prompt).toBeUndefined();
  });

  it("adds nothing when a newer mount superseded this pass (no double-add)", async () => {
    const stage = { addTerminal: vi.fn() };
    await reattachOnMount(stage, new Set(), () => false, projects, "C:/x");
    expect(stage.addTerminal).not.toHaveBeenCalled();
  });

  it("adds nothing if the session project does not match the active stage workspaceFolder", async () => {
    const stage = { addTerminal: vi.fn() };
    await reattachOnMount(stage, new Set(), () => true, projects, "C:/z");
    expect(stage.addTerminal).not.toHaveBeenCalled();
  });

  it("staggers many reattaching sessions: first mounts synchronously, the rest on later ticks, in order", async () => {
    vi.useFakeTimers();
    const stage = { addTerminal: vi.fn() };
    invokeMock.mockResolvedValue([
      { id: "a", harness: "claude", folder: "C:/x", model: "opus", bufferB64: "" },
      { id: "b", harness: "codex", folder: "C:/x", model: "", bufferB64: "" },
      { id: "c", harness: "grok", folder: "C:/x", model: "", bufferB64: "" },
    ]);

    await reattachOnMount(stage, new Set(), () => true, projects, "C:/x");
    // First tile paints immediately; the rest are deferred (no burst).
    expect(stage.addTerminal).toHaveBeenCalledTimes(1);
    expect(stage.addTerminal.mock.calls[0][3].sessionId).toBe("a");

    vi.runAllTimers();
    expect(stage.addTerminal).toHaveBeenCalledTimes(3);
    expect(stage.addTerminal.mock.calls.map((c) => c[3].sessionId)).toEqual(["a", "b", "c"]);
    vi.useRealTimers();
  });

  it("cancels deferred reattach mounts when a newer mount supersedes the pass mid-stagger", async () => {
    vi.useFakeTimers();
    const stage = { addTerminal: vi.fn() };
    invokeMock.mockResolvedValue([
      { id: "a", harness: "claude", folder: "C:/x", model: "opus", bufferB64: "" },
      { id: "b", harness: "codex", folder: "C:/x", model: "", bufferB64: "" },
      { id: "c", harness: "grok", folder: "C:/x", model: "", bufferB64: "" },
    ]);

    let current = true;
    await reattachOnMount(stage, new Set(), () => current, projects, "C:/x");
    expect(stage.addTerminal).toHaveBeenCalledTimes(1);

    current = false; // a superseding remount invalidated this generation
    vi.runAllTimers();
    expect(stage.addTerminal).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("degrades an absent session list to an empty reattach pass", async () => {
    const stage = { addTerminal: vi.fn() };
    invokeMock.mockResolvedValue(undefined);

    await expect(
      reattachOnMount(stage, new Set(), () => true, projects, "C:/x"),
    ).resolves.toEqual([]);
    expect(stage.addTerminal).not.toHaveBeenCalled();
  });

  it("degrades a failed session lookup to an empty reattach pass", async () => {
    const stage = { addTerminal: vi.fn() };
    invokeMock.mockRejectedValue(new Error("transport unavailable"));

    await expect(
      reattachOnMount(stage, new Set(), () => true, projects, "C:/x"),
    ).resolves.toEqual([]);
    expect(stage.addTerminal).not.toHaveBeenCalled();
  });

  it("puts a session whose folder no project owns on no project's screen", async () => {
    invokeMock.mockResolvedValue([
      { id: "orphan", harness: "claude", folder: "C:/arbitrary", model: "opus", bufferB64: "" },
    ]);
    for (const workspace of [...projects.map((project) => project.folder), NOTES_FOLDER, ""]) {
      const stage = { addTerminal: vi.fn() };
      const live = await reattachOnMount(stage, new Set(), () => true, projects, workspace);
      expect(stage.addTerminal, workspace).not.toHaveBeenCalled();
      // It is still reported as running, which is what Diagnostics lists.
      expect(live.map((session) => session.id)).toEqual(["orphan"]);
    }
  });

  it("reattaches a session to its own project's stage with what the Runtime reports", async () => {
    const stage = { addTerminal: vi.fn() };
    const owner = projects[0]!;
    invokeMock.mockResolvedValue([
      { id: "orphan", harness: "claude", folder: owner.folder, model: "opus", bufferB64: "" },
    ]);

    await reattachOnMount(stage, new Set(), () => true, projects, owner.folder);
    expect(stage.addTerminal).toHaveBeenCalledTimes(1);
    const orphanOpts = stage.addTerminal.mock.calls[0][3];
    expect(orphanOpts).toMatchObject({
      sessionId: "orphan",
      attach: true,
      terminalRole: undefined,
    });
    expect(orphanOpts.serialized).toBeUndefined();

    stage.addTerminal.mockClear();

    await reattachOnMount(stage, new Set(), () => true, projects, "C:/some/other/project");
    expect(stage.addTerminal).not.toHaveBeenCalled();
  });

  it("passes terminalKind and generation from SessionInfo to addTerminal", async () => {
    const stage = { addTerminal: vi.fn() };
    invokeMock.mockResolvedValue([
      {
        id: "sess-free",
        harness: "cmd",
        folder: "C:/x",
        model: "",
        bufferB64: "",
        generation: "gen-200",
        terminal_kind: "freeform",
      },
    ]);

    await reattachOnMount(stage, new Set(), () => true, projects, "C:/x");
    expect(stage.addTerminal).toHaveBeenCalledTimes(1);
    expect(stage.addTerminal.mock.calls[0][3]).toMatchObject({
      sessionId: "sess-free",
      attach: true,
      generation: "gen-200",
      terminalKind: "freeform",
    });
  });
});

describe("a task copy opened from another browser", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("is placed by the project key in its path, since this browser remembered no place for it", async () => {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    });
    try {
      const arbor = { name: "Arbor", key: "arbor", folder: "C:\\Projects\\Arbor", createdAt: "", lastActiveAt: "" };
      const bolt = { name: "Bolt", key: "bolt", folder: "C:\\Projects\\Bolt", createdAt: "", lastActiveAt: "" };
      // <task home>/<project key>/<task>
      const copy = "D:\\data\\tasks\\Arbor\\fix-the-login-a1b2c3d4";
      expect(resolveSessionProject({ folder: copy }, [bolt, arbor])).toBe(arbor);
      expect(resolveSessionProject({ folder: copy + "\\" }, [bolt, arbor])).toBe(arbor);
      // Only the folder directly above the copy names the project.
      expect(resolveSessionProject({ folder: copy + "\\src" }, [bolt, arbor])).toBeNull();
      expect(resolveSessionProject({ folder: "D:\\data\\tasks\\other\\fix" }, [bolt, arbor])).toBeNull();
      expect(resolveSessionProject({ folder: "arbor\\fix" }, [bolt, arbor])).toBeNull();

      invokeMock.mockResolvedValue([{ id: "t1", harness: "claude", folder: copy, model: "", bufferB64: "", terminalKind: "freeform" }]);
      const stage = { addTerminal: vi.fn() };
      await reattachOnMount(stage, new Set(), () => true, [bolt, arbor], arbor.folder);
      expect(stage.addTerminal.mock.calls.map((call) => call[3].sessionId)).toEqual(["t1"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("reattachOnMount routing", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("keeps the exact-folder policy for freeform sessions", async () => {
    const arbor = {
      name: "Arbor", key: "arbor", folder: "C:/Projects/Arbor", createdAt: "", lastActiveAt: "",
    };
    invokeMock.mockResolvedValue([
      { id: "free-1", harness: "cmd", folder: "C:/Projects/Arbor", model: "", bufferB64: "", terminalKind: "freeform" },
      { id: "free-2", harness: "cmd", folder: "D:/Unrelated", model: "", bufferB64: "", terminalKind: "freeform" },
    ]);

    const arborStage = { addTerminal: vi.fn() };
    await reattachOnMount(arborStage, new Set(), () => true, [arbor], "C:/Projects/Arbor");
    expect(arborStage.addTerminal).toHaveBeenCalledTimes(1);
    expect(arborStage.addTerminal.mock.calls[0][3]).toMatchObject({ sessionId: "free-1", terminalKind: "freeform" });

    // The unrelated folder belongs to no project, so no stage takes it.
    const otherStage = { addTerminal: vi.fn() };
    await reattachOnMount(otherStage, new Set(), () => true, [arbor], NOTES_FOLDER);
    expect(otherStage.addTerminal).not.toHaveBeenCalled();
  });

  it("reattaches a session this cockpit opened with normal control, never as an observer", async () => {
    const arbor = {
      name: "Arbor", key: "arbor", folder: "C:/Projects/Arbor", createdAt: "", lastActiveAt: "",
    };
    invokeMock.mockResolvedValue([
      { id: "free-1", harness: "cmd", folder: "C:/Projects/Arbor", model: "", bufferB64: "", terminalKind: "freeform" },
      { id: "plain-1", harness: "cmd", folder: "C:/Projects/Arbor", model: "", bufferB64: "" },
    ]);
    const stage = { addTerminal: vi.fn() };
    await reattachOnMount(stage, new Set(), () => true, [arbor], "C:/Projects/Arbor");
    for (const call of stage.addTerminal.mock.calls) {
      expect(call[3]).not.toHaveProperty("attachmentIntent");
    }
    expect(stage.addTerminal).toHaveBeenCalled();
  });

  it("returns a terminal opened in a task's copy to the project it was opened from", async () => {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    });
    try {
      const arbor = {
        name: "Arbor", key: "arbor", folder: "C:\\Projects\\Arbor", createdAt: "", lastActiveAt: "",
      };
      const bolt = {
        name: "Bolt", key: "bolt", folder: "C:\\Projects\\Bolt", createdAt: "", lastActiveAt: "",
      };
      const copy = "C:\\Tasks\\copies\\fix-the-login-a1b2c3d4";
      invokeMock.mockResolvedValue([
        { id: "t1", harness: "claude", folder: copy, model: "", bufferB64: "", terminalKind: "freeform" },
      ]);
      const mountedOn = async (projects: typeof arbor[], workspace: string) => {
        const stage = { addTerminal: vi.fn() };
        await reattachOnMount(stage, new Set(), () => true, projects, workspace);
        return stage.addTerminal.mock.calls.map((call) => call[3].sessionId);
      };

      // Before the place is remembered no project owns the folder: it is on no screen.
      expect(await mountedOn([bolt, arbor], arbor.folder)).toEqual([]);
      expect(await mountedOn([bolt, arbor], bolt.folder)).toEqual([]);

      rememberTerminalPlace(copy, { projectFolder: arbor.folder, label: "Fix the login" });
      expect(await mountedOn([bolt, arbor], arbor.folder)).toEqual(["t1"]);
      expect(await mountedOn([bolt, arbor], bolt.folder)).toEqual([]);

      // The remembered project is gone from the registry: no project owns it again.
      expect(await mountedOn([bolt], bolt.folder)).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
