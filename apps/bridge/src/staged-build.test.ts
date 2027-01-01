/**
 * The build puts a new `dist` in place whole or not at all (`scripts/staged-build.mjs`).
 *
 * The first half runs the Bridge package's own `build` script in a small stand-in package, so it tests
 * what `pnpm build` runs. The second half drives the swap itself: a build killed halfway, a file held
 * open, a stop between the two renames.
 */
import { execFile, spawn } from "node:child_process";
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = resolve("../..");
const scriptsDir = join(repoRoot, "scripts");
const stagedBuildUrl = pathToFileURL(join(scriptsDir, "staged-build.mjs")).href;

interface StagedBuild {
  stagedBuild(options: {
    packageDir: string;
    build: (staging: string) => Promise<number> | number;
    out?: (text: string) => void;
    retryMs?: number;
    betweenSteps?: () => void;
  }): Promise<number>;
  restoreInterruptedSwap(packageDir: string): boolean;
}
const load = async (): Promise<StagedBuild> => (await import(stagedBuildUrl)) as StagedBuild;

const scratchDirs: string[] = [];
afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const CONFIG = (mark: string) =>
  `declare const __MERIDIAN_BRIDGE_BUILD__: unknown;\n` +
  `export const BUILD_IDENTITY = typeof __MERIDIAN_BRIDGE_BUILD__ !== "undefined" ? __MERIDIAN_BRIDGE_BUILD__ : null;\n` +
  `export const MARK = "${mark}";\n`;

/** A package shaped like the Bridge: `src`, `tsconfig.build.json`, the real stamp script and build command. */
function standInPackage(): { dir: string; build: () => Promise<{ code: number; output: string }> } {
  const dir = mkdtempSync(join(tmpdir(), "meridian-staged-build-"));
  scratchDirs.push(dir);
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "scripts"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "stand-in", type: "module" }));
  writeFileSync(join(dir, "tsconfig.build.json"), JSON.stringify({
    compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, rootDir: "src", outDir: "dist", sourceMap: true, types: [] },
    include: ["src/**/*.ts"],
  }));
  writeFileSync(join(dir, "src", "config.ts"), CONFIG("good-1"));
  writeFileSync(join(dir, "src", "index.ts"), `import { MARK } from "./config.js";\nconsole.log(MARK);\n`);
  cpSync(join("scripts", "stamp-build.mjs"), join(dir, "scripts", "stamp-build.mjs"));
  // The package's own build command, with the shared scripts folder named in full.
  const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: { build: string } };
  const command = pkg.scripts.build.replaceAll("../../scripts/", `${scriptsDir.replaceAll("\\", "/")}/`);
  const build = () => new Promise<{ code: number; output: string }>((done) => {
    execFile(command, { cwd: dir, shell: true, windowsHide: true }, (error, stdout, stderr) => {
      done({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, output: stdout + stderr });
    });
  });
  return { dir, build };
}

/** Every file under `dir` with its content, to compare a folder before and after. */
function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const full = join(folder, entry.name);
      if (entry.isDirectory()) walk(full);
      else files[relative(dir, full).replaceAll("\\", "/")] = readFileSync(full, "utf8");
    }
  };
  walk(dir);
  return files;
}

/** What is beside `dist` that a build made: staging folders, the previous build, the lock. */
const leftovers = (dir: string) => readdirSync(dir).filter((name) => name.startsWith("dist."));

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe("the Bridge build command", () => {
  it("builds with no dist at all, stamps it, keeps source maps pointing at src, and drops files it no longer produces", async () => {
    const pkg = standInPackage();
    writeFileSync(join(pkg.dir, "src", "extra.ts"), "export const extra = 1;\n");
    expect(await pkg.build()).toMatchObject({ code: 0 });
    const dist = join(pkg.dir, "dist");
    expect(Object.keys(snapshot(dist)).sort()).toEqual([
      "build-info.json", "config.js", "config.js.map", "extra.js", "extra.js.map", "index.js", "index.js.map",
    ]);
    const stamp = JSON.parse(readFileSync(join(dist, "build-info.json"), "utf8")) as { buildSha: string };
    expect(typeof stamp.buildSha).toBe("string");
    expect(readFileSync(join(dist, "config.js"), "utf8")).not.toContain("__MERIDIAN_BRIDGE_BUILD__");
    expect((JSON.parse(readFileSync(join(dist, "config.js.map"), "utf8")) as { sources: string[] }).sources).toEqual(["../src/config.ts"]);
    expect(leftovers(pkg.dir)).toEqual([]);

    rmSync(join(pkg.dir, "src", "extra.ts"));
    expect(await pkg.build()).toMatchObject({ code: 0 });
    expect(existsSync(join(dist, "extra.js"))).toBe(false);
    expect(existsSync(join(dist, "extra.js.map"))).toBe(false);
    expect(leftovers(pkg.dir)).toEqual([]);
  }, 60_000);

  it("leaves dist exactly as it was when the code has a type error, and names the error", async () => {
    const pkg = standInPackage();
    expect(await pkg.build()).toMatchObject({ code: 0 });
    const dist = join(pkg.dir, "dist");
    const before = snapshot(dist);

    writeFileSync(join(pkg.dir, "src", "config.ts"), `${CONFIG("broken")}const bad: number = "x"; void bad;\n`);
    writeFileSync(join(pkg.dir, "src", "added.ts"), "export const added = 1;\n");
    const failed = await pkg.build();
    expect(failed.code).not.toBe(0);
    expect(failed.output).toMatch(/src\/config\.ts\(\d+,\d+\): error TS2322/);
    expect(snapshot(dist)).toEqual(before);
    expect(leftovers(pkg.dir)).toEqual([]);

    writeFileSync(join(pkg.dir, "src", "config.ts"), CONFIG("good-2"));
    expect(await pkg.build()).toMatchObject({ code: 0 });
    expect(readFileSync(join(dist, "config.js"), "utf8")).toContain("good-2");
    expect(existsSync(join(dist, "added.js"))).toBe(true);
  }, 60_000);

  it("leaves dist exactly as it was when the stamp cannot be written", async () => {
    const pkg = standInPackage();
    expect(await pkg.build()).toMatchObject({ code: 0 });
    const dist = join(pkg.dir, "dist");
    const before = snapshot(dist);

    const stampScript = join(pkg.dir, "scripts", "stamp-build.mjs");
    const realStamp = readFileSync(stampScript, "utf8");
    writeFileSync(stampScript, "process.exit(1);\n");
    writeFileSync(join(pkg.dir, "src", "config.ts"), CONFIG("never-stamped"));
    const failed = await pkg.build();
    expect(failed.code).not.toBe(0);
    expect(failed.output).toMatch(/^build: .*stamp/m);
    expect(snapshot(dist)).toEqual(before);
    expect(leftovers(pkg.dir)).toEqual([]);

    writeFileSync(stampScript, realStamp);
    expect(await pkg.build()).toMatchObject({ code: 0 });
    expect(readFileSync(join(dist, "config.js"), "utf8")).toContain("never-stamped");
  }, 60_000);

  it("two builds at once both succeed and leave one whole build", async () => {
    const pkg = standInPackage();
    expect(await pkg.build()).toMatchObject({ code: 0 });
    writeFileSync(join(pkg.dir, "src", "config.ts"), CONFIG("good-2"));
    const results = await Promise.all([pkg.build(), pkg.build(), pkg.build()]);
    expect(results.map((one) => one.code)).toEqual([0, 0, 0]);
    const built = snapshot(join(pkg.dir, "dist"));
    expect(Object.keys(built).sort()).toEqual(["build-info.json", "config.js", "config.js.map", "index.js", "index.js.map"]);
    expect(built["config.js"]).toContain("good-2");
    expect(built["config.js"]).toContain(built["build-info.json"]);
    expect(leftovers(pkg.dir)).toEqual([]);
  }, 90_000);
});

describe("putting a build in place", () => {
  /** A package folder with a `dist` that holds one earlier build. */
  function builtPackage(): string {
    const dir = mkdtempSync(join(tmpdir(), "meridian-staged-swap-"));
    scratchDirs.push(dir);
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist", "index.js"), "old index\n");
    writeFileSync(join(dir, "dist", "gone.js"), "old file the next build does not write\n");
    writeFileSync(join(dir, "dist", "build-info.json"), `{"buildSha":"old"}`);
    return dir;
  }
  const writeNew = (staging: string) => {
    mkdirSync(staging, { recursive: true });
    writeFileSync(join(staging, "index.js"), "new index\n");
    writeFileSync(join(staging, "build-info.json"), `{"buildSha":"new"}`);
    return 0;
  };
  const NEW = { "index.js": "new index\n", "build-info.json": `{"buildSha":"new"}` };

  /** Runs `stagedBuild` in a process of its own, with the given build function body and extra options. */
  function driver(dir: string, body: string, options = ""): ReturnType<typeof spawn> {
    const file = join(dir, "driver.mjs");
    writeFileSync(file, [
      `import { mkdirSync, writeFileSync } from "node:fs";`,
      `import { join } from "node:path";`,
      `import { stagedBuild } from ${JSON.stringify(stagedBuildUrl)};`,
      `const code = await stagedBuild({ packageDir: ${JSON.stringify(dir)}, build: async (staging) => { ${body} }, ${options} });`,
      `process.exit(code);`,
    ].join("\n"));
    return spawn(process.execPath, [file], { stdio: "ignore", windowsHide: true });
  }
  const exited = (child: ReturnType<typeof spawn>) => new Promise<number | null>((done) => child.on("close", (code) => done(code)));
  const WRITE_NEW = `mkdirSync(staging, { recursive: true }); writeFileSync(join(staging, "index.js"), "new index\\n"); writeFileSync(join(staging, "build-info.json"), '{"buildSha":"new"}');`;

  it("replaces dist with the new build and nothing else is left", async () => {
    const { stagedBuild } = await load();
    const dir = builtPackage();
    expect(await stagedBuild({ packageDir: dir, build: writeNew, out: () => {} })).toBe(0);
    expect(snapshot(join(dir, "dist"))).toEqual(NEW);
    expect(leftovers(dir)).toEqual([]);
  });

  it("a build that fails or throws changes nothing", async () => {
    const { stagedBuild } = await load();
    const dir = builtPackage();
    const before = snapshot(join(dir, "dist"));
    let said = "";
    expect(await stagedBuild({ packageDir: dir, build: (staging) => { writeNew(staging); return 2; }, out: (text) => (said += text) })).toBe(2);
    expect(await stagedBuild({ packageDir: dir, build: () => { throw new Error("compiler vanished"); }, out: (text) => (said += text) })).toBe(1);
    expect(await stagedBuild({ packageDir: dir, build: () => 0, out: (text) => (said += text) })).toBe(1);
    expect(said).toContain("build: compiler vanished");
    expect(said).toContain("build: nothing was built");
    expect(snapshot(join(dir, "dist"))).toEqual(before);
    expect(leftovers(dir)).toEqual([]);
  });

  it("a build killed halfway changes nothing, and the next build clears what it left", async () => {
    const { stagedBuild } = await load();
    const dir = builtPackage();
    const before = snapshot(join(dir, "dist"));
    const ready = join(dir, "half-written");
    const child = driver(dir, `mkdirSync(staging, { recursive: true }); writeFileSync(join(staging, "index.js"), "half"); writeFileSync(${JSON.stringify(ready)}, ""); await new Promise(() => setInterval(() => {}, 1000));`);
    for (let i = 0; i < 200 && !existsSync(ready); i++) await sleep(50);
    expect(existsSync(ready)).toBe(true);
    child.kill("SIGKILL");
    await exited(child);
    expect(snapshot(join(dir, "dist"))).toEqual(before);
    expect(leftovers(dir)).toHaveLength(1);

    expect(await stagedBuild({ packageDir: dir, build: writeNew, out: () => {} })).toBe(0);
    expect(snapshot(join(dir, "dist"))).toEqual(NEW);
    expect(leftovers(dir)).toEqual([]);
  }, 30_000);

  it("a stop between the two renames leaves the earlier build whole, and it is put back", async () => {
    const { stagedBuild, restoreInterruptedSwap } = await load();
    for (const next of ["restore", "good build", "failed build"] as const) {
      const dir = builtPackage();
      const before = snapshot(join(dir, "dist"));
      expect(await exited(driver(dir, `${WRITE_NEW} return 0;`, "betweenSteps: () => process.exit(9)"))).toBe(9);
      expect(existsSync(join(dir, "dist"))).toBe(false);
      expect(snapshot(join(dir, "dist.previous"))).toEqual(before);

      if (next === "restore") {
        expect(restoreInterruptedSwap(dir)).toBe(true);
        expect(snapshot(join(dir, "dist"))).toEqual(before);
        expect(restoreInterruptedSwap(dir)).toBe(false);
      } else if (next === "good build") {
        // Back before the first step runs: a build takes a while, and may be stopped as well.
        let during: unknown;
        expect(await stagedBuild({ packageDir: dir, out: () => {}, build: (staging) => { during = existsSync(join(dir, "dist")) && snapshot(join(dir, "dist")); return writeNew(staging); } })).toBe(0);
        expect(during).toEqual(before);
        expect(snapshot(join(dir, "dist"))).toEqual(NEW);
        expect(leftovers(dir)).toEqual([]);
      } else {
        expect(await stagedBuild({ packageDir: dir, build: () => 2, out: () => {} })).toBe(2);
        expect(snapshot(join(dir, "dist"))).toEqual(before);
        expect(leftovers(dir)).toEqual([]);
      }
    }
  }, 30_000);

  it("a lock another build has just created, with no process number in it yet, is not taken from it", async () => {
    const { stagedBuild } = await load();
    const dir = builtPackage();
    const lock = join(dir, "dist.lock");
    writeFileSync(lock, "");
    let lockSeenByBuild = false;
    const started = Date.now();
    const code = await stagedBuild({ packageDir: dir, out: () => {}, build: (staging) => { lockSeenByBuild = existsSync(lock); return writeNew(staging); } });
    // Not cleared as a leftover when the build started, and waited for before the renames. Nobody ever
    // wrote a number into it, so after a second it is taken over.
    expect(lockSeenByBuild).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(code).toBe(0);
    expect(snapshot(join(dir, "dist"))).toEqual(NEW);
    expect(leftovers(dir)).toEqual([]);
  }, 30_000);

  /** A lock whose process is gone, as a killed build leaves it. */
  async function abandonedLock(dir: string): Promise<void> {
    const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true });
    await exited(gone);
    writeFileSync(join(dir, "dist.lock"), String(gone.pid));
  }

  it("only one of two builds started together takes over an abandoned lock", async () => {
    const dir = builtPackage();
    await abandonedLock(dir);
    // Between its renames a build stays a while, and says so when another one is there too.
    writeFileSync(join(dir, "between.mjs"), `
      import { existsSync, rmdirSync, mkdirSync, writeFileSync } from "node:fs";
      export const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      export const between = () => {
        try { mkdirSync("inside"); } catch { writeFileSync("overlap", ""); return; }
        writeFileSync("entered-" + process.argv[2], "");
        pause(1000);
        rmdirSync("inside");
      };`);
    writeFileSync(join(dir, "contender.mjs"), `
      import fs, { existsSync, mkdirSync, writeFileSync } from "node:fs";
      import { spawn } from "node:child_process";
      import { join, basename } from "node:path";
      import { syncBuiltinESMExports } from "node:module";
      import { between, pause } from "./between.mjs";
      import { stagedBuild } from ${JSON.stringify(stagedBuildUrl)};
      const build = (staging) => { ${WRITE_NEW} return 0; };
      let second;
      if (process.argv[2] === "first") {
        // Found the lock abandoned and is about to remove it, when the second build comes by.
        const unlink = fs.unlinkSync;
        fs.unlinkSync = (path) => {
          if (basename(String(path)) === "dist.lock" && !second) {
            const child = spawn(process.execPath, ["contender.mjs", "second"], { stdio: "ignore", windowsHide: true });
            second = new Promise((done) => child.on("close", done));
            for (let i = 0; i < 60 && !existsSync("entered-second"); i++) pause(50);
          }
          return unlink(path);
        };
        syncBuiltinESMExports();
      }
      const code = await stagedBuild({ packageDir: process.cwd(), build, betweenSteps: between });
      process.exit(code || await second || 0);`);
    const first = spawn(process.execPath, ["contender.mjs", "first"], { cwd: dir, stdio: "ignore", windowsHide: true });
    expect(await exited(first)).toBe(0);
    expect(existsSync(join(dir, "entered-first")) && existsSync(join(dir, "entered-second"))).toBe(true);
    expect(existsSync(join(dir, "overlap"))).toBe(false);
    expect(snapshot(join(dir, "dist"))).toEqual(NEW);
    expect(leftovers(dir)).toEqual([]);
  }, 30_000);

  it("a build killed while it took over an abandoned lock does not stop the next one", async () => {
    const { stagedBuild } = await load();
    const dir = builtPackage();
    await abandonedLock(dir);
    for (let turn = 0; turn < 2; turn++) {
      const killed = driver(dir, `${WRITE_NEW} return 0;`, `...(await (async () => {
        const fs = (await import("node:fs")).default;
        fs.unlinkSync = () => process.exit(9);
        (await import("node:module")).syncBuiltinESMExports();
      })())`);
      expect(await exited(killed)).toBe(9);
    }
    const started = Date.now();
    expect(await stagedBuild({ packageDir: dir, build: writeNew, out: () => {} })).toBe(0);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(snapshot(join(dir, "dist"))).toEqual(NEW);
    expect(leftovers(dir)).toEqual([]);
  }, 30_000);

  it("a failed build does not put the earlier build back while another build is between its renames", async () => {
    const { stagedBuild } = await load();
    const dir = builtPackage();
    const before = snapshot(join(dir, "dist"));
    // What another build's swap looks like halfway: its lock, and dist renamed to dist.previous.
    const lock = join(dir, "dist.lock");
    writeFileSync(lock, String(process.pid));
    renameSync(join(dir, "dist"), join(dir, "dist.previous"));
    let restoredEarly: boolean | null = null;
    setTimeout(() => {
      restoredEarly = existsSync(join(dir, "dist"));
      // That build ends without finishing; only now may the earlier build be put back.
      rmSync(lock);
    }, 400);
    expect(await stagedBuild({ packageDir: dir, build: () => 2, out: () => {} })).toBe(2);
    expect(restoredEarly).toBe(false);
    expect(snapshot(join(dir, "dist"))).toEqual(before);
    expect(leftovers(dir)).toEqual([]);
  }, 30_000);

  it("never restores a previous build over a dist that exists", async () => {
    const { restoreInterruptedSwap } = await load();
    const dir = builtPackage();
    mkdirSync(join(dir, "dist.previous"));
    writeFileSync(join(dir, "dist.previous", "index.js"), "older\n");
    expect(restoreInterruptedSwap(dir)).toBe(false);
    expect(readFileSync(join(dir, "dist", "index.js"), "utf8")).toBe("old index\n");
  });

  it("a file of dist that a program has open does not stop the build or mix two builds", async () => {
    const { stagedBuild } = await load();
    const dir = builtPackage();
    const fd = openSync(join(dir, "dist", "index.js"), "r");
    try {
      const code = await stagedBuild({ packageDir: dir, build: writeNew, out: () => {}, retryMs: 400 });
      const now = snapshot(join(dir, "dist"));
      // Either the whole new build or, where the system refuses the rename, the whole old one.
      if (code === 0) expect(now).toEqual(NEW);
      else expect(now["build-info.json"]).toBe(`{"buildSha":"old"}`);
      expect(Object.keys(now).includes("gone.js")).toBe(code !== 0);
    } finally {
      closeSync(fd);
    }
    expect(await stagedBuild({ packageDir: dir, build: writeNew, out: () => {} })).toBe(0);
    expect(snapshot(join(dir, "dist"))).toEqual(NEW);
    expect(leftovers(dir)).toEqual([]);
  }, 30_000);
});
