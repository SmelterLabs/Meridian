import { describe, expect, it } from "vitest";
import type { ProcessRunner } from "./bounded-spawn.js";
import { createDefaultExternalProcessScanner } from "./cli-update-providers.js";

describe("cli-update-providers (Windows)", () => {
  const claudeExe = "C:\\Users\\test\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";

  it("reads each process's parent and name from the listing", async () => {
    const runner: ProcessRunner = async () => ({
      exitCode: 0, signal: null, stderr: "", timedOut: false, aborted: false,
      stdout: JSON.stringify([
        { ProcessId: 9501, ParentProcessId: 9000, Name: "claude.exe", ExecutablePath: claudeExe, CommandLine: null },
        { ProcessId: 9502, ParentProcessId: 0, Name: null, ExecutablePath: null, CommandLine: "fixture" },
      ]),
    });
    expect(await createDefaultExternalProcessScanner(runner, {})()).toEqual([
      { pid: 9501, parentPid: 9000, name: "claude.exe", executablePath: claudeExe, commandLine: null },
      { pid: 9502, parentPid: null, name: null, executablePath: null, commandLine: "fixture" },
    ]);
  });

  it.each([
    "", "{}", "[{}]", '[{"ProcessId":1,"ExecutablePath":123,"CommandLine":null}]',
    '[{"ProcessId":1.5,"ExecutablePath":"fixture","CommandLine":null}]',
  ])("rejects incomplete process inspection: %s", async (stdout) => {
    const runner: ProcessRunner = async () => ({
      exitCode: 0, signal: null, stdout,
      stderr: "", timedOut: false, aborted: false,
    });
    expect(await createDefaultExternalProcessScanner(runner, {})()).toBeNull();
  });
});
