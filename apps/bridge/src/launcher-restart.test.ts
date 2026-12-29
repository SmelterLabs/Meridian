import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appendRestartLog,
  createLauncherRestart,
  LAUNCHER_RESTART_ENV,
  launcherIsRunning,
  localStamp,
  reportRestartOutcome,
  RESTART_ATTEMPT_ENV,
  RESTART_EXIT_CODE,
  restartLogPath,
  takeLauncherStart,
} from "./launcher-restart.js";
import { scriptHostBlocked } from "./tests/script-host.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "launcher-restart-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) await pause(25);
  expect(check()).toBe(true);
}

describe("takeLauncherStart", () => {
  it("reads what the launcher said and removes it, so no child process inherits it", () => {
    const env: NodeJS.ProcessEnv = { [LAUNCHER_RESTART_ENV]: " C:\\logs\\bridge-launcher.lock ", [RESTART_ATTEMPT_ENV]: "2", OTHER: "kept" };
    expect(takeLauncherStart(env)).toEqual({ lockFile: "C:\\logs\\bridge-launcher.lock", restartAttempt: 2 });
    expect(env).toEqual({ OTHER: "kept" });
  });

  it("answers no launcher and no restart for a Bridge started by hand", () => {
    expect(takeLauncherStart({})).toEqual({ lockFile: null, restartAttempt: 0 });
    expect(takeLauncherStart({ [RESTART_ATTEMPT_ENV]: "0" }).restartAttempt).toBe(0);
    expect(takeLauncherStart({ [RESTART_ATTEMPT_ENV]: "nonsense" }).restartAttempt).toBe(0);
  });
});

describe("launcherIsRunning", () => {
  it("is false without a lock file, for a missing one, and for one nothing holds open", () => {
    const free = join(dir, "free.lock");
    writeFileSync(free, "");
    expect(launcherIsRunning(null)).toBe(false);
    expect(launcherIsRunning(join(dir, "missing.lock"))).toBe(false);
    expect(launcherIsRunning(free)).toBe(false);
  });

  it("is false off Windows, where the launcher does not exist", () => {
    expect(launcherIsRunning(join(dir, "any.lock"), "linux")).toBe(false);
  });

  it.runIf(process.platform === "win32")("is true while a script host holds the file as the launcher does, and false once it is gone", async ({ skip }) => {
    const blocked = scriptHostBlocked();
    skip(blocked !== null, blocked ?? "");
    const lock = join(dir, "bridge-launcher.lock");
    const holder = join(dir, "hold.vbs");
    // The same call the launcher makes: opened for appending and kept open.
    writeFileSync(holder, [
      'Set fso = CreateObject("Scripting.FileSystemObject")',
      `Set held = fso.OpenTextFile("${lock}", 8, True)`,
      "WScript.Sleep 60000",
    ].join("\r\n"));
    const child: ChildProcess = spawn("cscript.exe", ["//B", "//Nologo", holder], { stdio: "ignore", windowsHide: true });
    try {
      await until(() => existsSync(lock) && launcherIsRunning(lock));
      expect(launcherIsRunning(lock)).toBe(true);
    } finally {
      child.kill();
    }
    await until(() => !launcherIsRunning(lock));
  }, 60_000);
});

describe("the restart log", () => {
  it("is beside the service logs", () => {
    expect(restartLogPath({ LOCALAPPDATA: dir })).toBe(join(dir, "com.smelterlabs.meridian", "bridge-restart.log"));
    expect(restartLogPath({})).toBeNull();
  });

  it("appends stamped lines, creating the folder, and never throws", () => {
    const path = restartLogPath({ LOCALAPPDATA: dir })!;
    const at = new Date(2026, 0, 31, 9, 5, 7, 123);
    expect(appendRestartLog("first", path, at)).toBe(true);
    expect(appendRestartLog("second", path, at)).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(`[${localStamp(at)}] first\n[${localStamp(at)}] second\n`);
    expect(localStamp(at)).toMatch(/^2026-01-31T09:05:07\.123[+-]\d\d:\d\d$/);
    expect(appendRestartLog("nowhere", null)).toBe(false);
    // A folder where the file should be: the write fails and is swallowed.
    expect(appendRestartLog("blocked", dir)).toBe(false);
  });
});

describe("createLauncherRestart", () => {
  function harness(close: () => Promise<void>, closeLimitMs = 5_000) {
    const order: string[] = [];
    const exits: number[] = [];
    const logs: string[] = [];
    const restart = createLauncherRestart({
      stopRemainingClis: async () => { order.push("stop remaining"); },
      close: () => { order.push("close"); return close(); },
      exit: (code) => { order.push("exit"); exits.push(code); },
      log: (message) => logs.push(message),
      appendLog: (message) => order.push(`log: ${message}`),
      closeLimitMs,
    });
    return { restart, order, exits, logs };
  }

  it("writes the restart-log line, closes the Bridge, then exits with the code the launcher restarts on", async () => {
    const run = harness(async () => {});
    run.restart();
    // Nothing is closed in the same turn: the request that asked for the restart is answered first.
    expect(run.order).toEqual([
      "log: Restarting Bridge through its launcher because no Project Chat, review or pull request turns are in flight.",
    ]);
    await until(() => run.exits.length === 1);
    expect(run.exits).toEqual([RESTART_EXIT_CODE]);
    expect(run.order.slice(1)).toEqual(["close", "exit"]);
    expect(RESTART_EXIT_CODE).toBe(75);
  });

  it("does nothing when asked again while it runs", async () => {
    const run = harness(async () => { await pause(50); });
    run.restart();
    run.restart();
    await until(() => run.exits.length === 1);
    await pause(80);
    expect(run.order.filter((step) => step === "close")).toHaveLength(1);
    expect(run.exits).toEqual([RESTART_EXIT_CODE]);
  });

  it("still exits for the launcher when the close fails", async () => {
    const run = harness(() => Promise.reject(new Error("socket stuck")));
    run.restart();
    await until(() => run.exits.length === 1);
    expect(run.exits).toEqual([RESTART_EXIT_CODE]);
    expect(run.order.slice(-2)).toEqual(["stop remaining", "exit"]);
    expect(run.logs.join("\n")).toContain("close failed (socket stuck)");
  });

  it("does not let a late close race past unfinished CLI cleanup", async () => {
    let close!: () => void;
    let stopped: (() => void) | undefined;
    const exits: number[] = [];
    createLauncherRestart({
      close: () => new Promise<void>((resolve) => { close = resolve; }),
      stopRemainingClis: () => new Promise<void>((resolve) => { stopped = resolve; }),
      exit: (code) => exits.push(code),
      appendLog: () => {},
      closeLimitMs: 40,
    })();
    await until(() => stopped !== undefined);
    close();
    await pause(20);
    expect(exits).toEqual([]);
    stopped!();
    await until(() => exits.length > 0);
    expect(exits).toEqual([RESTART_EXIT_CODE]);
  });

  it("exits once when the close outlasts its limit", async () => {
    let finishClose: () => void = () => {};
    const run = harness(() => new Promise<void>((resolve) => { finishClose = resolve; }), 40);
    run.restart();
    await until(() => run.exits.length === 1);
    expect(run.logs.join("\n")).toContain("did not close within 40 ms");
    finishClose();
    await pause(30);
    expect(run.exits).toEqual([RESTART_EXIT_CODE]);
  });
});

describe("reportRestartOutcome", () => {
  function outcome(restartAttempt: number) {
    const lines: string[] = [];
    const failures: string[] = [];
    reportRestartOutcome({ lockFile: null, restartAttempt }, { pid: 4242, version: "1.2.3" }, {
      appendLog: (message) => lines.push(message),
      failed: (message) => failures.push(message),
    });
    return { lines, failures };
  }

  it("says nothing for a start nobody asked for", () => {
    expect(outcome(0)).toEqual({ lines: [], failures: [] });
  });

  it("consumes the launcher marker and writes it only once listening", () => {
    const readyFile = join(dir, "ready");
    const env = { MERIDIAN_RESTART_READY: readyFile, [LAUNCHER_RESTART_ENV]: join(dir, "lock"), [RESTART_ATTEMPT_ENV]: "1" };
    const start = takeLauncherStart(env);
    expect(env).toEqual({});
    expect(existsSync(readyFile)).toBe(false);
    reportRestartOutcome(start, { pid: 42, version: "1" }, { appendLog: () => {} });
    expect(existsSync(readyFile)).toBe(true);
  });

  it("writes the ready line for the first start after a requested restart", () => {
    expect(outcome(1)).toEqual({ lines: ["Bridge is ready. Listener PID: 4242. Version: 1.2.3."], failures: [] });
  });

  it("also reports the starts that failed before this one, for the page to show", () => {
    expect(outcome(2).failures).toEqual([
      "Bridge restart failed once before the new build started. The reason is in bridge-restart.log and bridge.log.",
    ]);
    expect(outcome(4).failures[0]).toContain("failed 3 times before");
    expect(outcome(4).lines).toHaveLength(1);
  });
});
