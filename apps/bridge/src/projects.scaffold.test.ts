import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleRegistryRoute, type RegistryRouteDeps } from "./registry-routes.js";
import { RegistryWriter, type ProjectEntry } from "./registry-writer.js";
import type { WorkerSetupDeps } from "./registry-setup.js";

function runRealGit(args: string[], cwd: string): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-c", "user.name=Test User", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
      { cwd, windowsHide: true },
      (error, stdout, stderr) => {
        const code = error && typeof (error as { code?: unknown }).code === "number"
          ? Number((error as { code: number }).code)
          : error ? 1 : 0;
        resolve({ stdout: String(stdout), stderr: String(stderr), exitCode: code });
      },
    );
  });
}

class FakeRes {
  status = 0;
  headers: Record<string, string | number> = {};
  body = "";
  headersSent = false;
  writableEnded = false;

  setHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
  }

  writeHead(status: number, headers?: Record<string, string | number>): void {
    this.status = status;
    if (headers) {
      for (const [k, v] of Object.entries(headers)) this.headers[k.toLowerCase()] = v;
    }
    this.headersSent = true;
  }

  end(data?: string | Buffer): void {
    if (data !== undefined) this.body += typeof data === "string" ? data : data.toString("utf8");
    this.writableEnded = true;
  }

  get jsonBody(): unknown {
    return JSON.parse(this.body);
  }
}

function makeFakeReq(body: Record<string, unknown>): IncomingMessage {
  const emitter = new EventEmitter();
  const req = emitter as unknown as IncomingMessage;
  req.method = "POST";
  req.resume = () => req;
  queueMicrotask(() => {
    emitter.emit("data", Buffer.from(JSON.stringify(body), "utf8"));
    emitter.emit("end");
  });
  return req;
}

describe("POST /projects/scaffold (post-#103 scaffold and optional GitHub repo)", () => {
  let root: string;
  let devRoot: string;
  let registryPath: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "meridian-scaffold-test-"));
    devRoot = join(root, "Projects");
    registryPath = join(root, "projects.json");
    await writeFile(registryPath, "[]\n", "utf8");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(devRoot, { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function makeDeps(gh?: WorkerSetupDeps["git"]): RegistryRouteDeps {
    const setupDeps: WorkerSetupDeps = {
      git: runRealGit,
      spawn: (() => {
        throw new Error("spawn should not be called");
      }) as unknown as WorkerSetupDeps["spawn"],
      fs: {
        exists: async () => false,
        readFile: async () => "",
        writeFile: (async () => {}) as unknown as WorkerSetupDeps["fs"]["writeFile"],
        unlink: (async () => {}) as unknown as WorkerSetupDeps["fs"]["unlink"],
      },
      now: () => Date.parse("2026-12-07T00:00:00.000Z"),
      activity: { ensureIdle: async () => {} },
    };
    return {
      registryPath,
      writer: new RegistryWriter(registryPath),
      setupDeps,
      activity: setupDeps.activity,
      devRoot,
      ...(gh ? { gh } : {}),
    };
  }

  async function postScaffold(body: Record<string, unknown>, gh?: WorkerSetupDeps["git"]): Promise<FakeRes> {
    const res = new FakeRes();
    const handled = await handleRegistryRoute(
      makeFakeReq(body),
      res as unknown as import("node:http").ServerResponse,
      { method: "POST", path: "/projects/scaffold", url: "/projects/scaffold" },
      makeDeps(gh),
    );
    expect(handled).toBe(true);
    return res;
  }

  it("creates the post-#103 scaffold cleanly without committing current-work.md", async () => {
    const gh = vi.fn<WorkerSetupDeps["git"]>();
    const folder = join(devRoot, "Alpha");
    const res = await postScaffold({ name: "Alpha", folder, create_folder: true }, gh);

    expect(res.status).toBe(200);
    const body = res.jsonBody as Record<string, unknown>;
    expect(body).toMatchObject({ key: "alpha", name: "Alpha", folder });
    expect(body.githubWarning).toBeUndefined();
    expect(gh).not.toHaveBeenCalled();

    // All five seed files exist on disk.
    for (const file of ["AGENTS.md", "current-work.md", "TECHNICAL-GUIDE.md", "USER-GUIDE.md", ".gitignore"]) {
      expect(existsSync(join(folder, file)), file).toBe(true);
    }

    // Initial commit exists and excludes current-work.md, leaving a clean working tree.
    const committed = await runRealGit(["show", "--pretty=", "--name-only", "HEAD"], folder);
    expect(committed.exitCode).toBe(0);
    const files = committed.stdout.trim().split(/\r?\n/).sort();
    expect(files).toEqual([".gitignore", "AGENTS.md", "TECHNICAL-GUIDE.md", "USER-GUIDE.md"]);

    const status = await runRealGit(["status", "--porcelain"], folder);
    expect(status.exitCode).toBe(0);
    expect(status.stdout.trim()).toBe("");

    const saved = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
    expect(saved.some((p) => p.key === "alpha" && p.folder === folder)).toBe(true);
  });

  it("runs gh repo create when create_github_repo is true", async () => {
    const gh = vi.fn<WorkerSetupDeps["git"]>(async () => ({
      stdout: "https://github.com/example/beta\n",
      stderr: "",
      exitCode: 0,
    }));
    const folder = join(devRoot, "Beta");
    const res = await postScaffold(
      { name: "Beta", folder, create_folder: true, create_github_repo: true },
      gh,
    );

    expect(res.status).toBe(200);
    const body = res.jsonBody as Record<string, unknown>;
    expect(body).toMatchObject({ key: "beta", name: "Beta", folder });
    expect(body.githubWarning).toBeUndefined();
    expect(gh).toHaveBeenCalledExactlyOnceWith(
      ["repo", "create", "Beta", "--private", "--source", folder, "--remote", "origin", "--push"],
      folder,
    );
  });

  it("returns a non-fatal githubWarning and keeps the local project when gh fails", async () => {
    const gh = vi.fn<WorkerSetupDeps["git"]>(async () => ({
      stdout: "",
      stderr: "HTTP 401: Bad credentials",
      exitCode: 1,
    }));
    const folder = join(devRoot, "Gamma");
    const res = await postScaffold(
      { name: "Gamma", folder, create_folder: true, create_github_repo: true },
      gh,
    );

    expect(res.status).toBe(200);
    const body = res.jsonBody as Record<string, unknown>;
    expect(body).toMatchObject({ key: "gamma", name: "Gamma", folder });
    expect(body.githubWarning).toBe("Project created locally, but GitHub repo creation failed: HTTP 401: Bad credentials");

    // Local folder and registry entry remain intact.
    expect(existsSync(join(folder, "AGENTS.md"))).toBe(true);
    const saved = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
    expect(saved.some((p) => p.key === "gamma" && p.folder === folder)).toBe(true);
  });

  it("rejects non-boolean create_github_repo with 400", async () => {
    const gh = vi.fn<WorkerSetupDeps["git"]>();
    const folder = join(devRoot, "Delta");
    const res = await postScaffold(
      { name: "Delta", folder, create_folder: true, create_github_repo: "yes" },
      gh,
    );

    expect(res.status).toBe(400);
    expect(gh).not.toHaveBeenCalled();
    expect(existsSync(folder)).toBe(false);
  });
});
