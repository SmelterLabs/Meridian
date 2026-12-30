import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { probeAccountIdentity, type AccountIdentityProbe } from "./account-enrollment.js";

const NO_ANSWER: AccountIdentityProbe = { state: "temporary_failure", identityVerified: false };
const folders: string[] = [];

afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

describe("a round of sign-in checks (Windows)", () => {
  it("stops the status process behind a timed-out Windows shim", async () => {
    const dir = await mkdtemp(join(tmpdir(), "meridian-check-round-win-"));
    folders.push(dir);
    const script = join(dir, "hung.cjs");
    const command = join(dir, "hung.cmd");
    await writeFile(script, `
      require("node:fs").writeFileSync(require("node:path").join(__dirname, "pid"), String(process.pid));
      setTimeout(() => process.exit(0), 15_000);
    `);
    await writeFile(command, `@"${process.execPath}" "${script}" %*\r\n`);
    const result = await probeAccountIdentity({
      accountId: "claude_personal", provider: "claude", home: dir,
      env: { ...process.env, MERIDIAN_CLAUDE_CLI: command }, timeoutMs: 3_000,
    });
    expect(result).toEqual(NO_ANSWER);
    const pid = Number(await readFile(join(dir, "pid"), "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  }, 10_000);
});
