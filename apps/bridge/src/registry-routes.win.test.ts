import { execFile, spawn } from "node:child_process";
import { access, mkdtemp, readFile, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { handleRegistryRoute, type RegistryRouteDeps } from "./registry-routes.js";
import { RegistryWriter, type ProjectEntry } from "./registry-writer.js";
import { initRepository } from "./tests/test-repositories.js";
import { fixtureGitEnv, removeTestDirectory } from "./tests/workspace-fixtures.js";

class FakeRes {
  statusCode = 0;
  private readonly chunks: Buffer[] = [];
  writeHead(status: number): void { this.statusCode = status; }
  write(chunk: Buffer | string): boolean { this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); return true; }
  end(chunk?: Buffer | string): boolean { if (chunk !== undefined) this.write(chunk); return true; }
  removeAllListeners(): void {}
  get status(): number { return this.statusCode; }
  get jsonBody(): unknown { return JSON.parse(Buffer.concat(this.chunks).toString("utf8")); }
}

function makeFakeReq(body: string): IncomingMessage {
  let bodyBuf = Buffer.from(body);
  let ended = false;
  const fake = {
    method: "POST",
    headers: { host: "127.0.0.1:8740" },
    socket: { remoteAddress: "127.0.0.1" },
    on(event: string, cb: (...args: unknown[]) => void) {
      if (event === "data" && bodyBuf.length > 0) { cb(bodyBuf); bodyBuf = Buffer.alloc(0); }
      if (event === "end" && !ended) { ended = true; cb(); }
      return fake;
    },
    removeListener() { return fake; },
    resume() { return fake; },
    pipe() { return fake; },
  } as unknown as IncomingMessage;
  return fake;
}

const SAMPLE_PROJECT: ProjectEntry = {
  key: "meridian",
  name: "Meridian",
  folder: "C:\\Projects\\Meridian",
  created_at: "2026-01-01T00:00:00Z",
  last_active_at: "2026-09-08T00:00:00Z",
  layout: "sibling",
};

const git: RegistryRouteDeps["git"] = (args, cwd) =>
  new Promise((resolve) => {
    execFile("git", args, {
      cwd,
      env: {
        ...fixtureGitEnv,
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
      windowsHide: true,
    }, (error, stdout, stderr) => {
      resolve({ stdout, stderr, exitCode: error ? 1 : 0 });
    });
  });

describe("Bridge-owned project mutations (Windows)", () => {
  let tmpDir: string;
  let registryPath: string;
  let writer: RegistryWriter;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "registry-routes-win-"));
    registryPath = join(tmpDir, "projects.json");
    await writeFile(registryPath, JSON.stringify([SAMPLE_PROJECT], null, 2), "utf8");
    writer = new RegistryWriter(registryPath);
  });

  afterEach(async () => {
    await removeTestDirectory(tmpDir);
  });

  const post = async (route: string, body: unknown, deps: RegistryRouteDeps = { writer, git, now: Date.now }) => {
    const path = `/projects/${route}`;
    const res = new FakeRes();
    expect(await handleRegistryRoute(makeFakeReq(JSON.stringify(body)), res as any, { method: "POST", path, url: path }, deps)).toBe(true);
    return res;
  };
  const rows = async () => JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];

  it("reports a file that is open in another program, and leaves the project list free to change", async () => {
    const local = join(tmpDir, "primary");
    await initRepository(local, "main", join(local, "no-hooks"));
    expect((await git(["commit", "--allow-empty", "-m", "fixture"], local)).exitCode).toBe(0);
    const open = join(local, "open.txt");
    await writeFile(open, "in use");
    await writeFile(registryPath, JSON.stringify([{ ...SAMPLE_PROJECT, key: "doomed", folder: local }, SAMPLE_PROJECT]));
    // Node opens files so that they can still be deleted; most programs do not.
    const holder = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$file = [IO.File]::Open($env:HELD_FILE, 'Open', 'Read', 'None'); 'open'; [Console]::In.ReadLine() | Out-Null; $file.Close()"],
    { env: { ...process.env, HELD_FILE: open }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.once("data", () => resolve());
        holder.once("exit", () => reject(new Error("the file could not be held open")));
      });
      const result = await post("delete", { folder: local, delete_files: true });
      expect(result.status).toBe(400);
      // The reason comes from the process that did the deleting, and names the file.
      expect(result.jsonBody).toMatchObject({ error: expect.stringMatching(/^registry entry removed; primary folder could not be deleted: E[A-Z]+: .*open\.txt/) });
      expect(await rows()).toMatchObject([{ key: "meridian" }]);
      await access(open);
      await expect(access(`${registryPath}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await post("pinned", { folder: SAMPLE_PROJECT.folder, pinned: true })).status).toBe(200);
    } finally {
      const closed = new Promise((resolve) => holder.once("exit", resolve));
      holder.stdin.end("\n");
      await closed;
    }
  });
});
