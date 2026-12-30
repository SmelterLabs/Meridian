import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { launchDetachedCommand } from "./post-merge-deploy.js";

describe("launchDetachedCommand (Windows)", () => {
  let other: string;

  beforeEach(() => {
    other = mkdtempSync(join(tmpdir(), "meridian-post-merge-win-"));
  });

  afterEach(() => {
    rmSync(other, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("actually executes Windows PowerShell 5.1 scripts instead of silently exiting", async () => {
    const marker = join(other, "ps-ran.txt");
    const script = join(other, "probe.ps1");
    writeFileSync(script, `Set-Content -LiteralPath '${marker.replace(/'/g, "''")}' -Value 'ok' -NoNewline\n`);
    const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const failures: string[] = [];
    launchDetachedCommand(
      powershell,
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", script],
      tmpdir(),
      (msg) => failures.push(msg),
    );
    const deadline = Date.now() + 15_000;
    let content = "";
    while (Date.now() < deadline) {
      if (existsSync(marker)) {
        try {
          content = readFileSync(marker, "utf8");
          if (content === "ok") break;
        } catch { /* Wait for PowerShell to close the file handle. */ }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(failures).toEqual([]);
    expect(content).toBe("ok");
  }, 20_000);
});
