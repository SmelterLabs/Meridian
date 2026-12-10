import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertLiteralRepoPath,
  getSeatChanges,
  SEAT_CHANGES_DIFF_BYTE_CAP,
  SEAT_CHANGES_FILE_CAP,
  SEAT_CHANGES_SCHEMA,
  SeatChangesError,
  type SeatChangesDeps,
} from "./seat-changes.js";
import { fixtureGitEnv, removeTestDirectory } from "./tests/workspace-fixtures.js";

type GitResult = { stdout: string; stderr: string; exitCode: number };

const PROJECT = "C:\\dev\\test-project";
const SEAT = "C:\\dev\\test-project-w3";
const SIBLING = "C:\\dev\\test-project-w5";

const BASE_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const STATUS_Z =
  ` M src/a.ts\0` +
  `M  src/b.ts\0` +
  `AM src/c.ts\0` +
  `A  src/d.ts\0` +
  ` D src/e.ts\0` +
  `R  src/new.ts\0src/old.ts\0` +
  `M  assets/img.png\0` +
  `?? notes.txt\0`;

const NUMSTAT_UNSTAGED_Z =
  `3\t1\tsrc/a.ts\0` + `2\t0\tsrc/c.ts\0` + `0\t5\tsrc/e.ts\0`;

const NUMSTAT_STAGED_Z =
  `4\t4\tsrc/b.ts\0` +
  `10\t0\tsrc/c.ts\0` +
  `7\t0\tsrc/d.ts\0` +
  `0\t0\t\0src/old.ts\0src/new.ts\0` +
  `-\t-\tassets/img.png\0`;

const SIBLING_STATUS_Z = ` M src/a.ts\0 M other/sib.ts\0`;

function ok(stdout: string): GitResult {
  return { stdout, stderr: "", exitCode: 0 };
}

function fail(stderr: string): GitResult {
  return { stdout: "", stderr, exitCode: 1 };
}

/** Registry rows with two registered worker seats. */
function registryRows() {
  return [
    {
      name: "Test Project",
      folder: PROJECT,
      workers: [
        { id: "test-project-w3", folder: SEAT, label: "Worker 3" },
        { id: "test-project-w5", folder: SIBLING, label: "Worker 5" },
      ],
    },
  ];
}

const tempDirs: string[] = [];

async function registryPath(rows: unknown): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "meridian-seat-changes-"));
  tempDirs.push(dir);
  const path = join(dir, "projects.json");
  await writeFile(path, JSON.stringify(rows), "utf8");
  return path;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await removeTestDirectory(dir);
  }
});

/**
 * Injected-git fixture answering the read-only commands seat-changes runs.
 * `overrides` replaces answers per argv-prefix so each test bends one branch.
 */
function fixtureDeps(overrides: Record<string, GitResult> = {}): SeatChangesDeps & {
  calls: Array<{ args: string[]; cwd: string }>;
} {
  const calls: Array<{ args: string[]; cwd: string }> = [];
  return {
    calls,
    git: async (args, cwd) => {
      calls.push({ args, cwd });
      const key = args.join(" ");
      for (const [prefix, result] of Object.entries(overrides)) {
        if (key === prefix || key.startsWith(`${prefix} `) || key.startsWith(prefix)) {
          return result;
        }
      }
      if (key.startsWith("symbolic-ref")) return ok("origin/main\n");
      if (key === "rev-parse --verify --quiet main") return ok(`${BASE_SHA}\n`);
      if (key === "rev-parse --verify main") return ok(`${BASE_SHA}\n`);
      if (key.startsWith("rev-parse --verify --quiet")) return fail("");
      if (key === "rev-parse --abbrev-ref HEAD") return ok("slot/w3\n");
      if (key === "rev-parse --verify HEAD") return ok(`${HEAD_SHA}\n`);
      if (key.startsWith("rev-list --left-right --count")) return ok("1\t2\n");
      if (key.startsWith("status --porcelain")) {
        // A single-path probe defaults to clean; tests override per path.
        if (key.includes("-- :(literal)")) return ok("");
        if (cwd === SIBLING) return ok(SIBLING_STATUS_Z);
        return ok(STATUS_Z);
      }
      if (key === "diff --numstat -z") return ok(NUMSTAT_UNSTAGED_Z);
      if (key === "diff --cached --numstat -z") return ok(NUMSTAT_STAGED_Z);
      if (key.startsWith("ls-files --others --ignored")) return ok("dist/\n.env\n");
      if (key.startsWith("diff ")) {
        return ok(
          "diff --git a/src/a.ts b/src/a.ts\n" +
            "--- a/src/a.ts\n" +
            "+++ b/src/a.ts\n" +
            "@@ -1,2 +1,4 @@\n" +
            " context\n" +
            "-old\n" +
            "+new\n",
        );
      }
      throw new Error(`unexpected git call: ${key} (cwd ${cwd})`);
    },
  };
}

async function expectSeatChangesError(
  run: Promise<unknown>,
  code: string,
): Promise<SeatChangesError> {
  const caught = await run.then(
    () => null,
    (error: unknown) => error,
  );
  expect(caught).toBeInstanceOf(SeatChangesError);
  expect((caught as SeatChangesError).code).toBe(code);
  return caught as SeatChangesError;
}

describe("seat-changes registry validation", () => {
  it("rejects a folder that is not a registered worker folder", async () => {
    const path = await registryPath(registryRows());
    const deps = fixtureDeps();
    await expectSeatChangesError(
      getSeatChanges("C:\\dev\\unregistered", path, deps),
      "seat_changes_unknown_folder",
    );
    expect(deps.calls).toEqual([]);
  });

  it("rejects the project folder itself: only worker folders validate", async () => {
    const path = await registryPath(registryRows());
    await expectSeatChangesError(
      getSeatChanges(PROJECT, path, fixtureDeps()),
      "seat_changes_unknown_folder",
    );
  });

  it("matches worker folders case- and separator-insensitively", async () => {
    const path = await registryPath(registryRows());
    const overview = await getSeatChanges("c:/dev/TEST-project-w3/", path, fixtureDeps(), {
      now: "2026-10-03T00:00:00.000Z",
    });
    expect(overview.seatId).toBe("test-project-w3");
    expect(overview.projectFolder).toBe(PROJECT);
  });

  it("runs every seat git call against the registered folder string, not the request value", async () => {
    const path = await registryPath(registryRows());
    const deps = fixtureDeps();
    const overview = await getSeatChanges("c:/dev/TEST-project-w3/", path, deps, {
      path: "src/a.ts",
      now: "2026-10-03T00:00:00.000Z",
    });
    expect(overview.folder).toBe(SEAT);
    expect(deps.calls.length).toBeGreaterThan(0);
    for (const call of deps.calls) {
      // Base resolution runs in the project folder, the shared-path scan in
      // siblings; everything else must use the registered seat string exactly.
      expect([SEAT, PROJECT, SIBLING]).toContain(call.cwd);
    }
    const seatCalls = deps.calls.filter(
      (call) => call.cwd !== PROJECT && call.cwd !== SIBLING,
    );
    expect(seatCalls.length).toBeGreaterThan(0);
    for (const call of seatCalls) {
      expect(call.cwd).toBe(SEAT);
    }
  });

  it("reports an unreadable registry instead of inventing seats", async () => {
    const dir = await mkdtemp(join(tmpdir(), "meridian-seat-changes-"));
    tempDirs.push(dir);
    await expectSeatChangesError(
      getSeatChanges(SEAT, join(dir, "projects.json"), fixtureDeps()),
      "seat_changes_registry_unavailable",
    );
  });

  it("reports an unparseable registry instead of inventing seats", async () => {
    const dir = await mkdtemp(join(tmpdir(), "meridian-seat-changes-"));
    tempDirs.push(dir);
    const path = join(dir, "projects.json");
    await writeFile(path, "{not json", "utf8");
    await expectSeatChangesError(
      getSeatChanges(SEAT, path, fixtureDeps()),
      "seat_changes_registry_unavailable",
    );
  });

  it("ignores malformed object rows without crashing: no match, no seats", async () => {
    const path = await registryPath([
      { name: "no folder at all", workers: [] },
      { name: "numeric folder", folder: 42, workers: [{ id: "x", folder: SEAT }] },
      {
        name: "workers missing id or folder",
        folder: PROJECT,
        workers: [{ id: "x" }, { folder: SEAT }],
      },
      { name: "no workers key", folder: PROJECT },
    ]);
    await expectSeatChangesError(
      getSeatChanges(SEAT, path, fixtureDeps()),
      "seat_changes_unknown_folder",
    );
  });

  it("reports a registry with non-object rows through the reader's fail-closed path", async () => {
    const path = await registryPath([{ name: "fine", folder: PROJECT, workers: [] }, null]);
    await expectSeatChangesError(
      getSeatChanges(SEAT, path, fixtureDeps()),
      "seat_changes_registry_unavailable",
    );
  });
});

describe("seat-changes literal path validation", () => {
  it.each([
    ["parent escape", "../outside.txt"],
    ["nested parent escape", "src/../../outside.txt"],
    ["posix absolute", "/etc/passwd"],
    ["windows absolute", "C:\\Windows\\x.txt"],
    ["windows drive", "c:/x.txt"],
    ["backslash", "src\\a.ts"],
    ["option-looking", "-u"],
    ["nul byte", "a\0b.txt"],
    ["empty", ""],
    ["dot segment", "src/./a.ts"],
    ["double slash", "src//a.ts"],
    ["control char", "src/a\tb.ts"],
    ["too long", "a".repeat(2000)],
  ])("rejects %s", async (_label, bad) => {
    expect(() => assertLiteralRepoPath(bad)).toThrowError(SeatChangesError);
    const path = await registryPath(registryRows());
    await expectSeatChangesError(
      getSeatChanges(SEAT, path, fixtureDeps(), { path: bad }),
      "seat_changes_bad_path",
    );
  });

  it("accepts ordinary repo-relative paths, including glob characters as literals", () => {
    expect(assertLiteralRepoPath("src/a.ts")).toBe("src/a.ts");
    expect(assertLiteralRepoPath("file[1].txt")).toBe("file[1].txt");
    expect(assertLiteralRepoPath("dir with spaces/a.ts")).toBe("dir with spaces/a.ts");
    expect(assertLiteralRepoPath("unicode-ñame.ts")).toBe("unicode-ñame.ts");
  });
});

describe("seat-changes overview", () => {
  it("reports branch, validated base, ahead/behind and worktree counts", async () => {
    const path = await registryPath(registryRows());
    const overview = await getSeatChanges(SEAT, path, fixtureDeps(), {
      now: "2026-10-03T12:00:00.000Z",
    });
    expect(overview.schema).toBe(SEAT_CHANGES_SCHEMA);
    expect(overview.folder).toBe(SEAT);
    expect(overview.projectFolder).toBe(PROJECT);
    expect(overview.seatId).toBe("test-project-w3");
    expect(overview.branch).toBe("slot/w3");
    expect(overview.detachedHead).toBe(false);
    expect(overview.headSha).toBe(HEAD_SHA);
    expect(overview.base).toEqual({ ref: "main", sha: BASE_SHA });
    expect(overview.ahead).toBe(2);
    expect(overview.behind).toBe(1);
    expect(overview.counts).toEqual({ dirty: 7, untracked: 1, ignored: 2 });
    expect(overview.generatedAt).toBe("2026-10-03T12:00:00.000Z");
  });

  it("joins staged and unstaged numstat onto every status entry", async () => {
    const path = await registryPath(registryRows());
    const overview = await getSeatChanges(SEAT, path, fixtureDeps());
    const byPath = new Map(overview.files.map((file) => [file.path, file]));
    expect(byPath.get("src/a.ts")).toEqual({
      path: "src/a.ts",
      oldPath: null,
      status: "modified",
      staged: false,
      unstaged: true,
      additions: 3,
      deletions: 1,
      binary: false,
    });
    expect(byPath.get("src/b.ts")).toEqual({
      path: "src/b.ts",
      oldPath: null,
      status: "modified",
      staged: true,
      unstaged: false,
      additions: 4,
      deletions: 4,
      binary: false,
    });
    // Added then modified: staged full-add plus unstaged follow-up.
    expect(byPath.get("src/c.ts")).toEqual({
      path: "src/c.ts",
      oldPath: null,
      status: "added",
      staged: true,
      unstaged: true,
      additions: 12,
      deletions: 0,
      binary: false,
    });
    expect(byPath.get("src/d.ts")).toMatchObject({ status: "added", additions: 7, deletions: 0 });
    expect(byPath.get("src/e.ts")).toMatchObject({
      status: "deleted",
      staged: false,
      unstaged: true,
      additions: 0,
      deletions: 5,
    });
    expect(byPath.get("src/new.ts")).toEqual({
      path: "src/new.ts",
      oldPath: "src/old.ts",
      status: "renamed",
      staged: true,
      unstaged: false,
      additions: 0,
      deletions: 0,
      binary: false,
    });
    expect(byPath.get("assets/img.png")).toMatchObject({
      status: "modified",
      additions: null,
      deletions: null,
      binary: true,
    });
    expect(byPath.get("notes.txt")).toEqual({
      path: "notes.txt",
      oldPath: null,
      status: "untracked",
      staged: false,
      unstaged: true,
      additions: null,
      deletions: null,
      binary: false,
    });
  });

  it("marks a detached HEAD explicitly", async () => {
    const path = await registryPath(registryRows());
    const deps = fixtureDeps({ "rev-parse --abbrev-ref HEAD": ok("HEAD\n") });
    const overview = await getSeatChanges(SEAT, path, deps);
    expect(overview.branch).toBe("HEAD");
    expect(overview.detachedHead).toBe(true);
  });

  it("resolves the base like resolveWorkerBase: origin/HEAD, then main, then master", async () => {
    const path = await registryPath(registryRows());
    // Default fixture: origin/HEAD -> origin/main, local main exists.
    const viaOrigin = await getSeatChanges(SEAT, path, fixtureDeps());
    expect(viaOrigin.base).toEqual({ ref: "main", sha: BASE_SHA });
    expect(viaOrigin.coverage.notes).toContain('base "main" resolved from origin/HEAD');
    // No origin/HEAD: fall back to main.
    const noOriginDeps = fixtureDeps({
      "symbolic-ref --quiet --short refs/remotes/origin/HEAD": fail(""),
    });
    const viaMain = await getSeatChanges(SEAT, path, noOriginDeps);
    expect(viaMain.base).toEqual({ ref: "main", sha: BASE_SHA });
    expect(viaMain.coverage.notes).toContain('base "main" resolved via main/master fallback');
    // No main either: master.
    const masterDeps = fixtureDeps({
      "symbolic-ref --quiet --short refs/remotes/origin/HEAD": fail(""),
      "rev-parse --verify --quiet main": fail(""),
      "rev-parse --verify --quiet master": ok("cccccccccccccccccccccccccccccccccccccccc\n"),
      "rev-parse --verify master": ok("cccccccccccccccccccccccccccccccccccccccc\n"),
    });
    const viaMaster = await getSeatChanges(SEAT, path, masterDeps);
    expect(viaMaster.base).toEqual({
      ref: "master",
      sha: "cccccccccccccccccccccccccccccccccccccccc",
    });
  });

  it("fails closed when no base ref resolves", async () => {
    const path = await registryPath(registryRows());
    const deps = fixtureDeps({
      "symbolic-ref --quiet --short refs/remotes/origin/HEAD": fail(""),
      "rev-parse --verify --quiet main": fail(""),
      "rev-parse --verify --quiet master": fail(""),
      "rev-parse --verify --quiet": fail(""),
    });
    await expectSeatChangesError(
      getSeatChanges(SEAT, path, deps),
      "seat_changes_base_unavailable",
    );
  });

  it("fails closed when the seat has no commits", async () => {
    const path = await registryPath(registryRows());
    const deps = fixtureDeps({ "rev-parse --verify HEAD": fail("unknown revision") });
    await expectSeatChangesError(getSeatChanges(SEAT, path, deps), "seat_changes_no_head");
  });

  it("fails closed with a bounded excerpt when git reports an error", async () => {
    const path = await registryPath(registryRows());
    const deps = fixtureDeps({
      "rev-list --left-right --count": fail(`x`.repeat(5000)),
    });
    const error = await expectSeatChangesError(
      getSeatChanges(SEAT, path, deps),
      "seat_changes_git_failed",
    );
    expect(error.message.length).toBeLessThan(1000);
  });

  it("caps the file list but reports the exact total", async () => {
    const path = await registryPath(registryRows());
    const overview = await getSeatChanges(SEAT, path, fixtureDeps(), { fileCap: 3 });
    expect(overview.files).toHaveLength(3);
    expect(overview.truncation).toEqual({ filesCapped: true, totalFiles: 8, fileCap: 3 });
    expect(overview.coverage.partial).toBe(true);
    expect(overview.counts).toEqual({ dirty: 7, untracked: 1, ignored: 2 });
  });

  it("reports full coverage and no truncation on the uncapped happy path", async () => {
    const path = await registryPath(registryRows());
    const overview = await getSeatChanges(SEAT, path, fixtureDeps());
    expect(overview.truncation).toEqual({
      filesCapped: false,
      totalFiles: 8,
      fileCap: SEAT_CHANGES_FILE_CAP,
    });
    expect(overview.coverage.partial).toBe(false);
    expect(overview.coverage.scope).toBe("worktree-vs-head");
    expect(overview.file).toBeNull();
  });

  it("notes line counts it could not measure instead of zero-filling them", async () => {
    const path = await registryPath(registryRows());
    const deps = fixtureDeps({ "diff --numstat -z": ok("") });
    const overview = await getSeatChanges(SEAT, path, deps);
    expect(overview.files.find((file) => file.path === "src/a.ts")).toMatchObject({
      additions: null,
      deletions: null,
    });
    expect(overview.coverage.partial).toBe(true);
    expect(
      overview.coverage.notes.some((note) => note.includes("line counts unavailable for 3 changed paths")),
    ).toBe(true);
  });
});

describe("seat-changes shared paths", () => {
  it("lists changed paths shared with sibling seats as information", async () => {
    const path = await registryPath(registryRows());
    const overview = await getSeatChanges(SEAT, path, fixtureDeps());
    expect(overview.sharedPaths).toEqual([
      { path: "src/a.ts", seats: ["test-project-w5"] },
    ]);
  });

  it("skips the scan when asked, with no notes and no sibling calls", async () => {
    const path = await registryPath(registryRows());
    const deps = fixtureDeps();
    const overview = await getSeatChanges(SEAT, path, deps, { includeShared: false });
    expect(overview.sharedPaths).toEqual([]);
    expect(deps.calls.some((call) => call.cwd === SIBLING)).toBe(false);
    expect(overview.coverage.notes.some((note) => note.includes("shared-path"))).toBe(false);
  });

  it("caps the sibling scan and says how many seats it skipped", async () => {
    const workers = Array.from({ length: 5 }, (_, index) => ({
      id: `test-project-w${index + 1}`,
      folder: `C:\\dev\\test-project-w${index + 1}`,
      label: `Worker ${index + 1}`,
    }));
    const path = await registryPath([{ name: "T", folder: PROJECT, workers }]);
    const seen: string[] = [];
    const deps: SeatChangesDeps = {
      git: async (args, cwd) => {
        const key = args.join(" ");
        if (key.startsWith("symbolic-ref")) return ok("origin/main\n");
        if (key === "rev-parse --verify --quiet main") return ok(`${BASE_SHA}\n`);
        if (key === "rev-parse --verify main") return ok(`${BASE_SHA}\n`);
        if (key.startsWith("rev-parse --verify --quiet")) return fail("");
        if (key === "rev-parse --abbrev-ref HEAD") return ok("slot/w1\n");
        if (key === "rev-parse --verify HEAD") return ok(`${HEAD_SHA}\n`);
        if (key.startsWith("rev-list --left-right --count")) return ok("0\t0\n");
        if (key.startsWith("status --porcelain")) {
          if (cwd !== "C:\\dev\\test-project-w1") seen.push(cwd);
          return ok(` M shared.txt\0`);
        }
        if (key === "diff --numstat -z") return ok(`1\t0\tshared.txt\0`);
        if (key === "diff --cached --numstat -z") return ok("");
        if (key.startsWith("ls-files --others --ignored")) return ok("");
        throw new Error(`unexpected git call: ${key}`);
      },
    };
    const overview = await getSeatChanges("C:\\dev\\test-project-w1", path, deps, {
      sharedSeatCap: 2,
    });
    expect(seen).toHaveLength(2);
    expect(overview.sharedPaths).toEqual([
      { path: "shared.txt", seats: ["test-project-w2", "test-project-w3"] },
    ]);
    expect(overview.coverage.partial).toBe(true);
    expect(overview.coverage.notes).toContain("shared-path scan capped at 2 of 4 seats");
  });

  it("notes siblings whose git read failed instead of failing the overview", async () => {
    const path = await registryPath(registryRows());
    const deps = fixtureDeps();
    const failing: SeatChangesDeps = {
      git: async (args, cwd) => {
        if (cwd === SIBLING) throw new Error("spawn ENOENT");
        return deps.git(args, cwd);
      },
    };
    const overview = await getSeatChanges(SEAT, path, failing);
    expect(overview.sharedPaths).toEqual([]);
    expect(overview.coverage.partial).toBe(true);
    expect(overview.coverage.notes).toContain(
      'shared-path scan skipped for seat "test-project-w5": git failed',
    );
  });
});

describe("seat-changes file diff", () => {
  it("returns a bounded unified diff that cuts at a line boundary", async () => {
    const path = await registryPath(registryRows());
    const overview = await getSeatChanges(SEAT, path, fixtureDeps(), {
      path: "src/a.ts",
      diffByteCap: 48,
    });
    expect(overview.file).toMatchObject({
      path: "src/a.ts",
      available: true,
      binary: false,
      untracked: false,
      truncated: true,
      byteCap: 48,
    });
    const diff = overview.file?.diff ?? "";
    expect(Buffer.byteLength(diff, "utf8")).toBeLessThanOrEqual(48);
    expect(diff.endsWith("--- a/src/a.ts\n")).toBe(true);
    expect(overview.coverage.partial).toBe(true);
  });

  it("cuts a truncated diff at a valid UTF-8 boundary, never exceeding the cap", async () => {
    const path = await registryPath(registryRows());
    const deps = fixtureDeps({
      "diff --no-ext-diff --no-textconv HEAD -- :(literal)src/i18n.ts": ok(
        "abcdefghijklñmnop\n",
      ),
    });
    const overview = await getSeatChanges(SEAT, path, deps, {
      path: "src/i18n.ts",
      diffByteCap: 13,
    });
    expect(overview.file?.truncated).toBe(true);
    // 12 ASCII bytes, then ñ (2 bytes) straddling the 13-byte cut: a raw cut
    // decodes to a 3-byte replacement, re-encoding to 15 bytes over the cap.
    expect(overview.file?.diff).toBe("abcdefghijkl");
    expect(Buffer.byteLength(overview.file?.diff ?? "", "utf8")).toBeLessThanOrEqual(13);
    expect(overview.file?.diff).not.toContain("\uFFFD");
  });

  it("reports a binary path with git's own differ line", async () => {
    const path = await registryPath(registryRows());
    const deps = fixtureDeps({
      "diff --no-ext-diff --no-textconv HEAD -- :(literal)assets/img.png": ok(
        "diff --git a/assets/img.png b/assets/img.png\n" +
          "Binary files a/assets/img.png and b/assets/img.png differ\n",
      ),
    });
    const overview = await getSeatChanges(SEAT, path, deps, { path: "assets/img.png" });
    expect(overview.file).toMatchObject({
      path: "assets/img.png",
      available: true,
      binary: true,
      truncated: false,
    });
    expect(overview.file?.diff).toContain("Binary files a/assets/img.png and b/assets/img.png differ");
  });

  it("reports an untracked path as unavailable without running diff", async () => {
    const path = await registryPath(registryRows());
    const deps = fixtureDeps();
    const overview = await getSeatChanges(SEAT, path, deps, { path: "notes.txt" });
    expect(overview.file).toMatchObject({
      path: "notes.txt",
      available: false,
      untracked: true,
      diff: "",
      truncated: false,
    });
    expect(deps.calls.some((call) => call.args[0] === "diff" && call.args.includes("HEAD"))).toBe(
      false,
    );
  });

  it("reports a clean tracked path as available with an empty diff", async () => {
    const path = await registryPath(registryRows());
    const deps = fixtureDeps({
      "diff --no-ext-diff --no-textconv HEAD -- :(literal)src/clean.ts": ok(""),
    });
    const overview = await getSeatChanges(SEAT, path, deps, { path: "src/clean.ts" });
    expect(overview.file).toMatchObject({
      path: "src/clean.ts",
      available: true,
      binary: false,
      untracked: false,
      diff: "",
      truncated: false,
      byteCap: SEAT_CHANGES_DIFF_BYTE_CAP,
    });
  });

  it("passes the selected path to git as a literal pathspec after --", async () => {
    const path = await registryPath(registryRows());
    const deps = fixtureDeps();
    await getSeatChanges(SEAT, path, deps, { path: "file[1].txt" });
    const diffCall = deps.calls.find(
      (call) => call.args[0] === "diff" && call.args.includes("HEAD"),
    );
    expect(diffCall?.args).toEqual([
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "HEAD",
      "--",
      ":(literal)file[1].txt",
    ]);
  });
});

function gitAvailable(): boolean {
  try {
    return spawnSync("git", ["--version"], { env: fixtureGitEnv, encoding: "utf8" }).status === 0;
  } catch {
    return false;
  }
}

const itRealGit = gitAvailable() ? it : it.skip;

describe("seat-changes against real git", () => {
  function runGit(args: string[], cwd: string): void {
    const result = spawnSync("git", args, { cwd, env: fixtureGitEnv, encoding: "utf8" });
    if (result.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    }
  }

  function realGitDeps(): SeatChangesDeps {
    return {
      git: async (args, cwd) => {
        const result = spawnSync("git", args, { cwd, env: fixtureGitEnv, encoding: "utf8" });
        return {
          stdout: result.stdout ?? "",
          stderr: result.stderr ?? "",
          exitCode: result.status ?? 1,
        };
      },
    };
  }

  itRealGit("reads ahead/behind, untracked vs ignored, binary and renames from a real worktree", async () => {
    const dir = await mkdtemp(join(tmpdir(), "meridian-seat-changes-real-"));
    tempDirs.push(dir);
    const repoDir = join(dir, "repo");
    const seatDir = join(dir, "seat-w9");
    await mkdir(repoDir, { recursive: true });
    runGit(["init", "-b", "main"], repoDir);
    runGit(["config", "user.name", "Seat Changes Fixture"], repoDir);
    runGit(["config", "user.email", "fixture@meridian.local"], repoDir);
    await writeFile(join(repoDir, "a.txt"), "line one\nline two\nline three\n", "utf8");
    await writeFile(join(repoDir, "old-name.txt"), "rename me\n", "utf8");
    await writeFile(join(repoDir, "keep.txt"), "keep\n", "utf8");
    runGit(["add", "."], repoDir);
    runGit(["commit", "-m", "base"], repoDir);
    // Seat worktree branched at base; main moves on (behind), the seat
    // commits once (ahead). No checkout anywhere in this fixture.
    runGit(["worktree", "add", seatDir, "-b", "slot/w9"], repoDir);
    await writeFile(join(repoDir, "main.txt"), "main moved\n", "utf8");
    runGit(["add", "main.txt"], repoDir);
    runGit(["commit", "-m", "main moves on"], repoDir);
    await writeFile(join(seatDir, "keep.txt"), "keep\nseat change\n", "utf8");
    runGit(["add", "keep.txt"], seatDir);
    runGit(["commit", "-m", "seat commit"], seatDir);
    // Worktree state: unstaged edit, staged rename, staged binary,
    // untracked file, ignored files.
    await writeFile(join(seatDir, "a.txt"), "line one\nline two changed\nline three\nline four\n", "utf8");
    runGit(["mv", "old-name.txt", "new-name.txt"], seatDir);
    await writeFile(join(seatDir, "bin.dat"), Buffer.from([0, 1, 2, 3, 0, 255, 254, 253]));
    runGit(["add", "bin.dat"], seatDir);
    await writeFile(join(seatDir, "new-untracked.txt"), "untracked\n", "utf8");
    await writeFile(join(seatDir, ".gitignore"), "*.tmp\n", "utf8");
    await writeFile(join(seatDir, "ignored.tmp"), "ignored\n", "utf8");
    await writeFile(join(seatDir, "keep.tmp"), "ignored\n", "utf8");

    const registry = await registryPath([
      {
        name: "Fixture Project",
        folder: repoDir,
        workers: [{ id: "fixture-w9", folder: seatDir, label: "Worker 9" }],
      },
    ]);
    const overview = await getSeatChanges(seatDir, registry, realGitDeps());
    expect(overview.branch).toBe("slot/w9");
    expect(overview.base.ref).toBe("main");
    expect(overview.base.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(overview.ahead).toBe(1);
    expect(overview.behind).toBe(1);
    expect(overview.counts.untracked).toBe(2);
    expect(overview.counts.ignored).toBe(2);
    const byPath = new Map(overview.files.map((file) => [file.path, file]));
    expect(byPath.get("new-name.txt")).toMatchObject({
      status: "renamed",
      oldPath: "old-name.txt",
      staged: true,
    });
    expect(byPath.get("bin.dat")).toMatchObject({ binary: true });
    expect(byPath.get("bin.dat")?.additions).toBeNull();
    const a = byPath.get("a.txt");
    expect(a?.status).toBe("modified");
    expect(a?.additions).toBeGreaterThanOrEqual(1);
    expect(typeof a?.deletions).toBe("number");

    // Truncation and injection against the same real repo.
    const capped = await getSeatChanges(seatDir, registry, realGitDeps(), {
      fileCap: 2,
      path: "a.txt",
      diffByteCap: 64,
    });
    expect(capped.files).toHaveLength(2);
    expect(capped.truncation.totalFiles).toBeGreaterThanOrEqual(5);
    expect(capped.truncation.filesCapped).toBe(true);
    expect(capped.file?.path).toBe("a.txt");
    expect(capped.file?.available).toBe(true);
    expect(capped.file?.truncated).toBe(true);
    expect(Buffer.byteLength(capped.file?.diff ?? "", "utf8")).toBeLessThanOrEqual(64);
    await expectSeatChangesError(
      getSeatChanges(seatDir, registry, realGitDeps(), { path: "../escape.txt" }),
      "seat_changes_bad_path",
    );
  });
});
