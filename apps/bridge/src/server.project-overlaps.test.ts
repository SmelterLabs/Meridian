import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import http, { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { git, initRepository, prepareLinkedFixture } from "./tests/test-repositories.js";
import { prepareRepositoryTemplate, removeTestDirectory, runFixtureGit, SLOW_FIXTURE_TIMEOUT_MS } from "./tests/workspace-fixtures.js";

import { createAccountBindingRegistry } from "./account-auth.js";
import { AccountStore, DurableAccountManager } from "./account-store.js";
import { ModelsCatalog } from "./models-catalog.js";
import { ProfilesStore } from "./profiles.js";
import { UsageRosterService } from "./usage/roster.js";
import {
  createBridgeServer,
  encodeProjectOverlapsHttp,
  PROJECT_OVERLAPS_HTTP_RESPONSE_MAX_BYTES,
  type BridgeServer,
  type BridgeServerOptions,
} from "./server.js";
import type {
  ProjectOverlapsGit,
  ProjectOverlapsGitLimits,
  ProjectOverlapsGitOutcome,
  ProjectOverlapsResponse,
} from "./project-overlaps.js";

const TOKEN = "overlaps-test-token-abcdef123456";
const auth = { authorization: `Bearer ${TOKEN}` };
const PROJECT = "C:\\dev\\demo";
const OTHER = "C:\\dev\\other";
const seatFolder = (n: number) => `${PROJECT}\\w${n}`;
const DEMO_COMMON = "C:/dev/demo/.git";
const OTHER_COMMON = "C:/dev/other/.git";
const BASE_SHA = "a".repeat(40);
const headSha = (n: number) => String(n).repeat(40).slice(0, 40);
const STDERR_SENTINEL = "SENTINEL-STDERR-LEAK-9f3c";
const HOME_SENTINEL = "C:\\Users\\dev\\dev\\demo";

const ok = (stdout: string, stderr = ""): ProjectOverlapsGitOutcome => ({ stdout, stderr, exitCode: 0 });
const fail = (stderr = ""): ProjectOverlapsGitOutcome => ({ stdout: "", stderr, exitCode: 1 });

type Call = { args: string[]; cwd: string };

function worker(n: number, folder = seatFolder(n)) {
  return { id: `demo-w${n}`, folder, label: `Worker ${n}` };
}

function rows(workers: unknown[] = [worker(1), worker(2)]) {
  return [
    { key: "demo", name: "Demo", folder: PROJECT, workers },
    { key: "other", name: "Other", folder: OTHER, workers: [{ id: "other-w1", folder: `${OTHER}\\w1`, label: "Other 1" }] },
  ];
}

/** Scripted read-only git for route tests: per-folder status, fixed project facts, hang/delay/abort hooks. */
function scriptGit(
  status: Record<string, string>,
  hooks: {
    onCall?: (args: string[], cwd: string, limits: ProjectOverlapsGitLimits) => void;
    wrapStatus?: (
      args: string[],
      cwd: string,
      limits: ProjectOverlapsGitLimits,
      next: () => Promise<ProjectOverlapsGitOutcome>,
    ) => Promise<ProjectOverlapsGitOutcome>;
    remoteHead?: string;
    statusStderr?: string;
    missingStderr?: string;
  } = {},
): { git: ProjectOverlapsGit; calls: Call[] } {
  const calls: Call[] = [];
  const git: ProjectOverlapsGit = async (fullArgs, cwd, limits) => {
    const args = fullArgs.slice(3);
    calls.push({ args, cwd });
    hooks.onCall?.(args, cwd, limits);
    const command = args.join(" ");
    if (command === "rev-parse --path-format=absolute --git-common-dir") {
      return cwd.startsWith(OTHER) ? ok(`${OTHER_COMMON}\n`) : ok(`${DEMO_COMMON}\n`);
    }
    if (command === "config --type=bool --get core.ignorecase") return fail();
    if (command === "symbolic-ref --quiet --short refs/remotes/origin/HEAD") {
      return hooks.remoteHead === undefined ? fail() : ok(`${hooks.remoteHead}\n`);
    }
    if (command === "rev-parse --verify --quiet main^{commit}") return ok(`${BASE_SHA}\n`);
    if (command.startsWith("rev-parse --verify --quiet ") && command.endsWith("^{commit}")) return fail();
    if (command === "symbolic-ref --quiet --short HEAD") return ok(`slot/${cwd.slice(-2)}\n`);
    if (command === "rev-parse --verify --quiet HEAD") return ok(`${headSha(Number(cwd.slice(-1)))}\n`);
    if (command === "status --porcelain=v1 --untracked-files=all -z") {
      const run = async (): Promise<ProjectOverlapsGitOutcome> => {
        const out = status[cwd];
        if (out === undefined) return fail(hooks.missingStderr ?? "fatal: not a git repository");
        return ok(out, hooks.statusStderr ?? "");
      };
      return hooks.wrapStatus ? hooks.wrapStatus(args, cwd, limits, run) : run();
    }
    return fail(`unexpected ${command}`);
  };
  return { git, calls };
}

function gitAvailable(): boolean {
  try {
    return runFixtureGit(["--version"]).status === 0;
  } catch {
    return false;
  }
}

const hasGit = gitAvailable();
const itRealGit = hasGit ? it : it.skip;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("GET /project-overlaps route integration", () => {
  let root: string;
  let fakeRuntime: { server: Server; port: number };
  const bridges: BridgeServer[] = [];

  async function startFakeRuntime(): Promise<{ server: Server; port: number }> {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ service: "meridian-runtime" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { server, port: (server.address() as AddressInfo).port };
  }

  async function startBridge(overrides: Partial<BridgeServerOptions> = {}): Promise<string> {
    const appDataDir = join(root, `app-${bridges.length}`);
    await mkdir(appDataDir, { recursive: true });
    await writeFile(join(appDataDir, "profiles.json"), JSON.stringify({ revision: 1, defaultFleet: [], profiles: [] }), "utf8");
    const homes = join(root, "homes");
    await mkdir(join(homes, ".claude-work"), { recursive: true });
    const accountBindings = createAccountBindingRegistry(
      [{ accountId: "claude_work", home: join(homes, ".claude-work") }],
      { allowlistedRoots: [homes] },
    );
    const bridge = createBridgeServer({
      config: { host: "127.0.0.1", port: 0, appDataDir, tokenFile: join(appDataDir, "daemon-token"), maxBodyBytes: 64 * 1024 },
      token: TOKEN,
      accountManager: new DurableAccountManager(new AccountStore(appDataDir)),
      accountBindings,
      profilesStore: new ProfilesStore(appDataDir, { log: () => {} }),
      usageRoster: new UsageRosterService({ bindings: accountBindings, fetch: async () => new Response("{}", { status: 500 }) }),
      modelsCatalog: new ModelsCatalog(appDataDir, {
        listOpencodeModels: async () => [],
        fetchJson: async () => ({ data: [] }),
        readNousKey: async () => undefined,
      }),
      uiDir: join(root, "ui"),
      termhostOrigin: `http://127.0.0.1:${fakeRuntime.port}`,
      log: () => {},
      ...overrides,
    });
    bridges.push(bridge);
    await new Promise<void>((resolve) => bridge.server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(bridge.server.address() as AddressInfo).port}`;
  }

  async function writeRegistry(value: unknown): Promise<string> {
    const path = join(root, `projects-${Math.random().toString(36).slice(2)}.json`);
    await writeFile(path, JSON.stringify(value), "utf8");
    return path;
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "meridian-overlaps-int-"));
    await mkdir(join(root, "ui"), { recursive: true });
    fakeRuntime = await startFakeRuntime();
  }, SLOW_FIXTURE_TIMEOUT_MS);

  afterEach(async () => {
    for (const bridge of bridges.splice(0)) await bridge.close();
    fakeRuntime.server.closeAllConnections();
    await new Promise<void>((resolve) => fakeRuntime.server.close(() => resolve()));
    await removeTestDirectory(root);
  }, SLOW_FIXTURE_TIMEOUT_MS);

  it("requires Bearer [REDACTED] performs no git or registry work without it", async () => {
    const { git, calls } = scriptGit({});
    // A missing registry proves no registry read happened either: still 401, never 503.
    const base = await startBridge({ registryPath: join(root, "missing.json"), projectOverlapsGit: git });
    for (const headers of [undefined, { authorization: "Bearer wrong" }]) {
      const res = headers ? await fetch(`${base}/project-overlaps?project=demo`, { headers }) : await fetch(`${base}/project-overlaps?project=demo`);
      expect(res.status).toBe(401);
    }
    expect(calls).toEqual([]);
  });

  it("rejects non-GET methods with 405, Allow GET, and no git calls", async () => {
    const { git, calls } = scriptGit({});
    const base = await startBridge({ registryPath: join(root, "missing.json"), projectOverlapsGit: git });
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const res = await fetch(`${base}/project-overlaps?project=demo`, { method, headers: auth });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET");
    }
    expect(calls).toEqual([]);
  });

  it("rejects malformed, duplicate, and extra queries with 400 and no git calls", async () => {
    const { git, calls } = scriptGit({});
    const base = await startBridge({ registryPath: await writeRegistry(rows()), projectOverlapsGit: git });
    const bad = [
      "/project-overlaps",
      "/project-overlaps?project=",
      "/project-overlaps?project=demo&project=demo",
      "/project-overlaps?project=demo&extra=1",
      "/project-overlaps?folder=C%3A%5Cevil",
    ];
    for (const target of bad) {
      const res = await fetch(`${base}${target}`, { headers: auth });
      expect(res.status, target).toBe(400);
      expect((await res.json()) as { code: string }).toMatchObject({ code: "project_overlaps_invalid_request" });
    }
    expect(calls).toEqual([]);
  });

  it("returns 404 for an unknown project and 503 when the registry is unavailable", async () => {
    const { git } = scriptGit({});
    const base = await startBridge({ registryPath: await writeRegistry(rows()), projectOverlapsGit: git });
    const unknown = await fetch(`${base}/project-overlaps?project=ghost`, { headers: auth });
    expect(unknown.status).toBe(404);
    expect((await unknown.json()) as { code: string }).toMatchObject({ code: "project_overlaps_unknown_project" });

    const missing = await startBridge({ registryPath: join(root, "missing.json"), projectOverlapsGit: git });
    const unavailable = await fetch(`${missing}/project-overlaps?project=demo`, { headers: auth });
    expect(unavailable.status).toBe(503);
    expect((await unavailable.json()) as { code: string }).toMatchObject({ code: "project_overlaps_registry_unavailable" });
  });

  it("returns a complete result without leaking folders, tokens, or stderr", async () => {
    const logs: string[] = [];
    const status = {
      [seatFolder(1)]: " M src/shared.ts\0 M only-one.ts\0",
      [seatFolder(2)]: "M  src/shared.ts\0?? src/new.ts\0",
    };
    const { git, calls } = scriptGit(status, { statusStderr: STDERR_SENTINEL });
    const registry = await writeRegistry([
      { key: "demo", name: "Demo", folder: HOME_SENTINEL, workers: [worker(1), worker(2)] },
      { key: "other", name: "Other", folder: OTHER, workers: [{ id: "other-w1", folder: `${OTHER}\\w1`, label: "Other 1" }] },
    ]);
    const base = await startBridge({ registryPath: registry, projectOverlapsGit: git, log: (message) => logs.push(message) });
    const res = await fetch(`${base}/project-overlaps?project=demo`, { headers: auth });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ProjectOverlapsResponse;
    expect(body.schema).toBe("meridian-project-overlaps/v1");
    expect(body.scope).toBe("worktree-vs-head");
    expect(body.overlaps).toEqual([{ path: "src/shared.ts", seats: ["demo-w1", "demo-w2"], renamed: false }]);
    expect(body.seats.map((seat) => seat.state)).toEqual(["scanned", "scanned"]);
    expect(body.coverage).toMatchObject({ registeredSeats: 2, scannedSeats: 2, omittedSeats: 0, partial: false });
    const text = JSON.stringify(body);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("dev");
    expect(text).not.toContain(STDERR_SENTINEL);
    expect(text).not.toContain("\\\\");
    expect(logs.join("\n")).not.toContain(STDERR_SENTINEL);
    expect(logs.join("\n")).not.toContain(TOKEN);
    // Only this project's folders were visited; the other row was never touched.
    const visited = new Set(calls.map((call) => call.cwd));
    for (const cwd of visited) {
      expect([HOME_SENTINEL, seatFolder(1), seatFolder(2)].includes(cwd)).toBe(true);
    }
    expect(calls.length).toBeGreaterThan(0);
  });

  it("returns partial when a seat cannot be read, still without stderr leaks", async () => {
    const status = { [seatFolder(1)]: " M src/shared.ts\0" };
    const { git } = scriptGit(status, { missingStderr: `fatal: ${STDERR_SENTINEL}` });
    const base = await startBridge({ registryPath: await writeRegistry(rows()), projectOverlapsGit: git });
    const res = await fetch(`${base}/project-overlaps?project=demo`, { headers: auth });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ProjectOverlapsResponse;
    expect(body.coverage.partial).toBe(true);
    expect(body.seats.map((seat) => seat.state)).toEqual(["scanned", "failed"]);
    expect(JSON.stringify(body)).not.toContain(STDERR_SENTINEL);
  });

  it("returns an empty result for a project with no workers", async () => {
    const { git } = scriptGit({});
    const registry = await writeRegistry([{ key: "demo", name: "Demo", folder: PROJECT, workers: [] }]);
    const base = await startBridge({ registryPath: registry, projectOverlapsGit: git });
    const res = await fetch(`${base}/project-overlaps?project=demo`, { headers: auth });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ProjectOverlapsResponse;
    expect(body.overlaps).toEqual([]);
    expect(body.seats).toEqual([]);
    expect(body.coverage).toMatchObject({ registeredSeats: 0, scannedSeats: 0, omittedSeats: 0, partial: false });
  });

  it("maps an overlong base ref to a bounded 503 without the value", async () => {
    const { git } = scriptGit({}, { remoteHead: "r".repeat(257) });
    const base = await startBridge({ registryPath: await writeRegistry(rows()), projectOverlapsGit: git });
    const res = await fetch(`${base}/project-overlaps?project=demo`, { headers: auth });
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(text.length).toBeLessThan(500);
    expect(JSON.parse(text)).toEqual({ error: "Project overlap output exceeded its bound.", code: "project_overlaps_output_limit" });
    expect(text).not.toContain("rrr");
  });

  it("admits one scan and answers a concurrent request 429 without queueing", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    const status = { [seatFolder(1)]: "", [seatFolder(2)]: "" };
    const { git } = scriptGit(status, {
      wrapStatus: async (_args, _cwd, _limits, next) => {
        enteredResolve();
        await gate;
        return next();
      },
    });
    const base = await startBridge({ registryPath: await writeRegistry(rows()), projectOverlapsGit: git });
    const first = fetch(`${base}/project-overlaps?project=demo`, { headers: auth });
    await entered;
    // The second request must be refused while the first still runs, not queued behind it.
    const busy = (await Promise.race([
      fetch(`${base}/project-overlaps?project=demo`, { headers: auth }),
      sleep(2000).then((): Response | "TIMEOUT" => "TIMEOUT"),
    ])) as Response | "TIMEOUT";
    expect(busy).not.toBe("TIMEOUT");
    expect((busy as Response).status).toBe(429);
    expect(((await (busy as Response).json()) as { code: string }).code).toBe("project_overlaps_busy");
    release();
    expect((await first).status).toBe(200);
    const third = await fetch(`${base}/project-overlaps?project=demo`, { headers: auth });
    expect(third.status).toBe(200);
  });

  it("aborts the scan on client disconnect with no further commands and a freed slot", async () => {
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let released = false;
    const settlers: Array<() => void> = [];
    const abortSeen = signal();
    const status = { [seatFolder(1)]: "", [seatFolder(2)]: "" };
    const { git, calls } = scriptGit(status, {
      wrapStatus: (_args, _cwd, limits) => new Promise<ProjectOverlapsGitOutcome>((resolve) => {
        enteredResolve();
        if (released || limits.signal.aborted) {
          resolve(fail("settled"));
          return;
        }
        const settle = (aborted: boolean): void => {
          if (aborted) abortSeen.resolve();
          resolve(fail("settled"));
        };
        limits.signal.addEventListener("abort", () => settle(true), { once: true });
        settlers.push(() => settle(false));
      }),
    });
    const base = await startBridge({ registryPath: await writeRegistry(rows()), projectOverlapsGit: git });
    const outcome = await new Promise<string>((resolve) => {
      const req = http.get(`${base}/project-overlaps?project=demo`, { headers: auth }, (res) => {
        res.resume();
        res.on("aborted", () => resolve("aborted"));
        res.on("error", () => resolve("error"));
        res.on("close", () => resolve("closed"));
      });
      req.on("error", () => resolve("error"));
      req.on("close", () => resolve("closed"));
      void entered.then(() => req.destroy());
      setTimeout(() => resolve("timeout"), 10_000).unref?.();
    });
    expect(["aborted", "error", "closed"]).toContain(outcome);
    await abortSeen.promise;
    const frozen = calls.length;
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect(calls.length).toBe(frozen);
    // The slot is freed once the aborted scan settles; a later scan is admitted.
    released = true;
    for (const settle of settlers.splice(0)) settle();
    let statusCode = 0;
    for (let turn = 0; turn < 40 && statusCode !== 200; turn += 1) {
      const retry = await fetch(`${base}/project-overlaps?project=demo`, { headers: auth });
      statusCode = retry.status;
      await retry.text().catch(() => "");
      if (statusCode === 429) await sleep(50);
    }
    expect(statusCode).toBe(200);
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
  });

  it("keeps the slot while an aborted runner stays unsettled, then reopens on settlement", async () => {
    // Abort notification and runner settlement are separate events: the
    // runner below acknowledges abort immediately but settles only when the
    // fixture releases it. Admission must stay closed until settlement.
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const abortSeen = signal();
    const runnerSettled = signal();
    let settled = false;
    const status = { [seatFolder(1)]: "", [seatFolder(2)]: "" };
    // Only the first scan's two status calls hang; later scans pass through,
    // so a prematurely released slot shows up as a wrong 200 instead of a hang.
    let hangRemaining = 2;
    const { git, calls } = scriptGit(status, {
      wrapStatus: (_args, _cwd, limits, next) => {
        enteredResolve();
        if (hangRemaining <= 0) return next();
        hangRemaining -= 1;
        return new Promise<ProjectOverlapsGitOutcome>((resolve) => {
          limits.signal.addEventListener("abort", abortSeen.resolve, { once: true });
          void gate.then(() => {
            settled = true;
            resolve(fail("released"));
            runnerSettled.resolve();
          });
        });
      },
    });
    const base = await startBridge({ registryPath: await writeRegistry(rows()), projectOverlapsGit: git });
    const controller = new AbortController();
    const first = fetch(`${base}/project-overlaps?project=demo`, { headers: auth, signal: controller.signal });
    await entered;
    const busy = await fetch(`${base}/project-overlaps?project=demo`, { headers: auth });
    expect(busy.status).toBe(429);
    controller.abort();
    await first.then(
      () => {},
      () => {},
    );
    await abortSeen.promise;
    const atAbort = calls.length;
    // Still unsettled: the slot must stay closed and no new command may start.
    const draining = await fetch(`${base}/project-overlaps?project=demo`, { headers: auth });
    expect(draining.status).toBe(429);
    expect(((await draining.json()) as { code: string }).code).toBe("project_overlaps_busy");
    expect(settled).toBe(false);
    expect(calls.length).toBe(atAbort);
    release();
    await runnerSettled.promise;
    expect(settled).toBe(true);
    let statusCode = 0;
    for (let turn = 0; turn < 40 && statusCode !== 200; turn += 1) {
      const retry = await fetch(`${base}/project-overlaps?project=demo`, { headers: auth });
      statusCode = retry.status;
      await retry.text().catch(() => "");
      if (statusCode === 429) await sleep(50);
    }
    expect(statusCode).toBe(200);
  });

  it("does not cancel a normally completing slow GET", async () => {
    const status = {
      [seatFolder(1)]: " M src/shared.ts\0",
      [seatFolder(2)]: " M src/shared.ts\0",
    };
    const entered = signal();
    const finish = signal();
    const { git } = scriptGit(status, {
      wrapStatus: async (_args, _cwd, _limits, next) => {
        entered.resolve();
        await finish.promise;
        return next();
      },
    });
    const base = await startBridge({ registryPath: await writeRegistry(rows()), projectOverlapsGit: git });
    const pending = fetch(`${base}/project-overlaps?project=demo`, { headers: auth });
    try {
      await entered.promise;
      expect((await fetch(`${base}/health`)).status).toBe(200);
    } finally {
      finish.resolve();
    }
    const res = await pending;
    expect(res.status).toBe(200);
    const body = (await res.json()) as ProjectOverlapsResponse;
    expect(body.coverage.partial).toBe(false);
    expect(body.overlaps).toEqual([{ path: "src/shared.ts", seats: ["demo-w1", "demo-w2"], renamed: false }]);
  });

  it("stays responsive on health and projects while a scan hangs", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    const status = { [seatFolder(1)]: "", [seatFolder(2)]: "" };
    const { git } = scriptGit(status, {
      wrapStatus: async (_args, _cwd, _limits, next) => {
        enteredResolve();
        await gate;
        return next();
      },
    });
    const registry = await writeRegistry(rows());
    const base = await startBridge({ registryPath: registry, projectOverlapsGit: git });
    const hanging = fetch(`${base}/project-overlaps?project=demo`, { headers: auth });
    await entered;
    const healthStart = Date.now();
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    expect(Date.now() - healthStart).toBeLessThan(1000);
    const projectsStart = Date.now();
    const projects = await fetch(`${base}/projects`, { headers: auth });
    expect(projects.status).toBe(200);
    expect(Date.now() - projectsStart).toBeLessThan(1000);
    release();
    expect((await hanging).status).toBe(200);
  });

  let template: string | undefined;
  let copyRepository: (folder: string) => Promise<void>;
  beforeAll(async () => {
    if (!hasGit) return;
    template = await prepareRepositoryTemplate("meridian-overlaps-template-", async (folder) => {
      const repo = join(folder, "repo");
      await initRepository(repo, "main", join(folder, "no-hooks"));
      await writeFile(join(repo, "tracked.txt"), "base\n", "utf8");
      git(repo, "add", ".");
      git(repo, "commit", "-m", "base");
      copyRepository = await prepareLinkedFixture(folder, "repo", ["w1", "w2"]);
    });
  }, SLOW_FIXTURE_TIMEOUT_MS);
  afterAll(async () => {
    if (template) await removeTestDirectory(template);
  }, SLOW_FIXTURE_TIMEOUT_MS);

  itRealGit("uses the production bounded runner by default against real git", async () => {
    await copyRepository(root);
    const repo = join(root, "repo");
    const w1 = join(root, "w1");
    const w2 = join(root, "w2");
    await writeFile(join(w1, "tracked.txt"), "w1\n", "utf8");
    await writeFile(join(w2, "tracked.txt"), "w2\n", "utf8");
    const registry = await writeRegistry([
      {
        key: "real",
        name: "Real",
        folder: repo,
        workers: [
          { id: "real-w1", folder: w1, label: "Worker 1" },
          { id: "real-w2", folder: w2, label: "Worker 2" },
        ],
      },
    ]);
    const base = await startBridge({ registryPath: registry });
    const res = await fetch(`${base}/project-overlaps?project=real`, { headers: auth });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ProjectOverlapsResponse;
    expect(body.coverage).toMatchObject({ registeredSeats: 2, scannedSeats: 2, partial: false });
    expect(body.overlaps).toEqual([{ path: "tracked.txt", seats: ["real-w1", "real-w2"], renamed: false }]);
    const text = JSON.stringify(body);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(root);
  }, SLOW_FIXTURE_TIMEOUT_MS);

  it("keeps the largest ASCII response under the fixed ceiling", async () => {
    // Largest legitimate ASCII shape: 32 seats, 300 shared paths at the
    // 1,024-char cap, 128-char seat ids. Measured near ~1.6 MB against the
    // 8 MB ceiling (heavily escaped non-ASCII content can legitimately exceed it).
    const seatIds = Array.from({ length: 32 }, (_, i) => `demo-w${String(i + 1).padStart(2, "0")}-`.padEnd(128, "s"));
    const workers = seatIds.map((id, i) => ({ id, folder: join(PROJECT, `seat-${i + 1}`), label: id }));
    const paths = Array.from({ length: 300 }, (_, i) => `shared/${String(i).padStart(3, "0")}-`.padEnd(1024, "p"));
    const out = paths.map((path) => ` M ${path}\0`).join("");
    const status: Record<string, string> = {};
    for (const seat of workers) status[seat.folder] = out;
    const { git } = scriptGit(status);
    const registry = await writeRegistry([{ key: "demo", name: "Demo", folder: PROJECT, workers }]);
    const base = await startBridge({ registryPath: registry, projectOverlapsGit: git });
    const res = await fetch(`${base}/project-overlaps?project=demo`, { headers: auth });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ProjectOverlapsResponse;
    expect(body.overlaps).toHaveLength(300);
    expect(body.seats).toHaveLength(32);
    const bytes = Buffer.byteLength(JSON.stringify(body), "utf8");
    expect(bytes).toBeGreaterThan(1024 * 1024);
    expect(bytes).toBeLessThan(PROJECT_OVERLAPS_HTTP_RESPONSE_MAX_BYTES);
  });

  it("returns an honest bounded error when a response exceeds the fixed ceiling", async () => {
    const big = {
      schema: "meridian-project-overlaps/v1",
      projectKey: "demo",
      generatedAt: "2026-10-10T12:00:00.000Z",
      scope: "worktree-vs-head",
      overlaps: [{ path: "x".repeat(9 * 1024 * 1024), seats: [], renamed: false }],
      seats: [],
      coverage: { registeredSeats: 0, scannedSeats: 0, omittedSeats: 0, partial: true, notes: [] },
    } as unknown as ProjectOverlapsResponse;
    const over = encodeProjectOverlapsHttp({ status: 200, body: big });
    expect(over.status).toBe(503);
    expect(JSON.parse(over.payload)).toEqual({
      error: "Project overlap response exceeded its size bound.",
      code: "project_overlaps_output_limit",
    });
    expect(over.payload.length).toBeLessThan(500);

    const small = { error: "Unknown project.", code: "project_overlaps_unknown_project" };
    const pass = encodeProjectOverlapsHttp({ status: 404, body: small });
    expect(pass.status).toBe(404);
    expect(JSON.parse(pass.payload)).toEqual(small);
  });
});
