import { readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ANTIGRAVITY_MODEL } from "./model-defaults-policy.js";

import {
  type ProjectEntry,
  type SeatEligibility,
  type WorkerReservation,
  type WorkerSeat,
  workerSuffix,
  reserveWorkerNumber,
  finalizeWorker,
  setWorkerRetiring,
  setWorkerLastProfile,
  removeWorkerRow,
  setSeatEligibility,
  reconcileSeatEligibility,
  repairNextWorkerNumbers,
  validateProjectEntries,
  normalizeFolder,
  inheritGlobalFleetPrefs,
  RegistryWriter,
} from "./registry-writer.js";

/* ------------------------------------------------------------------ */
/*  Helpers                                                           */
/* ------------------------------------------------------------------ */

function baseEntry(overrides?: Partial<ProjectEntry>): ProjectEntry {
  return {
    name: "Test Project",
    folder: "C:\\dev\\test-project",
    created_at: "2026-01-01T00:00:00Z",
    last_active_at: "2026-01-01T00:00:00Z",
    layout: "sibling",
    workers: [],
    next_worker_number: {},
    seat_eligibility: [],
    ...overrides,
  };
}

function baseWorker(overrides?: Partial<WorkerSeat>): WorkerSeat {
  return {
    id: "test-project-claude",
    harness: "claude",
    folder: "C:\\dev\\test-project-claude",
    label: "Test Project Claude",
    ...overrides,
  };
}

/** A generic seat row (no harness), as the Bridge writes them after 2026-09-11. */
function genericWorker(id: string, number: number): WorkerSeat {
  return {
    id,
    folder: `C:\\dev\\proj-w${number}`,
    label: `Worker ${number}`,
    number,
  };
}

async function makeDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "atlas-registry-writer-"));
}

/* ------------------------------------------------------------------ */
/*  normalizeFolder                                                    */
/* ------------------------------------------------------------------ */

describe("normalizeFolder", () => {
  it("lowercases and trims trailing backslash", () => {
    expect(normalizeFolder("C:\\dev\\MyProject\\")).toBe("c:\\dev\\myproject");
  });

  it("converts forward slashes to backslashes", () => {
    expect(normalizeFolder("C:/dev/MyProject")).toBe("c:\\dev\\myproject");
  });

  it("trims trailing slashes after conversion", () => {
    expect(normalizeFolder("C:/dev/MyProject/")).toBe("c:\\dev\\myproject");
  });

  it("handles already lowercase", () => {
    expect(normalizeFolder("c:\\dev\\test")).toBe("c:\\dev\\test");
  });
});

/* ------------------------------------------------------------------ */
/*  workerSuffix                                                      */
/* ------------------------------------------------------------------ */

describe("workerSuffix", () => {
  it("returns w<n> for number 1", () => {
    expect(workerSuffix("claude", 1)).toBe("w1");
  });

  it("appends the number for N > 1", () => {
    expect(workerSuffix("claude", 2)).toBe("w2");
    expect(workerSuffix("codex", 5)).toBe("w5");
  });
});

/* ------------------------------------------------------------------ */
/*  validateProjectEntries                                             */
/* ------------------------------------------------------------------ */

describe("validateProjectEntries", () => {
  it("accepts a valid empty list", () => {
    expect(validateProjectEntries([])).toBeUndefined();
  });

  it("rejects duplicate project keys", () => {
    const list = [
      baseEntry({ key: "foo", name: "A", folder: "C:\\a" }),
      baseEntry({ key: "foo", name: "B", folder: "C:\\b" }),
    ];
    expect(() => validateProjectEntries(list)).toThrow("duplicate project key: foo");
  });

  it("rejects invalid project key", () => {
    const list = [baseEntry({ key: "UPPER", name: "A", folder: "C:\\a" })];
    expect(() => validateProjectEntries(list)).toThrow("invalid project key");
  });

  it("rejects duplicate worker ids across projects", () => {
    const list = [
      baseEntry({ key: "a", folder: "C:\\a", workers: [baseWorker({ id: "a-claude" })] }),
      baseEntry({ key: "b", folder: "C:\\b", workers: [baseWorker({ id: "a-claude" })] }),
    ];
    expect(() => validateProjectEntries(list)).toThrow("duplicate worker id: a-claude");
  });

  it("rejects duplicate worker folders across projects", () => {
    const list = [
      baseEntry({
        key: "a",
        folder: "C:\\a",
        workers: [baseWorker({ id: "a-claude", folder: "C:\\shared" })],
      }),
      baseEntry({
        key: "b",
        folder: "C:\\b",
        workers: [baseWorker({ id: "b-claude", folder: "C:\\shared" })],
      }),
    ];
    expect(() => validateProjectEntries(list)).toThrow("duplicate worker folder: C:\\shared");
  });

  it("rejects next_worker_number < 1", () => {
    const list = [baseEntry({ key: "a", folder: "C:\\a", next_worker_number: 0 })];
    expect(() => validateProjectEntries(list)).toThrow("invalid next worker number");
  });
});

/* ------------------------------------------------------------------ */
/*  reserveWorkerNumber                                                */
/* ------------------------------------------------------------------ */

describe("reserveWorkerNumber", () => {
  it("derives suffix/id/folder/label for sibling layout, number 1", () => {
    const list = [
      baseEntry({
        key: "test-project",
        name: "Test Project",
        folder: "C:\\dev\\test-project",
        layout: "sibling",
      }),
    ];
    const result = reserveWorkerNumber(list, "C:\\dev\\test-project");
    expect(result).toEqual({
      projectFolder: "C:\\dev\\test-project",
      id: "test-project-w1",
      number: 1,
      folder: "C:\\dev\\test-project-w1",
      branch: "slot/w1",
      label: "Worker 1",
      provenance: "ui",
    });
  });

  it("derives suffix/id/folder/label for sibling layout, number N", () => {
    const list = [
      baseEntry({
        key: "test-project",
        name: "Test Project",
        folder: "C:\\dev\\test-project",
        layout: "sibling",
        next_worker_number: 3,
        workers: [genericWorker("test-project-w1", 1), genericWorker("test-project-w2", 2)],
      }),
    ];
    const result = reserveWorkerNumber(list, "C:\\dev\\test-project", "claude");
    expect(result).toEqual({
      projectFolder: "C:\\dev\\test-project",
      id: "test-project-w3",
      harness: "claude",
      number: 3,
      folder: "C:\\dev\\test-project-w3",
      branch: "slot/w3",
      label: "Worker 3",
      provenance: "ui",
    });
  });

  it("derives suffix/id/folder/label for nested layout, number 1", () => {
    const list = [
      baseEntry({
        key: "test-project",
        name: "Test Project",
        folder: "C:\\dev\\test-project",
        layout: "nested",
      }),
    ];
    const result = reserveWorkerNumber(list, "C:\\dev\\test-project");
    expect(result).toEqual({
      projectFolder: "C:\\dev\\test-project",
      id: "test-project-w1",
      number: 1,
      folder: "C:\\dev\\test-project\\w1",
      branch: "slot/w1",
      label: "Worker 1",
      provenance: "ui",
    });
  });

  it("derives suffix/id/folder/label for nested layout, number N", () => {
    const list = [
      baseEntry({
        key: "test-project",
        name: "Test Project",
        folder: "C:\\dev\\test-project",
        layout: "nested",
        next_worker_number: 4,
        workers: [
          genericWorker("test-project-w1", 1),
          genericWorker("test-project-w2", 2),
          genericWorker("test-project-w3", 3),
        ],
      }),
    ];
    const result = reserveWorkerNumber(list, "C:\\dev\\test-project", "claude");
    expect(result).toEqual({
      projectFolder: "C:\\dev\\test-project",
      id: "test-project-w4",
      harness: "claude",
      number: 4,
      folder: "C:\\dev\\test-project\\w4",
      branch: "slot/w4",
      label: "Worker 4",
      provenance: "ui",
    });
  });

  it("includes model when provided", () => {
    const list = [
      baseEntry({
        key: "test-project",
        name: "Test Project",
        folder: "C:\\dev\\test-project",
      }),
    ];
    const result = reserveWorkerNumber(
      list,
      "C:\\dev\\test-project",
      "codex",
      "gpt-5.6-terra",
    );
    expect(result.model).toBe("gpt-5.6-terra");
    expect(result.branch).toBe("slot/w1");
  });

  it("treats harness as optional and records provenance from the request", () => {
    const list = [
      baseEntry({
        key: "test-project",
        name: "Test Project",
        folder: "C:\\dev\\test-project",
      }),
    ];
    const omitted = reserveWorkerNumber(list, "C:\\dev\\test-project");
    expect(omitted.harness).toBeUndefined();
    expect("harness" in omitted).toBe(false);
    const blank = reserveWorkerNumber(list, "C:\\dev\\test-project", "  ");
    expect(blank.harness).toBeUndefined();
    expect("harness" in blank).toBe(false);
    expect(omitted.provenance).toBe("ui");
    const cli = reserveWorkerNumber(
      list,
      "C:\\dev\\test-project",
      "claude",
      undefined,
      "cli",
    );
    expect(cli.harness).toBe("claude");
    expect(cli.provenance).toBe("cli");
    // Reservation is pure: nothing was committed between the two calls, so the
    // same lowest free number is offered again.
    expect(cli.number).toBe(omitted.number);
  });

  it("repairs next_worker_number from existing worker ids, and a legacy id still blocks its number", () => {
    const list = [
      baseEntry({
        key: "test-project",
        name: "Test Project",
        folder: "C:\\dev\\test-project",
        workers: [baseWorker({ id: "test-project-claude2", harness: "claude" })],
        next_worker_number: {},
      }),
    ];
    const result = reserveWorkerNumber(list, "C:\\dev\\test-project", "claude");
    // claude2 holds number 2; the lowest free is 1; the repaired counter (3) is untouched.
    expect(result.number).toBe(1);
    expect(result.id).toBe("test-project-w1");
    expect(list[0]!.next_worker_number).toBe(3);
  });

  it("rejects when project folder not found", () => {
    expect(() =>
      reserveWorkerNumber([baseEntry()], "C:\\dev\\nonexistent", "claude"),
    ).toThrow("project not found");
  });
});

/* ------------------------------------------------------------------ */
/*  Monotonic reservation                                              */
/* ------------------------------------------------------------------ */

describe("reservation takes the lowest free number", () => {
  it("reserve, remove row, reserve again recycles the number; counter untouched", () => {
    const list = [
      baseEntry({
        key: "proj",
        name: "Proj",
        folder: "C:\\dev\\proj",
        next_worker_number: 2,
        workers: [baseWorker({ id: "proj-claude", harness: "claude", number: 1 })],
      }),
    ];

    const first = reserveWorkerNumber(list, "C:\\dev\\proj", "claude");
    expect(first.number).toBe(2);
    expect(list[0]!.next_worker_number).toBe(3);

    // Simulate retire of the seat that held 2: row gone, counter stays at 3.
    list[0]!.workers = [baseWorker({ id: "proj-claude", harness: "claude", number: 1 })];

    const second = reserveWorkerNumber(list, "C:\\dev\\proj", "claude");
    expect(second.number).toBe(2);
    expect(second.id).toBe("proj-w2");
    expect(list[0]!.next_worker_number).toBe(3);
  });

  it("fills the lowest gap first, then advances the counter past the top", () => {
    const list = [
      baseEntry({
        key: "proj",
        name: "Proj",
        folder: "C:\\dev\\proj",
        next_worker_number: 5,
        workers: [
          genericWorker("proj-w1", 1),
          genericWorker("proj-w3", 3),
          genericWorker("proj-w4", 4),
        ],
      }),
    ];
    const gap = reserveWorkerNumber(list, "C:\\dev\\proj");
    expect(gap.number).toBe(2);
    expect(list[0]!.next_worker_number).toBe(5);

    list[0]!.workers!.push(
      genericWorker("proj-w2", 2),
    );
    const top = reserveWorkerNumber(list, "C:\\dev\\proj");
    expect(top.number).toBe(5);
    expect(list[0]!.next_worker_number).toBe(6);
  });

  it("skips a number the caller reports as still on disk", () => {
    const list = [
      baseEntry({
        key: "proj",
        name: "Proj",
        folder: "C:\\dev\\proj",
        next_worker_number: 5,
        workers: [
          genericWorker("proj-w1", 1),
          genericWorker("proj-w3", 3),
          genericWorker("proj-w4", 4),
        ],
      }),
    ];
    const result = reserveWorkerNumber(
      list,
      "C:\\dev\\proj",
      undefined,
      undefined,
      "ui",
      (n) => n === 2,
    );
    expect(result.number).toBe(5);
    expect(list[0]!.next_worker_number).toBe(6);
  });

  it("an adopted seat holding a number blocks it even though its id is legacy", () => {
    const list = [
      baseEntry({
        key: "proj",
        name: "Proj",
        folder: "C:\\dev\\proj",
        next_worker_number: 4,
        workers: [
          baseWorker({ id: "proj-opencode3", harness: "opencode", number: 3, folder: "C:\\dev\\proj-opencode3" }),
        ],
      }),
    ];
    const first = reserveWorkerNumber(list, "C:\\dev\\proj");
    expect(first.number).toBe(1);
    list[0]!.workers!.push(genericWorker(first.id, 1));
    const second = reserveWorkerNumber(list, "C:\\dev\\proj");
    expect(second.number).toBe(2);
    list[0]!.workers!.push(genericWorker(second.id, 2));
    const third = reserveWorkerNumber(list, "C:\\dev\\proj");
    expect(third.number).toBe(4);
  });

  it("missing next_worker_number repairs from existing ids", () => {
    const list = [
      baseEntry({
        key: "proj",
        name: "Proj",
        folder: "C:\\dev\\proj",
        workers: [
          baseWorker({ id: "proj-codex", harness: "codex" }),
          baseWorker({ id: "proj-codex3", harness: "codex" }),
        ],
        next_worker_number: {},
      }),
    ];
    repairNextWorkerNumbers(list[0]!);
    expect(list[0]!.next_worker_number).toBe(4);

    // codex → 1 and codex3 → 3 are held; the gap at 2 is filled first and the counter stays.
    const result = reserveWorkerNumber(list, "C:\\dev\\proj", "codex");
    expect(result.number).toBe(2);
    expect(list[0]!.next_worker_number).toBe(4);
  });
});

/* ------------------------------------------------------------------ */
/*  migrations                                                        */
/* ------------------------------------------------------------------ */

describe("legacy migration", () => {
  it("migrates legacy worker rows and single-counter next_worker_number", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    const original: ProjectEntry[] = [
      {
        key: "proj",
        name: "Proj",
        folder: "C:\\dev\\proj",
        created_at: "2026-01-01T00:00:00Z",
        last_active_at: "2026-01-01T00:00:00Z",
        layout: "sibling",
        next_worker_number: { claude: 2, opencode: 3 },
        workers: [
          {
            id: "proj-opencode",
            harness: "opencode",
            folder: "C:\\dev\\proj-opencode",
            label: "Proj Opencode",
          },
          {
            id: "proj-opencode3",
            harness: "opencode",
            folder: "C:\\dev\\proj-opencode3",
            label: "Proj Opencode 3",
          },
          {
            id: "proj-claude",
            harness: "claude",
            folder: "C:\\dev\\proj-claude",
            label: "Proj Claude",
          },
        ],
      },
    ];
    await writeFile(registryPath, JSON.stringify(original, null, 2), "utf8");

    const writer = new RegistryWriter(registryPath);
    await writer.rmw((list) => ({ list, result: null }));

    const raw = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
    const workers = raw[0]!.workers as Array<{
      id: string;
      number?: number;
      provenance?: string;
      label: string;
    }>;
    expect(raw[0]!.next_worker_number).toBe(6);
    expect(workers.find((worker) => worker.id === "proj-opencode")!.number).toBe(4);
    expect(workers.find((worker) => worker.id === "proj-opencode")!.provenance).toBe("adopted");
    expect(workers.find((worker) => worker.id === "proj-opencode")!.label).toBe(
      "Worker 4",
    );
    expect(workers.find((worker) => worker.id === "proj-opencode3")!.number).toBe(3);
    expect(workers.find((worker) => worker.id === "proj-opencode3")!.provenance).toBe("adopted");
    expect(workers.find((worker) => worker.id === "proj-opencode3")!.label).toBe(
      "Worker 3",
    );
    expect(workers.find((worker) => worker.id === "proj-claude")!.number).toBe(5);
    expect(workers.find((worker) => worker.id === "proj-claude")!.provenance).toBe("adopted");
    expect(workers.find((worker) => worker.id === "proj-claude")!.label).toBe(
      "Worker 5",
    );
    expect(new Set(workers.map((worker) => worker.number)).size).toBe(3);

    await writer.rmw((list) => ({ list, result: null }));
    const rawAgain = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
    expect(rawAgain[0]!.next_worker_number).toBe(6);
    const labels = new Set(
      ((rawAgain[0] as ProjectEntry).workers as Array<{ label: string; id: string; number?: number }>).map(
        (worker) => `${worker.id}:${worker.number}:${worker.label}`,
      ),
    );
    expect(labels.size).toBe(3);

    await rm(dir, { recursive: true, force: true });
  });

  it("strips legacy profile_order/profile_standby on write and never rebuilds them", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    const original: ProjectEntry[] = [
      {
        key: "proj",
        name: "Proj",
        folder: "C:\\dev\\proj",
        created_at: "2026-01-01T00:00:00Z",
        last_active_at: "2026-01-01T00:00:00Z",
        layout: "sibling",
        seat_eligibility: [
          { id: "proj-codex", standby: false },
          { id: "proj-grok", standby: true },
          { id: "proj-codex2", standby: true },
        ],
        workers: [
          { id: "proj-codex", harness: "codex", folder: "C:\\dev\\proj-codex", label: "Proj Codex" },
          { id: "proj-grok", harness: "grok", folder: "C:\\dev\\proj-grok", label: "Proj Grok" },
          {
            id: "proj-codex2",
            harness: "codex",
            folder: "C:\\dev\\proj-codex2",
            label: "Proj Codex 2",
          },
        ],
      },
    ];
    await writeFile(registryPath, JSON.stringify(original, null, 2), "utf8");

    const writer = new RegistryWriter(registryPath);
    await writer.rmw((list) => ({ list, result: null }));

    const raw = JSON.parse(await readFile(registryPath, "utf8")) as Record<string, unknown>[];
    // The hidden per-project lists were removed on 2026-09-16: the visible
    // seat list is the only eligibility authority, so a write must neither
    // derive them from seat_eligibility nor preserve a legacy row's copy.
    expect("profile_order" in raw[0]!).toBe(false);
    expect("profile_standby" in raw[0]!).toBe(false);
    // The visible list itself survives untouched (a false standby is omitted
    // by the serializer, as before).
    expect(raw[0]!.seat_eligibility).toEqual([
      { id: "proj-codex" },
      { id: "proj-grok", standby: true },
      { id: "proj-codex2", standby: true },
    ]);

    await rm(dir, { recursive: true, force: true });
  });

  it("rmw accepts harness: \"\" generic seats, drops the key, and relabels (was …)", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    await writeFile(
      registryPath,
      JSON.stringify(
        [
          {
            key: "proj",
            name: "Proj",
            folder: "C:\\dev\\proj",
            created_at: "2026-01-01T00:00:00Z",
            last_active_at: "2026-01-01T00:00:00Z",
            layout: "sibling",
            workers: [
              {
                id: "proj-w5",
                harness: "",
                folder: "C:\\dev\\proj-w5",
                label: "Worker 5 (was Proj W5)",
                number: 5,
                provenance: "ui",
              },
            ],
            next_worker_number: 6,
          },
        ],
        null,
        2,
      ),
      "utf8",
    );
    const writer = new RegistryWriter(registryPath);
    await expect(writer.rmw((list) => ({ list, result: null }))).resolves.toBeNull();
    const raw = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
    expect(raw[0]!.workers[0]!.id).toBe("proj-w5");
    expect(raw[0]!.workers[0]!.harness).toBeUndefined();
    expect("harness" in raw[0]!.workers[0]!).toBe(false);
    expect(raw[0]!.workers[0]!.label).toBe("Worker 5");
    await rm(dir, { recursive: true, force: true });
  });

  it("leaves a the maintainer-edited worker label untouched", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    await writeFile(
      registryPath,
      JSON.stringify(
        [
          {
            key: "proj",
            name: "Proj",
            folder: "C:\\dev\\proj",
            created_at: "2026-01-01T00:00:00Z",
            last_active_at: "2026-01-01T00:00:00Z",
            layout: "sibling",
            workers: [
              {
                id: "proj-claude",
                harness: "claude",
                folder: "C:\\dev\\proj-claude",
                label: "Primary builder",
              },
            ],
          },
        ],
        null,
        2,
      ),
      "utf8",
    );
    const writer = new RegistryWriter(registryPath);
    await writer.rmw((list) => ({ list, result: null }));
    const raw = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
    expect(raw[0]!.workers[0]!.label).toBe("Primary builder");
    expect(raw[0]!.workers[0]!.number).toBe(1);
    expect(raw[0]!.workers[0]!.provenance).toBe("adopted");
    await rm(dir, { recursive: true, force: true });
  });
});

/* ------------------------------------------------------------------ */
/*  finalizeWorker                                                     */
/* ------------------------------------------------------------------ */

describe("finalizeWorker", () => {
  function readyList(): ProjectEntry[] {
    return [
      baseEntry({
        key: "proj",
        name: "Proj",
        folder: "C:\\dev\\proj",
        layout: "sibling",
        workers: [],
        next_worker_number: {},
      }),
    ];
  }

  it("appends WorkerSeat and seat_eligibility", () => {
    const list = readyList();
    const reservation = reserveWorkerNumber(list, "C:\\dev\\proj", "claude");
    const result = finalizeWorker(list, reservation, false, false);
    expect(result.result.worker.id).toBe("proj-w1");
    expect(result.list[0]!.workers).toHaveLength(1);
    expect(result.list[0]!.seat_eligibility).toHaveLength(1);
    expect(result.list[0]!.seat_eligibility![0]).toEqual({
      id: "proj-w1",
      standby: false,
    });
  });

  it("sets standby = true when disabled", () => {
    const list = readyList();
    const reservation = reserveWorkerNumber(list, "C:\\dev\\proj", "claude");
    const result = finalizeWorker(list, reservation, true, false);
    expect(result.list[0]!.seat_eligibility![0]!.standby).toBe(true);
  });

  it("places an added worker before both reviewers and preserves its requested standby", () => {
    const list = readyList();
    const project = list[0]!;
    project.workers = [
      genericWorker("proj-w1", 1), genericWorker("proj-w2", 2), genericWorker("proj-w3", 3),
    ];
    project.seat_eligibility = [
      { id: "proj-w3" },
      { id: "proj-w2", reviewer: "backup" },
      { id: "proj-w1", reviewer: "primary", standby: true },
    ];
    const reservation = reserveWorkerNumber(list, project.folder, "claude");
    finalizeWorker(list, reservation, true, false);
    expect(project.seat_eligibility).toEqual([
      { id: "proj-w3" },
      { id: reservation.id, standby: true },
      { id: "proj-w2", reviewer: "backup" },
      { id: "proj-w1", reviewer: "primary", standby: true },
    ]);
  });

  it("refuses duplicate worker id", () => {
    const list = readyList();
    list[0]!.workers = [baseWorker({ id: "proj-claude" })];
    const reservation: WorkerReservation = {
      projectFolder: "C:\\dev\\proj",
      id: "proj-claude",
      harness: "claude",
      number: 1,
      folder: "C:\\dev\\proj-claude",
      branch: "slot/w1",
      label: "Proj Claude",
    };
    expect(() => finalizeWorker(list, reservation, false, false)).toThrow(
      "worker id already exists",
    );
  });

  it("refuses duplicate folder", () => {
    const list = readyList();
    list[0]!.workers = [
      baseWorker({ id: "proj-other", folder: "C:\\dev\\proj-w1" }),
    ];
    const reservation: WorkerReservation = {
      projectFolder: "C:\\dev\\proj",
      id: "proj-w1",
      harness: "claude",
      number: 1,
      folder: "C:\\dev\\proj-w1",
      branch: "slot/w1",
      label: "Worker 1",
    };
    expect(() => finalizeWorker(list, reservation, false, false)).toThrow(
      "worker folder already exists",
    );
  });

  it("first seat of a harness inherits global fleet prefs", () => {
    const list = readyList();
    const reservation = reserveWorkerNumber(list, "C:\\dev\\proj", "claude");
    const result = finalizeWorker(list, reservation, false, false);
    expect(result.list[0]!.fleet_order).toEqual([
      "grok",
      "codex",
      "antigravity",
      "claude",
    ]);
    expect(result.list[0]!.fleet_disabled).toEqual([]);
  });

  it("first seat that is disabled marks the harness in fleet_disabled", () => {
    const list = readyList();
    const reservation = reserveWorkerNumber(list, "C:\\dev\\proj", "claude");
    const result = finalizeWorker(list, reservation, true, false);
    expect(result.list[0]!.fleet_disabled).toContain("claude");
  });

  it("second seat of the same harness does not rewrite fleet prefs", () => {
    const list = readyList();
    const reservation = reserveWorkerNumber(list, "C:\\dev\\proj", "claude");
    const afterFirst = finalizeWorker(list, reservation, false, false);
    const list2 = afterFirst.list;
    list2[0]!.fleet_order = ["codex", "claude"];

    const second = reserveWorkerNumber(list2, "C:\\dev\\proj", "claude");
    const afterSecond = finalizeWorker(list2, second, false, false);
    expect(afterSecond.list[0]!.fleet_order).toEqual(["codex", "claude"]);
  });
});

/* ------------------------------------------------------------------ */
/*  setWorkerRetiring                                                  */
/* ------------------------------------------------------------------ */

describe("setWorkerRetiring", () => {
  function listWithWorker(): ProjectEntry[] {
    return [
      baseEntry({
        key: "proj",
        name: "Proj",
        folder: "C:\\dev\\proj",
        workers: [baseWorker({ id: "proj-claude", retiring: false })],
      }),
    ];
  }

  it("sets retiring flag", () => {
    const list = listWithWorker();
    const result = setWorkerRetiring(list, "C:\\dev\\proj", "proj-claude", true);
    expect(result.worker.retiring).toBe(true);
  });

  it("clears retiring flag", () => {
    const list = listWithWorker();
    list[0]!.workers[0] = { ...list[0]!.workers[0]!, retiring: true };
    const result = setWorkerRetiring(list, "C:\\dev\\proj", "proj-claude", false);
    expect(result.worker.retiring).toBe(false);
  });

  it("refuses second retire while already retiring", () => {
    const list = listWithWorker();
    list[0]!.workers[0] = { ...list[0]!.workers[0]!, retiring: true };
    expect(() =>
      setWorkerRetiring(list, "C:\\dev\\proj", "proj-claude", true),
    ).toThrow("worker removal already in progress");
  });

  it("errors: worker_not_found", () => {
    expect(() =>
      setWorkerRetiring(listWithWorker(), "C:\\dev\\proj", "nonexistent", true),
    ).toThrow("worker not found: nonexistent");
  });

  it("errors: project_not_found", () => {
    expect(() =>
      setWorkerRetiring(listWithWorker(), "C:\\dev\\other", "proj-claude", true),
    ).toThrow("project not found");
  });
});

/* ------------------------------------------------------------------ */
/*  removeWorkerRow                                                    */
/* ------------------------------------------------------------------ */

describe("setWorkerLastProfile", () => {
  it("writes lastProfileId on the matching seat", () => {
    const entry = baseEntry({
      key: "proj",
      workers: [baseWorker({ id: "proj-claude" })],
    });
    const updated = setWorkerLastProfile(entry, "proj-claude", "codex");
    expect(updated.lastProfileId).toBe("codex");
    expect(entry.workers[0]!.lastProfileId).toBe("codex");
  });

  it("errors when the seat is missing", () => {
    expect(() =>
      setWorkerLastProfile(baseEntry({ workers: [baseWorker()] }), "nope", "codex"),
    ).toThrow("worker not found");
  });
});

describe("removeWorkerRow", () => {
  it.each(["proj-w1", "proj-w2"])("removes %s with its reviewer role and preserves the other rows", (id) => {
    const seats: SeatEligibility[] = [
      { id: "proj-w3", standby: true },
      { id: "proj-w2", reviewer: "backup" },
      { id: "proj-w1", reviewer: "primary", standby: true },
    ];
    const project = baseEntry({
      workers: [genericWorker("proj-w1", 1), genericWorker("proj-w2", 2), genericWorker("proj-w3", 3)],
      seat_eligibility: seats,
    });
    const result = removeWorkerRow([project], project.folder, id);
    expect(result.removed.id).toBe(id);
    expect(project.seat_eligibility).toEqual(seats.filter((seat) => seat.id !== id));
  });

  it("removes the worker row and reconciles seat_eligibility", () => {
    const list: ProjectEntry[] = [
      baseEntry({
        key: "proj",
        name: "Proj",
        folder: "C:\\dev\\proj",
        workers: [
          baseWorker({ id: "proj-claude" }),
          baseWorker({ id: "proj-codex", harness: "codex", folder: "C:\\dev\\proj-codex" }),
        ],
        seat_eligibility: [
          { id: "proj-claude", standby: false },
          { id: "proj-codex", standby: false },
        ],
      }),
    ];
    const result = removeWorkerRow(list, "C:\\dev\\proj", "proj-claude");
    expect(result.removed.id).toBe("proj-claude");
    expect(result.list[0]!.workers).toHaveLength(1);
    expect(result.list[0]!.workers[0]!.id).toBe("proj-codex");
    expect(result.list[0]!.seat_eligibility).toHaveLength(1);
    expect(result.list[0]!.seat_eligibility![0]!.id).toBe("proj-codex");
  });

  it("does not change next_worker_number", () => {
    const list: ProjectEntry[] = [
      baseEntry({
        key: "proj",
        name: "Proj",
        folder: "C:\\dev\\proj",
        workers: [baseWorker({ id: "proj-claude" })],
        next_worker_number: 5,
      }),
    ];
    removeWorkerRow(list, "C:\\dev\\proj", "proj-claude");
    expect(list[0]!.next_worker_number).toBe(5);
  });

  it("errors: worker_not_found", () => {
    expect(() =>
      removeWorkerRow(
        [baseEntry({ key: "p", folder: "C:\\p", workers: [] })],
        "C:\\p",
        "p-claude",
      ),
    ).toThrow("worker not found");
  });
});

/* ------------------------------------------------------------------ */
/*  setSeatEligibility                                                 */
/* ------------------------------------------------------------------ */

describe("setSeatEligibility", () => {
  it("lets an explicit backup displace a kept backup within its project only", () => {
    const project = baseEntry({
      workers: [genericWorker("proj-w1", 1), genericWorker("proj-w2", 2), genericWorker("proj-w3", 3)],
      seat_eligibility: [
        { id: "proj-w3", reviewer: "backup" }, { id: "proj-w1", reviewer: "primary" },
      ],
    });
    const other = baseEntry({
      folder: "C:\\dev\\other",
      workers: [genericWorker("other-w1", 1)],
      seat_eligibility: [{ id: "other-w1", reviewer: "backup" }],
    });
    setSeatEligibility([project, other], project.folder, [
      { id: "proj-w1" }, { id: "proj-w2", reviewer: "backup" }, { id: "proj-w3", standby: true },
    ]);
    expect(project.seat_eligibility).toEqual([
      { id: "proj-w3", standby: true },
      { id: "proj-w2", reviewer: "backup", standby: false },
      { id: "proj-w1", reviewer: "primary", standby: false },
    ]);
    expect(other.seat_eligibility).toEqual([{ id: "other-w1", reviewer: "backup" }]);
  });

  it("dedupes by id, keeps first occurrence", () => {
    const list: ProjectEntry[] = [
      baseEntry({
        key: "proj",
        folder: "C:\\dev\\proj",
        workers: [baseWorker({ id: "proj-claude" })],
        seat_eligibility: [],
      }),
    ];
    const seats: SeatEligibility[] = [
      { id: "proj-claude", standby: false },
      { id: "proj-claude", standby: true },
    ];
    setSeatEligibility(list, "C:\\dev\\proj", seats);
    expect(list[0]!.seat_eligibility).toHaveLength(1);
    expect(list[0]!.seat_eligibility![0]!.standby).toBe(false);
  });

  it("rejects an unknown seat id", () => {
    const list: ProjectEntry[] = [
      baseEntry({
        key: "proj",
        folder: "C:\\dev\\proj",
        workers: [baseWorker({ id: "proj-claude" })],
        seat_eligibility: [],
      }),
    ];
    expect(() =>
      setSeatEligibility(list, "C:\\dev\\proj", [
        { id: "proj-old", standby: false },
      ]),
    ).toThrow("unknown worker seat: proj-old");
  });

  it("empty workers → empty list", () => {
    const list: ProjectEntry[] = [
      baseEntry({
        key: "proj",
        folder: "C:\\dev\\proj",
        workers: [],
        seat_eligibility: [{ id: "proj-claude", standby: false }],
      }),
    ];
    setSeatEligibility(list, "C:\\dev\\proj", []);
    expect(list[0]!.seat_eligibility).toEqual([]);
  });

  it("errors: project_not_found", () => {
    expect(() =>
      setSeatEligibility(
        [baseEntry({ folder: "C:\\a" })],
        "C:\\b",
        [],
      ),
    ).toThrow("project not found");
  });
});

/* ------------------------------------------------------------------ */
/*  reconcileSeatEligibility                                           */
/* ------------------------------------------------------------------ */

describe("reconcileSeatEligibility", () => {
  it("places discovered workers ahead of reviewers in stable order and ignores the retired flag", () => {
    const entry = baseEntry({
      workers: [
        genericWorker("proj-w1", 1), genericWorker("proj-w2", 2), genericWorker("proj-w3", 3),
        genericWorker("proj-w4", 4), genericWorker("proj-w5", 5),
      ],
      seat_eligibility: [
        { id: "proj-w1", reviewer: "primary" },
        { id: "proj-w3", reviewOnly: true },
        { id: "proj-w2", reviewer: "backup", standby: true },
        { id: "proj-w5" },
      ],
    });
    expect(reconcileSeatEligibility(entry)).toBe(true);
    expect(entry.seat_eligibility).toEqual([
      { id: "proj-w3" }, { id: "proj-w5" }, { id: "proj-w4", standby: false },
      { id: "proj-w2", reviewer: "backup", standby: true }, { id: "proj-w1", reviewer: "primary" },
    ]);
    expect(reconcileSeatEligibility(entry)).toBe(false);
  });

  it("seeds from fleet_order when seat_eligibility is empty", () => {
    const entry = baseEntry({
      workers: [
        baseWorker({ id: "p-codex", harness: "codex" }),
        baseWorker({ id: "p-claude", harness: "claude" }),
      ],
      fleet_order: ["claude", "codex"],
      seat_eligibility: [],
    });
    reconcileSeatEligibility(entry);
    expect(entry.seat_eligibility!.map((s) => s.id)).toEqual([
      "p-claude",
      "p-codex",
    ]);
  });

  it("uses DEFAULT_SEAT_ELIGIBILITY_ORDER when fleet_order is empty", () => {
    const entry = baseEntry({
      workers: [
        baseWorker({ id: "p-grok", harness: "grok" }),
        baseWorker({ id: "p-claude", harness: "claude" }),
      ],
      fleet_order: [],
      seat_eligibility: [],
    });
    reconcileSeatEligibility(entry);
    // DEFAULT order: grok, codex, antigravity, claude
    expect(entry.seat_eligibility!.map((s) => s.id)).toEqual([
      "p-grok",
      "p-claude",
    ]);
  });

  it("standby derives from fleet_disabled", () => {
    const entry = baseEntry({
      workers: [baseWorker({ id: "p-claude", harness: "claude" })],
      fleet_disabled: ["claude"],
      seat_eligibility: [],
    });
    reconcileSeatEligibility(entry);
    expect(entry.seat_eligibility![0]!.standby).toBe(true);
  });

  it("stable within harness: preserves insertion order for ties", () => {
    const entry = baseEntry({
      workers: [
        baseWorker({ id: "p-claude-1", harness: "claude" }),
        baseWorker({ id: "p-claude-2", harness: "claude" }),
      ],
      seat_eligibility: [],
    });
    reconcileSeatEligibility(entry);
    expect(entry.seat_eligibility!.map((s) => s.id)).toEqual([
      "p-claude-1",
      "p-claude-2",
    ]);
  });

  it("drops seats whose worker is gone, appends new workers", () => {
    const entry = baseEntry({
      workers: [
        baseWorker({ id: "p-claude", harness: "claude" }),
        baseWorker({ id: "p-codex", harness: "codex" }),
      ],
      seat_eligibility: [{ id: "p-claude", standby: false }],
    });
    reconcileSeatEligibility(entry);
    // p-claude kept with its stored order, p-codex appended
    expect(entry.seat_eligibility!.map((s) => s.id)).toEqual([
      "p-claude",
      "p-codex",
    ]);
  });

  it("no workers → empty list", () => {
    const entry = baseEntry({
      workers: [],
      seat_eligibility: [{ id: "p-claude", standby: false }],
    });
    reconcileSeatEligibility(entry);
    expect(entry.seat_eligibility).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/*  repairNextWorkerNumbers                                            */
/* ------------------------------------------------------------------ */

describe("repairNextWorkerNumbers", () => {
  it("repairs from existing worker ids when next_worker_number is empty", () => {
    const entry = baseEntry({
      key: "proj",
      workers: [
        baseWorker({ id: "proj-codex", harness: "codex" }),
        baseWorker({ id: "proj-codex3", harness: "codex" }),
      ],
      next_worker_number: {},
    });
    repairNextWorkerNumbers(entry);
    expect(entry.next_worker_number).toBe(4);
  });

  it("bumps existing stored value if workers exceed it", () => {
    const entry = baseEntry({
      key: "proj",
      workers: [baseWorker({ id: "proj-codex5", harness: "codex" })],
      next_worker_number: 3,
    });
    repairNextWorkerNumbers(entry);
    expect(entry.next_worker_number).toBe(6);
  });

  it("returns false when nothing changed", () => {
    const entry = baseEntry({
      key: "proj",
      workers: [baseWorker({ id: "proj-claude", harness: "claude" })],
      next_worker_number: 2,
    });
    const changed = repairNextWorkerNumbers(entry);
    expect(changed).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/*  inheritGlobalFleetPrefs                                            */
/* ------------------------------------------------------------------ */

describe("inheritGlobalFleetPrefs", () => {
  it("returns first entry with explicit fleet_order", () => {
    const list: ProjectEntry[] = [
      baseEntry({ fleet_order: [], fleet_disabled: [] }),
      baseEntry({ fleet_order: ["claude", "codex"], fleet_disabled: ["codex"] }),
    ];
    expect(inheritGlobalFleetPrefs(list)).toEqual([
      ["claude", "codex"],
      ["codex"],
    ]);
  });

  it("falls back to default when no entry has fleet_order", () => {
    const list: ProjectEntry[] = [
      baseEntry({ fleet_order: [], fleet_disabled: [] }),
    ];
    expect(inheritGlobalFleetPrefs(list)).toEqual([
      ["grok", "codex", "antigravity", "claude"],
      [],
    ]);
  });
});

/* ------------------------------------------------------------------ */
/*  Unknown fields survive round-trip                                  */
/* ------------------------------------------------------------------ */

describe("unknown fields preservation", () => {
  it("extra fields on ProjectEntry survive a read-mutate-write", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    const entry = baseEntry({
      key: "proj",
      name: "Proj",
      folder: "C:\\dev\\proj",
      workers: [],
      next_worker_number: {},
      seat_eligibility: [],
    });
    (entry as Record<string, unknown>).customField = "preserved";
    (entry as Record<string, unknown>).nested = { a: 1 };

    await writeFile(registryPath, JSON.stringify([entry], null, 2), "utf8");

    const writer = new RegistryWriter(registryPath);
    await writer.rmw((list) => ({ list, result: null }));

    const raw = JSON.parse(await readFile(registryPath, "utf8")) as Record<string, unknown>[];
    expect(raw[0]!.customField).toBe("preserved");
    expect(raw[0]!.nested).toEqual({ a: 1 });

    await rm(dir, { recursive: true, force: true });
  });

  it("extra fields on WorkerSeat survive round-trip", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    const entry = baseEntry({
      key: "proj",
      name: "Proj",
      folder: "C:\\dev\\proj",
      workers: [
        {
          id: "proj-claude",
          harness: "claude",
          folder: "C:\\dev\\proj-claude",
          label: "Proj Claude",
          customTag: "keep-me",
        },
      ],
    });
    await writeFile(registryPath, JSON.stringify([entry], null, 2), "utf8");

    const writer = new RegistryWriter(registryPath);
    await writer.rmw((list) => ({ list, result: null }));

    const raw = JSON.parse(await readFile(registryPath, "utf8")) as Record<string, unknown>[];
    const workers = raw[0]!.workers as Record<string, unknown>[];
    expect(workers[0]!.customTag).toBe("keep-me");

    await rm(dir, { recursive: true, force: true });
  });

  it("retiring:false and empty model are omitted on write", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    const entry = baseEntry({
      key: "proj",
      name: "Proj",
      folder: "C:\\dev\\proj",
      workers: [{ id: "proj-claude", harness: "claude", folder: "C:\\dev\\proj-claude", label: "Proj Claude", retiring: false }],
    });
    await writeFile(registryPath, JSON.stringify([entry], null, 2), "utf8");

    const writer = new RegistryWriter(registryPath);
    await writer.rmw((list) => ({ list, result: null }));

    // Read the raw JSON to check serialization
    const rawText = await readFile(registryPath, "utf8");
    const raw = JSON.parse(rawText) as Record<string, unknown>[];
    const worker = raw[0]!.workers as Record<string, unknown>[];
    // retiring key should not appear in serialized JSON (it's false, omitted by skip logic)
    expect(worker[0]!.retiring).toBeUndefined();
    // model should not appear (undefined)
    expect(worker[0]!.model).toBeUndefined();

    await rm(dir, { recursive: true, force: true });
  });
});

/* ------------------------------------------------------------------ */
/*  RegistryWriter rmw                                                */
/* ------------------------------------------------------------------ */

describe("RegistryWriter rmw", () => {
  it("reads, applies mutate, validates, and writes atomically", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    const entry = baseEntry({
      key: "proj",
      name: "Proj",
      folder: "C:\\dev\\proj",
      workers: [],
      next_worker_number: {},
      seat_eligibility: [],
    });
    await writeFile(registryPath, JSON.stringify([entry], null, 2), "utf8");

    const writer = new RegistryWriter(registryPath);
    const result = await writer.rmw((list) => {
      list[0]!.name = "Modified";
      return { list, result: 42 };
    });

    expect(result).toBe(42);
    const raw = JSON.parse(await readFile(registryPath, "utf8")) as Record<string, unknown>[];
    expect(raw[0]!.name).toBe("Modified");

    await rm(dir, { recursive: true, force: true });
  });

  it("tmp then rename order", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    const entry = baseEntry({
      key: "proj",
      folder: "C:\\dev\\proj",
      workers: [],
      next_worker_number: {},
      seat_eligibility: [],
    });
    await writeFile(registryPath, JSON.stringify([entry], null, 2), "utf8");

    const writtenPaths: string[] = [];
    const fakeWriteFile: typeof writeFile = async (p, data, enc) => {
      writtenPaths.push(String(p));
      const { writeFile: realWriteFile } = await import("node:fs/promises");
      return realWriteFile(p, data, enc);
    };
    const fakeRename: typeof rename = async (oldPath, newPath) => {
      writtenPaths.push(`rename:${oldPath}->${newPath}`);
      const { rename: realRename } = await import("node:fs/promises");
      return realRename(oldPath, newPath);
    };

    const writer = new RegistryWriter(registryPath, {
      writeFile: fakeWriteFile,
      rename: fakeRename,
    });
    await writer.rmw((list) => ({ list, result: null }));

    expect(writtenPaths[0]).toContain(".bak");
    expect(writtenPaths[1]).toContain(".tmp");
    expect(writtenPaths[2]).toContain("rename:");

    await rm(dir, { recursive: true, force: true });
  });

  it("concurrent calls serialize", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    const entry = baseEntry({
      key: "proj",
      folder: "C:\\dev\\proj",
      workers: [],
      next_worker_number: {},
      seat_eligibility: [],
      counter: 0,
    });
    await writeFile(registryPath, JSON.stringify([entry], null, 2), "utf8");

    const writer = new RegistryWriter(registryPath);
    const run = (delta: number) =>
      writer.rmw((list) => {
        const rec = list[0]! as unknown as Record<string, unknown>;
        const current = rec.counter as number;
        rec.counter = current + delta;
        return { list, result: current + delta };
      });

    const [a, b, c] = await Promise.all([run(1), run(10), run(100)]);
    const values = [a, b, c].sort((x, y) => x - y);
    expect(values).toEqual([1, 11, 111]);

    const raw = JSON.parse(await readFile(registryPath, "utf8")) as Record<string, unknown>[];
    expect(raw[0]!.counter).toBe(111);

    await rm(dir, { recursive: true, force: true });
  });

  it("missing file errors without writing", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "nonexistent.json");

    const writer = new RegistryWriter(registryPath);
    await expect(writer.rmw((list) => ({ list, result: null }))).rejects.toThrow();

    await expect(readFile(registryPath, "utf8")).rejects.toThrow();

    await rm(dir, { recursive: true, force: true });
  });

  it("parse error errors without writing", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    await writeFile(registryPath, "not valid json {{{", "utf8");

    const writer = new RegistryWriter(registryPath);
    await expect(writer.rmw((list) => ({ list, result: null }))).rejects.toThrow();

    const raw = await readFile(registryPath, "utf8");
    expect(raw).toBe("not valid json {{{");

    await rm(dir, { recursive: true, force: true });
  });

  it("fails closed when the backup cannot be written", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    const original = JSON.stringify(
      [
        baseEntry({
          key: "proj",
          folder: "C:\\dev\\proj",
          workers: [],
          next_worker_number: 2,
        }),
      ],
      null,
      2,
    );
    await writeFile(registryPath, original, "utf8");

    const writer = new RegistryWriter(registryPath, {
      writeFile: async (p) => {
        if (String(p).endsWith(".bak")) {
          throw new Error("backup failed");
        }
        const { writeFile: realWriteFile } = await import("node:fs/promises");
        return realWriteFile(p, "", "utf8");
      },
    });
    await expect(writer.rmw((list) => ({ list, result: null }))).rejects.toThrow(
      "backup failed",
    );
    expect(await readFile(registryPath, "utf8")).toBe(original);

    await rm(dir, { recursive: true, force: true });
  });
});

/* ------------------------------------------------------------------ */
/*  Unique seat numbers                                                */
/* ------------------------------------------------------------------ */

describe("unique seat numbers", () => {
  function liveMeridianEntry(): ProjectEntry {
    return {
      key: "meridian",
      name: "Meridian",
      folder: "C:\\Projects\\Meridian",
      created_at: "2026-01-01T00:00:00Z",
      last_active_at: "2026-01-01T00:00:00Z",
      layout: "nested",
      next_worker_number: 7,
      workers: [
        {
          id: "meridian-codex",
          harness: "codex",
          folder: "C:\\Projects\\Meridian\\codex",
          label: "Worker 1 (was Meridian Codex)",
          number: 1,
          provenance: "adopted",
        },
        {
          id: "meridian-grok",
          harness: "grok",
          folder: "C:\\Projects\\Meridian\\grok",
          label: "Worker 1 (was Meridian Grok)",
          number: 1,
          provenance: "adopted",
        },
        {
          id: "meridian-antigravity",
          harness: "antigravity",
          folder: "C:\\Projects\\Meridian\\antigravity",
          label: "Worker 1 (was Meridian Antigravity)",
          number: 1,
          provenance: "adopted",
        },
        {
          id: "meridian-claude",
          harness: "claude",
          folder: "C:\\Projects\\Meridian\\claude",
          label: "Worker 1 (was Meridian Claude)",
          number: 1,
          provenance: "adopted",
        },
        {
          id: "meridian-opencode",
          harness: "opencode",
          folder: "C:\\Projects\\Meridian\\opencode",
          label: "Worker 1 (was Meridian Opencode)",
          number: 1,
          provenance: "adopted",
        },
        {
          id: "meridian-opencode2",
          harness: "opencode",
          folder: "C:\\Projects\\Meridian\\opencode2",
          label: "Worker 2 (was Meridian Opencode 2)",
          number: 2,
          provenance: "adopted",
        },
        {
          id: "meridian-opencode3",
          harness: "opencode",
          folder: "C:\\Projects\\Meridian\\opencode3",
          label: "Worker 3 (was Meridian Opencode 3)",
          number: 3,
          provenance: "adopted",
        },
        {
          id: "meridian-w5",
          harness: "w",
          folder: "C:\\Projects\\Meridian\\w5",
          label: "Worker 5",
          number: 5,
          provenance: "ui",
        },
        {
          id: "meridian-w6",
          harness: "w",
          folder: "C:\\Projects\\Meridian\\w6",
          label: "Worker 6",
          number: 6,
          provenance: "ui",
        },
      ],
    };
  }

  async function load(registryPath: string): Promise<ProjectEntry> {
    const raw = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
    return raw[0]!;
  }

  it("assigns distinct numbers to the live harness-named collision shape", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    const original = liveMeridianEntry();
    const idsBefore = original.workers.map((w) => w.id);
    const foldersBefore = original.workers.map((w) => w.folder);
    await writeFile(registryPath, JSON.stringify([original], null, 2), "utf8");

    const writer = new RegistryWriter(registryPath);
    await writer.rmw((list) => ({ list, result: null }));
    const first = await load(registryPath);

    const numbers = first.workers.map((w) => w.number);
    expect(numbers).toEqual([1, 7, 8, 9, 10, 2, 3, 5, 6]);
    expect(new Set(numbers).size).toBe(9);
    expect(new Set(first.workers.map((w) => w.label)).size).toBe(9);
    expect(first.workers.map((w) => w.id)).toEqual(idsBefore);
    expect(first.workers.map((w) => w.folder)).toEqual(foldersBefore);
    expect(first.next_worker_number).toBe(11);
    expect(first.next_worker_number).toBeGreaterThanOrEqual(11);
    expect(numbers).not.toContain(4);

    const byId = new Map(first.workers.map((w) => [w.id, w]));
    expect(byId.get("meridian-codex")!.label).toBe("Worker 1");
    expect(byId.get("meridian-grok")!.label).toBe("Worker 7");
    expect(byId.get("meridian-antigravity")!.label).toBe("Worker 8");
    expect(byId.get("meridian-claude")!.label).toBe("Worker 9");
    expect(byId.get("meridian-opencode")!.label).toBe("Worker 10");
    expect(byId.get("meridian-opencode2")!.label).toBe("Worker 2");
    expect(byId.get("meridian-opencode3")!.label).toBe("Worker 3");
    expect(byId.get("meridian-w5")!.label).toBe("Worker 5");
    expect(byId.get("meridian-w6")!.label).toBe("Worker 6");
    expect(byId.get("meridian-w5")!.harness).toBeUndefined();
    expect(byId.get("meridian-w6")!.harness).toBeUndefined();
    expect(byId.get("meridian-codex")!.harness).toBe("codex");

    await writer.rmw((list) => ({ list, result: null }));
    const second = await load(registryPath);
    expect(second.workers.map((w) => w.number)).toEqual(numbers);
    expect(second.workers.map((w) => w.label)).toEqual(
      first.workers.map((w) => w.label),
    );
    expect(second.next_worker_number).toBe(11);
    expect(second.workers.map((w) => w.id)).toEqual(idsBefore);
    expect(second.workers.map((w) => w.folder)).toEqual(foldersBefore);
    expect(second.workers.map((w) => w.harness)).toEqual(
      first.workers.map((w) => w.harness),
    );

    await rm(dir, { recursive: true, force: true });
  });

  it("leaves a project with already-correct numbers completely untouched", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    const original: ProjectEntry = {
      key: "proj",
      name: "Proj",
      folder: "C:\\dev\\proj",
      created_at: "2026-01-01T00:00:00Z",
      last_active_at: "2026-01-01T00:00:00Z",
      layout: "sibling",
      next_worker_number: 4,
      workers: [
        {
          id: "proj-codex",
          harness: "codex",
          folder: "C:\\dev\\proj-codex",
          label: "Worker 1 (was Proj Codex)",
          number: 1,
          provenance: "adopted",
        },
        {
          id: "proj-w2",
          folder: "C:\\dev\\proj-w2",
          label: "Worker 2",
          number: 2,
          provenance: "ui",
        },
        {
          id: "proj-claude",
          harness: "claude",
          folder: "C:\\dev\\proj-claude",
          label: "Worker 3 (was Proj Claude)",
          number: 3,
          provenance: "adopted",
        },
      ],
    };
    await writeFile(registryPath, JSON.stringify([original], null, 2), "utf8");

    const writer = new RegistryWriter(registryPath);
    await writer.rmw((list) => ({ list, result: null }));
    const after = await load(registryPath);

    expect(after.workers.map((w) => w.number)).toEqual([1, 2, 3]);
    expect(after.workers.map((w) => w.label)).toEqual([
      "Worker 1",
      "Worker 2",
      "Worker 3",
    ]);
    expect(after.workers.map((w) => w.id)).toEqual([
      "proj-codex",
      "proj-w2",
      "proj-claude",
    ]);
    expect(after.workers.map((w) => w.folder)).toEqual([
      "C:\\dev\\proj-codex",
      "C:\\dev\\proj-w2",
      "C:\\dev\\proj-claude",
    ]);
    expect(after.workers[0]!.harness).toBe("codex");
    expect(after.workers[1]!.harness).toBeUndefined();
    expect(after.workers[2]!.harness).toBe("claude");
    expect(after.next_worker_number).toBe(4);

    await rm(dir, { recursive: true, force: true });
  });

  it("never decreases next_worker_number and never reuses a number below the counter", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    await writeFile(
      registryPath,
      JSON.stringify(
        [
          {
            key: "proj",
            name: "Proj",
            folder: "C:\\dev\\proj",
            created_at: "2026-01-01T00:00:00Z",
            last_active_at: "2026-01-01T00:00:00Z",
            layout: "sibling",
            next_worker_number: 20,
            workers: [
              {
                id: "proj-codex",
                harness: "codex",
                folder: "C:\\dev\\proj-codex",
                label: "Worker 1 (was Proj Codex)",
                number: 1,
                provenance: "adopted",
              },
              {
                id: "proj-grok",
                harness: "grok",
                folder: "C:\\dev\\proj-grok",
                label: "Worker 1 (was Proj Grok)",
                number: 1,
                provenance: "adopted",
              },
            ],
          },
        ],
        null,
        2,
      ),
      "utf8",
    );

    const writer = new RegistryWriter(registryPath);
    await writer.rmw((list) => ({ list, result: null }));
    const after = await load(registryPath);
    expect(after.workers.map((w) => w.number)).toEqual([1, 20]);
    expect(after.next_worker_number).toBe(21);
    expect(after.next_worker_number).toBeGreaterThanOrEqual(20);
    expect(after.workers.map((w) => w.number)).not.toContain(2);

    await rm(dir, { recursive: true, force: true });
  });

  /* ------------------------------------------------------------------ */
  /*  Migrations run for EVERY entry (86akh4e7n)                        */
  /* ------------------------------------------------------------------ */

  function collidingProject(key: string): ProjectEntry {
    return {
      key,
      name: key,
      folder: `C:\\Projects\\${key}`,
      created_at: "2026-01-01T00:00:00Z",
      last_active_at: "2026-01-01T00:00:00Z",
      layout: "sibling",
      next_worker_number: 7,
      workers: [
        {
          id: `${key}-claude`,
          harness: "claude",
          folder: `C:\\Projects\\${key}\\claude`,
          label: `Worker 1 (was ${key} Claude)`,
          number: 1,
          provenance: "adopted",
        },
        {
          id: `${key}-grok`,
          harness: "grok",
          folder: `C:\\Projects\\${key}\\grok`,
          label: `Worker 1 (was ${key} Grok)`,
          number: 1,
          provenance: "adopted",
        },
      ],
    };
  }

  function liveRegistryEntries(): ProjectEntry[] {
    return [
      collidingProject("home-base"),
      collidingProject("atlas"),
      collidingProject("cs-console"),
      collidingProject("relay"),
      collidingProject("sampleapp"),
      liveMeridianEntry(),
    ];
  }

  it("migrates a LATE entry even when an EARLIER entry already changed", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    await writeFile(
      registryPath,
      JSON.stringify([collidingProject("early"), collidingProject("late")], null, 2),
      "utf8",
    );

    const writer = new RegistryWriter(registryPath);
    await writer.rmw((list) => ({ list, result: null }));
    const after = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];

    // The EARLY entry (index 0) was always visited.
    expect(after[0]!.workers.map((w) => w.number)).toEqual([1, 7]);

    // The LATE entry (index 1) needs the same repair. `||=` stopped calling
    // applyLoadMigrations after "early" changed, leaving both seats at 1.
    expect(after[1]!.workers.map((w) => w.number)).toEqual([1, 7]);
    expect(after[1]!.next_worker_number).toBe(8);
    expect(after[1]!.workers.map((w) => w.label)).toEqual([
      "Worker 1",
      "Worker 7",
    ]);

    await rm(dir, { recursive: true, force: true });
  });

  it("migrates Meridian (last of six live projects) to nine distinct numbers", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    await writeFile(
      registryPath,
      JSON.stringify(liveRegistryEntries(), null, 2),
      "utf8",
    );

    const writer = new RegistryWriter(registryPath);
    await writer.rmw((list) => ({ list, result: null }));
    const after = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
    expect(after).toHaveLength(6);

    const meridian = after[5]!;
    const numbers = meridian.workers.map((w) => w.number);
    expect(numbers).toEqual([1, 7, 8, 9, 10, 2, 3, 5, 6]);
    expect(new Set(numbers).size).toBe(9);
    expect(meridian.next_worker_number).toBe(11);
    expect(meridian.workers.every((w) => w.provenance !== undefined)).toBe(true);

    // Every earlier entry was migrated too — not just the first one.
    for (const entry of after.slice(0, 5)) {
      const nums = entry.workers.map((w) => w.number);
      expect(new Set(nums).size).toBe(nums.length);
    }

    await rm(dir, { recursive: true, force: true });
  });

  it("is idempotent across the six-project registry (second run changes nothing)", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    await writeFile(
      registryPath,
      JSON.stringify(liveRegistryEntries(), null, 2),
      "utf8",
    );

    const writer = new RegistryWriter(registryPath);
    await writer.rmw((list) => ({ list, result: null }));
    const first = await readFile(registryPath, "utf8");
    await writer.rmw((list) => ({ list, result: null }));
    const second = await readFile(registryPath, "utf8");
    expect(second).toBe(first);

    await rm(dir, { recursive: true, force: true });
  });

  it("leaves a registry where no project needs migration byte-identical", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    const clean = (key: string): ProjectEntry => ({
      key,
      name: key,
      folder: `C:\\Projects\\${key}`,
      created_at: "2026-01-01T00:00:00Z",
      last_active_at: "2026-01-01T00:00:00Z",
      layout: "sibling",
      workers: [
        {
          id: `${key}-claude`,
          folder: `C:\\Projects\\${key}\\claude`,
          label: "Worker 1",
          harness: "claude",
          number: 1,
          provenance: "adopted",
        },
        {
          id: `${key}-grok`,
          folder: `C:\\Projects\\${key}\\grok`,
          label: "Worker 2",
          harness: "grok",
          number: 2,
          provenance: "adopted",
        },
      ],
      next_worker_number: 3,
    });
    const original = JSON.stringify([clean("alpha"), clean("beta")], null, 2);
    await writeFile(registryPath, original, "utf8");

    const writer = new RegistryWriter(registryPath);
    await writer.rmw((list) => ({ list, result: null }));

    expect(await readFile(registryPath, "utf8")).toBe(original);

    await rm(dir, { recursive: true, force: true });
  });
});

/* ------------------------------------------------------------------ */
/*  86aknm385 — persisted Grok 4.6 seats migrate to Grok 4.7            */
/*                                                                     */
/*  Worker 10's exact persisted shape: lastProfileId grok plus a stale  */
/*  model grok-4.6. The row must migrate to grok-4.7 on write and stay  */
/*  migrated across reload; unrelated models keep fail-safe behavior.   */
/* ------------------------------------------------------------------ */

describe("86aknm385: persisted Grok 4.6 worker seats migrate to Grok 4.7", () => {
  function grokEntry(worker: WorkerSeat): ProjectEntry[] {
    return [
      baseEntry({
        key: "meridian",
        name: "Meridian",
        folder: "C:\\Projects\\Meridian",
        workers: [worker],
        next_worker_number: 11,
        seat_eligibility: [{ id: worker.id }],
      }),
    ];
  }

  it.each(["", " \t", undefined])("defaults an existing Antigravity registry model of %j on write", async (model) => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    try {
      await writeFile(registryPath, JSON.stringify(grokEntry({
        id: "meridian-w10",
        harness: "antigravity",
        folder: "C:\\Projects\\Meridian\\w10",
        label: "Worker 10",
        number: 10,
        provenance: "adopted",
        ...(model !== undefined ? { model } : {}),
      })), "utf8");
      const writer = new RegistryWriter(registryPath);
      await writer.rmw((list) => ({ list, result: null }));
      const raw = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
      expect(raw[0]!.workers[0]?.model).toBe(ANTIGRAVITY_MODEL);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rmw migrates a grok-harness seat carrying grok-4.6 and keeps it migrated after reload", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    await writeFile(
      registryPath,
      JSON.stringify(
        grokEntry({
          id: "meridian-w10",
          harness: "grok",
          folder: "C:\\Projects\\Meridian\\w10",
          label: "Worker 10",
          number: 10,
          provenance: "adopted",
          lastProfileId: "grok",
          model: "grok-4.6",
        }),
        null,
        2,
      ),
      "utf8",
    );

    await new RegistryWriter(registryPath).rmw((list) => ({ list, result: null }));

    const raw = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
    expect(raw[0]!.workers[0]).toMatchObject({ id: "meridian-w10", model: "grok-4.7" });
    expect(await readFile(registryPath, "utf8")).not.toContain("grok-4.6");

    // Reload proof: a second pass over the migrated file changes nothing.
    const before = await readFile(registryPath, "utf8");
    await new RegistryWriter(registryPath).rmw((list) => ({ list, result: null }));
    expect(await readFile(registryPath, "utf8")).toBe(before);

    await rm(dir, { recursive: true, force: true });
  });

  /* S0-G (UI-6): every harness's legacy ids migrate on write, not only Grok and Antigravity. */
  it.each([
    ["codex", "gpt-5.6-terra-900k", "gpt-5.6-sol-900k"],
    ["codex", "gpt-5.4-900k", "gpt-6-astra-900k"],
    ["claude", "claude-fable-5-1", "claude-fable-5-2"],
    ["antigravity", "gemini-3.7-flash-high", "gemini-4-hydrogen-high"],
  ])("rmw migrates a %s seat carrying %s to %s", async (harness, legacy, current) => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    await writeFile(
      registryPath,
      JSON.stringify(
        grokEntry({
          id: "meridian-w10",
          harness,
          folder: "C:\\Projects\\Meridian\\w10",
          label: "Worker 10",
          number: 10,
          provenance: "adopted",
          model: legacy,
        }),
        null,
        2,
      ),
      "utf8",
    );

    await new RegistryWriter(registryPath).rmw((list) => ({ list, result: null }));

    const raw = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
    expect(raw[0]!.workers[0]).toMatchObject({ id: "meridian-w10", harness, model: current });

    await rm(dir, { recursive: true, force: true });
  });

  it("rmw migrates a generic slot seat seeded by the grok profile", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    await writeFile(
      registryPath,
      JSON.stringify(
        grokEntry({
          id: "meridian-w10",
          folder: "C:\\Projects\\Meridian\\w10",
          label: "Worker 10",
          number: 10,
          provenance: "adopted",
          lastProfileId: "grok",
          model: "grok-4.6",
        }),
        null,
        2,
      ),
      "utf8",
    );

    await new RegistryWriter(registryPath).rmw((list) => ({ list, result: null }));

    const raw = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
    expect(raw[0]!.workers[0]).toMatchObject({ id: "meridian-w10", model: "grok-4.7" });

    await rm(dir, { recursive: true, force: true });
  });

  it("setWorkerLastProfile never writes a stale grok-4.6 identity model", async () => {
    const entry = baseEntry({
      key: "meridian",
      workers: [
        baseWorker({
          id: "meridian-w10",
          harness: "grok",
          folder: "C:\\Projects\\Meridian\\w10",
          label: "Worker 10",
          model: "grok-4.6",
        }),
      ],
    });
    const updated = setWorkerLastProfile(entry, "meridian-w10", "grok", {
      harness: "grok",
      model: "grok-4.6",
    });
    expect(updated).toMatchObject({ lastProfileId: "grok", model: "grok-4.7" });
  });

  it("leaves unrelated models and mismatched harnesses on the fail-safe path", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    const entry = baseEntry({
      key: "meridian",
      name: "Meridian",
      folder: "C:\\Projects\\Meridian",
      workers: [
        {
          id: "meridian-w3",
          harness: "opencode",
          folder: "C:\\Projects\\Meridian\\w3",
          label: "Worker 3",
          number: 3,
          provenance: "adopted",
          lastProfileId: "opencode",
          model: "openrouter/nvidia/nemotron-3.5-lightning:free",
        },
        {
          id: "meridian-w7",
          harness: "claude",
          folder: "C:\\Projects\\Meridian\\w7",
          label: "Worker 7",
          number: 7,
          provenance: "adopted",
          model: "opus[1m]",
        },
      ],
      next_worker_number: 11,
      seat_eligibility: [{ id: "meridian-w3" }, { id: "meridian-w7" }],
    });
    await writeFile(registryPath, JSON.stringify([entry], null, 2), "utf8");

    await new RegistryWriter(registryPath).rmw((list) => ({ list, result: null }));

    const raw = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
    expect(raw[0]!.workers.find((w) => w.id === "meridian-w3")!.model).toBe(
      "openrouter/nvidia/nemotron-3.5-lightning:free",
    );
    expect(raw[0]!.workers.find((w) => w.id === "meridian-w7")!.model).toBe("opus[1m]");

    await rm(dir, { recursive: true, force: true });
  });
});

describe("persisted Gemini 3.8 Flash Antigravity seats migrate to Gemini 4 Hydrogen", () => {
  it("rmw migrates an antigravity seat and leaves other harnesses alone", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    const seat = (id: string, harness: string, number: number): WorkerSeat => ({
      id,
      harness,
      folder: `C:\Projects\Meridian\w${number}`,
      label: `Worker ${number}`,
      number,
      provenance: "adopted",
      lastProfileId: harness,
      model: "gemini-3.8-flash-high",
    });
    await writeFile(
      registryPath,
      JSON.stringify(
        [
          baseEntry({
            key: "meridian",
            name: "Meridian",
            folder: "C:\Projects\Meridian",
            workers: [seat("meridian-w7", "antigravity", 7), seat("meridian-w8", "claude", 8)],
            next_worker_number: 9,
            seat_eligibility: [{ id: "meridian-w7" }, { id: "meridian-w8" }],
          }),
        ],
        null,
        2,
      ),
      "utf8",
    );

    await new RegistryWriter(registryPath).rmw((list) => ({ list, result: null }));

    const raw = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
    expect(raw[0]!.workers[0]).toMatchObject({ id: "meridian-w7", model: "gemini-4-hydrogen-high" });
    expect(raw[0]!.workers[1]).toMatchObject({ id: "meridian-w8", model: "gemini-3.8-flash-high" });

    await rm(dir, { recursive: true, force: true });
  });
});
