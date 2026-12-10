import { describe, expect, it } from "vitest";
import { buildProjectRows, projectRowsOnly } from "./projectRows";
import type { Project } from "./projectModel";
import type { WorkspaceState } from "./workspaces";

describe("buildProjectRows", () => {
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
      folder: "C:\\Projects\\HomeBase",
      createdAt: "2026-07-01T00:00:00Z",
      lastActiveAt: "2026-06-01T00:00:00Z",
      permanent: true,
    },
  ];

  const state: WorkspaceState = {
    activeFolder: "C:\\dev\\Bar",
    openFolders: ["C:\\Projects\\HomeBase", "C:\\dev\\Bar"],
  };

  it("orders projects permanent-first, then by lastActiveAt desc", () => {
    const sessionsByWorkspace = new Map();
    const rows = buildProjectRows(projects, sessionsByWorkspace, state);
    expect(rows.map((r) => r.name)).toEqual(["Home Base", "Bar", "Foo"]);
  });

  it("sets isOpen and isActive correctly", () => {
    const sessionsByWorkspace = new Map();
    const rows = buildProjectRows(projects, sessionsByWorkspace, state);

    // Home Base is open, not active
    const hb = rows.find((r) => r.name === "Home Base")!;
    expect(hb.isOpen).toBe(true);
    expect(hb.isActive).toBe(false);

    // Bar is open and active
    const bar = rows.find((r) => r.name === "Bar")!;
    expect(bar.isOpen).toBe(true);
    expect(bar.isActive).toBe(true);

    // Foo is closed and not active
    const foo = rows.find((r) => r.name === "Foo")!;
    expect(foo.isOpen).toBe(false);
    expect(foo.isActive).toBe(false);
  });

  it("computes counts and dot precedence correctly", () => {
    const sessionsByWorkspace = new Map([
      [
        "C:\\dev\\Bar",
        [
          { id: "s1", label: "codex · Bar", status: "live", folder: "C:\\dev\\Bar" },
          { id: "s2", label: "grok · Bar", status: "dead", folder: "C:\\dev\\Bar" },
        ],
      ],
      [
        "C:\\Projects\\HomeBase",
        [
          { id: "s3", label: "claude · Home Base", status: "working", folder: "C:\\Projects\\HomeBase" },
          { id: "s4", label: "claude · Home Base", status: "attention", folder: "C:\\Projects\\HomeBase" },
        ],
      ],
    ]);

    const rows = buildProjectRows(projects, sessionsByWorkspace, state);

    // Bar has 1 live session out of 2 total (s1=live, s2=dead)
    const bar = rows.find((r) => r.name === "Bar")!;
    expect(bar.sessionCount).toBe(1);
    expect(bar.dot).toBe("idle");
    expect(bar.sessions).toHaveLength(2);

    // Home Base has 2 live sessions, one is working, one is attention. Dot precedence says working > attention.
    const hb = rows.find((r) => r.name === "Home Base")!;
    expect(hb.sessionCount).toBe(2);
    expect(hb.dot).toBe("working");

    // Foo has no sessions
    const foo = rows.find((r) => r.name === "Foo")!;
    expect(foo.sessionCount).toBe(0);
    expect(foo.dot).toBe("none");
  });

  it("respects dot precedence working > attention > idle > none", () => {
    const sessionsByWorkspace = new Map([
      [
        "C:\\dev\\Bar",
        [
          { id: "s1", label: "grok · Bar", status: "attention", folder: "C:\\dev\\Bar" },
          { id: "s2", label: "claude · Bar", status: "live", folder: "C:\\dev\\Bar" },
        ],
      ],
    ]);
    const rows = buildProjectRows(projects, sessionsByWorkspace, state);
    const bar = rows.find((r) => r.name === "Bar")!;
    expect(bar.dot).toBe("attention");
  });

  it("handles unknown workspace cleanly with zero sessions", () => {
    const sessionsByWorkspace = new Map([
      [
        "C:\\dev\\Other",
        [
          { id: "s1", label: "grok · Other", status: "live", folder: "C:\\dev\\Other" },
        ],
      ],
    ]);
    const rows = buildProjectRows(projects, sessionsByWorkspace, state);
    for (const row of rows) {
      expect(row.sessions).toHaveLength(0);
      expect(row.sessionCount).toBe(0);
      expect(row.dot).toBe("none");
    }
  });

  it("passes pinned through to row model (Home Base and non-pinned default falsy)", () => {
    const sessionsByWorkspace = new Map();
    const withPin: Project[] = [
      ...projects,
      { name: "PinnedOne", folder: "C:\\dev\\PinnedOne", createdAt: "2026-07-01T00:00:00Z", lastActiveAt: "2026-07-01T00:00:00Z", pinned: true },
    ];
    const rows = buildProjectRows(withPin, sessionsByWorkspace, state);
    const pinned = rows.find((r) => r.name === "PinnedOne")!;
    expect(pinned.pinned).toBe(true);
    const bar = rows.find((r) => r.name === "Bar")!;
    expect(bar.pinned).toBeFalsy();
    const hb = rows.find((r) => r.name === "Home Base")!;
    expect(hb.pinned).toBeFalsy();
  });

  it("filters Home Base out of the Builder ProjectsRail rows", () => {
    const rows = buildProjectRows(projects, new Map(), state);

    expect(projectRowsOnly(rows).map((row) => row.name)).toEqual(["Bar", "Foo"]);
  });

  it("preserves canonical profileId on project session rows", () => {
    const rows = buildProjectRows(
      projects,
      new Map([
        [
          "C:\\dev\\Bar",
          [
            {
              id: "session-b",
              label: "stale label",
              status: "live",
              folder: "C:\\dev\\Bar",
              harness: "grok",
              model: "grok-4.7",
              profileId: "grok-account-b",
            },
          ],
        ],
      ]),
      state,
    );

    expect(rows.find((row) => row.name === "Bar")?.sessions[0]?.profileId).toBe(
      "grok-account-b",
    );
  });
});
