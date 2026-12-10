import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const invokeMock = vi.fn();
vi.mock("../transport", () => ({
  getTransport: () => ({
    call: (...a: unknown[]) => invokeMock(...a),
  }),
}));

import { reattachPlan, reopenPlan, reattachOnMount, scheduleStaggered } from "./reattach";
import { HOME_BASE_FOLDER } from "./homeBase";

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

describe("reopenPlan persistence/rehydration", () => {
  it("given a registry with N registered seats and M<N live sessions, the reopen set is the N-(live) registered seats; reattach still restores the live ones; nothing is duplicated", () => {
    const registered = [
      {
        id: "atlas-opencode2",
        harness: "opencode",
        folder: "C:\\dev\\Atlas-opencode2",
        model: "llama.cpp/qwen3.8-27b",
        label: "Atlas Opencode 2",
      },
      {
        id: "atlas-opencode3",
        harness: "opencode",
        folder: "C:\\dev\\Atlas-opencode3",
        model: "opencode/claude-fable-5-1",
        label: "Atlas Opencode 3",
      },
      {
        id: "atlas-codex",
        harness: "codex",
        folder: "C:\\dev\\Atlas-codex",
        model: "gpt-5.6-sol-900k",
        label: "Atlas Codex",
      },
      // Duplicate entry in registry to assert deduplication
      {
        id: "atlas-opencode2",
        harness: "opencode",
        folder: "C:\\dev\\Atlas-opencode2",
        model: "llama.cpp/qwen3.8-27b",
        label: "Atlas Opencode 2",
      },
    ];
    // M=1 live session matching atlas-codex
    const live = [
      {
        id: "live-session-codex",
        harness: "codex",
        folder: "C:\\dev\\Atlas-codex",
        model: "gpt-5.6-sol-900k",
        bufferB64: "",
      },
    ];

    const reopen = reopenPlan(registered, live);
    // N=3 unique registered seats minus M=1 live seat => 2 reopen seats
    expect(reopen).toHaveLength(2);
    expect(reopen.map((s) => s.id)).toEqual(["atlas-opencode2", "atlas-opencode3"]);
    expect(reopen[0].model).toBe("llama.cpp/qwen3.8-27b");
    expect(reopen[1].model).toBe("opencode/claude-fable-5-1");

    // reattachPlan still restores the live ones
    const reattached = reattachPlan(live, new Set());
    expect(reattached.map((s) => s.id)).toEqual(["live-session-codex"]);
  });

  it("excludes retiring seats from the reopen set", () => {
    const registered = [
      {
        id: "atlas-opencode2",
        harness: "opencode",
        folder: "C:\\dev\\Atlas-opencode2",
        model: "llama.cpp/qwen3.8-27b",
        retiring: true,
      },
      {
        id: "atlas-opencode3",
        harness: "opencode",
        folder: "C:\\dev\\Atlas-opencode3",
        model: "opencode/claude-fable-5-1",
      },
    ];
    const live: any[] = [];
    const reopen = reopenPlan(registered, live);
    expect(reopen.map((s) => s.id)).toEqual(["atlas-opencode3"]);
  });

  it("filters out seats that are already staged in existingIds", () => {
    const registered = [
      {
        id: "atlas-opencode2",
        harness: "opencode",
        folder: "C:\\dev\\Atlas-opencode2",
        model: "llama.cpp/qwen3.8-27b",
      },
      {
        id: "atlas-opencode3",
        harness: "opencode",
        folder: "C:\\dev\\Atlas-opencode3",
        model: "opencode/claude-fable-5-1",
      },
    ];
    const live: any[] = [];
    const existingIds = new Set(["atlas-opencode2"]);
    const reopen = reopenPlan(registered, live, existingIds);
    expect(reopen.map((s) => s.id)).toEqual(["atlas-opencode3"]);
  });

  it("open-vs-closed: given 2 registered OpenCode seats, one open in live sessions and one not, only the closed one is reopenable and there is no duplicate", () => {
    const registered = [
      {
        id: "atlas-opencode6",
        harness: "opencode",
        folder: "C:\\dev\\Atlas-opencode6",
        model: "llama.cpp/qwen3.8-27b",
        label: "Atlas Opencode 6",
      },
      {
        id: "atlas-opencode7",
        harness: "opencode",
        folder: "C:\\dev\\Atlas-opencode7",
        model: "llama.cpp/qwen3.8-27b",
        label: "Atlas Opencode 7",
      },
    ];
    // atlas-opencode6 has an open live tile / session; atlas-opencode7 does not
    const live = [
      {
        id: "chat:C:\\dev\\Atlas-opencode6:opencode",
        harness: "opencode",
        folder: "C:\\dev\\Atlas-opencode6",
        model: "llama.cpp/qwen3.8-27b",
        bufferB64: "",
      },
    ];
    const reopen = reopenPlan(registered, live);
    expect(reopen).toHaveLength(1);
    expect(reopen[0].id).toBe("atlas-opencode7");
    expect(reopen[0].folder).toBe("C:\\dev\\Atlas-opencode7");
    expect(reopen[0].model).toBe("llama.cpp/qwen3.8-27b");
    // open seat is NOT in reopen set
    expect(reopen.some((w) => w.id === "atlas-opencode6")).toBe(false);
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
      seatRole: undefined,
    });
    expect(opts.serialized).toBeUndefined();
  });

  it("threads seatRole through reattach so router dedup sees the reattached router", async () => {
    const stage = { addTerminal: vi.fn() };
    invokeMock.mockResolvedValue([
      { id: "router-1", harness: "claude", folder: "C:/x", model: "opus", bufferB64: "", seatRole: "router" },
    ]);

    await reattachOnMount(stage, new Set(), () => true, projects, "C:/x");

    const opts = stage.addTerminal.mock.calls[0][3];
    expect(opts).toMatchObject({
      sessionId: "router-1",
      attach: true,
      seatRole: "router",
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

  it("carries the runtime's accountId through reattach, and the remembered choice when the runtime has none", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    store.set("meridian.account.seat.c:\\x", "claude_personal_2");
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
    expect(withoutRuntime.addTerminal.mock.calls[0][3]).toMatchObject({
      sessionId: "without",
      accountId: "claude_personal_2",
    });

    // A cmd tile in that same folder never inherits the folder's Claude choice.
    const cmdStage = { addTerminal: vi.fn() };
    invokeMock.mockResolvedValue([{ id: "shell", harness: "cmd", folder: "C:/x", model: "", bufferB64: "" }]);
    await reattachOnMount(cmdStage, new Set(), () => true, projects, "C:/x");
    vi.unstubAllGlobals();
    expect(cmdStage.addTerminal.mock.calls[0][3]).not.toHaveProperty("accountId");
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

  it("excludes a naturally exited session from live attach and returns it for reopen", async () => {
    const stage = { addTerminal: vi.fn() };
    invokeMock.mockResolvedValue([
      { id: "dead", harness: "claude", folder: "C:/x", model: "opus", bufferB64: "", alive: false },
    ]);
    const live = await reattachOnMount(stage, new Set(), () => true, projects, "C:/x");
    expect(live).toEqual([]);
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

  it("reattaches null-project sessions to the Home Base stage as fallback", async () => {
    const stage = { addTerminal: vi.fn() };
    invokeMock.mockResolvedValue([
      { id: "orphan", harness: "claude", folder: "C:/arbitrary", model: "opus", bufferB64: "" },
    ]);

    await reattachOnMount(stage, new Set(), () => true, projects, HOME_BASE_FOLDER);
    expect(stage.addTerminal).toHaveBeenCalledTimes(1);
    const orphanOpts = stage.addTerminal.mock.calls[0][3];
    expect(orphanOpts).toMatchObject({
      sessionId: "orphan",
      attach: true,
      seatRole: undefined,
    });
    expect(orphanOpts.serialized).toBeUndefined();

    stage.addTerminal.mockClear();

    await reattachOnMount(stage, new Set(), () => true, projects, "C:/x");
    expect(stage.addTerminal).not.toHaveBeenCalled();
  });

  it("passes registeredSeat, terminalKind, and generation from SessionInfo to addTerminal", async () => {
    vi.useFakeTimers();
    const stage = { addTerminal: vi.fn() };
    invokeMock.mockResolvedValue([
      {
        id: "sess-reg",
        harness: "codex",
        folder: "C:/Projects/Meridian/w1",
        model: "gpt-5",
        bufferB64: "",
        generation: "gen-100",
        registered_seat: {
          project_folder: "C:/Projects/Meridian",
          seat_id: "meridian-w1",
        },
      },
      {
        id: "sess-free",
        harness: "cmd",
        folder: "C:/Projects/Meridian/w2",
        model: "",
        bufferB64: "",
        generation: "gen-200",
        terminal_kind: "freeform",
      },
    ]);

    const merProject = {
      key: "meridian",
      name: "Meridian",
      folder: "C:/Projects/Meridian",
      createdAt: "",
      lastActiveAt: "",
      workers: [
        { id: "meridian-w1", folder: "C:/Projects/Meridian/w1" },
        { id: "meridian-w2", folder: "C:/Projects/Meridian/w2" },
      ],
    };

    await reattachOnMount(stage, new Set(), () => true, [merProject], "C:/Projects/Meridian");
    vi.runAllTimers();
    expect(stage.addTerminal).toHaveBeenCalledTimes(2);

    const call1 = stage.addTerminal.mock.calls[0][3];
    expect(call1).toMatchObject({
      sessionId: "sess-reg",
      attach: true,
      generation: "gen-100",
      registeredSeat: {
        projectFolder: "C:/Projects/Meridian",
        seatId: "meridian-w1",
      },
    });

    const call2 = stage.addTerminal.mock.calls[1][3];
    expect(call2).toMatchObject({
      sessionId: "sess-free",
      attach: true,
      generation: "gen-200",
      terminalKind: "freeform",
    });
    vi.useRealTimers();
  });

  it("forwards observation-only attachmentIntent through reattachOnMount", async () => {
    vi.useFakeTimers();
    const stage = { addTerminal: vi.fn() };
    invokeMock.mockResolvedValue([
      {
        id: "sess-observe",
        harness: "codex",
        folder: "C:/Projects/Meridian/w1",
        model: "gpt-6",
        bufferB64: "",
      },
    ]);

    const merProject = {
      key: "meridian",
      name: "Meridian",
      folder: "C:/Projects/Meridian",
      createdAt: "",
      lastActiveAt: "",
      workers: [{ id: "meridian-w1", folder: "C:/Projects/Meridian/w1" }],
    };

    await reattachOnMount(
      stage,
      new Set(),
      () => true,
      [merProject],
      "C:/Projects/Meridian",
      "observe",
    );
    vi.runAllTimers();
    expect(stage.addTerminal).toHaveBeenCalledTimes(1);
    expect(stage.addTerminal.mock.calls[0][3]).toMatchObject({
      sessionId: "sess-observe",
      attach: true,
      attachmentIntent: "observe",
    });
    vi.useRealTimers();
  });
});

describe("reattachOnMount routing via the shared attention resolver (I-WIRE-U)", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("routes a registered session by its exact registeredSeat project folder, even when its cwd shape matches another project", async () => {
    const atlas = {
      name: "Atlas", key: "atlas", folder: "C:/Projects/Atlas", createdAt: "", lastActiveAt: "",
      workers: [{ id: "atlas-w1", folder: "C:/Projects/Atlas/w1" }],
    };
    const bolt = {
      name: "Bolt", key: "bolt", folder: "C:/Projects/Bolt", createdAt: "", lastActiveAt: "",
      layout: "sibling",
      workers: [{ id: "bolt-w1", folder: "C:/Projects/Bolt-codex" }],
    };
    invokeMock.mockResolvedValue([
      {
        id: "reg-1",
        harness: "claude",
        // This cwd is Bolt's sibling-worktree folder SHAPE, but the session is
        // a registered Atlas seat: the identity routes it, not the folder.
        folder: "C:/Projects/Bolt-codex",
        model: "opus",
        bufferB64: "",
        registeredSeat: { projectFolder: "C:/Projects/Atlas", seatId: "atlas-w1" },
      },
    ]);

    const atlasStage = { addTerminal: vi.fn() };
    await reattachOnMount(atlasStage, new Set(), () => true, [atlas, bolt], "C:/Projects/Atlas");
    expect(atlasStage.addTerminal).toHaveBeenCalledTimes(1);
    expect(atlasStage.addTerminal.mock.calls[0][3]).toMatchObject({
      sessionId: "reg-1",
      registeredSeat: { projectFolder: "C:/Projects/Atlas", seatId: "atlas-w1" },
    });

    const boltStage = { addTerminal: vi.fn() };
    await reattachOnMount(boltStage, new Set(), () => true, [atlas, bolt], "C:/Projects/Bolt");
    expect(boltStage.addTerminal).not.toHaveBeenCalled();
  });

  it("routes a registered nested-worktree session to its owning project workspace", async () => {
    const atlas = {
      name: "Atlas", key: "atlas", folder: "C:/Projects/Atlas", createdAt: "", lastActiveAt: "",
      layout: "nested",
      workers: [{ id: "atlas-w2", folder: "C:/Projects/Atlas/w2" }],
    };
    invokeMock.mockResolvedValue([
      {
        id: "nested-1",
        harness: "claude",
        folder: "C:/Projects/Atlas/w2",
        model: "",
        bufferB64: "",
        registeredSeat: { projectFolder: "c:/projects/atlas", seatId: "atlas-w2" },
      },
    ]);
    const stage = { addTerminal: vi.fn() };
    await reattachOnMount(stage, new Set(), () => true, [atlas], "C:/Projects/Atlas");
    expect(stage.addTerminal).toHaveBeenCalledTimes(1);
    expect(stage.addTerminal.mock.calls[0][3]).toMatchObject({
      sessionId: "nested-1",
      registeredSeat: { projectFolder: "c:/projects/atlas", seatId: "atlas-w2" },
    });
  });

  it("keeps the exact-folder/Home Base policy for freeform sessions", async () => {
    const atlas = {
      name: "Atlas", key: "atlas", folder: "C:/Projects/Atlas", createdAt: "", lastActiveAt: "",
    };
    invokeMock.mockResolvedValue([
      { id: "free-1", harness: "cmd", folder: "C:/Projects/Atlas", model: "", bufferB64: "", terminalKind: "freeform" },
      { id: "free-2", harness: "cmd", folder: "D:/Unrelated", model: "", bufferB64: "", terminalKind: "freeform" },
    ]);

    const atlasStage = { addTerminal: vi.fn() };
    await reattachOnMount(atlasStage, new Set(), () => true, [atlas], "C:/Projects/Atlas");
    expect(atlasStage.addTerminal).toHaveBeenCalledTimes(1);
    expect(atlasStage.addTerminal.mock.calls[0][3]).toMatchObject({ sessionId: "free-1", terminalKind: "freeform" });

    const homeStage = { addTerminal: vi.fn() };
    await reattachOnMount(homeStage, new Set(), () => true, [atlas], HOME_BASE_FOLDER);
    expect(homeStage.addTerminal).toHaveBeenCalledTimes(1);
    expect(homeStage.addTerminal.mock.calls[0][3]).toMatchObject({ sessionId: "free-2" });
  });

  it("never mounts a registered session whose project is missing from the registry — no Home Base fallback", async () => {
    const atlas = {
      name: "Atlas", key: "atlas", folder: "C:/Projects/Atlas", createdAt: "", lastActiveAt: "",
    };
    invokeMock.mockResolvedValue([
      {
        id: "ghost-1",
        harness: "claude",
        folder: "C:/Projects/Ghost/w1",
        model: "",
        bufferB64: "",
        registeredSeat: { projectFolder: "C:/Projects/Ghost", seatId: "ghost-w1" },
      },
    ]);
    // Neither Ghost's own workspace nor Home Base may mount it: an explicit
    // registered identity whose project is unavailable does not reattach.
    const homeStage = { addTerminal: vi.fn() };
    await reattachOnMount(homeStage, new Set(), () => true, [atlas], HOME_BASE_FOLDER);
    expect(homeStage.addTerminal).not.toHaveBeenCalled();

    const ghostStage = { addTerminal: vi.fn() };
    await reattachOnMount(ghostStage, new Set(), () => true, [atlas], "C:/Projects/Ghost");
    expect(ghostStage.addTerminal).not.toHaveBeenCalled();
  });

  it("never mounts a registered session whose worker id is unknown to the known project", async () => {
    const atlas = {
      name: "Atlas", key: "atlas", folder: "C:/Projects/Atlas", createdAt: "", lastActiveAt: "",
      workers: [{ id: "atlas-w1", harness: "claude", folder: "C:/Projects/Atlas/w1" }],
    };
    invokeMock.mockResolvedValue([
      {
        id: "impostor",
        harness: "claude",
        folder: "C:/Projects/Atlas/w1",
        model: "",
        bufferB64: "",
        registeredSeat: { projectFolder: "C:/Projects/Atlas", seatId: "atlas-w9" },
      },
    ]);
    const stage = { addTerminal: vi.fn() };
    await reattachOnMount(stage, new Set(), () => true, [atlas], "C:/Projects/Atlas");
    expect(stage.addTerminal).not.toHaveBeenCalled();
  });

  describe("attention exact-target cold attachment (only)", () => {
    it("mounts ONLY the exact target: a different id in the same folder never mounts, let alone focuses", async () => {
      vi.useFakeTimers();
      const atlas = {
        name: "Atlas", key: "atlas", folder: "C:/Projects/Atlas", createdAt: "", lastActiveAt: "",
        workers: [{ id: "atlas-w1", harness: "claude", folder: "C:/Projects/Atlas/w1" }],
      };
      invokeMock.mockResolvedValue([
        // A same-folder REPLACEMENT process plus the real target: only the
        // target may mount, and only as an observer.
        { id: "pty-replacement", harness: "claude", folder: "C:/Projects/Atlas/w1", model: "", bufferB64: "", registeredSeat: { projectFolder: "C:/Projects/Atlas", seatId: "atlas-w1" } },
        { id: "pty-target", generation: "gen-1", harness: "claude", folder: "C:/Projects/Atlas/w1", model: "", bufferB64: "", registeredSeat: { projectFolder: "C:/Projects/Atlas", seatId: "atlas-w1" } },
      ]);
      const stage = { addTerminal: vi.fn() };
      await reattachOnMount(
        stage,
        new Set(),
        () => true,
        [atlas],
        "C:/Projects/Atlas",
        "observe",
        { sessionId: "pty-target", generation: "gen-1", stillWanted: () => true },
      );
      vi.runAllTimers();
      expect(stage.addTerminal).toHaveBeenCalledTimes(1);
      expect(stage.addTerminal.mock.calls[0][3]).toMatchObject({
        sessionId: "pty-target",
        attach: true,
        attachmentIntent: "observe",
      });
      vi.useRealTimers();
    });

    it("a same-id different-generation incarnation is not the target: nothing mounts", async () => {
      vi.useFakeTimers();
      const atlas = {
        name: "Atlas", key: "atlas", folder: "C:/Projects/Atlas", createdAt: "", lastActiveAt: "",
        workers: [{ id: "atlas-w1", harness: "claude", folder: "C:/Projects/Atlas/w1" }],
      };
      invokeMock.mockResolvedValue([
        { id: "pty-target", harness: "claude", folder: "C:/Projects/Atlas/w1", model: "", bufferB64: "", generation: "gen-NEW" },
      ]);
      const stage = { addTerminal: vi.fn() };
      await reattachOnMount(
        stage,
        new Set(),
        () => true,
        [atlas],
        "C:/Projects/Atlas",
        "observe",
        { sessionId: "pty-target", generation: "gen-OLD", stillWanted: () => true },
      );
      vi.runAllTimers();
      expect(stage.addTerminal).not.toHaveBeenCalled();
      vi.useRealTimers();
    });

    it("a cleared intent (stillWanted false) mounts nothing — not even its own target", async () => {
      vi.useFakeTimers();
      const atlas = {
        name: "Atlas", key: "atlas", folder: "C:/Projects/Atlas", createdAt: "", lastActiveAt: "",
        workers: [{ id: "atlas-w1", harness: "claude", folder: "C:/Projects/Atlas/w1" }],
      };
      invokeMock.mockResolvedValue([
        { id: "pty-target", harness: "claude", folder: "C:/Projects/Atlas/w1", model: "", bufferB64: "" },
      ]);
      let wanted = false;
      const stage = { addTerminal: vi.fn() };
      // Cancelled BEFORE the awaits settle: nothing attaches at all.
      await reattachOnMount(
        stage,
        new Set(),
        () => true,
        [atlas],
        "C:/Projects/Atlas",
        "observe",
        { sessionId: "pty-target", stillWanted: () => wanted },
      );
      vi.runAllTimers();
      expect(stage.addTerminal).not.toHaveBeenCalled();

      // Wanted again: the exact target mounts once as an observer. Then a
      // later cold pass with the intent cleared mounts nothing.
      wanted = true;
      const stageTwo = { addTerminal: vi.fn() };
      await reattachOnMount(
        stageTwo,
        new Set(),
        () => true,
        [atlas],
        "C:/Projects/Atlas",
        "observe",
        { sessionId: "pty-target", stillWanted: () => wanted },
      );
      vi.runAllTimers();
      expect(stageTwo.addTerminal).toHaveBeenCalledTimes(1);

      wanted = false;
      const stageThree = { addTerminal: vi.fn() };
      await reattachOnMount(
        stageThree,
        new Set(),
        () => true,
        [atlas],
        "C:/Projects/Atlas",
        "observe",
        { sessionId: "pty-target", stillWanted: () => wanted },
      );
      vi.runAllTimers();
      expect(stageThree.addTerminal).not.toHaveBeenCalled();
      vi.useRealTimers();
    });
  });
});
