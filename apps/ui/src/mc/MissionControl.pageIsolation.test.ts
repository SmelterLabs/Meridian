import { describe, expect, it } from "vitest";
import {
  initialWorkspaceState,
  persistActiveWorkspace,
  railProjectsFor,
  readStoredActiveWorkspace,
  reconcileWorkspaces,
} from "./MissionControl";
import { EMPTY_WORKSPACES } from "./workspaces";
const NOTES_FOLDER = "C:\\Projects\\Notes";
import type { Project } from "./projectModel";

describe("MissionControl projects-only workspace boot", () => {
  it("projects view boots from the stored project", () => {
    const s = initialWorkspaceState("projects", "C:\\dev\\SampleApp");
    expect(s.activeFolder).toBe("C:\\dev\\SampleApp");
    expect(s.openFolders).toEqual(["C:\\dev\\SampleApp"]);
  });

  it("with nothing usable stored, no workspace is open: there is no built-in one to fall back to", () => {
    expect(initialWorkspaceState("projects", "garbage")).toEqual(EMPTY_WORKSPACES);
    expect(initialWorkspaceState("projects", "")).toEqual(EMPTY_WORKSPACES);
    expect(initialWorkspaceState("projects", null)).toEqual(EMPTY_WORKSPACES);
  });

  describe("once the project list has loaded", () => {
    const project = (name: string, extra: Partial<Project> = {}): Project =>
      ({ name, key: name.toLowerCase(), folder: `C:\\dev\\${name}`, createdAt: "", lastActiveAt: "", ...extra });
    const arbor = project("Arbor");
    const bolt = project("Bolt");

    it("keeps a stored workspace that is a registered project, untouched", () => {
      const state = initialWorkspaceState("projects", bolt.folder);
      expect(reconcileWorkspaces(state, [arbor, bolt])).toBe(state);
    });

    it("opens the first listed project when nothing is stored", () => {
      expect(reconcileWorkspaces(EMPTY_WORKSPACES, [arbor, bolt])).toEqual({ activeFolder: arbor.folder, openFolders: [arbor.folder] });
    });

    it("replaces a leftover folder that is no project with the first listed project", () => {
      const state = initialWorkspaceState("projects", "C:\\gone\\Removed");
      expect(reconcileWorkspaces(state, [project("Hidden", { hidden: true }), bolt]))
        .toEqual({ activeFolder: bolt.folder, openFolders: [bolt.folder] });
    });

    it("shows another open project before opening a new one", () => {
      const state = { activeFolder: "C:\\gone\\Removed", openFolders: [bolt.folder, "C:\\gone\\Removed"] };
      expect(reconcileWorkspaces(state, [arbor, bolt])).toEqual({ activeFolder: bolt.folder, openFolders: [bolt.folder] });
    });

    it("with no project to show, nothing is open", () => {
      expect(reconcileWorkspaces(EMPTY_WORKSPACES, [])).toBe(EMPTY_WORKSPACES);
      expect(reconcileWorkspaces(initialWorkspaceState("projects", "C:\\gone\\Removed"), [])).toEqual(EMPTY_WORKSPACES);
      expect(reconcileWorkspaces(EMPTY_WORKSPACES, [project("Hidden", { hidden: true })])).toBe(EMPTY_WORKSPACES);
    });
  });

  it("the projects view always writes the shared active-workspace key", () => {
    const writes: string[] = [];
    const storage = { getItem: () => null, setItem: (k: string) => writes.push(k) } as unknown as Storage;
    persistActiveWorkspace("projects", "C:\\dev\\Arbor", storage);
    expect(writes).toEqual(["meridian.activeWorkspace"]);
  });

  it("blocked storage never throws: the write is dropped and the read falls back", () => {
    const blocked = {
      getItem: () => {
        throw new Error("storage blocked");
      },
      setItem: () => {
        throw new Error("storage blocked");
      },
    } as unknown as Storage;
    expect(() => persistActiveWorkspace("projects", "C:\\dev\\Arbor", blocked)).not.toThrow();
    expect(readStoredActiveWorkspace(blocked)).toBeNull();
    expect(initialWorkspaceState("projects", readStoredActiveWorkspace(blocked))).toEqual(EMPTY_WORKSPACES);
  });

  it("the rail always shows the registry project list", () => {
    const projects: Project[] = [
      { name: "Notes", folder: NOTES_FOLDER, createdAt: "", lastActiveAt: "", permanent: true },
      { name: "Arbor", folder: "C:\\dev\\Arbor", createdAt: "", lastActiveAt: "" },
    ];
    expect(railProjectsFor("projects", projects)).toBe(projects);
  });
});
