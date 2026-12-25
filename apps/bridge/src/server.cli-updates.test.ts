import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createAccountBindingRegistry } from "./account-auth.js";
import { AccountStore, DurableAccountManager } from "./account-store.js";
import { ModelsCatalog } from "./models-catalog.js";
import { ProfilesStore } from "./profiles.js";
import { createBridgeServer, type BridgeServer } from "./server.js";
import { UsageRosterService } from "./usage/roster.js";
import type { CliId, DetectedCli } from "./cli-update-providers.js";
import type { ProcessRunner } from "./bounded-spawn.js";
import { ALL_CLI_IDS } from "./cli-updates.js";

const TOKEN = "test-daemon-token-1234567890";
const AUTH_HEADER = { authorization: `Bearer ${TOKEN}`, origin: "http://127.0.0.1:8740" };

interface FakeRuntimeSession {
  id: string;
  alive: boolean;
  harness: string;
}

async function startFakeRuntime(): Promise<{
  server: Server;
  port: number;
  sessions: FakeRuntimeSession[];
  setSessions(s: FakeRuntimeSession[]): void;
  ptyStartDelayMs: number;
  ptyStartCalls: number;
  ptyStartStatus: number;
  deskEnsureDelayMs: number;
  deskEnsureCalls: number;
  deskEnsureStatus: number;
  opencodeModelsDelayMs: number;
  opencodeModelsCalls: number;
}> {
  let sessions: FakeRuntimeSession[] = [];
  let ptyStartDelayMs = 0;
  let ptyStartCalls = 0;
  let ptyStartStatus = 200;
  let deskEnsureDelayMs = 0;
  let deskEnsureCalls = 0;
  let deskEnsureStatus = 200;
  let opencodeModelsDelayMs = 0;
  let opencodeModelsCalls = 0;

  const server = createServer(async (req, res) => {
    if (req.url === "/pty/list_sessions") {
      const payload = JSON.stringify(sessions);
      res.writeHead(200, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
      });
      res.end(payload);
      return;
    }

    if (req.url === "/pty/start") {
      ptyStartCalls++;
      if (ptyStartDelayMs > 0) {
        await new Promise((r) => setTimeout(r, ptyStartDelayMs));
      }
      const payload = JSON.stringify(
        ptyStartStatus >= 200 && ptyStartStatus < 300
          ? { ok: true, session_id: "test-tile" }
          : { error: "Runtime error", code: "pty_failed" },
      );
      res.writeHead(ptyStartStatus, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
      });
      res.end(payload);
      return;
    }

    if (req.url === "/desk/ensure") {
      deskEnsureCalls++;
      if (deskEnsureDelayMs > 0) {
        await new Promise((r) => setTimeout(r, deskEnsureDelayMs));
      }
      const payload = JSON.stringify(
        deskEnsureStatus >= 200 && deskEnsureStatus < 300
          ? { ok: true, session_id: "desk-tile" }
          : { error: "Desk ensure runtime error", code: "desk_failed" },
      );
      res.writeHead(deskEnsureStatus, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
      });
      res.end(payload);
      return;
    }

    if (req.url === "/opencode/models") {
      if (req.method !== "POST" || req.headers["x-meridian-client"] !== "cockpit") {
        res.writeHead(403).end();
        return;
      }
      opencodeModelsCalls++;
      if (opencodeModelsDelayMs > 0) {
        await new Promise((r) => setTimeout(r, opencodeModelsDelayMs));
      }
      const payload = JSON.stringify({ models: ["opencode/test-model"] });
      res.writeHead(200, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
      });
      res.end(payload);
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    server,
    port,
    get sessions() {
      return sessions;
    },
    setSessions(s: FakeRuntimeSession[]) {
      sessions = s;
    },
    get ptyStartDelayMs() {
      return ptyStartDelayMs;
    },
    set ptyStartDelayMs(ms: number) {
      ptyStartDelayMs = ms;
    },
    get ptyStartCalls() {
      return ptyStartCalls;
    },
    get ptyStartStatus() {
      return ptyStartStatus;
    },
    set ptyStartStatus(status: number) {
      ptyStartStatus = status;
    },
    get deskEnsureDelayMs() {
      return deskEnsureDelayMs;
    },
    set deskEnsureDelayMs(ms: number) {
      deskEnsureDelayMs = ms;
    },
    get deskEnsureCalls() {
      return deskEnsureCalls;
    },
    get deskEnsureStatus() {
      return deskEnsureStatus;
    },
    set deskEnsureStatus(status: number) {
      deskEnsureStatus = status;
    },
    get opencodeModelsDelayMs() {
      return opencodeModelsDelayMs;
    },
    set opencodeModelsDelayMs(ms: number) {
      opencodeModelsDelayMs = ms;
    },
    get opencodeModelsCalls() {
      return opencodeModelsCalls;
    },
  };
}

describe("CLI updates HTTP routes & admission integration", () => {
  let root: string;
  let appDataDir: string;
  let uiDir: string;
  let runtime: Awaited<ReturnType<typeof startFakeRuntime>>;
  let bridge: BridgeServer;
  let base: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "cli-updates-server-test-"));
    appDataDir = join(root, "app");
    uiDir = join(root, "ui");
    await mkdir(appDataDir, { recursive: true });
    await mkdir(uiDir, { recursive: true });
    await writeFile(join(uiDir, "index.html"), "<html>cockpit</html>", "utf8");
    await writeFile(
      join(appDataDir, "profiles.json"),
      JSON.stringify({
        revision: 1,
        profiles: [
          {
            id: "claude",
            label: "Claude",
            harness: "claude",
            model: "opus",
            effort: "high",
            accountRef: null,
            fallbackProfileId: null,
            rank: 1,
            capabilities: ["code"],
            limits: {},
          },
        ],
      }),
      "utf8",
    );

    runtime = await startFakeRuntime();
  });

  afterEach(async () => {
    if (bridge) {
      await bridge.close();
    }
    if (runtime) {
      await new Promise<void>((resolve) => runtime.server.close(() => resolve()));
    }
  });

  async function initBridge(options?: {
    detectCli?: (id: CliId) => Promise<DetectedCli>;
    runner?: ProcessRunner;
    listSessions?: () => Promise<Map<string, number> | null>;
    refreshIdentities?: () => Promise<void>;
    modelsCatalog?: ModelsCatalog;
    failDiscovery?: boolean;
  }): Promise<void> {
    const config = {
      serviceName: "meridian-bridge",
      serviceVersion: "0.2.1",
      port: 0,
      host: "127.0.0.1",
      appDataDir,
      tokenFile: join(appDataDir, "daemon-token"),
      allowedOrigins: ["http://127.0.0.1:8740"],
      maxBodyBytes: 65536,
    };

    const dummyProfilesStore = new ProfilesStore(appDataDir);
    const dummyAccountStore = new AccountStore(appDataDir);
    const dummyAccountManager = new DurableAccountManager(dummyAccountStore);
    const accountBindings = createAccountBindingRegistry([], { allowlistedRoots: [root] });

    const defaultDetectCli = async (id: CliId): Promise<DetectedCli> => ({
      id,
      name: id,
      version: "1.0.0",
      installation: "C:\\bin\\" + id + ".exe",
      state: "ready",
      detail: "Ready to update",
      supported: true,
      updateCommand: {
        executable: "node.exe",
        args: ["install", id],
        cwd: "C:\\",
        env: {},
        timeoutMs: 5000,
      },
      verifyPostUpdate: async () => "1.1.0",
    });

    const runner =
      options?.runner ??
      (async () => ({
        exitCode: 0,
        signal: null,
        stdout: "ok",
        stderr: "",
        timedOut: false,
        aborted: false,
      }));

    bridge = createBridgeServer({
      config,
      token: TOKEN,
      uiDir,
      termhostOrigin: `http://127.0.0.1:${runtime.port}`,
      accountManager: dummyAccountManager,
      accountBindings,
      ...(options?.refreshIdentities ? { refreshIdentities: options.refreshIdentities } : {}),
      profilesStore: dummyProfilesStore,
      usageRoster: new UsageRosterService({
        bindings: accountBindings,
        fetch: async () => new Response("{}", { status: 500 }),
      }),
      modelsCatalog: options?.modelsCatalog ?? new ModelsCatalog(appDataDir),
      cliUpdatesDeps: {
        runner,
        fetchLatestVersion: async () => "1.1.0",
        detectCli: options?.detectCli ?? defaultDetectCli,
        detectInstalledClis: async () => {
          if (options?.failDiscovery) throw Error("fixture-private-inventory-error");
          return Promise.all(ALL_CLI_IDS.map(async (id) => {
            const { name, version, installation, state, detail, supported } = await (options?.detectCli ?? defaultDetectCli)(id);
            return { id, name, version, installation, state, detail, canUpdate: supported, previousVersion: null, activeSessions: null };
          }));
        },
        externalProcessScanner: async () => [],
        ...(options?.listSessions ? { listSessions: options.listSessions } : {}),
      },
    });

    await new Promise<void>((resolve) => bridge.server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(bridge.server.address() as AddressInfo).port}`;
  }

  it("does not expose discovery exception text on GET or refresh", async () => {
    await initBridge({ failDiscovery: true });
    for (const [path, method] of [["/cli-updates", "GET"], ["/cli-updates/refresh", "POST"]] as const) {
      const response = await fetch(`${base}${path}`, { method, headers: AUTH_HEADER,
        ...(method === "POST" ? { body: "{}" } : {}) });
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "CLI inventory unavailable.", code: "cli_updates_error" });
    }
  });

  it("requires bearer auth and allowed origin for all routes", async () => {
    await initBridge();

    // No auth
    const unauthGet = await fetch(`${base}/cli-updates`);
    expect(unauthGet.status).toBe(401);

    const unauthRefresh = await fetch(`${base}/cli-updates/refresh`, { method: "POST" });
    expect(unauthRefresh.status).toBe(401);

    const unauthRun = await fetch(`${base}/cli-updates/run`, { method: "POST" });
    expect(unauthRun.status).toBe(401);

    // Disallowed origin
    const badOrigin = await fetch(`${base}/cli-updates`, {
      headers: { authorization: `Bearer ${TOKEN}`, origin: "http://evil.com" },
    });
    expect(badOrigin.status).toBe(403);
  });

  it("rejects unsupported HTTP methods with 405 Method Not Allowed and Allow header", async () => {
    await initBridge();

    const postToGet = await fetch(`${base}/cli-updates`, {
      method: "POST",
      headers: AUTH_HEADER,
    });
    expect(postToGet.status).toBe(405);
    expect(postToGet.headers.get("allow")).toBe("GET");
    expect((await postToGet.json()).code).toBe("method_not_allowed");

    const getToRefresh = await fetch(`${base}/cli-updates/refresh`, {
      method: "GET",
      headers: AUTH_HEADER,
    });
    expect(getToRefresh.status).toBe(405);
    expect(getToRefresh.headers.get("allow")).toBe("POST");

    const getToRun = await fetch(`${base}/cli-updates/run`, {
      method: "GET",
      headers: AUTH_HEADER,
    });
    expect(getToRun.status).toBe(405);
    expect(getToRun.headers.get("allow")).toBe("POST");
  });

  it("rejects oversized, malformed, or extra-key JSON bodies", async () => {
    await initBridge();

    // Oversized > 4 KiB
    const oversized = JSON.stringify({ padding: "x".repeat(5000) });
    const resOversized = await fetch(`${base}/cli-updates/refresh`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: oversized,
    });
    expect(resOversized.status).toBe(413);

    // Malformed JSON
    const resMalformed = await fetch(`${base}/cli-updates/refresh`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: "{ not json }",
    });
    expect(resMalformed.status).toBe(400);

    // Refresh with extra keys
    const resExtraRefresh = await fetch(`${base}/cli-updates/refresh`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ extra: 1 }),
    });
    expect(resExtraRefresh.status).toBe(400);

    // Run with unknown keys / unknown CLI id / duplicates
    const resUnknownKey = await fetch(`${base}/cli-updates/run`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ extra: 1 }),
    });
    expect(resUnknownKey.status).toBe(400);

    const resUnknownId = await fetch(`${base}/cli-updates/run`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ ids: ["bogus-harness"] }),
    });
    expect(resUnknownId.status).toBe(400);

    const resDuplicate = await fetch(`${base}/cli-updates/run`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ ids: ["codex", "codex"] }),
    });
    expect(resDuplicate.status).toBe(400);
  });

  it("serves cached snapshot on GET without executing installers", async () => {
    let installerCalled = false;
    await initBridge({
      runner: async (_exe, args) => {
        if (args.includes("install") || args.includes("update")) {
          installerCalled = true;
        }
        return {
          exitCode: 0,
          signal: null,
          stdout: "1.0.0",
          stderr: "",
          timedOut: false,
          aborted: false,
        };
      },
    });

    const res = await fetch(`${base}/cli-updates`, { headers: AUTH_HEADER });
    expect(res.status).toBe(200);
    const snap = await res.json();
    expect(snap.schema).toBe("meridian-cli-updates/v1");
    expect(snap.running).toBe(false);
    expect(snap.rows).toHaveLength(6);
    expect(installerCalled).toBe(false);
  });

  it("synchronously claims 202 on POST /cli-updates/run and rejects concurrent run with 409", async () => {
    let releaseHold: () => void;
    const holdPromise = new Promise<void>((r) => {
      releaseHold = r;
    });

    await initBridge({
      runner: async () => {
        await holdPromise;
        return {
          exitCode: 0,
          signal: null,
          stdout: "ok",
          stderr: "",
          timedOut: false,
          aborted: false,
        };
      },
    });

    const runRes = await fetch(`${base}/cli-updates/run`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ ids: ["codex"] }),
    });
    expect(runRes.status).toBe(202);
    const snap = await runRes.json();
    expect(snap.running).toBe(true);
    expect(snap.jobId).toBeTruthy();

    // Concurrent run while job is running -> 409
    const secondRun = await fetch(`${base}/cli-updates/run`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(secondRun.status).toBe(409);
    expect((await secondRun.json()).code).toBe("cli_update_in_progress");

    // Concurrent refresh while job is running -> 409
    const refreshRes = await fetch(`${base}/cli-updates/refresh`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(refreshRes.status).toBe(409);
    expect((await refreshRes.json()).code).toBe("cli_update_in_progress");

    // GET /cli-updates returns the running snapshot
    const getRes = await fetch(`${base}/cli-updates`, { headers: AUTH_HEADER });
    const getSnap = await getRes.json();
    expect(getSnap.running).toBe(true);
    expect(getSnap.jobId).toBe(snap.jobId);

    // Release hold to complete background job
    releaseHold!();
    while ((await (await fetch(`${base}/cli-updates`, { headers: AUTH_HEADER })).json()).running) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const completed = await (await fetch(`${base}/cli-updates`, { headers: AUTH_HEADER })).json();
    expect(completed.running).toBe(false);
    expect(completed.rows.find((r: any) => r.id === "codex").state).toBe("updated");
  });

  it("guards against start/install race: rejects PTY starts with 503 during update and run with 409 during start", async () => {
    let releaseHold: () => void;
    const holdPromise = new Promise<void>((r) => {
      releaseHold = r;
    });

    await initBridge({
      runner: async () => {
        await holdPromise;
        return {
          exitCode: 0,
          signal: null,
          stdout: "",
          stderr: "",
          timedOut: false,
          aborted: false,
        };
      },
    });

    // 1. When update is running, new PTY start is rejected 503 cli_update_in_progress
    const runRes = await fetch(`${base}/cli-updates/run`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ ids: ["grok"] }),
    });
    expect(runRes.status).toBe(202);

    const ptyStartRes = await fetch(`${base}/pty/start`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ id: "t-race", program: "claude", cwd: "C:\\dev" }),
    });
    expect(ptyStartRes.status).toBe(503);
    const ptyError = await ptyStartRes.json();
    expect(ptyError.code).toBe("cli_update_in_progress");

    // Let the update finish
    releaseHold!();
    while ((await (await fetch(`${base}/cli-updates`, { headers: AUTH_HEADER })).json()).running) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // 2. When PTY start is in-flight, update admission rejects 409 pty_start_in_progress
    runtime.ptyStartDelayMs = 200; // delay upstream proxy response

    const inFlightPtyStartPromise = fetch(`${base}/pty/start`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ id: "t-slow", program: "claude", cwd: "C:\\dev" }),
    });

    // Give node event loop a tick to enter handlePtyStart before second request
    await new Promise((r) => setTimeout(r, 20));

    const raceRunRes = await fetch(`${base}/cli-updates/run`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ ids: ["codex"] }),
    });
    expect(raceRunRes.status).toBe(409);
    expect((await raceRunRes.json()).code).toBe("pty_start_in_progress");

    // Wait for in-flight start to complete
    const finishedPty = await inFlightPtyStartPromise;
    expect(finishedPty.status).toBe(200);

    // Now update run is admitted again
    const postStartRun = await fetch(`${base}/cli-updates/run`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ ids: ["codex"] }),
    });
    expect(postStartRun.status).toBe(202);
  });

  it("counts open tiles on any project, and says so when the Runtime cannot be asked", async () => {
    // 1. Open tile for Grok -> said on the row; its update would wait for the tile
    runtime.setSessions([
      { id: "tile-1", alive: true, harness: "grok" },
      { id: "tile-2", alive: false, harness: "claude" },
    ]);

    await initBridge();

    const snapRes = await fetch(`${base}/cli-updates`, { headers: AUTH_HEADER });
    const snap = await snapRes.json();
    const grokRow = snap.rows.find((r: any) => r.id === "grok");
    const claudeRow = snap.rows.find((r: any) => r.id === "claude");

    expect(grokRow.state).toBe("ready");
    expect(grokRow.blocker).toEqual({ kind: "tile" });
    expect(grokRow.activeSessions).toBe(1);

    expect(claudeRow.state).toBe("ready");
    expect(claudeRow.canUpdate).toBe(true);
    expect(claudeRow.activeSessions).toBe(0);

    // 2. The Runtime cannot be asked -> no row claims to know its tiles
    await bridge.close();
    await initBridge({
      listSessions: async () => null, // simulated failure
    });

    const unknownRes = await fetch(`${base}/cli-updates`, { headers: AUTH_HEADER });
    const unknownSnap = await unknownRes.json();
    for (const row of unknownSnap.rows) {
      expect(row.state).not.toBe("busy");
      expect(row.activeSessions).toBeNull();
    }
  });

  it("guards against start/install race for /opencode/models and /models/catalog", async () => {
    let releaseHold: () => void;
    const holdPromise = new Promise<void>((r) => {
      releaseHold = r;
    });

    await initBridge({
      runner: async () => {
        await holdPromise;
        return {
          exitCode: 0,
          signal: null,
          stdout: "",
          stderr: "",
          timedOut: false,
          aborted: false,
        };
      },
    });

    const retiredGet = await fetch(`${base}/opencode/models`, { headers: AUTH_HEADER });
    expect(retiredGet.status).toBe(405);
    expect(retiredGet.headers.get("allow")).toBe("POST");
    expect(runtime.opencodeModelsCalls).toBe(0);

    // 1. When update is running, /opencode/models and /models/catalog reject 503
    const runRes = await fetch(`${base}/cli-updates/run`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ ids: ["grok"] }),
    });
    expect(runRes.status).toBe(202);

    const opencodeRes = await fetch(`${base}/opencode/models`, {
      method: "POST",
      headers: AUTH_HEADER,
    });
    expect(opencodeRes.status).toBe(503);
    expect((await opencodeRes.json()).code).toBe("cli_update_in_progress");

    const catalogRes = await fetch(`${base}/models/catalog`, {
      headers: AUTH_HEADER,
    });
    expect(catalogRes.status).toBe(503);
    expect((await catalogRes.json()).code).toBe("cli_update_in_progress");

    // Complete active update job
    releaseHold!();
    while ((await (await fetch(`${base}/cli-updates`, { headers: AUTH_HEADER })).json()).running) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // 2. In-flight /opencode/models blocks update admission with 409
    runtime.opencodeModelsDelayMs = 200;
    const inFlightOpencode = fetch(`${base}/opencode/models`, {
      method: "POST",
      headers: AUTH_HEADER,
    });
    await new Promise((r) => setTimeout(r, 20));

    const raceRunOpencode = await fetch(`${base}/cli-updates/run`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ ids: ["codex"] }),
    });
    expect(raceRunOpencode.status).toBe(409);
    expect((await raceRunOpencode.json()).code).toBe("pty_start_in_progress");

    expect((await inFlightOpencode).status).toBe(200);
    runtime.opencodeModelsDelayMs = 0;

    // 4. In-flight /models/catalog blocks update admission with 409
    let releaseCatalog: () => void;
    const catalogHold = new Promise<void>((r) => {
      releaseCatalog = r;
    });
    const fakeCatalog = {
      getCatalog: async () => {
        await catalogHold;
        return { harnesses: [], fetchedAt: new Date().toISOString() };
      },
    } as unknown as ModelsCatalog;

    await bridge.close();
    await initBridge({ modelsCatalog: fakeCatalog });

    const inFlightCatalog = fetch(`${base}/models/catalog`, {
      headers: AUTH_HEADER,
    });
    await new Promise((r) => setTimeout(r, 20));

    const raceRunCatalog = await fetch(`${base}/cli-updates/run`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ ids: ["codex"] }),
    });
    expect(raceRunCatalog.status).toBe(409);
    expect((await raceRunCatalog.json()).code).toBe("pty_start_in_progress");

    releaseCatalog!();
    await inFlightCatalog;

    // Now update run is admitted again
    const admittedRun = await fetch(`${base}/cli-updates/run`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ ids: ["codex"] }),
    });
    expect(admittedRun.status).toBe(202);
  });

  it("tracks uncertain PTY start / desk ensure outcomes and blocks updates until definitive status", async () => {
    await initBridge();

    // 1. PTY start returns 502 -> ambiguous outcome sets uncertainStart block
    runtime.ptyStartStatus = 502;
    const failedStart = await fetch(`${base}/pty/start`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ id: "t-ambiguous", program: "claude" }),
    });
    expect(failedStart.status).toBe(502);

    // Update run is blocked due to ambiguous outcome
    const blockedRun = await fetch(`${base}/cli-updates/run`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ ids: ["codex"] }),
    });
    expect(blockedRun.status).toBe(409);
    const blockedBody = await blockedRun.json();
    expect(blockedBody.code).toBe("pty_start_uncertain");
    expect(blockedBody.error).toContain("Ambiguous PTY start outcome pending");

    // 2. Unrelated subsequent successful start (status 200) CANNOT clear earlier uncertain start
    runtime.ptyStartStatus = 200;
    const okStart = await fetch(`${base}/pty/start`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ id: "t-independent", program: "claude" }),
    });
    expect(okStart.status).toBe(200);

    // Update run remains rejected with 409
    const stillBlockedRun = await fetch(`${base}/cli-updates/run`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ ids: ["codex"] }),
    });
    expect(stillBlockedRun.status).toBe(409);
    expect((await stillBlockedRun.json()).code).toBe("pty_start_uncertain");

    // Later 400 bad request also cannot clear uncertain start
    const badStart = await fetch(`${base}/pty/start`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ id: "t-bad", program: "claude", profile_id: "nonexistent-profile" }),
    });
    expect(badStart.status).toBe(400);

    const post400Run = await fetch(`${base}/cli-updates/run`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ ids: ["codex"] }),
    });
    expect(post400Run.status).toBe(409);
    expect((await post400Run.json()).code).toBe("pty_start_uncertain");
  });

  it("skips refreshIdentities probe during active update and blocks update run while refreshIdentities is in-flight", async () => {
    let probeCalls = 0;
    let releaseProbe: () => void;
    let probeHoldPromise = Promise.resolve();

    const fakeRefreshIdentities = async (): Promise<void> => {
      probeCalls++;
      await probeHoldPromise;
    };

    let releaseRunner: () => void;
    const runnerHoldPromise = new Promise<void>((r) => {
      releaseRunner = r;
    });

    await initBridge({
      refreshIdentities: fakeRefreshIdentities,
      runner: async () => {
        await runnerHoldPromise;
        return {
          exitCode: 0,
          signal: null,
          stdout: "",
          stderr: "",
          timedOut: false,
          aborted: false,
        };
      },
    });

    // 1. Start update job
    const runRes = await fetch(`${base}/cli-updates/run`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ ids: ["grok"] }),
    });
    expect(runRes.status).toBe(202);

    // Call GET /accounts while update is running: must return 200 and SKIP probe
    const accountsRes = await fetch(`${base}/accounts`, { headers: AUTH_HEADER });
    expect(accountsRes.status).toBe(200);
    expect(probeCalls).toBe(0);

    // Finish update
    releaseRunner!();
    while ((await (await fetch(`${base}/cli-updates`, { headers: AUTH_HEADER })).json()).running) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // 2. In-flight refreshIdentities blocks update run with 409 pty_start_in_progress
    probeHoldPromise = new Promise<void>((r) => {
      releaseProbe = r;
    });

    const inFlightAccountsPromise = fetch(`${base}/accounts`, { headers: AUTH_HEADER });
    await new Promise((r) => setTimeout(r, 20));

    const raceRunRes = await fetch(`${base}/cli-updates/run`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ ids: ["codex"] }),
    });
    expect(raceRunRes.status).toBe(409);
    expect((await raceRunRes.json()).code).toBe("pty_start_in_progress");

    releaseProbe!();
    const okAccounts = await inFlightAccountsPromise;
    expect(okAccounts.status).toBe(200);
    expect(probeCalls).toBe(1);

    // Admitted once probe finishes
    const postProbeRun = await fetch(`${base}/cli-updates/run`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ ids: ["codex"] }),
    });
    expect(postProbeRun.status).toBe(202);
  });

  it("serves POST /cli-updates/cancel: a snapshot back, and the same guards as a run", async () => {
    await initBridge();
    const post = (body: string, headers: Record<string, string> = AUTH_HEADER) =>
      fetch(`${base}/cli-updates/cancel`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body });

    // Nothing is waiting: cancelling is harmless and answers with the rows as they are.
    const all = await post("{}");
    expect(all.status).toBe(200);
    const snapshot = await all.json();
    expect(snapshot.schema).toBe("meridian-cli-updates/v1");
    expect(snapshot.rows).toHaveLength(ALL_CLI_IDS.length);
    expect((await post(JSON.stringify({ ids: ["claude"] }))).status).toBe(200);

    expect((await post(JSON.stringify({ ids: ["not-a-cli"] }))).status).toBe(400);
    expect((await post(JSON.stringify({ ids: [], extra: 1 }))).status).toBe(400);
    expect((await post("{not json")).status).toBe(400);
    expect((await post("{}", { origin: AUTH_HEADER.origin })).status).toBe(401);
    const get = await fetch(`${base}/cli-updates/cancel`, { headers: AUTH_HEADER });
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
  });
});
