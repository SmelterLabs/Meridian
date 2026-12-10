import { describe, expect, it } from "vitest";
import {
  DEFAULT_FLEET_ORDER,
  isProtectedProject,
  fleetPrefs,
  orderProjects,
  projectForCwd,
  projectRoutingKey,
  projectRoutingKeyForFolder,
  worktreePaths,
  type Project,
  normalizePersistedSeatModel,
} from "./projectModel";

describe("projectRoutingKey", () => {
  it("returns only the exact stable registry key", () => {
    expect(projectRoutingKey({ ...projects[0], key: "atlas" })).toBe("atlas");
    expect(projectRoutingKey({ ...projects[0], key: "atlas-codex" })).toBe("atlas-codex");
  });

  it.each([undefined, "", " Atlas", "atlas ", "Atlas", "../atlas", "a/b", "a".repeat(65)])(
    "fails closed for a missing or invalid legacy key (%s)",
    (key) => {
      expect(projectRoutingKey({ ...projects[0], key })).toBeUndefined();
    },
  );
});

describe("projectRoutingKeyForFolder", () => {
  const routingProject = (overrides: Partial<Project> = {}): Project => ({
    key: "atlas",
    name: "Atlas",
    folder: "C:\\dev\\Atlas",
    createdAt: "2026-09-07T00:00:00Z",
    lastActiveAt: "2026-09-07T00:00:00Z",
    workers: [
      {
        id: "violet-seat-7",
        harness: "codex",
        folder: "C:\\dev\\Atlas-codex",
      },
      {
        id: "ember-worker",
        harness: "opencode",
        folder: "C:\\dev\\Atlas-opencode6",
      },
    ],
    ...overrides,
  });

  it.each([
    [undefined, "C:\\dev\\Atlas"],
    ["sibling", "c:/DEV/atlas/"],
    ["nested", "C:\\dev\\Atlas"],
  ])("maps the canonical %s-layout folder to the exact parent key", (layout, folder) => {
    expect(projectRoutingKeyForFolder(routingProject({ layout }), folder)).toBe("atlas");
  });

  it("maps registered worker folders to their exact arbitrary ids without harness guessing", () => {
    const project = routingProject();

    expect(projectRoutingKeyForFolder(project, "c:/dev/atlas-CODEX/")).toBe("violet-seat-7");
    expect(projectRoutingKeyForFolder(project, "C:\\dev\\Atlas-opencode6")).toBe("ember-worker");
    expect(projectRoutingKeyForFolder(project, "C:\\dev\\Atlas-grok")).toBeUndefined();
  });

  it("rejects an invalid parent key instead of normalizing it", () => {
    expect(
      projectRoutingKeyForFolder(routingProject({ key: "Atlas" }), "C:\\dev\\Atlas"),
    ).toBeUndefined();
  });

  it("fails closed for duplicate or role-ambiguous worker folders", () => {
    const duplicateWorkers = routingProject({
      workers: [
        { id: "first-worker", harness: "codex", folder: "C:\\dev\\Atlas-blue" },
        { id: "second-worker", harness: "claude", folder: "c:/dev/atlas-BLUE/" },
      ],
    });
    const canonicalCollision = routingProject({
      workers: [{ id: "shadow-worker", harness: "codex", folder: "C:\\dev\\Atlas" }],
    });

    expect(projectRoutingKeyForFolder(duplicateWorkers, "C:\\dev\\Atlas-blue")).toBeUndefined();
    expect(projectRoutingKeyForFolder(canonicalCollision, "C:\\dev\\Atlas")).toBeUndefined();
  });

  it.each([undefined, "", " Atlas-worker", "Atlas-worker", "../worker", "a".repeat(65)])(
    "rejects a registered worker with malformed id %s",
    (id) => {
      const project = routingProject({
        workers: [{ id, harness: "codex", folder: "C:\\dev\\Atlas-blue" }],
      });
      expect(projectRoutingKeyForFolder(project, "C:\\dev\\Atlas-blue")).toBeUndefined();
    },
  );

  it("fails closed when a worker id collides with the parent routing key", () => {
    const project = routingProject({
      workers: [{ id: "atlas", harness: "codex", folder: "C:\\dev\\Atlas-codex" }],
    });

    // Both the parent folder and the shadowing worker folder would map to "atlas".
    expect(projectRoutingKeyForFolder(project, "C:\\dev\\Atlas")).toBeUndefined();
    expect(projectRoutingKeyForFolder(project, "C:\\dev\\Atlas-codex")).toBeUndefined();
  });

  it("fails closed for duplicate worker ids on distinct folders", () => {
    const project = routingProject({
      workers: [
        { id: "twin-seat", harness: "codex", folder: "C:\\dev\\Atlas-codex" },
        { id: "twin-seat", harness: "claude", folder: "C:\\dev\\Atlas-opencode6" },
      ],
    });

    // A duplicate id on two distinct folders is an ambiguity, not shared identity.
    expect(projectRoutingKeyForFolder(project, "C:\\dev\\Atlas-codex")).toBeUndefined();
    expect(projectRoutingKeyForFolder(project, "C:\\dev\\Atlas-opencode6")).toBeUndefined();
    // The unrelated canonical folder still resolves cleanly.
    expect(projectRoutingKeyForFolder(project, "C:\\dev\\Atlas")).toBe("atlas");
  });

  it.each([undefined, "", " twin", "Twin", "../twin", "a".repeat(65), "a".repeat(200)])(
    "fails closed for an invalid or overflowing worker id %s while leaving other seats routable",
    (id) => {
      const project = routingProject({
        workers: [
          { id, harness: "codex", folder: "C:\\dev\\Atlas-codex" },
          { id: "ember-worker", harness: "opencode", folder: "C:\\dev\\Atlas-opencode6" },
        ],
      });

      expect(projectRoutingKeyForFolder(project, "C:\\dev\\Atlas-codex")).toBeUndefined();
      // An invalid id neither routes nor poisons a distinct valid seat.
      expect(projectRoutingKeyForFolder(project, "C:\\dev\\Atlas-opencode6")).toBe("ember-worker");
      expect(projectRoutingKeyForFolder(project, "C:\\dev\\Atlas")).toBe("atlas");
    },
  );

  it("routes ordinary arbitrary distinct worker ids to each exact seat", () => {
    const project = routingProject({
      workers: [
        { id: "north-mini-7", harness: "codex", folder: "C:\\dev\\Atlas-codex" },
        { id: "z9-scout", harness: "opencode", folder: "C:\\dev\\Atlas-opencode6" },
      ],
    });

    expect(projectRoutingKeyForFolder(project, "C:\\dev\\Atlas-codex")).toBe("north-mini-7");
    expect(projectRoutingKeyForFolder(project, "C:\\dev\\Atlas-opencode6")).toBe("z9-scout");
    expect(projectRoutingKeyForFolder(project, "C:\\dev\\Atlas")).toBe("atlas");
  });

  it("keeps exact worker ids usable without inventing a parent key for a legacy row", () => {
    const project = routingProject({ key: undefined });

    expect(projectRoutingKeyForFolder(project, "C:\\dev\\Atlas")).toBeUndefined();
    expect(projectRoutingKeyForFolder(project, "C:\\dev\\Atlas-codex")).toBe("violet-seat-7");
  });

  it.each(["", "C:\\dev\\Atlas-claude", "C:\\dev\\Elsewhere", "C:\\dev\\Atlas\\codex"])(
    "does not invent a key for a nonmember folder %s",
    (folder) => {
      expect(projectRoutingKeyForFolder(routingProject(), folder)).toBeUndefined();
    },
  );
});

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

  it("matches registered worker seat folders", () => {
    const projectsWithWorkers: Project[] = [
      {
        name: "Atlas",
        folder: "C:\\dev\\Atlas",
        createdAt: "2026-07-01T00:00:00Z",
        lastActiveAt: "2026-07-01T00:00:00Z",
        workers: [
          {
            id: "atlas-opencode6",
            harness: "opencode",
            folder: "C:\\dev\\Atlas-opencode6",
          },
        ],
      },
    ];
    expect(projectForCwd("C:\\dev\\Atlas-opencode6", projectsWithWorkers)?.name).toBe("Atlas");
    expect(projectForCwd("c:/dev/atlas-opencode6/", projectsWithWorkers)?.name).toBe("Atlas");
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

describe("fleetPrefs", () => {
  const base: Project = {
    name: "Foo",
    folder: "C:\\dev\\Foo",
    createdAt: "2026-07-01T00:00:00Z",
    lastActiveAt: "2026-07-01T00:00:00Z",
  };

  it("defaults empty prefs to full default order and no disabled", () => {
    const prefs = fleetPrefs(base);
    expect(prefs.order).toEqual([...DEFAULT_FLEET_ORDER]);
    expect(prefs.disabled.size).toBe(0);
  });

  it("reads camelCase and snake_case wire keys", () => {
    expect(fleetPrefs({ ...base, fleetOrder: ["grok", "codex"], fleetDisabled: ["claude"] })).toEqual({
      order: ["grok", "codex", "antigravity", "claude"],
      disabled: new Set(["claude"]),
    });
    const snake = {
      ...base,
      fleet_order: ["antigravity"],
      fleet_disabled: ["codex", "grok"],
    } as Project & { fleet_order: string[]; fleet_disabled: string[] };
    const prefs = fleetPrefs(snake);
    expect(prefs.order).toEqual(["antigravity", "codex", "grok", "claude"]);
    expect([...prefs.disabled].sort()).toEqual(["codex", "grok"]);
  });

  it("appends missing default harnesses from a stale saved order", () => {
    expect(fleetPrefs({ ...base, fleetOrder: ["claude"] }).order).toEqual([
      "claude",
      "codex",
      "grok",
      "antigravity",
    ]);
  });
});

describe("normalizePersistedSeatModel (86aknm385)", () => {
  it("maps superseded Gemini 3.8 Flash on Antigravity seats to Gemini 4 Hydrogen", () => {
    expect(normalizePersistedSeatModel("antigravity", "gemini-3.8-flash-high")).toBe("gemini-4-hydrogen-high");
    expect(normalizePersistedSeatModel("antigravity", "gemini-4-argon-high")).toBe("gemini-4-argon-high");
    expect(normalizePersistedSeatModel("claude", "gemini-3.8-flash-high")).toBe("gemini-3.8-flash-high");
  });
  it("maps the legacy grok-4.6 row to grok-4.7 on grok and generic seats", () => {
    expect(normalizePersistedSeatModel("grok", "grok-4.6")).toBe("grok-4.7");
    expect(normalizePersistedSeatModel("GROK", "grok-4.6")).toBe("grok-4.7");
    expect(normalizePersistedSeatModel(undefined, "grok-4.6")).toBe("grok-4.7");
    expect(normalizePersistedSeatModel(null, "grok-4.6")).toBe("grok-4.7");
    expect(normalizePersistedSeatModel("", "grok-4.6")).toBe("grok-4.7");
  });

  it("leaves every other model and mismatched harness byte-identical", () => {
    expect(normalizePersistedSeatModel("grok", "grok-4.7")).toBe("grok-4.7");
    expect(normalizePersistedSeatModel("claude", "grok-4.6")).toBe("grok-4.6");
    expect(normalizePersistedSeatModel("opencode", "grok-4.6")).toBe("grok-4.6");
    expect(
      normalizePersistedSeatModel("opencode", "openrouter/nvidia/nemotron-3.5-lightning:free"),
    ).toBe("openrouter/nvidia/nemotron-3.5-lightning:free");
    expect(normalizePersistedSeatModel("grok", null)).toBeNull();
    expect(normalizePersistedSeatModel("grok", undefined)).toBeUndefined();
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
