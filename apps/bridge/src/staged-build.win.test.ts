import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = resolve("../..");
const stagedBuildUrl = pathToFileURL(join(repoRoot, "scripts", "staged-build.mjs")).href;

interface StagedBuild {
  stagedBuild(options: {
    packageDir: string;
    build: (staging: string) => Promise<number> | number;
    out?: (text: string) => void;
    retryMs?: number;
  }): Promise<number>;
}
const load = async (): Promise<StagedBuild> => (await import(stagedBuildUrl)) as StagedBuild;

const scratchDirs: string[] = [];
afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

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

const leftovers = (dir: string) => readdirSync(dir).filter((name) => name.startsWith("dist."));
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe("putting a build in place (Windows)", () => {
  function builtPackage(): string {
    const dir = mkdtempSync(join(tmpdir(), "meridian-swap-win-"));
    scratchDirs.push(dir);
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist", "index.js"), "old index\n");
    writeFileSync(join(dir, "dist", "gone.js"), "only in old\n");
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

  // Windows refuses to rename a folder while another program's working folder is inside it. The process
  // below stands in for such a program.
  it("waits for a dist that is in use, and gives up without touching it", async () => {
    const { stagedBuild } = await load();
    const dir = builtPackage();
    const before = snapshot(join(dir, "dist"));
    const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: join(dir, "dist"), stdio: "ignore", windowsHide: true });
    try {
      await sleep(500);
      let said = "";
      expect(await stagedBuild({ packageDir: dir, build: writeNew, out: (text) => (said += text), retryMs: 400 })).toBe(1);
      expect(said).toMatch(/build: .*in use/);
      expect(said).not.toContain(dir);
      expect(snapshot(join(dir, "dist"))).toEqual(before);
      expect(leftovers(dir)).toEqual([]);

      // Released while the build is still trying: the build goes through.
      setTimeout(() => holder.kill(), 300);
      expect(await stagedBuild({ packageDir: dir, build: writeNew, out: () => {}, retryMs: 10_000 })).toBe(0);
      expect(snapshot(join(dir, "dist"))).toEqual(NEW);
      expect(leftovers(dir)).toEqual([]);
    } finally {
      holder.kill();
    }
  }, 30_000);
});
