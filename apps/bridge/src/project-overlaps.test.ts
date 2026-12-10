import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createBoundedGitRunner,
  getProjectOverlaps,
  handleProjectOverlapsRequest,
  PROJECT_OVERLAPS_SCHEMA,
  ProjectOverlapsError,
  projectOverlapsErrorResponse,
  type ProjectOverlapsGit,
  type ProjectOverlapsGitLimits,
  type ProjectOverlapsGitOutcome,
  type ProjectOverlapsResponse,
} from "./project-overlaps.js";
import { fixtureGitEnv, removeTestDirectory } from "./tests/workspace-fixtures.js";

const PROJECT = "C:\\dev\\demo";
const OTHER = "C:\\dev\\other";
const seatFolder = (n: number) => `${PROJECT}\\w${n}`;
const DEMO_COMMON = "C:/dev/demo/.git";
const OTHER_COMMON = "C:/dev/other/.git";
const BASE_SHA = "a".repeat(40);
const headSha = (n: number) => String(n).repeat(40).slice(0, 40);
const NOW = () => new Date("2026-10-10T12:00:00.000Z");
const READ_ONLY = ["--no-optional-locks", "-c", "core.fsmonitor=false"];

const ok = (stdout: string): ProjectOverlapsGitOutcome => ({ stdout, stderr: "", exitCode: 0 });
const fail = (stderr = ""): ProjectOverlapsGitOutcome => ({ stdout: "", stderr, exitCode: 1 });

function worker(n: number, folder = seatFolder(n)) {
  return { id: `demo-w${n}`, folder, label: `Worker ${n}` };
}

function rows(workers: unknown[] = [worker(1), worker(2), worker(3)]) {
  return [
    { key: "demo", name: "Demo", folder: PROJECT, workers },
    { key: "other", name: "Other", folder: OTHER, workers: [{ id: "other-w1", folder: `${OTHER}\\w1`, label: "Other 1" }] },
  ];
}

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => removeTestDirectory(dir)));
});

async function registryPath(value: unknown): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "meridian-project-overlaps-"));
  tempDirs.push(dir);
  const path = join(dir, "projects.json");
  await writeFile(path, JSON.stringify(value), "utf8");
  return path;
}

type Call = { args: string[]; cwd: string };

/** Scripted read-only git: per-folder status plus the project facts every scan reads. */
function fakeGit(
  status: Record<string, string>,
  overrides: Partial<{
    common: (cwd: string) => ProjectOverlapsGitOutcome;
    seatCommand: (args: string[], cwd: string) => Promise<ProjectOverlapsGitOutcome> | undefined;
  }> = {},
) {
  const calls: Call[] = [];
  const git: ProjectOverlapsGit = async (fullArgs, cwd) => {
    expect(fullArgs.slice(0, READ_ONLY.length)).toEqual(READ_ONLY);
    const args = fullArgs.slice(READ_ONLY.length);
    calls.push({ args, cwd });
    const custom = overrides.seatCommand?.(args, cwd);
    if (custom) return custom;
    const command = args.join(" ");
    if (command === "rev-parse --path-format=absolute --git-common-dir") {
      if (overrides.common) return overrides.common(cwd);
      return cwd.startsWith(OTHER) ? ok(`${OTHER_COMMON}\n`) : ok(`${DEMO_COMMON}\n`);
    }
    if (command === "config --type=bool --get core.ignorecase") return fail();
    if (command === "symbolic-ref --quiet --short refs/remotes/origin/HEAD") return fail();
    if (command === "rev-parse --verify --quiet main^{commit}") return ok(`${BASE_SHA}\n`);
    if (command === "symbolic-ref --quiet --short HEAD") return ok(`slot/${cwd.slice(-2)}\n`);
    if (command === "rev-parse --verify --quiet HEAD") return ok(`${headSha(Number(cwd.slice(-1)))}\n`);
    if (command === "status --porcelain=v1 --untracked-files=all -z") {
      const out = status[cwd];
      return out === undefined ? fail("fatal: not a git repository: C:\\secret\\path") : ok(out);
    }
    return fail(`unexpected ${command}`);
  };
  return { git, calls };
}

const statusCalls = (calls: Call[]) => calls.filter((call) => call.args[0] === "status");

/** The coverage invariants the UI transport enforces, checked on what the Bridge actually emits. */
function expectConsistent(result: ProjectOverlapsResponse) {
  const { coverage, seats } = result;
  expect(seats.length + coverage.omittedSeats).toBe(coverage.registeredSeats);
  expect(coverage.scannedSeats).toBe(seats.filter((seat) => seat.state === "scanned" || seat.state === "capped").length);
  if (!coverage.partial) {
    expect(coverage.omittedSeats).toBe(0);
    expect(seats.every((seat) => seat.state === "scanned")).toBe(true);
  }
}

describe("project overlaps scan", () => {
  it("dedups a path shared by three seats and keeps branch/head/base metadata", async () => {
    const { git, calls } = fakeGit({
      [seatFolder(1)]: " M src/shared.ts\0 M only-one.ts\0",
      [seatFolder(2)]: "M  src/shared.ts\0?? src/new.ts\0",
      [seatFolder(3)]: "MM src/shared.ts\0?? src/new.ts\0",
    });
    const result = await getProjectOverlaps("demo", await registryPath(rows()), git, { now: NOW });
    expect(result.schema).toBe(PROJECT_OVERLAPS_SCHEMA);
    expect(result.scope).toBe("worktree-vs-head");
    expect(result.generatedAt).toBe("2026-10-10T12:00:00.000Z");
    expect(result.overlaps).toEqual([
      { path: "src/shared.ts", seats: ["demo-w1", "demo-w2", "demo-w3"], renamed: false },
      { path: "src/new.ts", seats: ["demo-w2", "demo-w3"], renamed: false },
    ]);
    expect(result.seats[0]).toEqual({
      seatId: "demo-w1",
      label: "Worker 1",
      state: "scanned",
      branch: "slot/w1",
      detachedHead: false,
      headSha: headSha(1),
      base: { ref: "main", sha: BASE_SHA },
      changedPaths: 2,
      observedAt: "2026-10-10T12:00:00.000Z",
      note: null,
    });
    expect(result.coverage).toEqual({ registeredSeats: 3, scannedSeats: 3, omittedSeats: 0, partial: false, notes: [] });
    expectConsistent(result);
    // Each seat once; the project facts once.
    expect(statusCalls(calls).map((call) => call.cwd)).toEqual([seatFolder(1), seatFolder(2), seatFolder(3)]);
    expect(calls.filter((call) => call.cwd === PROJECT && call.args[0] === "config")).toHaveLength(1);
  });

  it("runs only read-only commands", async () => {
    const { git, calls } = fakeGit({ [seatFolder(1)]: "", [seatFolder(2)]: "", [seatFolder(3)]: "" });
    await getProjectOverlaps("demo", await registryPath(rows()), git, { now: NOW });
    expect(new Set(calls.map((call) => call.args[0]))).toEqual(new Set(["rev-parse", "config", "symbolic-ref", "status"]));
    expect(calls.filter((call) => call.args[0] === "config").every((call) => call.args.includes("--get"))).toBe(true);
  });

  it("counts renames under both names, and includes deletions and untracked files", async () => {
    const { git } = fakeGit({
      [seatFolder(1)]: "R  src/new-name.ts\0src/old-name.ts\0 D gone.ts\0?? draft.md\0",
      [seatFolder(2)]: " M src/old-name.ts\0 M gone.ts\0",
      [seatFolder(3)]: "?? draft.md\0C  copy.ts\0src/source.ts\0 M src/source-untouched.ts\0",
    });
    const result = await getProjectOverlaps("demo", await registryPath(rows()), git, { now: NOW });
    expect(result.overlaps).toEqual([
      { path: "draft.md", seats: ["demo-w1", "demo-w3"], renamed: false },
      { path: "gone.ts", seats: ["demo-w1", "demo-w2"], renamed: false },
      { path: "src/old-name.ts", seats: ["demo-w1", "demo-w2"], renamed: true },
    ]);
    // A copy changes only its new path; its unchanged source is not "changed".
    expect(result.seats[2]?.changedPaths).toBe(3);
    expect(result.seats[0]?.changedPaths).toBe(4);
  });

  it("follows the repository's case rules", async () => {
    const status = { [seatFolder(1)]: " M Src/App.ts\0", [seatFolder(2)]: " M src/app.ts\0", [seatFolder(3)]: "" };
    const sensitive = await getProjectOverlaps("demo", await registryPath(rows()), fakeGit(status).git, { now: NOW, ignoreCase: false });
    expect(sensitive.overlaps).toEqual([]);
    const insensitive = await getProjectOverlaps("demo", await registryPath(rows()), fakeGit(status).git, { now: NOW, ignoreCase: true });
    expect(insensitive.overlaps).toEqual([{ path: "Src/App.ts", seats: ["demo-w1", "demo-w2"], renamed: false }]);
    expect(insensitive.coverage.notes).toContain("1 shared path matched across letter case");
    expect(insensitive.coverage.partial).toBe(false);
    // Without an override the repository's own core.ignorecase decides; unset (exit 1, no output) is false.
    const configured = (answer: ProjectOverlapsGitOutcome) =>
      fakeGit(status, {
        seatCommand: (args) => (args.join(" ") === "config --type=bool --get core.ignorecase" ? Promise.resolve(answer) : undefined),
      }).git;
    expect((await getProjectOverlaps("demo", await registryPath(rows()), configured(ok("true\n")), { now: NOW })).overlaps).toHaveLength(1);
    const unset = await getProjectOverlaps("demo", await registryPath(rows()), configured(fail()), { now: NOW });
    expect(unset.overlaps).toEqual([]);
    expect(unset.coverage.partial).toBe(false);
  });

  it("never treats unknown case rules as known: a failed, timed-out or invalid lookup is partial", async () => {
    const status = { [seatFolder(1)]: " M Src/App.ts\0", [seatFolder(2)]: " M src/app.ts\0", [seatFolder(3)]: "" };
    const lookups: Array<[string, () => Promise<ProjectOverlapsGitOutcome>]> = [
      ["exit 128", async () => ({ stdout: "", stderr: "fatal: bad config line 3 in C:\\secret\\config", exitCode: 128 })],
      ["invalid value", async () => ok("maybe\n")],
      ["exit 1 with output", async () => ({ stdout: "odd\n", stderr: "", exitCode: 1 })],
      ["hung", () => new Promise<ProjectOverlapsGitOutcome>(() => {})],
    ];
    for (const [name, answer] of lookups) {
      const { git } = fakeGit(status, {
        seatCommand: (args) => (args.join(" ") === "config --type=bool --get core.ignorecase" ? answer() : undefined),
      });
      const result = await getProjectOverlaps("demo", await registryPath(rows()), git, { now: NOW, commandTimeoutMs: 20 });
      expect(result.overlaps, name).toEqual([{ path: "Src/App.ts", seats: ["demo-w1", "demo-w2"], renamed: false }]);
      expect(result.coverage.partial, name).toBe(true);
      expect(result.coverage.notes, name).toContain(
        "repository case rules (core.ignorecase) could not be read; paths were compared ignoring case",
      );
      expect(JSON.stringify(result)).not.toContain("secret");
      expectConsistent(result);
    }
  });

  it("preserves unusual literal paths", async () => {
    const odd = [`a b/$(rm -rf x)'q".ts`, "über/ñ.ts", "-leading.ts", "semi;colon|pipe&.ts"];
    const status = odd.map((path) => ` M ${path}\0`).join("");
    const { git } = fakeGit({ [seatFolder(1)]: status, [seatFolder(2)]: status, [seatFolder(3)]: "" });
    const result = await getProjectOverlaps("demo", await registryPath(rows()), git, { now: NOW });
    expect(result.overlaps.map((hit) => hit.path).sort()).toEqual([...odd].sort());
  });

  it("deduplicates registry seats and ignores invalid entries", async () => {
    const workers = [worker(1), worker(2), { ...worker(2), id: "demo-w2-again" }, { ...worker(1) }, { id: "x", folder: "relative\\w9" }, { id: 5 }, worker(3)];
    const { git, calls } = fakeGit({ [seatFolder(1)]: " M a.ts\0", [seatFolder(2)]: " M a.ts\0", [seatFolder(3)]: "" });
    const result = await getProjectOverlaps("demo", await registryPath(rows(workers)), git, { now: NOW });
    expect(result.seats.map((seat) => seat.seatId)).toEqual(["demo-w1", "demo-w2", "demo-w3"]);
    expect(statusCalls(calls)).toHaveLength(3);
    expect(result.coverage).toMatchObject({ registeredSeats: 7, scannedSeats: 3, omittedSeats: 4, partial: true });
    expect(result.coverage.notes).toEqual([
      "2 registry worker entries without a valid id and absolute folder ignored",
      "2 duplicate registry worker entries scanned once",
    ]);
    expectConsistent(result);
  });

  it("excludes other projects: their seats and worktrees of another repository", async () => {
    const workers = [worker(1), worker(2), { id: "demo-w4", folder: `${OTHER}\\w1`, label: "Stray" }];
    const shared = " M shared.ts\0";
    const { git, calls } = fakeGit({ [seatFolder(1)]: shared, [seatFolder(2)]: "", [`${OTHER}\\w1`]: shared });
    const result = await getProjectOverlaps("demo", await registryPath(rows(workers)), git, { now: NOW });
    expect(result.overlaps).toEqual([]);
    expect(result.seats[2]).toMatchObject({ seatId: "demo-w4", state: "failed", note: "not a worktree of this project's repository; excluded" });
    expect(statusCalls(calls).map((call) => call.cwd)).toEqual([seatFolder(1), seatFolder(2)]);
    expect(result.coverage).toMatchObject({ registeredSeats: 3, scannedSeats: 2, omittedSeats: 0, partial: true });
    expectConsistent(result);
  });

  it("caps seats, per-seat paths and returned overlaps, marking the result partial", async () => {
    const many = Array.from({ length: 6 }, (_, i) => ` M f${i}.ts\0`).join("");
    const { git, calls } = fakeGit({ [seatFolder(1)]: many, [seatFolder(2)]: many, [seatFolder(3)]: many });
    const result = await getProjectOverlaps("demo", await registryPath(rows()), git, {
      now: NOW,
      seatCap: 2,
      seatPathCap: 4,
      overlapCap: 3,
    });
    expect(statusCalls(calls)).toHaveLength(2);
    // Seats beyond the cap are counted, not listed.
    expect(result.seats.map((seat) => seat.state)).toEqual(["capped", "capped"]);
    expect(result.overlaps.map((hit) => hit.path)).toEqual(["f0.ts", "f1.ts", "f2.ts"]);
    expect(result.coverage).toEqual({
      registeredSeats: 3,
      scannedSeats: 2,
      omittedSeats: 1,
      partial: true,
      notes: [
        "seat list capped at 2: 1 further registry worker entry was not inspected or scanned",
        "2 seats had more than 4 changed paths",
        "showing 3 of 4 shared paths",
      ],
    });
    expectConsistent(result);
  });

  it("bounds a huge registry: size-capped before parsing, workers counted not materialized", async () => {
    const otherRows = Array.from({ length: 4_000 }, (_, i) => ({
      key: `other-${i}`,
      name: `Other ${i}`,
      folder: `C:\\dev\\other-${i}`,
      workers: [{ id: `other-${i}-w1`, folder: `C:\\dev\\other-${i}\\w1`, label: "secret other project" }],
    }));
    const workers = Array.from({ length: 4_000 }, (_, i) => worker(i + 1));
    const registry = await registryPath([...otherRows, rows(workers)[0]]);
    const { git, calls } = fakeGit({ [seatFolder(1)]: " M a.ts\0" });
    const started = Date.now();
    const result = await getProjectOverlaps("demo", registry, git, { now: NOW, seatCap: 1 });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.seats.map((seat) => seat.seatId)).toEqual(["demo-w1"]);
    expect(result.coverage).toEqual({
      registeredSeats: 4_000,
      scannedSeats: 1,
      omittedSeats: 3_999,
      partial: true,
      notes: ["seat list capped at 1: 3999 further registry worker entries were not inspected or scanned"],
    });
    expect(statusCalls(calls)).toHaveLength(1);
    const body = JSON.stringify(result);
    expect(body.length).toBeLessThan(2_000);
    expect(body).not.toContain("other");
    expectConsistent(result);

    const tooLarge = await getProjectOverlaps("demo", registry, git, { registryMaxBytes: 64 * 1024 }).catch((e: unknown) => e);
    expect(projectOverlapsErrorResponse(tooLarge)).toEqual({
      status: 503,
      body: { error: "Project registry unavailable (too-large).", code: "project_overlaps_registry_unavailable" },
    });
  });

  it("inspects a bounded number of worker entries even when they are all invalid", async () => {
    const junk = Array.from({ length: 1_000 }, (_, i) => ({ id: `bad-${i}`, folder: "relative" }));
    const { git, calls } = fakeGit({});
    const result = await getProjectOverlaps("demo", await registryPath(rows(junk)), git, { now: NOW, seatCap: 2 });
    expect(result.seats).toEqual([]);
    expect(result.coverage).toMatchObject({ registeredSeats: 1_000, scannedSeats: 0, omittedSeats: 1_000, partial: true });
    expect(result.coverage.notes).toEqual([
      "8 registry worker entries without a valid id and absolute folder ignored",
      "seat list capped at 2: 992 further registry worker entries were not inspected or scanned",
    ]);
    expect(statusCalls(calls)).toEqual([]);
    expectConsistent(result);
  });

  it("scans at most two seats at a time and each seat once", async () => {
    let active = 0;
    let peak = 0;
    const workers = Array.from({ length: 6 }, (_, i) => worker(i + 1));
    const status = Object.fromEntries(workers.map((seat) => [seat.folder, " M same.ts\0"]));
    const { git, calls } = fakeGit(status, {
      seatCommand: (args, cwd) => {
        if (args[0] !== "status") return undefined;
        active += 1;
        peak = Math.max(peak, active);
        return new Promise((resolve) =>
          setTimeout(() => {
            active -= 1;
            resolve(ok(status[cwd] ?? ""));
          }, 5),
        );
      },
    });
    const result = await getProjectOverlaps("demo", await registryPath(rows(workers)), git, { now: NOW });
    expect(peak).toBe(2);
    expect(statusCalls(calls)).toHaveLength(6);
    expect(result.overlaps[0]?.seats).toHaveLength(6);
  });

  it("bounds each command: a hung or oversized git marks the seat failed without leaking stderr", async () => {
    const { git } = fakeGit(
      { [seatFolder(1)]: " M a.ts\0", [seatFolder(2)]: " M a.ts\0", [seatFolder(3)]: " M a.ts\0" },
      {
        seatCommand: (args, cwd) => {
          if (args[0] !== "status") return undefined;
          if (cwd === seatFolder(2)) return new Promise(() => {});
          if (cwd === seatFolder(3)) return Promise.resolve(ok(" M a.ts\0".repeat(100)));
          return undefined;
        },
      },
    );
    const result = await getProjectOverlaps("demo", await registryPath(rows()), git, {
      now: NOW,
      commandTimeoutMs: 20,
      maxOutputBytes: 64,
    });
    expect(result.seats.map((seat) => seat.state)).toEqual(["scanned", "failed", "failed"]);
    expect(result.overlaps).toEqual([]);
    expect(result.coverage.partial).toBe(true);
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("reports unreadable seats by fixed text only", async () => {
    const { git } = fakeGit({ [seatFolder(1)]: "" }, {
      common: (cwd) => (cwd === seatFolder(3) ? fail("fatal: C:\\secret\\token=abc") : ok(`${DEMO_COMMON}\n`)),
    });
    const result = await getProjectOverlaps("demo", await registryPath(rows()), git, { now: NOW });
    expect(result.seats.map((seat) => [seat.state, seat.note])).toEqual([
      ["scanned", null],
      ["failed", "git status failed or exceeded its time/output bound"],
      ["failed", "not a readable git worktree"],
    ]);
    expect(result.coverage.notes).toContain("2 seats could not be read");
    expect(JSON.stringify(result)).not.toMatch(/secret|token/);
  });

  it("holds one deadline over every command: nothing starts after it and running work is cancelled", async () => {
    // Every command takes 40 ms and ignores its signal; the whole scan has 20 ms.
    const registry = await registryPath(rows([worker(1)]));
    vi.useFakeTimers();
    try {
      const starts: Array<{ at: number; limits: ProjectOverlapsGitLimits }> = [];
      const begin = Date.now();
      const slow = fakeGit({ [seatFolder(1)]: "" });
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => { markStarted = resolve; });
      const git: ProjectOverlapsGit = (args, cwd, limits) => {
        starts.push({ at: Date.now() - begin, limits });
        markStarted();
        return new Promise((resolve) => setTimeout(() => resolve(slow.git(args, cwd, limits)), 40));
      };
      const pending = getProjectOverlaps("demo", registry, git, { now: NOW, deadlineMs: 20 });
      await started;
      await vi.advanceTimersByTimeAsync(20);
      const result = await pending;
      const elapsed = Date.now() - begin;
      expect(starts).toHaveLength(1);
      expect(starts[0]!.limits.timeoutMs).toBeLessThanOrEqual(20);
      expect(starts[0]!.limits.signal.aborted).toBe(true);
      expect(elapsed).toBeLessThan(150);
      expect(result.seats).toEqual([expect.objectContaining({ seatId: "demo-w1", state: "skipped" })]);
      expect(result.coverage).toMatchObject({ registeredSeats: 1, scannedSeats: 0, omittedSeats: 0, partial: true });
      expect(result.coverage.notes).toContain("scan deadline of 20 ms reached; work still running was cancelled");
      expectConsistent(result);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cuts a seat mid-scan at the deadline: later seats never start, the cut seat is not read", async () => {
    const workers = [worker(1), worker(2), worker(3)];
    const registry = await registryPath(rows(workers));
    vi.useFakeTimers();
    try {
      const begin = Date.now();
      const statusStarts: number[] = [];
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => { markStarted = resolve; });
      const { git, calls } = fakeGit(Object.fromEntries(workers.map((seat) => [seat.folder, ""])), {
        seatCommand: (args) => {
          if (args[0] !== "status") return undefined;
          statusStarts.push(Date.now() - begin);
          markStarted();
          return new Promise((resolve) => setTimeout(() => resolve(ok("")), 200));
        },
      });
      const pending = getProjectOverlaps("demo", registry, git, {
        now: NOW,
        concurrency: 1,
        deadlineMs: 60,
      });
      await started;
      await vi.advanceTimersByTimeAsync(60);
      const result = await pending;
      const elapsed = Date.now() - begin;
      expect(statusCalls(calls)).toHaveLength(1);
      expect(statusStarts.every((at) => at < 60)).toBe(true);
      expect(elapsed).toBeLessThan(180);
      expect(result.seats.map((seat) => seat.state)).toEqual(["skipped", "skipped", "skipped"]);
      expect(calls.filter((call) => call.cwd === seatFolder(2))).toEqual([]);
      expect(result.coverage.partial).toBe(true);
      expectConsistent(result);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts: no further seats start and the call rejects", async () => {
    const controller = new AbortController();
    const { git, calls } = fakeGit({ [seatFolder(1)]: "", [seatFolder(2)]: "", [seatFolder(3)]: "" }, {
      seatCommand: (args) => {
        if (args[0] !== "status") return undefined;
        controller.abort();
        return Promise.resolve(ok(""));
      },
    });
    await expect(
      getProjectOverlaps("demo", await registryPath(rows()), git, { now: NOW, concurrency: 1, signal: controller.signal }),
    ).rejects.toMatchObject({ code: "project_overlaps_aborted" });
    expect(statusCalls(calls)).toHaveLength(1);
  });

  it("keeps a clean project complete and empty", async () => {
    const { git } = fakeGit({ [seatFolder(1)]: "", [seatFolder(2)]: "", [seatFolder(3)]: "" });
    const result = await getProjectOverlaps("demo", await registryPath(rows()), git, { now: NOW });
    expect(result.overlaps).toEqual([]);
    expect(result.coverage).toEqual({ registeredSeats: 3, scannedSeats: 3, omittedSeats: 0, partial: false, notes: [] });
    expectConsistent(result);
  });

  it("fails closed on invalid keys, unknown projects and an unreadable registry", async () => {
    const { git, calls } = fakeGit({});
    const registry = await registryPath(rows());
    await expect(getProjectOverlaps("Demo", registry, git)).rejects.toMatchObject({ code: "project_overlaps_invalid_request" });
    await expect(getProjectOverlaps("missing", registry, git)).rejects.toMatchObject({ code: "project_overlaps_unknown_project" });
    const twice = await registryPath([...rows(), rows()[0]]);
    await expect(getProjectOverlaps("demo", twice, git)).rejects.toMatchObject({ code: "project_overlaps_unknown_project" });
    const missing = join(tmpdir(), "meridian-project-overlaps-missing", "projects.json");
    const error = await getProjectOverlaps("demo", missing, git).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProjectOverlapsError);
    const answer = projectOverlapsErrorResponse(error);
    expect(answer).toEqual({
      status: 503,
      body: { error: "Project registry unavailable (missing).", code: "project_overlaps_registry_unavailable" },
    });
    expect(calls).toEqual([]);
  });
});

describe("project overlaps request", () => {
  it("accepts exactly one project parameter", async () => {
    const { git } = fakeGit({ [seatFolder(1)]: "", [seatFolder(2)]: "", [seatFolder(3)]: "" });
    const registry = await registryPath(rows());
    const ask = (query: string) => handleProjectOverlapsRequest(new URL(`http://bridge/project-overlaps${query}`), registry, git, { now: NOW });
    for (const query of ["", "?project=", "?project=demo&project=demo", "?project=demo&folder=C:/x"]) {
      expect(await ask(query)).toMatchObject({ status: 400, body: { code: "project_overlaps_invalid_request" } });
    }
    expect(await ask("?project=nope")).toEqual({ status: 404, body: { error: "Unknown project.", code: "project_overlaps_unknown_project" } });
    const good = await ask("?project=demo");
    expect(good.status).toBe(200);
    expect(good.body).toMatchObject({ schema: PROJECT_OVERLAPS_SCHEMA, projectKey: "demo" });
  });

  it("answers unexpected failures opaquely", () => {
    expect(projectOverlapsErrorResponse(new Error("C:\\secret"))).toEqual({
      status: 500,
      body: { error: "Project overlap scan failed.", code: "project_overlaps_failed" },
    });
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

describe("project overlaps against real git", () => {
  const runGit = (args: string[], cwd: string) => {
    const result = spawnSync("git", args, { cwd, env: fixtureGitEnv, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    return result.stdout;
  };

  // `git hash-object --stdin` waits on its open stdin pipe forever: a real process that never ends by itself.
  const HANGS = ["hash-object", "--stdin"];

  itRealGit("the production runner kills a hung git on abort and on timeout", async () => {
    const runner = createBoundedGitRunner();
    const controller = new AbortController();
    let started = Date.now();
    const pending = runner(HANGS, tmpdir(), { timeoutMs: 60_000, maxOutputBytes: 1024, signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    expect((await pending).exitCode).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(5_000);
    started = Date.now();
    const timed = await runner(HANGS, tmpdir(), { timeoutMs: 100, maxOutputBytes: 1024, signal: new AbortController().signal });
    expect(timed.exitCode).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 20_000);

  itRealGit("the scan deadline kills a real git process still running", async () => {
    const real = createBoundedGitRunner();
    const fake = fakeGit({ [seatFolder(1)]: "" });
    let killed: Promise<ProjectOverlapsGitOutcome> | null = null;
    const git: ProjectOverlapsGit = (args, cwd, limits) => {
      if (args.includes("status")) {
        killed = real(HANGS, tmpdir(), limits);
        return killed;
      }
      return fake.git(args, cwd, limits);
    };
    const started = Date.now();
    const result = await getProjectOverlaps("demo", await registryPath(rows([worker(1)])), git, { now: NOW, deadlineMs: 300 });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(result.seats[0]?.state).toBe("skipped");
    expect(result.coverage.partial).toBe(true);
    expect(killed).not.toBeNull();
    const outcome = await Promise.race([killed!, new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000))]);
    expect(outcome?.exitCode).not.toBe(0);
  }, 20_000);

  itRealGit("finds shared renamed, deleted, untracked and oddly named paths across three worktrees", async () => {
    const dir = await mkdtemp(join(tmpdir(), "meridian-project-overlaps-real-"));
    tempDirs.push(dir);
    const repo = join(dir, "repo");
    await mkdir(repo, { recursive: true });
    runGit(["init", "-b", "main"], repo);
    runGit(["config", "user.name", "Overlap Fixture"], repo);
    runGit(["config", "user.email", "fixture@meridian.local"], repo);
    await writeFile(join(repo, "shared.txt"), "base\n", "utf8");
    await writeFile(join(repo, "old name.txt"), "rename me\n", "utf8");
    await writeFile(join(repo, "doomed.txt"), "delete me\n", "utf8");
    await writeFile(join(repo, "committed.txt"), "base\n", "utf8");
    runGit(["add", "."], repo);
    runGit(["commit", "-m", "base"], repo);
    const seats = [1, 2, 3].map((n) => join(dir, `repo-w${n}`));
    seats.forEach((seat, i) => runGit(["worktree", "add", seat, "-b", `slot/w${i + 1}`], repo));
    const [w1, w2, w3] = seats as [string, string, string];
    // Committed branch changes are out of scope even when two seats touch the same file.
    await writeFile(join(w1, "committed.txt"), "w1\n", "utf8");
    runGit(["commit", "-am", "w1 commit"], w1);
    await writeFile(join(w2, "committed.txt"), "w2\n", "utf8");
    runGit(["commit", "-am", "w2 commit"], w2);
    await writeFile(join(w1, "shared.txt"), "w1\n", "utf8");
    await writeFile(join(w2, "shared.txt"), "w2\n", "utf8");
    await writeFile(join(w3, "shared.txt"), "w3\n", "utf8");
    runGit(["mv", "old name.txt", "new name.txt"], w1);
    await writeFile(join(w2, "old name.txt"), "edited\n", "utf8");
    await rm(join(w1, "doomed.txt"));
    await writeFile(join(w3, "doomed.txt"), "edited\n", "utf8");
    await writeFile(join(w2, "$(odd) 'name'.md"), "untracked\n", "utf8");
    await writeFile(join(w3, "$(odd) 'name'.md"), "untracked\n", "utf8");
    const indexBefore = readFileSync(join(repo, ".git", "worktrees", "repo-w1", "index"));
    const registry = await registryPath([
      {
        key: "real",
        name: "Real",
        folder: repo,
        workers: seats.map((folder, i) => ({ id: `real-w${i + 1}`, folder, label: `Worker ${i + 1}` })),
      },
    ]);

    const result = await getProjectOverlaps("real", registry, createBoundedGitRunner(), { ignoreCase: false });

    expect(result.coverage).toEqual({ registeredSeats: 3, scannedSeats: 3, omittedSeats: 0, partial: false, notes: [] });
    expect(result.overlaps).toEqual([
      { path: "shared.txt", seats: ["real-w1", "real-w2", "real-w3"], renamed: false },
      { path: "$(odd) 'name'.md", seats: ["real-w2", "real-w3"], renamed: false },
      { path: "doomed.txt", seats: ["real-w1", "real-w3"], renamed: false },
      { path: "old name.txt", seats: ["real-w1", "real-w2"], renamed: true },
    ]);
    expect(result.seats.map((seat) => [seat.branch, seat.state, seat.base?.ref])).toEqual([
      ["slot/w1", "scanned", "main"],
      ["slot/w2", "scanned", "main"],
      ["slot/w3", "scanned", "main"],
    ]);
    expect(result.seats.every((seat) => seat.headSha?.length === 40 && seat.observedAt !== null)).toBe(true);
    expect(readFileSync(join(repo, ".git", "worktrees", "repo-w1", "index"))).toEqual(indexBefore);
  }, 30_000);
});
describe("project overlaps base-ref output bound", () => {
  const ORIGIN_HEAD = "symbolic-ref --quiet --short refs/remotes/origin/HEAD";

  function remoteHeadGit(head: string): { git: ProjectOverlapsGit; calls: Call[] } {
    const status = { [seatFolder(1)]: "", [seatFolder(2)]: "", [seatFolder(3)]: "" };
    return fakeGit(status, {
      seatCommand: (args) => {
        const command = args.join(" ");
        if (command === ORIGIN_HEAD) return Promise.resolve(ok(`${head}\n`));
        if (command === `rev-parse --verify --quiet ${head}^{commit}`) return Promise.resolve(ok(`${BASE_SHA}\n`));
        return undefined;
      },
    });
  }

  it("accepts a 256-char remote head into every seat base", async () => {
    const head = "r".repeat(256);
    const { git } = remoteHeadGit(head);
    const result = await getProjectOverlaps("demo", await registryPath(rows()), git, { now: NOW });
    expect(result.seats).toHaveLength(3);
    for (const seat of result.seats) {
      expect(seat.base).toEqual({ ref: head, sha: BASE_SHA });
    }
    expectConsistent(result);
  });

  it("rejects a 257-char remote head before any rev-parse or seat command", async () => {
    const head = "r".repeat(257);
    const { git, calls } = remoteHeadGit(head);
    const failure = await getProjectOverlaps("demo", await registryPath(rows()), git, { now: NOW }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ProjectOverlapsError);
    expect((failure as ProjectOverlapsError).code).toBe("project_overlaps_output_limit");
    expect((failure as ProjectOverlapsError).message).toBe("Project overlap output exceeded its bound.");
    const at = calls.findIndex((call) => call.args.join(" ") === ORIGIN_HEAD);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(calls.slice(at + 1)).toEqual([]);

    const answer = await handleProjectOverlapsRequest(
      new URL("http://127.0.0.1/project-overlaps?project=demo"),
      await registryPath(rows()),
      remoteHeadGit(head).git,
    );
    expect(answer.status).toBe(503);
    expect(answer.body).toEqual({ error: "Project overlap output exceeded its bound.", code: "project_overlaps_output_limit" });
    const text = JSON.stringify(answer.body);
    expect(text.length).toBeLessThan(200);
    expect(text).not.toContain("rrr");
  });
});
describe("project overlaps deadline classification", () => {
  type FakeTimer = {
    callback: (...args: unknown[]) => void;
    args: unknown[];
    due: number;
    cleared: boolean;
    fired: boolean;
  };

  /** Manual clock: timers only fire when the test fires them, so wake order is exact. */
  function installFakeClock() {
    const realNow = Date.now;
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    let clock = 1000;
    let globalTimer: FakeTimer | undefined;
    const timers: FakeTimer[] = [];
    Date.now = () => clock;
    globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay = 0, ...args: unknown[]) => {
      const timer: FakeTimer = { callback, args, due: clock + delay, cleared: false, fired: false };
      timers.push(timer);
      if (!globalTimer) globalTimer = timer;
      return timer as unknown as NodeJS.Timeout;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((timer: unknown) => {
      const found = timers.find((entry) => entry === timer);
      if (found) found.cleared = true;
      else realClear(timer as NodeJS.Timeout);
    }) as typeof clearTimeout;
    return {
      advance: (ms: number) => { clock += ms; },
      setClock: (value: number) => { clock = value; },
      global: () => {
        if (!globalTimer) throw new Error("no global timer");
        return globalTimer;
      },
      latest: () => {
        const timer = timers[timers.length - 1];
        if (!timer) throw new Error("no timer");
        return timer;
      },
      fire: (timer: FakeTimer) => {
        if (timer.cleared || timer.fired) throw new Error("timer not live");
        timer.fired = true;
        timer.callback(...timer.args);
      },
      restore: () => {
        Date.now = realNow;
        globalThis.setTimeout = realSet;
        globalThis.clearTimeout = realClear;
      },
    };
  }

  type FakeClock = ReturnType<typeof installFakeClock>;

  /** Metadata commands succeed on the fake clock; status hangs for the test to fire a timer. */
  function hangingStatusGit(
    clock: FakeClock,
    project: string,
    onStatus: (commandTimer: FakeTimer, limits: ProjectOverlapsGitLimits) => Promise<ProjectOverlapsGitOutcome>,
  ): ProjectOverlapsGit {
    return async (fullArgs, cwd, limits) => {
      const args = fullArgs.slice(3);
      if (args[0] === "status") return onStatus(clock.latest(), limits);
      clock.advance(1);
      if (args.includes("--git-common-dir")) return ok(`${project}/.git\n`);
      if (args[0] === "config") return ok("false\n");
      if (args[0] === "symbolic-ref") return ok(args.at(-1) === "HEAD" ? "slot/w1\n" : "origin/main\n");
      if (args[0] === "rev-parse") return ok(`${BASE_SHA}\n`);
      throw new Error(`unexpected ${args.join(" ")}`);
    };
  }

  it.each(["clipped-command-first", "global-first"] as const)(
    "reports skipped with deadline coverage when the %s timer fires at the scan deadline",
    async (ordering) => {
      const clock = installFakeClock();
      try {
        const registry = await registryPath(rows([worker(1)]));
        let statusSeen = false;
        let runnerAbort = false;
        const git = hangingStatusGit(clock, PROJECT, (commandTimer, limits) => {
          statusSeen = true;
          expect(commandTimer.due).toBe(clock.global().due);
          expect(limits.timeoutMs).toBeLessThan(30000);
          return new Promise<ProjectOverlapsGitOutcome>((resolve) => {
            limits.signal.addEventListener("abort", () => {
              runnerAbort = true;
              resolve({ stdout: "", stderr: "", exitCode: -1 });
            }, { once: true });
            queueMicrotask(() => {
              clock.setClock(clock.global().due);
              clock.fire(ordering === "global-first" ? clock.global() : commandTimer);
            });
          });
        });
        const result = await getProjectOverlaps("demo", registry, git, {
          deadlineMs: 30,
          commandTimeoutMs: 30000,
          now: NOW,
        });
        expect(result.seats[0]?.state).toBe("skipped");
        expect(result.coverage.partial).toBe(true);
        expect(result.coverage.notes.some((note) => note.includes("scan deadline"))).toBe(true);
        expect(statusSeen).toBe(true);
        expect(runnerAbort).toBe(true);
        expect(clock.global().cleared).toBe(true);
      } finally {
        clock.restore();
      }
    },
  );

  it("keeps an ordinary shorter command timeout as failed, not skipped", async () => {
    const clock = installFakeClock();
    try {
      const registry = await registryPath(rows([worker(1)]));
      const git = hangingStatusGit(clock, PROJECT, (commandTimer, limits) => {
        expect(commandTimer.due).toBeLessThan(clock.global().due);
        return new Promise<ProjectOverlapsGitOutcome>((resolve) => {
          limits.signal.addEventListener("abort", () => resolve(fail("timed out")), { once: true });
          queueMicrotask(() => {
            clock.setClock(commandTimer.due);
            clock.fire(commandTimer);
          });
        });
      });
      const result = await getProjectOverlaps("demo", registry, git, {
        deadlineMs: 60000,
        commandTimeoutMs: 50,
        now: NOW,
      });
      expect(result.seats[0]?.state).toBe("failed");
      expect(result.coverage.partial).toBe(true);
      expect(result.coverage.notes.some((note) => note.includes("scan deadline"))).toBe(false);
      expect(result.coverage.notes.some((note) => note.includes("could not be read"))).toBe(true);
      expect(clock.global().fired).toBe(false);
      expect(clock.global().cleared).toBe(true);
    } finally {
      clock.restore();
    }
  });
});
