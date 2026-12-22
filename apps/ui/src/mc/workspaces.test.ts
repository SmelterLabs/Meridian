import { describe, it, expect } from "vitest";
import {
  EMPTY_WORKSPACES,
  NO_WORKSPACE,
  openWorkspace,
  closeWorkspace,
  hasWorkspace,
  isActive,
  WorkspaceState,
} from "./workspaces";

describe("workspaces state transitions", () => {
  const a = "C:\\dev\\Project-A";
  const b = "C:\\dev\\Project-B";

  it("starts with no workspace: nothing is open until a project is", () => {
    expect(EMPTY_WORKSPACES).toEqual({ activeFolder: NO_WORKSPACE, openFolders: [] });
    expect(hasWorkspace(EMPTY_WORKSPACES)).toBe(false);
    expect(isActive(EMPTY_WORKSPACES, "")).toBe(false);
    expect(isActive(EMPTY_WORKSPACES, a)).toBe(false);
  });

  it("open adds, activates, and dedupes workspace folders", () => {
    const s1 = openWorkspace(EMPTY_WORKSPACES, a);
    expect(s1.activeFolder).toBe(a);
    expect(s1.openFolders).toEqual([a]);
    expect(hasWorkspace(s1)).toBe(true);

    // Open again with different casing/slashes to verify deduping
    const alt = "c:/dev/project-a/";
    const s2 = openWorkspace(s1, alt);
    expect(s2.activeFolder).toBe(alt);
    expect(s2.openFolders).toEqual([a]);
  });

  it("closing the project on screen shows the one opened most recently before it", () => {
    const state = openWorkspace(openWorkspace(EMPTY_WORKSPACES, a), b);
    expect(state.openFolders).toEqual([a, b]);
    expect(state.activeFolder).toBe(b);

    const s1 = closeWorkspace(state, b);
    expect(s1.openFolders).toEqual([a]);
    expect(s1.activeFolder).toBe(a);
  });

  it("closing a project that is not on screen keeps the one that is", () => {
    const state = openWorkspace(openWorkspace(EMPTY_WORKSPACES, a), b);
    const s1 = closeWorkspace(state, a);
    expect(s1.openFolders).toEqual([b]);
    expect(s1.activeFolder).toBe(b);
  });

  it("closing the only open project leaves no workspace, not a built-in one", () => {
    const only = closeWorkspace({ activeFolder: a, openFolders: [a] }, a);
    expect(only).toEqual(EMPTY_WORKSPACES);
    expect(hasWorkspace(only)).toBe(false);
  });

  it("closing with nothing open changes nothing", () => {
    expect(closeWorkspace(EMPTY_WORKSPACES, a)).toEqual(EMPTY_WORKSPACES);
  });

  it("isActive performs case and slash normalized comparisons", () => {
    const state: WorkspaceState = { activeFolder: a, openFolders: [b, a] };
    expect(isActive(state, a)).toBe(true);
    expect(isActive(state, "c:/dev/project-a/")).toBe(true);
    expect(isActive(state, "C:\\dev\\Other")).toBe(false);
  });
});
