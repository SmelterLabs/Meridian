import { describe, it, expect, vi, beforeEach } from "vitest";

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
import { HOME_BASE_FOLDER } from "./homeBase";
import type { Project } from "./projectModel";

const projects: Project[] = [
  { name: "Atlas", folder: "C:\\dev\\Atlas", createdAt: "", lastActiveAt: "" },
  { name: "CS Console", folder: "C:\\dev\\CS Console", createdAt: "", lastActiveAt: "", layout: "nested" },
  {
    name: "Home Base",
    folder: HOME_BASE_FOLDER,
    createdAt: "",
    lastActiveAt: "",
    permanent: true,
  },
];

function stageWithPanels(panels: { params?: unknown }[] = []) {
  return {
    addTerminal: vi.fn(),
    getApi: () => ({ panels }),
  };
}

const atlasManifest: ManifestEntry[] = [
  {
    id: "g1",
    harness: "grok",
    folder: "C:\\dev\\Atlas-grok",
    model: "grok-4",
  },
  {
    id: "c1",
    harness: "claude",
    folder: "C:\\dev\\Atlas-claude",
    model: "sonnet",
    seat_role: null,
  },
  {
    id: "hb1",
    harness: "claude",
    folder: HOME_BASE_FOLDER,
    model: "opus",
    seat_role: "desk",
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
    invokeMock.mockResolvedValue(atlasManifest);
  });

  it("invokes fleet_manifest once across two workspace loads", async () => {
    const a = await loadBootManifest();
    const b = await loadBootManifest();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("fleet_manifest");
    expect(a).toBe(b);
    expect(a).toEqual(atlasManifest);
  });
});

describe("resurrectWorkspace", () => {
  beforeEach(() => {
    resetBootManifestForTests();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(atlasManifest);
  });

  it("consumes a live cached row when another project opens, and still recovers an unopened dead project", async () => {
    const deadFolder = "C:\\dev\\Other-codex";
    invokeMock.mockResolvedValue([
      ...atlasManifest,
      { id: "dead1", harness: "codex", folder: deadFolder, model: "" },
    ]);
    const withDead: Project[] = [
      ...projects,
      { name: "Other", folder: "C:\\dev\\Other", createdAt: "", lastActiveAt: "" },
    ];
    const liveA = [{ id: "live-g", harness: "grok", folder: "C:\\dev\\Atlas-grok" }];
    const atlas = stageWithPanels();
    const otherWorkspace = stageWithPanels();
    const dead = stageWithPanels();

    await resurrectWorkspace(atlas, "C:\\dev\\Atlas", withDead, liveA);
    expect(atlas.addTerminal).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalled();

    await resurrectWorkspace(otherWorkspace, "C:\\dev\\CS Console", withDead, liveA);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(otherWorkspace.addTerminal).toHaveBeenCalledTimes(1);
    expect(otherWorkspace.addTerminal.mock.calls[0]?.[1]).toBe("C:\\dev\\CS Console\\codex");

    atlas.addTerminal.mockClear();
    await resurrectWorkspace(atlas, "C:\\dev\\Atlas", withDead, []);
    const relaunched = atlas.addTerminal.mock.calls.map((call) => call[1]);
    expect(relaunched).not.toContain("C:\\dev\\Atlas-grok");
    expect(relaunched).toContain("C:\\dev\\Atlas-claude");

    await resurrectWorkspace(dead, "C:\\dev\\Other", withDead, []);
    expect(dead.addTerminal).toHaveBeenCalledTimes(1);
    expect(dead.addTerminal.mock.calls[0]?.[1]).toBe(deadFolder);
  });

  it("does not relaunch a recovery entry after it was already restored", async () => {
    const stage = stageWithPanels();
    await resurrectWorkspace(stage, "C:\\dev\\Atlas", projects, []);
    expect(stage.addTerminal).toHaveBeenCalledTimes(2);
    stage.addTerminal.mockClear();
    await resurrectWorkspace(stage, "C:\\dev\\Atlas", projects, []);
    expect(stage.addTerminal).not.toHaveBeenCalled();
  });

  it("does nothing when the workspace already has a live session", async () => {
    const stage = stageWithPanels();
    await resurrectWorkspace(
      stage,
      "C:\\dev\\Atlas",
      projects,
      [{ id: "live-g", harness: "grok", folder: "C:\\dev\\Atlas-grok" }],
    );
    expect(stage.addTerminal).not.toHaveBeenCalled();
    // Must not even load the manifest when live sessions exist.
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("respawns non-HB entries with current coding policy (not stale manifest models)", async () => {
    const stage = stageWithPanels();
    await resurrectWorkspace(stage, "C:\\dev\\Atlas", projects, []);

    expect(stage.addTerminal).toHaveBeenCalledTimes(2);
    // Manifest had grok-4; fresh process must use current policy.
    expect(stage.addTerminal).toHaveBeenCalledWith(
      "grok",
      "C:\\dev\\Atlas-grok",
      "grok-4.7",
      { effort: "high" },
    );
    // Claude seat: keep recorded harness; the fresh launch default is Opus 5.5.
    expect(stage.addTerminal).toHaveBeenCalledWith(
      "claude",
      "C:\\dev\\Atlas-claude",
      "claude-opus-5-5",
      { effort: "high" },
    );
  });

  it("respawns a dead Codex Terra manifest entry as the Codex default (6.2 Sol/medium)", async () => {
    resetBootManifestForTests();
    invokeMock.mockResolvedValue([
      {
        id: "terra",
        harness: "codex",
        folder: "C:\\dev\\Atlas-codex",
        model: "gpt-5.6-terra",
      },
    ]);
    const stage = stageWithPanels();
    await resurrectWorkspace(stage, "C:\\dev\\Atlas", projects, []);
    expect(stage.addTerminal).toHaveBeenCalledWith(
      "codex",
      "C:\\dev\\Atlas-codex",
      "gpt-6.2-sol",
      { effort: "medium" },
    );
  });

  it("carries a manifest profileId into the restored terminal", async () => {
    resetBootManifestForTests();
    invokeMock.mockResolvedValue([
      {
        ...atlasManifest[0],
        profileId: "grok-account-a",
      },
    ]);
    const stage = stageWithPanels();
    await resurrectWorkspace(stage, "C:\\dev\\Atlas", projects, []);

    expect(stage.addTerminal).toHaveBeenCalledWith(
      "grok",
      "C:\\dev\\Atlas-grok",
      "grok-4.7",
      { effort: "high", profileId: "grok-account-a" },
    );
  });

  it("brings every tile back on its account (the manifest's, else the one remembered for its folder)", async () => {
    resetBootManifestForTests();
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    store.set("meridian.account.seat.c:\\dev\\atlas", "claude_personal_2");
    invokeMock.mockResolvedValue([
      { id: "p1", harness: "claude", folder: "C:\\dev\\Atlas", model: "opus[1m]" },
      { ...atlasManifest[0], account_id: "grok_x" },
    ]);
    const stage = stageWithPanels();
    await resurrectWorkspace(stage, "C:\\dev\\Atlas", projects, []);
    vi.unstubAllGlobals();

    expect(stage.addTerminal).toHaveBeenCalledWith(
      "claude",
      "C:\\dev\\Atlas",
      "claude-opus-5-5",
      expect.objectContaining({ accountId: "claude_personal_2" }),
    );
    expect(stage.addTerminal).toHaveBeenCalledWith(
      "grok",
      "C:\\dev\\Atlas-grok",
      "grok-4.7",
      expect.objectContaining({ accountId: "grok_x" }),
    );
  });

  it("excludes Home Base folders even when the snapshot lists them", async () => {
    const stage = stageWithPanels();
    await resurrectWorkspace(stage, HOME_BASE_FOLDER, projects, []);
    expect(stage.addTerminal).not.toHaveBeenCalled();
  });

  it("skips a folder+harness that already has a panel (one panel per pty)", async () => {
    const stage = stageWithPanels([
      {
        params: {
          sessionId: "existing",
          harness: "grok",
          folder: "C:\\dev\\Atlas-grok",
        },
      },
    ]);
    await resurrectWorkspace(stage, "C:\\dev\\Atlas", projects, []);
    // Claude seat only — grok already staged.
    expect(stage.addTerminal).toHaveBeenCalledTimes(1);
    expect(stage.addTerminal).toHaveBeenCalledWith(
      "claude",
      "C:\\dev\\Atlas-claude",
      "claude-opus-5-5",
      { effort: "high" },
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
      "C:\\dev\\Atlas",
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
      { effort: "medium" },
    );
  });

  it("resurrects an OpenCode seat with a Nemotron row as Nemotron (not default Qwen) when explicit registered identity is present", async () => {
    resetBootManifestForTests();
    const opencodeManifest: ManifestEntry[] = [
      {
        id: "w1",
        harness: "opencode",
        folder: "C:\\Projects\\Meridian\\w1",
        model: "llama.cpp/qwen3.8-27b",
        registered_seat: {
          project_folder: "C:\\Projects\\Meridian",
          seat_id: "meridian-w1",
        },
      },
    ];
    invokeMock.mockResolvedValue(opencodeManifest);

    const projectWithNemotronWorker: Project = {
      name: "Meridian",
      folder: "C:\\Projects\\Meridian",
      createdAt: "",
      lastActiveAt: "",
      workers: [
        {
          id: "meridian-w1",
          folder: "C:\\Projects\\Meridian\\w1",
          harness: "opencode",
          model: "opencode/nemotron-3.5-lightning-free",
        },
      ],
    };

    const stage = stageWithPanels();
    await resurrectWorkspace(stage, "C:\\Projects\\Meridian", [projectWithNemotronWorker], []);

    expect(stage.addTerminal).toHaveBeenCalledTimes(1);
    expect(stage.addTerminal).toHaveBeenCalledWith(
      "opencode",
      "C:\\Projects\\Meridian\\w1",
      "opencode/nemotron-3.5-lightning-free",
      {
        effort: "n/a",
        registeredSeat: {
          projectFolder: "C:\\Projects\\Meridian",
          seatId: "meridian-w1",
        },
      },
    );
  });

  it("skips legacy unknown-intent manifest rows at registered worker folders with zero starts and surfaces notice", async () => {
    resetBootManifestForTests();
    const legacyManifest: ManifestEntry[] = [
      {
        id: "legacy-w1",
        harness: "codex",
        folder: "C:\\Projects\\Meridian\\w1",
        model: "gpt-5",
      },
    ];
    invokeMock.mockResolvedValue(legacyManifest);

    const project: Project = {
      name: "Meridian",
      folder: "C:\\Projects\\Meridian",
      createdAt: "",
      lastActiveAt: "",
      workers: [
        {
          id: "meridian-w1",
          folder: "C:\\Projects\\Meridian\\w1",
          harness: "codex",
        },
      ],
    };

    const stage = stageWithPanels();
    const onNotice = vi.fn();
    await resurrectWorkspace(stage, "C:\\Projects\\Meridian", [project], [], () => true, onNotice);
    expect(stage.addTerminal).not.toHaveBeenCalled();
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("Skipped legacy session"));
  });

  it("restores 1 registered plus 2 explicit freeforms in the same cwd without collapsing (starts 3)", async () => {
    resetBootManifestForTests();
    const multiManifest: ManifestEntry[] = [
      {
        id: "reg-1",
        harness: "codex",
        folder: "C:\\Projects\\Meridian\\w1",
        model: "gpt-5",
        registered_seat: { project_folder: "C:\\Projects\\Meridian", seat_id: "meridian-w1" },
      } as any,
      {
        id: "ff-1",
        harness: "codex",
        folder: "C:\\Projects\\Meridian\\w1",
        model: "gpt-5",
        terminal_kind: "freeform",
      } as any,
      {
        id: "ff-2",
        harness: "codex",
        folder: "C:\\Projects\\Meridian\\w1",
        model: "gpt-5",
        terminal_kind: "freeform",
      } as any,
    ];
    invokeMock.mockResolvedValue(multiManifest);

    const project: Project = {
      name: "Meridian",
      folder: "C:\\Projects\\Meridian",
      createdAt: "",
      lastActiveAt: "",
      workers: [
        {
          id: "meridian-w1",
          folder: "C:\\Projects\\Meridian\\w1",
          harness: "codex",
        },
      ],
    };

    const stage = stageWithPanels();
    await resurrectWorkspace(stage, "C:\\Projects\\Meridian", [project], []);
    expect(stage.addTerminal).toHaveBeenCalledTimes(3);
  });

  it("resurrects a non-seat folder on the harness default coding policy", async () => {
    resetBootManifestForTests();
    invokeMock.mockResolvedValue([
      {
        id: "adhoc",
        harness: "grok",
        folder: "C:\\Projects\\Meridian-grok",
        model: "stale-grok-model",
      },
    ]);
    const projectWithWorkers: Project = {
      name: "Meridian",
      folder: "C:\\Projects\\Meridian",
      createdAt: "",
      lastActiveAt: "",
      workers: [
        {
          id: "meridian-w1",
          folder: "C:\\Projects\\Meridian\\w1",
          harness: "opencode",
          model: "opencode/nemotron-3.5-lightning-free",
        },
      ],
    };
    const stage = stageWithPanels();
    await resurrectWorkspace(stage, "C:\\Projects\\Meridian", [projectWithWorkers], []);

    expect(stage.addTerminal).toHaveBeenCalledTimes(1);
    expect(stage.addTerminal).toHaveBeenCalledWith(
      "grok",
      "C:\\Projects\\Meridian-grok",
      "grok-4.7",
      { effort: "high" },
    );
  });

});
