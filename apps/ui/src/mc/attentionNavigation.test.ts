import { afterEach, describe, it, expect, vi } from "vitest";
import {
  attentionRowsByProject,
  beginAttentionNav,
  clearAttentionNav,
  INITIAL_ATTENTION_NAV,
  resolveSessionProject,
  sessionMatchesIntent,
  sessionWorkspaceFolder,
  supersedeAttentionNav,
} from "./attentionNavigation";
import { HOME_BASE_FOLDER } from "./homeBase";
import { normPath, type Project } from "./projectModel";
import { rememberTerminalPlace } from "./terminalPlaces";

function project(partial: Partial<Project> & Pick<Project, "name" | "folder">): Project {
  return { createdAt: "", lastActiveAt: "", ...partial } as Project;
}

const atlas = project({
  name: "Atlas",
  folder: "C:\\Projects\\Atlas",
  key: "atlas",
  layout: "nested",
  workers: [
    { id: "atlas-w1", harness: "claude", folder: "C:\\Projects\\Atlas\\w1", label: "Worker 1" },
  ],
});
const bolt = project({
  name: "Bolt",
  folder: "C:\\Projects\\Bolt",
  key: "bolt",
  workers: [
    // Sibling-layout worktree (folder is a sibling of the project root).
    { id: "bolt-w1", harness: "codex", folder: "C:\\Projects\\Bolt-codex", label: "Worker 1" },
  ],
});

describe("resolveSessionProject", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("routes a terminal in a task's copy to the project it was opened from", () => {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    });
    const copy = "C:\\Tasks\\atlas\\fix-the-login-a1b2c3d4";
    // Before the place is remembered no project owns the folder.
    expect(resolveSessionProject({ id: "t1", folder: copy, terminalKind: "freeform" }, [atlas, bolt])).toBeNull();
    rememberTerminalPlace(copy, { projectFolder: atlas.folder, label: "Fix the login" });
    expect(resolveSessionProject({ id: "t1", folder: copy, terminalKind: "freeform" }, [bolt, atlas])).toBe(atlas);
    expect(sessionWorkspaceFolder({ id: "t1", folder: copy }, [bolt, atlas])).toBe(atlas.folder);
    // The remembered project is gone from the registry: no owner, as before.
    expect(resolveSessionProject({ id: "t1", folder: copy }, [bolt])).toBeNull();
  });

  it("resolves a registered session by its exact registeredSeat project folder, even from another project's worktree shape", () => {
    // The session cwd is a NESTED worktree of Atlas, but the identity is what
    // routes: exact project folder match, not cwd shape.
    const session = {
      id: "pty-1",
      folder: "C:\\Projects\\Atlas\\w1",
      registeredSeat: { projectFolder: "C:\\Projects\\Atlas", seatId: "atlas-w1" },
    };
    expect(resolveSessionProject(session, [bolt, atlas])).toBe(atlas);
  });

  it("uses the registered identity over any cwd guess when they disagree", () => {
    const session = {
      id: "pty-2",
      // A cwd that folder-routing alone would mis-attribute (Bolt's sibling
      // worktree folder shape); the registered identity wins.
      folder: "C:\\Projects\\Bolt-codex",
      registeredSeat: { projectFolder: "C:\\Projects\\Atlas", seatId: "atlas-w1" },
    };
    expect(resolveSessionProject(session, [bolt, atlas])).toBe(atlas);
  });

  it("resolves equivalent spellings of the registered project folder", () => {
    const session = {
      id: "pty-3",
      folder: "C:\\Projects\\Atlas\\w1",
      registeredSeat: { projectFolder: "c:/projects/atlas", seatId: "atlas-w1" },
    };
    expect(resolveSessionProject(session, [atlas])).toBe(atlas);
  });

  it("resolves a registered identity ONLY for an exact known project-folder PLUS known worker id pair", () => {
    const knownProject = project({
      name: "Atlas",
      folder: "C:\\Projects\\Atlas",
      workers: [{ id: "atlas-w1", harness: "claude", folder: "C:\\Projects\\Atlas\\w1", label: "Worker 1" }],
    });
    // Unknown worker id inside a KNOWN project: no route, no Home Base.
    expect(
      resolveSessionProject(
        { id: "x", folder: "C:\\Projects\\Atlas\\w1", registeredSeat: { projectFolder: "C:\\Projects\\Atlas", seatId: "atlas-w9" } },
        [knownProject],
      ),
    ).toBeNull();
    // Missing worker id: still no route.
    expect(
      resolveSessionProject(
        { id: "y", folder: "C:\\Projects\\Atlas\\w1", registeredSeat: { projectFolder: "C:\\Projects\\Atlas", seatId: "" } },
        [knownProject],
      ),
    ).toBeNull();
    // Empty roster on a known project: every worker id is unknown.
    const noWorkers = project({ name: "Atlas", folder: "C:\\Projects\\Atlas" });
    expect(
      resolveSessionProject(
        { id: "z", folder: "C:\\Projects\\Atlas\\w1", registeredSeat: { projectFolder: "C:\\Projects\\Atlas", seatId: "atlas-w1" } },
        [noWorkers],
      ),
    ).toBeNull();
    // The known pair still resolves.
    expect(
      resolveSessionProject(
        { id: "ok", folder: "C:\\Projects\\Atlas\\w1", registeredSeat: { projectFolder: "C:\\Projects\\Atlas", seatId: "atlas-w1" } },
        [knownProject],
      ),
    ).toBe(knownProject);
  });

  it("never guesses a project for a registered session whose project row is missing", () => {
    const session = {
      id: "pty-4",
      folder: "C:\\Projects\\Atlas\\w1",
      registeredSeat: { projectFolder: "C:\\Projects\\Ghost", seatId: "ghost-w1" },
    };
    expect(resolveSessionProject(session, [atlas, bolt])).toBeNull();
    expect(resolveSessionProject(session, null)).toBeNull();
  });

  it("routes a freeform session by folder, including sibling and nested worktree layouts", () => {
    expect(
      resolveSessionProject({ id: "f1", folder: "C:\\Projects\\Bolt-codex" }, [atlas, bolt]),
    ).toBe(bolt);
    expect(
      resolveSessionProject({ id: "f2", folder: "C:\\Projects\\Atlas\\w1" }, [atlas, bolt]),
    ).toBe(atlas);
    expect(
      resolveSessionProject({ id: "f3", folder: "C:\\Projects\\Atlas" }, [atlas, bolt]),
    ).toBe(atlas);
  });

  it("returns null for a freeform session under no known project", () => {
    expect(resolveSessionProject({ id: "f4", folder: "D:\\Elsewhere" }, [atlas])).toBeNull();
    expect(resolveSessionProject({ id: "f5", folder: "" }, [atlas])).toBeNull();
  });
});

describe("sessionWorkspaceFolder", () => {
  it("returns the owning project folder for routable sessions", () => {
    expect(
      sessionWorkspaceFolder(
        { id: "a", folder: "C:\\Projects\\Atlas\\w1", registeredSeat: { projectFolder: "C:\\Projects\\Atlas", seatId: "atlas-w1" } },
        [atlas],
      ),
    ).toBe("C:\\Projects\\Atlas");
    expect(
      sessionWorkspaceFolder({ id: "b", folder: "C:\\Projects\\Bolt-codex" }, [bolt]),
    ).toBe("C:\\Projects\\Bolt");
  });

  it("falls back to the Home Base workspace for a freeform terminal with no project", () => {
    expect(sessionWorkspaceFolder({ id: "c", folder: "D:\\Anywhere" }, [atlas])).toBe(
      HOME_BASE_FOLDER,
    );
  });

  it("has no honest route for a registered seat whose project is unavailable", () => {
    expect(
      sessionWorkspaceFolder(
        { id: "d", folder: "C:\\Projects\\Ghost\\w1", registeredSeat: { projectFolder: "C:\\Projects\\Ghost", seatId: "ghost-w1" } },
        [atlas],
      ),
    ).toBeNull();
  });
});

describe("attentionRowsByProject", () => {
  it("builds per-project rows keyed by normalized project folder, deduped by session id", () => {
    const rows = attentionRowsByProject(
      [
        { id: "pty-a", folder: "C:\\Projects\\Atlas\\w1", registeredSeat: { projectFolder: "C:\\Projects\\Atlas", seatId: "atlas-w1" } },
        { id: "pty-a", folder: "C:\\Projects\\Atlas\\w1" }, // duplicate id: dropped
        { id: "pty-b", folder: "C:\\Projects\\Bolt-codex", registeredSeat: { projectFolder: "C:\\Projects\\Bolt", seatId: "bolt-w1" } },
      ],
      [atlas, bolt],
    );
    expect(rows.get(normPath("C:\\Projects\\Atlas"))).toEqual([
      { id: "pty-a", folder: "C:\\Projects\\Atlas\\w1", status: "live" },
    ]);
    expect(rows.get(normPath("C:\\Projects\\Bolt"))).toEqual([
      { id: "pty-b", folder: "C:\\Projects\\Bolt-codex", status: "live" },
    ]);
  });

  it("omits authoritative dead rows before deduplication", () => {
    const rows = attentionRowsByProject(
      [
        { id: "pty-x", folder: "C:\\Projects\\Atlas", alive: false },
        { id: "pty-x", folder: "C:\\Projects\\Atlas" },
      ],
      [atlas],
    );
    // The dead row cannot shadow; the live duplicate survives.
    expect(rows.get(normPath("C:\\Projects\\Atlas"))).toEqual([
      { id: "pty-x", folder: "C:\\Projects\\Atlas", status: "live" },
    ]);
    expect(
      attentionRowsByProject([{ id: "pty-y", folder: "C:\\Projects\\Atlas", alive: false }], [atlas]).size,
    ).toBe(0);
  });

  it("keeps an unroutable freeform session under its own folder key but drops an unroutable registered one", () => {
    const rows = attentionRowsByProject(
      [
        { id: "free", folder: "D:\\Loose\\terminal" },
        { id: "reg", folder: "D:\\Loose\\w1", registeredSeat: { projectFolder: "C:\\Projects\\Ghost", seatId: "ghost-w1" } },
      ],
      [atlas],
    );
    expect(rows.get(normPath("D:\\Loose\\terminal"))).toEqual([
      { id: "free", folder: "D:\\Loose\\terminal", status: "live" },
    ]);
    expect([...rows.values()].flat().map((row) => row.id)).not.toContain("reg");
  });

  it("drops every registered row when the registry is unavailable; only folder-named freeform rows survive", () => {
    const rows = attentionRowsByProject(
      [
        { id: "reg", folder: "C:\\Projects\\Atlas\\w1", registeredSeat: { projectFolder: "C:\\Projects\\Atlas", seatId: "atlas-w1" } },
        { id: "free", folder: "D:\\Loose\\terminal" },
      ],
      null,
    );
    // No project is guessed for the registered seat; the freeform terminal
    // stays visible under its own folder key.
    expect([...rows.values()].flat().map((row) => row.id)).toEqual(["free"]);
    expect(attentionRowsByProject(
      [{ id: "reg2", folder: "C:\\Projects\\Atlas\\w1", registeredSeat: { projectFolder: "C:\\Projects\\Atlas", seatId: "atlas-w1" } }],
      [],
    ).size).toBe(0);
  });
});

describe("attention nav intent state", () => {
  it("begins a single normalized intent under a fresh token", () => {
    const state = beginAttentionNav(7, "pty-a", "C:\\Projects\\Atlas");
    expect(state.token).toBe(7);
    expect(state.intent).toEqual({
      token: 7,
      sessionId: "pty-a",
      workspaceFolder: normPath("C:\\Projects\\Atlas"),
    });
  });

  it("snapshots the clicked incarnation and registered identity into the intent", () => {
    const state = beginAttentionNav(9, "pty-a", "C:\\Projects\\Atlas", {
      generation: "gen-1",
      registeredSeat: { projectFolder: "C:\\Projects\\Atlas", seatId: "atlas-w1" },
    });
    expect(state.intent?.generation).toBe("gen-1");
    expect(state.intent?.registeredSeat).toEqual({
      projectFolder: "C:\\Projects\\Atlas",
      seatId: "atlas-w1",
    });
    // Omitted snapshot fields stay absent, not fabricated.
    const bare = beginAttentionNav(10, "pty-b", "D:\\Loose");
    expect(bare.intent).not.toHaveProperty("generation");
    expect(bare.intent).not.toHaveProperty("registeredSeat");
  });

  it("sessionMatchesIntent accepts the exact incarnation and rejects replacements", () => {
    const intent = { sessionId: "pty-a", generation: "gen-1" };
    expect(sessionMatchesIntent(intent, { id: "pty-a", generation: "gen-1" })).toBe(true);
    // Same id, different generation: a replacement incarnation.
    expect(sessionMatchesIntent(intent, { id: "pty-a", generation: "gen-2" })).toBe(false);
    // Different id in the same folder shape: never the target.
    expect(sessionMatchesIntent(intent, { id: "pty-other", generation: "gen-1" })).toBe(false);
    // Only an originally unknown generation may use the legacy ID fallback.
    expect(sessionMatchesIntent(intent, { id: "pty-a" })).toBe(false);
    expect(sessionMatchesIntent({ sessionId: "pty-a" }, { id: "pty-a", generation: "gen-2" })).toBe(true);
    expect(sessionMatchesIntent({ sessionId: "pty-a" }, { id: "pty-a" })).toBe(true);
  });

  it("requires captured registered identity to survive and snapshots its value", () => {
    const registered = { projectFolder: "C:/Projects/Atlas", seatId: "atlas-w1" };
    const intent = beginAttentionNav(1, "pty-a", registered.projectFolder, { registeredSeat: registered }).intent!;
    registered.seatId = "mutated-after-click";
    expect(sessionMatchesIntent(intent, { id: "pty-a", registeredSeat: { projectFolder: "c:/projects/atlas", seatId: "atlas-w1" } })).toBe(true);
    for (const registeredSeat of [null, { projectFolder: "C:/Projects/Atlas", seatId: "atlas-w2" }, { projectFolder: "C:/Projects/Elsewhere", seatId: "atlas-w1" }]) {
      expect(sessionMatchesIntent(intent, { id: "pty-a", registeredSeat })).toBe(false);
    }
    expect(sessionMatchesIntent({ sessionId: "pty-a", registeredSeat: null }, { id: "pty-a", registeredSeat: registered })).toBe(false);
    expect(sessionMatchesIntent({ sessionId: "pty-a" }, { id: "pty-a", alive: false })).toBe(false);
  });

  it("ordinary navigation to another workspace supersedes the intent; landing on its own workspace does not", () => {
    const state = beginAttentionNav(1, "pty-a", "C:\\Projects\\Atlas");
    expect(supersedeAttentionNav(state, "C:\\Projects\\Atlas").intent).not.toBeNull();
    const superseded = supersedeAttentionNav(state, "C:\\Projects\\Bolt");
    expect(superseded.intent).toBeNull();
    // The token survives so a newer intent cannot be cleared by an old token.
    expect(superseded.token).toBe(1);
  });

  it("clearAttentionNav only clears the still-current token", () => {
    let state = beginAttentionNav(1, "pty-a", "C:\\Projects\\Atlas");
    const stale = clearAttentionNav(state, 99);
    expect(stale.intent).not.toBeNull();
    state = beginAttentionNav(2, "pty-b", "C:\\Projects\\Bolt");
    const cleared = clearAttentionNav(state, 2);
    expect(cleared.intent).toBeNull();
    expect(cleared.token).toBe(2);
  });

  it("initial state carries no intent", () => {
    expect(INITIAL_ATTENTION_NAV.intent).toBeNull();
    expect(INITIAL_ATTENTION_NAV.token).toBe(0);
  });
});
