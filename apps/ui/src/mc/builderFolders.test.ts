import { describe, expect, it } from "vitest";
import { normPath } from "./projectModel";
import {
  builderFoldersFromSeats,
  supportsWorkerSeats,
  eligibleSeats,
  orderStagedWorkerFolders,
  railOrderedWorkerFolders,
  seatsFromListWorkersResult,
  workersFromProject,
} from "./builderFolders";

describe("workersFromProject", () => {
  it("reads workers from the A1 list-workers shape on a project row", () => {
    expect(
      workersFromProject({
        folder: "C:\\dev\\Atlas",
        workers: [
          { id: "atlas-codex", harness: "codex", folder: "C:\\dev\\Atlas-codex" },
          { id: "atlas-opencode2", harness: "opencode", folder: "C:\\dev\\Atlas-opencode2" },
        ],
      }),
    ).toEqual([
      { id: "atlas-codex", harness: "codex", folder: "C:\\dev\\Atlas-codex" },
      { id: "atlas-opencode2", harness: "opencode", folder: "C:\\dev\\Atlas-opencode2" },
    ]);
  });

  it("treats a missing or empty workers array as legacy", () => {
    expect(workersFromProject({ folder: "C:\\dev\\Atlas" })).toEqual([]);
    expect(workersFromProject({ folder: "C:\\dev\\Atlas", workers: [] })).toEqual([]);
  });
});

describe("seatsFromListWorkersResult", () => {
  it("unwraps the A1 list-workers HTTP result without requiring a four-seat list", () => {
    expect(
      seatsFromListWorkersResult({
        projectFolder: "C:\\dev\\Atlas",
        workers: [
          { id: "atlas-opencode2", harness: "opencode", folder: "C:\\dev\\Atlas-opencode2" },
        ],
        fleetOrder: ["opencode"],
        fleetDisabled: [],
      }),
    ).toEqual([
      { id: "atlas-opencode2", harness: "opencode", folder: "C:\\dev\\Atlas-opencode2" },
    ]);
  });

  it("returns empty for a missing or malformed list-workers payload", () => {
    expect(seatsFromListWorkersResult(undefined)).toEqual([]);
    expect(seatsFromListWorkersResult([])).toEqual([]);
    expect(seatsFromListWorkersResult({ workers: "nope" })).toEqual([]);
  });
});

describe("builderFoldersFromSeats", () => {
  it("uses registered worker folders, including numbered seats", () => {
    const folders = builderFoldersFromSeats(
      { folder: "C:\\dev\\Atlas", layout: "sibling" },
      [
        { folder: "C:\\dev\\Atlas-codex" },
        { folder: "C:/dev/Atlas-opencode2/" },
        { folder: "C:\\dev\\Atlas-claude2" },
      ],
    );
    expect(folders).toEqual(
      new Set([
        normPath("C:\\dev\\Atlas-codex"),
        normPath("C:\\dev\\Atlas-opencode2"),
        normPath("C:\\dev\\Atlas-claude2"),
      ]),
    );
    expect(folders.has(normPath("C:\\dev\\Atlas-claude3"))).toBe(false);
    expect(folders.has(normPath("C:\\dev\\Atlas-grok"))).toBe(false);
  });

  it("falls back to layout worktrees when the registry has not been migrated yet", () => {
    const nested = builderFoldersFromSeats(
      { folder: "C:\\dev\\CS Console", layout: "nested" },
      [],
    );
    expect(nested).toEqual(
      new Set([
        normPath("C:\\dev\\CS Console\\codex"),
        normPath("C:\\dev\\CS Console\\grok"),
        normPath("C:\\dev\\CS Console\\antigravity"),
        normPath("C:\\dev\\CS Console\\claude"),
      ]),
    );
  });

  it("does not hard-code Atlas-claude2/3 on the legacy fallback", () => {
    const atlas = builderFoldersFromSeats({ folder: "C:\\dev\\Atlas" }, null);
    expect(atlas.has(normPath("C:\\dev\\Atlas-claude2"))).toBe(false);
    expect(atlas.has(normPath("C:\\dev\\Atlas-claude3"))).toBe(false);
    expect(atlas.has(normPath("C:\\dev\\Atlas-codex"))).toBe(true);
  });
});

describe("railOrderedWorkerFolders", () => {
  const screenshotWorkers = [1, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((n) => ({
    id: `atlas-w${n}`,
    harness: n % 2 === 0 ? "claude" : "grok",
    folder: `C:\\dev\\Atlas-w${n}`,
    label: `Worker ${n}`,
    lastProfileId: `profile-${20 - n}`,
    model: n === 10 ? "opus" : "grok-4",
  }));
  const screenshotRail = [10, 11, 4, 8, 6, 9, 1, 5, 3, 7];
  const screenshotProject = {
    folder: "C:\\dev\\Atlas",
    workers: screenshotWorkers,
    seat_eligibility: screenshotRail.map((n) => ({
      id: `atlas-w${n}`,
      standby: n === 11 || n === 3,
    })),
  };

  it("follows current seat_eligibility, including standby, not workers[] or lastProfileId", () => {
    expect(eligibleSeats(screenshotProject).map((seat) => seat.id)).toEqual(
      screenshotRail.map((n) => `atlas-w${n}`),
    );
    expect(railOrderedWorkerFolders(screenshotProject)).toEqual(
      screenshotRail.map((n) => `C:\\dev\\Atlas-w${n}`),
    );
  });

  it("resolves camelCase seatEligibility the same way as snake_case", () => {
    expect(
      railOrderedWorkerFolders({
        workers: [
          { id: "atlas-w1", folder: "C:\\dev\\Atlas-w1" },
          { id: "atlas-w8", folder: "C:\\dev\\Atlas-w8" },
        ],
        seatEligibility: [{ id: "atlas-w8" }, { id: "atlas-w1" }],
      }),
    ).toEqual(["C:\\dev\\Atlas-w8", "C:\\dev\\Atlas-w1"]);
  });

  it("appends registered seats missing from the stored list, keyed by seat id", () => {
    expect(
      railOrderedWorkerFolders({
        workers: [
          { id: "atlas-w4", folder: "C:\\dev\\Atlas-w4" },
          { id: "atlas-w10", folder: "C:\\dev\\Atlas-w10" },
        ],
        seat_eligibility: [{ id: "atlas-w10" }],
      }),
    ).toEqual(["C:\\dev\\Atlas-w10", "C:\\dev\\Atlas-w4"]);
  });

  it("pins the backup above the primary last, whatever the stored order, and orders tiles the same way", () => {
    const project = {
      workers: [
        { id: "atlas-w1", folder: "C:\\dev\\Atlas-w1" },
        { id: "atlas-w2", folder: "C:\\dev\\Atlas-w2" },
        { id: "atlas-w3", folder: "C:\\dev\\Atlas-w3" },
        { id: "atlas-w4", folder: "C:\\dev\\Atlas-w4" },
      ],
      seat_eligibility: [
        { id: "atlas-w3", reviewer: "primary" as const },
        { id: "atlas-w1" },
        { id: "atlas-w4", reviewer: "backup" as const },
        { id: "atlas-w2" },
      ],
    };
    expect(eligibleSeats(project).map((seat) => [seat.id, seat.reviewer])).toEqual([
      ["atlas-w1", null],
      ["atlas-w2", null],
      ["atlas-w4", "backup"],
      ["atlas-w3", "primary"],
    ]);
    expect(railOrderedWorkerFolders(project)).toEqual([
      "C:\\dev\\Atlas-w1",
      "C:\\dev\\Atlas-w2",
      "C:\\dev\\Atlas-w4",
      "C:\\dev\\Atlas-w3",
    ]);
  });

  it("pins a lone primary last and a lone backup last, and ignores the retired reviewOnly field", () => {
    const workers = [
      { id: "atlas-w1", folder: "C:\\dev\\Atlas-w1" },
      { id: "atlas-w2", folder: "C:\\dev\\Atlas-w2" },
    ];
    expect(
      eligibleSeats({ workers, seat_eligibility: [{ id: "atlas-w2", reviewer: "primary" }, { id: "atlas-w1" }] }).map((s) => s.id),
    ).toEqual(["atlas-w1", "atlas-w2"]);
    expect(
      eligibleSeats({ workers, seat_eligibility: [{ id: "atlas-w2", reviewer: "backup" }, { id: "atlas-w1" }] }).map((s) => s.id),
    ).toEqual(["atlas-w1", "atlas-w2"]);
    expect(
      eligibleSeats({ workers, seat_eligibility: [{ id: "atlas-w2", reviewOnly: true }, { id: "atlas-w1" }] } as any).map((s) => [s.id, s.reviewer]),
    ).toEqual([["atlas-w2", null], ["atlas-w1", null]]);
  });

  it("skips seats with no folder and never sorts by numeric worker number", () => {
    expect(
      railOrderedWorkerFolders({
        workers: [
          { id: "atlas-w2", folder: "C:\\dev\\Atlas-w2" },
          { id: "atlas-w1", folder: "" },
          { id: "atlas-w10", folder: "C:\\dev\\Atlas-w10" },
        ],
        seat_eligibility: [
          { id: "atlas-w10" },
          { id: "atlas-w1" },
          { id: "atlas-w2" },
        ],
      }),
    ).toEqual(["C:\\dev\\Atlas-w10", "C:\\dev\\Atlas-w2"]);
  });
});

describe("orderStagedWorkerFolders", () => {
  const rail = [10, 11, 4, 8, 6, 9, 1, 5, 3, 7].map((n) => `C:\\dev\\Atlas-w${n}`);

  it("reorders staged tiles to the rail and parks unregistered extras at the end", () => {
    const staged = [
      "C:\\dev\\Atlas-stray",
      "C:\\dev\\Atlas-w1",
      "C:\\dev\\Atlas-w8",
      "C:\\dev\\Atlas-w6",
      "C:\\dev\\Atlas-w11",
      "C:\\dev\\Atlas-w5",
      "C:\\dev\\Atlas-w9",
      "C:\\dev\\Atlas-w7",
      "c:/dev/atlas-w10/",
      "C:\\dev\\Atlas-w4",
      "C:\\dev\\Atlas-w3",
    ];
    expect(orderStagedWorkerFolders(staged, rail)).toEqual([
      "c:/dev/atlas-w10/",
      "C:\\dev\\Atlas-w11",
      "C:\\dev\\Atlas-w4",
      "C:\\dev\\Atlas-w8",
      "C:\\dev\\Atlas-w6",
      "C:\\dev\\Atlas-w9",
      "C:\\dev\\Atlas-w1",
      "C:\\dev\\Atlas-w5",
      "C:\\dev\\Atlas-w3",
      "C:\\dev\\Atlas-w7",
      "C:\\dev\\Atlas-stray",
    ]);
  });

  it("keeps staged order when there is no rail", () => {
    expect(orderStagedWorkerFolders(["C:\\dev\\Atlas-w1", "C:\\dev\\Atlas-w8"], [])).toEqual([
      "C:\\dev\\Atlas-w1",
      "C:\\dev\\Atlas-w8",
    ]);
  });
});


describe("worker capability and deletion protection", () => {
  const project = { name: "Example", folder: "D:/work/Example", createdAt: "", lastActiveAt: "" };
  it.each([undefined, false, true])("keeps coding seats available with permanent=%s", (permanent) => {
    expect(supportsWorkerSeats({ ...project, permanent })).toBe(true);
    expect(supportsWorkerSeats({ ...project, key: "meridian", permanent })).toBe(true);
  });
  it("excludes Home Base by durable identity or its legacy folder, not display name", () => {
    expect(supportsWorkerSeats({ ...project, key: "home-base" })).toBe(false);
    expect(supportsWorkerSeats({ ...project, folder: "C:\\Projects\\HomeBase/" })).toBe(false);
    expect(supportsWorkerSeats({ ...project, name: "Home Base" })).toBe(true);
    expect(supportsWorkerSeats(undefined)).toBe(false);
  });
});
