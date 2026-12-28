import { execFile, spawn } from "node:child_process";
import { access, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProjectEntry } from "./registry-writer.js";
import { RegistryWriter } from "./registry-writer.js";
import type { RegistryRouteDeps } from "./registry-routes.js";
import { handleRegistryRoute } from "./registry-routes.js";
import { allowedMethodsFor, isTermhostProxyDenied } from "./routes-table.js";
import { projectFiles, scaffoldProject } from "./projects.js";
import { initRepository } from "./tests/test-repositories.js";
import { fixtureGitEnv, removeTestDirectory } from "./tests/workspace-fixtures.js";

class FakeRes {
  statusCode = 0;
  headersSent = false;
  writableEnded = false;
  private headers: Record<string, string> = {};
  private readonly chunks: Buffer[] = [];

  writeHead(status: number, headers?: Record<string, string | number>): void {
    this.headersSent = true;
    this.statusCode = status;
    for (const [k, v] of Object.entries(headers ?? {})) {
      this.headers[k] = String(v);
    }
  }

  write(chunk: Buffer | string): boolean {
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return true;
  }

  end(chunk?: Buffer | string): boolean {
    this.writableEnded = true;
    if (chunk !== undefined) {
      this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return true;
  }

  removeAllListeners(): void {}

  get status(): number {
    return this.statusCode;
  }

  get body(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }

  get jsonBody(): unknown {
    return JSON.parse(this.body);
  }
}

function makeFakeReq(
  method: string,
  body: string = "",
  extraHeaders: Record<string, string> = {},
): IncomingMessage {
  const headers: Record<string, string> = {
    host: "127.0.0.1:8740",
    ...extraHeaders,
  };
  let bodyBuf = Buffer.from(body);
  let ended = false;

  const fake = {
    method,
    headers,
    socket: { remoteAddress: "127.0.0.1" },
    on(event: string, cb: (...args: unknown[]) => void) {
      if (event === "data" && bodyBuf.length > 0) {
        cb(bodyBuf);
        bodyBuf = Buffer.alloc(0);
      }
      if (event === "end" && !ended) {
        ended = true;
        cb();
      }
      return fake;
    },
    removeListener() { return fake; },
    resume() { return fake; },
    pipe() { return fake; },
  } as unknown as IncomingMessage;

  return fake;
}

const SAMPLE_PROJECTS: ProjectEntry[] = [
  {
    key: "meridian",
    name: "Meridian",
    folder: "C:\\Projects\\Meridian",
    created_at: "2026-01-01T00:00:00Z",
    last_active_at: "2026-09-08T00:00:00Z",
    layout: "sibling",
  },
];

let tmpDir: string;
let registryPath: string;
let writer: RegistryWriter;

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), "registry-routes-test-"));
  registryPath = join(tmpDir, "projects.json");
  await writeFile(registryPath, JSON.stringify(SAMPLE_PROJECTS, null, 2), "utf8");
  writer = new RegistryWriter(registryPath);
});

afterEach(async () => {
  await removeTestDirectory(tmpDir);
});

function makeDeps(overrides: Partial<RegistryRouteDeps> = {}): RegistryRouteDeps {
  return {
    writer,
    git: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    now: Date.now,
    ...overrides,
  };
}

function makeRoute(
  method: string,
  path: string,
  url?: string,
): { method: string; path: string; url: string } {
  return { method, path, url: url ?? path };
}

describe("Bridge-owned project mutations", () => {
  const folder = SAMPLE_PROJECTS[0]!.folder;
  const post = async (route: string, body: unknown, deps = makeDeps()) => {
    const path = `/projects/${route}`;
    const res = new FakeRes();
    expect(await handleRegistryRoute(makeFakeReq("POST", JSON.stringify(body)), res as any,
      makeRoute("POST", path), deps)).toBe(true);
    expect(isTermhostProxyDenied(path)).toBe(true);
    expect(allowedMethodsFor(path)).toBe("POST");
    return res;
  };
  const rows = async () => JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];

  it("pins and orders through concurrent writer instances without losing either change", async () => {
    const second = { ...SAMPLE_PROJECTS[0]!, key: "other", folder: "C:/Dev/Other" };
    await writeFile(registryPath, JSON.stringify([...SAMPLE_PROJECTS, second]));
    const results = await Promise.all([
      post("pinned", { folder: folder.toUpperCase(), pinned: true }),
      post("order", { order: [second.folder, folder] }, makeDeps({ writer: new RegistryWriter(registryPath) })),
    ]);
    expect(results.map((r) => [r.status, r.jsonBody])).toEqual([[200, { ok: true }], [200, { ok: true }]]);
    expect(await rows()).toMatchObject([{ pinned: true, order: 1 }, { order: 0 }]);
  });

  it("saves, trims and clears a project's preview command, and refuses one that is not a single bounded line", async () => {
    expect((await post("preview-command", { folder, preview_command: "  pnpm dev --port {port} " })).jsonBody).toEqual({ ok: true });
    expect((await rows())[0]!.preview_command).toBe("pnpm dev --port {port}");
    for (const bad of [7, "a\nb", "x".repeat(501)]) {
      expect((await post("preview-command", { folder, preview_command: bad })).status).toBe(400);
    }
    expect((await post("preview-command", { preview_command: "pnpm dev" })).status).toBe(400);
    expect((await rows())[0]!.preview_command).toBe("pnpm dev --port {port}");
    expect((await post("preview-command", { folder, preview_command: "" })).jsonBody).toEqual({ ok: true });
    expect(Object.hasOwn((await rows())[0]!, "preview_command")).toBe(false);
  });

  it("preserves registry bytes if atomic replacement fails", async () => {
    const before = await readFile(registryPath);
    const failure = new RegistryWriter(registryPath, { rename: async () => { throw Error("replace denied"); } });
    const res = await post("pinned", { folder, pinned: true }, makeDeps({ writer: failure }));
    expect(res.status).toBe(400);
    expect(res.jsonBody).toEqual({ error: "replace denied" });
    expect(await readFile(registryPath)).toEqual(before);
  });

  it("touches recency and coalesces repeat requests without a disk write", async () => {
    expect((await post("touch", { folder })).jsonBody).toEqual({ ok: true });
    const before = await readFile(registryPath);
    expect((await rows())[0]!.last_active_at).not.toBe(SAMPLE_PROJECTS[0]!.last_active_at);
    const noWrites = new RegistryWriter(registryPath, { rename: async () => { throw Error("repeat wrote"); } });
    expect((await post("touch", { folder }, makeDeps({ writer: noWrites }))).status).toBe(200);
    expect(await readFile(registryPath)).toEqual(before);
  });

  it("deletes registry-only without deleting files and protects permanent rows", async () => {
    const local = join(tmpDir, "checkout");
    await mkdir(local);
    await writeFile(registryPath, JSON.stringify([{ ...SAMPLE_PROJECTS[0], folder: local, created_at: "2026-01-01" }, {
      ...SAMPLE_PROJECTS[0], key: "fixed", permanent: true,
    }]));
    expect((await post("delete", { folder, delete_files: false })).status).toBe(400);
    expect((await post("delete", { folder: local, delete_files: true })).jsonBody)
      .toMatchObject({ error: expect.stringContaining("newly registered") });
    expect((await post("delete", { folder: local, delete_files: false })).jsonBody).toEqual({ ok: true });
    expect(await rows()).toMatchObject([{ key: "fixed" }]);
    await access(local);
  });

  const git = (args: string[], cwd: string) => new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolve) => {
    execFile("git", args, { cwd, windowsHide: true, env: { ...fixtureGitEnv, GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" } }, (error, stdout, stderr) => {
      resolve({ stdout, stderr, exitCode: error ? 1 : 0 });
    });
  });

  let template: string | undefined;
  beforeAll(async () => {
    template = await mkdtemp(join(tmpdir(), "registry-routes-template-"));
    await initRepository(template, "main", join(template, "no-hooks"));
    const commit = await git(["commit", "--allow-empty", "-m", "fixture"], template);
    expect(commit.exitCode, commit.stderr).toBe(0);
  });
  afterAll(async () => {
    if (template) await removeTestDirectory(template);
  });

  it("scaffolds a main checkout with the starter documents when asked and appends the registry row", async () => {
    const local = join(tmpDir, "New Project");
    await mkdir(local);
    const deps = makeDeps();
    const res = await post("scaffold", { name: "New Project", folder: local, create_folder: false, starter_docs: true },
      { ...deps, git });
    expect(res.status).toBe(200);
    expect(res.jsonBody).toMatchObject({ key: "new-project", folder: local, layout: "nested", order: 1 });
    expect((await git(["branch", "--show-current"], local)).stdout.trim()).toBe("main");
    expect(await readFile(join(local, "AGENTS.md"), "utf8")).toContain("New Project");
    // Nothing is left uncommitted, and no document system beyond the two starter files is written.
    const tracked = (await git(["ls-files"], local)).stdout.split("\n").filter(Boolean).sort();
    expect(tracked).toEqual([".gitignore", "AGENTS.md"]);
    expect((await git(["status", "--porcelain"], local)).stdout).toBe("");
    expect((await rows()).at(-1)).toMatchObject({ key: "new-project" });
  });

  it("preserves unrelated staged work when scaffolding an existing checkout", async () => {
    const local = join(tmpDir, "existing");
    await cp(template!, local, { recursive: true });
    await writeFile(join(local, "staged.txt"), "preserve this");
    expect((await git(["add", "--", "staged.txt"], local)).exitCode).toBe(0);
    const deps = makeDeps();
    expect((await post("scaffold", { name: "Existing", folder: local, create_folder: false, starter_docs: true },
      { ...deps, git })).status).toBe(200);
    expect((await git(["diff", "--cached", "--name-only"], local)).stdout.trim()).toBe("staged.txt");
    const committed = (await git(["show", "--format=", "--name-only", "HEAD"], local)).stdout;
    expect(committed).toContain("AGENTS.md");
    // Only the work that was already staged shows; nothing was written into the repository's own ignore list.
    expect((await git(["status", "--porcelain"], local)).stdout.trim()).toBe("A  staged.txt");
    expect(await readFile(join(local, ".git", "info", "exclude"), "utf8").catch(() => "")).not.toContain("current-work");
  });

  it("rolls back a newly created checkout when the registry replacement fails", async () => {
    const local = join(tmpDir, "Rollback");
    const before = await readFile(registryPath);
    const failingWriter = new RegistryWriter(registryPath, { rename: async () => { throw Error("replace denied"); } });
    await expect(scaffoldProject(failingWriter, "Rollback", local, true, git, Date.now, tmpDir)).rejects.toThrow("replace denied");
    await expect(access(local)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(registryPath)).toEqual(before);
  });

  it("preserves a checkout registered by another writer before scaffold rollback", async () => {
    const local = join(tmpDir, "Concurrent");
    const failingWriter = new RegistryWriter(registryPath, { rename: async () => { throw Error("replace denied"); } });
    const registerAfterCommit = async (args: string[], cwd: string) => {
      const result = await git(args, cwd);
      if (args[0] === "commit" && result.exitCode === 0) {
        await writer.rmw((list) => ({ list: [...list, { ...SAMPLE_PROJECTS[0]!, name: "Concurrent", key: "concurrent",
          folder: local }], result: undefined }));
      }
      return result;
    };
    await expect(scaffoldProject(failingWriter, "Concurrent", local, true, registerAfterCommit, Date.now, tmpDir)).rejects.toThrow("replace denied");
    await access(join(local, ".git"));
    expect((await rows()).at(-1)).toMatchObject({ key: "concurrent", folder: local });
  });

  it("deletes only Git-proven worktrees and keeps separate registered descendants", async () => {
    const local = join(tmpDir, "primary"), linked = join(tmpDir, "linked"), descendant = join(linked, "protected");
    await cp(template!, local, { recursive: true });
    expect((await git(["worktree", "add", "-b", "fixture-linked", linked], local)).exitCode).toBe(0);
    await mkdir(descendant);
    const primary = { ...SAMPLE_PROJECTS[0]!, folder: local };
    const protectedRow = { ...primary, key: "protected", folder: descendant };
    await writeFile(registryPath, JSON.stringify([primary, protectedRow]));
    const deps = makeDeps();
    const withGit = { ...deps, git };
    const rejected = await post("delete", { folder: local, delete_files: true }, withGit);
    expect(rejected.status).toBe(400);
    expect(rejected.jsonBody).toMatchObject({ error: expect.stringContaining("overlap") });
    await access(descendant);
    expect(await rows()).toHaveLength(2);
    await writeFile(registryPath, JSON.stringify([primary]));
    expect((await post("delete", { folder: local, delete_files: true }, withGit)).status).toBe(200);
    await expect(access(local)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(linked)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["transient", "permanent"] as const)("handles a %s lock in the verified project deletion", async (lock) => {
    const local = join(tmpDir, "primary");
    await cp(template!, local, { recursive: true });
    await writeFile(registryPath, JSON.stringify([{ ...SAMPLE_PROJECTS[0], folder: local }]));
    const canonical = await realpath(local);
    const lockError = Object.assign(new Error("fixture directory is busy"), { code: "EBUSY" });
    let removals = 0;
    const deps = makeDeps();
    await vi.spyOn(projectFiles, "removeTree").withImplementation(async (path) => {
      if (path === canonical && (++removals === 1 || lock === "permanent")) throw lockError;
      await rm(path, { recursive: true });
    }, async () => {
      const result = await post("delete", { folder: local, delete_files: true },
        { ...deps, git });
      expect(await rows()).toEqual([]);
      if (lock === "transient") {
        expect(result.status).toBe(200);
        expect(result.jsonBody).toEqual({ ok: true });
        expect(removals).toBe(2);
        await expect(access(local)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        expect(result.status).toBe(400);
        expect(result.jsonBody).toEqual({ error: "registry entry removed; primary folder could not be deleted: fixture directory is busy" });
        expect(removals).toBe(4);
        await access(local);
      }
    });
  });

  it("deletes the repository when a task copy it checked is gone by the time it is removed", async () => {
    const local = join(tmpDir, "primary"), linked = join(tmpDir, "linked"), kept = join(tmpDir, "second");
    await cp(template!, local, { recursive: true });
    expect((await git(["worktree", "add", "-b", "fixture-linked", linked], local)).exitCode).toBe(0);
    expect((await git(["worktree", "add", "-b", "fixture-second", kept], local)).exitCode).toBe(0);
    await writeFile(registryPath, JSON.stringify([{ ...SAMPLE_PROJECTS[0], folder: local }]));
    // Meridian's clean-up of finished task copies removes one after the delete has checked it.
    const sweeping: typeof git = async (args, cwd) => {
      const result = await git(args, cwd);
      if (args.includes("--git-common-dir") && basename(cwd) === "linked") await rm(linked, { recursive: true });
      return result;
    };
    const result = await post("delete", { folder: local, delete_files: true }, { ...makeDeps(), git: sweeping });
    expect(result.jsonBody).toEqual({ ok: true });
    for (const gone of [local, linked, kept]) await expect(access(gone)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("lets the project list change while a repository's files are being deleted, except to add a folder inside it", async () => {
    const local = join(tmpDir, "primary"), linked = join(tmpDir, "linked");
    await cp(template!, local, { recursive: true });
    expect((await git(["worktree", "add", "-b", "fixture-linked", linked], local)).exitCode).toBe(0);
    await mkdir(join(local, "inner"));
    await writeFile(registryPath, JSON.stringify([{ ...SAMPLE_PROJECTS[0], key: "doomed", folder: local }, SAMPLE_PROJECTS[0]]));
    const withGit = { ...makeDeps(), git };
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let deleting!: () => void;
    const started = new Promise<void>((resolve) => { deleting = resolve; });
    await vi.spyOn(projectFiles, "removeTree").withImplementation(async (path) => {
      deleting();
      await held;
      await rm(path, { recursive: true });
    }, async () => {
      const deletion = post("delete", { folder: local, delete_files: true }, withGit);
      await started;
      expect(await rows()).toMatchObject([{ key: "meridian" }]);
      await expect(access(`${registryPath}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
      // Another Bridge would be a second writer; neither it nor this one waits for the files.
      expect((await post("pinned", { folder, pinned: true }, { ...withGit, writer: new RegistryWriter(registryPath) })).status).toBe(200);
      expect((await post("order", { order: [folder] }, withGit)).status).toBe(200);
      for (const inside of [local, join(local, "inner"), linked]) {
        const refused = await post("scaffold", { name: "Inside", folder: inside, create_folder: false }, withGit);
        expect(refused.status).toBe(400);
        expect(refused.jsonBody).toMatchObject({ error: expect.stringContaining("is being deleted from disk") });
      }
      expect(await rows()).toMatchObject([{ key: "meridian", pinned: true, order: 0 }]);
      await access(join(local, "inner"));
      release();
      expect((await deletion).status).toBe(200);
    });
    await expect(access(local)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(linked)).rejects.toMatchObject({ code: "ENOENT" });
    // Once the files are gone the same path is an ordinary folder again.
    await mkdir(local);
    expect((await post("scaffold", { name: "Again", folder: local, create_folder: false }, withGit)).status).toBe(200);
  });

  it.skipIf(process.platform !== "win32")("reports a file that is open in another program, and leaves the project list free to change", async () => {
    const local = join(tmpDir, "primary");
    await cp(template!, local, { recursive: true });
    const open = join(local, "open.txt");
    await writeFile(open, "in use");
    await writeFile(registryPath, JSON.stringify([{ ...SAMPLE_PROJECTS[0], key: "doomed", folder: local }, SAMPLE_PROJECTS[0]]));
    // Node opens files so that they can still be deleted; most programs do not.
    const holder = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$file = [IO.File]::Open($env:HELD_FILE, 'Open', 'Read', 'None'); 'open'; [Console]::In.ReadLine() | Out-Null; $file.Close()"],
    { env: { ...process.env, HELD_FILE: open }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.once("data", () => resolve());
        holder.once("exit", () => reject(new Error("the file could not be held open")));
      });
      const result = await post("delete", { folder: local, delete_files: true }, { ...makeDeps(), git });
      expect(result.status).toBe(400);
      // The reason comes from the process that did the deleting, and names the file.
      expect(result.jsonBody).toMatchObject({ error: expect.stringMatching(/^registry entry removed; primary folder could not be deleted: E[A-Z]+: .*open\.txt/) });
      expect(await rows()).toMatchObject([{ key: "meridian" }]);
      await access(open);
      await expect(access(`${registryPath}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await post("pinned", { folder, pinned: true })).status).toBe(200);
    } finally {
      const closed = new Promise((resolve) => holder.once("exit", resolve));
      holder.stdin.end("\n");
      await closed;
    }
  });
});
describe("unmatched routes", () => {
  it("returns false for non-registry routes", async () => {
    const res = new FakeRes();
    const handled = await handleRegistryRoute(
      makeFakeReq("GET"),
      res as any,
      makeRoute("GET", "/chat"),
      makeDeps(),
    );
    expect(handled).toBe(false);
    expect(res.writableEnded).toBe(false);
  });

  it("returns false for POST /projects (not a mutation)", async () => {
    const res = new FakeRes();
    const handled = await handleRegistryRoute(
      makeFakeReq("POST"),
      res as any,
      makeRoute("POST", "/projects"),
      makeDeps(),
    );
    expect(handled).toBe(false);
  });
});
