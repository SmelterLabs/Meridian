import { describe, vi, it, expect, afterEach } from "vitest";
import {
  installCommandForSeat,
  runSetup,
  type WorkerSetupDeps,
  seedOpencodeConfig,
} from "../registry-setup.js";
import { makeDeps, baseEntry, SEED_JSON } from "./tests/test-helpers.js";
import { mkdtemp, writeFile, access, readFile, rm, mkdir, symlink } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { meridianOpencodeSeedPath } from "../seat-seed.js";
import { removeTestDirectory } from "../tests/workspace-fixtures.js";

/* ------------------------------------------------------------------ */
/*  installCommandForSeat                                             */
/* ------------------------------------------------------------------ */
describe("installCommandForSeat", () => {
  const filesWith = (...names: string[]) => ({
    exists: vi.fn(async (name: string) => names.includes(name)),
  });

  it("pnpm-lock.yaml → pnpm install, in the cmd.exe /C shape on win32", async () => {
    expect(await installCommandForSeat(filesWith("pnpm-lock.yaml"), "win32")).toEqual({
      command: "cmd.exe",
      args: ["/C", "pnpm", "install"],
      label: "pnpm install",
    });
  });

  it("package-lock.json → npm ci", async () => {
    expect(await installCommandForSeat(filesWith("package-lock.json"), "win32")).toEqual({
      command: "cmd.exe",
      args: ["/C", "npm", "ci"],
      label: "npm ci",
    });
  });

  it("npm-shrinkwrap.json → npm ci", async () => {
    expect(await installCommandForSeat(filesWith("npm-shrinkwrap.json"), "linux")).toEqual({
      command: "npm",
      args: ["ci"],
      label: "npm ci",
    });
  });

  it("yarn.lock → yarn install --frozen-lockfile", async () => {
    expect(await installCommandForSeat(filesWith("yarn.lock"), "win32")).toEqual({
      command: "cmd.exe",
      args: ["/C", "yarn", "install", "--frozen-lockfile"],
      label: "yarn install --frozen-lockfile",
    });
  });

  it("bun.lockb and bun.lock → bun install", async () => {
    for (const lockfile of ["bun.lockb", "bun.lock"]) {
      expect(await installCommandForSeat(filesWith(lockfile), "linux")).toEqual({
        command: "bun",
        args: ["install"],
        label: "bun install",
      });
    }
  });

  it("no lockfile → npm install (win32 cmd.exe /C shape and plain)", async () => {
    expect(await installCommandForSeat(filesWith("package.json"), "win32")).toEqual({
      command: "cmd.exe",
      args: ["/C", "npm", "install"],
      label: "npm install",
    });
    expect(await installCommandForSeat(filesWith("package.json"), "darwin")).toEqual({
      command: "npm",
      args: ["install"],
      label: "npm install",
    });
  });

  it("pnpm-lock.yaml outranks every other lockfile in the folder", async () => {
    const install = await installCommandForSeat(
      filesWith("pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock"),
      "win32",
    );
    expect(install).toEqual({
      command: "cmd.exe",
      args: ["/C", "pnpm", "install"],
      label: "pnpm install",
    });
  });
});

/* ------------------------------------------------------------------ */
/*  runSetup                                                          */
/* ------------------------------------------------------------------ */
describe("runSetup", () => {
  it("pins cmd.exe /C pnpm install on win32", async () => {
    const spawnArgs = { argv: [] as string[] };
    const deps = makeDeps({
      platform: "win32",
      fs: {
        exists: vi.fn(async () => true),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      spawn: vi.fn((_cmd: string, args: string[]) => {
        spawnArgs.argv = [_cmd, ...args];
        return {
          pid: 1,
          kill: vi.fn(),
          on: vi.fn((event: string, cb: (...a: unknown[]) => void) => {
            if (event === "close") setTimeout(() => cb(0), 0);
          }),
          stdout: { on: vi.fn(), pipe: vi.fn() },
          stderr: { on: vi.fn(), pipe: vi.fn() },
        };
      }),
    });

    const signal = new AbortController().signal;
    await runSetup(baseEntry(), "C:\\dev\\seat", signal, deps);
    expect(spawnArgs.argv[0]).toBe("cmd.exe");
    expect(spawnArgs.argv.slice(1, 3)).toEqual(["/C", "pnpm"]);
    expect(spawnArgs.argv[3]).toBe("install");
  });

  it("runs plain pnpm on non-win32", async () => {
    const spawnArgs = { argv: [] as string[] };
    const deps = makeDeps({
      platform: "linux",
      fs: {
        exists: vi.fn(async () => true),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      spawn: vi.fn((cmd: string, args: string[]) => {
        spawnArgs.argv = [cmd, ...args];
        return {
          pid: 1,
          kill: vi.fn(),
          on: vi.fn((event: string, cb: (...a: unknown[]) => void) => {
            if (event === "close") setTimeout(() => cb(0), 0);
          }),
          stdout: { on: vi.fn(), pipe: vi.fn() },
          stderr: { on: vi.fn(), pipe: vi.fn() },
        };
      }),
    });

    const signal = new AbortController().signal;
    await runSetup(baseEntry(), "/tmp/seat", signal, deps);
    expect(spawnArgs.argv[0]).toBe("pnpm");
    expect(spawnArgs.argv[1]).toBe("install");
  });

  it("succeeds with no package.json — nothing run", async () => {
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async () => false),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
    });
    const signal = new AbortController().signal;
    const report = await runSetup(baseEntry(), "C:\\dev\\seat", signal, deps);
    expect(report.status).toBe("succeeded");
    expect(report.completed).toContain("dependencies");
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it("times out after 10 minutes", async () => {
    let elapsed = 0;
    const deps = makeDeps({
      now: vi.fn(() => {
        elapsed += 600_000;
        return elapsed;
      }),
      fs: {
        exists: vi.fn(async () => true),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      spawn: vi.fn(() => ({
        pid: 1,
        kill: vi.fn(),
        on: vi.fn(),
        stdout: { on: vi.fn(), pipe: vi.fn() },
        stderr: { on: vi.fn(), pipe: vi.fn() },
      })),
    });
    const signal = new AbortController().signal;
    const report = await runSetup(baseEntry(), "C:\\dev\\seat", signal, deps);
    expect(report.status).toBe("timed_out");
    expect(report.failed).toBe("dependencies");
  });

  it("cancels via AbortSignal", async () => {
    const controller = new AbortController();
    const deps = makeDeps({
      now: vi.fn(() => 0),
      fs: {
        exists: vi.fn(async () => true),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      spawn: vi.fn(() => ({
        pid: 1,
        kill: vi.fn(),
        on: vi.fn(),
        stdout: { on: vi.fn(), pipe: vi.fn() },
        stderr: { on: vi.fn(), pipe: vi.fn() },
      })),
    });
    controller.abort();
    const report = await runSetup(baseEntry(), "C:\\dev\\seat", controller.signal, deps);
    expect(report.status).toBe("cancelled");
  });

  it("caps stdout and stderr tails to 4096 bytes", async () => {
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async () => true),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      spawn: vi.fn(() => ({
        pid: 1,
        kill: vi.fn(),
        on: vi.fn((event: string, cb: (...a: unknown[]) => void) => {
          if (event === "close") setTimeout(() => cb(0), 0);
        }),
        stdout: {
          on: vi.fn((event: string, cb: (...a: unknown[]) => void) => {
            if (event === "data") {
              const buf = Buffer.alloc(8192, "x");
              cb(buf);
            }
          }),
          pipe: vi.fn(),
        },
        stderr: {
          on: vi.fn((event: string, cb: (...a: unknown[]) => void) => {
            if (event === "data") {
              const buf = Buffer.alloc(8192, "y");
              cb(buf);
            }
          }),
          pipe: vi.fn(),
        },
      })),
    });
    const signal = new AbortController().signal;
    const report = await runSetup(baseEntry(), "C:\\dev\\seat", signal, deps);
    expect(report.stdoutTail.length).toBeLessThanOrEqual(4096);
    expect(report.stderrTail.length).toBeLessThanOrEqual(4096);
  });
});

describe("runSetup + prepareSeat", () => {
  it("runs meridian.yaml setup commands instead of pnpm install when uncovered", async () => {
    const main = await mkdtemp(join(tmpdir(), "registry-setup-atlas-main-"));
    const seat = await mkdtemp(join(tmpdir(), "registry-setup-atlas-seat-"));
    // No node_modules anywhere → nothing to link → deps uncovered, so the
    // meridian.yaml setup command must run instead of the default pnpm install.
    await writeFile(join(seat, "package.json"), "{}", "utf8");
    await writeFile(
      join(main, "meridian.yaml"),
      "seat:\n  sharedDirectories: [node_modules]\n  setup: [\"pnpm install --frozen-lockfile\"]\n",
      "utf8",
    );

    const spawned: { command: string; args: string[] }[] = [];
    const deps = makeDeps({
      platform: "win32",
      fs: {
        exists: (p: string) => access(p).then(() => true, () => false),
        readFile: (p: string, enc: string) =>
          readFile(p, enc as BufferEncoding),
        writeFile,
        unlink: rm,
      },
      spawn: vi.fn((command: string, args: string[]) => {
        spawned.push({ command, args });
        return {
          pid: 1,
          kill: vi.fn(),
          on: vi.fn((event: string, cb: (...a: unknown[]) => void) => {
            if (event === "close") setTimeout(() => cb(0), 0);
          }),
          stdout: { on: vi.fn(), pipe: vi.fn() },
          stderr: { on: vi.fn(), pipe: vi.fn() },
        };
      }),
    });

    const project = baseEntry({ folder: main });
    const report = await runSetup(
      project,
      seat,
      new AbortController().signal,
      deps,
    );

    expect(report.status).toBe("succeeded");
    expect(report.completed).toContain("dependencies");
    expect(spawned).toEqual([
      { command: "cmd.exe", args: ["/C", "pnpm", "install", "--frozen-lockfile"] },
    ]);
    await removeTestDirectory(main);
    await removeTestDirectory(seat);
  });

  it("seeds opencode.json via the prepareSeat fallback when no config files exist", async () => {
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async () => false),
        readFile: vi.fn(async () => SEED_JSON),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
    });
    const signal = new AbortController().signal;
    const report = await runSetup(
      baseEntry(),
      "C:\\dev\\seat",
      signal,
      deps,
      { harness: "opencode" },
    );
    expect(report.status).toBe("succeeded");
    expect(deps.fs.writeFile).toHaveBeenCalledWith(
      "C:\\dev\\seat\\opencode.json",
      SEED_JSON,
      "utf8",
    );
  });

  it("propagates seat-prepare-failed when prepareSeat fails", async () => {
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async (p: string) => p.endsWith("meridian.yaml")),
        readFile: vi.fn(async () => "foo: bar\n"),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
    });
    const signal = new AbortController().signal;
    const err = (await runSetup(
      baseEntry(),
      "C:\\dev\\seat",
      signal,
      deps,
    ).catch((e: unknown) => e)) as {
      code?: string;
      seat?: unknown;
    };
    expect(err.code).toBe("seat-prepare-failed");
    expect(err.seat).toBeDefined();
  });

  const seededDirs: string[] = [];
  async function seededTmp(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    seededDirs.push(dir);
    return dir;
  }
  afterEach(async () => {
    while (seededDirs.length > 0) {
      const dir = seededDirs.pop();
      if (dir !== undefined) {
        await removeTestDirectory(dir);
      }
    }
  });

  function makeSeededDeps(platform: string = "win32"): {
    deps: WorkerSetupDeps;
    spawned: { command: string; args: string[] }[];
  } {
    const spawned: { command: string; args: string[] }[] = [];
    const deps = makeDeps({
      platform,
      fs: {
        exists: (p: string) => access(p).then(() => true, () => false),
        readFile: (p: string, enc: string) =>
          readFile(p, enc as BufferEncoding),
        writeFile,
        unlink: rm,
        mkdir: async (dir: string) => {
          await mkdir(dir, { recursive: true });
        },
        symlink,
      },
      spawn: vi.fn((command: string, args: string[]) => {
        spawned.push({ command, args });
        return {
          pid: 1,
          kill: vi.fn(),
          on: vi.fn((event: string, cb: (...a: unknown[]) => void) => {
            if (event === "close") setTimeout(() => cb(0), 0);
          }),
          stdout: { on: vi.fn(), pipe: vi.fn() },
          stderr: { on: vi.fn(), pipe: vi.fn() },
        };
      }),
    });
    return { deps, spawned };
  }

  it("skips the default install when meridian.yaml sharedDirectories covers node_modules", async () => {
    const main = await seededTmp("registry-setup-cover-main-");
    const seat = await seededTmp("registry-setup-cover-seat-");
    await mkdir(join(main, "node_modules"), { recursive: true });
    await writeFile(join(main, "node_modules", "pkg.js"), "1", "utf8");
    await writeFile(join(seat, "package.json"), "{}", "utf8");
    await writeFile(
      join(main, "meridian.yaml"),
      "seat:\n  sharedDirectories: [node_modules]\n",
      "utf8",
    );

    const { deps, spawned } = makeSeededDeps();
    const report = await runSetup(
      baseEntry({ folder: main }),
      seat,
      new AbortController().signal,
      deps,
    );

    expect(report.status).toBe("succeeded");
    expect(report.completed).toEqual(["dependencies"]);
    expect(spawned).toEqual([]);
    expect(report.stdoutTail).toMatch(/copied \d+/);
    expect(report.stdoutTail).toMatch(/linked \d+/);
    expect(report.stdoutTail).toMatch(/ran \d+/);
  });

  it("runs meridian.yaml seat.setup when no shared directory is defined", async () => {
    const main = await seededTmp("registry-setup-setup-main-");
    const seat = await seededTmp("registry-setup-setup-seat-");
    await writeFile(join(seat, "package.json"), "{}", "utf8");
    await writeFile(
      join(main, "meridian.yaml"),
      "seat:\n  setup: [\"pnpm install --frozen-lockfile\"]\n",
      "utf8",
    );

    const { deps, spawned } = makeSeededDeps();
    const report = await runSetup(
      baseEntry({ folder: main }),
      seat,
      new AbortController().signal,
      deps,
    );

    expect(report.status).toBe("succeeded");
    expect(report.completed).toContain("dependencies");
    expect(spawned).toEqual([
      {
        command: "cmd.exe",
        args: ["/C", "pnpm", "install", "--frozen-lockfile"],
      },
    ]);
  });

  it("spawns the no-lockfile default (npm install) when there is no meridian.yaml and package.json is present", async () => {
    const main = await seededTmp("registry-setup-default-main-");
    const seat = await seededTmp("registry-setup-default-seat-");
    await writeFile(join(seat, "package.json"), "{}", "utf8");

    const { deps, spawned } = makeSeededDeps();
    const report = await runSetup(
      baseEntry({ folder: main }),
      seat,
      new AbortController().signal,
      deps,
    );

    expect(report.status).toBe("succeeded");
    expect(report.completed).toContain("dependencies");
    expect(spawned).toEqual([
      { command: "cmd.exe", args: ["/C", "npm", "install"] },
    ]);
  });

  it("runs npm ci for a seat whose lockfile is package-lock.json, and names the install in a failed report", async () => {
    const main = await seededTmp("registry-setup-npmci-main-");
    const seat = await seededTmp("registry-setup-npmci-seat-");
    await writeFile(join(seat, "package.json"), "{}", "utf8");
    await writeFile(join(seat, "package-lock.json"), "{}", "utf8");

    const spawned: { command: string; args: string[] }[] = [];
    const { deps } = makeSeededDeps();
    deps.spawn = vi.fn((command: string, args: string[]) => {
      spawned.push({ command, args });
      return {
        pid: 1,
        kill: vi.fn(),
        on: vi.fn((event: string, cb: (...a: unknown[]) => void) => {
          if (event === "close") setTimeout(() => cb(1), 0);
        }),
        stdout: { on: vi.fn(), pipe: vi.fn() },
        stderr: { on: vi.fn(), pipe: vi.fn() },
      };
    });

    const report = await runSetup(
      baseEntry({ folder: main }),
      seat,
      new AbortController().signal,
      deps,
    );

    expect(spawned).toEqual([
      { command: "cmd.exe", args: ["/C", "npm", "ci"] },
    ]);
    expect(report.status).toBe("failed");
    expect(report.failed).toBe("dependencies");
    expect(report.stdoutTail.split("\n")[0]).toBe("ran: npm ci");
  });

  it("refuses the default install when seat node_modules is a junction", async () => {
    const main = await seededTmp("registry-setup-junc-main-");
    const seat = await seededTmp("registry-setup-junc-seat-");
    const target = await seededTmp("registry-setup-junc-target-");
    await writeFile(join(seat, "package.json"), "{}", "utf8");
    await mkdir(join(target, "pkg"), { recursive: true });
    await symlink(
      target,
      join(seat, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const { deps, spawned } = makeSeededDeps();
    const report = await runSetup(
      baseEntry({ folder: main }),
      seat,
      new AbortController().signal,
      deps,
    );

    expect(spawned).toEqual([]);
    expect(report.status).toBe("failed");
    expect(report.failed).toBe("dependencies");
    expect(`${report.stdoutTail} ${report.stderrTail}`).toMatch(
      /junction|symlink/i,
    );
  });

  it("runs meridian.yaml setup for a non-Node seat with no package.json (finding 9)", async () => {
    const main = await seededTmp("registry-setup-nonnode-main-");
    const seat = await seededTmp("registry-setup-nonnode-seat-");
    // No package.json anywhere: a Rust seat declaring setup. runSetup used to
    // wave it through as "succeeded" without spawning anything.
    await writeFile(
      join(main, "meridian.yaml"),
      "seat:\n  setup: [\"cargo build\"]\n",
      "utf8",
    );

    const { deps, spawned } = makeSeededDeps();
    const report = await runSetup(
      baseEntry({ folder: main }),
      seat,
      new AbortController().signal,
      deps,
    );

    expect(report.status).toBe("succeeded");
    expect(report.completed).toContain("dependencies");
    expect(spawned).toEqual([
      { command: "cmd.exe", args: ["/C", "cargo", "build"] },
    ]);
  });

  it("propagates a failing meridian.yaml setup command on a non-Node seat (finding 9)", async () => {
    const main = await seededTmp("registry-setup-nonnode-fail-main-");
    const seat = await seededTmp("registry-setup-nonnode-fail-seat-");
    await writeFile(
      join(main, "meridian.yaml"),
      "seat:\n  setup: [\"cargo build\"]\n",
      "utf8",
    );

    const spawned: { command: string; args: string[] }[] = [];
    const { deps } = makeSeededDeps();
    deps.spawn = vi.fn((command: string, args: string[]) => {
      spawned.push({ command, args });
      return {
        pid: 1,
        kill: vi.fn(),
        on: vi.fn((event: string, cb: (...a: unknown[]) => void) => {
          if (event === "close") setTimeout(() => cb(1), 0);
        }),
        stdout: { on: vi.fn(), pipe: vi.fn() },
        stderr: { on: vi.fn(), pipe: vi.fn() },
      };
    });

    const err = (await runSetup(
      baseEntry({ folder: main }),
      seat,
      new AbortController().signal,
      deps,
    ).catch((e: unknown) => e)) as { code?: string; message?: string };
    expect(spawned).toEqual([
      { command: "cmd.exe", args: ["/C", "cargo", "build"] },
    ]);
    expect(err.code).toBe("seat-prepare-failed");
    expect(err.message).toContain("exited 1");
  });
});

/* ------------------------------------------------------------------ */
/*  seedOpencodeConfig                                                */
/* ------------------------------------------------------------------ */
describe("seedOpencodeConfig", () => {
  const seedDirs: string[] = [];
  async function seedTmp(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    seedDirs.push(dir);
    return dir;
  }
  afterEach(async () => {
    while (seedDirs.length > 0) {
      const dir = seedDirs.pop();
      if (dir !== undefined) {
        await removeTestDirectory(dir);
      }
    }
  });

  function reservationForOpencode(projectFolder: string, folder: string) {
    return {
      projectFolder,
      id: "test-project-opencode",
      harness: "opencode",
      number: 1,
      folder,
      branch: "slot/opencode",
      label: "Test Project Opencode",
    };
  }

  function realFsDeps(): WorkerSetupDeps {
    return makeDeps({
      fs: {
        exists: (p: string) => access(p).then(() => true, () => false),
        readFile: (p: string, enc: string) =>
          readFile(p, enc as BufferEncoding),
        writeFile,
        unlink: vi.fn(async () => {}),
      },
    });
  }

  async function withUnrelatedCwd<T>(fn: () => Promise<T>): Promise<T> {
    const elsewhere = await seedTmp("seed-cfg-cwd-");
    const prev = process.cwd();
    process.chdir(elsewhere);
    try {
      return await fn();
    } finally {
      process.chdir(prev);
    }
  }

  it("writes seed for opencode harness on fresh install", async () => {
    const deps = makeDeps();
    const reservation = reservationForOpencode(
      "C:\\dev\\test-project",
      "C:\\dev\\test-project-opencode",
    );
    await seedOpencodeConfig(reservation, false, deps);
    expect(deps.fs.readFile).toHaveBeenCalledWith(
      resolve("C:\\dev\\test-project", "shared/opencode.seed.json"),
      "utf8",
    );
    expect(deps.fs.writeFile).toHaveBeenCalledWith(
      "C:\\dev\\test-project-opencode\\opencode.json",
      expect.any(String),
      "utf8",
    );
  });

  it("does not write seed for adopted seat", async () => {
    const deps = makeDeps();
    const reservation = reservationForOpencode(
      "C:\\dev\\test-project",
      "C:\\dev\\test-project-opencode",
    );
    await seedOpencodeConfig(reservation, true, deps);
    expect(deps.fs.writeFile).not.toHaveBeenCalled();
  });

  it("does not write seed for non-opencode harness", async () => {
    const deps = makeDeps();
    const reservation = {
      projectFolder: "C:\\dev\\test-project",
      id: "test-project-claude",
      harness: "claude",
      number: 1,
      folder: "C:\\dev\\test-project-claude",
      branch: "slot/claude",
      label: "Test Project Claude",
    };
    await seedOpencodeConfig(reservation, false, deps);
    expect(deps.fs.writeFile).not.toHaveBeenCalled();
  });

  it("reads the seed from projectFolder even when process cwd is elsewhere", async () => {
    const project = await seedTmp("seed-cfg-proj-");
    const seat = await seedTmp("seed-cfg-seat-");
    const seedPath = resolve(project, "shared/opencode.seed.json");
    await mkdir(dirname(seedPath), { recursive: true });
    await writeFile(seedPath, SEED_JSON, "utf8");

    const deps = realFsDeps();
    await withUnrelatedCwd(() =>
      seedOpencodeConfig(reservationForOpencode(project, seat), false, deps),
    );

    expect(await readFile(join(seat, "opencode.json"), "utf8")).toBe(SEED_JSON);
  });

  it("does not overwrite an opencode.json the seat already has", async () => {
    const project = await seedTmp("seed-cfg-proj-");
    const seat = await seedTmp("seed-cfg-seat-");
    const seedPath = resolve(project, "shared/opencode.seed.json");
    await mkdir(dirname(seedPath), { recursive: true });
    await writeFile(seedPath, SEED_JSON, "utf8");
    await writeFile(join(seat, "opencode.json"), '{"seat":true}', "utf8");

    const deps = realFsDeps();
    await withUnrelatedCwd(() =>
      seedOpencodeConfig(reservationForOpencode(project, seat), false, deps),
    );

    expect(await readFile(join(seat, "opencode.json"), "utf8")).toBe(
      '{"seat":true}',
    );
  });

  it("does not seed when the project root already has opencode.json", async () => {
    const project = await seedTmp("seed-cfg-proj-");
    const seat = await seedTmp("seed-cfg-seat-");
    const seedPath = resolve(project, "shared/opencode.seed.json");
    await mkdir(dirname(seedPath), { recursive: true });
    await writeFile(seedPath, SEED_JSON, "utf8");
    await writeFile(join(project, "opencode.json"), '{"main":true}', "utf8");

    const deps = realFsDeps();
    await seedOpencodeConfig(reservationForOpencode(project, seat), false, deps);

    expect(await access(join(seat, "opencode.json")).then(() => true, () => false)).toBe(
      false,
    );
  });

  it("falls back to Meridian's own seed when the project has none", async () => {
    const project = await seedTmp("seed-cfg-proj-");
    const seat = await seedTmp("seed-cfg-seat-");
    const deps = realFsDeps();
    const expected = await readFile(meridianOpencodeSeedPath(), "utf8");

    await withUnrelatedCwd(() =>
      seedOpencodeConfig(reservationForOpencode(project, seat), false, deps),
    );

    expect(await readFile(join(seat, "opencode.json"), "utf8")).toBe(expected);
  });

  it("tries the project seed first, then Meridian's, and skips when neither exists", async () => {
    const project = await seedTmp("seed-cfg-proj-");
    const seat = await seedTmp("seed-cfg-seat-");
    const attempted: string[] = [];
    const mocked = makeDeps({
      fs: {
        exists: vi.fn(async () => false),
        readFile: vi.fn(async (p: string) => {
          attempted.push(p);
          throw new Error("ENOENT");
        }),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
    });

    await expect(
      seedOpencodeConfig(reservationForOpencode(project, seat), false, mocked),
    ).resolves.toBeUndefined();
    expect(attempted).toEqual([
      resolve(project, "shared/opencode.seed.json"),
      meridianOpencodeSeedPath(),
    ]);
    expect(mocked.fs.writeFile).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------ */
/*  Finding 3 — setup timeout settlement                               */
/* ------------------------------------------------------------------ */
describe("runSetup settles once and never kills after settlement (finding 3)", () => {
  const SETUP_TIMEOUT = 10 * 60 * 1000;

  function controlledRunSetupDeps() {
    let clock = 0;
    const spawned: { command: string; args: string[] }[] = [];
    const closeListeners: ((code: number) => void)[] = [];
    const deps = makeDeps({
      platform: "win32",
      now: vi.fn(() => clock),
      fs: {
        exists: vi.fn(async () => true),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      spawn: vi.fn((command: string, args: string[]) => {
        spawned.push({ command, args });
        return {
          pid: 4242,
          kill: vi.fn(),
          on: vi.fn((event: string, cb: (...a: unknown[]) => void) => {
            if (event === "close") {
              closeListeners.push(cb as (code: number) => void);
            }
          }),
          stdout: { on: vi.fn(), pipe: vi.fn() },
          stderr: { on: vi.fn(), pipe: vi.fn() },
        };
      }),
    });
    return {
      deps,
      spawned,
      killCalls: () => spawned.filter((s) => s.args[0] === "/PID"),
      close: (code: number) => {
        for (const listener of closeListeners.splice(0)) listener(code);
      },
      advanceClock: (ms: number) => {
        clock += ms;
      },
    };
  }

  async function pumpSpawn(ctl: { spawned: { command: string; args: string[] }[] }) {
    for (let i = 0; i < 50 && ctl.spawned.length === 0; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  it("a successful install stops the timeout chain: no stale kill, no transition", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const ctl = controlledRunSetupDeps();
      const pending = runSetup(
        baseEntry(),
        "C:\\dev\\seat",
        new AbortController().signal,
        ctl.deps,
      );
      await pumpSpawn(ctl);
      expect(ctl.spawned).toHaveLength(1);
      ctl.close(0);
      const report = await pending;
      expect(report.status).toBe("succeeded");

      // Past the ten-minute mark the exited child's PID must not be killed —
      // Windows may have recycled it onto an unrelated process tree.
      ctl.advanceClock(SETUP_TIMEOUT + 250);
      await vi.advanceTimersByTimeAsync(SETUP_TIMEOUT + 500);
      expect(ctl.killCalls()).toEqual([]);
      expect(ctl.spawned).toHaveLength(1);
      expect(report.status).toBe("succeeded");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a failed install stops the timeout chain: no stale kill after failure", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const ctl = controlledRunSetupDeps();
      const pending = runSetup(
        baseEntry(),
        "C:\\dev\\seat",
        new AbortController().signal,
        ctl.deps,
      );
      await pumpSpawn(ctl);
      ctl.close(1);
      const report = await pending;
      expect(report.status).toBe("failed");

      ctl.advanceClock(SETUP_TIMEOUT + 250);
      await vi.advanceTimersByTimeAsync(SETUP_TIMEOUT + 500);
      expect(ctl.killCalls()).toEqual([]);
      expect(ctl.spawned).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a cancelled install kills exactly once and never again at the timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const controller = new AbortController();
      const ctl = controlledRunSetupDeps();
      const pending = runSetup(
        baseEntry(),
        "C:\\dev\\seat",
        controller.signal,
        ctl.deps,
      );
      await pumpSpawn(ctl);
      controller.abort();
      const report = await pending;
      expect(report.status).toBe("cancelled");
      expect(ctl.killCalls()).toHaveLength(1);

      ctl.advanceClock(SETUP_TIMEOUT + 250);
      await vi.advanceTimersByTimeAsync(SETUP_TIMEOUT + 500);
      expect(ctl.killCalls()).toHaveLength(1);
      expect(ctl.spawned).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
