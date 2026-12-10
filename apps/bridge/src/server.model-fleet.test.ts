import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAccountBindingRegistry } from "./account-auth.js";
import { AccountStore, DurableAccountManager } from "./account-store.js";
import type { ProcessRunner } from "./bounded-spawn.js";
import type { CliId, DetectedCli } from "./cli-update-providers.js";
import type { CodexModelsLoadResult } from "./codex-models.js";
import { ModelChangesPartialWriteError } from "./model-defaults-apply.js";
import { createModelFleet, type ModelFleet } from "./model-fleet.js";
import type { ModelFleetSnapshot } from "./model-fleet-types.js";
import { createModelInventoryService } from "./model-inventory.js";
import { ModelsCatalog } from "./models-catalog.js";
import { ProfilesStore } from "./profiles.js";
import { PROJECT_REGISTRY_ERROR_CODE } from "./project-registry.js";
import { RegistryWriter, type ProjectEntry } from "./registry-writer.js";
import { createBridgeServer, type BridgeServer } from "./server.js";
import { UsageRosterService } from "./usage/roster.js";

const TOKEN = "test-daemon-token-1234567890";
const AUTH_HEADER = { authorization: `Bearer ${TOKEN}`, origin: "http://127.0.0.1:8740" };

function makeCodexResult(models: Array<{ id: string; efforts?: string[] }>): CodexModelsLoadResult {
  return {
    status: 200,
    body: {
      fetchedAt: "2026-11-18T12:00:00Z",
      models: models.map((m) => ({
        id: m.id,
        label: m.id,
        efforts: m.efforts ?? ["low", "medium", "high"],
        defaultEffort: "medium",
        visible: true,
        accounts: ["codex_personal"],
      })),
    },
  };
}

describe("Model fleet HTTP routes & CLI-update integration", () => {
  let root: string;
  let appDataDir: string;
  let uiDir: string;
  let registryPath: string;
  let runtime: Server;
  let runtimePort: number;
  let bridge: BridgeServer | null = null;
  let base: string;
  let logs: string[];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "meridian-server-model-fleet-"));
    appDataDir = join(root, "app");
    uiDir = join(root, "ui");
    registryPath = join(root, "projects.json");
    logs = [];
    await mkdir(appDataDir, { recursive: true });
    await mkdir(uiDir, { recursive: true });
    await writeFile(join(uiDir, "index.html"), "<html>cockpit</html>", "utf8");
    const projects: ProjectEntry[] = [
      {
        key: "p1",
        name: "P1",
        folder: join(root, "p1"),
        created_at: "2026-11-18T00:00:00.000Z",
        last_active_at: "2026-11-18T00:00:00.000Z",
        workers: [
          { id: "w1", label: "w1", folder: join(root, "p1", "w1"), harness: "codex", model: "gpt-6.2-sol" },
          { id: "w2", label: "w2", folder: join(root, "p1", "w2"), harness: "codex", model: "gpt-5.5" },
        ],
      },
    ];
    await writeFile(registryPath, JSON.stringify(projects, null, 2), "utf8");

    runtime = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([]));
    });
    await new Promise<void>((resolve) => runtime.listen(0, "127.0.0.1", resolve));
    runtimePort = (runtime.address() as AddressInfo).port;
  });

  afterEach(async () => {
    if (bridge) {
      await bridge.close();
      bridge = null;
    }
    await new Promise<void>((resolve) => runtime.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });

  async function initBridge(options?: {
    omitRegistry?: boolean;
    modelFleet?: ModelFleet | null;
    codexModels?: () => Promise<CodexModelsLoadResult>;
    cliRunner?: ProcessRunner;
    cliUpdateRunner?: ProcessRunner;
    detectCli?: (id: CliId) => Promise<DetectedCli>;
  }): Promise<{ fleet: ModelFleet | null }> {
    const accountBindings = createAccountBindingRegistry([], { allowlistedRoots: [root] });
    const accountManager = new DurableAccountManager(new AccountStore(appDataDir));
    const registryWriter = new RegistryWriter(registryPath);

    let fleetRef: ModelFleet | null = null;
    const profilesStore = new ProfilesStore(appDataDir, {
      inventory: () => fleetRef?.validationInventory() ?? null,
      loadRegistry: async () => ({ fleetOrder: [], seats: [] }),
      log: () => {},
    });

    const codexLoad =
      options?.codexModels ??
      (async () => makeCodexResult([{ id: "gpt-6.2-sol", efforts: ["low", "medium", "high"] }]));
    const cliRunner: ProcessRunner =
      options?.cliRunner ??
      (async (exe) => ({
        exitCode: 0,
        signal: null,
        stdout: exe.endsWith("grok.exe")
          ? "Available models:\n  * grok-4.7 (default)\n"
          : "Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n",
        stderr: "",
        timedOut: false,
        aborted: false,
      }));

    let fleet: ModelFleet | null = null;
    if (options?.modelFleet !== undefined) {
      fleet = options.modelFleet;
    } else if (!options?.omitRegistry) {
      const inventory = createModelInventoryService({
        appDataDir,
        platform: "win32",
        env: { USERPROFILE: "C:\\Users\\u", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" },
        fs: { fileExists: async () => true },
        codexModels: { load: codexLoad },
        runner: cliRunner,
      });
      fleet = createModelFleet({
        appDataDir,
        inventory,
        profilesStore,
        registryWriter,
      });
    }
    fleetRef = fleet;

    const defaultDetectCli = async (id: CliId): Promise<DetectedCli> => ({
      id,
      name: id,
      version: "1.0.0",
      installation: `C:\\bin\\${id}.exe`,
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

    bridge = createBridgeServer({
      config: {
        host: "127.0.0.1",
        port: 0,
        appDataDir,
        tokenFile: join(appDataDir, "daemon-token"),
        maxBodyBytes: 64 * 1024,
      },
      token: TOKEN,
      uiDir,
      termhostOrigin: `http://127.0.0.1:${runtimePort}`,
      accountManager,
      accountBindings,
      profilesStore,
      usageRoster: new UsageRosterService({
        bindings: accountBindings,
        fetch: async () => new Response("{}", { status: 500 }),
      }),
      modelsCatalog: new ModelsCatalog(appDataDir),
      ...(options?.omitRegistry ? {} : { registryPath }),
      modelFleet: fleet,
      log: (m) => logs.push(m),
      cliUpdatesDeps: {
        runner:
          options?.cliUpdateRunner ??
          (async () => ({
            exitCode: 0,
            signal: null,
            stdout: "ok",
            stderr: "",
            timedOut: false,
            aborted: false,
          })),
        detectCli: (options?.detectCli ?? defaultDetectCli) as any,
        externalProcessScanner: async () => [],
        listSessions: async () => new Map(),
      },
    });

    await new Promise<void>((resolve) => bridge!.server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(bridge.server.address() as AddressInfo).port}`;
    return { fleet };
  }

  it("requires bearer auth and allowed origin on all three routes", async () => {
    await initBridge();

    expect((await fetch(`${base}/models/inventory`)).status).toBe(401);
    expect((await fetch(`${base}/models/inventory/refresh`, { method: "POST" })).status).toBe(401);
    expect((await fetch(`${base}/models/defaults`, { method: "PUT" })).status).toBe(401);

    const badOrigin = await fetch(`${base}/models/inventory`, {
      headers: { authorization: `Bearer ${TOKEN}`, origin: "http://evil.example" },
    });
    expect(badOrigin.status).toBe(403);
  });

  it("rejects unsupported HTTP methods with 405 and Allow header, and answers OPTIONS preflight", async () => {
    await initBridge();

    const postInv = await fetch(`${base}/models/inventory`, { method: "POST", headers: AUTH_HEADER });
    expect(postInv.status).toBe(405);
    expect(postInv.headers.get("allow")).toBe("GET");
    expect((await postInv.json()).code).toBe("method_not_allowed");

    const getRefresh = await fetch(`${base}/models/inventory/refresh`, { method: "GET", headers: AUTH_HEADER });
    expect(getRefresh.status).toBe(405);
    expect(getRefresh.headers.get("allow")).toBe("POST");

    const postDefaults = await fetch(`${base}/models/defaults`, { method: "POST", headers: AUTH_HEADER });
    expect(postDefaults.status).toBe(405);
    expect(postDefaults.headers.get("allow")).toBe("PUT");

    const optInv = await fetch(`${base}/models/inventory`, { method: "OPTIONS", headers: AUTH_HEADER });
    expect(optInv.status).toBe(204);
    expect(optInv.headers.get("access-control-allow-methods")).toBe("GET");

    const optRefresh = await fetch(`${base}/models/inventory/refresh`, { method: "OPTIONS", headers: AUTH_HEADER });
    expect(optRefresh.headers.get("access-control-allow-methods")).toBe("POST");

    const optDefaults = await fetch(`${base}/models/defaults`, { method: "OPTIONS", headers: AUTH_HEADER });
    expect(optDefaults.headers.get("access-control-allow-methods")).toBe("PUT");
  });

  it("returns 503 when registry path is absent", async () => {
    await initBridge({ omitRegistry: true });

    for (const [path, method, body] of [
      ["/models/inventory", "GET", undefined],
      ["/models/inventory/refresh", "POST", "{}"],
      ["/models/defaults", "PUT", JSON.stringify({ harness: "codex", model: "gpt-6.2-sol", effort: "medium" })],
    ] as const) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { ...AUTH_HEADER, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body } : {}),
      });
      expect(res.status, path).toBe(503);
      expect((await res.json()).code).toBe(PROJECT_REGISTRY_ERROR_CODE);
    }
  });

  it("validates bodies strictly (4 KiB cap and 400 bad_request)", async () => {
    await initBridge();

    const oversized = JSON.stringify({ padding: "x".repeat(5000) });
    expect(
      (
        await fetch(`${base}/models/inventory/refresh`, {
          method: "POST",
          headers: { ...AUTH_HEADER, "content-type": "application/json" },
          body: oversized,
        })
      ).status,
    ).toBe(413);
    expect(
      (
        await fetch(`${base}/models/defaults`, {
          method: "PUT",
          headers: { ...AUTH_HEADER, "content-type": "application/json" },
          body: oversized,
        })
      ).status,
    ).toBe(413);

    for (const body of ["{bad", "[]", "null", JSON.stringify({ extra: 1 })]) {
      const res = await fetch(`${base}/models/inventory/refresh`, {
        method: "POST",
        headers: { ...AUTH_HEADER, "content-type": "application/json" },
        body,
      });
      expect(res.status, body).toBe(400);
      expect((await res.json()).code).toBe("bad_request");
    }

    for (const body of [
      "{bad",
      "[]",
      JSON.stringify({ harness: "codex", model: "gpt-6.2-sol" }),
      JSON.stringify({ harness: "codex", model: "gpt-6.2-sol", effort: "medium", extra: 1 }),
      JSON.stringify({ harness: "unknown", model: "x", effort: "high" }),
      JSON.stringify({ harness: "codex", model: 42, effort: "medium" }),
      JSON.stringify({ harness: "codex", model: "gpt-6.2-sol", effort: 1 }),
    ]) {
      const res = await fetch(`${base}/models/defaults`, {
        method: "PUT",
        headers: { ...AUTH_HEADER, "content-type": "application/json" },
        body,
      });
      expect(res.status, body).toBe(400);
      expect((await res.json()).code).toBe("bad_request");
    }
  });

  it("returns 409 cli_update_in_progress on refresh and setDefault while a CLI update runs", async () => {
    let releaseUpdate!: () => void;
    const updateGate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });

    await initBridge({
      cliUpdateRunner: async () => {
        await updateGate;
        return { exitCode: 0, signal: null, stdout: "ok", stderr: "", timedOut: false, aborted: false };
      },
    });

    const runRes = await fetch(`${base}/cli-updates/run`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ ids: ["grok"] }),
    });
    expect(runRes.status).toBe(202);

    const refreshRes = await fetch(`${base}/models/inventory/refresh`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: "{}",
    });
    expect(refreshRes.status).toBe(409);
    expect(await refreshRes.json()).toMatchObject({ code: "cli_update_in_progress" });

    const defaultsRes = await fetch(`${base}/models/defaults`, {
      method: "PUT",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ harness: "codex", model: "gpt-6.2-astra", effort: "high" }),
    });
    expect(defaultsRes.status).toBe(409);
    expect(await defaultsRes.json()).toMatchObject({ code: "cli_update_in_progress" });

    releaseUpdate();
    while ((await (await fetch(`${base}/cli-updates`, { headers: AUTH_HEADER })).json()).running) {
      await new Promise((r) => setTimeout(r, 10));
    }
  });

  it("serves inventory, applies supersessions on refresh, updates defaults, and maps apply/partial-write errors", async () => {
    let codexList = [{ id: "gpt-6.2-sol", efforts: ["low", "medium", "high"] }];
    await initBridge({ codexModels: async () => makeCodexResult(codexList) });

    const get0 = await fetch(`${base}/models/inventory`, { headers: AUTH_HEADER });
    expect(get0.status).toBe(200);
    const snap0 = (await get0.json()) as ModelFleetSnapshot;
    expect(snap0.refreshedAt).toBeNull();
    expect(snap0.harnesses.codex.source).toBe("static");

    const ref1 = await fetch(`${base}/models/inventory/refresh`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: "{}",
    });
    expect(ref1.status).toBe(200);
    const snap1 = (await ref1.json()) as ModelFleetSnapshot;
    expect(snap1.refreshedAt).not.toBeNull();
    expect(snap1.harnesses.codex.source).toBe("live");

    // New model arrives -> supersedes w1 from gpt-6.2-sol to gpt-6.3-sol.
    codexList = [
      { id: "gpt-6.2-sol", efforts: ["low", "medium", "high"] },
      { id: "gpt-6.3-sol", efforts: ["low", "medium", "high"] },
    ];
    const ref2 = await fetch(`${base}/models/inventory/refresh`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: "{}",
    });
    expect(ref2.status).toBe(200);
    const snap2 = (await ref2.json()) as ModelFleetSnapshot;
    expect(snap2.defaults.codex.model).toBe("gpt-6.3-sol");

    // Validation errors from commitModelChanges map to 400 with code.
    const badModel = await fetch(`${base}/models/defaults`, {
      method: "PUT",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ harness: "codex", model: "nonexistent", effort: "medium" }),
    });
    expect(badModel.status).toBe(400);
    expect((await badModel.json()).code).toBe("model_not_selectable");

    const badEffort = await fetch(`${base}/models/defaults`, {
      method: "PUT",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ harness: "codex", model: "gpt-6.3-sol", effort: "turbo" }),
    });
    expect(badEffort.status).toBe(400);
    expect((await badEffort.json()).code).toBe("effort_not_supported");

    // Valid default change moves following worker w1 and leaves w2 on gpt-5.5.
    const putOk = await fetch(`${base}/models/defaults`, {
      method: "PUT",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ harness: "codex", model: "gpt-6.2-astra", effort: "high" }),
    });
    expect(putOk.status).toBe(200);
    const snap3 = (await putOk.json()) as ModelFleetSnapshot;
    expect(snap3.defaults.codex).toEqual({ model: "gpt-6.2-astra", effort: "high" });
    const registry = JSON.parse(await readFile(registryPath, "utf8")) as ProjectEntry[];
    expect(registry[0]!.workers.map((w) => ({ id: w.id, harness: w.harness, model: w.model }))).toEqual([
      { id: "w1", harness: "codex", model: "gpt-6.2-astra" },
      { id: "w2", harness: "codex", model: "gpt-5.5" },
    ]);
  });

  it("maps ModelChangesPartialWriteError to 500 naming the registry store", async () => {
    const partialFleet: ModelFleet = {
      snapshot: async () => ({} as ModelFleetSnapshot),
      refresh: async () => ({} as ModelFleetSnapshot),
      setDefault: async () => {
        throw new ModelChangesPartialWriteError(
          "Model changes were saved to profiles, but the registry write failed; the registry store is behind the profiles store",
          new Error("disk full"),
        );
      },
      validationInventory: () => null,
    };
    await initBridge({ modelFleet: partialFleet });

    const res = await fetch(`${base}/models/defaults`, {
      method: "PUT",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ harness: "codex", model: "gpt-6.2-sol", effort: "medium" }),
    });
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string; store?: string };
    expect(body.error.toLowerCase()).toContain("registry");
  });

  it("runs one background refresh after a CLI update run finishes (any outcome) and logs failures", async () => {
    let shouldThrow = false;
    let refreshCount = 0;
    const mockFleet: ModelFleet = {
      snapshot: async () => ({} as ModelFleetSnapshot),
      refresh: async () => {
        refreshCount += 1;
        if (shouldThrow) throw new Error("boom-refresh");
        return {} as ModelFleetSnapshot;
      },
      setDefault: async () => ({} as ModelFleetSnapshot),
      validationInventory: () => null,
    };

    await initBridge({
      modelFleet: mockFleet,
      cliUpdateRunner: async () => ({
        exitCode: 1,
        signal: null,
        stdout: "",
        stderr: "failed",
        timedOut: false,
        aborted: false,
      }),
    });

    // Run 1: update fails, background refresh still fires once and succeeds.
    const r1 = await fetch(`${base}/cli-updates/run`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ ids: ["grok"] }),
    });
    expect(r1.status).toBe(202);

    await vi.waitFor(() => {
      expect(refreshCount).toBe(1);
    });

    // Run 2: background refresh throws; error is logged, never crashes.
    shouldThrow = true;
    const r2 = await fetch(`${base}/cli-updates/run`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ ids: ["grok"] }),
    });
    expect(r2.status).toBe(202);

    await vi.waitFor(() => {
      expect(refreshCount).toBe(2);
      expect(logs.some((m) => m.includes("post-update model inventory refresh failed: boom-refresh"))).toBe(true);
    });
  });
});
