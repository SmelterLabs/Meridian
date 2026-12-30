import { expect, it } from "vitest";
import type { ProcessRunner } from "./bounded-spawn.js";
import { resolveDetectorDeps } from "./cli-update-providers.js";
import { CliUpdatesManager } from "./cli-updates.js";

it("closes a production-style inventory scanner with the current operation signal", async () => {
  let entered!: () => void;
  const began = new Promise<void>((resolve) => { entered = resolve; });
  let cancelled = false;
  const grokExe = "C:\\Users\\test\\.grok\\bin\\grok.exe";
  const runner: ProcessRunner = async (exe, _args, options) => {
    // The installed CLI answers its version; the process listing is what hangs.
    if (exe === grokExe) return { exitCode: 0, signal: null, stdout: "1.2.3", stderr: "", timedOut: false, aborted: false };
    entered();
    if (!options?.signal) throw Error("missing operation signal");
    return new Promise((resolve) => {
      const finish = () => {
        cancelled = true;
        resolve({ exitCode: null, signal: null, stdout: "", stderr: "", timedOut: false, aborted: true });
      };
      if (options.signal!.aborted) finish();
      else options.signal!.addEventListener("abort", finish, { once: true });
    });
  };
  // This scanner is constructed before refresh creates its AbortController,
  // exactly as createProductionCliUpdatesManager constructs its dependencies.
  const fs = { fileExists: async (path: string) => path === grokExe, readTextFile: async () => "" };
  const manager = new CliUpdatesManager({
    ...resolveDetectorDeps({ platform: "win32", env: { USERPROFILE: "C:\\Users\\test" }, fs, runner }),
    termhostOrigin: "fixture", token: "fixture", listSessions: async () => new Map(),
  });
  const refresh = manager.getSnapshot();
  await began;
  await manager.close();
  await refresh;
  expect(cancelled).toBe(true);
  expect(manager.startUpdate().status).toBe(503);
});
