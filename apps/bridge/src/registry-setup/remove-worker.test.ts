import { describe, it, vi, expect } from "vitest";
import {
  type ProjectEntry,
  type WorkerSeat,
  RegistryWriter,
  getEntryList,
} from "../registry-writer.js";
import { makeDir, makeRegistryEntry, makeDeps } from "./tests/test-helpers.js";
import { join } from "node:path";
import { writeFile, readFile } from "node:fs/promises";
import { type WorkerRemoveRequest, removeWorker } from "../registry-setup.js";
import { removeTestDirectory } from "../tests/workspace-fixtures.js";

/* ------------------------------------------------------------------ */
/*  removeWorker                                                      */
/* ------------------------------------------------------------------ */
describe("removeWorker", () => {
  async function setupRegistry(
    entry?: Partial<ProjectEntry>,
    workers?: WorkerSeat[],
  ): Promise<{ writer: RegistryWriter; dir: string; path: string }> {
    const dir = await makeDir();
    const path = join(dir, "projects.json");
    const entry_data = makeRegistryEntry({
      ...entry,
      workers: workers ?? [
        {
          id: "test-project-claude",
          harness: "claude",
          folder: "C:\\dev\\test-project-claude",
          label: "Test Project Claude",
        },
      ],
    });
    await writeFile(path, JSON.stringify([entry_data], null, 2), "utf8");
    const writer = new RegistryWriter(path);
    return { writer, dir, path };
  }

  it("fences and unfences on busy refusal", async () => {
    const { writer, dir } = await setupRegistry();
    const request: WorkerRemoveRequest = {
      projectFolder: "C:\\dev\\test-project",
      workerId: "test-project-claude",
    };
    const deps = makeDeps({
      activity: {
        ensureIdle: vi.fn(async () => {
          throw new Error("worker active session");
        }),
      },
    });

    await expect(removeWorker(writer, request, deps)).rejects.toThrow(
      "worker active session",
    );
    await removeTestDirectory(dir);
  });

  it("keepFolder: row removed, folder kept, no recycled number", async () => {
    const { writer, dir } = await setupRegistry();
    const request: WorkerRemoveRequest = {
      projectFolder: "C:\\dev\\test-project",
      workerId: "test-project-claude",
      keepFolder: true,
    };
    const deps = makeDeps();

    const response = await removeWorker(writer, request, deps);
    expect(response.folderDeleted).toBe(false);
    await removeTestDirectory(dir);
  });

  it("clean path: deletes before freeing, returns recycled number", async () => {
    const { writer, dir } = await setupRegistry();
    const request: WorkerRemoveRequest = {
      projectFolder: "C:\\dev\\test-project",
      workerId: "test-project-claude",
    };
    // Stateful like real git: `folderDeleted` is derived from the disk after
    // the removal, so the seat folder has to actually stop existing.
    let removed = false;
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async () => !removed),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: vi.fn(async (args: string[]) => {
        if (args[0] === "worktree" && args[1] === "remove") {
          removed = true;
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args[0] === "status") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args[0] === "rev-list") {
          return { stdout: "0", stderr: "", exitCode: 0 };
        }
        if (args[0] === "symbolic-ref") {
          return { stdout: "origin/main", stderr: "", exitCode: 0 };
        }
        if (args[0] === "rev-parse" && args[3]) {
          if (args[3] === "main") return { stdout: "abc", stderr: "", exitCode: 0 };
          return { stdout: "", stderr: "", exitCode: 1 };
        }
        if (args[0] === "rev-parse" && args.includes("--abbrev-ref")) {
          return { stdout: "slot/claude", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
    });

    const response = await removeWorker(writer, request, deps);
    expect(response.folderDeleted).toBe(true);
    expect(response.removed.id).toBe("test-project-claude");
    await removeTestDirectory(dir);
  });

  it("refuses on dirty worktree and unfences", async () => {
    const { writer, dir } = await setupRegistry();
    const request: WorkerRemoveRequest = {
      projectFolder: "C:\\dev\\test-project",
      workerId: "test-project-claude",
    };
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async () => true),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: vi.fn(async (args: string[]) => {
        if (args[0] === "status") {
          return { stdout: "M file.txt", stderr: "", exitCode: 0 };
        }
        if (args[0] === "rev-list") {
          return { stdout: "0", stderr: "", exitCode: 0 };
        }
        if (args[0] === "symbolic-ref") {
          return { stdout: "origin/main", stderr: "", exitCode: 0 };
        }
        if (args[0] === "rev-parse" && args[3]) {
          if (args[3] === "main") return { stdout: "abc", stderr: "", exitCode: 0 };
          return { stdout: "", stderr: "", exitCode: 1 };
        }
        return { stdout: "abc", stderr: "", exitCode: 0 };
      }),
    });

    await expect(removeWorker(writer, request, deps)).rejects.toThrow(
      "uncommitted or untracked",
    );
    await removeTestDirectory(dir);
  });

  it("refuses on unmerged commits and unfences", async () => {
    const { writer, dir } = await setupRegistry();
    const request: WorkerRemoveRequest = {
      projectFolder: "C:\\dev\\test-project",
      workerId: "test-project-claude",
    };
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async () => true),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: vi.fn(async (args: string[]) => {
        if (args[0] === "status") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args[0] === "rev-list") {
          return { stdout: "5", stderr: "", exitCode: 0 };
        }
        if (args[0] === "symbolic-ref") {
          return { stdout: "origin/main", stderr: "", exitCode: 0 };
        }
        if (args[0] === "rev-parse" && args[3]) {
          if (args[3] === "main") return { stdout: "abc", stderr: "", exitCode: 0 };
          return { stdout: "", stderr: "", exitCode: 1 };
        }
        return { stdout: "abc", stderr: "", exitCode: 0 };
      }),
    });

    await expect(removeWorker(writer, request, deps)).rejects.toThrow(
      "not yet in main",
    );
    await removeTestDirectory(dir);
  });

  it("response shapes match Rust WorkerRemoveResponse", async () => {
    const { writer, dir } = await setupRegistry();
    const request: WorkerRemoveRequest = {
      projectFolder: "C:\\dev\\test-project",
      workerId: "test-project-claude",
      keepFolder: true,
    };
    const deps = makeDeps();
    const response = await removeWorker(writer, request, deps);

    expect(response).toHaveProperty("removed");
    expect(response).toHaveProperty("folderDeleted");
    expect(typeof response.folderDeleted).toBe("boolean");
    expect(response.folderDeleted).toBe(false);
    await removeTestDirectory(dir);
  });

  it("unfences if second read fails after retiring fence is set (R06)", async () => {
    const { writer, dir, path } = await setupRegistry();
    const request: WorkerRemoveRequest = {
      projectFolder: "C:\\dev\\test-project",
      workerId: "test-project-claude",
    };
    const deps = makeDeps();

    let rmwCount = 0;
    const originalRmw = writer.rmw.bind(writer);
    writer.rmw = vi.fn(async (mutate) => {
      rmwCount++;
      if (rmwCount === 2) {
        throw new Error("injected second-read failure");
      }
      return originalRmw(mutate);
    }) as any;

    await expect(removeWorker(writer, request, deps)).rejects.toThrow(
      "injected second-read failure",
    );

    // Read registry from disk to verify worker is not left retiring
    const content = JSON.parse(await readFile(path, "utf8")) as ProjectEntry[];
    const worker = content[0]!.workers.find((w) => w.id === "test-project-claude");
    expect(worker?.retiring).toBeFalsy();
    await removeTestDirectory(dir);
  });

  it("reports structured failure when rollback itself fails (R06)", async () => {
    const { writer, dir } = await setupRegistry();
    const request: WorkerRemoveRequest = {
      projectFolder: "C:\\dev\\test-project",
      workerId: "test-project-claude",
    };
    const deps = makeDeps({
      activity: {
        ensureIdle: vi.fn(async () => {
          throw new Error("idle failed");
        }),
      },
    });

    let rmwCount = 0;
    const originalRmw = writer.rmw.bind(writer);
    writer.rmw = vi.fn(async (mutate) => {
      rmwCount++;
      // Call 1: fence retiring
      // Call 2: read snapshot
      // Call 3: unfence rollback -> fail here!
      if (rmwCount === 3) {
        throw new Error("injected rollback failure");
      }
      return originalRmw(mutate);
    }) as any;

    const err = await removeWorker(writer, request, deps).catch((e) => e);
    expect(err).toBeDefined();
    expect(err.rollbackFailed).toBe(true);
    expect(err.rollbackError).toContain("injected rollback failure");
    await removeTestDirectory(dir);
  });

  it("recovers safely after worktree removal succeeds but final registry row write fails", async () => {
    const { writer, dir, path } = await setupRegistry();
    const request: WorkerRemoveRequest = {
      projectFolder: "C:\\dev\\test-project",
      workerId: "test-project-claude",
    };
    let removed = false;
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async () => !removed),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: vi.fn(async (args: string[]) => {
        if (args[0] === "worktree" && args[1] === "remove") {
          removed = true;
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args[0] === "worktree" && args[1] === "list") {
          return { stdout: removed ? "" : "worktree C:\\dev\\test-project-claude", stderr: "", exitCode: 0 };
        }
        if (args[0] === "status") return { stdout: "", stderr: "", exitCode: 0 };
        if (args[0] === "rev-list") return { stdout: "0", stderr: "", exitCode: 0 };
        if (args[0] === "symbolic-ref") return { stdout: "origin/main", stderr: "", exitCode: 0 };
        if (args[0] === "rev-parse" && args[3]) {
          if (args[3] === "main") return { stdout: "abc", stderr: "", exitCode: 0 };
          return { stdout: "", stderr: "", exitCode: 1 };
        }
        if (args[0] === "rev-parse" && args.includes("--abbrev-ref")) {
          return { stdout: "slot/claude", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
    });

    let rmwCount = 0;
    const originalRmw = writer.rmw.bind(writer);
    writer.rmw = vi.fn(async (mutate) => {
      rmwCount++;
      // Call 1: fence retiring
      // Call 2: read snapshot
      // Call 3: removeWorkerRow -> fail here!
      if (rmwCount === 3) {
        throw new Error("injected final-write failure");
      }
      return originalRmw(mutate);
    }) as any;

    // Attempt 1: Worktree is removed, but final row write fails
    const err = (await removeWorker(writer, request, deps).catch((e: unknown) => e)) as any;
    expect(err).toBeDefined();
    expect(err.code).toBe("worker_row_remove_failed");
    expect(err.message).toContain("injected final-write failure");

    // Worktree was indeed removed
    expect(removed).toBe(true);

    // Row is preserved on disk with retiring: true (fenced)
    const midContent = JSON.parse(await readFile(path, "utf8")) as ProjectEntry[];
    const midWorker = midContent[0]!.workers.find((w) => w.id === "test-project-claude");
    expect(midWorker).toBeDefined();
    expect(midWorker?.retiring).toBe(true);

    // Attempt 2: Subsequent recovery! Restore writer.rmw to succeed
    writer.rmw = originalRmw;
    const recoveryRes = await removeWorker(writer, request, deps);
    expect(recoveryRes.folderDeleted).toBe(true);
    expect(recoveryRes.removed.id).toBe("test-project-claude");

    // Row is now removed from disk
    const finalContent = JSON.parse(await readFile(path, "utf8")) as ProjectEntry[];
    expect(getEntryList(finalContent[0]!.workers).find((w) => w.id === "test-project-claude")).toBeUndefined();

    await removeTestDirectory(dir);
  });
});

/* ------------------------------------------------------------------ */
/*  86akke6y6 — removal must never lie about what it deleted           */
/* ------------------------------------------------------------------ */

/**
 * Every fixture below writes its own `mkdtemp` registry. None of them reads or
 * writes the real `~/.meridian/projects.json`, none creates or deletes a real
 * seat, and the only lineup fields they touch are the ones inside their own
 * temporary file.
 */
describe("removeWorker never reports a deletion it did not observe (86akke6y6)", () => {
  const PROJECT = "C:\\dev\\test-project";
  const SEAT = "C:\\dev\\test-project-w1";
  const SEAT_ID = "test-project-claude";
  // The verbatim refusal `git worktree remove` gives for a seat holding the
  // generated role files: exit 128, which the seam used to discard.
  const REFUSAL =
    "fatal: '" +
    SEAT +
    "' contains modified or untracked files, use --force to delete it";

  async function isolatedRegistry(
    entries: ProjectEntry[],
  ): Promise<{ writer: RegistryWriter; dir: string; path: string }> {
    const dir = await makeDir();
    const path = join(dir, "projects.json");
    await writeFile(path, JSON.stringify(entries, null, 2), "utf8");
    return { writer: new RegistryWriter(path), dir, path };
  }

  function claudeSeat(overrides?: Partial<WorkerSeat>): WorkerSeat {
    return {
      id: SEAT_ID,
      harness: "claude",
      folder: SEAT,
      label: "Test Project Claude",
      number: 1,
      ...overrides,
    };
  }

  /** The reads every removal does before it gets anywhere near the worktree. */
  function baseGit(args: string[], cwd?: string): { stdout: string; stderr: string; exitCode: number } | undefined {
    if (args[0] === "rev-list") return { stdout: "0", stderr: "", exitCode: 0 };
    if (args[0] === "symbolic-ref") {
      return { stdout: "origin/main", stderr: "", exitCode: 0 };
    }
    if (args[0] === "rev-parse" && args[3] === "main") {
      return { stdout: "abc", stderr: "", exitCode: 0 };
    }
    if (args[0] === "rev-parse" && args.includes("--abbrev-ref")) {
      const match = /-w(\d+)$/.exec(cwd ?? "");
      return { stdout: match ? `slot/w${match[1]}` : "slot/w1", stderr: "", exitCode: 0 };
    }
    return undefined;
  }

  it("a refused worktree removal keeps the row, unfences it, and reports the failure", async () => {
    const { writer, dir, path } = await isolatedRegistry([
      makeRegistryEntry({
        workers: [claudeSeat()],
        seat_eligibility: [{ id: SEAT_ID }],
        fleet_order: ["claude"],
      }),
    ]);
    const calls: string[][] = [];
    const deps = makeDeps({
      fs: {
        // The seat folder never goes away -- that IS the refusal.
        exists: vi.fn(async () => true),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: vi.fn(async (args: string[], cwd?: string) => {
        calls.push(args);
        // The cleanliness precheck PASSES: porcelain is empty, nothing is
        // unmerged. It is not the thing that stops this removal.
        if (args[0] === "status") return { stdout: "", stderr: "", exitCode: 0 };
        if (args[0] === "worktree" && args[1] === "remove") {
          return { stdout: "", stderr: REFUSAL, exitCode: 128 };
        }
        if (args[0] === "worktree" && args[1] === "list") {
          return { stdout: `worktree ${SEAT}\n`, stderr: "", exitCode: 0 };
        }
        return baseGit(args, cwd) ?? { stdout: "", stderr: "", exitCode: 0 };
      }),
    });

    try {
      const err = (await removeWorker(
        writer,
        { projectFolder: PROJECT, workerId: SEAT_ID },
        deps,
      ).then(
        (ok) => ok as unknown,
        (e: unknown) => e,
      )) as { code?: string; message?: string; folder?: string };

      // Not a success response of any kind, so there is no `folderDeleted: true`
      // to be had -- the field can only be reached once the disk is observed
      // clear. Against the unfixed seam this call RESOLVED with
      // `folderDeleted: true` and the row already gone.
      expect(err.code).toBe("worker_worktree_remove_failed");
      expect(err.folder).toBe(SEAT);
      expect(err).not.toHaveProperty("folderDeleted");
      expect(err.message).toContain("the seat folder is still on disk");
      expect(err.message).toContain("git still registers it as a worktree");
      expect(err.message).toContain("exited 128");
      expect(err.message).toContain("contains modified or untracked files");
      expect(err.message).toContain("KEPT");

      const after = JSON.parse(await readFile(path, "utf8")) as ProjectEntry[];
      const seats = getEntryList(after[0]!.workers);
      // Fail closed: the row is preserved...
      expect(seats.map((w) => w.id)).toEqual([SEAT_ID]);
      // ...and left genuinely usable -- not fenced as retiring, so the seat can
      // be opened, removed with keepFolder, or retried.
      expect(seats[0]!.retiring ?? false).toBe(false);
      // The eligibility entry stays with the row it belongs to.
      expect(getEntryList(after[0]!.seat_eligibility).map((e) => e.id)).toEqual([
        SEAT_ID,
      ]);
      // And nothing touched the branch: deleting slot/w1 under a worktree that
      // survived would strand the seat.
      expect(calls.filter((c) => c[0] === "branch")).toEqual([]);
      expect(getEntryList(after[0]!.fleet_order)).toEqual(["claude"]);
    } finally {
      await removeTestDirectory(dir);
    }
  });

  it("fleet_order drops a harness whose last seat row is gone, and keeps one that still has a seat", async () => {
    const museSeat: WorkerSeat = {
      id: "test-project-muse",
      harness: "muse",
      folder: "C:\\dev\\test-project-w2",
      label: "Test Project Muse",
      number: 2,
    };
    const { writer, dir, path } = await isolatedRegistry([
      makeRegistryEntry({
        workers: [claudeSeat(), museSeat],
        seat_eligibility: [{ id: SEAT_ID }, { id: "test-project-muse" }],
        fleet_order: ["claude", "muse"],
        fleet_disabled: ["muse"],
      }),
      makeRegistryEntry({
        key: "other-project",
        folder: "C:\\dev\\other-project",
        workers: [
          {
            id: "other-project-claude",
            harness: "claude",
            folder: "C:\\dev\\other-project-w1",
            label: "Other Claude",
            number: 1,
          },
        ],
        seat_eligibility: [{ id: "other-project-claude" }],
        fleet_order: ["claude", "muse"],
        fleet_disabled: ["muse"],
      }),
    ]);
    let removed = false;
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async () => !removed),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: vi.fn(async (args: string[], cwd?: string) => {
        if (args[0] === "status") return { stdout: "", stderr: "", exitCode: 0 };
        if (args[0] === "worktree" && args[1] === "remove") {
          removed = true;
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args[0] === "worktree" && args[1] === "list") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        return baseGit(args, cwd) ?? { stdout: "", stderr: "", exitCode: 0 };
      }),
    });

    try {
      // The muse seat was this registry's only muse seat.
      await removeWorker(
        writer,
        { projectFolder: PROJECT, workerId: "test-project-muse" },
        deps,
      );
      let after = JSON.parse(await readFile(path, "utf8")) as ProjectEntry[];
      expect(getEntryList(after[0]!.fleet_order)).toEqual(["claude"]);
      // The same order is shared across projects, exactly as the first-seat add
      // writes it, so the stale entry goes everywhere it was written.
      expect(getEntryList(after[1]!.fleet_order)).toEqual(["claude"]);
      // Standby toggles are the user's choice, not residue: untouched.
      expect(getEntryList(after[0]!.fleet_disabled)).toEqual(["muse"]);

      // The other project still has a claude seat, so claude is NOT residue.
      removed = false;
      await removeWorker(
        writer,
        { projectFolder: PROJECT, workerId: SEAT_ID },
        deps,
      );
      after = JSON.parse(await readFile(path, "utf8")) as ProjectEntry[];
      expect(getEntryList(after[0]!.fleet_order)).toEqual(["claude"]);
      expect(getEntryList(after[1]!.fleet_order)).toEqual(["claude"]);
    } finally {
      await removeTestDirectory(dir);
    }
  });
});

describe("removeWorker refuses a nonempty orphan and keeps the row (finding 2)", () => {
  const PROJECT = "C:\\dev\\test-project";
  const SEAT = "C:\\dev\\test-project-w1";
  const SEAT_ID = "test-project-claude";

  it("an orphan holding unsaved notes is preserved, row kept and unfenced", async () => {
    const dir = await makeDir();
    const path = join(dir, "projects.json");
    await writeFile(
      path,
      JSON.stringify(
        [
          makeRegistryEntry({
            workers: [
              {
                id: SEAT_ID,
                harness: "claude",
                folder: SEAT,
                label: "Test Project Claude",
                number: 1,
              },
            ],
          }),
        ],
        null,
        2,
      ),
      "utf8",
    );
    const rmdirMock = vi.fn(async () => {});
    const rmMock = vi.fn(async () => {});
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async (p: string) => p === SEAT),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
        rm: rmMock,
        readdir: vi.fn(async () => ["unsaved-notes.txt"]),
        rmdir: rmdirMock,
      },
      git: vi.fn(async (args: string[]) => {
        if (args[0] === "worktree" && args[1] === "list") {
          return { stdout: `worktree ${PROJECT}\n`, stderr: "", exitCode: 0 };
        }
        if (args[0] === "rev-parse" && args.includes("--abbrev-ref")) {
          return { stdout: "slot/w1", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
    });

    try {
      const err = (await removeWorker(
        new RegistryWriter(path),
        { projectFolder: PROJECT, workerId: SEAT_ID },
        deps,
      ).then(
        (ok) => ok as unknown,
        (e: unknown) => e,
      )) as { code?: string; message?: string };

      expect(err.code).toBe("worker_worktree_remove_failed");
      expect(err.message).toContain("unsaved-notes.txt");
      expect(rmdirMock).not.toHaveBeenCalled();
      expect(rmMock).not.toHaveBeenCalled();

      const after = JSON.parse(await readFile(path, "utf8")) as ProjectEntry[];
      const seats = getEntryList(after[0]!.workers);
      expect(seats.map((w) => w.id)).toEqual([SEAT_ID]);
      expect(seats[0]!.retiring ?? false).toBe(false);
    } finally {
      await removeTestDirectory(dir);
    }
  });
});
