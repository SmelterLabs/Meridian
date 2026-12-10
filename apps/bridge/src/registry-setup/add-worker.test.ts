import { describe, vi, it, expect } from "vitest";
import {
  type ProjectEntry,
  RegistryWriter,
  normalizeFolder,
  getEntryList,
} from "../registry-writer.js";
import { makeDir, makeRegistryEntry, makeDeps } from "./tests/test-helpers.js";
import { join } from "node:path";
import { writeFile, readFile } from "node:fs/promises";
import {
  type WorkerAddRequest,
  addWorker,
  cancelWorkerSetup,
  type WorkerSetupDeps,
} from "../registry-setup.js";
import { removeTestDirectory } from "../tests/workspace-fixtures.js";

/* ------------------------------------------------------------------ */
/*  addWorker                                                         */
/* ------------------------------------------------------------------ */
describe("addWorker", () => {
  async function setupRegistry(
    entry?: Partial<ProjectEntry>,
  ): Promise<{ writer: RegistryWriter; dir: string; path: string }> {
    const dir = await makeDir();
    const path = join(dir, "projects.json");
    const entry_data = makeRegistryEntry(entry);
    await writeFile(path, JSON.stringify([entry_data], null, 2), "utf8");
    const writer = new RegistryWriter(path);
    return { writer, dir, path };
  }

  function gitForAddWorker(branch = "slot/w1", folder = "C:\\dev\\test-project-w1") {
    // Stateful like real git: the seat's worktree is listed only after
    // `worktree add` ran, so the lowest-free-number pre-scan sees a clean slate.
    let added = false;
    return vi.fn(async (args: string[]) => {
      if (args[0] === "show-ref") {
        return { stdout: "", stderr: "", exitCode: 1 };
      }
      if (args[0] === "symbolic-ref") {
        return { stdout: "origin/main", stderr: "", exitCode: 0 };
      }
      if (args[0] === "rev-parse" && args[3]) {
        if (args[3] === "main") return { stdout: "abc", stderr: "", exitCode: 0 };
        return { stdout: "", stderr: "", exitCode: 1 };
      }
      if (args.includes("worktree") && args.includes("add")) {
        added = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (args.includes("--git-common-dir")) {
        return { stdout: "C:\\dev\\.git", stderr: "", exitCode: 0 };
      }
      if (args.includes("--show-current")) {
        return { stdout: branch, stderr: "", exitCode: 0 };
      }
      if (args[0] === "worktree" && args[1] === "list") {
        return {
          stdout: added ? `worktree ${folder}` : "",
          stderr: "",
          exitCode: 0,
        };
      }
      if (args.includes("--porcelain")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });
  }

  it("success: writes row + seed for fresh opencode install", async () => {
    const { writer, dir } = await setupRegistry();
    const request: WorkerAddRequest = {
      projectFolder: "C:\\dev\\test-project",
      harness: "opencode",
      operationId: "op-1",
    };
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async () => false),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: gitForAddWorker("slot/w1", "C:\\dev\\test-project-w1"),
      spawn: vi.fn(() => ({
        pid: 1,
        kill: vi.fn(),
        on: vi.fn((event: string, cb: (...a: unknown[]) => void) => {
          if (event === "close") setTimeout(() => cb(0), 0);
        }),
        stdout: { on: vi.fn(), pipe: vi.fn() },
        stderr: { on: vi.fn(), pipe: vi.fn() },
      })),
    });

    const response = await addWorker(writer, request, deps);
    expect(response.worker).toBeDefined();
    expect(response.adopted).toBe(false);
    expect(response.setup.status).toBe("succeeded");
    await removeTestDirectory(dir);
  });

  it("seating failure: seat-prepare-failed gets worker context and the report", async () => {
    const { writer, dir } = await setupRegistry();
    const request: WorkerAddRequest = {
      projectFolder: "C:\\dev\\test-project",
      harness: "opencode",
      operationId: "op-seed-fail",
    };
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async (p: string) => p.endsWith("meridian.yaml")),
        readFile: vi.fn(async () => "foo: bar\n"),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: gitForAddWorker("slot/w1", "C:\\dev\\test-project-w1"),
      spawn: vi.fn(() => ({
        pid: 1,
        kill: vi.fn(),
        on: vi.fn((event: string, cb: (...a: unknown[]) => void) => {
          if (event === "close") setTimeout(() => cb(0), 0);
        }),
        stdout: { on: vi.fn(), pipe: vi.fn() },
        stderr: { on: vi.fn(), pipe: vi.fn() },
      })),
    });

    const err = (await addWorker(writer, request, deps).catch(
      (e: unknown) => e,
    )) as {
      code?: string;
      folder?: string;
      branch?: string;
      seat?: { copied: string[] };
    };
    expect(err.code).toBe("seat-prepare-failed");
    expect(err.folder).toBe("C:\\dev\\test-project-w1");
    expect(err.branch).toBe("slot/w1");
    expect(err.seat).toBeDefined();
    await removeTestDirectory(dir);
  });

  it("setup failure: no row, number burned", async () => {
    const { writer, dir } = await setupRegistry();
    const request: WorkerAddRequest = {
      projectFolder: "C:\\dev\\test-project",
      harness: "claude",
      operationId: "op-2",
    };
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async (p: string) => p.endsWith("package.json")),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: gitForAddWorker(),
      spawn: vi.fn(() => ({
        pid: 1,
        kill: vi.fn(),
        on: vi.fn((event: string, cb: (...a: unknown[]) => void) => {
          if (event === "close") setTimeout(() => cb(1), 0);
        }),
        stdout: { on: vi.fn(), pipe: vi.fn() },
        stderr: { on: vi.fn(), pipe: vi.fn() },
      })),
    });

    await expect(addWorker(writer, request, deps)).rejects.toThrow(
      "worker dependency setup did not complete",
    );
    await removeTestDirectory(dir);
  });

  it("setup failure on a fresh worktree removes the worktree and its slot branch", async () => {
    const { writer, dir } = await setupRegistry();
    const request: WorkerAddRequest = {
      projectFolder: "C:\\dev\\test-project",
      harness: "claude",
      operationId: "op-rm-fresh",
    };
    const folder = "C:\\dev\\test-project-w1";
    const gitCalls: string[][] = [];
    let added = false;
    let removed = false;
    let folderExists = false;
    const git = vi.fn(async (args: string[]) => {
      gitCalls.push(args);
      if (args[0] === "show-ref") return { stdout: "", stderr: "", exitCode: 1 };
      if (args[0] === "symbolic-ref") {
        return { stdout: "origin/main", stderr: "", exitCode: 0 };
      }
      if (args[0] === "rev-parse") {
        if (args[1] === "--abbrev-ref") {
          return { stdout: "slot/w1", stderr: "", exitCode: 0 };
        }
        if (args[3] === "main") return { stdout: "abc", stderr: "", exitCode: 0 };
        return { stdout: "", stderr: "", exitCode: 1 };
      }
      if (args.includes("--git-common-dir")) {
        return { stdout: "C:\\dev\\.git", stderr: "", exitCode: 0 };
      }
      if (args.includes("--show-current")) {
        return { stdout: "slot/w1", stderr: "", exitCode: 0 };
      }
      if (args[0] === "worktree" && args[1] === "add") {
        added = true;
        folderExists = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (args[0] === "worktree" && args[1] === "remove") {
        removed = true;
        folderExists = false;
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (args[0] === "worktree" && args[1] === "list") {
        return {
          stdout: added && !removed ? `worktree ${folder}` : "",
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async (p: string) => folderExists || p.endsWith("package.json")),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git,
      spawn: vi.fn(() => ({
        pid: 1,
        kill: vi.fn(),
        on: vi.fn((event: string, cb: (...a: unknown[]) => void) => {
          if (event === "close") setTimeout(() => cb(1), 0);
        }),
        stdout: { on: vi.fn(), pipe: vi.fn() },
        stderr: { on: vi.fn(), pipe: vi.fn() },
      })),
    });

    await expect(addWorker(writer, request, deps)).rejects.toThrow(
      "worker dependency setup did not complete",
    );
    expect(gitCalls).toContainEqual(["worktree", "remove", folder]);
    expect(gitCalls).toContainEqual(["branch", "-d", "slot/w1"]);
    await removeTestDirectory(dir);
  });

  it("cancel mid-setup: no row", async () => {
    const { writer, dir } = await setupRegistry();
    const request: WorkerAddRequest = {
      projectFolder: "C:\\dev\\test-project",
      harness: "claude",
      operationId: "op-3",
    };

    const deps = makeDeps({
      fs: {
        exists: vi.fn(async (p: string) => p.endsWith("package.json")),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: gitForAddWorker(),
      spawn: vi.fn(() => {
        setTimeout(() => cancelWorkerSetup({ operationId: "op-3" }), 0);
        return {
          pid: 1,
          kill: vi.fn(),
          on: vi.fn(),
          stdout: { on: vi.fn(), pipe: vi.fn() },
          stderr: { on: vi.fn(), pipe: vi.fn() },
        };
      }),
    });

    await expect(addWorker(writer, request, deps)).rejects.toThrow(
      "worker dependency setup did not complete",
    );
    await removeTestDirectory(dir);
  });

  it("late failure after setup (post-setup idle check) cleans up fresh worktree (R06)", async () => {
    const { writer, dir } = await setupRegistry();
    const request: WorkerAddRequest = {
      projectFolder: "C:\\dev\\test-project",
      harness: "claude",
      operationId: "op-late-fail",
    };
    const folder = "C:\\dev\\test-project-w1";
    const gitCalls: string[][] = [];
    let added = false;
    let removed = false;
    let folderExists = false;
    const git = vi.fn(async (args: string[]) => {
      gitCalls.push(args);
      if (args[0] === "show-ref") return { stdout: "", stderr: "", exitCode: 1 };
      if (args[0] === "symbolic-ref") {
        return { stdout: "origin/main", stderr: "", exitCode: 0 };
      }
      if (args[0] === "rev-parse") {
        if (args[1] === "--abbrev-ref") {
          return { stdout: "slot/w1", stderr: "", exitCode: 0 };
        }
        if (args[3] === "main") return { stdout: "abc", stderr: "", exitCode: 0 };
        return { stdout: "", stderr: "", exitCode: 1 };
      }
      if (args.includes("--git-common-dir")) {
        return { stdout: "C:\\dev\\.git", stderr: "", exitCode: 0 };
      }
      if (args.includes("--show-current")) {
        return { stdout: "slot/w1", stderr: "", exitCode: 0 };
      }
      if (args[0] === "worktree" && args[1] === "add") {
        added = true;
        folderExists = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (args[0] === "worktree" && args[1] === "remove") {
        removed = true;
        folderExists = false;
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (args[0] === "worktree" && args[1] === "list") {
        return {
          stdout: added && !removed ? `worktree ${folder}` : "",
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    let idleCalls = 0;
    const deps = makeDeps({
      activity: {
        ensureIdle: vi.fn(async () => {
          idleCalls++;
          // First idle check succeeds (before setup). Second idle check (post-setup) throws.
          if (idleCalls > 1) {
            throw new Error("injected post-setup idle failure");
          }
        }),
      },
      fs: {
        exists: vi.fn(async (p: string) => folderExists || p.endsWith("package.json")),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git,
      spawn: vi.fn(() => ({
        pid: 1,
        kill: vi.fn(),
        on: vi.fn((event: string, cb: (...a: unknown[]) => void) => {
          if (event === "close") setTimeout(() => cb(0), 0);
        }),
        stdout: { on: vi.fn(), pipe: vi.fn() },
        stderr: { on: vi.fn(), pipe: vi.fn() },
      })),
    });

    await expect(addWorker(writer, request, deps)).rejects.toThrow(
      "injected post-setup idle failure",
    );
    expect(gitCalls).toContainEqual(["worktree", "remove", folder]);
    expect(gitCalls).toContainEqual(["branch", "-d", "slot/w1"]);
    await removeTestDirectory(dir);
  });

  it("validates model upfront before creating worktree or advancing counter (R06)", async () => {
    const { writer, dir, path } = await setupRegistry({ next_worker_number: 1 });
    const request: WorkerAddRequest = {
      projectFolder: "C:\\dev\\test-project",
      harness: "claude",
      model: "   ",
      operationId: "op-bad-model",
    };
    const deps = makeDeps();

    await expect(addWorker(writer, request, deps)).rejects.toThrow("worker model must be a non-empty trimmed string");

    const content = JSON.parse(await readFile(path, "utf8")) as ProjectEntry[];
    expect(content[0]!.next_worker_number).toBe(1);
    await removeTestDirectory(dir);
  });

  it("propagates cleanupFailed and cleanupError when setup fails and fresh worktree cleanup refuses", async () => {
    const { writer, dir } = await setupRegistry();
    const request: WorkerAddRequest = {
      projectFolder: "C:\\dev\\test-project",
      harness: "claude",
      operationId: "op-refuse-cleanup",
    };
    const folder = "C:\\dev\\test-project-w1";
    let added = false;
    const git = vi.fn(async (args: string[]) => {
      if (args[0] === "show-ref") return { stdout: "", stderr: "", exitCode: 1 };
      if (args[0] === "symbolic-ref") return { stdout: "origin/main", stderr: "", exitCode: 0 };
      if (args[0] === "rev-parse" && args[3] === "main") return { stdout: "abc", stderr: "", exitCode: 0 };
      if (args.includes("worktree") && args.includes("add")) {
        added = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (args.includes("--git-common-dir")) return { stdout: "C:\\dev\\.git", stderr: "", exitCode: 0 };
      if (args.includes("--show-current")) return { stdout: "slot/w1", stderr: "", exitCode: 0 };
      if (args[0] === "worktree" && args[1] === "remove") {
        // Cleanup REFUSES (exitCode 128)
        return { stdout: "", stderr: "fatal: git refusal 128", exitCode: 128 };
      }
      if (args[0] === "worktree" && args[1] === "list") {
        return { stdout: added ? `worktree ${folder}` : "", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const deps = makeDeps({
      fs: {
        exists: vi.fn(async (p: string) => p.endsWith("package.json") || (added && p.includes("w1"))),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git,
      spawn: vi.fn(() => ({
        pid: 1,
        kill: vi.fn(),
        on: vi.fn((event: string, cb: (...a: unknown[]) => void) => {
          if (event === "close") setTimeout(() => cb(1), 0); // Setup fails!
        }),
        stdout: { on: vi.fn(), pipe: vi.fn() },
        stderr: { on: vi.fn(), pipe: vi.fn() },
      })),
    });

    const err = (await addWorker(writer, request, deps).catch((e: unknown) => e)) as any;
    expect(err).toBeDefined();
    expect(err.code).toBe("setup_failed");
    expect(err.cleanupFailed).toBe(true);
    expect(err.cleanupError).toContain("could not delete the seat worktree");
    await removeTestDirectory(dir);
  });

  it("propagates cleanupFailed and cleanupError when cancelled and fresh worktree cleanup refuses", async () => {
    const { writer, dir } = await setupRegistry();
    const request: WorkerAddRequest = {
      projectFolder: "C:\\dev\\test-project",
      harness: "claude",
      operationId: "op-cancel-refuse",
    };
    const folder = "C:\\dev\\test-project-w1";
    let added = false;
    const git = vi.fn(async (args: string[]) => {
      if (args[0] === "show-ref") return { stdout: "", stderr: "", exitCode: 1 };
      if (args[0] === "symbolic-ref") return { stdout: "origin/main", stderr: "", exitCode: 0 };
      if (args[0] === "rev-parse" && args[3] === "main") return { stdout: "abc", stderr: "", exitCode: 0 };
      if (args.includes("worktree") && args.includes("add")) {
        added = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (args.includes("--git-common-dir")) return { stdout: "C:\\dev\\.git", stderr: "", exitCode: 0 };
      if (args.includes("--show-current")) return { stdout: "slot/w1", stderr: "", exitCode: 0 };
      if (args[0] === "worktree" && args[1] === "remove") {
        // Cleanup REFUSES
        return { stdout: "", stderr: "fatal: git refusal 128", exitCode: 128 };
      }
      if (args[0] === "worktree" && args[1] === "list") {
        return { stdout: added ? `worktree ${folder}` : "", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const deps = makeDeps({
      fs: {
        exists: vi.fn(async (p: string) => p.endsWith("package.json") || (added && p.includes("w1"))),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git,
      spawn: vi.fn(() => {
        setTimeout(() => cancelWorkerSetup({ operationId: "op-cancel-refuse" }), 0);
        return {
          pid: 1,
          kill: vi.fn(),
          on: vi.fn(),
          stdout: { on: vi.fn(), pipe: vi.fn() },
          stderr: { on: vi.fn(), pipe: vi.fn() },
        };
      }),
    });

    const err = (await addWorker(writer, request, deps).catch((e: unknown) => e)) as any;
    expect(err).toBeDefined();
    expect(err.code).toBe("setup_cancelled");
    expect(err.cleanupFailed).toBe(true);
    expect(err.cleanupError).toContain("could not delete the seat worktree");
    await removeTestDirectory(dir);
  });

  it("persists requested provenance as part of the transaction", async () => {
    const { writer, dir, path } = await setupRegistry();
    const request: WorkerAddRequest = {
      projectFolder: "C:\\dev\\test-project",
      harness: "codex",
      operationId: "op-provenance-tx",
      provenance: "cli",
    };
    const deps = makeDeps({
      git: gitForAddWorker(),
    });

    const res = await addWorker(writer, request, deps);
    expect(res.worker.provenance).toBe("cli");

    const content = JSON.parse(await readFile(path, "utf8")) as ProjectEntry[];
    expect(content[0]!.workers[0]!.provenance).toBe("cli");
    await removeTestDirectory(dir);
  });
});

/* ------------------------------------------------------------------ */
/*  cancelWorkerSetup                                                 */
/* ------------------------------------------------------------------ */
describe("cancelWorkerSetup", () => {
  it("returns false for unknown operation", () => {
    expect(cancelWorkerSetup({ operationId: "unknown" })).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/*  Finding 7 — same-project add races                                 */
/* ------------------------------------------------------------------ */
describe("addWorker serializes same-project adds (finding 7)", () => {
  const PROJECT = "C:\\dev\\test-project";

  /**
   * Stateful like real git + disk: worktrees/folders/branches appear on
   * `worktree add`, disappear on `worktree remove` / `branch -D`, and every
   * listing is derived from that state. `packageJsonPaths` is the set of
   * seats whose runSetup should take the default-install branch.
   */
  function statefulDeps(overrides?: {
    ensureIdle?: (folder: string, harness: string) => Promise<void>;
    packageJsonPaths?: Set<string>;
  }) {
    const folders = new Set<string>();
    const worktrees = new Set<string>();
    const branches = new Set<string>();
    const packageJsonPaths = overrides?.packageJsonPaths ?? new Set<string>();
    const git = vi.fn(async (args: string[], cwd: string) => {
      if (args[0] === "worktree" && args[1] === "add") {
        folders.add(args[4]!);
        worktrees.add(normalizeFolder(args[4]!));
        branches.add(args[3]!);
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (args[0] === "worktree" && args[1] === "remove") {
        folders.delete(args[2]!);
        worktrees.delete(normalizeFolder(args[2]!));
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (args[0] === "worktree" && args[1] === "list") {
        return {
          stdout: [...worktrees].map((w) => `worktree ${w}\n`).join(""),
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "show-ref") {
        const branch = args[3]!.replace(/^refs\/heads\//, "");
        return branches.has(branch)
          ? { stdout: "", stderr: "", exitCode: 0 }
          : { stdout: "", stderr: "", exitCode: 1 };
      }
      if (args[0] === "symbolic-ref") {
        return { stdout: "origin/main", stderr: "", exitCode: 0 };
      }
      if (args[0] === "rev-parse") {
        if (args.includes("--abbrev-ref")) {
          const match = /-w(\d+)$/.exec(cwd);
          return {
            stdout: match ? `slot/w${match[1]}` : "slot/w1",
            stderr: "",
            exitCode: 0,
          };
        }
        if (args.includes("--git-common-dir")) {
          return { stdout: "C:\\dev\\.git", stderr: "", exitCode: 0 };
        }
        if (args[3] === "main") return { stdout: "abc", stderr: "", exitCode: 0 };
        const slot = /^refs\/heads\/slot\/w(\d+)$/.exec(args[3] ?? "");
        if (slot) {
          return branches.has(`slot/w${slot[1]}`)
            ? { stdout: "abc123", stderr: "", exitCode: 0 }
            : { stdout: "", stderr: "", exitCode: 1 };
        }
        return { stdout: "", stderr: "", exitCode: 1 };
      }
      if (args[0] === "branch" && args[1] === "--show-current") {
        const match = /-w(\d+)$/.exec(cwd);
        return {
          stdout: match ? `slot/w${match[1]}` : "slot/w1",
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "branch" && (args[1] === "-D" || args[1] === "-d")) {
        branches.delete(args[2]!);
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (args[0] === "status") return { stdout: "", stderr: "", exitCode: 0 };
      if (args[0] === "rev-list") return { stdout: "0", stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    const deps = makeDeps({
      git: git as unknown as WorkerSetupDeps["git"],
      fs: {
        exists: vi.fn(async (p: string) => folders.has(p) || packageJsonPaths.has(p)),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
        readdir: vi.fn(async (p: string) => {
          if (!folders.has(p)) throw new Error("ENOENT");
          return [];
        }),
        rmdir: vi.fn(async (p: string) => {
          folders.delete(p);
        }),
      },
      activity: {
        ensureIdle:
          overrides?.ensureIdle ??
          (vi.fn(async () => {}) as (folder: string, harness: string) => Promise<void>),
      },
    });
    return { deps, folders, worktrees, branches };
  }

  async function setupWriter(): Promise<{
    writer: RegistryWriter;
    dir: string;
    path: string;
  }> {
    const dir = await makeDir();
    const path = join(dir, "projects.json");
    await writeFile(path, JSON.stringify([makeRegistryEntry()], null, 2), "utf8");
    return { writer: new RegistryWriter(path), dir, path };
  }

  it("overlapping adds get distinct numbers and folders", async () => {
    const { writer, dir, path } = await setupWriter();
    let gateOpen = false;
    let releaseGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let markIdleEntered!: () => void;
    const idleEntered = new Promise<void>((resolve) => { markIdleEntered = resolve; });
    const ensureIdle = vi.fn(async (folder: string) => {
      if (!gateOpen && normalizeFolder(folder).endsWith("test-project-w1")) {
        markIdleEntered();
        await gate;
      }
    });
    const state = statefulDeps({
      ensureIdle: ensureIdle as unknown as (
        folder: string,
        harness: string,
      ) => Promise<void>,
    });
    let p1: Promise<unknown> | undefined;
    let p2: Promise<unknown> | undefined;
    try {
      p1 = addWorker(
        writer,
        { projectFolder: PROJECT, harness: "claude", operationId: "race-a" },
        state.deps,
      );
      // The reservation exists, but the first worktree has not been created.
      await Promise.race([idleEntered, p1.then(() => { throw new Error("First add finished before entering its idle gate"); })]);
      expect(ensureIdle.mock.calls.length).toBe(1);
      p2 = addWorker(
        writer,
        { projectFolder: PROJECT, harness: "claude", operationId: "race-b" },
        state.deps,
      );
      // Give the second add real time to reach whichever await blocks it,
      // then prove the first add has not moved past its idle-close.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(ensureIdle.mock.calls.length).toBe(1);

      gateOpen = true;
      releaseGate?.();
      const [r1, r2] = (await Promise.all([p1, p2])) as [
        { worker: { number: number; folder: string } },
        { worker: { number: number; folder: string } },
      ];

      expect(r1.worker.number).toBe(1);
      expect(r2.worker.number).toBe(2);
      expect(normalizeFolder(r1.worker.folder)).not.toBe(
        normalizeFolder(r2.worker.folder),
      );

      const after = JSON.parse(await readFile(path, "utf8")) as ProjectEntry[];
      expect(getEntryList(after[0]!.workers).map((w) => w.number).sort()).toEqual([1, 2]);
    } finally {
      gateOpen = true;
      releaseGate?.();
      await Promise.allSettled([p1, p2]);
      await removeTestDirectory(dir);
    }
  });

  it("a cancelled add releases its claim: the queued add finishes and the number is reusable", async () => {
    const { writer, dir, path } = await setupWriter();
    const closeListeners: ((code: number) => void)[] = [];
    let markInstallStarted!: () => void;
    const installStarted = new Promise<void>((resolve) => { markInstallStarted = resolve; });
    const state = statefulDeps({
      // Only w1 takes the default-install branch, so only its setup spawns.
      packageJsonPaths: new Set(["C:\\dev\\test-project-w1\\package.json"]),
    });
    let spawnCount = 0;
    state.deps.spawn = vi.fn(() => {
      spawnCount += 1;
      const held = spawnCount === 1; // add #1's install: never closes on its own
      return {
        pid: 7,
        kill: vi.fn(),
        on: vi.fn((event: string, cb: (...a: unknown[]) => void) => {
          if (event === "close") {
            if (held) {
              closeListeners.push(cb as (code: number) => void);
              markInstallStarted();
            } else {
              // taskkill children and the re-added w1's install finish.
              setTimeout(() => cb(0), 0);
            }
          }
        }),
        stdout: { on: vi.fn(), pipe: vi.fn() },
        stderr: { on: vi.fn(), pipe: vi.fn() },
      };
    }) as unknown as WorkerSetupDeps["spawn"];

    let p1: Promise<unknown> | undefined;
    try {
      p1 = addWorker(
        writer,
        { projectFolder: PROJECT, harness: "claude", operationId: "hold-1" },
        state.deps,
      );
      // w1's worktree exists and its install child has spawned (never closes).
      await Promise.race([installStarted, p1.then(() => { throw new Error("First add finished before starting its install"); })]);
      expect(closeListeners.length).toBeGreaterThan(0);

      const p2 = addWorker(
        writer,
        { projectFolder: PROJECT, harness: "claude", operationId: "hold-2" },
        state.deps,
      );
      const r2 = (await p2) as { worker: { number: number } };
      // The queued add never waited behind the held install, and did not
      // collide with it.
      expect(r2.worker.number).toBe(2);

      expect(cancelWorkerSetup({ operationId: "hold-1" })).toBe(true);
      const err = (await p1.then(
        (ok) => ok as unknown,
        (e: unknown) => e,
      )) as { code?: string };
      expect(err.code).toBe("setup_cancelled");

      // The cancellation released its own claim only: w1 fully discarded
      // (folder, branch, row), w2 untouched.
      expect(state.folders.has("C:\\dev\\test-project-w1")).toBe(false);
      expect(state.branches.has("slot/w1")).toBe(false);
      const after1 = JSON.parse(await readFile(path, "utf8")) as ProjectEntry[];
      expect(getEntryList(after1[0]!.workers).map((w) => w.number)).toEqual([2]);

      // Lowest free number is reusable once the cancelled claim is gone.
      const r3 = (await addWorker(
        writer,
        { projectFolder: PROJECT, harness: "claude", operationId: "hold-3" },
        state.deps,
      )) as { worker: { number: number } };
      expect(r3.worker.number).toBe(1);
    } finally {
      p1?.catch(() => {});
      await removeTestDirectory(dir);
    }
  });

  it("a failed preflight releases the operationId for immediate reuse (PM review B)", async () => {
    const { writer, dir } = await setupWriter();
    let idleCalls = 0;
    const state = statefulDeps({
      ensureIdle: vi.fn(async () => {
        idleCalls += 1;
        if (idleCalls === 1) throw new Error("preflight boom");
      }) as unknown as (folder: string, harness: string) => Promise<void>,
    });
    try {
      const request = {
        projectFolder: PROJECT,
        harness: "claude",
        operationId: "reuse-1",
      };
      await expect(addWorker(writer, request, state.deps)).rejects.toThrow(
        "preflight boom",
      );
      // Before the fix this threw operation_in_progress: the id had leaked
      // into the cancellations map on the preflight failure path.
      const response = (await addWorker(writer, request, state.deps)) as {
        worker: { number: number };
      };
      expect(response.worker.number).toBe(1);
    } finally {
      await removeTestDirectory(dir);
    }
  });
});
