import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { withRegistryLock } from "./registry-lock.js";

const lockSource = pathToFileURL(fileURLToPath(new URL("./registry-lock.ts", import.meta.url))).href;
const childScript = `
  console.log(JSON.stringify({ startMs: performance.timeOrigin }));
  setInterval(() => {}, 1000);
`;

function startIdleChild(): ChildProcess {
  return spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", childScript, lockSource], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

function firstLine(child: ChildProcess): Promise<{ startMs: number }> {
  return new Promise((resolve, reject) => {
    let text = "", errors = "";
    child.stderr!.on("data", (chunk) => { errors += chunk; });
    child.stdout!.on("data", (chunk) => {
      text += chunk;
      if (text.includes("\n")) resolve(JSON.parse(text.slice(0, text.indexOf("\n"))));
    });
    child.once("exit", (code) => reject(new Error(`child exited ${code} before reporting: ${errors}`)));
  });
}

function exited(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve(child.exitCode);
    else child.once("exit", (code) => resolve(code));
  });
}

function ownerRecord(overrides: Record<string, unknown>): string {
  const at = new Date(Date.now() - 60_000).toISOString();
  return JSON.stringify({
    version: 1, pid: 1, nonce: randomUUID(), process_started_at: at, acquired_at: at,
    executable: "node.exe", host: hostname(), ...overrides,
  });
}

describe("a lock whose writer is gone (Windows)", () => {
  const roots: string[] = [];
  const children: ChildProcess[] = [];

  afterEach(async () => {
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited(child);
    }
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });

  it("is taken over when its process id now belongs to another program", async () => {
    const root = await mkdtemp(join(tmpdir(), "meridian-lock-win-"));
    roots.push(root);
    const file = join(root, "projects.json");
    const lock = `${file}.lock`;
    const idle = startIdleChild();
    children.push(idle);
    const { startMs } = await firstLine(idle);
    await writeFile(lock, ownerRecord({ pid: idle.pid, process_start_ms: Math.round(startMs) - 3_600_000 }));
    expect(await withRegistryLock(file, async () => "taken", { waitMs: 20_000 })).toBe("taken");
    await expect(readFile(lock)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
