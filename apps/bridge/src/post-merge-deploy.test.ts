import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDeployFeature } from "./features/deploy.js";
import type { FeatureContext } from "./features/context.js";
import {
  buildFailureLine,
  classifyChangedPaths,
  detachedSpawnOptions,
  isBridgeBuildStale,
  launchDetachedCommand,
  PostMergeDeploy,
  readDiskBridgeBuild,
  type BridgeBuildStamp,
  type CommandRunner,
} from "./post-merge-deploy.js";
import type { GitRunner } from "./sessions/worktree.js";

let repo: string;
let other: string;

function meridianShaped(folder: string, withRuntime = false): void {
  for (const pkg of ["ui", "bridge"]) {
    mkdirSync(join(folder, "apps", pkg), { recursive: true });
    writeFileSync(join(folder, "apps", pkg, "package.json"), "{}");
  }
  mkdirSync(join(folder, "scripts", "pm"), { recursive: true });
  writeFileSync(join(folder, "scripts", "restart-service.ps1"), "");
  if (withRuntime) {
    mkdirSync(join(folder, "apps", "runtime"), { recursive: true });
    writeFileSync(join(folder, "apps", "runtime", "Cargo.toml"), "");
    writeFileSync(join(folder, "scripts", "pm", "swap_runtime.ps1"), "");
  }
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "deploy-repo-"));
  other = mkdtempSync(join(tmpdir(), "deploy-other-"));
  meridianShaped(repo, true);
});
afterEach(() => {
  rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  rmSync(other, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

/** A git whose `diff --name-only A..B` answers from a table. */
function fakeGit(diffs: Record<string, string[]>): GitRunner & { calls: string[][] } {
  const calls: string[][] = [];
  const git: GitRunner = async (args) => {
    calls.push(args);
    if (args[0] === "diff") {
      const files = diffs[args[2]!];
      return files ? { code: 0, stdout: files.join("\n"), stderr: "" } : { code: 128, stdout: "", stderr: "fatal: bad revision" };
    }
    if (args[0] === "rev-parse") return { code: 0, stdout: "abc123def456\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  return Object.assign(git, { calls });
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !condition(); i++) await new Promise((r) => setTimeout(r, 0));
  expect(condition()).toBe(true);
}

/** A build runner the test releases by hand; records every command and checks none overlap. */
function gatedRunner(codes: Record<string, number> = {}) {
  const runs: string[] = [];
  const waiting: Array<() => void> = [];
  let active = 0;
  let maxActive = 0;
  const run: CommandRunner = async (command, args) => {
    const label = command === "pnpm" ? String(args[1]) : command;
    runs.push(label);
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise<void>((release) => waiting.push(release));
    active--;
    return { code: codes[label] ?? 0, output: codes[label] ? "error TS2322: broken\n" : "" };
  };
  return {
    run, runs, get maxActive() { return maxActive; },
    async releaseAll(deploy: PostMergeDeploy) {
      for (let i = 0; i < 50 && (waiting.length || deploy.busy); i++) {
        while (waiting.length) waiting.shift()!();
        await new Promise((r) => setTimeout(r, 0));
      }
      await deploy.idle();
    },
    async releaseOne() {
      for (let i = 0; i < 50 && !waiting.length; i++) await new Promise((r) => setTimeout(r, 0));
      waiting.shift()!();
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}

describe("classifyChangedPaths", () => {
  it("maps each folder to its layer and shared/ to both UI and Bridge", () => {
    expect([...classifyChangedPaths(["apps/ui/src/App.tsx"])]).toEqual(["ui"]);
    expect([...classifyChangedPaths(["apps/bridge/src/server.ts"])]).toEqual(["bridge"]);
    expect([...classifyChangedPaths(["apps/runtime/src/main.rs"])]).toEqual(["runtime"]);
    expect(classifyChangedPaths(["shared/models.json"])).toEqual(new Set(["ui", "bridge"]));
    expect(classifyChangedPaths(["apps\\ui\\x.ts", "apps/runtime/Cargo.toml"])).toEqual(new Set(["ui", "runtime"]));
  });

  it("finds nothing to deploy in a docs-only or scripts-only merge", () => {
    expect(classifyChangedPaths(["TECHNICAL-GUIDE.md", "docs/chat.md", "scripts/gate.mjs", ""]).size).toBe(0);
    expect(classifyChangedPaths(["apps/uix/file.ts", "sharedthing.txt"]).size).toBe(0);
  });
});

describe("PostMergeDeploy", () => {
  it("builds the UI and Bridge after a merge that touched them, counts them, and only counts the Runtime", async () => {
    const git = fakeGit({ "a..b": ["apps/ui/src/x.tsx", "apps/bridge/src/y.ts", "apps/runtime/src/z.rs"] });
    const runner = gatedRunner();
    const deploy = new PostMergeDeploy({ git, run: runner.run, servedRepo: repo, launchDetached: () => {} });
    deploy.onLanded({ folder: repo, beforeSha: "a", afterSha: "b" });
    await until(() => deploy.status().building.ui);
    expect(deploy.status().building).toEqual({ ui: true, bridge: false, runtime: false });
    await runner.releaseAll(deploy);
    expect(runner.runs).toEqual(["@meridian/ui", "@meridian/bridge"]);
    expect(deploy.status()).toMatchObject({ pending: { ui: 1, bridge: 1, runtime: 1 }, uiSha: "b", lastError: null, building: { ui: false, bridge: false, runtime: false } });
  });

  it("does nothing for a docs-only merge", async () => {
    const runner = gatedRunner();
    const deploy = new PostMergeDeploy({ git: fakeGit({ "a..b": ["README.md"] }), run: runner.run, servedRepo: repo });
    deploy.onLanded({ folder: repo, beforeSha: "a", afterSha: "b" });
    await deploy.idle();
    expect(runner.runs).toEqual([]);
    expect(deploy.status().pending).toEqual({ ui: 0, bridge: 0, runtime: 0 });
  });

  it("skips a landing that did not move HEAD, a folder that is not Meridian, and another checkout of Meridian", async () => {
    const git = fakeGit({ "a..b": ["apps/ui/x.ts"] });
    const runner = gatedRunner();
    const deploy = new PostMergeDeploy({ git, run: runner.run, servedRepo: repo });
    deploy.onLanded({ folder: repo, beforeSha: "a", afterSha: "a" });
    deploy.onLanded({ folder: repo, beforeSha: "", afterSha: "b" });
    deploy.onLanded({ folder: other, beforeSha: "a", afterSha: "b" });
    meridianShaped(other);
    deploy.onLanded({ folder: other, beforeSha: "a", afterSha: "b" });
    await deploy.idle();
    expect(deploy.busy).toBe(false);
    expect(git.calls).toEqual([]);
    expect(runner.runs).toEqual([]);
  });

  it("serializes builds from concurrent merges and accumulates the counts", async () => {
    const git = fakeGit({
      "a..b": ["apps/ui/1.ts", "apps/bridge/1.ts"],
      "b..c": ["apps/bridge/2.ts", "apps/runtime/2.rs"],
      "c..d": ["shared/contracts/x.d.ts"],
    });
    const runner = gatedRunner();
    const deploy = new PostMergeDeploy({ git, run: runner.run, servedRepo: repo });
    deploy.onLanded({ folder: repo, beforeSha: "a", afterSha: "b" });
    deploy.onLanded({ folder: repo, beforeSha: "b", afterSha: "c" });
    deploy.onLanded({ folder: repo, beforeSha: "c", afterSha: "d" });
    await runner.releaseAll(deploy);
    expect(runner.maxActive).toBe(1);
    expect(runner.runs).toEqual(["@meridian/ui", "@meridian/bridge", "@meridian/bridge", "@meridian/ui", "@meridian/bridge"]);
    expect(deploy.status()).toMatchObject({ pending: { ui: 2, bridge: 3, runtime: 1 }, uiSha: "d" });
  });

  it("records a failed build without counting it, keeps earlier counts, and a later build of another layer does not hide it", async () => {
    const git = fakeGit({ "a..b": ["apps/ui/1.ts"], "b..c": ["apps/bridge/1.ts"], "c..d": ["apps/ui/2.ts"] });
    const failing = gatedRunner({ "@meridian/bridge": 1 });
    const deploy = new PostMergeDeploy({ git, run: failing.run, servedRepo: repo });
    deploy.onLanded({ folder: repo, beforeSha: "a", afterSha: "b" });
    deploy.onLanded({ folder: repo, beforeSha: "b", afterSha: "c" });
    await failing.releaseAll(deploy);
    expect(deploy.status().pending).toEqual({ ui: 1, bridge: 0, runtime: 0 });
    expect(deploy.status().lastError).toMatch(/Bridge build failed at c: error TS2322: broken/);
    deploy.onLanded({ folder: repo, beforeSha: "c", afterSha: "d" });
    await failing.releaseAll(deploy);
    expect(deploy.status().lastError).toMatch(/Bridge build failed/);
  });

  it("leaves the running Bridge alone when a Bridge build fails: neither the launcher nor the script is asked to restart it", async () => {
    let asked = 0;
    const launched: string[] = [];
    const failing = gatedRunner({ "@meridian/bridge": 1 });
    const deploy = new PostMergeDeploy({
      git: fakeGit({ "a..b": ["apps/bridge/1.ts"] }),
      run: failing.run,
      servedRepo: repo,
      restartBlocking: () => 0,
      launcherRestart: () => { asked++; return true; },
      launchDetached: (command) => launched.push(command),
    });
    deploy.onLanded({ folder: repo, beforeSha: "a", afterSha: "b" });
    await failing.releaseAll(deploy);
    deploy.onChatIdle();
    expect(deploy.status().lastError).toMatch(/Bridge build failed at b/);
    expect(deploy.status()).toMatchObject({ pending: { bridge: 0 }, bridgeRestartPending: false });
    expect(asked).toBe(0);
    expect(launched).toHaveLength(0);
  });

  it("reports a merge it cannot diff", async () => {
    const deploy = new PostMergeDeploy({ git: fakeGit({}), run: gatedRunner().run, servedRepo: repo });
    deploy.onLanded({ folder: repo, beforeSha: "x", afterSha: "y" });
    await deploy.idle();
    expect(deploy.status().lastError).toMatch(/Could not list what the merge changed: fatal: bad revision/);
    expect(deploy.status().lastErrorKind).toBe("build");
  });

  it("retryBuild rebuilds a failed build, keeps lastError until it succeeds, and notifies onApplied only on success", async () => {
    const codes: Record<string, number> = { "@meridian/ui": 1, "@meridian/bridge": 1 };
    const runner = gatedRunner(codes);
    const applied: string[] = [];
    const deploy = new PostMergeDeploy({
      git: fakeGit({ "a..b": ["apps/ui/1.ts", "apps/bridge/1.ts"] }),
      run: runner.run,
      servedRepo: repo,
      launchDetached: () => {},
    });
    deploy.onApplied((sha) => applied.push(sha));

    // Nothing failed yet: retryBuild refuses.
    expect(() => deploy.retryBuild()).toThrow(/no failed build/i);

    deploy.onLanded({ folder: repo, beforeSha: "a", afterSha: "b" });
    await runner.releaseAll(deploy);
    // UI failed, so Bridge did not run yet and applied was not fired.
    expect(runner.runs).toEqual(["@meridian/ui"]);
    expect(deploy.status()).toMatchObject({ lastErrorKind: "build", pending: { ui: 0, bridge: 0 } });
    expect(deploy.status().lastError).toMatch(/UI build failed at b/);
    expect(applied).toEqual([]);

    // Retry while UI succeeds and Bridge fails: error stays visible during UI build, clears UI, then reports Bridge failure.
    codes["@meridian/ui"] = 0;
    deploy.retryBuild();
    await until(() => deploy.status().building.ui);
    expect(deploy.status().lastError).toMatch(/UI build failed at b/);
    expect(() => deploy.retryBuild()).toThrow(/already running/i);
    await runner.releaseAll(deploy);
    expect(runner.runs).toEqual(["@meridian/ui", "@meridian/ui", "@meridian/bridge"]);
    expect(deploy.status()).toMatchObject({ pending: { ui: 1, bridge: 0 }, uiSha: "b", lastErrorKind: "build" });
    expect(deploy.status().lastError).toMatch(/Bridge build failed at b/);
    expect(applied).toEqual([]);

    // Calling restartBridge does not clear a Bridge build error.
    deploy.restartBridge();
    expect(deploy.status().lastError).toMatch(/Bridge build failed at b/);

    // Next retry rebuilds only Bridge (not UI again); once Bridge succeeds, error clears and onApplied fires.
    codes["@meridian/bridge"] = 0;
    deploy.retryBuild();
    await until(() => deploy.status().building.bridge);
    expect(deploy.status().lastError).toMatch(/Bridge build failed at b/);
    await runner.releaseAll(deploy);
    expect(runner.runs).toEqual(["@meridian/ui", "@meridian/ui", "@meridian/bridge", "@meridian/bridge"]);
    expect(deploy.status()).toMatchObject({ pending: { ui: 1, bridge: 1 }, lastError: null, lastErrorKind: null });
    expect(applied).toEqual(["b"]);
    expect(() => deploy.retryBuild()).toThrow(/no failed build/i);
  });

  it("retryBuild retries a failed landing diff and reports each error kind accurately", async () => {
    let diffFails = true;
    const git: GitRunner = async (args) => {
      if (args[0] === "diff") {
        return diffFails
          ? { code: 128, stdout: "", stderr: "fatal: locked" }
          : { code: 0, stdout: "apps/ui/1.ts", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const applied: string[] = [];
    const deploy = new PostMergeDeploy({
      git,
      run: async () => ({ code: 0, output: "" }),
      servedRepo: repo,
      launchDetached: (_cmd, _args, _cwd, onFailure) => onFailure?.("handoff failed"),
    });
    deploy.onApplied((sha) => applied.push(sha));

    deploy.onLanded({ folder: repo, beforeSha: "a", afterSha: "b" });
    await deploy.idle();
    expect(deploy.status().lastErrorKind).toBe("build");
    expect(applied).toEqual([]);

    diffFails = false;
    deploy.retryBuild();
    await deploy.idle();
    expect(deploy.status()).toMatchObject({ pending: { ui: 1 }, lastError: null, lastErrorKind: null });
    expect(applied).toEqual(["b"]);

    deploy.restartBridge();
    expect(deploy.status().lastErrorKind).toBe("bridge-restart");

    deploy.restartFailed("Bridge restart failed once before the new build started.");
    expect(deploy.status().lastErrorKind).toBe("notice");
  });

  it("clears the UI count when the page reports the build it loaded, and only that build", async () => {
    const runner = gatedRunner();
    const deploy = new PostMergeDeploy({ git: fakeGit({ "a..0123456789abcdef": ["apps/ui/1.ts"] }), run: runner.run, servedRepo: repo });
    deploy.onLanded({ folder: repo, beforeSha: "a", afterSha: "0123456789abcdef" });
    await runner.releaseAll(deploy);
    expect(deploy.uiLoaded("fedcba9")).toBe(false);
    expect(deploy.uiLoaded("0123")).toBe(false);
    expect(deploy.status().pending.ui).toBe(1);
    expect(deploy.uiLoaded("0123456-dirty")).toBe(true);
    expect(deploy.status().pending.ui).toBe(0);
  });

  it("keeps the UI and Runtime counts across a restart and starts the Bridge count at zero", async () => {
    const storePath = join(other, "deploy-pending.json");
    const runner = gatedRunner();
    const first = new PostMergeDeploy({ git: fakeGit({ "a..b": ["apps/ui/1.ts", "apps/bridge/1.ts", "apps/runtime/1.rs"] }), run: runner.run, servedRepo: repo, storePath });
    first.onLanded({ folder: repo, beforeSha: "a", afterSha: "b" });
    await runner.releaseAll(first);
    expect(first.status().pending).toEqual({ ui: 1, bridge: 1, runtime: 1 });
    const second = new PostMergeDeploy({ servedRepo: repo, storePath });
    expect(second.status()).toMatchObject({ pending: { ui: 1, bridge: 0, runtime: 1 }, uiSha: "b" });
  });

  it("restarts the Bridge through the restart script, detached, and refuses while a build runs", async () => {
    const launched: Array<{ command: string; args: readonly string[] }> = [];
    const runner = gatedRunner();
    const deploy = new PostMergeDeploy({
      git: fakeGit({ "a..b": ["apps/bridge/1.ts"] }), run: runner.run, servedRepo: repo,
      launchDetached: (command, args) => launched.push({ command, args }),
    });
    deploy.onLanded({ folder: repo, beforeSha: "a", afterSha: "b" });
    await until(() => deploy.status().building.bridge);
    expect(() => deploy.restartBridge()).toThrow(/Bridge build is running/);
    expect(deploy.status().bridgeRestartPending).toBe(false);
    await runner.releaseAll(deploy);
    expect(deploy.status().bridgeRestartPending).toBe(false);
    deploy.restartBridge();
    expect(deploy.status().bridgeRestartPending).toBe(true);
    expect(launched).toHaveLength(1);
    expect(launched[0]!.command).toMatch(/powershell\.exe$/i);
    expect(launched[0]!.args).toEqual([
      "-NoProfile",
      "-NonInteractive",
      "-WindowStyle",
      "Hidden",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      join(repo, "scripts", "restart-service.ps1"),
      "bridge",
    ]);
  });

  it("records lastError and resets autoRestartLaunched when the Bridge restart handoff fails", async () => {
    const logs: string[] = [];
    const callbacks: Array<((message: string) => void) | undefined> = [];
    const runner = gatedRunner();
    const deploy = new PostMergeDeploy({
      git: fakeGit({ "a..b": ["apps/bridge/1.ts"] }),
      run: runner.run,
      servedRepo: repo,
      restartBlocking: () => 0,
      log: (m) => logs.push(m),
      launchDetached: (_command, _args, _cwd, onFailure) => {
        callbacks.push(onFailure);
      },
    });
    deploy.onLanded({ folder: repo, beforeSha: "a", afterSha: "b" });
    await runner.releaseAll(deploy);
    expect(callbacks).toHaveLength(1);
    expect(callbacks[0]).toBeTypeOf("function");
    expect(deploy.status().bridgeRestartPending).toBe(true);

    // Simulate handoff failure: error is recorded and logged, bridgeRestartPending resets, and auto-restart can retry.
    callbacks[0]!("Win32_Process.Create returned 2.");
    expect(deploy.status().bridgeRestartPending).toBe(false);
    expect(deploy.status().lastError).toBe("Bridge restart failed: Win32_Process.Create returned 2.");
    expect(logs.some((l) => l.includes("Bridge restart failed: Win32_Process.Create returned 2."))).toBe(true);

    // Next idle check retries because autoRestartLaunched was reset, and clears the prior Bridge error.
    deploy.onChatIdle();
    expect(callbacks).toHaveLength(2);
    expect(deploy.status().bridgeRestartPending).toBe(true);
    expect(deploy.status().lastError).toBeNull();
  });

  it("builds and swaps the Runtime only on request, and says when it cannot", async () => {
    const runner = gatedRunner();
    const deploy = new PostMergeDeploy({ git: fakeGit({ "a..b": ["apps/runtime/1.rs"] }), run: runner.run, servedRepo: repo });
    deploy.onLanded({ folder: repo, beforeSha: "a", afterSha: "b" });
    await deploy.idle();
    expect(runner.runs).toEqual([]);
    expect(deploy.status().pending.runtime).toBe(1);
    deploy.restartRuntime();
    await runner.releaseOne();
    expect(deploy.status().building.runtime).toBe(true);
    await runner.releaseAll(deploy);
    expect(runner.runs).toEqual(["cargo", expect.stringMatching(/powershell\.exe$/i)]);
    expect(deploy.status().pending.runtime).toBe(0);

    const bare = new PostMergeDeploy({ servedRepo: other });
    expect(() => bare.restartRuntime()).toThrow(/no Runtime build/);
    expect(() => new PostMergeDeploy({ servedRepo: null }).restartRuntime()).toThrow(/not running from Meridian/);
  });

  describe("bridgeStale detection", () => {
    const running: BridgeBuildStamp = {
      buildSha: "aaaa11112222",
      buildDate: "2026-12-07T10:00:00.000Z",
      dirty: false,
      uiSourceSha: "1111aaaa2222",
      bridgeSourceSha: "bbbb11112222",
    };

    it("is false when disk matches running Bridge or only the UI changed cleanly", () => {
      const same = new PostMergeDeploy({ servedRepo: repo, runningBuild: running, readDiskBuild: () => ({ ...running }) });
      expect(same.status().bridgeStale).toBe(false);

      const uiOnly = new PostMergeDeploy({
        servedRepo: repo,
        runningBuild: running,
        readDiskBuild: () => ({
          ...running,
          buildSha: "cccc33334444",
          buildDate: "2026-12-07T11:00:00.000Z",
          uiSourceSha: "9999ffff8888",
        }),
      });
      expect(uiOnly.status().bridgeStale).toBe(false);
    });

    it("is true when disk bridgeSourceSha differs from running Bridge", () => {
      const deploy = new PostMergeDeploy({
        servedRepo: repo,
        runningBuild: running,
        readDiskBuild: () => ({ ...running, buildSha: "dddd55556666", bridgeSourceSha: "eeee77778888" }),
      });
      expect(deploy.status().bridgeStale).toBe(true);
    });

    it("is true for a newer dirty build or when dirty state flips", () => {
      const dirtyDisk = new PostMergeDeploy({
        servedRepo: repo,
        runningBuild: running,
        readDiskBuild: () => ({ ...running, dirty: true, buildDate: "2026-12-07T10:05:00.000Z" }),
      });
      expect(dirtyDisk.status().bridgeStale).toBe(true);

      const bothDirtyNewer = new PostMergeDeploy({
        servedRepo: repo,
        runningBuild: { ...running, dirty: true },
        readDiskBuild: () => ({ ...running, dirty: true, buildDate: "2026-12-07T10:05:00.000Z" }),
      });
      expect(bothDirtyNewer.status().bridgeStale).toBe(true);

      const bothDirtySameDate = new PostMergeDeploy({
        servedRepo: repo,
        runningBuild: { ...running, dirty: true },
        readDiskBuild: () => ({ ...running, dirty: true }),
      });
      expect(bothDirtySameDate.status().bridgeStale).toBe(false);
    });

    it("falls back to buildSha when disk bridgeSourceSha is missing or unstamped", () => {
      expect(isBridgeBuildStale(running, { buildSha: "ffff99990000", buildDate: "2026-12-07T11:00:00.000Z", dirty: false })).toBe(true);
      expect(isBridgeBuildStale(running, { buildSha: "ffff99990000", buildDate: "2026-12-07T11:00:00.000Z", dirty: false, bridgeSourceSha: "unstamped" })).toBe(true);
    });

    it("is false while building.bridge is true, when servedRepo is null, or when disk/running stamp is missing, corrupt, or unstamped", async () => {
      const runner = gatedRunner();
      const buildingDeploy = new PostMergeDeploy({
        git: fakeGit({ "a..b": ["apps/bridge/1.ts"] }),
        run: runner.run,
        servedRepo: repo,
        runningBuild: running,
        readDiskBuild: () => ({ ...running, bridgeSourceSha: "eeee77778888" }),
      });
      buildingDeploy.onLanded({ folder: repo, beforeSha: "a", afterSha: "b" });
      await until(() => buildingDeploy.status().building.bridge);
      expect(buildingDeploy.status().bridgeStale).toBe(false);
      await runner.releaseAll(buildingDeploy);
      expect(buildingDeploy.status().bridgeStale).toBe(true);

      expect(new PostMergeDeploy({ servedRepo: null, runningBuild: running, readDiskBuild: () => ({ ...running, bridgeSourceSha: "eeee77778888" }) }).status().bridgeStale).toBe(false);
      expect(new PostMergeDeploy({ servedRepo: repo, runningBuild: running, readDiskBuild: () => null }).status().bridgeStale).toBe(false);
      expect(new PostMergeDeploy({ servedRepo: repo, runningBuild: running, readDiskBuild: () => { throw new Error("ENOENT"); } }).status().bridgeStale).toBe(false);
      expect(new PostMergeDeploy({
        servedRepo: repo,
        runningBuild: { buildSha: "unstamped", buildDate: "unstamped", dirty: "unstamped", uiSourceSha: "unstamped", bridgeSourceSha: "unstamped" },
        readDiskBuild: () => ({ ...running, bridgeSourceSha: "eeee77778888" }),
      }).status().bridgeStale).toBe(false);
    });

    it("reads build-info.json and falls back safely to dist/config.js", () => {
      expect(readDiskBridgeBuild(repo)).toBeNull();

      const distDir = join(repo, "apps", "bridge", "dist");
      mkdirSync(distDir, { recursive: true });
      const configStamp = { ...running, bridgeSourceSha: "cccc11112222" };
      writeFileSync(
        join(distDir, "config.js"),
        `export const BUILD_IDENTITY = typeof ${JSON.stringify(configStamp)} !== "undefined" ? ${JSON.stringify(configStamp)} : {};\n`,
      );
      expect(readDiskBridgeBuild(repo)).toEqual(configStamp);

      // Corrupt build-info.json falls back cleanly to config.js
      writeFileSync(join(distDir, "build-info.json"), "{mid-write");
      expect(readDiskBridgeBuild(repo)).toEqual(configStamp);

      // Valid build-info.json takes precedence
      const jsonStamp = { ...running, bridgeSourceSha: "dddd22223333" };
      writeFileSync(join(distDir, "build-info.json"), JSON.stringify(jsonStamp));
      expect(readDiskBridgeBuild(repo)).toEqual(jsonStamp);
    });
  });

  describe("auto-restart Bridge when idle", () => {
    it("automatically restarts the Bridge when a Bridge build finishes and nothing holds the restart", async () => {
      const launched: Array<{ command: string; args: readonly string[] }> = [];
      const runner = gatedRunner();
      const deploy = new PostMergeDeploy({
        git: fakeGit({ "a..b": ["apps/bridge/1.ts"] }),
        run: runner.run,
        servedRepo: repo,
        restartBlocking: () => 0,
        launchDetached: (command, args) => launched.push({ command, args }),
      });
      deploy.onLanded({ folder: repo, beforeSha: "a", afterSha: "b" });
      await runner.releaseAll(deploy);
      expect(launched).toHaveLength(1);
      expect(launched[0]!.args.slice(-2)).toEqual([join(repo, "scripts", "restart-service.ps1"), "bridge"]);
      // Calling onChatIdle again does not launch a duplicate restart.
      deploy.onChatIdle();
      expect(launched).toHaveLength(1);
    });

    it("defers auto-restart while work holds the restart and fires once onChatIdle() sees none", async () => {
      let turns = 2;
      const launched: Array<{ command: string; args: readonly string[] }> = [];
      const runner = gatedRunner();
      const deploy = new PostMergeDeploy({
        git: fakeGit({ "a..b": ["apps/bridge/1.ts"], "b..c": ["apps/bridge/2.ts"] }),
        run: runner.run,
        servedRepo: repo,
        restartBlocking: () => turns,
        launchDetached: (command, args) => launched.push({ command, args }),
      });
      deploy.onLanded({ folder: repo, beforeSha: "a", afterSha: "b" });
      await runner.releaseAll(deploy);
      expect(deploy.status().pending.bridge).toBe(1);
      expect(launched).toHaveLength(0);

      // Still busy with 1 chat turn: stay deferred.
      turns = 1;
      deploy.onChatIdle();
      expect(launched).toHaveLength(0);

      // All chat turns finished: auto-restart fires once.
      turns = 0;
      deploy.onChatIdle();
      expect(launched).toHaveLength(1);

      // Repeated onChatIdle() does not duplicate.
      deploy.onChatIdle();
      expect(launched).toHaveLength(1);

      // A newer Bridge build resets the guard and can auto-restart again.
      deploy.onLanded({ folder: repo, beforeSha: "b", afterSha: "c" });
      await runner.releaseAll(deploy);
      expect(launched).toHaveLength(2);
    });

    it("never loops on failure when auto-restart cannot launch", async () => {
      const logs: string[] = [];
      const runner = gatedRunner();
      const deploy = new PostMergeDeploy({
        git: fakeGit({ "a..b": ["apps/bridge/1.ts"] }),
        run: runner.run,
        servedRepo: other, // has no restart-service.ps1
        restartBlocking: () => 0,
        launchDetached: () => { throw new Error("should not be reached"); },
        log: (m) => logs.push(m),
      });
      meridianShaped(other);
      rmSync(join(other, "scripts", "restart-service.ps1"), { force: true });
      deploy.onLanded({ folder: other, beforeSha: "a", afterSha: "b" });
      await runner.releaseAll(deploy);
      expect(logs.filter((l) => l.includes("auto-restart Bridge skipped"))).toHaveLength(1);
      // Calling onChatIdle does not retry/loop on the same build.
      deploy.onChatIdle();
      expect(logs.filter((l) => l.includes("auto-restart Bridge skipped"))).toHaveLength(1);
    });

    it("queues manual restartBridge() while work holds the restart without launching, then launches when onChatIdle() sees none", () => {
      let turns = 2;
      const logs: string[] = [];
      const launched: Array<{ command: string; args: readonly string[] }> = [];
      const deploy = new PostMergeDeploy({
        servedRepo: repo,
        restartBlocking: () => turns,
        log: (m) => logs.push(m),
        launchDetached: (command, args) => launched.push({ command, args }),
      });

      deploy.restartBridge();
      expect(launched).toHaveLength(0);
      expect(deploy.status().bridgeRestartPending).toBe(true);
      expect(logs).toContain("deploy: Bridge restart queued until Project Chat, reviews and pull request turns finish");

      // Still active: stays queued and does not launch.
      turns = 1;
      deploy.onChatIdle();
      expect(launched).toHaveLength(0);
      expect(deploy.status().bridgeRestartPending).toBe(true);

      // Idle: launches once and does not duplicate on subsequent idle notifications.
      turns = 0;
      deploy.onChatIdle();
      expect(launched).toHaveLength(1);
      expect(launched[0]!.args.slice(-2)).toEqual([join(repo, "scripts", "restart-service.ps1"), "bridge"]);
      expect(deploy.status().bridgeRestartPending).toBe(true);

      deploy.onChatIdle();
      expect(launched).toHaveLength(1);
    });

    it("saves the resume marks of running tasks before it hands the restart off", () => {
      const order: string[] = [];
      const deploy = new PostMergeDeploy({
        servedRepo: repo,
        restartBlocking: () => 0,
        prepareRestart: () => { order.push("marks"); return true; },
        launchDetached: () => { order.push("launch"); },
      });
      deploy.restartBridge();
      expect(order).toEqual(["marks", "launch"]);
    });

    describe("through the launcher that started the Bridge", () => {
      const scriptArgs = () => [
        "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File",
        join(repo, "scripts", "restart-service.ps1"), "bridge",
      ];

      it("saves the resume marks, then lets the launcher restart it, and never runs the script", () => {
        const order: string[] = [];
        const logs: string[] = [];
        const deploy = new PostMergeDeploy({
          servedRepo: repo,
          restartBlocking: () => 0,
          prepareRestart: () => { order.push("marks"); return true; },
          launcherRestart: () => { order.push("launcher"); return true; },
          launchDetached: () => { order.push("script"); },
          log: (m) => logs.push(m),
        });
        deploy.restartBridge();
        expect(order).toEqual(["marks", "launcher"]);
        expect(deploy.status().bridgeRestartPending).toBe(true);
        expect(logs).toContain("deploy: Bridge is closing for its launcher to start the new build");
      });

      it("treats a second request while the Bridge is closing as the same restart", async () => {
        let asked = 0;
        const launched: string[] = [];
        const runner = gatedRunner();
        const deploy = new PostMergeDeploy({
          git: fakeGit({ "a..b": ["apps/bridge/1.ts"] }),
          run: runner.run,
          servedRepo: repo,
          restartBlocking: () => 0,
          launcherRestart: () => { asked++; return true; },
          launchDetached: (command) => launched.push(command),
        });
        deploy.restartBridge();
        deploy.restartBridge();
        deploy.onChatIdle();
        // Not even a Bridge build that finishes meanwhile asks again.
        deploy.onLanded({ folder: repo, beforeSha: "a", afterSha: "b" });
        await runner.releaseAll(deploy);
        deploy.restartBridge();
        expect(asked).toBe(1);
        expect(launched).toHaveLength(0);
        expect(deploy.status().bridgeRestartPending).toBe(true);
      });

      it("uses the restart script exactly as before when no launcher is running", () => {
        const launched: Array<{ command: string; args: readonly string[]; cwd: string }> = [];
        const deploy = new PostMergeDeploy({
          servedRepo: repo,
          launcherRestart: () => false,
          launchDetached: (command, args, cwd) => launched.push({ command, args, cwd }),
        });
        deploy.restartBridge();
        expect(launched).toHaveLength(1);
        expect(launched[0]!.command).toMatch(/powershell\.exe$/i);
        expect(launched[0]!.args).toEqual(scriptArgs());
        expect(launched[0]!.cwd).toBe(repo);
        // The script path keeps its own behaviour: asked again, it is handed off again.
        deploy.restartBridge();
        expect(launched).toHaveLength(2);
      });

      it("falls back to the restart script when the launcher path fails", () => {
        const logs: string[] = [];
        const launched: Array<readonly string[]> = [];
        const deploy = new PostMergeDeploy({
          servedRepo: repo,
          launcherRestart: () => { throw new Error("lock unreadable"); },
          launchDetached: (_command, args) => launched.push(args),
          log: (m) => logs.push(m),
        });
        deploy.restartBridge();
        expect(launched).toEqual([scriptArgs()]);
        expect(logs.some((l) => l.includes("the launcher could not restart the Bridge (lock unreadable); using restart-service.ps1"))).toBe(true);
        expect(deploy.status().bridgeRestartPending).toBe(true);
      });

      it("waits for the work a restart waits for before it asks the launcher", () => {
        let blocking = 2;
        let asked = 0;
        const deploy = new PostMergeDeploy({
          servedRepo: repo,
          restartBlocking: () => blocking,
          launcherRestart: () => { asked++; return true; },
          launchDetached: () => { throw new Error("the script must not run"); },
        });
        deploy.restartBridge();
        expect(asked).toBe(0);
        expect(deploy.status().bridgeRestartPending).toBe(true);
        blocking = 1;
        deploy.onChatIdle();
        expect(asked).toBe(0);
        blocking = 0;
        deploy.onChatIdle();
        expect(asked).toBe(1);
      });

      it("does not ask the launcher when the resume marks cannot be saved", () => {
        let asked = 0;
        const deploy = new PostMergeDeploy({
          servedRepo: repo,
          restartBlocking: () => 0,
          prepareRestart: () => false,
          launcherRestart: () => { asked++; return true; },
          launchDetached: () => { throw new Error("the script must not run"); },
        });
        expect(() => deploy.restartBridge()).toThrowError(expect.objectContaining({ code: "resume_marks_unsaved" }));
        expect(asked).toBe(0);
        expect(deploy.status().bridgeRestartPending).toBe(false);
      });

      it("restarts by itself through the launcher when a Bridge build finishes", async () => {
        let asked = 0;
        const runner = gatedRunner();
        const deploy = new PostMergeDeploy({
          git: fakeGit({ "a..b": ["apps/bridge/1.ts"] }),
          run: runner.run,
          servedRepo: repo,
          restartBlocking: () => 0,
          launcherRestart: () => { asked++; return true; },
          launchDetached: () => { throw new Error("the script must not run"); },
        });
        deploy.onLanded({ folder: repo, beforeSha: "a", afterSha: "b" });
        await runner.releaseAll(deploy);
        expect(asked).toBe(1);
      });

      it("shows a restart that failed before this Bridge started as the deploy error, until the next restart", () => {
        const deploy = new PostMergeDeploy({ servedRepo: repo, launchDetached: () => {} });
        deploy.restartFailed("Bridge restart failed once before the new build started.");
        expect(deploy.status().lastError).toBe("Bridge restart failed once before the new build started.");
        deploy.restartBridge();
        expect(deploy.status().lastError).toBeNull();
      });
    });

    it("does not save marks for a restart that is only queued", () => {
      let prepared = 0;
      let blocking = 1;
      const launched: string[] = [];
      const deploy = new PostMergeDeploy({
        servedRepo: repo,
        restartBlocking: () => blocking,
        prepareRestart: () => { prepared++; return true; },
        launchDetached: (command) => launched.push(command),
      });
      deploy.restartBridge();
      expect(prepared).toBe(0);
      expect(launched).toHaveLength(0);
      blocking = 0;
      deploy.onChatIdle();
      expect(prepared).toBe(1);
      expect(launched).toHaveLength(1);
    });

    it("holds the restart when the resume marks cannot be saved, and tries again when the next turn ends", async () => {
      let saved = false;
      const logs: string[] = [];
      const launched: string[] = [];
      const runner = gatedRunner();
      const deploy = new PostMergeDeploy({
        git: fakeGit({ "a..b": ["apps/bridge/1.ts"] }),
        run: runner.run,
        servedRepo: repo,
        restartBlocking: () => 0,
        prepareRestart: () => saved,
        launchDetached: (command) => launched.push(command),
        log: (m) => logs.push(m),
      });

      // By hand: refused with a reason, nothing launched.
      expect(() => deploy.restartBridge()).toThrowError(expect.objectContaining({ code: "resume_marks_unsaved" }));
      expect(launched).toHaveLength(0);

      // After a Bridge build: skipped and logged, not launched.
      deploy.onLanded({ folder: repo, beforeSha: "a", afterSha: "b" });
      await runner.releaseAll(deploy);
      expect(launched).toHaveLength(0);
      expect(logs.some((l) => l.includes("auto-restart Bridge skipped"))).toBe(true);

      saved = true;
      deploy.onChatIdle();
      expect(launched).toHaveLength(1);
    });
  });
});

describe("launchDetachedCommand", () => {
  it("uses detached: false on Windows and detached: true on non-Windows while capturing stdio", () => {
    expect(detachedSpawnOptions(repo, "win32")).toEqual({
      cwd: repo,
      detached: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    expect(detachedSpawnOptions(repo, "linux")).toEqual({
      cwd: repo,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  });

  it("reports non-zero exit output via onFailure", async () => {
    const failure = await new Promise<string>((resolve) => {
      launchDetachedCommand(
        process.execPath,
        ["-e", "console.error('handoff failed line'); process.exit(2);"],
        repo,
        resolve,
      );
    });
    expect(failure).toBe("handoff failed line");
  });

  it("reports spawn errors via onFailure", async () => {
    const failure = await new Promise<string>((resolve) => {
      launchDetachedCommand(join(other, "definitely-missing-binary-xyz"), [], repo, resolve);
    });
    expect(failure.length).toBeGreaterThan(0);
  });
});

describe("/deploy routes", () => {
  let server: Server;
  let base: string;
  let deploy: PostMergeDeploy;
  let runner: ReturnType<typeof gatedRunner>;
  let launched: number;

  beforeEach(async () => {
    runner = gatedRunner();
    launched = 0;
    deploy = new PostMergeDeploy({
      git: fakeGit({ "a..b": ["apps/bridge/1.ts", "apps/ui/1.ts"], "a..b0123456789": ["apps/ui/1.ts"] }), run: runner.run, servedRepo: repo,
      launchDetached: () => { launched++; },
    });
    const context = {
      options: { postMergeDeploy: deploy }, config: { appDataDir: other }, log: () => {},
      requireAuth: (req: IncomingMessage, res: ServerResponse) => {
        if (req.headers.authorization === "Bearer t") return true;
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "Unauthorized" }));
        return false;
      },
    } as unknown as FeatureContext;
    const feature = createDeployFeature(context, {
      chatTurns: () => 5,
      restartBlockers: () => ({ projectChats: 1, reviews: 1, shipping: 0, tasks: 0 }),
    });
    server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      void feature.handle(req, res, { method: req.method ?? "GET", path: url.pathname, url }).then((handled) => {
        if (!handled) res.writeHead(404).end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await runner.releaseAll(deploy);
    await new Promise((r) => server.close(r));
  });

  const call = (path: string, init: RequestInit = {}, auth = true) =>
    fetch(base + path, { ...init, headers: { ...(auth ? { authorization: "Bearer t" } : {}), "content-type": "application/json" } });

  it("GET /deploy/status needs the bearer and reports building, pending, the work in flight and the last error", async () => {
    expect((await call("/deploy/status", {}, false)).status).toBe(401);
    const idle = await call("/deploy/status");
    expect(idle.status).toBe(200);
    expect(await idle.json()).toEqual({
      building: { ui: false, bridge: false, runtime: false }, pending: { ui: 0, bridge: 0, runtime: 0 },
      bridgeStale: false, bridgeRestartPending: false, uiSha: null, lastError: null, lastErrorKind: null,
      // Every turn in flight, for older pages, and beside it only what the restart waits for.
      chatTurns: 5, restartBlockers: { projectChats: 1, reviews: 1, shipping: 0, tasks: 0 },
    });
    expect((await call("/deploy/status", { method: "POST", body: "{}" })).status).toBe(405);
  });

  it("POST /deploy/restart-bridge answers 409 while the Bridge is building and launches the restart after", async () => {
    deploy.onLanded({ folder: repo, beforeSha: "a", afterSha: "b" });
    await runner.releaseOne(); // UI build done; the Bridge build is now running.
    await until(() => deploy.status().building.bridge);
    expect((await (await call("/deploy/status")).json()).building.bridge).toBe(true);
    const refused = await call("/deploy/restart-bridge", { method: "POST" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ ok: false, code: "bridge_building" });
    expect(launched).toBe(0);
    await runner.releaseAll(deploy);
    const ok = await call("/deploy/restart-bridge", { method: "POST" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true });
    expect(launched).toBe(1);
  });

  it("POST /deploy/ui-loaded and /deploy/clear reset counts; bad bodies are refused", async () => {
    deploy.onLanded({ folder: repo, beforeSha: "a", afterSha: "b0123456789" });
    await runner.releaseAll(deploy);
    expect((await call("/deploy/ui-loaded", { method: "POST", body: "{}" })).status).toBe(400);
    expect(await (await call("/deploy/ui-loaded", { method: "POST", body: JSON.stringify({ sha: "b012345" }) })).json()).toEqual({ ok: true, cleared: true });
    expect((await call("/deploy/clear", { method: "POST", body: JSON.stringify({ layer: "x" }) })).status).toBe(400);
    expect((await call("/deploy/clear", { method: "POST", body: JSON.stringify({ layer: "bridge" }) })).status).toBe(200);
    expect((await (await call("/deploy/status")).json()).pending).toEqual({ ui: 0, bridge: 0, runtime: 0 });
  });

  it("POST /deploy/restart-runtime starts the build and swap", async () => {
    const started = await call("/deploy/restart-runtime", { method: "POST" });
    expect(started.status).toBe(202);
    expect(await started.json()).toEqual({ ok: true, started: true });
    const again = await call("/deploy/restart-runtime", { method: "POST" });
    expect(again.status).toBe(409);
  });

  it("POST /deploy/retry validates auth/method, refuses with no failed build, and retries a failed build", async () => {
    expect((await call("/deploy/retry", { method: "POST" }, false)).status).toBe(401);
    expect((await call("/deploy/retry", { method: "GET" })).status).toBe(405);
    const none = await call("/deploy/retry", { method: "POST" });
    expect(none.status).toBe(409);
    expect(await none.json()).toMatchObject({ ok: false, code: "no_failed_build" });

    // Cause a build failure on a fresh deploy instance wired into the same feature pattern.
    const codes: Record<string, number> = { "@meridian/ui": 1 };
    const localRunner = gatedRunner(codes);
    const failDeploy = new PostMergeDeploy({
      git: fakeGit({ "a..b": ["apps/ui/1.ts"] }),
      run: localRunner.run,
      servedRepo: repo,
    });
    const ctx = {
      options: { postMergeDeploy: failDeploy }, config: { appDataDir: other }, log: () => {},
      requireAuth: (req: IncomingMessage, res: ServerResponse) => {
        if (req.headers.authorization === "Bearer t") return true;
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "Unauthorized" }));
        return false;
      },
    } as unknown as FeatureContext;
    const feat = createDeployFeature(ctx, { chatTurns: () => 0 });
    const srv = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      void feat.handle(req, res, { method: req.method ?? "GET", path: url.pathname, url }).then((handled) => {
        if (!handled) res.writeHead(404).end();
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const urlBase = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    try {
      failDeploy.onLanded({ folder: repo, beforeSha: "a", afterSha: "b" });
      await localRunner.releaseAll(failDeploy);
      expect(failDeploy.status().lastErrorKind).toBe("build");

      codes["@meridian/ui"] = 0;
      const retried = await fetch(`${urlBase}/deploy/retry`, {
        method: "POST",
        headers: { authorization: "Bearer t", "content-type": "application/json" },
      });
      expect(retried.status).toBe(202);
      expect(await retried.json()).toEqual({ ok: true, started: true });
      await localRunner.releaseAll(failDeploy);
      expect(failDeploy.status()).toMatchObject({ pending: { ui: 1 }, lastError: null, lastErrorKind: null });
    } finally {
      await localRunner.releaseAll(failDeploy);
      await new Promise((r) => srv.close(r));
    }
  });
});

describe("buildFailureLine", () => {
  const checkout = "C:\\work\\Some Folder\\meridian";

  it("shows the compiler's first error, not the package manager's last line", () => {
    const output = [
      "> @meridian/bridge@0.4.1 build",
      "$ node ../../scripts/staged-build.mjs bridge",
      "src/config.ts(121,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      "src/server.ts(9,1): error TS2304: Cannot find name 'nope'.",
      "build: failed; dist is unchanged",
      "[ELIFECYCLE] Command failed with exit code 2.",
      "Exit status 2",
    ].join("\r\n");
    expect(buildFailureLine(output, checkout)).toBe("src/config.ts(121,7): error TS2322: Type 'string' is not assignable to type 'number'.");
  });

  it("reads through the colours a compiler writes for a terminal", () => {
    expect(buildFailureLine("\u001b[96msrc/a.ts\u001b[0m:\u001b[93m3\u001b[0m - \u001b[91merror\u001b[0m\u001b[90m TS2322: \u001b[0mbroken\n", checkout))
      .toBe("src/a.ts:3 - error TS2322: broken");
  });

  it("shows what the build script said when the compiler found nothing", () => {
    const output = "Error: EACCES\n    at writeFileSync (node:fs:1)\nbuild: the build stamp could not be written\nbuild: failed; dist is unchanged\nExit status 1\n";
    expect(buildFailureLine(output, checkout)).toBe("build: the build stamp could not be written");
    expect(buildFailureLine("build: a file or folder of dist is in use by another program, so the new build was not put in place; dist is unchanged\n[ELIFECYCLE] Command failed with exit code 1.\n", checkout))
      .toMatch(/^build: a file or folder of dist is in use/);
  });

  it("shows the bundler's error, and otherwise the last line that is not the package manager's", () => {
    expect(buildFailureLine("vite v7 building for production...\nerror during build:\n[vite:css] Unknown word\n    at parse (x.js:1:1)\n", checkout)).toBe("[vite:css] Unknown word");
    expect(buildFailureLine("something went wrong\n[ELIFECYCLE] Command failed with exit code 1.\nExit status 1\n", checkout)).toBe("something went wrong");
    expect(buildFailureLine("", checkout)).toBe("");
  });

  it("names no folder of the computer it ran on", () => {
    const inside = `${checkout}\\apps\\bridge\\src\\config.ts(3,1): error TS2322: broken`;
    expect(buildFailureLine(inside, checkout)).toBe("apps\\bridge\\src\\config.ts(3,1): error TS2322: broken");
    expect(buildFailureLine(inside.replaceAll("\\", "/").toLowerCase(), checkout)).toBe("apps/bridge/src/config.ts(3,1): error ts2322: broken");
    const elsewhere = buildFailureLine("build: Cannot find module 'D:\\Tools\\My Node\\lib\\x.js' imported from /srv/checkouts/meridian/scripts/y.mjs", checkout);
    expect(elsewhere).toBe("build: Cannot find module 'x.js' imported from y.mjs");
  });

  it("cuts out a checkout whose name has regular expression characters, in any letter case and either slash", () => {
    for (const odd of ["C:\\Work (new)\\C++ [v1.2]\\meridian$", "/srv/Work (new)/C++ [v1.2]/meridian$"]) {
      const line = `${odd}/apps/bridge/src/Config.ts(3,1): error TS2322: '${odd}\\shared\\A.ts' is broken`;
      const shown = "apps/bridge/src/Config.ts(3,1): error TS2322: 'shared\\A.ts' is broken";
      expect(buildFailureLine(line, odd)).toBe(shown);
      expect(buildFailureLine(line, `${odd}/`)).toBe(shown);
      expect(buildFailureLine(line, odd.toUpperCase())).toBe(shown);
      expect(buildFailureLine(line, odd.replaceAll("\\", "/").toLowerCase())).toBe(shown);
    }
    // The dot is a dot: a folder that only looks alike is not the checkout.
    expect(buildFailureLine("lib/v1x2/a.ts(1,1): error TS1: broken", "lib/v1.2")).toBe("lib/v1x2/a.ts(1,1): error TS1: broken");
  });

  it("is what a failed build's notice shows", async () => {
    const output = "$ node ../../scripts/staged-build.mjs bridge\nsrc/config.ts(121,7): error TS2322: Type 'string' is not assignable to type 'number'.\nbuild: failed; dist is unchanged\n[ELIFECYCLE] Command failed with exit code 2.\n";
    const deploy = new PostMergeDeploy({
      git: fakeGit({ "a..b": ["apps/bridge/1.ts"] }),
      run: async () => ({ code: 2, output }),
      servedRepo: repo,
    });
    deploy.onLanded({ folder: repo, beforeSha: "a", afterSha: "b" });
    await deploy.idle();
    expect(deploy.status().lastError).toBe("Bridge build failed at b: src/config.ts(121,7): error TS2322: Type 'string' is not assignable to type 'number'.");
  });
});
