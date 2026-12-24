import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const invokeMock = vi.fn();
vi.mock("../transport", () => ({
  getTransport: () => ({
    call: (...a: unknown[]) => invokeMock(...a),
  }),
}));

import {
  loadBootManifest,
  resetBootManifestForTests,
  resurrectWorkspace,
  type ManifestEntry,
} from "./resurrect";
const NOTES_FOLDER = "C:\\Projects\\Notes";
import type { Project } from "./projectModel";

const projects: Project[] = [
  { name: "Arbor", folder: "C:\\dev\\Arbor", createdAt: "", lastActiveAt: "" },
  { name: "CS Console", folder: "C:\\dev\\CS Console", createdAt: "", lastActiveAt: "", layout: "nested" },
  {
    name: "Notes",
    folder: NOTES_FOLDER,
    createdAt: "",
    lastActiveAt: "",
    permanent: true,
  },
];

const meridian: Project = {
  name: "Meridian",
  folder: "C:\\Projects\\Meridian",
  createdAt: "",
  lastActiveAt: "",
};

function stageWithPanels(panels: { params?: unknown }[] = []) {
  return {
    addTerminal: vi.fn(),
    getApi: () => ({ panels }),
  };
}

const arborManifest: ManifestEntry[] = [
  {
    id: "g1",
    harness: "grok",
    folder: "C:\\dev\\Arbor-grok",
    model: "grok-4",
  },
  {
    id: "c1",
    harness: "claude",
    folder: "C:\\dev\\Arbor-claude",
    model: "sonnet",
    terminal_role: null,
  },
  {
    id: "hb1",
    harness: "claude",
    folder: NOTES_FOLDER,
    model: "opus",
    terminal_role: "desk",
  },
  {
    id: "cs1",
    harness: "codex",
    folder: "C:\\dev\\CS Console\\codex",
    model: "",
  },
];

describe("loadBootManifest memoization", () => {
  beforeEach(() => {
    resetBootManifestForTests();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(arborManifest);
  });

  it("invokes fleet_manifest once across two workspace loads", async () => {
    const a = await loadBootManifest();
    const b = await loadBootManifest();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("fleet_manifest");
    expect(a).toBe(b);
    expect(a).toEqual(arborManifest);
  });
});

describe("resurrectWorkspace", () => {
  beforeEach(() => {
    resetBootManifestForTests();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(arborManifest);
  });

  it("consumes a live cached row when another project opens, and still recovers an unopened dead project", async () => {
    const deadFolder = "C:\\dev\\Other-codex";
    invokeMock.mockResolvedValue([
      ...arborManifest,
      { id: "dead1", harness: "codex", folder: deadFolder, model: "" },
    ]);
    const withDead: Project[] = [
      ...projects,
      { name: "Other", folder: "C:\\dev\\Other", createdAt: "", lastActiveAt: "" },
    ];
    const liveA = [{ id: "live-g", harness: "grok", folder: "C:\\dev\\Arbor-grok" }];
    const arbor = stageWithPanels();
    const otherWorkspace = stageWithPanels();
    const dead = stageWithPanels();

    await resurrectWorkspace(arbor, "C:\\dev\\Arbor", withDead, liveA);
    expect(arbor.addTerminal).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalled();

    await resurrectWorkspace(otherWorkspace, "C:\\dev\\CS Console", withDead, liveA);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(otherWorkspace.addTerminal).toHaveBeenCalledTimes(1);
    expect(otherWorkspace.addTerminal.mock.calls[0]?.[1]).toBe("C:\\dev\\CS Console\\codex");

    arbor.addTerminal.mockClear();
    await resurrectWorkspace(arbor, "C:\\dev\\Arbor", withDead, []);
    const relaunched = arbor.addTerminal.mock.calls.map((call) => call[1]);
    expect(relaunched).not.toContain("C:\\dev\\Arbor-grok");
    expect(relaunched).toContain("C:\\dev\\Arbor-claude");

    await resurrectWorkspace(dead, "C:\\dev\\Other", withDead, []);
    expect(dead.addTerminal).toHaveBeenCalledTimes(1);
    expect(dead.addTerminal.mock.calls[0]?.[1]).toBe(deadFolder);
  });

  it("does not relaunch a recovery entry after it was already restored", async () => {
    const stage = stageWithPanels();
    await resurrectWorkspace(stage, "C:\\dev\\Arbor", projects, []);
    expect(stage.addTerminal).toHaveBeenCalledTimes(2);
    stage.addTerminal.mockClear();
    await resurrectWorkspace(stage, "C:\\dev\\Arbor", projects, []);
    expect(stage.addTerminal).not.toHaveBeenCalled();
  });

  it("does nothing when the workspace already has a live session", async () => {
    const stage = stageWithPanels();
    await resurrectWorkspace(
      stage,
      "C:\\dev\\Arbor",
      projects,
      [{ id: "live-g", harness: "grok", folder: "C:\\dev\\Arbor-grok" }],
    );
    expect(stage.addTerminal).not.toHaveBeenCalled();
    // Must not even load the manifest when live sessions exist.
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("respawns non-HB entries with current coding policy (not stale manifest models)", async () => {
    const stage = stageWithPanels();
    await resurrectWorkspace(stage, "C:\\dev\\Arbor", projects, []);

    expect(stage.addTerminal).toHaveBeenCalledTimes(2);
    // Manifest had grok-4; fresh process must use current policy.
    expect(stage.addTerminal).toHaveBeenCalledWith(
      "grok",
      "C:\\dev\\Arbor-grok",
      "grok-4.7",
      { sessionId: expect.any(String), effort: "high" },
    );
    // Claude tile: keep recorded harness; the fresh launch default is Opus 5.6.
    expect(stage.addTerminal).toHaveBeenCalledWith(
      "claude",
      "C:\\dev\\Arbor-claude",
      "claude-opus-5-6",
      { sessionId: expect.any(String), effort: "medium" },
    );
  });

  it("respawns a dead Codex Terra manifest entry as the Codex default (6.2 Sol/medium)", async () => {
    resetBootManifestForTests();
    invokeMock.mockResolvedValue([
      {
        id: "terra",
        harness: "codex",
        folder: "C:\\dev\\Arbor-codex",
        model: "gpt-5.6-terra",
      },
    ]);
    const stage = stageWithPanels();
    await resurrectWorkspace(stage, "C:\\dev\\Arbor", projects, []);
    expect(stage.addTerminal).toHaveBeenCalledWith(
      "codex",
      "C:\\dev\\Arbor-codex",
      "gpt-6.2-sol",
      { sessionId: expect.any(String), effort: "medium" },
    );
  });

  it("carries a manifest profileId into the restored terminal", async () => {
    resetBootManifestForTests();
    invokeMock.mockResolvedValue([
      {
        ...arborManifest[0],
        profileId: "grok-account-a",
      },
    ]);
    const stage = stageWithPanels();
    await resurrectWorkspace(stage, "C:\\dev\\Arbor", projects, []);

    expect(stage.addTerminal).toHaveBeenCalledWith(
      "grok",
      "C:\\dev\\Arbor-grok",
      "grok-4.7",
      { sessionId: expect.any(String), effort: "high", profileId: "grok-account-a" },
    );
  });

  it("brings a tile back on the account its manifest row names, and names none otherwise", async () => {
    resetBootManifestForTests();
    invokeMock.mockResolvedValue([
      { id: "p1", harness: "claude", folder: "C:\\dev\\Arbor", model: "opus[1m]" },
      { ...arborManifest[0], account_id: "grok_x" },
    ]);
    const stage = stageWithPanels();
    await resurrectWorkspace(stage, "C:\\dev\\Arbor", projects, []);

    expect(stage.addTerminal).toHaveBeenCalledWith(
      "claude",
      "C:\\dev\\Arbor",
      "claude-opus-5-6",
      { sessionId: expect.any(String), effort: "medium" },
    );
    expect(stage.addTerminal).toHaveBeenCalledWith(
      "grok",
      "C:\\dev\\Arbor-grok",
      "grok-4.7",
      expect.objectContaining({ accountId: "grok_x" }),
    );
  });

  it("brings nothing back for a folder no project owns", async () => {
    const stage = stageWithPanels();
    await resurrectWorkspace(stage, "C:\\dev\\Unregistered", projects, []);
    expect(stage.addTerminal).not.toHaveBeenCalled();
  });

  it("skips a folder+harness that already has a panel (one panel per pty)", async () => {
    const stage = stageWithPanels([
      {
        params: {
          sessionId: "existing",
          harness: "grok",
          folder: "C:\\dev\\Arbor-grok",
        },
      },
    ]);
    await resurrectWorkspace(stage, "C:\\dev\\Arbor", projects, []);
    // Claude tile only — grok already staged.
    expect(stage.addTerminal).toHaveBeenCalledTimes(1);
    expect(stage.addTerminal).toHaveBeenCalledWith(
      "claude",
      "C:\\dev\\Arbor-claude",
      "claude-opus-5-6",
      { sessionId: expect.any(String), effort: "medium" },
    );
  });

  it("bails mid-loop when isCurrent becomes false (StrictMode/HMR)", async () => {
    let current = true;
    const stage = {
      addTerminal: vi.fn(() => {
        current = false; // supersede after first add
      }),
      getApi: () => ({ panels: [] as { params?: unknown }[] }),
    };
    await resurrectWorkspace(
      stage,
      "C:\\dev\\Arbor",
      projects,
      [],
      () => current,
    );
    // Only the first entry before isCurrent flipped.
    expect(stage.addTerminal).toHaveBeenCalledTimes(1);
  });

  it("only resurrects entries for the requested workspace", async () => {
    const stage = stageWithPanels();
    await resurrectWorkspace(stage, "C:\\dev\\CS Console", projects, []);
    expect(stage.addTerminal).toHaveBeenCalledTimes(1);
    expect(stage.addTerminal).toHaveBeenCalledWith(
      "codex",
      "C:\\dev\\CS Console\\codex",
      "gpt-6.2-sol",
      { sessionId: expect.any(String), effort: "medium" },
    );
  });

  it("restores 2 explicit freeforms in one cwd without collapsing", async () => {
    resetBootManifestForTests();
    const multiManifest: ManifestEntry[] = [
      {
        id: "ff-1",
        harness: "codex",
        folder: "C:\\Projects\\Meridian",
        model: "gpt-5",
        terminal_kind: "freeform",
      } as any,
      {
        id: "ff-2",
        harness: "codex",
        folder: "C:\\Projects\\Meridian",
        model: "gpt-5",
        terminal_kind: "freeform",
      } as any,
    ];
    invokeMock.mockResolvedValue(multiManifest);

    const stage = stageWithPanels();
    await resurrectWorkspace(stage, "C:\\Projects\\Meridian", [meridian], []);
    expect(stage.addTerminal).toHaveBeenCalledTimes(2);
    for (const call of stage.addTerminal.mock.calls) {
      expect(call[3]).toMatchObject({ terminalKind: "freeform" });
    }
  });

  it("resurrects a suffix-layout folder on the harness default coding policy", async () => {
    resetBootManifestForTests();
    invokeMock.mockResolvedValue([
      {
        id: "adhoc",
        harness: "grok",
        folder: "C:\\Projects\\Meridian-grok",
        model: "stale-grok-model",
      },
    ]);
    const stage = stageWithPanels();
    await resurrectWorkspace(stage, "C:\\Projects\\Meridian", [meridian], []);

    expect(stage.addTerminal).toHaveBeenCalledTimes(1);
    expect(stage.addTerminal).toHaveBeenCalledWith(
      "grok",
      "C:\\Projects\\Meridian-grok",
      "grok-4.7",
      { sessionId: expect.any(String), effort: "high" },
    );
  });

});

describe("a manifest that could not be read", () => {
  const row: ManifestEntry = { id: "t-1", harness: "claude", folder: "C:\\Projects\\Meridian", model: "opus", terminal_kind: "freeform" };

  beforeEach(() => {
    resetBootManifestForTests();
    invokeMock.mockReset();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  /** Runs a load to its end, through every wait between tries. */
  async function settled<T>(work: Promise<T>): Promise<{ value?: T; error?: Error }> {
    const done = work.then((value) => ({ value }), (error: Error) => ({ error }));
    await vi.runAllTimersAsync();
    return done;
  }

  // What the page got while the Bridge did not forward the address: the page itself, which is not JSON,
  // or JSON that is not a list of terminals.
  it.each([
    ["the web page", () => Promise.reject(new SyntaxError("Unexpected token '<', \"<!doctype \"... is not valid JSON"))],
    ["an object", () => Promise.resolve({ ok: true })],
    ["nothing", () => Promise.resolve(null)],
    ["rows that name no terminal", () => Promise.resolve([{ harness: "claude" }])],
    ["a row with a folder that is not text", () => Promise.resolve([{ id: "t-1", harness: "claude", folder: 7 }])],
    ["an answer that never came", () => Promise.reject(new Error("Upstream unavailable."))],
  ])("is a failure when the answer is %s, never an empty list", async (_what, answer) => {
    invokeMock.mockImplementation(answer);
    const stage = stageWithPanels();
    const { error } = await settled(resurrectWorkspace(stage, "C:\\Projects\\Meridian", [meridian], []));
    expect(error?.message).toMatch(/could not be restored/);
    expect(stage.addTerminal).not.toHaveBeenCalled();
    // It was asked more than once before giving up.
    expect(invokeMock.mock.calls.length).toBeGreaterThan(1);
  });

  it("is asked for again, and a later good answer restores the terminals", async () => {
    invokeMock.mockRejectedValueOnce(new Error("Upstream unavailable.")).mockResolvedValue([row]);
    const stage = stageWithPanels();
    expect((await settled(resurrectWorkspace(stage, "C:\\Projects\\Meridian", [meridian], []))).error).toBeUndefined();
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(stage.addTerminal).toHaveBeenCalledTimes(1);
  });

  it("is not remembered: the next project to open asks again", async () => {
    invokeMock.mockResolvedValue("<!doctype html>");
    expect((await settled(loadBootManifest())).error).toBeInstanceOf(Error);
    const asked = invokeMock.mock.calls.length;
    invokeMock.mockResolvedValue([row]);
    expect((await settled(loadBootManifest())).value).toEqual([row]);
    expect(invokeMock.mock.calls.length).toBe(asked + 1);
  });

  it("an empty list is a good answer and restores nothing", async () => {
    invokeMock.mockResolvedValue([]);
    const stage = stageWithPanels();
    expect((await settled(resurrectWorkspace(stage, "C:\\Projects\\Meridian", [meridian], []))).error).toBeUndefined();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(stage.addTerminal).not.toHaveBeenCalled();
  });
});

describe("a terminal is restored once, however many windows are open", () => {
  beforeEach(() => {
    resetBootManifestForTests();
    invokeMock.mockReset();
  });

  it("leaves alone a terminal that ended by itself and that the Runtime still knows", async () => {
    // Its row stays in the list for a minute after it ends. The Runtime did not lose it, and its id is taken.
    invokeMock.mockResolvedValue([
      { id: "ended", harness: "claude", folder: "C:\\Projects\\Meridian", model: "opus", terminal_kind: "freeform" },
      { id: "lost", harness: "claude", folder: "C:\\Projects\\Meridian", model: "opus", terminal_kind: "freeform" },
    ]);
    const stage = stageWithPanels();
    await resurrectWorkspace(stage, "C:\\Projects\\Meridian", [meridian], [
      { id: "ended", harness: "claude", folder: "C:\\Projects\\Meridian", alive: false },
    ]);
    expect(stage.addTerminal.mock.calls.map((call) => (call[3] as { sessionId?: string }).sessionId)).toEqual(["lost"]);
  });

  it("starts each terminal under the id it had, which the Runtime gives to one start only", async () => {
    const rows: ManifestEntry[] = [
      { id: "free-1", harness: "claude", folder: "C:\\Projects\\Meridian", model: "opus", terminal_kind: "freeform" },
      { id: "free-2", harness: "claude", folder: "C:\\Projects\\Meridian", model: "opus", terminal_kind: "freeform" },
      { id: "old-1", harness: "grok", folder: "C:\\Projects\\Meridian-grok", model: "" },
    ];
    invokeMock.mockResolvedValue(rows);
    // Two windows read the same list at the same moment and both find nothing running.
    const windows = [stageWithPanels(), stageWithPanels()];
    for (const stage of windows) {
      resetBootManifestForTests();
      await resurrectWorkspace(stage, "C:\\Projects\\Meridian", [meridian], []);
    }
    const started = windows.map((stage) => stage.addTerminal.mock.calls.map((call) => (call[3] as { sessionId?: string }).sessionId));
    expect(started[0]).toEqual(["free-1", "free-2", "old-1"]);
    expect(started[1]).toEqual(started[0]);
  });
});
