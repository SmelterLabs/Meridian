import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let answer: string | null | undefined;

/**
 * Why a test that needs Windows Script Host has to be skipped, or null when it runs here. Asked once
 * per test process, by running a one-line script and reading what it prints: a sandbox's restricted
 * token can be refused the script host's settings although cscript.exe is there. Always cscript, never
 * wscript, which reports that refusal in a dialog on the desktop, even with //B.
 * scripts/pm/service_launcher_test.py asks the same question for the launcher's own tests.
 */
export function scriptHostBlocked(): string | null {
  if (answer !== undefined) return answer;
  const dir = mkdtempSync(join(tmpdir(), "script-host-probe-"));
  try {
    const script = join(dir, "probe.vbs");
    writeFileSync(script, 'WScript.StdOut.Write "script-host-" & (6 * 7)\r\n');
    const run = spawnSync("cscript.exe", ["//Nologo", script], { encoding: "utf8", timeout: 15_000, windowsHide: true });
    const said = `${run.stdout ?? ""}${run.stderr ?? ""}`.trim();
    answer = run.status === 0 && said === "script-host-42"
      ? null
      : `Windows Script Host is blocked in this environment (cscript: ${run.error?.message ?? `exit ${run.status}, ${said || "no output"}`})`;
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  return answer;
}
