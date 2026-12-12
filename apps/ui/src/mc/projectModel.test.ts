import { describe, expect, it } from "vitest";
import {
  isProtectedProject,
  orderProjects,
  projectForCwd,
  worktreePaths,
  type Project,
} from "./projectModel";

const projects: Project[] = [
  {
    name: "Foo",
    folder: "C:\\dev\\Foo",
    createdAt: "2026-07-01T00:00:00Z",
    lastActiveAt: "2026-07-01T00:00:00Z",
  },
  {
    name: "Bar",
    folder: "C:\\dev\\Bar",
    createdAt: "2026-07-01T00:00:00Z",
    lastActiveAt: "2026-07-03T00:00:00Z",
  },
  {
    name: "Home Base",
    folder: "C:\\Users\\dev\\CloudDrive\\AI\\ClaudeCode\\Home Base",
    createdAt: "2026-07-01T00:00:00Z",
    lastActiveAt: "2026-06-01T00:00:00Z",
    permanent: true,
  },
];

describe("orderProjects", () => {
  it("pins permanent projects first, then sorts the rest by lastActiveAt desc", () => {
    expect(orderProjects(projects).map((p) => p.name)).toEqual(["Home Base", "Bar", "Foo"]);
  });

  it("does not mutate the input list", () => {
    const copy = [...projects];

    orderProjects(copy);

    expect(copy.map((p) => p.name)).toEqual(["Foo", "Bar", "Home Base"]);
  });

  it("places pinned projects before unpinned (permanent still wins first), then by lastActiveAt desc within groups", () => {
    const mixed: Project[] = [
      { name: "U1", folder: "C:\\dev\\U1", createdAt: "2026-07-01T00:00:00Z", lastActiveAt: "2026-07-10T00:00:00Z" },
      { name: "P1", folder: "C:\\dev\\P1", createdAt: "2026-07-01T00:00:00Z", lastActiveAt: "2026-07-01T00:00:00Z", pinned: true },
      { name: "P2", folder: "C:\\dev\\P2", createdAt: "2026-07-01T00:00:00Z", lastActiveAt: "2026-07-05T00:00:00Z", pinned: true },
      { name: "U2", folder: "C:\\dev\\U2", createdAt: "2026-07-01T00:00:00Z", lastActiveAt: "2026-07-08T00:00:00Z" },
      { name: "HB", folder: "C:\\dev\\HB", createdAt: "2026-07-01T00:00:00Z", lastActiveAt: "2026-01-01T00:00:00Z", permanent: true },
    ];
    expect(orderProjects(mixed).map((p) => p.name)).toEqual(["HB", "P2", "P1", "U1", "U2"]);
  });

  it("treats missing pinned (old wire / registry shape) as false", () => {
    const oldShape: any[] = [
      { name: "OldPin", folder: "C:\\dev\\OldPin", createdAt: "x", lastActiveAt: "2026-07-01", pinned: true },
      { name: "OldNo", folder: "C:\\dev\\OldNo", createdAt: "x", lastActiveAt: "2026-07-02" }, // no pinned key
    ];
    expect(orderProjects(oldShape as Project[]).map((p) => p.name)).toEqual(["OldPin", "OldNo"]);
  });

  it("honors explicit order ascending within pinned and unpinned groups", () => {
    const list: Project[] = [
      { name: "U1", folder: "C:\\dev\\U1", createdAt: "x", lastActiveAt: "2026-07-01", order: 2 },
      { name: "U2", folder: "C:\\dev\\U2", createdAt: "x", lastActiveAt: "2026-07-02", order: 1 },
      { name: "P1", folder: "C:\\dev\\P1", createdAt: "x", lastActiveAt: "2026-07-01", pinned: true, order: 5 },
      { name: "P2", folder: "C:\\dev\\P2", createdAt: "x", lastActiveAt: "2026-07-02", pinned: true, order: 3 },
    ];
    expect(orderProjects(list).map((p) => p.name)).toEqual(["P2", "P1", "U2", "U1"]);
  });

  it("places newly scaffolded entry with order at the bottom relative to unordered entries", () => {
    const list: Project[] = [
      { name: "Legacy1", folder: "C:\\dev\\L1", createdAt: "x", lastActiveAt: "2026-07-01" },
      { name: "Legacy2", folder: "C:\\dev\\L2", createdAt: "x", lastActiveAt: "2026-07-05" },
      { name: "NewProject", folder: "C:\\dev\\NP", createdAt: "x", lastActiveAt: "2026-07-10", order: 1 },
    ];
    expect(orderProjects(list).map((p) => p.name)).toEqual(["Legacy2", "Legacy1", "NewProject"]);
  });
});

describe("projectForCwd", () => {
  it("matches the canonical project folder", () => {
    expect(projectForCwd("C:\\dev\\Foo", projects)?.name).toBe("Foo");
  });

  it("matches every sibling worktree suffix", () => {
    for (const path of Object.values(worktreePaths("C:\\dev\\Foo"))) {
      expect(projectForCwd(path, projects)?.name).toBe("Foo");
    }
  });

  it("is case- and slash-insensitive", () => {
    expect(projectForCwd("c:/DEV/foo-codex/", projects)?.name).toBe("Foo");
  });

  it("returns null for non-members", () => {
    expect(projectForCwd("C:\\dev\\Other", projects)).toBeNull();
  });

  it("does not treat a prefix path as a project match", () => {
    expect(projectForCwd("C:\\dev\\Foo2", projects)).toBeNull();
    expect(projectForCwd("C:\\dev\\Foo-codex-extra", projects)).toBeNull();
  });

  it("matches nested worktree paths when project.layout is nested", () => {
    const nestedProjects: Project[] = [
      {
        name: "Nest",
        folder: "C:\\dev\\Nest",
        createdAt: "2026-07-01T00:00:00Z",
        lastActiveAt: "2026-07-01T00:00:00Z",
        layout: "nested",
      },
    ];
    for (const path of Object.values(worktreePaths("C:\\dev\\Nest", "nested"))) {
      expect(projectForCwd(path, nestedProjects)?.name).toBe("Nest");
    }
    expect(projectForCwd("C:\\dev\\Nest\\codex", nestedProjects)?.name).toBe("Nest");
    // sibling-style path should NOT match a nested project
    expect(projectForCwd("C:\\dev\\Nest-codex", nestedProjects)).toBeNull();
  });
});

describe("worktreePaths", () => {
  it("returns exact sibling paths for a project folder", () => {
    expect(worktreePaths("C:\\dev\\Foo")).toEqual({
      codex: "C:\\dev\\Foo-codex",
      grok: "C:\\dev\\Foo-grok",
      antigravity: "C:\\dev\\Foo-antigravity",
      claude: "C:\\dev\\Foo-claude",
    });
  });

  it("returns nested paths when layout is nested", () => {
    expect(worktreePaths("C:\\dev\\Foo", "nested")).toEqual({
      codex: "C:\\dev\\Foo\\codex",
      grok: "C:\\dev\\Foo\\grok",
      antigravity: "C:\\dev\\Foo\\antigravity",
      claude: "C:\\dev\\Foo\\claude",
    });
  });

  it("defaults undefined layout to sibling", () => {
    expect(worktreePaths("C:\\dev\\Foo", undefined)).toEqual(worktreePaths("C:\\dev\\Foo"));
  });
});

describe("isProtectedProject", () => {
  it("protects every explicitly permanent project without privileging a product name", () => {
    expect(isProtectedProject({ ...projects[0], key: "example", permanent: true })).toBe(true);
    expect(isProtectedProject({ ...projects[0], key: "atlas", permanent: false })).toBe(false);
    expect(isProtectedProject({ ...projects[0], key: "meridian", permanent: false })).toBe(false);
    expect(isProtectedProject(undefined)).toBe(false);
    expect(isProtectedProject(null)).toBe(false);
  });
});
