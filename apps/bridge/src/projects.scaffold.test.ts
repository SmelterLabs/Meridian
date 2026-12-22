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
  req.headers = {};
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

  function makeDeps(gh?: RegistryRouteDeps["git"]): RegistryRouteDeps {
    return {
      git: runRealGit,
      now: () => Date.parse("2026-12-07T00:00:00.000Z"),
      writer: new RegistryWriter(registryPath),
      devRoot,
      ...(gh ? { gh } : {}),
    };
  }

  async function postScaffold(body: Record<string, unknown>, gh?: RegistryRouteDeps["git"]): Promise<FakeRes> {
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

  it("a new project gets the short starter documents, committed, and nothing else", async () => {
    const gh = vi.fn<RegistryRouteDeps["git"]>();
    const folder = join(devRoot, "Alpha");
    const res = await postScaffold({ name: "Alpha", folder, create_folder: true }, gh);

    expect(res.status).toBe(200);
    const body = res.jsonBody as Record<string, unknown>;
    expect(body).toMatchObject({ key: "alpha", name: "Alpha", folder });
    expect(body.githubWarning).toBeUndefined();
    expect(gh).not.toHaveBeenCalled();

    // The folder holds the repository and the two starter documents, and no one's document system.
    const { readdir } = await import("node:fs/promises");
    expect((await readdir(folder)).sort()).toEqual([".git", ".gitignore", "AGENTS.md"]);
    const agents = await readFile(join(folder, "AGENTS.md"), "utf8");
    expect(agents.startsWith("# Alpha\n")).toBe(true);
    expect(agents).not.toMatch(/maintainer|CLAUDE\.md|task session|current-work/i);
    expect(agents.split("\n").length).toBeLessThan(25);

    // The first commit is exactly those files, leaving a clean working tree.
    const committed = await runRealGit(["show", "--pretty=", "--name-only", "HEAD"], folder);
    expect(committed.exitCode).toBe(0);
    const files = committed.stdout.trim().split(/\r?\n/).sort();
    expect(files).toEqual([".gitignore", "AGENTS.md"]);

    const status = await runRealGit(["status", "--porcelain"], folder);
    expect(status.exitCode).toBe(0);
    expect(status.stdout.trim()).toBe("");

    const saved = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
    expect(saved.some((p) => p.key === "alpha" && p.folder === folder)).toBe(true);
  });

  it("a new project made without starter documents is an empty repository with a first commit", async () => {
    const folder = join(devRoot, "Bare");
    const res = await postScaffold({ name: "Bare", folder, create_folder: true, starter_docs: false });
    expect(res.status).toBe(200);
    const { readdir } = await import("node:fs/promises");
    expect(await readdir(folder)).toEqual([".git"]);
    // A task branches from a commit, so there is one, and it is empty.
    expect((await runRealGit(["rev-list", "--count", "HEAD"], folder)).stdout.trim()).toBe("1");
    expect((await runRealGit(["show", "--pretty=", "--name-only", "HEAD"], folder)).stdout.trim()).toBe("");
  });

  describe("adding a folder that already exists", () => {
    /** A repository with one commit, one tracked file and a tool settings file with a hook in it. */
    async function existingRepository(name: string): Promise<{ folder: string; head: string; settings: string }> {
      const fs = await import("node:fs/promises");
      const folder = join(root, "elsewhere", name);
      await fs.mkdir(join(folder, ".claude"), { recursive: true });
      const settings = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "node tools/on-session-start.js" }] }] } }, null, 4) + "\n";
      await fs.writeFile(join(folder, ".claude", "settings.json"), settings, "utf8");
      await fs.writeFile(join(folder, "README.md"), "# Mine\n", "utf8");
      for (const args of [["init", "-b", "main"], ["add", "-A"], ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "mine"]]) {
        expect((await runRealGit(args, folder)).exitCode).toBe(0);
      }
      return { folder, head: (await runRealGit(["rev-parse", "HEAD"], folder)).stdout.trim(), settings };
    }

    async function tree(folder: string): Promise<string[]> {
      const fs = await import("node:fs/promises");
      return (await fs.readdir(folder)).sort();
    }

    it("leaves every file alone: nothing written, nothing committed, no settings file edited", async () => {
      const { folder, head, settings } = await existingRepository("Untouched");
      const res = await postScaffold({ name: "Untouched", folder, create_folder: false });
      expect(res.status).toBe(200);
      expect(await tree(folder)).toEqual([".claude", ".git", "README.md"]);
      expect((await runRealGit(["rev-parse", "HEAD"], folder)).stdout.trim()).toBe(head);
      expect((await runRealGit(["status", "--porcelain"], folder)).stdout.trim()).toBe("");
      // A hook from some other tool in the project's own settings is the project's business.
      expect(await readFile(join(folder, ".claude", "settings.json"), "utf8")).toBe(settings);
      const saved = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
      expect(saved.some((p) => p.key === "untouched" && p.folder === folder)).toBe(true);
    });

    it("writes the starter documents when asked, only where a file is missing, in one commit of its own", async () => {
      const { folder, head, settings } = await existingRepository("Asked");
      const fs = await import("node:fs/promises");
      await fs.writeFile(join(folder, ".gitignore"), "mine/\n", "utf8");
      expect((await runRealGit(["add", ".gitignore"], folder)).exitCode).toBe(0);
      expect((await runRealGit(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "ignore"], folder)).exitCode).toBe(0);

      const res = await postScaffold({ name: "Asked", folder, create_folder: false, starter_docs: true });
      expect(res.status).toBe(200);
      expect(await tree(folder)).toEqual([".claude", ".git", ".gitignore", "AGENTS.md", "README.md"]);
      // The file the folder already had is not replaced.
      expect(await readFile(join(folder, ".gitignore"), "utf8")).toBe("mine/\n");
      expect(await readFile(join(folder, ".claude", "settings.json"), "utf8")).toBe(settings);
      expect((await runRealGit(["rev-parse", "HEAD~2"], folder)).stdout.trim()).toBe(head);
      expect((await runRealGit(["show", "--pretty=%s", "--name-only", "HEAD"], folder)).stdout.trim().split(/\r?\n/).filter(Boolean))
        .toEqual(["docs: add starter documents", "AGENTS.md"]);
      expect((await runRealGit(["status", "--porcelain"], folder)).stdout.trim()).toBe("");
    });

    it("a folder that is not a repository becomes one, with the person's files left untracked", async () => {
      const fs = await import("node:fs/promises");
      const folder = join(root, "elsewhere", "Plain");
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(join(folder, "notes.txt"), "keep me", "utf8");
      const res = await postScaffold({ name: "Plain", folder, create_folder: false });
      expect(res.status).toBe(200);
      expect(await tree(folder)).toEqual([".git", "notes.txt"]);
      expect(await readFile(join(folder, "notes.txt"), "utf8")).toBe("keep me");
      expect((await runRealGit(["rev-list", "--count", "HEAD"], folder)).stdout.trim()).toBe("1");
      expect((await runRealGit(["status", "--porcelain"], folder)).stdout.trim()).toBe("?? notes.txt");
    });

    it("refuses anything but true or false for the choice", async () => {
      const { folder, head } = await existingRepository("Odd");
      const res = await postScaffold({ name: "Odd", folder, create_folder: false, starter_docs: "yes" });
      expect(res.status).toBe(400);
      expect((await runRealGit(["rev-parse", "HEAD"], folder)).stdout.trim()).toBe(head);
      expect(await tree(folder)).toEqual([".claude", ".git", "README.md"]);
    });
  });

  it("runs gh repo create when create_github_repo is true", async () => {
    const gh = vi.fn<RegistryRouteDeps["git"]>(async () => ({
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
    const gh = vi.fn<RegistryRouteDeps["git"]>(async () => ({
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
    const gh = vi.fn<RegistryRouteDeps["git"]>();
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
