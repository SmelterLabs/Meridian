import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { launcherIsRunning } from "./launcher-restart.js";
import { scriptHostBlocked } from "./tests/script-host.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "launcher-restart-win-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) await pause(25);
  expect(check()).toBe(true);
}

describe("launcherIsRunning (Windows)", () => {
  it("is true while a script host holds the file as the launcher does, and false once it is gone", async ({ skip }) => {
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
