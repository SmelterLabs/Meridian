import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeTestDirectory, SLOW_FIXTURE_TIMEOUT_MS } from "./tests/workspace-fixtures.js";

import { createAccountBindingRegistry } from "./account-auth.js";
import { AccountStore, DurableAccountManager } from "./account-store.js";
import { DIAGNOSTICS_SCHEMA, type DiagnosticsResponse } from "./diagnostics.js";
import { SERVICE_VERSION } from "./config.js";
import { ModelsCatalog } from "./models-catalog.js";
import { ProfilesStore } from "./profiles.js";
import {
  createBridgeServer,
  probeTcpPort,
  type BridgeServer,
  type BridgeServerOptions,
} from "./server.js";
import { UsageRosterService } from "./usage/roster.js";

const TOKEN = "insights-routes-token-0123456789";
const auth = { authorization: `Bearer ${TOKEN}` };

const SCRATCH = (() => {
  const hermes = join(process.env.LOCALAPPDATA ?? tmpdir(), "hermes", "cache", "scratch");
  return existsSync(hermes) ? hermes : tmpdir();
})();

interface FakeRuntime {
  server: Server;
  port: number;
}

async function startFakeRuntime(health: () => { status: number; body: unknown }): Promise<FakeRuntime> {
  const server = createServer((req, res) => {
    req.resume();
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

describe("diagnostic routes", () => {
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
    expect(reasons).toMatch(/freshness: activity refresh/);
    // Not tracked by the Bridge: counted as unknown, never zero-filled.
    expect(diag.lifecycle.replayResyncCount).toBeNull();
    expect(diag.lifecycle.lastError).toMatchObject({ state: "unknown" });
    expect(reasons).toMatch(/lifecycle: replay resyncs/);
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
