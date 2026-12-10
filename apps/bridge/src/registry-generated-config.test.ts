import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve as pathResolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  type ProjectEntry,
  type WorkerSeat,
  RegistryWriter,
} from "./registry-writer.js";

import {
  OPENCODE_CONFIG_FILE,
  OPENCODE_SEED_PATH,
  meridianOpencodeSeedPath,
} from "./seat-seed.js";

import {
  type WorkerSetupDeps,
  inspectGeneratedSeatResidue,
  inspectSeatCleanliness,
  restoreGeneratedSeatDirt,
  removeSeatWorktree,
  removeWorker,
} from "./registry-setup.js";

// Unique scratch roots under the OS temp dir: never a personal path that
// only exists on one machine, and mkdtemp keeps parallel runs off each other.
const createdDirs: string[] = [];

async function makeScratchDir(prefix = "worker5-test-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

const SEED_CONTENT = JSON.stringify(
  {
    schema: "https://opencode.ai/config.json",
    model: "llama.cpp/qwen3.8-27b",
  },
  null,
  2,
);

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

function makeProjectEntry(overrides?: Partial<ProjectEntry>): ProjectEntry {
  return {
    key: "deskfarm",
    name: "DeskFarm",
    folder: "C:\\Projects\\DeskFarm",
    created_at: "2026-01-01T00:00:00Z",
    last_active_at: "2026-01-01T00:00:00Z",
    layout: "sibling",
    workers: [],
    next_worker_number: {},
    seat_eligibility: [],
    ...overrides,
  };
}

function makeWorkerSeat(overrides?: Partial<WorkerSeat>): WorkerSeat {
  return {
    id: "deskfarm-w5",
    harness: "opencode",
    folder: "C:\\Projects\\DeskFarm\\w5",
    label: "DeskFarm Worker 5",
    number: 5,
    ...overrides,
  };
}

function makeGit(porcelain = "?? opencode.json\n", revList = "0") {
  return vi.fn(async (args: string[]) => {
    if (args[0] === "status") return { stdout: porcelain, stderr: "", exitCode: 0 };
    if (args[0] === "symbolic-ref") return { stdout: "origin/main", stderr: "", exitCode: 0 };
    if (args[0] === "rev-parse" && args.includes("--abbrev-ref")) return { stdout: "slot/w5", stderr: "", exitCode: 0 };
    if (args[0] === "rev-parse") return { stdout: "abc123", stderr: "", exitCode: 0 };
    if (args[0] === "rev-list") return { stdout: revList, stderr: "", exitCode: 0 };
    if (args[0] === "worktree" && args[1] === "list") return { stdout: "worktree C:\\Projects\\DeskFarm\\w5\n", stderr: "", exitCode: 0 };
    return { stdout: "", stderr: "", exitCode: 0 };
  });
}

function makeDeps(overrides?: Partial<WorkerSetupDeps>): WorkerSetupDeps {
  return {
    git: makeGit(),
    spawn: vi.fn(() => ({
      pid: 42,
      kill: vi.fn(),
      on: vi.fn(),
      stdout: null,
      stderr: null,
    })),
    fs: {
      exists: vi.fn(async () => false),
      readFile: vi.fn(async () => SEED_CONTENT),
      writeFile: vi.fn(async () => {}),
      unlink: vi.fn(async () => {}),
    },
    now: vi.fn(() => Date.now()),
    activity: {
      ensureIdle: vi.fn(async () => {}),
    },
    platform: "win32",
    ...overrides,
  };
}

describe("registry-generated-config: fallback OpenCode seed retirement", () => {
  const projectFolder = "C:\\Projects\\DeskFarm";
  const seatFolder = "C:\\Projects\\DeskFarm\\w5";
  const seatIncludePath = pathResolve(projectFolder, ".seatinclude");
  const mainConfigPath = pathResolve(projectFolder, OPENCODE_CONFIG_FILE);
  const seatConfigPath = pathResolve(seatFolder, OPENCODE_CONFIG_FILE);
  const projectSeedPath = pathResolve(projectFolder, OPENCODE_SEED_PATH);
  const meridianSeed = meridianOpencodeSeedPath();

  it("recognizes untouched fallback opencode.json as untrackedSeeded when .seatinclude is absent", async () => {
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async (p: string) => {
          // No .seatinclude and no main root opencode.json
          if (p === seatIncludePath || p === mainConfigPath) return false;
          if (p === projectSeedPath || p === meridianSeed || p === seatConfigPath || p === seatFolder) return true;
          return false;
        }),
        readFile: vi.fn(async (p: string) => {
          if (p === projectSeedPath || p === meridianSeed || p === seatConfigPath) {
            return SEED_CONTENT;
          }
          throw new Error(`ENOENT: ${p}`);
        }),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: makeGit("?? opencode.json\n"),
    });

    const residue = await inspectGeneratedSeatResidue(projectFolder, seatFolder, deps);
    expect(residue.untrackedSeeded).toEqual(["opencode.json"]);
    expect(residue.dirtyLines).toEqual([]);

    const cleanliness = await inspectSeatCleanliness(
      makeProjectEntry({ folder: projectFolder }),
      seatFolder,
      "opencode",
      deps,
    );
    expect(cleanliness.dirtyEntries).toBe(0);
    expect(cleanliness.unmergedCommits).toBe(0);
  });

  it("rejects and marks dirty if project root contains a conflicting opencode.json", async () => {
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async (p: string) => {
          // Conflicting main root opencode.json exists
          if (p === mainConfigPath) return true;
          if (p === projectSeedPath || p === seatConfigPath || p === seatFolder) return true;
          return false;
        }),
        readFile: vi.fn(async (p: string) => {
          if (p === projectSeedPath || p === seatConfigPath) return SEED_CONTENT;
          throw new Error(`ENOENT: ${p}`);
        }),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: makeGit("?? opencode.json\n"),
    });

    const residue = await inspectGeneratedSeatResidue(projectFolder, seatFolder, deps);
    expect(residue.untrackedSeeded).toEqual([]);
    expect(residue.dirtyLines).toEqual(["?? opencode.json"]);

    const cleanliness = await inspectSeatCleanliness(
      makeProjectEntry({ folder: projectFolder }),
      seatFolder,
      "opencode",
      deps,
    );
    expect(cleanliness.dirtyEntries).toBe(1);
  });

  it("rejects and marks dirty if seat opencode.json has edited content", async () => {
    const EDITED_CONTENT = JSON.stringify(
      {
        schema: "https://opencode.ai/config.json",
        model: "llama.cpp/qwen3.8-27b",
        userCustomSetting: true,
      },
      null,
      2,
    );

    const deps = makeDeps({
      fs: {
        exists: vi.fn(async (p: string) => {
          if (p === seatIncludePath || p === mainConfigPath) return false;
          if (p === projectSeedPath || p === seatConfigPath || p === seatFolder) return true;
          return false;
        }),
        readFile: vi.fn(async (p: string) => {
          if (p === projectSeedPath) return SEED_CONTENT;
          if (p === seatConfigPath) return EDITED_CONTENT;
          throw new Error(`ENOENT: ${p}`);
        }),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: makeGit("?? opencode.json\n"),
    });

    const residue = await inspectGeneratedSeatResidue(projectFolder, seatFolder, deps);
    expect(residue.untrackedSeeded).toEqual([]);
    expect(residue.dirtyLines).toEqual(["?? opencode.json"]);
  });

  it("rejects and marks dirty if seat opencode.json differs only in whitespace/formatting (no JSON normalization)", async () => {
    // Semantically identical JSON but different byte representation
    const FORMATTED_DIFFERENTLY = '{"schema":"https://opencode.ai/config.json","model":"llama.cpp/qwen3.8-27b"}';

    const deps = makeDeps({
      fs: {
        exists: vi.fn(async (p: string) => {
          if (p === seatIncludePath || p === mainConfigPath) return false;
          if (p === projectSeedPath || p === seatConfigPath || p === seatFolder) return true;
          return false;
        }),
        readFile: vi.fn(async (p: string) => {
          if (p === projectSeedPath) return SEED_CONTENT;
          if (p === seatConfigPath) return FORMATTED_DIFFERENTLY;
          throw new Error(`ENOENT: ${p}`);
        }),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: makeGit("?? opencode.json\n"),
    });

    const residue = await inspectGeneratedSeatResidue(projectFolder, seatFolder, deps);
    expect(residue.untrackedSeeded).toEqual([]);
    expect(residue.dirtyLines).toEqual(["?? opencode.json"]);
  });

  it("rejects and marks dirty if fallback seed is missing or unreadable", async () => {
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async (p: string) => {
          if (p === seatFolder || p === seatConfigPath) return true;
          return false;
        }),
        readFile: vi.fn(async (p: string) => {
          if (p === seatConfigPath) return SEED_CONTENT;
          throw new Error("ENOENT");
        }),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: makeGit("?? opencode.json\n"),
    });

    const residue = await inspectGeneratedSeatResidue(projectFolder, seatFolder, deps);
    expect(residue.untrackedSeeded).toEqual([]);
    expect(residue.dirtyLines).toEqual(["?? opencode.json"]);
  });

  it("rejects and marks dirty if seat opencode.json is unreadable", async () => {
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async (p: string) => {
          if (p === seatIncludePath || p === mainConfigPath) return false;
          if (p === projectSeedPath || p === seatConfigPath || p === seatFolder) return true;
          return false;
        }),
        readFile: vi.fn(async (p: string) => {
          if (p === projectSeedPath) return SEED_CONTENT;
          if (p === seatConfigPath) throw new Error("EACCES: permission denied");
          throw new Error(`ENOENT: ${p}`);
        }),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: makeGit("?? opencode.json\n"),
    });

    const residue = await inspectGeneratedSeatResidue(projectFolder, seatFolder, deps);
    expect(residue.untrackedSeeded).toEqual([]);
    expect(residue.dirtyLines).toEqual(["?? opencode.json"]);
  });

  it("rejects and marks dirty when opencode.json is tracked or staged", async () => {
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async (p: string) => {
          if (p === seatIncludePath || p === mainConfigPath) return false;
          if (p === projectSeedPath || p === seatConfigPath || p === seatFolder) return true;
          return false;
        }),
        readFile: vi.fn(async () => SEED_CONTENT),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: makeGit(" M opencode.json\n"),
    });

    const residue = await inspectGeneratedSeatResidue(projectFolder, seatFolder, deps);
    expect(residue.untrackedSeeded).toEqual([]);
    expect(residue.dirtyLines).toEqual([" M opencode.json"]);
  });

  it("rejects and marks dirty for nested or lookalike paths", async () => {
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async () => false),
        readFile: vi.fn(async () => SEED_CONTENT),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: makeGit("?? nested/opencode.json\n?? opencode.json.bak\n?? .opencode.json\n"),
    });

    const residue = await inspectGeneratedSeatResidue(projectFolder, seatFolder, deps);
    expect(residue.untrackedSeeded).toEqual([]);
    expect(residue.dirtyLines).toEqual([
      "?? nested/opencode.json",
      "?? opencode.json.bak",
      "?? .opencode.json",
    ]);
  });

  it("keeps unrelated untracked files dirty when seat also has unchanged fallback opencode.json", async () => {
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async (p: string) => {
          if (p === seatIncludePath || p === mainConfigPath) return false;
          if (p === projectSeedPath || p === seatConfigPath || p === seatFolder) return true;
          return false;
        }),
        readFile: vi.fn(async (p: string) => {
          if (p === projectSeedPath || p === seatConfigPath) return SEED_CONTENT;
          throw new Error(`ENOENT: ${p}`);
        }),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: makeGit("?? opencode.json\n?? scratch.txt\n"),
    });

    const residue = await inspectGeneratedSeatResidue(projectFolder, seatFolder, deps);
    expect(residue.untrackedSeeded).toEqual(["opencode.json"]);
    expect(residue.dirtyLines).toEqual(["?? scratch.txt"]);

    const cleanliness = await inspectSeatCleanliness(
      makeProjectEntry({ folder: projectFolder }),
      seatFolder,
      "opencode",
      deps,
    );
    expect(cleanliness.dirtyEntries).toBe(1);
  });

  it("preserves unmerged-commits refusal even when opencode.json is an unchanged fallback seed", async () => {
    const scratchDir = await makeScratchDir("unmerged-commits-test-");
    const regFile = join(scratchDir, "projects.json");
    await writeFile(
      regFile,
      JSON.stringify(
        [
          makeProjectEntry({
            folder: projectFolder,
            workers: [makeWorkerSeat()],
          }),
        ],
        null,
        2,
      ),
      "utf8",
    );
    const writer = new RegistryWriter(regFile);

    const deps = makeDeps({
      fs: {
        exists: vi.fn(async (p: string) => {
          if (p === seatIncludePath || p === mainConfigPath) return false;
          if (p === projectSeedPath || p === seatConfigPath || p === seatFolder) return true;
          return false;
        }),
        readFile: vi.fn(async (p: string) => {
          if (p === projectSeedPath || p === seatConfigPath) return SEED_CONTENT;
          throw new Error(`ENOENT: ${p}`);
        }),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: makeGit("?? opencode.json\n", "1"), // 1 unmerged commit!
    });

    const cleanliness = await inspectSeatCleanliness(
      makeProjectEntry({ folder: projectFolder }),
      seatFolder,
      "opencode",
      deps,
    );
    expect(cleanliness.dirtyEntries).toBe(0);
    expect(cleanliness.unmergedCommits).toBe(1);

    await expect(
      removeWorker(
        writer,
        { projectFolder, workerId: "deskfarm-w5" },
        deps,
      ),
    ).rejects.toThrow("1 commit on this seat's branch are not yet in main");
  });

  it("cleans fallback residue and successfully removes worktree via normal non-forced removal", async () => {
    const gitCalls: string[][] = [];
    const residue = {
      untrackedSeeded: ["opencode.json"],
      dirtyLines: [],
    };

    const deps = makeDeps({
      fs: {
        exists: vi.fn(async () => true),
        readFile: vi.fn(async () => SEED_CONTENT),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: vi.fn(async (args: string[]) => {
        gitCalls.push(args);
        if (args[0] === "clean") {
          return { stdout: "Removing opencode.json\n", stderr: "", exitCode: 0 };
        }
        if (args[0] === "worktree" && args[1] === "remove") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args[0] === "worktree" && args[1] === "list") {
          const callCount = gitCalls.filter((c) => c[0] === "worktree" && c[1] === "list").length;
          return {
            stdout: callCount <= 1 ? `worktree ${seatFolder}\n` : "",
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
    });

    const restored = await restoreGeneratedSeatDirt(seatFolder, residue, deps);
    expect(restored).toEqual(["opencode.json"]);
    expect(gitCalls).toContainEqual(["clean", "-f", "-d", "--", "opencode.json"]);

    // Test non-forced removal via removeSeatWorktree
    let existsCheckCount = 0;
    const depsForRemoval = makeDeps({
      fs: {
        exists: vi.fn(async () => {
          existsCheckCount++;
          // Exists before removal, gone after removal
          return existsCheckCount === 1;
        }),
        readFile: vi.fn(async () => SEED_CONTENT),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: vi.fn(async (args: string[]) => {
        gitCalls.push(args);
        if (args[0] === "clean") return { stdout: "", stderr: "", exitCode: 0 };
        if (args[0] === "worktree" && args[1] === "remove") {
          // Notice: worktree remove is called without --force
          expect(args).not.toContain("--force");
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args[0] === "worktree" && args[1] === "list") {
          const listCalls = gitCalls.filter((c) => c[0] === "worktree" && c[1] === "list").length;
          return { stdout: listCalls <= 1 ? `worktree ${seatFolder}\n` : "", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
    });

    const removal = await removeSeatWorktree(
      projectFolder,
      seatFolder,
      "opencode",
      depsForRemoval,
      "slot/w5",
      residue,
    );

    expect(removal.folderDeleted).toBe(true);
    expect(removal.worktreeUnregistered).toBe(true);
    expect(removal.restored).toEqual(["opencode.json"]);
    expect(removal.failure).toBeUndefined();
  });
});