import {
  access,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { removeTestDirectory } from "./tests/workspace-fixtures.js";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { WorkerSetupDeps } from "./registry-setup.js";
import {
  MERIDIAN_FILE,
  OPENCODE_SEED_PATH,
  SEATINCLUDE_FILE,
  killTreeCommand,
  meridianOpencodeSeedPath,
  parseAtlasYaml,
  parseSeatInclude,
  prepareSeat,
  readOpencodeSeed,
  resolveIncludePath,
  sharedDirectoryCoversDeps,
} from "./seat-seed.js";

/* ------------------------------------------------------------------ */
/*  Helpers                                                           */
/* ------------------------------------------------------------------ */

const SEED_CONTENT = '{"schema":"https://opencode.ai/config.json","model":"llama.cpp/qwen3.8-27b"}';

const tempDirs: string[] = [];

async function makeDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await removeTestDirectory(dir);
    }
  }
});

interface SpawnedCommand {
  command: string;
  args: string[];
}

function makeSpawnRecorder(exitCode: number) {
  const spawned: SpawnedCommand[] = [];
  const spawn = vi.fn((command: string, args: string[]) => {
    spawned.push({ command, args });
    return {
      pid: 1,
      kill: vi.fn(),
      on: vi.fn((event: string, cb: (...a: unknown[]) => void) => {
        if (event === "close") setTimeout(() => cb(exitCode), 0);
      }),
      stdout: { on: vi.fn(), pipe: vi.fn() },
      stderr: { on: vi.fn(), pipe: vi.fn() },
    };
  });
  return { spawned, spawn };
}

function makeControllableSpawn() {
  const spawned: SpawnedCommand[] = [];
  const closeListeners: ((code: unknown) => void)[] = [];
  const child = {
    pid: 123,
    kill: vi.fn(),
    on: vi.fn((event: string, cb: (...a: unknown[]) => void) => {
      if (event === "close") closeListeners.push(cb);
      return child;
    }),
    stdout: { on: vi.fn(), pipe: vi.fn() },
    stderr: { on: vi.fn(), pipe: vi.fn() },
  };
  const spawn = vi.fn((command: string, args: string[]) => {
    spawned.push({ command, args });
    return child;
  });
  return {
    child,
    close: (code: number): void => {
      for (const listener of closeListeners.splice(0)) listener(code);
    },
    spawned,
    spawn,
  };
}

async function makeRealDeps(
  spawnExitCode = 0,
  overrides?: Partial<WorkerSetupDeps>,
): Promise<{ deps: WorkerSetupDeps; spawned: SpawnedCommand[] }> {
  const { spawned, spawn } = makeSpawnRecorder(spawnExitCode);
  const deps: WorkerSetupDeps = {
    git: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })),
    spawn,
    fs: {
      exists: (p: string) => access(p).then(() => true, () => false),
      readFile: (p: string, enc: string) => readFile(p, enc as BufferEncoding),
      writeFile,
      unlink,
      copyFile,
      mkdir: async (dir: string) => {
        await mkdir(dir, { recursive: true });
      },
      symlink,
    },
    now: () => Date.now(),
    activity: { ensureIdle: async () => {} },
    platform: process.platform,
    ...overrides,
  };
  return { deps, spawned };
}

/* ------------------------------------------------------------------ */
/*  parseSeatInclude                                                  */
/* ------------------------------------------------------------------ */

describe("parseSeatInclude", () => {
  it("parses paths and skips comments and blank lines, CRLF tolerated", () => {
    const content =
      "# header comment\r\n\r\n.env\r\n   opencode.json   \r\n# trailing comment\n.codex/config.toml";
    expect(parseSeatInclude(content)).toEqual([
      ".env",
      "opencode.json",
      ".codex/config.toml",
    ]);
  });

  it("normalizes backslashes and trailing slashes", () => {
    expect(parseSeatInclude("shared\\seed\\\n")).toEqual(["shared/seed"]);
  });

  it("empty content → empty list", () => {
    expect(parseSeatInclude("")).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/*  parseAtlasYaml                                                    */
/* ------------------------------------------------------------------ */

describe("parseAtlasYaml", () => {
  it("parses inline and block lists under seat:", () => {
    const content =
      "seat:\n  sharedDirectories: [node_modules]\n  setup:\n    - pnpm install --frozen-lockfile\n";
    expect(parseAtlasYaml(content)).toEqual({
      sharedDirectories: ["node_modules"],
      setup: ["pnpm install --frozen-lockfile"],
      hasSeatBlock: true,
    });
  });

  it("parses quoted inline lists and CRLF", () => {
    const content =
      "seat:\r\n  sharedDirectories: [node_modules, tools]\r\n  setup: [\"pnpm install --frozen-lockfile\", 'npm ci']\r\n";
    expect(parseAtlasYaml(content)).toEqual({
      sharedDirectories: ["node_modules", "tools"],
      setup: ["pnpm install --frozen-lockfile", "npm ci"],
      hasSeatBlock: true,
    });
  });

  it("missing keys → empty lists", () => {
    expect(parseAtlasYaml("seat:\n")).toEqual({
      sharedDirectories: [],
      setup: [],
      hasSeatBlock: true,
    });
  });

  it("rejects an unknown top-level key", () => {
    expect(() => parseAtlasYaml("foo: bar\n")).toThrow(/top-level/);
  });

  it("rejects an unknown seat key", () => {
    expect(() => parseAtlasYaml("seat:\n  models: [x]\n")).toThrow(
      /unknown seat key/,
    );
  });

  it("rejects a duplicate key", () => {
    expect(() => parseAtlasYaml("seat:\n  setup: [a]\n  setup: [b]\n")).toThrow(
      /duplicate/,
    );
  });

  it("rejects a list item without a key", () => {
    expect(() => parseAtlasYaml("seat:\n  - x\n")).toThrow(/without a list key/);
  });

  it("rejects a malformed entry", () => {
    expect(() => parseAtlasYaml("seat:\n  justtext\n")).toThrow(/malformed/);
  });

  it("rejects an entry before the seat section", () => {
    expect(() => parseAtlasYaml("  sharedDirectories: [x]\nseat:\n")).toThrow(
      /before the seat section/,
    );
  });
});

/* ------------------------------------------------------------------ */
/*  resolveIncludePath                                                */
/* ------------------------------------------------------------------ */

describe("resolveIncludePath", () => {
  it("resolves relative paths under the root", () => {
    expect(resolveIncludePath("C:\\proj", ".env")).toBe(
      resolve("C:\\proj", ".env"),
    );
    expect(resolveIncludePath("C:\\proj", "a/b.txt")).toBe(
      resolve("C:\\proj", "a/b.txt"),
    );
  });

  it("rejects .. escapes", () => {
    expect(() => resolveIncludePath("C:\\proj", "../outside")).toThrow(/escapes/);
    expect(() => resolveIncludePath("C:\\proj", "a/../../b")).toThrow(/escapes/);
  });

  it("rejects absolute paths", () => {
    expect(() => resolveIncludePath("C:\\proj", "/abs/path")).toThrow(/absolute/);
    expect(() => resolveIncludePath("C:\\proj", "D:/other/file")).toThrow(
      /absolute/,
    );
  });
});

/* ------------------------------------------------------------------ */
/*  prepareSeat — copy phase                                          */
/* ------------------------------------------------------------------ */

describe("prepareSeat (copy)", () => {
  it("copies included files present in the main checkout, skips missing ones", async () => {
    const main = await makeDir("seat-seed-main-");
    const seat = await makeDir("seat-seed-seat-");
    await writeFile(join(main, ".env"), "TOKEN=x", "utf8");
    await writeFile(join(main, "other.txt"), "hello", "utf8");
    await writeFile(
      join(main, SEATINCLUDE_FILE),
      ".env\nmissing.txt\nother.txt\n",
      "utf8",
    );

    const { deps } = await makeRealDeps();
    const report = await prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
    });

    expect(report.copied).toEqual([".env", "other.txt"]);
    expect(report.errors).toEqual([]);
    expect(await readFile(join(seat, ".env"), "utf8")).toBe("TOKEN=x");
    expect(await readFile(join(seat, "other.txt"), "utf8")).toBe("hello");
  });

  it("never overwrites a file the seat already has", async () => {
    const main = await makeDir("seat-seed-main-");
    const seat = await makeDir("seat-seed-seat-");
    await writeFile(join(main, ".env"), "MAIN", "utf8");
    await writeFile(join(seat, ".env"), "KEEP", "utf8");
    await writeFile(join(main, SEATINCLUDE_FILE), ".env\n", "utf8");

    const { deps } = await makeRealDeps();
    const report = await prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
    });

    expect(report.skippedExisting).toEqual([".env"]);
    expect(report.copied).toEqual([]);
    expect(await readFile(join(seat, ".env"), "utf8")).toBe("KEEP");
  });

  it("creates nested directories for copied files", async () => {
    const main = await makeDir("seat-seed-main-");
    const seat = await makeDir("seat-seed-seat-");
    await mkdir(join(main, ".codex"), { recursive: true });
    await writeFile(join(main, ".codex", "config.toml"), "model = \"x\"", "utf8");
    await writeFile(join(main, SEATINCLUDE_FILE), ".codex/config.toml\n", "utf8");

    const { deps } = await makeRealDeps();
    const report = await prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
    });

    expect(report.copied).toEqual([".codex/config.toml"]);
    expect(await readFile(join(seat, ".codex", "config.toml"), "utf8")).toBe(
      "model = \"x\"",
    );
  });

  it("rejects .. and absolute path escapes with seat-prepare-failed", async () => {
    const main = await makeDir("seat-seed-main-");
    const seat = await makeDir("seat-seed-seat-");
    await writeFile(join(main, SEATINCLUDE_FILE), "../outside.env\n", "utf8");

    const { deps } = await makeRealDeps();
    const err = (await prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
    }).catch((e: unknown) => e)) as { code?: string; seat?: unknown };
    expect(err.code).toBe("seat-prepare-failed");
    expect(err.seat).toBeDefined();

    const { deps: deps2 } = await makeRealDeps();
    await writeFile(join(main, SEATINCLUDE_FILE), "C:/abs/file.txt\n", "utf8");
    const err2 = (await prepareSeat(deps2, {
      projectFolder: main,
      seatFolder: seat,
    }).catch((e: unknown) => e)) as { code?: string };
    expect(err2.code).toBe("seat-prepare-failed");
  });
});

/* ------------------------------------------------------------------ */
/*  prepareSeat — link phase                                          */
/* ------------------------------------------------------------------ */

describe("prepareSeat (link)", () => {
  it("links shared directories and skips when the seat already has one", async () => {
    const main = await makeDir("seat-seed-main-");
    const seat = await makeDir("seat-seed-seat-");
    await mkdir(join(main, "node_modules"), { recursive: true });
    await writeFile(join(main, "node_modules", "pkg.js"), "module.exports=1", "utf8");
    await writeFile(
      join(main, MERIDIAN_FILE),
      "seat:\n  sharedDirectories: [node_modules]\n",
      "utf8",
    );

    const { deps } = await makeRealDeps();
    const report = await prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
    });

    expect(report.linked).toEqual(["node_modules"]);
    const link = join(seat, "node_modules");
    const meta = await lstat(link);
    expect(meta.isSymbolicLink()).toBe(true);
    expect(await readFile(join(link, "pkg.js"), "utf8")).toBe("module.exports=1");

    // Second run: the seat already has the directory (a junction) → skipped.
    const report2 = await prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
    });
    expect(report2.linked).toEqual([]);
  });

  it("skips linking when the seat has a real directory there", async () => {
    const main = await makeDir("seat-seed-main-");
    const seat = await makeDir("seat-seed-seat-");
    await mkdir(join(main, "node_modules"), { recursive: true });
    await mkdir(join(seat, "node_modules"), { recursive: true });
    await writeFile(
      join(main, MERIDIAN_FILE),
      "seat:\n  sharedDirectories: [node_modules]\n",
      "utf8",
    );

    const { deps } = await makeRealDeps();
    const report = await prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
    });

    expect(report.linked).toEqual([]);
    const meta = await lstat(join(seat, "node_modules"));
    expect(meta.isSymbolicLink()).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/*  sharedDirectoryCoversDeps                                         */
/* ------------------------------------------------------------------ */

describe("sharedDirectoryCoversDeps", () => {
  it("is true when the shared dir exists at the seat (real dir or junction)", async () => {
    const seat = await makeDir("seat-seed-cover-");
    await mkdir(join(seat, "node_modules"), { recursive: true });
    const { deps } = await makeRealDeps();
    expect(await sharedDirectoryCoversDeps(deps, seat, "node_modules")).toBe(
      true,
    );
    expect(await sharedDirectoryCoversDeps(deps, seat, "missing")).toBe(false);
  });

  it("is false for a path that escapes the seat", async () => {
    const seat = await makeDir("seat-seed-cover-esc-");
    const { deps } = await makeRealDeps();
    expect(await sharedDirectoryCoversDeps(deps, seat, "../outside")).toBe(
      false,
    );
  });
});

/* ------------------------------------------------------------------ */
/*  prepareSeat — setup phase                                         */
/* ------------------------------------------------------------------ */

describe("prepareSeat (setup)", () => {
  it("runs setup commands when no shared directory covers deps", async () => {
    const main = await makeDir("seat-seed-main-");
    const seat = await makeDir("seat-seed-seat-");
    // No node_modules in main → nothing to link → deps uncovered.
    await writeFile(join(seat, "package.json"), "{}", "utf8");
    await writeFile(
      join(main, MERIDIAN_FILE),
      "seat:\n  sharedDirectories: [node_modules]\n  setup: [\"pnpm install --frozen-lockfile\"]\n",
      "utf8",
    );

    const { deps, spawned } = await makeRealDeps(0, { platform: "win32" });
    const report = await prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
    });

    expect(report.ran).toEqual([
      { cmd: "pnpm install --frozen-lockfile", exitCode: 0 },
    ]);
    const setupSpawn = spawned.find(
      (s) => s.command !== "taskkill.exe",
    );
    expect(setupSpawn).toEqual({
      command: "cmd.exe",
      args: ["/C", "pnpm", "install", "--frozen-lockfile"],
    });
  });

  it("cancels the timeout chain after a setup child closes normally", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const main = join(tmpdir(), "seat-seed-fake-main");
    const seat = join(tmpdir(), "seat-seed-fake-seat");
    const atlasPath = join(main, MERIDIAN_FILE);
    const packagePath = join(seat, "package.json");
    const controlled = makeControllableSpawn();
    const { deps: baseDeps } = await makeRealDeps(0, {
      platform: "win32",
      spawn: controlled.spawn,
    });
    const deps: WorkerSetupDeps = {
      ...baseDeps,
      fs: {
        exists: async (path: string) => path === atlasPath || path === packagePath,
        readFile: async (path: string) => {
          if (path === atlasPath) return "seat:\n  setup: [\"pnpm install --frozen-lockfile\"]\n";
          throw new Error(`unexpected read: ${path}`);
        },
        writeFile,
        unlink,
      },
    };

    const pending = prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
    });
    for (let i = 0; i < 20 && controlled.spawn.mock.calls.length === 0; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(controlled.spawn).toHaveBeenCalledTimes(1);

    controlled.close(0);
    const report = await pending;
    expect(report.ran).toEqual([
      { cmd: "pnpm install --frozen-lockfile", exitCode: 0 },
    ]);

    await vi.advanceTimersByTimeAsync(600_250);
    expect(controlled.spawned).toEqual([
      {
        command: "cmd.exe",
        args: ["/C", "pnpm", "install", "--frozen-lockfile"],
      },
    ]);
    expect(controlled.child.kill).not.toHaveBeenCalled();
  });

  it("settles an aborted setup command after bounded grace without waiting for close", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const main = join(tmpdir(), "seat-seed-abort-fake-main");
    const seat = join(tmpdir(), "seat-seed-abort-fake-seat");
    const atlasPath = join(main, MERIDIAN_FILE);
    const packagePath = join(seat, "package.json");
    const controlled = makeControllableSpawn();
    const { deps: baseDeps } = await makeRealDeps(0, {
      platform: "win32",
      spawn: controlled.spawn,
    });
    const deps: WorkerSetupDeps = {
      ...baseDeps,
      fs: {
        exists: async (path: string) => path === atlasPath || path === packagePath,
        readFile: async (path: string) => {
          if (path === atlasPath) return "seat:\n  setup: [\"pnpm install --frozen-lockfile\"]\n";
          throw new Error(`unexpected read: ${path}`);
        },
        writeFile,
        unlink,
      },
    };
    const controller = new AbortController();
    const pending = prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
      signal: controller.signal,
    });
    for (let i = 0; i < 20 && controlled.spawn.mock.calls.length === 0; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(controlled.spawn).toHaveBeenCalledTimes(1);

    let settled = false;
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    controller.abort();
    expect(controlled.spawned).toHaveLength(2);
    expect(controlled.spawned[1]?.command).toBe(killTreeCommand());

    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const err = (await pending.catch((error: unknown) => error)) as {
      code?: string;
      seat?: { ran: { cmd: string; exitCode: number }[] };
    };
    expect(err.code).toBe("seat-prepare-failed");
    expect(err.seat?.ran).toEqual([
      { cmd: "pnpm install --frozen-lockfile", exitCode: 130 },
    ]);

    controlled.close(0);
    expect(controlled.spawned).toHaveLength(2);
  });

  it("skips setup when a shared directory already covers deps", async () => {
    const main = await makeDir("seat-seed-main-");
    const seat = await makeDir("seat-seed-seat-");
    await mkdir(join(main, "node_modules"), { recursive: true });
    await mkdir(join(seat, "node_modules"), { recursive: true });
    await writeFile(join(seat, "package.json"), "{}", "utf8");
    await writeFile(
      join(main, MERIDIAN_FILE),
      "seat:\n  sharedDirectories: [node_modules]\n  setup: [\"pnpm install --frozen-lockfile\"]\n",
      "utf8",
    );

    const { deps, spawned } = await makeRealDeps(0, { platform: "win32" });
    const report = await prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
    });

    expect(report.ran).toEqual([]);
    expect(spawned).toEqual([]);
  });

  it("runs setup for a non-Node seat (no package.json) when nothing covers deps (finding 9)", async () => {
    const main = await makeDir("seat-seed-main-");
    const seat = await makeDir("seat-seed-seat-");
    // A Rust seat: no package.json anywhere, node_modules declared shared but
    // absent in main so nothing links and deps stay uncovered. The explicit
    // setup command must run — package.json detection belongs to the default
    // Node install fallback, not here.
    await writeFile(
      join(main, MERIDIAN_FILE),
      "seat:\n  sharedDirectories: [node_modules]\n  setup: [\"cargo build\"]\n",
      "utf8",
    );

    const { deps, spawned } = await makeRealDeps(0, { platform: "win32" });
    const report = await prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
    });

    expect(report.ran).toEqual([{ cmd: "cargo build", exitCode: 0 }]);
    expect(spawned).toEqual([
      { command: "cmd.exe", args: ["/C", "cargo", "build"] },
    ]);
  });

  it("propagates a failing setup command on a non-Node seat (finding 9)", async () => {
    const main = await makeDir("seat-seed-main-");
    const seat = await makeDir("seat-seed-seat-");
    await writeFile(
      join(main, MERIDIAN_FILE),
      "seat:\n  setup: [\"cargo build\"]\n",
      "utf8",
    );

    const { deps } = await makeRealDeps(1, { platform: "win32" });
    const err = (await prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
    }).catch((e: unknown) => e)) as {
      code?: string;
      message?: string;
      seat?: { ran: { cmd: string; exitCode: number }[] };
    };
    expect(err.code).toBe("seat-prepare-failed");
    expect(err.message).toContain("exited 1");
    expect(err.seat?.ran).toEqual([{ cmd: "cargo build", exitCode: 1 }]);
  });

  it("honours cancellation for a non-Node setup command: nothing spawns (finding 9)", async () => {
    const main = await makeDir("seat-seed-main-");
    const seat = await makeDir("seat-seed-seat-");
    await writeFile(
      join(main, MERIDIAN_FILE),
      "seat:\n  setup: [\"cargo build\"]\n",
      "utf8",
    );

    const { deps, spawned } = await makeRealDeps(0, { platform: "win32" });
    const controller = new AbortController();
    controller.abort();
    const err = (await prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
      signal: controller.signal,
    }).catch((e: unknown) => e)) as {
      code?: string;
      seat?: { ran: { cmd: string; exitCode: number }[] };
    };
    expect(err.code).toBe("seat-prepare-failed");
    // An already-cancelled operation never starts the child — no setup spawn
    // and no kill — and reports the cancellation exit code.
    expect(err.seat?.ran).toEqual([{ cmd: "cargo build", exitCode: 130 }]);
    expect(spawned).toEqual([]);
  });

  it("a close after abort settles as cancelled, never as the child's exit 0 (PM review B)", async () => {
    const main = await makeDir("seat-seed-abortclose-main-");
    const seat = await makeDir("seat-seed-abortclose-seat-");
    await writeFile(
      join(main, MERIDIAN_FILE),
      "seat:\n  setup: [\"cargo build\"]\n",
      "utf8",
    );

    const controlled = makeControllableSpawn();
    const { deps } = await makeRealDeps(0, {
      platform: "win32",
      spawn: controlled.spawn,
    });
    const controller = new AbortController();
    const pending = prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
      signal: controller.signal,
    });
    // Real-timer polling: the real-fs preamble needs real milliseconds before
    // the setup child spawns.
    await vi.waitFor(() => {
      expect(controlled.spawn).toHaveBeenCalledTimes(1);
    });

    controller.abort();
    // The killed child closes with its own code 0 almost immediately — the
    // raw close must not turn the cancelled setup into a success.
    controlled.close(0);
    const err = (await pending.catch((e: unknown) => e)) as {
      code?: string;
      seat?: { ran: { cmd: string; exitCode: number }[] };
    };
    expect(err.code).toBe("seat-prepare-failed");
    expect(err.seat?.ran).toEqual([{ cmd: "cargo build", exitCode: 130 }]);
    expect(controlled.spawned.some((s) => s.command === killTreeCommand())).toBe(true);
  });

  it("throws seat-prepare-failed with the report when a setup command fails", async () => {
    const main = await makeDir("seat-seed-main-");
    const seat = await makeDir("seat-seed-seat-");
    await writeFile(join(seat, "package.json"), "{}", "utf8");
    await writeFile(
      join(main, MERIDIAN_FILE),
      "seat:\n  setup: [\"pnpm install --frozen-lockfile\"]\n",
      "utf8",
    );

    const { deps } = await makeRealDeps(1, { platform: "win32" });
    const err = (await prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
    }).catch((e: unknown) => e)) as {
      code?: string;
      message?: string;
      seat?: { ran: { cmd: string; exitCode: number }[] };
    };
    expect(err.code).toBe("seat-prepare-failed");
    expect(err.message).toContain("exited 1");
    expect(err.seat?.ran).toEqual([
      { cmd: "pnpm install --frozen-lockfile", exitCode: 1 },
    ]);
  });

  it("throws seat-prepare-failed with the report on malformed meridian.yaml", async () => {
    const main = await makeDir("seat-seed-main-");
    const seat = await makeDir("seat-seed-seat-");
    await writeFile(join(main, MERIDIAN_FILE), "foo: bar\n", "utf8");

    const { deps } = await makeRealDeps();
    const err = (await prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
    }).catch((e: unknown) => e)) as {
      code?: string;
      message?: string;
      seat?: unknown;
    };
    expect(err.code).toBe("seat-prepare-failed");
    expect(err.message).toContain(MERIDIAN_FILE);
    expect(err.seat).toBeDefined();
  });
});

/* ------------------------------------------------------------------ */
/*  prepareSeat — report shape and absent files                       */
/* ------------------------------------------------------------------ */

describe("prepareSeat (report)", () => {
  it("returns the full report shape with absent config files (today's behaviour)", async () => {
    const main = await makeDir("seat-seed-main-");
    const seat = await makeDir("seat-seed-seat-");

    const { deps } = await makeRealDeps();
    const report = await prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
    });

    expect(report).toEqual({
      copied: [],
      generated: [],
      skippedExisting: [],
      linked: [],
      ran: [],
      errors: [],
      stdoutTail: "",
      stderrTail: "",
      hasSeatBlock: false,
    });
  });
});

/* ------------------------------------------------------------------ */
/*  prepareSeat — worker instructions                                 */
/* ------------------------------------------------------------------ */

describe("prepareSeat (opencode fallback)", () => {
  async function writeProjectSeed(
    projectFolder: string,
    content = SEED_CONTENT,
  ): Promise<string> {
    const seedPath = resolve(projectFolder, OPENCODE_SEED_PATH);
    await mkdir(dirname(seedPath), { recursive: true });
    await writeFile(seedPath, content, "utf8");
    return seedPath;
  }

  async function withUnrelatedCwd<T>(fn: () => Promise<T>): Promise<T> {
    const elsewhere = await makeDir("seat-seed-cwd-");
    const prev = process.cwd();
    process.chdir(elsewhere);
    try {
      return await fn();
    } finally {
      process.chdir(prev);
    }
  }

  it("reads the seed from projectFolder even when process cwd is elsewhere", async () => {
    const main = await makeDir("seat-seed-main-");
    const seat = await makeDir("seat-seed-seat-");
    await writeProjectSeed(main);

    const { deps } = await makeRealDeps(0, { platform: "win32" });
    const report = await withUnrelatedCwd(() =>
      prepareSeat(deps, {
        projectFolder: main,
        seatFolder: seat,
        harness: "opencode",
      }),
    );

    expect(report.copied).toEqual(["opencode.json"]);
    expect(await readFile(join(seat, "opencode.json"), "utf8")).toBe(SEED_CONTENT);
  });

  it("seeds opencode.json from the shared seed when the main checkout lacks one", async () => {
    const main = await makeDir("seat-seed-main-");
    const seat = await makeDir("seat-seed-seat-");
    await writeProjectSeed(main);

    const { deps } = await makeRealDeps(0, { platform: "win32" });
    const report = await prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
      harness: "opencode",
    });

    expect(report.copied).toEqual(["opencode.json"]);
    expect(await readFile(join(seat, "opencode.json"), "utf8")).toBe(SEED_CONTENT);
  });

  it("does not seed for a non-opencode harness", async () => {
    const main = await makeDir("seat-seed-main-");
    const seat = await makeDir("seat-seed-seat-");
    await writeProjectSeed(main);

    const { deps } = await makeRealDeps(0, { platform: "win32" });
    const report = await prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
      harness: "claude",
    });

    expect(report.copied).toEqual([]);
    expect(await deps.fs.exists(join(seat, "opencode.json"))).toBe(false);
  });

  it("does not overwrite an opencode.json the seat already has", async () => {
    const main = await makeDir("seat-seed-main-");
    const seat = await makeDir("seat-seed-seat-");
    await writeProjectSeed(main);
    await writeFile(join(seat, "opencode.json"), '{"seat":true}', "utf8");

    const { deps } = await makeRealDeps(0, { platform: "win32" });
    const report = await prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
      harness: "opencode",
    });

    expect(report.copied).toEqual([]);
    expect(await readFile(join(seat, "opencode.json"), "utf8")).toBe(
      '{"seat":true}',
    );
  });

  it("does not seed when the project root already has opencode.json", async () => {
    const main = await makeDir("seat-seed-main-");
    const seat = await makeDir("seat-seed-seat-");
    await writeProjectSeed(main);
    await writeFile(join(main, "opencode.json"), '{"main":true}', "utf8");

    const { deps } = await makeRealDeps(0, { platform: "win32" });
    const report = await prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
      harness: "opencode",
    });

    expect(report.copied).toEqual([]);
    expect(await deps.fs.exists(join(seat, "opencode.json"))).toBe(false);
  });

  it("copies the main checkout opencode.json via .seatinclude instead of seeding", async () => {
    const main = await makeDir("seat-seed-main-");
    const seat = await makeDir("seat-seed-seat-");
    await writeProjectSeed(main);
    await writeFile(join(main, "opencode.json"), '{"main":true}', "utf8");
    await writeFile(join(main, SEATINCLUDE_FILE), "opencode.json\n", "utf8");

    const { deps } = await makeRealDeps(0, { platform: "win32" });
    const report = await prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
      harness: "opencode",
    });

    expect(report.copied).toEqual(["opencode.json"]);
    expect(await readFile(join(seat, "opencode.json"), "utf8")).toBe(
      '{"main":true}',
    );
  });

  it("falls back to Meridian's own seed when the project has none", async () => {
    const main = await makeDir("seat-seed-main-");
    const seat = await makeDir("seat-seed-seat-");
    const expected = await readFile(meridianOpencodeSeedPath(), "utf8");

    const { deps } = await makeRealDeps(0, { platform: "win32" });
    const report = await prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
      harness: "opencode",
    });

    expect(report.copied).toEqual(["opencode.json"]);
    expect(await readFile(join(seat, "opencode.json"), "utf8")).toBe(expected);
  });

  it("skips silently when neither the project nor Meridian has a seed", async () => {
    const main = await makeDir("seat-seed-main-");
    const seat = await makeDir("seat-seed-seat-");
    const emptyRoot = await makeDir("seat-seed-meridian-");
    const missingMeridianSeed = resolve(emptyRoot, OPENCODE_SEED_PATH);

    const { deps } = await makeRealDeps(0, { platform: "win32" });
    const report = await prepareSeat(deps, {
      projectFolder: main,
      seatFolder: seat,
      harness: "opencode",
      meridianSeedPath: missingMeridianSeed,
    });

    expect(report.errors).toEqual([]);
    expect(report.copied).toEqual([]);
    expect(await deps.fs.exists(join(seat, "opencode.json"))).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/*  readOpencodeSeed                                                   */
/* ------------------------------------------------------------------ */

describe("readOpencodeSeed", () => {
  it("prefers the project's own seed over Meridian's", async () => {
    const { deps } = await makeRealDeps();
    const project = await makeDir("seed-resolve-proj-");
    const seedPath = resolve(project, OPENCODE_SEED_PATH);
    await mkdir(dirname(seedPath), { recursive: true });
    await writeFile(seedPath, SEED_CONTENT, "utf8");

    expect(await readOpencodeSeed(project, deps)).toBe(SEED_CONTENT);
  });

  it("falls back to Meridian's file when the project has none", async () => {
    const { deps } = await makeRealDeps();
    const project = await makeDir("seed-resolve-proj-");

    expect(await readOpencodeSeed(project, deps)).toBe(
      await readFile(meridianOpencodeSeedPath(), "utf8"),
    );
  });

  it("returns null when neither candidate exists", async () => {
    const { deps } = await makeRealDeps();
    const project = await makeDir("seed-resolve-proj-");
    const emptyRoot = await makeDir("seed-resolve-empty-");

    expect(
      await readOpencodeSeed(
        project,
        deps,
        resolve(emptyRoot, OPENCODE_SEED_PATH),
      ),
    ).toBe(null);
  });
});

/* ------------------------------------------------------------------ */
/*  killTreeCommand                                                    */
/* ------------------------------------------------------------------ */

describe("killTreeCommand", () => {
  it("returns the absolute System32 path on win32", () => {
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    expect(killTreeCommand()).toBe(
      resolve(systemRoot, "System32", "taskkill.exe"),
    );
    expect(killTreeCommand("X:\\Win")).toBe(resolve("X:\\Win", "System32", "taskkill.exe"));
  });
});

/* ------------------------------------------------------------------ */
/*  worker instructions — the shared narrow exemption (86akjybz6)      */
