import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGitHubFeature } from "./features/github.js";
import type { FeatureContext } from "./features/context.js";
import {
  cloneGitHubRepo,
  defaultGitHubRunner,
  getGitHubStatus,
  GitHubError,
  inspectProjectRemote,
  linkProjectRemote,
  listGitHubRepos,
  parseGitHubRepoRef,
  type GitHubCommandRunner,
} from "./github.js";
import { builtInStarterDocuments } from "./starter-docs.js";
import { scaffoldProject } from "./projects.js";
import { RegistryWriter } from "./registry-writer.js";
import { fixtureGitEnv, removeTestDirectory } from "./tests/workspace-fixtures.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await removeTestDirectory(dir);
  }
});

function realGit(args: string[], cwd: string) {
  return new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolve) => {
    execFile("git", args, { cwd, env: fixtureGitEnv, windowsHide: true }, (error, stdout, stderr) => {
      resolve({
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? ""),
        exitCode: error ? (typeof error.code === "number" ? error.code : 1) : 0,
      });
    });
  });
}

async function initGitDir(dest: string): Promise<void> {
  await mkdir(dest, { recursive: true });
  await realGit(["init", "-b", "main"], dest);
  await realGit(["config", "user.email", "test@example.com"], dest);
  await realGit(["config", "user.name", "Test User"], dest);
  await writeFile(join(dest, "README.md"), "# test\n", "utf8");
  await realGit(["add", "README.md"], dest);
  await realGit(["commit", "-m", "initial"], dest);
}

class FakeRes {
  statusCode = 0;
  headersSent = false;
  writableEnded = false;
  headers: Record<string, string> = {};
  private readonly chunks: Buffer[] = [];

  setHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
  }

  writeHead(status: number, headers?: Record<string, string | number>): void {
    this.headersSent = true;
    this.statusCode = status;
    for (const [k, v] of Object.entries(headers ?? {})) {
      this.headers[k.toLowerCase()] = String(v);
    }
  }

  end(chunk?: Buffer | string): boolean {
    this.writableEnded = true;
    if (chunk !== undefined) {
      this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return true;
  }

  get jsonBody(): Record<string, unknown> {
    return JSON.parse(Buffer.concat(this.chunks).toString("utf8")) as Record<string, unknown>;
  }
}

function makeFakeReq(method: string, body = ""): IncomingMessage {
  let payload = Buffer.from(body);
  let ended = false;
  const fake = {
    method,
    headers: { host: "127.0.0.1:8740" },
    socket: { remoteAddress: "127.0.0.1" },
    on(event: string, cb: (...args: unknown[]) => void) {
      if (event === "data" && payload.length > 0) {
        cb(payload);
        payload = Buffer.alloc(0);
      }
      if (event === "end" && !ended) {
        ended = true;
        cb();
      }
      return fake;
    },
    removeAllListeners() { return fake; },
    resume() { return fake; },
  };
  return fake as unknown as IncomingMessage;
}

describe("getGitHubStatus", () => {
  it("parses authenticated user from gh auth status --json hosts", async () => {
    const runner: GitHubCommandRunner = vi.fn(async () => ({
      stdout: JSON.stringify({
        hosts: {
          "github.com": [{ state: "success", active: true, login: "octocat", host: "github.com" }],
        },
      }),
      stderr: "",
      exitCode: 0,
    }));
    await expect(getGitHubStatus(runner)).resolves.toEqual({
      installed: true,
      authenticated: true,
      username: "octocat",
      host: "github.com",
    });
  });

  it("falls back to plain text gh auth status when --json is unsupported", async () => {
    const runner: GitHubCommandRunner = vi.fn(async (_file, args) => {
      if (args.includes("--json")) {
        return { stdout: "", stderr: "unknown flag: --json", exitCode: 1 };
      }
      return {
        stdout: "",
        stderr: "github.com\n  ✓ Logged in to github.com account devuser (keyring)\n",
        exitCode: 0,
      };
    });
    await expect(getGitHubStatus(runner)).resolves.toEqual({
      installed: true,
      authenticated: true,
      username: "devuser",
      host: "github.com",
    });
  });

  it("reports missing gh CLI cleanly on ENOENT", async () => {
    const runner: GitHubCommandRunner = vi.fn(async () => ({
      stdout: "",
      stderr: "",
      exitCode: 1,
      enoent: true,
    }));
    const status = await getGitHubStatus(runner);
    expect(status.installed).toBe(false);
    expect(status.authenticated).toBe(false);
    expect(status.error).toMatch(/not found/i);
  });

  it("reports timeout without hanging", async () => {
    const runner: GitHubCommandRunner = vi.fn(async () => ({
      stdout: "",
      stderr: "",
      exitCode: 1,
      timedOut: true,
    }));
    const status = await getGitHubStatus(runner);
    expect(status.installed).toBe(true);
    expect(status.authenticated).toBe(false);
    expect(status.error).toMatch(/in time/i);
  });

  it("reports unauthenticated gh CLI cleanly", async () => {
    const runner: GitHubCommandRunner = vi.fn(async () => ({
      stdout: "",
      stderr: "You are not logged into any GitHub hosts. To log in, run: gh auth login",
      exitCode: 1,
    }));
    const status = await getGitHubStatus(runner);
    expect(status.installed).toBe(true);
    expect(status.authenticated).toBe(false);
    expect(status.error).toContain("gh auth login");
  });
});

describe("listGitHubRepos", () => {
  it("sorts repositories by updatedAt descending and supports ?q= filtering", async () => {
    const runner: GitHubCommandRunner = vi.fn(async () => ({
      stdout: JSON.stringify([
        { name: "alpha", nameWithOwner: "example/alpha", url: "https://github.com/example/alpha", isPrivate: true, updatedAt: "2026-01-01T00:00:00Z", description: "Old project" },
        { name: "gamma", nameWithOwner: "example/gamma", url: "https://github.com/example/gamma", isPrivate: false, updatedAt: "2026-12-05T12:00:00Z", description: "Newest app" },
        { name: "beta", nameWithOwner: "example/beta", url: "https://github.com/example/beta", isPrivate: true, updatedAt: "2026-06-15T00:00:00Z", description: "Beta service" },
      ]),
      stderr: "",
      exitCode: 0,
    }));

    const all = await listGitHubRepos(runner);
    expect(all.map((r) => r.name)).toEqual(["gamma", "beta", "alpha"]);

    const filtered = await listGitHubRepos(runner, "BETA");
    expect(filtered.map((r) => r.name)).toEqual(["beta"]);
  });

  it("throws 401 GitHubError when unauthenticated and 503 when gh is missing", async () => {
    const unauth: GitHubCommandRunner = vi.fn(async () => ({
      stdout: "",
      stderr: "You are not logged into any GitHub hosts. Run gh auth login",
      exitCode: 1,
    }));
    await expect(listGitHubRepos(unauth)).rejects.toMatchObject({ status: 401 });

    const missing: GitHubCommandRunner = vi.fn(async () => ({
      stdout: "",
      stderr: "",
      exitCode: 1,
      enoent: true,
    }));
    await expect(listGitHubRepos(missing)).rejects.toMatchObject({ status: 503 });
  });
});

describe("parseGitHubRepoRef", () => {
  it("accepts owner/repo, https URL, and ssh URL", () => {
    expect(parseGitHubRepoRef("example/widget")).toMatchObject({
      cloneTarget: "example/widget",
      defaultName: "widget",
      nameWithOwner: "example/widget",
      preferGh: true,
    });
    expect(parseGitHubRepoRef("https://github.com/example/widget.git")).toMatchObject({
      cloneTarget: "example/widget",
      defaultName: "widget",
      nameWithOwner: "example/widget",
      preferGh: true,
    });
    expect(parseGitHubRepoRef("git@github.com:example/widget.git")).toMatchObject({
      cloneUrl: "git@github.com:example/widget.git",
      defaultName: "widget",
      nameWithOwner: "example/widget",
      preferGh: false,
    });
  });

  it("rejects flag injection, shell metacharacters, and unsafe schemes", () => {
    for (const bad of [
      "",
      "--upload-pack=evil",
      "example/repo; whoami",
      "example/../escape",
      "file:///etc/passwd",
      "https://github.com/onlyone",
    ]) {
      expect(() => parseGitHubRepoRef(bad), bad).toThrow(GitHubError);
    }
  });
});

describe("cloneGitHubRepo and GitHub feature routes", () => {
  it("clones into parent/name, leaves the clone exactly as cloned, and registers the project", async () => {
    const root = await makeTempDir("meridian-gh-clone-");
    const parent = join(root, "Projects");
    await mkdir(parent);
    const registryPath = join(root, "projects.json");
    const writer = new RegistryWriter(registryPath);

    const runner: GitHubCommandRunner = vi.fn(async (file, args) => {
      if (file === "gh" && args[0] === "repo" && args[1] === "clone") {
        const dest = args[3] ?? "";
        await initGitDir(dest);
        await writeFile(join(dest, ".gitignore"), "node_modules/\n", "utf8");
        await realGit(["add", ".gitignore"], dest);
        await realGit(["commit", "-m", "add gitignore"], dest);
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "unexpected command", exitCode: 1 };
    });

    const entry = await cloneGitHubRepo({
      writer,
      git: realGit,
      runner,
      now: () => Date.parse("2026-12-07T12:00:00Z"),
      devRoot: parent,
      repo: "example/orbit",
    });

    const dest = join(parent, "orbit");
    expect(entry.name).toBe("orbit");
    expect(entry.folder).toBe(dest);
    expect(entry.key).toBe("orbit");
    // A clone is someone's repository: nothing is written into it, committed to it or added to its ignore list.
    expect(await readFile(join(dest, ".gitignore"), "utf8")).toBe("node_modules/\n");
    const { readdir } = await import("node:fs/promises");
    expect((await readdir(dest)).sort()).toEqual([".git", ".gitignore", "README.md"]);
    expect((await realGit(["log", "-1", "--pretty=%s"], dest)).stdout.trim()).toBe("add gitignore");
    expect((await realGit(["status", "--porcelain"], dest)).stdout.trim()).toBe("");
    expect(await readFile(join(dest, ".git", "info", "exclude"), "utf8").catch(() => "")).not.toContain("current-work");
    const saved = JSON.parse(await readFile(registryPath, "utf8")) as Array<{ key: string; folder: string }>;
    expect(saved.some((p) => p.key === "orbit" && p.folder === dest)).toBe(true);
  });

  it("writes the starter documents into a clone only when asked, where a file is missing", async () => {
    const root = await makeTempDir("meridian-gh-clone-docs-");
    const parent = join(root, "Projects");
    await mkdir(parent);
    const writer = new RegistryWriter(join(root, "projects.json"));
    const runner: GitHubCommandRunner = vi.fn(async (_file, args) => {
      const dest = args[3] ?? "";
      await initGitDir(dest);
      await writeFile(join(dest, ".gitignore"), "node_modules/\n", "utf8");
      await realGit(["add", ".gitignore"], dest);
      await realGit(["commit", "-m", "add gitignore"], dest);
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    const entry = await cloneGitHubRepo({
      writer, git: realGit, runner, now: Date.now, devRoot: parent, repo: "example/orbit",
      starterDocuments: builtInStarterDocuments(),
    });
    expect(await readFile(join(entry.folder, ".gitignore"), "utf8")).toBe("node_modules/\n");
    expect(await readFile(join(entry.folder, "AGENTS.md"), "utf8")).toContain("# orbit");
    expect((await realGit(["show", "--pretty=%s", "--name-only", "HEAD"], entry.folder)).stdout.trim().split(/\r?\n/).filter(Boolean))
      .toEqual(["docs: add starter documents", "AGENTS.md"]);
  });

  it("refuses when destination already exists and cleans up partial folder on clone failure", async () => {
    const root = await makeTempDir("meridian-gh-fail-");
    const parent = join(root, "Projects");
    await mkdir(parent);
    await mkdir(join(parent, "taken"));
    const writer = new RegistryWriter(join(root, "projects.json"));

    const runner: GitHubCommandRunner = vi.fn(async (_file, args) => {
      const dest = args[3] ?? "";
      await mkdir(dest, { recursive: true });
      await writeFile(join(dest, "partial.txt"), "partial", "utf8");
      return { stdout: "", stderr: "fatal: repository not found", exitCode: 128 };
    });

    await expect(
      cloneGitHubRepo({ writer, git: realGit, runner, now: Date.now, devRoot: parent, repo: "example/taken" }),
    ).rejects.toMatchObject({ status: 409 });

    await expect(
      cloneGitHubRepo({ writer, git: realGit, runner, now: Date.now, devRoot: parent, repo: "example/broken" }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(access(join(parent, "broken"))).rejects.toThrow();
  });

  it("supports inspectProjectRemote and linkProjectRemote (create and link modes)", async () => {
    const root = await makeTempDir("meridian-gh-remote-");
    const repoDir = join(root, "local-app");
    await initGitDir(repoDir);

    const noOrigin = await inspectProjectRemote(repoDir, async (file, args, opts) => {
      if (file === "git") return realGit([...args], opts?.cwd ?? repoDir);
      return { stdout: "", stderr: "", exitCode: 1 };
    });
    expect(noOrigin).toEqual({ hasOrigin: false });

    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const mockRunner: GitHubCommandRunner = async (file, args, opts) => {
      calls.push({ file, args });
      if (file === "git" && (args[0] === "rev-parse" || args[0] === "remote")) {
        return realGit([...args], opts?.cwd ?? repoDir);
      }
      if (file === "git" && args[0] === "push") {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const linked = await linkProjectRemote({
      folder: repoDir,
      mode: "link",
      remoteUrl: "example/local-app",
      push: true,
      runner: mockRunner,
    });
    expect(linked).toEqual({
      ok: true,
      remoteUrl: "https://github.com/example/local-app.git",
      nameWithOwner: "example/local-app",
    });

    // Adding a second origin is refused with 409.
    await expect(linkProjectRemote({
      folder: repoDir,
      mode: "create",
      visibility: "public",
      runner: mockRunner,
    })).rejects.toMatchObject({ status: 409 });
  });

  it("takes the link back when the first push is refused, so that it can be tried again, and says what git said", async () => {
    const root = await makeTempDir("meridian-gh-push-");
    const repoDir = join(root, "local-app");
    await initGitDir(repoDir);
    let refused = true;
    const runner: GitHubCommandRunner = async (file, args, opts) => {
      if (file === "git" && args[0] === "push") {
        return refused
          ? { stdout: "", stderr: "To https://github.com/example/local-app.git\n ! [rejected]        HEAD -> main (fetch first)\nerror: failed to push some refs\n", exitCode: 1 }
          : { stdout: "", stderr: "", exitCode: 0 };
      }
      return realGit([...args], opts?.cwd ?? repoDir);
    };
    const link = () => linkProjectRemote({ folder: repoDir, mode: "link", remoteUrl: "example/local-app", push: true, runner });
    await expect(link()).rejects.toMatchObject({ code: "git_push_failed", message: expect.stringContaining("already has commits this project does not have") });
    expect(await inspectProjectRemote(repoDir, runner)).toEqual({ hasOrigin: false });
    refused = false;
    await expect(link()).resolves.toMatchObject({ ok: true, nameWithOwner: "example/local-app" });
  });

  it("pushes the project and not its submodules, whatever the person's Git settings say", async () => {
    const root = await makeTempDir("meridian-gh-submodule-");
    const [repoDir, library, appRemote, libraryRemote] = ["app", "library", "app.git", "library.git"].map((name) => join(root, name)) as [string, string, string, string];
    await initGitDir(repoDir);
    await initGitDir(library);
    await realGit(["init", "--bare", "-b", "main", appRemote], root);
    await realGit(["clone", "--bare", library, libraryRemote], root);
    await realGit(["-c", "protocol.file.allow=always", "submodule", "add", libraryRemote, "lib"], repoDir);
    const inside = join(repoDir, "lib");
    const pushed = (await realGit(["rev-parse", "HEAD"], inside)).stdout.trim();
    await realGit(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-m", "not pushed"], inside);
    await realGit(["add", "-A"], repoDir);
    await realGit(["commit", "-m", "with a submodule"], repoDir);
    await realGit(["config", "push.recurseSubmodules", "on-demand"], repoDir);
    await realGit(["config", `url.${appRemote.replaceAll("\\", "/")}.insteadOf`, "https://github.com/example/app.git"], repoDir);

    await linkProjectRemote({ folder: repoDir, mode: "link", remoteUrl: "example/app", push: true, runner: defaultGitHubRunner });
    expect((await realGit(["rev-parse", "main"], appRemote)).stdout).toBe((await realGit(["rev-parse", "HEAD"], repoDir)).stdout);
    expect((await realGit(["rev-parse", "main"], libraryRemote)).stdout.trim()).toBe(pushed);
  });

  it("passes --public to gh repo create when scaffoldProject sets githubVisibility: 'public'", async () => {
    const root = await makeTempDir("meridian-scaffold-vis-");
    const devRoot = join(root, "Projects");
    await mkdir(devRoot);
    const writer = new RegistryWriter(join(root, "projects.json"));
    const ghCalls: string[][] = [];

    await scaffoldProject(writer, "PublicApp", join(devRoot, "PublicApp"), true, realGit, Date.now, devRoot, {
      createGithubRepo: true,
      githubVisibility: "public",
      gh: async (args) => {
        ghCalls.push(args);
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });

    expect(ghCalls).toHaveLength(1);
    expect(ghCalls[0]).toContain("--public");
    expect(ghCalls[0]).not.toContain("--private");
  });

  it("routes GET /github/status and rejects wrong HTTP method with 405", async () => {
    const runner: GitHubCommandRunner = vi.fn(async () => ({
      stdout: JSON.stringify({ hosts: { "github.com": [{ state: "success", active: true, login: "demo", host: "github.com" }] } }),
      stderr: "",
      exitCode: 0,
    }));
    const ctx = {
      options: { githubRunner: runner },
      requireAuth: () => true,
    } as unknown as FeatureContext;
    const feature = createGitHubFeature(ctx);

    const okRes = new FakeRes();
    await feature.handle(makeFakeReq("GET"), okRes as never, {
      method: "GET",
      path: "/github/status",
      url: new URL("http://127.0.0.1:8740/github/status"),
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.jsonBody).toEqual({ installed: true, authenticated: true, username: "demo", host: "github.com" });

    const badRes = new FakeRes();
    await feature.handle(makeFakeReq("POST"), badRes as never, {
      method: "POST",
      path: "/github/status",
      url: new URL("http://127.0.0.1:8740/github/status"),
    });
    expect(badRes.statusCode).toBe(405);
    expect(badRes.headers.allow).toBe("GET");
  });
});
