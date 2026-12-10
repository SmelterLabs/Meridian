import { execFile } from "node:child_process";
import { access, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProjectEntry } from "./registry-writer.js";
import { RegistryWriter } from "./registry-writer.js";
import type { RegistryRouteDeps } from "./registry-routes.js";
import { handleRegistryRoute } from "./registry-routes.js";
import { allowedMethodsFor, isTermhostProxyDenied } from "./routes-table.js";
import { scaffoldProject } from "./projects.js";
import type { Profile } from "./profiles.js";
import { ANTIGRAVITY_MODEL } from "./model-defaults-policy.js";
import { initRepository } from "./tests/test-repositories.js";
import { fixtureGitEnv, removeTestDirectory } from "./tests/workspace-fixtures.js";
import { createProjects } from "./features/projects.js";
import type { FeatureContext } from "./features/context.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rm: vi.fn(actual.rm) };
});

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
    fleet_order: ["codex", "claude"],
    fleet_disabled: [],
    workers: [
      { id: "meridian-codex", harness: "codex", folder: "C:\\Projects\\Meridian-codex", label: "Meridian Codex" },
      { id: "meridian-claude", harness: "claude", folder: "C:\\Projects\\Meridian-claude", label: "Meridian Claude" },
    ],
    seat_eligibility: [
      { id: "meridian-codex" },
      { id: "meridian-claude" },
    ],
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
    registryPath,
    writer,
    setupDeps: {
      git: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      spawn: () => ({
        pid: undefined,
        kill: () => {},
        on: () => {},
        stdout: { on: () => {}, pipe: () => {} },
        stderr: { on: () => {}, pipe: () => {} },
      }),
      fs: {
        exists: async () => false,
        readFile: async () => "",
        writeFile: async () => {},
        unlink: async () => {},
      },
      now: () => Date.now(),
      activity: { ensureIdle: async () => {} },
    },
    activity: { ensureIdle: async () => {} },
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
    const second = { ...SAMPLE_PROJECTS[0]!, key: "other", folder: "C:/Dev/Other", workers: [], seat_eligibility: [] };
    await writeFile(registryPath, JSON.stringify([...SAMPLE_PROJECTS, second]));
    const results = await Promise.all([
      post("pinned", { folder: folder.toUpperCase(), pinned: true }),
      post("order", { order: [second.folder, folder] }, makeDeps({ writer: new RegistryWriter(registryPath) })),
    ]);
    expect(results.map((r) => [r.status, r.jsonBody])).toEqual([[200, { ok: true }], [200, { ok: true }]]);
    expect(await rows()).toMatchObject([{ pinned: true, order: 1 }, { order: 0 }]);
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
      ...SAMPLE_PROJECTS[0], key: "fixed", workers: [], seat_eligibility: [], permanent: true,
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

  it("scaffolds a main checkout with the existing seed files and appends the registry row", async () => {
    const local = join(tmpDir, "New Project");
    await mkdir(local);
    const deps = makeDeps();
    const res = await post("scaffold", { name: "New Project", folder: local, create_folder: false },
      { ...deps, setupDeps: { ...deps.setupDeps, git } });
    expect(res.status).toBe(200);
    expect(res.jsonBody).toMatchObject({ key: "new-project", folder: local, layout: "nested", order: 1, fleet_disabled: [] });
    expect(res.jsonBody).not.toHaveProperty("workers");
    expect((await git(["branch", "--show-current"], local)).stdout.trim()).toBe("main");
    expect(await readFile(join(local, "AGENTS.md"), "utf8")).toContain("New Project");
    // The work list is in the folder and not in the repository, and nothing is left uncommitted.
    expect(await readFile(join(local, "current-work.md"), "utf8")).not.toBe("");
    const tracked = (await git(["ls-files"], local)).stdout.split("\n");
    expect(tracked).toContain("AGENTS.md");
    expect(tracked).not.toContain("current-work.md");
    expect((await git(["status", "--porcelain"], local)).stdout).toBe("");
    expect((await rows()).at(-1)).toMatchObject({ key: "new-project" });
  });

  it("preserves unrelated staged work when scaffolding an existing checkout", async () => {
    const local = join(tmpDir, "existing");
    await cp(template!, local, { recursive: true });
    await writeFile(join(local, "staged.txt"), "preserve this");
    expect((await git(["add", "--", "staged.txt"], local)).exitCode).toBe(0);
    const deps = makeDeps();
    expect((await post("scaffold", { name: "Existing", folder: local, create_folder: false },
      { ...deps, setupDeps: { ...deps.setupDeps, git } })).status).toBe(200);
    expect((await git(["diff", "--cached", "--name-only"], local)).stdout.trim()).toBe("staged.txt");
    const committed = (await git(["show", "--format=", "--name-only", "HEAD"], local)).stdout;
    expect(committed).toContain("AGENTS.md");
    expect(committed).not.toContain("current-work.md");
    // Seeded, and ignored locally: only the work that was already staged shows.
    expect(await readFile(join(local, "current-work.md"), "utf8")).not.toBe("");
    expect((await git(["status", "--porcelain"], local)).stdout.trim()).toBe("A  staged.txt");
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
          folder: local, workers: [], seat_eligibility: [] }], result: undefined }));
      }
      return result;
    };
    await expect(scaffoldProject(failingWriter, "Concurrent", local, true, registerAfterCommit, Date.now, tmpDir)).rejects.toThrow("replace denied");
    await access(join(local, "AGENTS.md"));
    expect((await rows()).at(-1)).toMatchObject({ key: "concurrent", folder: local });
  });

  it("deletes only Git-proven worktrees and keeps separate registered descendants", async () => {
    const local = join(tmpDir, "primary"), seat = join(tmpDir, "seat"), descendant = join(seat, "protected");
    await cp(template!, local, { recursive: true });
    expect((await git(["worktree", "add", "-b", "fixture-seat", seat], local)).exitCode).toBe(0);
    await mkdir(descendant);
    const primary = { ...SAMPLE_PROJECTS[0]!, folder: local, workers: [], seat_eligibility: [] };
    const protectedRow = { ...primary, key: "protected", folder: descendant };
    await writeFile(registryPath, JSON.stringify([primary, protectedRow]));
    const deps = makeDeps();
    const withGit = { ...deps, setupDeps: { ...deps.setupDeps, git } };
    const rejected = await post("delete", { folder: local, delete_files: true }, withGit);
    expect(rejected.status).toBe(400);
    expect(rejected.jsonBody).toMatchObject({ error: expect.stringContaining("overlap") });
    await access(descendant);
    expect(await rows()).toHaveLength(2);
    await writeFile(registryPath, JSON.stringify([primary]));
    expect((await post("delete", { folder: local, delete_files: true }, withGit)).status).toBe(200);
    await expect(access(local)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(seat)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["transient", "permanent"] as const)("handles a %s lock in the verified project deletion", async (lock) => {
    const local = join(tmpDir, "primary");
    await cp(template!, local, { recursive: true });
    await writeFile(registryPath, JSON.stringify([{ ...SAMPLE_PROJECTS[0], folder: local, workers: [], seat_eligibility: [] }]));
    const canonical = await realpath(local);
    const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const lockError = Object.assign(new Error("fixture directory is busy"), { code: "EBUSY" });
    let removals = 0;
    const deps = makeDeps();
    await vi.mocked(rm).withImplementation(async (path, options) => {
      if (path === canonical && (++removals === 1 || lock === "permanent")) throw lockError;
      await actualFs.rm(path, options);
    }, async () => {
      const result = await post("delete", { folder: local, delete_files: true },
        { ...deps, setupDeps: { ...deps.setupDeps, git } });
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
});

describe("GET /projects/workers", () => {
  it("returns workers for a known project", async () => {
    const res = new FakeRes();
    const handled = await handleRegistryRoute(
      makeFakeReq("GET"),
      res as any,
      makeRoute("GET", "/projects/workers", "/projects/workers?projectFolder=C:\\Projects\\Meridian"),
      makeDeps(),
    );
    expect(handled).toBe(true);
    expect(res.status).toBe(200);
    const body = res.jsonBody as { ok: boolean; result: { projectFolder: string; workers: unknown[]; fleetOrder: string[]; fleetDisabled: string[] } };
    expect(body.ok).toBe(true);
    expect(body.result.workers).toHaveLength(2);
    expect(body.result.fleetOrder).toEqual(["codex", "claude"]);
    expect(body.result.fleetDisabled).toEqual([]);
    expect(body.result.projectFolder).toBe("C:\\Projects\\Meridian");
  });

  it("returns empty list for unknown project", async () => {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("GET"),
      res as any,
      makeRoute("GET", "/projects/workers", "/projects/workers?projectFolder=C:\\Unknown"),
      makeDeps(),
    );
    const body = res.jsonBody as { ok: boolean; result: { workers: unknown[] } };
    expect(body.ok).toBe(true);
    expect(body.result.workers).toEqual([]);
  });

  it("returns 400 without projectFolder", async () => {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("GET"),
      res as any,
      makeRoute("GET", "/projects/workers"),
      makeDeps(),
    );
    expect(res.status).toBe(400);
  });

  it("fails closed with 503 on malformed registry file rather than returning empty roster (R09)", async () => {
    await writeFile(registryPath, "[{ not json", "utf8");
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("GET"),
      res as any,
      makeRoute("GET", "/projects/workers", "/projects/workers?projectFolder=C:\\Projects\\Meridian"),
      makeDeps(),
    );
    expect(res.status).toBe(503);
    const body = res.jsonBody as { ok: boolean; code?: string; failure?: string; error?: string };
    expect(body.ok).toBe(false);
    expect(body.failure).toBe("unparseable");
  });

  it("fails closed with 503 on valid JSON with non-array root", async () => {
    await writeFile(registryPath, JSON.stringify({ not: "an array" }), "utf8");
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("GET"),
      res as any,
      makeRoute("GET", "/projects/workers", "/projects/workers?projectFolder=C:\\Projects\\Meridian"),
      makeDeps(),
    );
    expect(res.status).toBe(503);
    const body = res.jsonBody as { ok: boolean; code?: string; failure?: string; error?: string };
    expect(body.ok).toBe(false);
    expect(body.failure).toBe("not-an-array");
  });

  it("fails closed with 503 and corrupt-schema on valid JSON when workers is null, non-array, or invalid object", async () => {
    const corruptCases = [
      { name: "workers: null", workers: null },
      { name: "workers: string", workers: "not-an-array" },
      { name: "workers: object", workers: { id: "bad" } },
      { name: "workers with null element", workers: [null] },
      { name: "workers with string element", workers: ["not-an-object"] },
    ];

    for (const testCase of corruptCases) {
      const corrupt = [{
        key: "meridian",
        name: "Meridian",
        folder: "C:\\Projects\\Meridian",
        workers: testCase.workers,
      }];
      await writeFile(registryPath, JSON.stringify(corrupt, null, 2), "utf8");
      const res = new FakeRes();
      await handleRegistryRoute(
        makeFakeReq("GET"),
        res as any,
        makeRoute("GET", "/projects/workers", "/projects/workers?projectFolder=C:\\Projects\\Meridian"),
        makeDeps(),
      );
      expect(res.status, `Expected 503 for ${testCase.name}`).toBe(503);
      const body = res.jsonBody as { ok: boolean; code?: string; failure?: string; error?: string };
      expect(body.ok).toBe(false);
      expect(body.failure).toBe("corrupt-schema");
      expect(body.error).toBeTruthy();
    }
  });

  it("returns 200 with empty list for legitimate legacy project entries missing optional fields", async () => {
    const legacyProject = [
      {
        key: "legacy",
        name: "Legacy Project",
        folder: "C:\\Projects\\Legacy",
        // workers, fleet_order, fleet_disabled are legitimately omitted
      },
    ];
    await writeFile(registryPath, JSON.stringify(legacyProject, null, 2), "utf8");
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("GET"),
      res as any,
      makeRoute("GET", "/projects/workers", "/projects/workers?projectFolder=C:\\Projects\\Legacy"),
      makeDeps(),
    );
    expect(res.status).toBe(200);
    const body = res.jsonBody as {
      ok: boolean;
      result: { projectFolder: string; workers: unknown[]; fleetOrder: string[]; fleetDisabled: string[] };
    };
    expect(body.ok).toBe(true);
    expect(body.result.workers).toEqual([]);
    expect(body.result.fleetOrder).toEqual([]);
    expect(body.result.fleetDisabled).toEqual([]);
  });

  it("reads the file fresh (not cached)", async () => {
    const res1 = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("GET"),
      res1 as any,
      makeRoute("GET", "/projects/workers", "/projects/workers?projectFolder=C:\\Projects\\Meridian"),
      makeDeps(),
    );
    const body1 = res1.jsonBody as { result: { workers: unknown[] } };
    expect(body1.result.workers).toHaveLength(2);

    const updated = [...SAMPLE_PROJECTS];
    updated[0] = { ...updated[0]!, workers: [] };
    await writeFile(registryPath, JSON.stringify(updated, null, 2), "utf8");

    const res2 = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("GET"),
      res2 as any,
      makeRoute("GET", "/projects/workers", "/projects/workers?projectFolder=C:\\Projects\\Meridian"),
      makeDeps(),
    );
    const body2 = res2.jsonBody as { result: { workers: unknown[] } };
    expect(body2.result.workers).toHaveLength(0);
  });
});

describe("POST /projects/workers/add", () => {
  it("rejects unknown fields with 400", async () => {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("POST", JSON.stringify({ operationId: "op1", projectFolder: "C:\\Projects\\Meridian", harness: "codex", evilField: "hack" })),
      res as any,
      makeRoute("POST", "/projects/workers/add"),
      makeDeps(),
    );
    expect(res.status).toBe(400);
    const body = res.jsonBody as { error: string };
    expect(body.error).toContain("unsupported");
  });

  it("returns 400 for missing required fields", async () => {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("POST", JSON.stringify({ operationId: "op1" })),
      res as any,
      makeRoute("POST", "/projects/workers/add"),
      makeDeps(),
    );
    expect(res.status).toBe(400);
  });

  it("allows harness to be omitted on add", async () => {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("POST", JSON.stringify({ operationId: "op1", projectFolder: "C:\\Projects\\Meridian" })),
      res as any,
      makeRoute("POST", "/projects/workers/add"),
      makeDeps(),
    );
    expect([200, 409]).toContain(res.status);
  });

  it("treats an empty harness string as a generic seat with no harness key", async () => {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq(
        "POST",
        JSON.stringify({
          operationId: "op-empty",
          projectFolder: "C:\\Projects\\Meridian",
          harness: "",
        }),
      ),
      res as any,
      makeRoute("POST", "/projects/workers/add"),
      makeDeps(),
    );
    expect([200, 409]).toContain(res.status);
    if (res.status === 200) {
      const body = res.jsonBody as { ok: boolean; result: { worker: { harness?: string } } };
      expect(body.result.worker.harness).toBeUndefined();
    }
  });

  it("returns 404 for project_not_found error", async () => {
    const failingWriter = new RegistryWriter(join(tmpDir, "nonexistent.json"));
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("POST", JSON.stringify({ operationId: "op1", projectFolder: "C:\\Nonexistent", harness: "codex" })),
      res as any,
      makeRoute("POST", "/projects/workers/add"),
      makeDeps({ writer: failingWriter }),
    );
    expect(res.status).toBe(404);
    const body = res.jsonBody as { ok: boolean; error: { code: string } };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("project_not_found");
  });

  it("calls addWorker and returns the result", async () => {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("POST", JSON.stringify({ operationId: "op1", projectFolder: "C:\\Projects\\Meridian", harness: "grok" })),
      res as any,
      makeRoute("POST", "/projects/workers/add"),
      makeDeps(),
    );
    expect([200, 409]).toContain(res.status);
  });

  it.each([
    { harness: "codex", model: undefined, expected: undefined },
    { harness: "antigravity", model: undefined, expected: ANTIGRAVITY_MODEL },
    { harness: "antigravity", model: " \t", expected: ANTIGRAVITY_MODEL },
  ])("persists provenance and resolves the $harness model $model upon creation", async ({ harness, model, expected }) => {
    let added = false;
    const git = vi.fn(async (args: string[]) => {
      if (args[0] === "show-ref") return { stdout: "", stderr: "", exitCode: 1 };
      if (args[0] === "symbolic-ref") return { stdout: "origin/main", stderr: "", exitCode: 0 };
      if (args[0] === "rev-parse" && args[3] === "main") return { stdout: "abc", stderr: "", exitCode: 0 };
      if (args.includes("worktree") && args.includes("add")) {
        added = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (args.includes("--git-common-dir")) return { stdout: "C:\\Projects\\Meridian\\.git", stderr: "", exitCode: 0 };
      if (args.includes("--abbrev-ref") || args.includes("--show-current")) return { stdout: "slot/w3", stderr: "", exitCode: 0 };
      if (args[0] === "worktree" && args[1] === "list") {
        return { stdout: added ? "worktree C:\\Projects\\Meridian-w3\n" : "", stderr: "", exitCode: 0 };
      }
      if (args.includes("--porcelain")) return { stdout: "", stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq(
        "POST",
        JSON.stringify({
          operationId: "op-prov",
          projectFolder: "C:\\Projects\\Meridian",
          harness,
          model,
          provenance: "cli",
        }),
      ),
      res as any,
      makeRoute("POST", "/projects/workers/add"),
      makeDeps({
        setupDeps: {
          ...makeDeps().setupDeps,
          git,
        },
      }),
    );

    expect(res.status).toBe(200);
    const body = res.jsonBody as { ok: boolean; result: { worker: { provenance?: string; id: string; model?: string } } };
    expect(body.ok).toBe(true);
    expect(body.result.worker.provenance).toBe("cli");
    expect(body.result.worker.model).toBe(expected);

    const onDisk = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
    const diskWorker = onDisk[0]!.workers.find((w) => w.id === body.result.worker.id);
    expect(diskWorker?.provenance).toBe("cli");
    expect(diskWorker?.model).toBe(expected);
  });

  it("surfaces cleanupFailed and cleanupError when worktree creation validation fails and cleanup refuses", async () => {
    let added = false;
    const SEAT = "C:\\Projects\\Meridian-w1";
    const git = vi.fn(async (args: string[]) => {
      if (args[0] === "show-ref") return { stdout: "", stderr: "", exitCode: 1 };
      if (args[0] === "symbolic-ref") return { stdout: "origin/main", stderr: "", exitCode: 0 };
      if (args[0] === "rev-parse" && args[3] === "main") return { stdout: "abc", stderr: "", exitCode: 0 };
      if (args.includes("worktree") && args.includes("add")) {
        added = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      // Trigger post-creation validation failure via git-common-dir mismatch
      if (args.includes("--git-common-dir")) {
        return { stdout: "C:\\Different\\.git", stderr: "", exitCode: 0 };
      }
      // Worktree removal cleanliness checks
      if (args[0] === "status") return { stdout: "", stderr: "", exitCode: 0 };
      if (args[0] === "rev-list") return { stdout: "0", stderr: "", exitCode: 0 };
      // Worktree remove refuses with exit 128
      if (args[0] === "worktree" && args[1] === "remove") {
        return {
          stdout: "",
          stderr: `fatal: '${SEAT}' contains untracked files, use --force to delete it`,
          exitCode: 128,
        };
      }
      if (args[0] === "worktree" && args[1] === "list") {
        return { stdout: `worktree ${SEAT}\n`, stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq(
        "POST",
        JSON.stringify({
          operationId: "op-cleanup-refuse",
          projectFolder: "C:\\Projects\\Meridian",
          harness: "codex",
        }),
      ),
      res as any,
      makeRoute("POST", "/projects/workers/add"),
      makeDeps({
        setupDeps: {
          ...makeDeps().setupDeps,
          fs: {
            exists: async () => added,
            readFile: async () => "",
            writeFile: async () => {},
            unlink: async () => {},
          },
          git,
        },
      }),
    );

    expect(res.status).toBe(409);
    const body = res.jsonBody as {
      ok: boolean;
      error: {
        code: string;
        message: string;
        folder?: string;
        cleanupFailed?: boolean;
        cleanupError?: string;
      };
    };
    expect(body.ok).toBe(false);
    expect(body.error.cleanupFailed).toBe(true);
    expect(body.error.cleanupError).toBeDefined();
    expect(body.error.cleanupError).toContain("exited 128");
    expect(body.error.cleanupError).toContain("the seat folder is still on disk");
  });

  it("returns 500 with truthful identity when post-add write operation fails", async () => {
    let added = false;
    const git = vi.fn(async (args: string[]) => {
      if (args[0] === "show-ref") return { stdout: "", stderr: "", exitCode: 1 };
      if (args[0] === "symbolic-ref") return { stdout: "origin/main", stderr: "", exitCode: 0 };
      if (args[0] === "rev-parse" && args[3] === "main") return { stdout: "abc", stderr: "", exitCode: 0 };
      if (args.includes("worktree") && args.includes("add")) {
        added = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (args.includes("--git-common-dir")) return { stdout: "C:\\Projects\\Meridian\\.git", stderr: "", exitCode: 0 };
      if (args.includes("--abbrev-ref") || args.includes("--show-current")) return { stdout: "slot/w3", stderr: "", exitCode: 0 };
      if (args[0] === "worktree" && args[1] === "list") {
        return { stdout: added ? "worktree C:\\Projects\\Meridian-w3\n" : "", stderr: "", exitCode: 0 };
      }
      if (args.includes("--porcelain")) return { stdout: "", stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq(
        "POST",
        JSON.stringify({
          operationId: "op-post-fail",
          projectFolder: "C:\\Projects\\Meridian",
          harness: "codex",
        }),
      ),
      res as any,
      makeRoute("POST", "/projects/workers/add"),
      makeDeps({
        setupDeps: {
          ...makeDeps().setupDeps,
          git,
        },
        onWorkerAdded: async () => {
          throw new Error("injected post-add notification failure");
        },
      }),
    );

    expect(res.status).toBe(500);
    const body = res.jsonBody as {
      ok: boolean;
      error: {
        code: string;
        message: string;
        worker: { id: string; number: number; folder: string };
        folder: string;
        branch: string;
      };
    };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("worker_created_post_write_failed");
    expect(body.error.message).toContain("injected post-add notification failure");
    expect(body.error.worker).toBeDefined();
    expect(body.error.worker.id).toBeDefined();
    expect(body.error.folder).toBe(body.error.worker.folder);
    expect(body.error.branch).toBe(`slot/w${body.error.worker.number}`);

    // Verify worker was persisted on disk and not silently dropped
    const onDisk = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
    const diskWorker = onDisk[0]!.workers.find((w) => w.id === body.error.worker.id);
    expect(diskWorker).toBeDefined();
  });
});

describe("POST /projects/workers/cancel", () => {
  it("rejects unknown fields with 400", async () => {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("POST", JSON.stringify({ operationId: "op1", extra: true })),
      res as any,
      makeRoute("POST", "/projects/workers/cancel"),
      makeDeps(),
    );
    expect(res.status).toBe(400);
    const body = res.jsonBody as { error: string };
    expect(body.error).toContain("unsupported");
  });

  it("returns 400 for missing operationId", async () => {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("POST", JSON.stringify({})),
      res as any,
      makeRoute("POST", "/projects/workers/cancel"),
      makeDeps(),
    );
    expect(res.status).toBe(400);
  });

  it("returns cancelled: false for unknown operation", async () => {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("POST", JSON.stringify({ operationId: "unknown-op" })),
      res as any,
      makeRoute("POST", "/projects/workers/cancel"),
      makeDeps(),
    );
    expect(res.status).toBe(200);
    const body = res.jsonBody as { ok: boolean; result: { cancelled: boolean } };
    expect(body.ok).toBe(true);
    expect(body.result.cancelled).toBe(false);
  });
});

describe("POST /projects/workers/remove", () => {
  it("rejects unknown fields with 400", async () => {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("POST", JSON.stringify({ projectFolder: "x", workerId: "y", sneaky: true })),
      res as any,
      makeRoute("POST", "/projects/workers/remove"),
      makeDeps(),
    );
    expect(res.status).toBe(400);
    const body = res.jsonBody as { error: string };
    expect(body.error).toContain("unsupported");
  });

  it("returns 400 for missing required fields", async () => {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("POST", JSON.stringify({ projectFolder: "x" })),
      res as any,
      makeRoute("POST", "/projects/workers/remove"),
      makeDeps(),
    );
    expect(res.status).toBe(400);
  });

  it("rejects non-boolean keepFolder with 400 (R05)", async () => {
    for (const badValue of ["true", "false", 1, 0, null, [], {}]) {
      const res = new FakeRes();
      await handleRegistryRoute(
        makeFakeReq("POST", JSON.stringify({
          projectFolder: "C:\\Projects\\Meridian",
          workerId: "meridian-w1",
          keepFolder: badValue,
        })),
        res as any,
        makeRoute("POST", "/projects/workers/remove"),
        makeDeps(),
      );
      expect(res.status).toBe(400);
      const body = res.jsonBody as { error: string };
      expect(body.error).toContain("keepFolder");
    }
  });

  it("returns 404 for project_not_found error", async () => {
    const failingWriter = new RegistryWriter(join(tmpDir, "nonexistent.json"));
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("POST", JSON.stringify({ projectFolder: "C:\\Nonexistent", workerId: "nonexistent-worker" })),
      res as any,
      makeRoute("POST", "/projects/workers/remove"),
      makeDeps({ writer: failingWriter }),
    );
    expect(res.status).toBe(404);
    const body = res.jsonBody as { ok: boolean; error: { code: string } };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("project_not_found");
  });

  it("returns 404 for worker_not_found error", async () => {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("POST", JSON.stringify({ projectFolder: "C:\\Projects\\Meridian", workerId: "nonexistent-worker" })),
      res as any,
      makeRoute("POST", "/projects/workers/remove"),
      makeDeps(),
    );
    expect(res.status).toBe(404);
    const body = res.jsonBody as { ok: boolean; error: { code: string } };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("worker_not_found");
  });

  // 86akke6y6: the reported defect was this route answering
  // `200 ok=true folderDeleted=true` while the seat folder and the worktree
  // registration were both still there. The registry under test is the
  // per-test mkdtemp file from beforeEach -- never a real ~/.meridian registry,
  // and no real seat exists to delete.
  it("returns 409 and never folderDeleted when git refuses the worktree removal", async () => {
    const SEAT = "C:\\Projects\\Meridian-claude";
    const refusingSetupDeps = {
      ...makeDeps().setupDeps,
      fs: {
        // The folder outlives the removal -- that is the whole defect.
        exists: async () => true,
        readFile: async () => "",
        writeFile: async () => {},
        unlink: async () => {},
      },
      git: async (args: string[]) => {
        // The cleanliness precheck passes: clean porcelain, nothing unmerged.
        if (args[0] === "status") return { stdout: "", stderr: "", exitCode: 0 };
        if (args[0] === "rev-list") return { stdout: "0", stderr: "", exitCode: 0 };
        if (args[0] === "symbolic-ref") {
          return { stdout: "origin/main", stderr: "", exitCode: 0 };
        }
        if (args[0] === "rev-parse" && args[3] === "main") {
          return { stdout: "abc", stderr: "", exitCode: 0 };
        }
        if (args[0] === "worktree" && args[1] === "remove") {
          return {
            stdout: "",
            stderr: `fatal: '${SEAT}' contains modified or untracked files, use --force to delete it`,
            exitCode: 128,
          };
        }
        if (args[0] === "worktree" && args[1] === "list") {
          return { stdout: `worktree ${SEAT}\n`, stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    };

    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq(
        "POST",
        JSON.stringify({ projectFolder: "C:\\Projects\\Meridian", workerId: "meridian-claude" }),
      ),
      res as any,
      makeRoute("POST", "/projects/workers/remove"),
      makeDeps({ setupDeps: refusingSetupDeps }),
    );

    expect(res.status).toBe(409);
    // Not "folderDeleted: false" -- the field is absent, because no deletion
    // was reported at all.
    expect(res.body).not.toContain("folderDeleted");
    const body = res.jsonBody as {
      ok: boolean;
      error: { code: string; message: string; folder?: string };
    };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("worker_worktree_remove_failed");
    expect(body.error.folder).toBe(SEAT);
    expect(body.error.message).toContain("the seat folder is still on disk");
    expect(body.error.message).toContain("exited 128");

    // Fail closed: the row is still there, so the caller can retry.
    const after = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
    expect(after[0]!.workers.map((w) => w.id)).toContain("meridian-claude");
  });

  it("returns 500 when final row write fails after synthetic worktree removal, and recovers on subsequent retry", async () => {
    let seatRemoved = false;
    const SEAT = "C:\\Projects\\Meridian-claude";
    const git = vi.fn(async (args: string[]) => {
      if (args[0] === "status") return { stdout: "", stderr: "", exitCode: 0 };
      if (args[0] === "rev-list") return { stdout: "0", stderr: "", exitCode: 0 };
      if (args[0] === "symbolic-ref") return { stdout: "origin/main", stderr: "", exitCode: 0 };
      if (args[0] === "rev-parse" && args[3] === "main") return { stdout: "abc", stderr: "", exitCode: 0 };
      if (args[0] === "rev-parse" && args.includes("--abbrev-ref")) {
        return { stdout: "slot/claude", stderr: "", exitCode: 0 };
      }
      if (args[0] === "worktree" && args[1] === "remove") {
        seatRemoved = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (args[0] === "worktree" && args[1] === "list") {
        return {
          stdout: seatRemoved ? "" : `worktree ${SEAT}\n`,
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const setupDeps = {
      ...makeDeps().setupDeps,
      fs: {
        exists: async () => !seatRemoved,
        readFile: async () => "",
        writeFile: async () => {},
        unlink: async () => {},
      },
      git,
    };

    let rmwCount = 0;
    const originalRmw = writer.rmw.bind(writer);
    writer.rmw = vi.fn(async (mutate) => {
      rmwCount++;
      // Call 1: fence retiring
      // Call 2: read snapshot
      // Call 3: remove worker row -> inject failure here
      if (rmwCount === 3) {
        throw new Error("injected disk failure during removeWorkerRow");
      }
      return originalRmw(mutate);
    }) as any;

    // First attempt: worktree removal succeeds, but row deletion write fails
    const res1 = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq(
        "POST",
        JSON.stringify({ projectFolder: "C:\\Projects\\Meridian", workerId: "meridian-claude" }),
      ),
      res1 as any,
      makeRoute("POST", "/projects/workers/remove"),
      makeDeps({ setupDeps }),
    );

    expect(res1.status).toBe(500);
    const body1 = res1.jsonBody as {
      ok: boolean;
      error: { code: string; message: string; folder?: string };
    };
    expect(body1.ok).toBe(false);
    expect(body1.error.code).toBe("worker_row_remove_failed");
    expect(body1.error.message).toContain("injected disk failure during removeWorkerRow");

    // The worktree was removed
    expect(seatRemoved).toBe(true);

    // The registry row still exists and has retiring: true (safe partial state)
    const midState = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
    const midWorker = midState[0]!.workers.find((w) => w.id === "meridian-claude");
    expect(midWorker).toBeDefined();
    expect(midWorker?.retiring).toBe(true);

    // Second attempt: retry now that write succeeds
    const res2 = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq(
        "POST",
        JSON.stringify({ projectFolder: "C:\\Projects\\Meridian", workerId: "meridian-claude" }),
      ),
      res2 as any,
      makeRoute("POST", "/projects/workers/remove"),
      makeDeps({ setupDeps }),
    );

    expect(res2.status).toBe(200);
    const body2 = res2.jsonBody as { ok: boolean; result: { folderDeleted: boolean } };
    expect(body2.ok).toBe(true);
    expect(body2.result.folderDeleted).toBe(true);

    // Registry row is now cleanly removed
    const finalState = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
    expect(finalState[0]!.workers.find((w) => w.id === "meridian-claude")).toBeUndefined();
  });
});

describe("POST /projects/seat-eligibility", () => {
  async function saveSeats(seats: unknown[]) {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("POST", JSON.stringify({ projectFolder: SAMPLE_PROJECTS[0]!.folder, seats })),
      res as any,
      makeRoute("POST", "/projects/seat-eligibility"),
      makeDeps(),
    );
    return res;
  }

  it("stores independent reviewer and standby fields in canonical order and exposes them on GET /projects", async () => {
    const project = SAMPLE_PROJECTS[0]!;
    await writeFile(registryPath, JSON.stringify([{
      ...project,
      workers: [
        ...project.workers,
        { id: "meridian-w5", number: 5, label: "Worker 5", folder: "C:\\Projects\\Meridian-w5" },
        { id: "meridian-w6", number: 6, label: "Worker 6", folder: "C:\\Projects\\Meridian-w6" },
      ],
      seat_eligibility: [{ id: "meridian-w6", reviewOnly: true }],
    }]));

    const expected = [
      { id: "meridian-w6" },
      { id: "meridian-w5", standby: true },
      { id: "meridian-codex", reviewer: "backup" },
      { id: "meridian-claude", reviewer: "primary", standby: true },
    ];
    const res = await saveSeats([expected[3], expected[0], expected[2], expected[1]]);
    expect(res.status).toBe(200);
    expect((res.jsonBody as ProjectEntry[])[0]?.seat_eligibility).toEqual(expected);
    const stored = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
    expect(stored[0]?.seat_eligibility).toEqual(expected);

    const projects = createProjects({ options: { registryPath }, requireAuth: () => true } as unknown as FeatureContext);
    const get = new FakeRes();
    const url = new URL("http://127.0.0.1/projects");
    expect(await projects.handle(makeFakeReq("GET"), get as any, { method: "GET", path: url.pathname, url })).toBe(true);
    expect(get.status).toBe(200);
    expect((get.jsonBody as ProjectEntry[])[0]?.seat_eligibility).toEqual(expected);
  });

  it.each([true, "reviewer", "", 1, {}])("rejects invalid reviewer value %j", async (reviewer) => {
    const res = await saveSeats([{ id: "meridian-codex", reviewer }]);
    expect(res.status).toBe(400);
    expect(res.jsonBody).toMatchObject({ error: expect.stringContaining("reviewer") });
  });

  it.each(["primary", "backup"])("rejects two explicit %s assignments without writing", async (reviewer) => {
    const before = await readFile(registryPath, "utf8");
    const res = await saveSeats([
      { id: "meridian-codex", reviewer }, { id: "meridian-claude", reviewer },
    ]);
    expect(res.status).toBe(400);
    expect(await readFile(registryPath, "utf8")).toBe(before);
  });

  it("rejects assigning both roles to the same seat", async () => {
    const res = await saveSeats([
      { id: "meridian-codex", reviewer: "primary" }, { id: "meridian-codex", reviewer: "backup" },
    ]);
    expect(res.status).toBe(400);
  });

  it("preserves omitted roles for old clients, lets explicit assignments win, and clears with null", async () => {
    const seed = await saveSeats([
      { id: "meridian-codex", reviewer: "primary" }, { id: "meridian-claude", reviewer: "backup" },
    ]);
    expect(seed.status).toBe(200);
    const oldClient = await saveSeats([
      { id: "meridian-codex", standby: true }, { id: "meridian-claude", standby: false },
    ]);
    expect(oldClient.status).toBe(200);
    expect((oldClient.jsonBody as ProjectEntry[])[0]?.seat_eligibility).toEqual([
      { id: "meridian-claude", reviewer: "backup" },
      { id: "meridian-codex", standby: true, reviewer: "primary" },
    ]);
    const reassign = await saveSeats([
      { id: "meridian-codex" }, { id: "meridian-claude", reviewer: "primary" },
    ]);
    expect(reassign.status).toBe(200);
    expect((reassign.jsonBody as ProjectEntry[])[0]?.seat_eligibility).toEqual([
      { id: "meridian-codex" }, { id: "meridian-claude", reviewer: "primary" },
    ]);
    const clear = await saveSeats([
      { id: "meridian-claude", reviewer: null, standby: true }, { id: "meridian-codex" },
    ]);
    expect(clear.status).toBe(200);
    expect((clear.jsonBody as ProjectEntry[])[0]?.seat_eligibility).toEqual([
      { id: "meridian-claude", standby: true }, { id: "meridian-codex" },
    ]);
  });

  it("rejects unknown fields with 400", async () => {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("POST", JSON.stringify({ projectFolder: "x", seats: [], extra: true })),
      res as any,
      makeRoute("POST", "/projects/seat-eligibility"),
      makeDeps(),
    );
    expect(res.status).toBe(400);
    const body = res.jsonBody as { error: string };
    expect(body.error).toContain("unsupported");
  });

  it("rejects unknown fields in seat objects", async () => {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("POST", JSON.stringify({ projectFolder: "x", seats: [{ id: "a", extra: true }] })),
      res as any,
      makeRoute("POST", "/projects/seat-eligibility"),
      makeDeps(),
    );
    expect(res.status).toBe(400);
  });

  it("returns 400 for missing projectFolder", async () => {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("POST", JSON.stringify({ seats: [] })),
      res as any,
      makeRoute("POST", "/projects/seat-eligibility"),
      makeDeps(),
    );
    expect(res.status).toBe(400);
  });

  it("returns 400 for non-array seats", async () => {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("POST", JSON.stringify({ projectFolder: "x", seats: "not-array" })),
      res as any,
      makeRoute("POST", "/projects/seat-eligibility"),
      makeDeps(),
    );
    expect(res.status).toBe(400);
  });

  it("returns 404 for unknown project", async () => {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("POST", JSON.stringify({ projectFolder: "C:\\Nonexistent", seats: [] })),
      res as any,
      makeRoute("POST", "/projects/seat-eligibility"),
      makeDeps(),
    );
    expect(res.status).toBe(404);
  });

  it("updates seat eligibility and returns the full project list", async () => {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq("POST", JSON.stringify({
        projectFolder: "C:\\Projects\\Meridian",
        seats: [{ id: "meridian-codex", standby: true }, { id: "meridian-claude" }],
      })),
      res as any,
      makeRoute("POST", "/projects/seat-eligibility"),
      makeDeps(),
    );
    expect(res.status).toBe(200);
    const body = res.jsonBody as ProjectEntry[];
    expect(Array.isArray(body)).toBe(true);
    const project = body.find((p) => p.key === "meridian");
    expect(project).toBeDefined();
    expect(project!.seat_eligibility).toEqual([
      { id: "meridian-codex", standby: true },
      { id: "meridian-claude" },
    ]);
  });

  it("accepts a generic seat id and persists standby", async () => {
    const seeded: ProjectEntry[] = [
      {
        ...SAMPLE_PROJECTS[0]!,
        workers: [
          ...SAMPLE_PROJECTS[0]!.workers,
          {
            id: "meridian-w5",
            harness: "",
            folder: "C:\\Projects\\Meridian-w5",
            label: "Worker 5 (was Meridian W5)",
            number: 5,
            provenance: "ui",
          },
        ],
        seat_eligibility: [
          { id: "meridian-codex" },
          { id: "meridian-claude" },
          { id: "meridian-w5" },
        ],
      },
    ];
    await writeFile(registryPath, JSON.stringify(seeded, null, 2), "utf8");
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq(
        "POST",
        JSON.stringify({
          projectFolder: "C:\\Projects\\Meridian",
          seats: [
            { id: "meridian-codex", standby: false },
            { id: "meridian-claude", standby: false },
            { id: "meridian-w5", standby: true },
          ],
        }),
      ),
      res as any,
      makeRoute("POST", "/projects/seat-eligibility"),
      makeDeps(),
    );
    expect(res.status).toBe(200);
    const body = res.jsonBody as ProjectEntry[];
    const project = body.find((p) => p.key === "meridian");
    expect(project?.workers.find((w) => w.id === "meridian-w5")?.harness).toBeUndefined();
    expect(project?.seat_eligibility).toEqual([
      { id: "meridian-codex" },
      { id: "meridian-claude" },
      { id: "meridian-w5", standby: true },
    ]);
  });

  it("returns 400 for an unknown seat id", async () => {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq(
        "POST",
        JSON.stringify({
          projectFolder: "C:\\Projects\\Meridian",
          seats: [{ id: "meridian-nope", standby: true }],
        }),
      ),
      res as any,
      makeRoute("POST", "/projects/seat-eligibility"),
      makeDeps(),
    );
    expect(res.status).toBe(400);
    const body = res.jsonBody as { error: string };
    expect(body.error).toContain("meridian-nope");
  });

  it("returns 400 for an unknown seat field, including the retired reviewOnly flag", async () => {
    for (const seats of [
      [{ id: "meridian-codex", standby: false, bogus: 1 }],
      [{ id: "meridian-codex", reviewOnly: true }],
    ]) {
      const res = new FakeRes();
      await handleRegistryRoute(
        makeFakeReq(
          "POST",
          JSON.stringify({ projectFolder: "C:\\Projects\\Meridian", seats }),
        ),
        res as any,
        makeRoute("POST", "/projects/seat-eligibility"),
        makeDeps(),
      );
      expect(res.status).toBe(400);
    }
  });
});

const baseRegistryDeps = makeDeps;

describe("POST /projects/workers/prepare", () => {
  function makeDeps(overrides: Partial<RegistryRouteDeps> = {}): RegistryRouteDeps {
    return baseRegistryDeps({
      loadProfiles: async () => ({ revision: 1, defaultFleet: [], profiles: [{
        id: "codex", label: "Codex", harness: "codex", model: "gpt-5.6-sol",
        effort: "high", accountRef: null, fallbackProfileId: null, rank: 1,
        standby: false, capabilities: ["code"], limits: {},
      }] }),
      ...overrides,
    });
  }
  it("rejects unknown fields with 400", async () => {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq(
        "POST",
        JSON.stringify({
          projectFolder: "C:\\Projects\\Meridian",
          seatId: "meridian-codex",
          profileId: "codex",
          extra: true,
        }),
      ),
      res as any,
      makeRoute("POST", "/projects/workers/prepare"),
      makeDeps(),
    );
    expect(res.status).toBe(400);
    expect((res.jsonBody as { error: string }).error).toContain("unsupported");
  });

  it("returns 404 for an unknown seat", async () => {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq(
        "POST",
        JSON.stringify({
          projectFolder: "C:\\Projects\\Meridian",
          seatId: "no-such-seat",
          profileId: "codex",
        }),
      ),
      res as any,
      makeRoute("POST", "/projects/workers/prepare"),
      makeDeps(),
    );
    expect(res.status).toBe(404);
  });

  it("writes lastProfileId and returns the prepare report", async () => {
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq(
        "POST",
        JSON.stringify({
          projectFolder: "C:\\Projects\\Meridian",
          seatId: "meridian-codex",
          profileId: "codex",
        }),
      ),
      res as any,
      makeRoute("POST", "/projects/workers/prepare"),
      makeDeps(),
    );
    expect(res.status).toBe(200);
    const body = res.jsonBody as { ok: boolean; report: { copied: unknown[] } };
    expect(body.ok).toBe(true);
    expect(body.report).toBeDefined();
    const raw = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
    expect(raw[0]!.workers.find((w) => w.id === "meridian-codex")).toMatchObject({
      lastProfileId: "codex", harness: "codex", model: "gpt-5.6-sol",
    });
  });

  /* ---------------------------------------------------------------- *
   * 86akm8tcg — a provider-model seat must keep its model.
   *
   * The incident: the maintainer added an OpenCode seat on a Nous Portal Nemotron
   * model. No profile carries that model (2026-09-16: catalog models never
   * become profiles), so the add flow seeded with the generic OpenCode profile
   * — and prepare wrote THAT profile's model, `llama.cpp/qwen3.8-27b`, over
   * the seat. A seat then ran on local Qwen while every provenance
   * record said Nemotron.
   * ---------------------------------------------------------------- */
  describe("86akm8tcg: an explicit seat model survives prepare", () => {
    const NOUS_MODEL = "nous/nvidia/nemotron-3-ultra-550b-a55b";
    const OPENROUTER_MODEL = "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free";
    const ZEN_MODEL = "opencode/muse-spark-1.3-contributor-free";

    const OPENCODE_PROFILE: Profile = {
      id: "opencode",
      label: "Local Qwen 3.8",
      harness: "opencode",
      model: "llama.cpp/qwen3.8-27b",
      effort: null,
      accountRef: null,
      fallbackProfileId: null,
      rank: 5,
      standby: false,
      capabilities: ["code"],
      limits: {},
    };
    const ZEN_PROFILE: Profile = {
      ...OPENCODE_PROFILE,
      id: "muse-spark-1-3-contributor-free",
      label: "Muse Spark 1.3 Free",
      model: ZEN_MODEL,
      rank: 6,
    };
    const CLAUDE_PROFILE: Profile = {
      ...OPENCODE_PROFILE,
      id: "claude",
      label: "Claude",
      harness: "claude",
      model: "opus[1m]",
      rank: 2,
    };

    async function seatWith(
      fields: Record<string, unknown>,
    ): Promise<void> {
      const list: ProjectEntry[] = [
        {
          ...SAMPLE_PROJECTS[0]!,
          workers: [
            {
              id: "meridian-w9",
              folder: "C:\\Projects\\Meridian\\w9",
              label: "Worker 9",
              ...fields,
            } as ProjectEntry["workers"][number],
          ],
          seat_eligibility: [{ id: "meridian-w9" }],
        },
      ];
      await writeFile(registryPath, JSON.stringify(list, null, 2), "utf8");
    }

    function prepareDeps(): RegistryRouteDeps {
      return baseRegistryDeps({
        loadProfiles: async () => ({
          revision: 1,
          defaultFleet: [],
          profiles: [OPENCODE_PROFILE, ZEN_PROFILE, CLAUDE_PROFILE],
        }),
      });
    }

    async function prepare(
      body: Record<string, unknown>,
      deps: RegistryRouteDeps = prepareDeps(),
    ): Promise<FakeRes> {
      const res = new FakeRes();
      await handleRegistryRoute(
        makeFakeReq("POST", JSON.stringify(body)),
        res as any,
        makeRoute("POST", "/projects/workers/prepare"),
        deps,
      );
      return res;
    }

    async function seatRow(): Promise<Record<string, unknown>> {
      const raw = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
      return raw[0]!.workers.find((w) => w.id === "meridian-w9") as unknown as Record<
        string,
        unknown
      >;
    }

    it.each([
      ["a Nous Portal model", NOUS_MODEL],
      ["an OpenRouter model", OPENROUTER_MODEL],
      ["an OpenCode Zen model with no profile", "opencode/nemotron-3.5-lightning-free"],
    ])("keeps %s the seat was created with, and still records the seed profile", async (_name, model) => {
      await seatWith({ harness: "opencode", model });
      const res = await prepare({
        projectFolder: "C:\\Projects\\Meridian",
        seatId: "meridian-w9",
        profileId: "opencode",
      });
      expect(res.status).toBe(200);
      // The model is the seat's. lastProfileId still records WHICH profile
      // seeded the environment, and the harness is still written.
      expect(await seatRow()).toMatchObject({
        harness: "opencode",
        model,
        lastProfileId: "opencode",
      });
    });

    it("Zen control: a seat whose model DOES have a profile is unchanged by this fix", async () => {
      await seatWith({ harness: "opencode", model: ZEN_MODEL });
      const res = await prepare({
        projectFolder: "C:\\Projects\\Meridian",
        seatId: "meridian-w9",
        profileId: "muse-spark-1-3-contributor-free",
      });
      expect(res.status).toBe(200);
      expect(await seatRow()).toMatchObject({
        harness: "opencode",
        model: ZEN_MODEL,
        lastProfileId: "muse-spark-1-3-contributor-free",
      });
    });

    it("still seeds the profile's model onto a seat that has none", async () => {
      await seatWith({ harness: "opencode" });
      await prepare({
        projectFolder: "C:\\Projects\\Meridian",
        seatId: "meridian-w9",
        profileId: "opencode",
      });
      expect(await seatRow()).toMatchObject({
        harness: "opencode",
        model: "llama.cpp/qwen3.8-27b",
        lastProfileId: "opencode",
      });
    });

    it("takes the profile's model when prepare moves the seat to another harness", async () => {
      // The old model belongs to the harness the seat is leaving; keeping it
      // would leave a claude seat holding a nous/ model.
      await seatWith({ harness: "opencode", model: NOUS_MODEL });
      await prepare({
        projectFolder: "C:\\Projects\\Meridian",
        seatId: "meridian-w9",
        profileId: "claude",
      });
      expect(await seatRow()).toMatchObject({
        harness: "claude",
        model: "opus[1m]",
        lastProfileId: "claude",
      });
    });

    it("adoptProfileModel re-points a seat at the profile's identity (roster Set profile)", async () => {
      await seatWith({ harness: "opencode", model: NOUS_MODEL });
      await prepare({
        projectFolder: "C:\\Projects\\Meridian",
        seatId: "meridian-w9",
        profileId: "muse-spark-1-3-contributor-free",
        adoptProfileModel: true,
      });
      expect(await seatRow()).toMatchObject({
        harness: "opencode",
        model: ZEN_MODEL,
        lastProfileId: "muse-spark-1-3-contributor-free",
      });
    });

    it("rejects a non-boolean adoptProfileModel with 400", async () => {
      await seatWith({ harness: "opencode", model: NOUS_MODEL });
      const res = await prepare({
        projectFolder: "C:\\Projects\\Meridian",
        seatId: "meridian-w9",
        profileId: "opencode",
        adoptProfileModel: "yes",
      });
      expect(res.status).toBe(400);
      expect((res.jsonBody as { error: string }).error).toContain("adoptProfileModel");
      expect(await seatRow()).not.toHaveProperty("lastProfileId");
    });
  });

  /* ---------------------------------------------------------------- *
   * 86aknm385 — prepare never re-persists a stale Grok 4.6 seat model.
   *
   * Worker 10's persisted row carries lastProfileId grok plus model
   * grok-4.6. Re-preparing it on the grok profile must write grok-4.7,
   * whether the seat keeps its own model or takes the profile's.
   * ---------------------------------------------------------------- */
  describe("86aknm385: prepare migrates a stale Grok 4.6 seat to 4.7", () => {
    const GROK_PROFILE: Profile = {
      id: "grok",
      label: "Grok",
      harness: "grok",
      model: "grok-4.7",
      effort: "high",
      accountRef: null,
      fallbackProfileId: null,
      rank: 2,
      standby: false,
      capabilities: ["code"],
      limits: {},
    };

    async function grokSeatWith(
      fields: Record<string, unknown>,
    ): Promise<void> {
      const list: ProjectEntry[] = [
        {
          ...SAMPLE_PROJECTS[0]!,
          workers: [
            {
              id: "meridian-w10",
              folder: "C:\\Projects\\Meridian\\w10",
              label: "Worker 10",
              ...fields,
            } as ProjectEntry["workers"][number],
          ],
          seat_eligibility: [{ id: "meridian-w10" }],
        },
      ];
      await writeFile(registryPath, JSON.stringify(list, null, 2), "utf8");
    }

    function grokPrepareDeps(): RegistryRouteDeps {
      return baseRegistryDeps({
        loadProfiles: async () => ({
          revision: 1,
          defaultFleet: [],
          profiles: [GROK_PROFILE],
        }),
      });
    }

    async function grokSeatRow(): Promise<Record<string, unknown>> {
      const raw = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
      return raw[0]!.workers.find((w) => w.id === "meridian-w10") as unknown as Record<
        string,
        unknown
      >;
    }

    it("a stale grok seat that keeps its own model is persisted as grok-4.7", async () => {
      await grokSeatWith({ harness: "grok", model: "grok-4.6" });
      const res = new FakeRes();
      await handleRegistryRoute(
        makeFakeReq(
          "POST",
          JSON.stringify({
            projectFolder: "C:\\Projects\\Meridian",
            seatId: "meridian-w10",
            profileId: "grok",
          }),
        ),
        res as any,
        makeRoute("POST", "/projects/workers/prepare"),
        grokPrepareDeps(),
      );
      expect(res.status).toBe(200);
      expect(await grokSeatRow()).toMatchObject({
        harness: "grok",
        model: "grok-4.7",
        lastProfileId: "grok",
      });
    });

    /* S0-G (UI-6): prepare normalises every harness through the shared legacy table. */
    it("a codex seat keeping a retired 900K id is persisted with the current id", async () => {
      await grokSeatWith({ harness: "codex", model: "gpt-5.6-terra-900k" });
      const res = new FakeRes();
      await handleRegistryRoute(
        makeFakeReq(
          "POST",
          JSON.stringify({
            projectFolder: "C:\\Projects\\Meridian",
            seatId: "meridian-w10",
            profileId: "codex",
          }),
        ),
        res as any,
        makeRoute("POST", "/projects/workers/prepare"),
        baseRegistryDeps({
          loadProfiles: async () => ({
            revision: 1,
            defaultFleet: [],
            profiles: [{ ...GROK_PROFILE, id: "codex", label: "Codex", harness: "codex", model: "gpt-6.2-sol" }],
          }),
        }),
      );
      expect(res.status).toBe(200);
      expect(await grokSeatRow()).toMatchObject({
        harness: "codex",
        model: "gpt-5.6-sol-900k",
        lastProfileId: "codex",
      });
    });

    it("a stale generic slot seat seeded by grok is persisted as grok-4.7", async () => {
      await grokSeatWith({ model: "grok-4.6" });
      const res = new FakeRes();
      await handleRegistryRoute(
        makeFakeReq(
          "POST",
          JSON.stringify({
            projectFolder: "C:\\Projects\\Meridian",
            seatId: "meridian-w10",
            profileId: "grok",
          }),
        ),
        res as any,
        makeRoute("POST", "/projects/workers/prepare"),
        grokPrepareDeps(),
      );
      expect(res.status).toBe(200);
      expect(await grokSeatRow()).toMatchObject({
        harness: "grok",
        model: "grok-4.7",
        lastProfileId: "grok",
      });
    });
  });

  it("returns seat-prepare-failed when prepareSeat fails", async () => {
    const deps = makeDeps({
      setupDeps: {
        ...makeDeps().setupDeps,
        fs: {
          exists: async (p: string) => String(p).endsWith(".seatinclude"),
          readFile: async () => {
            throw new Error("unreadable");
          },
          writeFile: async () => {},
          unlink: async () => {},
        },
      },
    });
    const res = new FakeRes();
    await handleRegistryRoute(
      makeFakeReq(
        "POST",
        JSON.stringify({
          projectFolder: "C:\\Projects\\Meridian",
          seatId: "meridian-codex",
          profileId: "codex",
        }),
      ),
      res as any,
      makeRoute("POST", "/projects/workers/prepare"),
      deps,
    );
    expect(res.status).toBe(409);
    const body = res.jsonBody as { ok: boolean; error: { code: string } };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("seat-prepare-failed");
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

  it("returns false for POST /projects (not a worker route)", async () => {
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
