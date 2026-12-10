import { describe, vi, it, expect, afterAll, beforeAll } from "vitest";
import { makeDeps, baseEntry, makeDir, makeRegistryEntry } from "./tests/test-helpers.js";
import {
  validateAdoptedWorktree,
  prepareWorkerWorktree,
  removeSeatWorktree,
  seatRemovalFailureMessage,
  numbersTakenOnDisk,
} from "../registry-setup.js";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, mkdir, writeFile, access, readFile, unlink, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { normalizeFolder, type ProjectEntry, RegistryWriter } from "../registry-writer.js";
import { fixtureGitEnv, removeTestDirectory } from "../tests/workspace-fixtures.js";
import { initRepository } from "../tests/test-repositories.js";

/* ------------------------------------------------------------------ */
/*  validateAdoptedWorktree                                           */
/* ------------------------------------------------------------------ */
describe("validateAdoptedWorktree", () => {
  function gitForValidWorktree() {
    return vi.fn(async (args: string[]) => {
      if (args.includes("--git-common-dir")) {
        return { stdout: "C:\\dev\\.git", stderr: "", exitCode: 0 };
      }
      if (args.includes("--show-current")) {
        return { stdout: "slot/claude", stderr: "", exitCode: 0 };
      }
      if (args[0] === "worktree" && args[1] === "list") {
        return {
          stdout: "worktree C:\\dev\\test-project-claude",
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

  it("succeeds for a valid worktree", async () => {
    const deps = makeDeps({ git: gitForValidWorktree() });
    const project = baseEntry();
    const reservation = {
      projectFolder: "C:\\dev\\test-project",
      id: "test-project-claude",
      harness: "claude",
      number: 1,
      folder: "C:\\dev\\test-project-claude",
      branch: "slot/claude",
      label: "Test Project Claude",
    };
    await expect(
      validateAdoptedWorktree(project, reservation, deps),
    ).resolves.toBeUndefined();
  });

  it("rejects dirty worktree", async () => {
    const deps = makeDeps({
      git: vi.fn(async (args: string[]) => {
        if (args.includes("--git-common-dir")) {
          return { stdout: "C:\\dev\\.git", stderr: "", exitCode: 0 };
        }
        if (args.includes("--show-current")) {
          return { stdout: "slot/claude", stderr: "", exitCode: 0 };
        }
        if (args[0] === "worktree" && args[1] === "list") {
          return {
            stdout: "worktree C:\\dev\\test-project-claude",
            stderr: "",
            exitCode: 0,
          };
        }
        if (args.includes("--porcelain")) {
          return { stdout: "M file.txt", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
    });
    const project = baseEntry();
    const reservation = {
      projectFolder: "C:\\dev\\test-project",
      id: "test-project-claude",
      harness: "claude",
      number: 1,
      folder: "C:\\dev\\test-project-claude",
      branch: "slot/claude",
      label: "Test Project Claude",
    };
    await expect(
      validateAdoptedWorktree(project, reservation, deps),
    ).rejects.toThrow("uncommitted changes");
  });

  it("rejects branch mismatch", async () => {
    const deps = makeDeps({
      git: vi.fn(async (args: string[]) => {
        if (args.includes("--git-common-dir")) {
          return { stdout: "C:\\dev\\.git", stderr: "", exitCode: 0 };
        }
        if (args.includes("--show-current")) {
          return { stdout: "wrong-branch", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
    });
    const project = baseEntry();
    const reservation = {
      projectFolder: "C:\\dev\\test-project",
      id: "test-project-claude",
      harness: "claude",
      number: 1,
      folder: "C:\\dev\\test-project-claude",
      branch: "slot/claude",
      label: "Test Project Claude",
    };
    await expect(
      validateAdoptedWorktree(project, reservation, deps),
    ).rejects.toThrow("not on the expected slot branch");
  });
});

/* ------------------------------------------------------------------ */
/*  prepareWorkerWorktree                                             */
/* ------------------------------------------------------------------ */
describe("prepareWorkerWorktree", () => {
  function gitForAdopt() {
    return vi.fn(async (args: string[]) => {
      if (args.includes("--git-common-dir")) {
        return { stdout: "C:\\dev\\.git", stderr: "", exitCode: 0 };
      }
      if (args.includes("--show-current")) {
        return { stdout: "slot/claude", stderr: "", exitCode: 0 };
      }
      if (args[0] === "worktree" && args[1] === "list") {
        return {
          stdout: "worktree C:\\dev\\test-project-claude",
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

  it("adopts when folder exists and validates", async () => {
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async () => true),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: gitForAdopt(),
    });
    const project = baseEntry();
    const reservation = {
      projectFolder: "C:\\dev\\test-project",
      id: "test-project-claude",
      harness: "claude",
      number: 1,
      folder: "C:\\dev\\test-project-claude",
      branch: "slot/claude",
      label: "Test Project Claude",
    };
    const result = await prepareWorkerWorktree(project, reservation, deps);
    expect(result).toEqual({ adopted: true });
  });

  it("refuses when branch already exists", async () => {
    const deps = makeDeps({
      git: vi.fn(async (args: string[]) => {
        if (args.includes("show-ref")) {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
    });
    const project = baseEntry({ mainline: "main" });
    const reservation = {
      projectFolder: "C:\\dev\\test-project",
      id: "test-project-claude",
      harness: "claude",
      number: 1,
      folder: "C:\\dev\\test-project-claude",
      branch: "slot/claude",
      label: "Test Project Claude",
    };
    await expect(
      prepareWorkerWorktree(project, reservation, deps),
    ).rejects.toThrow("expected worker branch already exists");
  });

  it("creates worktree on success", async () => {
    const deps = makeDeps({
      git: vi.fn(async (args: string[]) => {
        if (args.includes("show-ref")) {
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
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args.includes("--git-common-dir")) {
          return { stdout: "C:\\dev\\.git", stderr: "", exitCode: 0 };
        }
        if (args.includes("--show-current")) {
          return { stdout: "slot/claude", stderr: "", exitCode: 0 };
        }
        if (args[0] === "worktree" && args[1] === "list") {
          return {
            stdout: "worktree C:\\dev\\test-project-claude",
            stderr: "",
            exitCode: 0,
          };
        }
        if (args.includes("--porcelain")) {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
    });
    const project = baseEntry();
    const reservation = {
      projectFolder: "C:\\dev\\test-project",
      id: "test-project-claude",
      harness: "claude",
      number: 1,
      folder: "C:\\dev\\test-project-claude",
      branch: "slot/claude",
      label: "Test Project Claude",
    };
    const result = await prepareWorkerWorktree(project, reservation, deps);
    expect(result).toEqual({ adopted: false });
  });

  it("throws worktree_create_failed on git failure", async () => {
    const deps = makeDeps({
      git: vi.fn(async (args: string[]) => {
        if (args.includes("show-ref")) {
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
          return { stdout: "", stderr: "error", exitCode: 128 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
    });
    const project = baseEntry();
    const reservation = {
      projectFolder: "C:\\dev\\test-project",
      id: "test-project-claude",
      harness: "claude",
      number: 1,
      folder: "C:\\dev\\test-project-claude",
      branch: "slot/claude",
      label: "Test Project Claude",
    };
    await expect(
      prepareWorkerWorktree(project, reservation, deps),
    ).rejects.toThrow("git could not create the worker worktree");
  });

  function reservationFor(
    overrides?: Partial<{
      id: string;
      harness: string;
      number: number;
      folder: string;
      branch: string;
    }>,
  ) {
    return {
      projectFolder: "C:\\dev\\test-project",
      id: overrides?.id ?? "test-project-w4",
      harness: overrides?.harness ?? "opencode",
      number: overrides?.number ?? 4,
      folder: overrides?.folder ?? "C:\\dev\\test-project-w4",
      branch: overrides?.branch ?? "slot/w4",
      label: "Worker 4",
    };
  }

  function gitRecordingNewWorktree(opts?: {
    worktreeConfig?: string;
    identityExit?: number;
    identityThrow?: boolean;
  }) {
    const calls: { args: string[]; cwd: string }[] = [];
    const git = vi.fn(async (args: string[], cwd: string) => {
      calls.push({ args: [...args], cwd });
      if (
        args[0] === "config" &&
        args[1] === "--get" &&
        args[2] === "extensions.worktreeConfig"
      ) {
        if (opts?.worktreeConfig === undefined) {
          return { stdout: "", stderr: "", exitCode: 1 };
        }
        return { stdout: `${opts.worktreeConfig}\n`, stderr: "", exitCode: 0 };
      }
      if (args[0] === "config" && args.includes("--worktree")) {
        if (opts?.identityThrow) throw new Error("git config exploded");
        if (opts?.identityExit !== undefined) {
          return { stdout: "", stderr: "config failed", exitCode: opts.identityExit };
        }
      }
      if (args.includes("show-ref")) {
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
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (args.includes("--git-common-dir")) {
        return { stdout: "C:\\dev\\.git", stderr: "", exitCode: 0 };
      }
      if (args.includes("--show-current")) {
        return { stdout: "slot/w4", stderr: "", exitCode: 0 };
      }
      if (args[0] === "worktree" && args[1] === "list") {
        return {
          stdout: "worktree C:\\dev\\test-project-w4",
          stderr: "",
          exitCode: 0,
        };
      }
      if (args.includes("--porcelain")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    return { git, calls };
  }

  it("stamps the new worktree with Worker N · Harness and does not reset worktreeConfig when it is already on", async () => {
    const fresh = gitRecordingNewWorktree();
    const project = baseEntry({ key: "test-project" });
    const reservation = reservationFor({ harness: "opencode", number: 4 });
    const created = await prepareWorkerWorktree(project, reservation, makeDeps({ git: fresh.git }));
    expect(created).toEqual({ adopted: false });

    const projectFolder = "C:\\dev\\test-project";
    const seatFolder = "C:\\dev\\test-project-w4";
    expect(fresh.calls).toContainEqual({
      args: ["config", "--get", "extensions.worktreeConfig"],
      cwd: projectFolder,
    });
    expect(fresh.calls).toContainEqual({
      args: ["config", "extensions.worktreeConfig", "true"],
      cwd: projectFolder,
    });
    expect(fresh.calls).toContainEqual({
      args: ["config", "--worktree", "user.name", "Worker 4 · OpenCode"],
      cwd: seatFolder,
    });
    expect(fresh.calls).toContainEqual({
      args: ["config", "--worktree", "user.email", "w4@meridian.local"],
      cwd: seatFolder,
    });
    const addAt = fresh.calls.findIndex(
      (call) => call.args[0] === "worktree" && call.args[1] === "add",
    );
    const nameAt = fresh.calls.findIndex((call) => call.args.includes("user.name"));
    const validateAt = fresh.calls.findIndex((call) =>
      call.args.includes("--git-common-dir"),
    );
    expect(addAt).toBeGreaterThanOrEqual(0);
    expect(nameAt).toBeGreaterThan(addAt);
    expect(validateAt).toBeGreaterThan(nameAt);

    const already = gitRecordingNewWorktree({ worktreeConfig: "true" });
    const grok = reservationFor({
      id: "test-project-w8",
      harness: "grok",
      number: 8,
      folder: "C:\\dev\\test-project-w4",
      branch: "slot/w4",
    });
    await prepareWorkerWorktree(project, grok, makeDeps({ git: already.git }));
    expect(
      already.calls.some(
        (call) =>
          call.args[0] === "config" &&
          call.args[1] === "extensions.worktreeConfig",
      ),
    ).toBe(false);
    expect(already.calls).toContainEqual({
      args: ["config", "--worktree", "user.name", "Worker 8 · Grok"],
      cwd: seatFolder,
    });
    expect(already.calls).toContainEqual({
      args: ["config", "--worktree", "user.email", "w8@meridian.local"],
      cwd: seatFolder,
    });
  });

  it("derives the seat number from the id when the reservation has none", async () => {
    const { git, calls } = gitRecordingNewWorktree();
    const project = baseEntry({ key: "test-project" });
    const reservation = reservationFor({
      id: "test-project-grok8",
      harness: "grok",
      number: Number.NaN,
    });
    const result = await prepareWorkerWorktree(project, reservation, makeDeps({ git }));
    expect(result).toEqual({ adopted: false });
    expect(calls).toContainEqual({
      args: ["config", "--worktree", "user.name", "Worker 8 · Grok"],
      cwd: "C:\\dev\\test-project-w4",
    });
    expect(calls).toContainEqual({
      args: ["config", "--worktree", "user.email", "w8@meridian.local"],
      cwd: "C:\\dev\\test-project-w4",
    });
  });

  it("keeps the new worktree when stamping the git author fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const failed = gitRecordingNewWorktree({ identityExit: 128 });
      const project = baseEntry({ key: "test-project" });
      const reservation = reservationFor({ harness: "claude", number: 3 });
      await expect(
        prepareWorkerWorktree(project, reservation, makeDeps({ git: failed.git })),
      ).resolves.toEqual({ adopted: false });
      expect(warn).toHaveBeenCalled();
      expect(
        failed.calls.some((call) => call.args.includes("--git-common-dir")),
      ).toBe(true);

      const exploded = gitRecordingNewWorktree({ identityThrow: true });
      await expect(
        prepareWorkerWorktree(project, reservation, makeDeps({ git: exploded.git })),
      ).resolves.toEqual({ adopted: false });
    } finally {
      warn.mockRestore();
    }
  });

  it("catches validation failure after creation and surfaces cleanup receipt when removeSeatWorktree refuses", async () => {
    const project = baseEntry({ key: "test-project" });
    const reservation = reservationFor({ harness: "claude", number: 4 });
    let created = false;
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async () => created),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: vi.fn(async (args: string[]) => {
        if (args.includes("show-ref")) return { stdout: "", stderr: "", exitCode: 1 };
        if (args[0] === "symbolic-ref") return { stdout: "origin/main", stderr: "", exitCode: 0 };
        if (args[0] === "rev-parse" && args[3] === "main") return { stdout: "abc", stderr: "", exitCode: 0 };
        if (args[0] === "worktree" && args[1] === "add") {
          created = true;
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args.includes("--git-common-dir")) {
          return { stdout: "C:\\dev\\.git", stderr: "", exitCode: 0 };
        }
        if (args.includes("--show-current")) {
          // branch mismatch triggers validation failure after worktree add
          return { stdout: "slot/wrong", stderr: "", exitCode: 0 };
        }
        if (args[0] === "worktree" && args[1] === "remove") {
          // git worktree remove refuses non-throwing
          return { stdout: "", stderr: "fatal: git refusal 128", exitCode: 128 };
        }
        if (args[0] === "worktree" && args[1] === "list") {
          return { stdout: `worktree ${reservation.folder}`, stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
    });

    const err = (await prepareWorkerWorktree(project, reservation, deps).catch((e: unknown) => e)) as any;
    expect(err).toBeDefined();
    expect(err.code).toBe("worker_branch_mismatch");
    expect(err.folder).toBe(reservation.folder);
    expect(err.branch).toBe(reservation.branch);
    expect(err.cleanupFailed).toBe(true);
    expect(err.cleanupError).toContain("could not delete the seat worktree");
  });

  it("does not delete adopted worktree when validation fails", async () => {
    const project = baseEntry({ key: "test-project" });
    const reservation = reservationFor({ harness: "claude", number: 4 });
    const gitCalls: string[][] = [];
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async () => true),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: vi.fn(async (args: string[], cwd: string) => {
        gitCalls.push(args);
        if (args.includes("--git-common-dir")) {
          return { stdout: cwd === project.folder ? "C:\\dev\\.git" : "C:\\other\\.git", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
    });

    await expect(prepareWorkerWorktree(project, reservation, deps)).rejects.toMatchObject({
      code: "worker_repository_mismatch",
    });
    expect(gitCalls.some((c) => c[0] === "worktree" && c[1] === "remove")).toBe(false);
  });

  describe("real Git positive ownership and fail-closed cleanup", () => {
    function runGit(args: string[], cwd: string): { stdout: string; stderr: string; exitCode: number } {
      const res = spawnSync("git", args, { cwd, env: fixtureGitEnv, encoding: "utf8", windowsHide: true });
      return {
        stdout: res.stdout ?? "",
        stderr: res.stderr ?? "",
        exitCode: res.status ?? 1,
      };
    }

    let template: string | undefined;
    beforeAll(async () => {
      template = await mkdtemp(join(tmpdir(), "meridian-git-regression-template-"));
      await initRepository(template, "main", join(template, "no-hooks"));
      await writeFile(join(template, "README.md"), "# Main Project\n", "utf8");
      expect(runGit(["add", "."], template).exitCode).toBe(0);
      expect(runGit(["commit", "-m", "initial main commit"], template).exitCode).toBe(0);
    });
    afterAll(async () => {
      if (template) await removeTestDirectory(template);
    });

    it("switching fresh worktree to different slot branch with unique commit preserves work and fails closed", async () => {
      const scratchDir = await mkdtemp(join(tmpdir(), "meridian-git-regression-"));
      const repoDir = join(scratchDir, "project");
      const seatFolder = join(scratchDir, "seat-w1");

      try {
        await cp(template!, repoDir, { recursive: true });

        // Create slot/w2 with a unique commit
        runGit(["checkout", "-b", "slot/w2"], repoDir);
        await writeFile(join(repoDir, "unique-w2.txt"), "valuable work on w2\n", "utf8");
        runGit(["add", "unique-w2.txt"], repoDir);
        runGit(["commit", "-m", "unique commit on slot/w2"], repoDir);
        const w2Sha = runGit(["rev-parse", "refs/heads/slot/w2"], repoDir).stdout.trim();
        expect(w2Sha.length).toBeGreaterThan(0);
        runGit(["checkout", "main"], repoDir);

        const project = baseEntry({ folder: repoDir });
        const reservation = {
          projectFolder: repoDir,
          id: "project-w1",
          harness: "claude",
          number: 1,
          folder: seatFolder,
          branch: "slot/w1",
          label: "Worker 1",
        };

        let switched = false;
        const deps = makeDeps({
          fs: {
            exists: async (p: string) => {
              try {
                await access(p);
                return true;
              } catch {
                return false;
              }
            },
            readFile: (p: string) => readFile(p, "utf8"),
            writeFile,
            unlink,
            readdir,
          },
          git: vi.fn(async (args: string[], cwd?: string) => {
            const effectiveCwd = cwd ?? repoDir;
            const res = runGit(args, effectiveCwd);
            if (args[0] === "worktree" && args[1] === "add" && !switched) {
              // Switch the fresh worktree to slot/w2 before validation runs
              const switchRes = runGit(["checkout", "slot/w2"], seatFolder);
              expect(switchRes.exitCode).toBe(0);
              switched = true;
            }
            return res;
          }),
        });

        const err = (await prepareWorkerWorktree(project, reservation, deps).catch(
          (e: unknown) => e,
        )) as {
          code?: string;
          cleanupFailed?: boolean;
          cleanupError?: string;
        };

        expect(err).toBeDefined();
        expect(err.code).toBe("worker_branch_mismatch");
        expect(err.cleanupFailed).toBe(true);
        expect(err.cleanupError).toContain("branch slot/w2 was kept");

        // Prove slot/w2 branch, ref, and commit survived untouched
        const postW2Res = runGit(["rev-parse", "--verify", "refs/heads/slot/w2"], repoDir);
        expect(postW2Res.exitCode).toBe(0);
        expect(postW2Res.stdout.trim()).toBe(w2Sha);

        const commitLog = runGit(["log", "-1", "--format=%B", "refs/heads/slot/w2"], repoDir);
        expect(commitLog.stdout).toContain("unique commit on slot/w2");

        // The seat's own slot/w1 was safely deleted with -d
        const postW1Res = runGit(["rev-parse", "--verify", "refs/heads/slot/w1"], repoDir);
        expect(postW1Res.exitCode).not.toBe(0);

        // The worktree folder was deleted and unregistered
        expect(await access(seatFolder).then(() => true, () => false)).toBe(false);
        const wtList = runGit(["worktree", "list", "--porcelain"], repoDir);
        expect(wtList.stdout.toLowerCase()).not.toContain(seatFolder.toLowerCase());
      } finally {
        await removeTestDirectory(scratchDir);
      }
    });

    it("normal owned and merged cleanup case cleanly removes worktree and slot branch", async () => {
      const scratchDir = await mkdtemp(join(tmpdir(), "meridian-git-regression-"));
      const repoDir = join(scratchDir, "project");
      const seatFolder = join(scratchDir, "seat-w1");

      try {
        await cp(template!, repoDir, { recursive: true });

        const project = baseEntry({ folder: repoDir });
        const reservation = {
          projectFolder: repoDir,
          id: "project-w1",
          harness: "claude",
          number: 1,
          folder: seatFolder,
          branch: "slot/w1",
          label: "Worker 1",
        };

        // Normal setup, but validateAdoptedWorktree repository check fails
        let addDone = false;
        const deps = makeDeps({
          fs: {
            exists: async (p: string) => {
              try {
                await access(p);
                return true;
              } catch {
                return false;
              }
            },
            readFile: (p: string) => readFile(p, "utf8"),
            writeFile,
            unlink,
            readdir,
          },
          git: vi.fn(async (args: string[], cwd?: string) => {
            const effectiveCwd = cwd ?? repoDir;
            if (args[0] === "worktree" && args[1] === "add") {
              addDone = true;
            }
            // Trigger repository mismatch during validation pass
            if (
              addDone &&
              args[0] === "rev-parse" &&
              args.includes("--git-common-dir") &&
              normalizeFolder(effectiveCwd) === normalizeFolder(seatFolder)
            ) {
              return { stdout: "C:\\other-repo\\.git", stderr: "", exitCode: 0 };
            }
            return runGit(args, effectiveCwd);
          }),
        });

        const err = (await prepareWorkerWorktree(project, reservation, deps).catch(
          (e: unknown) => e,
        )) as {
          code?: string;
          cleanupFailed?: boolean;
          cleanupError?: string;
        };

        expect(err).toBeDefined();
        expect(err.code).toBe("worker_repository_mismatch");
        expect(err.cleanupFailed).toBeUndefined();
        expect(err.cleanupError).toBeUndefined();

        // Owned and merged slot/w1 was cleanly deleted by git branch -d
        const postW1Res = runGit(["rev-parse", "--verify", "refs/heads/slot/w1"], repoDir);
        expect(postW1Res.exitCode).not.toBe(0);

        // Worktree folder deleted and unregistered
        expect(await access(seatFolder).then(() => true, () => false)).toBe(false);
        const wtList = runGit(["worktree", "list", "--porcelain"], repoDir);
        expect(wtList.stdout.toLowerCase()).not.toContain(seatFolder.toLowerCase());
      } finally {
        await removeTestDirectory(scratchDir);
      }
    });
  });
});

/* ------------------------------------------------------------------ */
/*  removeSeatWorktree                                                */
/* ------------------------------------------------------------------ */
describe("removeSeatWorktree", () => {
  it("calls git worktree remove and branch -D", async () => {
    const calls: string[][] = [];
    // Stateful like real git: the folder is gone once `worktree remove` has
    // actually run. removeSeatWorktree now re-checks the disk before it treats
    // any branch as disposable, so a fixture whose folder never disappears is
    // describing a failed removal.
    let removed = false;
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async () => !removed),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: vi.fn(async (args: string[]) => {
        calls.push(args);
        if (args[0] === "worktree" && args[1] === "remove") {
          removed = true;
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args[0] === "rev-parse" && args.includes("--abbrev-ref")) {
          return { stdout: "slot/claude", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
    });
    await removeSeatWorktree(
      "C:\\dev\\project",
      "C:\\dev\\seat",
      "claude",
      deps,
    );
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.arrayContaining(["worktree", "remove"]),
        expect.arrayContaining(["branch", "-d", "slot/claude"]),
        expect.arrayContaining(["worktree", "prune"]),
      ]),
    );
  });
});

/* ------------------------------------------------------------------ */
/*  Lowest-free-number support + retire branch guard (86akh6zng)       */
/* ------------------------------------------------------------------ */
describe("removeSeatWorktree keeps non-slot branches", () => {
  function depsOnBranch(branch: string, calls: string[][]) {
    // Stateful like real git: the seat folder disappears when `worktree remove`
    // succeeds, which is the observation branch cleanup is now gated on.
    let removed = false;
    return makeDeps({
      fs: {
        exists: vi.fn(async () => !removed),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: vi.fn(async (args: string[]) => {
        calls.push(args);
        if (args[0] === "worktree" && args[1] === "remove") {
          removed = true;
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args[0] === "rev-parse" && args.includes("--abbrev-ref")) {
          return { stdout: branch, stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
    });
  }

  it("deletes the seat's own slot branch", async () => {
    const calls: string[][] = [];
    await removeSeatWorktree("C:\\dev\\project", "C:\\dev\\seat", "", depsOnBranch("slot/w2", calls));
    expect(calls).toEqual(expect.arrayContaining([expect.arrayContaining(["branch", "-d", "slot/w2"])]));
  });

  it("never deletes a slice or review branch the seat was parked on", async () => {
    const calls: string[][] = [];
    await removeSeatWorktree(
      "C:\\dev\\project",
      "C:\\dev\\seat",
      "grok",
      depsOnBranch("review/done-accept-86ake5zkz-grok", calls),
    );
    expect(calls.some((c) => c[0] === "branch" && c[1] === "-D")).toBe(false);
    expect(calls.some((c) => c[0] === "branch" && c[1] === "-d")).toBe(false);
    expect(calls).toEqual(expect.arrayContaining([expect.arrayContaining(["worktree", "remove"])]));
  });

  it("safe-deletes the seat's own slot branch when the seat was parked on a slice branch", async () => {
    // Retiring a dispatched seat: HEAD is slice/…, its own slot/w3 is not
    // checked out. The slice branch stays; slot/w3 goes with `-d` (merged only)
    // so it cannot block number 3 for the next add.
    const calls: string[][] = [];
    await removeSeatWorktree(
      "C:\\dev\\project",
      "C:\\dev\\seat",
      "",
      depsOnBranch("slice/default-fleet-button-86akh7nhp", calls),
      "slot/w3",
    );
    expect(calls).toEqual(expect.arrayContaining([["branch", "-d", "slot/w3"]]));
    expect(calls.some((c) => c[0] === "branch" && c[1] === "-D")).toBe(false);
  });

  it("does not double-delete when the seat is on its own slot branch", async () => {
    const calls: string[][] = [];
    await removeSeatWorktree(
      "C:\\dev\\project",
      "C:\\dev\\seat",
      "",
      depsOnBranch("slot/w2", calls),
      "slot/w2",
    );
    expect(calls.filter((c) => c[0] === "branch")).toEqual([["branch", "-d", "slot/w2"]]);
  });
});

describe("removeSeatWorktree and a slot branch git refuses to delete", () => {
  // The reported case: Worker 1's branch had every commit in main, but its
  // pushed copy (origin/slot/w1) was stale, and `git branch -d` judges a branch
  // against its upstream. The delete was refused and the dialog could not say why.
  function depsRefusingSafeDelete(aheadOfMain: string, calls: string[][]) {
    let removed = false;
    return makeDeps({
      fs: {
        exists: vi.fn(async () => !removed),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: vi.fn(async (args: string[]) => {
        calls.push(args);
        if (args[0] === "worktree" && args[1] === "remove") {
          removed = true;
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args[0] === "rev-parse" && args.includes("--abbrev-ref")) {
          return { stdout: "slot/w1", stderr: "", exitCode: 0 };
        }
        if (args[0] === "symbolic-ref") {
          return { stdout: "origin/main\n", stderr: "", exitCode: 0 };
        }
        if (args[0] === "rev-parse" && args.includes("--verify")) {
          return { stdout: "abc\n", stderr: "", exitCode: 0 };
        }
        if (args[0] === "branch" && args[1] === "-d") {
          return {
            stdout: "",
            stderr: "error: the branch 'slot/w1' is not fully merged",
            exitCode: 1,
          };
        }
        if (args[0] === "rev-list" && args[1] === "--count") {
          return { stdout: `${aheadOfMain}\n`, stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
    });
  }

  it("deletes the branch when main already has every commit on it", async () => {
    const calls: string[][] = [];
    const removal = await removeSeatWorktree(
      "C:\\dev\\project",
      "C:\\dev\\seat",
      "",
      depsRefusingSafeDelete("0", calls),
      "slot/w1",
    );
    expect(calls).toContainEqual(["branch", "-D", "slot/w1"]);
    expect(removal.retainedBranch).toBeUndefined();
  });

  it("keeps a branch with commits main lacks, and says how many", async () => {
    const calls: string[][] = [];
    const removal = await removeSeatWorktree(
      "C:\\dev\\project",
      "C:\\dev\\seat",
      "",
      depsRefusingSafeDelete("2", calls),
      "slot/w1",
    );
    expect(calls.some((c) => c[0] === "branch" && c[1] === "-D")).toBe(false);
    expect(removal.retainedBranch).toBe("slot/w1");
    expect(removal.retainedBranchReason).toContain("2 commits");
    const message = seatRemovalFailureMessage(removal);
    expect(message).toContain("The seat folder was deleted");
    expect(message).toContain("2 commits");
    expect(message).not.toContain("usable again");
  });
});

describe("numbersTakenOnDisk", () => {
  async function writerWith(entry: Partial<ProjectEntry>) {
    const dir = await makeDir();
    const path = join(dir, "projects.json");
    await writeFile(path, JSON.stringify([makeRegistryEntry(entry)], null, 2), "utf8");
    return { writer: new RegistryWriter(path), dir };
  }

  it("reports numbers whose folder, worktree or slot branch still exists", async () => {
    const { writer, dir } = await writerWith({ next_worker_number: 5, layout: "sibling" });
    try {
      const deps = makeDeps({
        fs: {
          exists: vi.fn(async (p: string) => normalizeFolder(p) === normalizeFolder("C:\\dev\\test-project-w2")),
          readFile: vi.fn(async () => ""),
          writeFile: vi.fn(async () => {}),
          unlink: vi.fn(async () => {}),
        },
        git: vi.fn(async (args: string[]) => {
          if (args[0] === "worktree") {
            return { stdout: "worktree C:/dev/test-project\nHEAD abc\n\nworktree C:/dev/test-project-w3\nHEAD def\n", stderr: "", exitCode: 0 };
          }
          if (args[0] === "rev-parse" && args[3] === "refs/heads/slot/w4") {
            return { stdout: "abc123", stderr: "", exitCode: 0 };
          }
          if (args[0] === "rev-parse") return { stdout: "", stderr: "", exitCode: 1 };
          return { stdout: "", stderr: "", exitCode: 0 };
        }),
      });
      const taken = await numbersTakenOnDisk(writer, "C:\\dev\\test-project", deps);
      expect([...taken].sort()).toEqual([2, 3, 4]);
    } finally {
      await removeTestDirectory(dir);
    }
  });

  it("is empty when nothing is on disk", async () => {
    const { writer, dir } = await writerWith({ next_worker_number: 3 });
    try {
      const deps = makeDeps({
        git: vi.fn(async (args: string[]) =>
          args[0] === "rev-parse"
            ? { stdout: "", stderr: "", exitCode: 1 }
            : { stdout: "", stderr: "", exitCode: 0 },
        ),
      });
      expect((await numbersTakenOnDisk(writer, "C:\\dev\\test-project", deps)).size).toBe(0);
    } finally {
      await removeTestDirectory(dir);
    }
  });
});

/* ------------------------------------------------------------------ */
/*  Finding 2 — orphan seat folders                                    */
/* ------------------------------------------------------------------ */
describe("removeSeatWorktree preserves nonempty orphans (finding 2)", () => {
  const PROJECT = "C:\\dev\\test-project";
  const SEAT = "C:\\dev\\test-project-w1";

  function orphanDeps(
    entries: string[] | null,
    opts?: {
      rmdirImpl?: (path: string) => Promise<void>;
      existsImpl?: (p: string) => Promise<boolean>;
    },
  ) {
    const rmdirMock = vi.fn(opts?.rmdirImpl ?? (async () => {}));
    const rmMock = vi.fn(async () => {});
    const existsImpl =
      opts?.existsImpl ?? ((p: string) => Promise.resolve(p === SEAT));
    const deps = makeDeps({
      fs: {
        exists: vi.fn(existsImpl),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
        rm: rmMock,
        readdir:
          entries === null
            ? vi.fn(() => Promise.reject(new Error("EACCES")))
            : vi.fn(async () => entries!),
        rmdir: rmdirMock,
      },
      git: vi.fn(async (args: string[]) => {
        // git lists no worktree for the seat: it is an unregistered orphan.
        if (args[0] === "worktree" && args[1] === "list") {
          return { stdout: `worktree ${PROJECT}\n`, stderr: "", exitCode: 0 };
        }
        if (args[0] === "rev-parse" && args.includes("--abbrev-ref")) {
          return { stdout: "slot/w1", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
    });
    return { deps, rmdirMock, rmMock };
  }

  it("refuses to delete an orphan that still holds user files", async () => {
    const { deps, rmdirMock, rmMock } = orphanDeps(["unsaved-notes.txt"]);
    const result = await removeSeatWorktree(PROJECT, SEAT, "claude", deps);
    expect(result.folderDeleted).toBe(false);
    expect(result.failure).toBeDefined();
    expect(result.failure?.stderr).toContain("unsaved-notes.txt");
    expect(rmdirMock).not.toHaveBeenCalled();
    expect(rmMock).not.toHaveBeenCalled();
  });

  it("refuses to delete an orphan whose contents cannot be inspected", async () => {
    const { deps, rmdirMock } = orphanDeps(null);
    const result = await removeSeatWorktree(PROJECT, SEAT, "claude", deps);
    expect(result.folderDeleted).toBe(false);
    expect(result.failure?.stderr).toContain("could not be inspected");
    expect(rmdirMock).not.toHaveBeenCalled();
  });

  it("deletes a verified-empty orphan with a non-recursive rmdir", async () => {
    let deleted = false;
    const { deps, rmdirMock, rmMock } = orphanDeps([], {
      rmdirImpl: async () => {
        deleted = true;
      },
      existsImpl: (p) => Promise.resolve(p === SEAT && !deleted),
    });
    const result = await removeSeatWorktree(PROJECT, SEAT, "claude", deps);
    expect(result.folderDeleted).toBe(true);
    expect(result.failure).toBeUndefined();
    expect(rmdirMock).toHaveBeenCalledWith(SEAT);
    expect(rmMock).not.toHaveBeenCalled();
  });

  it("a file racing in after the empty listing is preserved (ENOTEMPTY, one attempt)", async () => {
    let attempts = 0;
    const { deps, rmdirMock, rmMock } = orphanDeps([], {
      rmdirImpl: async () => {
        attempts += 1;
        const err = new Error(
          "ENOTEMPTY: directory not empty",
        ) as NodeJS.ErrnoException;
        err.code = "ENOTEMPTY";
        throw err;
      },
    });
    const result = await removeSeatWorktree(PROJECT, SEAT, "claude", deps);
    expect(result.folderDeleted).toBe(false);
    expect(result.failure?.stderr).toContain("gained contents before deletion");
    expect(rmdirMock).toHaveBeenCalledTimes(1);
    expect(attempts).toBe(1);
    expect(rmMock).not.toHaveBeenCalled();
  });
});
