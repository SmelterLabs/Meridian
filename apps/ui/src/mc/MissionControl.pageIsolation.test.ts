import { describe, expect, it } from "vitest";
import {
  initialWorkspaceState,
  persistActiveWorkspace,
  railProjectsFor,
  readStoredActiveWorkspace,
} from "./MissionControl";
import { HOME_BASE_FOLDER } from "./homeBase";
import type { Project } from "./projectModel";

describe("MissionControl projects-only workspace boot", () => {
  it("projects view boots from the stored project", () => {
    const s = initialWorkspaceState("projects", "C:\\dev\\SampleApp");
    expect(s.activeFolder).toBe("C:\\dev\\SampleApp");
    expect(s.openFolders).toEqual(["C:\\dev\\SampleApp"]);
  });

  it("projects view rejects a stored Home Base or non-path value and falls back to Home Base", () => {
    expect(initialWorkspaceState("projects", HOME_BASE_FOLDER).activeFolder).toBe(HOME_BASE_FOLDER);
    expect(initialWorkspaceState("projects", "garbage").activeFolder).toBe(HOME_BASE_FOLDER);
    expect(initialWorkspaceState("projects", null).openFolders).toEqual([HOME_BASE_FOLDER]);
  });

  it("the projects view always writes the shared active-workspace key", () => {
    const writes: string[] = [];
    const storage = { getItem: () => null, setItem: (k: string) => writes.push(k) } as unknown as Storage;
    persistActiveWorkspace("projects", "C:\\dev\\Atlas", storage);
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
    expect(() => persistActiveWorkspace("projects", "C:\\dev\\Atlas", blocked)).not.toThrow();
    expect(readStoredActiveWorkspace(blocked)).toBeNull();
    expect(initialWorkspaceState("projects", readStoredActiveWorkspace(blocked)).activeFolder).toBe(HOME_BASE_FOLDER);
  });

  it("the rail always shows the registry project list", () => {
    const projects: Project[] = [
      { name: "Home Base", folder: HOME_BASE_FOLDER, createdAt: "", lastActiveAt: "", permanent: true },
      { name: "Atlas", folder: "C:\\dev\\Atlas", createdAt: "", lastActiveAt: "" },
    ];
    expect(railProjectsFor("projects", projects)).toBe(projects);
  });
});
