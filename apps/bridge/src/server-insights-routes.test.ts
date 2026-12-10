import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { git, initRepository, prepareLinkedFixture } from "./tests/test-repositories.js";
import { prepareRepositoryTemplate, removeTestDirectory, runFixtureGit, SLOW_FIXTURE_TIMEOUT_MS } from "./tests/workspace-fixtures.js";

import { createAccountBindingRegistry } from "./account-auth.js";
import { AccountStore, DurableAccountManager } from "./account-store.js";
import { DIAGNOSTICS_SCHEMA, type DiagnosticsResponse } from "./diagnostics.js";
import { SERVICE_VERSION } from "./config.js";
import { ModelsCatalog } from "./models-catalog.js";
import { ProfilesStore } from "./profiles.js";
import { SEAT_CHANGES_SCHEMA, SeatChangesError, type SeatChangesDeps } from "./seat-changes.js";
import {
  createBridgeServer,
  probeTcpPort,
  seatChangesErrorResponse,
  type BridgeServer,
  type BridgeServerOptions,
} from "./server.js";
import { UsageRosterService } from "./usage/roster.js";

/**
 * GET /seat-changes and GET /diagnostics (slice F-W): the integration routes
 * for the F-A and F-D modules. Every Runtime/Git dependency is injected or a
 * local fake; nothing here reaches a live service.
 */

const TOKEN = "insights-routes-token-0123456789";
const PM_TOKEN = "insights-distinct-pm-token-0123456789";
const auth = { authorization: `Bearer ${TOKEN}` };

const SCRATCH = (() => {
  const hermes = join(process.env.LOCALAPPDATA ?? tmpdir(), "hermes", "cache", "scratch");
  return existsSync(hermes) ? hermes : tmpdir();
})();

type Git = SeatChangesDeps["git"];

interface FakeRuntime {
  server: Server;
  port: number;
}

/** A Runtime stand-in: one live session, and a /health of the caller's choosing. */
async function startFakeRuntime(health: () => { status: number; body: unknown }): Promise<FakeRuntime> {
  const server = createServer((req, res) => {
    req.resume();
    if (req.url?.startsWith("/pty/list_sessions")) {
      const payload = JSON.stringify([{ id: "live-1" }]);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(payload);
      return;
    }
    if (req.url?.startsWith("/health")) {
      const { status, body } = health();
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as AddressInfo).port };
}

describe("insights integration routes", () => {
  let root: string;
  let runtime: FakeRuntime;
  let runtimeHealth: { status: number; body: unknown };
  const bridges: BridgeServer[] = [];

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
      pmToken: PM_TOKEN,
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
      termhostOrigin: `http://127.0.0.1:${runtime.port}`,
      log: () => {},
      ...overrides,
    });
    bridges.push(bridge);
    await new Promise<void>((resolve) => bridge.server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(bridge.server.address() as AddressInfo).port}`;
  }

  async function writeRegistry(rows: unknown): Promise<string> {
    const path = join(root, `projects-${Math.random().toString(36).slice(2)}.json`);
    await writeFile(path, typeof rows === "string" ? rows : JSON.stringify(rows), "utf8");
    return path;
  }

  beforeEach(async () => {
    root = await mkdtemp(join(SCRATCH, "meridian-insights-routes-"));
    await mkdir(join(root, "ui"), { recursive: true });
    runtimeHealth = { status: 200, body: { service: "meridian-runtime", version: "0.1.0", buildSha: "unstamped", buildDate: null, dirty: null } };
    runtime = await startFakeRuntime(() => runtimeHealth);
  }, SLOW_FIXTURE_TIMEOUT_MS);

  afterEach(async () => {
    for (const bridge of bridges.splice(0)) await bridge.close();
    runtime.server.closeAllConnections();
    await new Promise<void>((resolve) => runtime.server.close(() => resolve()));
    await removeTestDirectory(root);
  }, SLOW_FIXTURE_TIMEOUT_MS);

  // ── GET /seat-changes ──────────────────────────────────────────────────

  const PROJECT = "C:\\dev\\insights-project";
  const SEAT = "C:\\dev\\insights-project-w3";
  const registryRows = [{ name: "Insights", folder: PROJECT, workers: [{ id: "insights-w3", folder: SEAT, label: "Worker 3" }] }];

  it("requires the bearer token and the GET method", async () => {
    const base = await startBridge({ registryPath: await writeRegistry(registryRows), seatChangesGit: async () => ({ stdout: "", stderr: "", exitCode: 1 }) });
    expect((await fetch(`${base}/seat-changes?folder=${encodeURIComponent(SEAT)}`)).status).toBe(401);
    expect((await fetch(`${base}/seat-changes?folder=x`, { method: "POST", headers: auth })).status).toBe(405);
  });

  it("refuses missing, repeated or unexpected query parameters before any git work", async () => {
    const calls: string[][] = [];
    const git: Git = async (args) => {
      calls.push(args);
      return { stdout: "", stderr: "", exitCode: 1 };
    };
    const base = await startBridge({ registryPath: await writeRegistry(registryRows), seatChangesGit: git });
    const seat = encodeURIComponent(SEAT);
    for (const query of ["", "folder=", `folder=${seat}&folder=${seat}`, `folder=${seat}&base=main`, `folder=${seat}&path=a&path=b`]) {
      const res = await fetch(`${base}/seat-changes?${query}`, { headers: auth });
      expect(res.status, query).toBe(400);
      const body = (await res.json()) as { error: unknown; code: unknown };
      expect(typeof body.error, query).toBe("string");
      expect(body.code, query).toBe("seat_changes_bad_request");
    }
    expect(calls).toEqual([]);
  });

  it("maps the module's typed failures to bounded JSON errors", async () => {
    const calls: Array<{ args: string[]; cwd: string }> = [];
    const git: Git = async (args, cwd) => {
      calls.push({ args, cwd });
      return { stdout: "", stderr: "fatal: no base", exitCode: 1 };
    };
    const base = await startBridge({ registryPath: await writeRegistry(registryRows), seatChangesGit: git });
    const get = async (query: string) => {
      const res = await fetch(`${base}/seat-changes?${query}`, { headers: auth });
      return { status: res.status, body: (await res.json()) as { error: string; code: string } };
    };

    const unknown = await get(`folder=${encodeURIComponent("C:\\dev\\not-registered")}`);
    expect(unknown).toMatchObject({ status: 404, body: { code: "seat_changes_unknown_folder" } });

    const badPath = await get(`folder=${encodeURIComponent(SEAT)}&path=${encodeURIComponent("../escape.txt")}`);
    expect(badPath).toMatchObject({ status: 400, body: { code: "seat_changes_bad_path" } });

    const noBase = await get(`folder=${encodeURIComponent(SEAT)}`);
    expect(noBase).toMatchObject({ status: 409, body: { code: "seat_changes_base_unavailable" } });
    // Git only ever saw argument arrays and registry-owned folders, never caller strings.
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(Array.isArray(call.args)).toBe(true);
      expect([PROJECT, SEAT]).toContain(call.cwd);
    }

    const corrupt = await startBridge({ registryPath: await writeRegistry("{not json"), seatChangesGit: git });
    const unavailable = await fetch(`${corrupt}/seat-changes?folder=${encodeURIComponent(SEAT)}`, { headers: auth });
    expect(unavailable.status).toBe(503);
    expect(((await unavailable.json()) as { code: string }).code).toBe("seat_changes_registry_unavailable");
  });

  it("reports itself unavailable when no git runner is configured", async () => {
    const base = await startBridge({ registryPath: await writeRegistry(registryRows) });
    const res = await fetch(`${base}/seat-changes?folder=${encodeURIComponent(SEAT)}`, { headers: auth });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { code: string }).code).toBe("seat_changes_unavailable");
  });

  it("bounds error status and text for every module error code", () => {
    const long = "x".repeat(5_000);
    const table = {
      seat_changes_unknown_folder: 404,
      seat_changes_bad_path: 400,
      seat_changes_base_unavailable: 409,
      seat_changes_no_head: 409,
      seat_changes_git_failed: 500,
      seat_changes_registry_unavailable: 503,
    } as const;
    for (const [code, status] of Object.entries(table)) {
      const answer = seatChangesErrorResponse(new SeatChangesError(code as keyof typeof table, long));
      expect(answer.status, code).toBe(status);
      expect(answer.body.code).toBe(code);
      expect(String(answer.body.error).length).toBeLessThanOrEqual(500);
    }
    const unexpected = seatChangesErrorResponse(new Error(`secret ${long}`));
    expect(unexpected).toEqual({ status: 500, body: { error: "Seat changes failed.", code: "seat_changes_failed" } });
  });

  const gitAvailable = runFixtureGit(["--version"]).status === 0;
  let template: string | undefined;
  let copyRepository: (folder: string) => Promise<void>;
  beforeAll(async () => {
    if (!gitAvailable) return;
    template = await prepareRepositoryTemplate("meridian-insights-template-", async (folder) => {
      const repo = join(folder, "repo");
      await initRepository(repo, "main", join(folder, "no-hooks"));
      await writeFile(join(repo, "a.txt"), "one\n", "utf8");
      git(repo, "add", ".");
      git(repo, "commit", "-m", "base");
      copyRepository = await prepareLinkedFixture(folder, "repo", ["w9"]);
    });
  }, SLOW_FIXTURE_TIMEOUT_MS);
  afterAll(async () => {
    if (template) await removeTestDirectory(template);
  }, SLOW_FIXTURE_TIMEOUT_MS);

  (gitAvailable ? it : it.skip)("serves a real seat overview and one bounded file diff", async () => {
    await copyRepository(root);
    const repo = join(root, "repo");
    const seat = join(root, "w9");
    await writeFile(join(seat, "a.txt"), "one\ntwo\n", "utf8");
    const realGit: Git = async (args, cwd) => {
      const result = runFixtureGit(args, cwd);
      return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", exitCode: result.status ?? 1 };
    };
    const base = await startBridge({
      registryPath: await writeRegistry([{ name: "Fixture", folder: repo, workers: [{ id: "fixture-w9", folder: seat, label: "W9" }] }]),
      seatChangesGit: realGit,
    });
    const overview = await fetch(`${base}/seat-changes?folder=${encodeURIComponent(seat)}`, { headers: auth });
    expect(overview.status).toBe(200);
    const body = (await overview.json()) as { schema: string; branch: string; files: Array<{ path: string }>; file: unknown };
    expect(body.schema).toBe(SEAT_CHANGES_SCHEMA);
    expect(body.branch).toBe("slot/w9");
    expect(body.files.map((file) => file.path)).toEqual(["a.txt"]);
    expect(body.file).toBeNull();
    const diff = await fetch(`${base}/seat-changes?folder=${encodeURIComponent(seat)}&path=a.txt`, { headers: auth });
    const diffBody = (await diff.json()) as { file: { path: string; diff: string } };
    expect(diffBody.file.path).toBe("a.txt");
    expect(diffBody.file.diff).toContain("+two");
  }, SLOW_FIXTURE_TIMEOUT_MS);

  // ── GET /diagnostics ───────────────────────────────────────────────────

  it("requires the bearer token and the GET method", async () => {
    const base = await startBridge();
    expect((await fetch(`${base}/diagnostics`)).status).toBe(401);
    expect((await fetch(`${base}/diagnostics`, { method: "POST", headers: auth })).status).toBe(405);
  });

  it("assembles real sources and reports everything else as unknown", async () => {
    runtimeHealth = {
      status: 200,
      body: { service: "meridian-runtime", version: "0.1.0", buildSha: "9d33e6c0123456789abcdef0123456789abcdef0", buildDate: "2026-10-04T10:00:00Z", dirty: false },
    };
    const base = await startBridge({ diagnosticsProbeRuntimeWs: async () => ({ state: "ok", detail: "connected" }) });
    const res = await fetch(`${base}/diagnostics`, { headers: auth });
    expect(res.status).toBe(200);
    const diag = (await res.json()) as DiagnosticsResponse;
    expect(diag.schema).toBe(DIAGNOSTICS_SCHEMA);
    expect(diag.health.bridgeHttp.state).toBe("ok");
    expect(diag.health.runtimeHttp.state).toBe("ok");
    expect(diag.health.runtimeWs.state).toBe("ok");
    expect(diag.build.runtime).toMatchObject({ version: "0.1.0", sha: "9d33e6c0123456789abcdef0123456789abcdef0", dirty: false, source: "stamped" });
    // The Bridge under test is a source run: its stamp reads unstamped, never a guess.
    expect(diag.build.bridge.version).toBe(SERVICE_VERSION);
    expect(diag.build.bridge.sha).toBeNull();
    expect(diag.build.bridge.source).toBe("unstamped");
    // The UI stamp lives in the browser bundle; the Bridge says so.
    expect(diag.build.ui.source).toBe("unstamped");
    const reasons = diag.unsupported.map((entry) => `${entry.source}: ${entry.reason}`).join("\n");
    expect(reasons).toMatch(/build\.ui: .*browser bundle/);
    // No activity reported yet: freshness is unknown with a reason.
    expect(diag.freshness).toEqual({ lastActivityRefreshAt: null, state: "unknown" });
    expect(reasons).toMatch(/freshness: no worker activity/);
    // Not tracked by the Bridge: counted as unknown, never zero-filled.
    expect(diag.lifecycle.replayResyncCount).toBeNull();
    expect(diag.lifecycle.lastError).toMatchObject({ state: "unknown" });
    expect(reasons).toMatch(/lifecycle: replay resyncs/);
  });

  it("reads activity freshness from the Bridge's own activity store", async () => {
    const base = await startBridge({ diagnosticsProbeRuntimeWs: async () => ({ state: "ok", detail: null }) });
    const begun = await fetch(`${base}/worker-activity`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json", "x-meridian-pm-token": PM_TOKEN },
      body: JSON.stringify({ op: "begin", sessionId: "live-1" }),
    });
    expect(begun.status).toBe(200);
    const diag = (await (await fetch(`${base}/diagnostics`, { headers: auth })).json()) as {
      freshness: { state: string; lastActivityRefreshAt: string | null };
    };
    expect(diag.freshness.state).toBe("ok");
    expect(diag.freshness.lastActivityRefreshAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("reports an unreachable or foreign Runtime instead of a healthy one", async () => {
    runtimeHealth = { status: 200, body: { service: "something-else", version: "9" } };
    const base = await startBridge({ diagnosticsProbeRuntimeWs: async () => ({ state: "unreachable", detail: "connect ECONNREFUSED" }) });
    const diag = (await (await fetch(`${base}/diagnostics`, { headers: auth })).json()) as DiagnosticsResponse;
    expect(diag.health.runtimeHttp.state).toBe("mismatch");
    expect(diag.health.runtimeWs.state).toBe("unreachable");
    expect(diag.build.runtime.source).toBe("unstamped");

    const down = await startBridge({
      termhostOrigin: "http://127.0.0.1:9",
      diagnosticsProbeRuntimeWs: async () => ({ state: "unreachable", detail: null }),
    });
    const downDiag = (await (await fetch(`${down}/diagnostics`, { headers: auth })).json()) as DiagnosticsResponse;
    expect(downDiag.health.runtimeHttp.state).toBe("unreachable");
  });

  it("serves the sanitized export on ?export=1 and nothing else", async () => {
    const base = await startBridge({
      diagnosticsProbeRuntimeWs: async () => ({
        state: "unreachable",
        detail: "refused for C:\\Users\\dev\\secret with Bearer abcdefghijklmnop",
      }),
    });
    const res = await fetch(`${base}/diagnostics?export=1`, { headers: auth });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toMatch(/dev/i);
    expect(text).not.toContain("abcdefghijklmnop");
    const exported = JSON.parse(text) as { schema: string; health: { runtimeWs: { state: string; detail: unknown } } };
    expect(exported.schema).toBe(DIAGNOSTICS_SCHEMA);
    expect(exported.health.runtimeWs).toMatchObject({ state: "unreachable", detail: null });
    for (const query of ["export=0", "export=1&export=1", "verbose=1", "export=1&x=2"]) {
      expect((await fetch(`${base}/diagnostics?${query}`, { headers: auth })).status, query).toBe(400);
    }
  });

  it("probes the WebSocket port with a bounded TCP connect", async () => {
    const listener = createTcpServer((socket) => socket.end());
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const port = (listener.address() as AddressInfo).port;
    expect(await probeTcpPort("127.0.0.1", port, 2_000)).toMatchObject({ state: "ok" });
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    expect(await probeTcpPort("127.0.0.1", port, 2_000)).toMatchObject({ state: "unreachable" });
  });
});
