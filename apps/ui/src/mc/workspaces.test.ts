import { describe, it, expect } from "vitest";
import {
  openWorkspace,
  closeWorkspace,
  isActive,
  HOME_BASE,
  WorkspaceState,
} from "./workspaces";


describe("workspaces state transitions", () => {
  const initialState: WorkspaceState = {
    activeFolder: HOME_BASE,
    openFolders: [HOME_BASE],
  };

  it("open adds, activates, and dedupes workspace folders", () => {
    const f1 = "C:\\dev\\Project-A";
    const s1 = openWorkspace(initialState, f1);
    expect(s1.activeFolder).toBe(f1);
    expect(s1.openFolders).toEqual([HOME_BASE, f1]);

    // Open again with different casing/slashes to verify deduping
    const f1Alt = "c:/dev/project-a/";
    const s2 = openWorkspace(s1, f1Alt);
    expect(s2.activeFolder).toBe(f1Alt);
    expect(s2.openFolders).toEqual([HOME_BASE, f1]);
  });

  it("close removes workspace and falls back to HOME_BASE", () => {
    const f1 = "C:\\dev\\Project-A";
    const f2 = "C:\\dev\\Project-B";
    let state = openWorkspace(initialState, f1);
    state = openWorkspace(state, f2);

    expect(state.openFolders).toEqual([HOME_BASE, f1, f2]);
    expect(state.activeFolder).toBe(f2);

    // Close f2 (active) -> falls back to HOME_BASE
    const s1 = closeWorkspace(state, f2);
    expect(s1.openFolders).toEqual([HOME_BASE, f1]);
    expect(s1.activeFolder).toBe(HOME_BASE);

    // Close f1 (inactive) -> keeps activeFolder (HOME_BASE)
    const s2 = closeWorkspace(s1, f1);
    expect(s2.openFolders).toEqual([HOME_BASE]);
    expect(s2.activeFolder).toBe(HOME_BASE);
  });

  it("closing the only open project leaves Home Base mounted and active", () => {
    const only = closeWorkspace(
      { activeFolder: "C:\\dev\\Project-A", openFolders: ["C:\\dev\\Project-A"] },
      "C:\\dev\\Project-A",
    );
    expect(only.activeFolder).toBe(HOME_BASE);
    expect(only.openFolders).toEqual([HOME_BASE]);
  });

  it("closing HOME_BASE is a no-op", () => {
    const s1 = closeWorkspace(initialState, HOME_BASE);
    expect(s1).toEqual(initialState);
  });

  it("isActive performs case and slash normalized comparisons", () => {
    const state: WorkspaceState = {
      activeFolder: "C:\\dev\\Project-A",
      openFolders: [HOME_BASE, "C:\\dev\\Project-A"],
    };

    expect(isActive(state, "C:\\dev\\Project-A")).toBe(true);
    expect(isActive(state, "c:/dev/project-a/")).toBe(true);
    expect(isActive(state, "C:\\dev\\Other")).toBe(false);
  });
});
