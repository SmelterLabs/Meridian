import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAccountBindingRegistry } from "./account-auth.js";
import { AccountStore, DurableAccountManager } from "./account-store.js";
import { ModelsCatalog } from "./models-catalog.js";
import { ProfilesStore } from "./profiles.js";
import { UsageRosterService } from "./usage/roster.js";
import {
  createBridgeServer,
  type BridgeServer,
  type BridgeServerOptions,
} from "./server.js";
import { FactsStore } from "./insights/facts.js";
import type { ModelPerformanceRecord } from "./insights/records.js";

const { registryGateHooks } = vi.hoisted(() => ({
  registryGateHooks: { hold: null as Promise<void> | null, entered: null as (() => void) | null },
}));

vi.mock("./project-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./project-registry.js")>();
  return {
    ...actual,
    readProjectRegistryRows: async (registryPath?: string) => {
      if (registryGateHooks.hold) {
        registryGateHooks.entered?.();
        await registryGateHooks.hold;
      }
      return actual.readProjectRegistryRows(registryPath);
    },
  };
});

const TOKEN = "insights-test-token-abcdef123456";
const auth = { authorization: `Bearer ${TOKEN}` };

describe("GET /insights routes integration", () => {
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
      insightsWorkerEntry: join(import.meta.dirname, "insights", "worker-entry.ts"),
      insightsSources: [],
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
    root = await mkdtemp(join(tmpdir(), "meridian-insights-int-"));
    await mkdir(join(root, "ui"), { recursive: true });
    fakeRuntime = await startFakeRuntime();
  });

  afterEach(async () => {
    for (const bridge of bridges.splice(0)) await bridge.close();
    fakeRuntime.server.closeAllConnections();
    await new Promise<void>((resolve) => fakeRuntime.server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });

  it("requires bearer auth and GET method on all five /insights routes", async () => {
    const projectDir = join(root, "proj-meridian");
    await mkdir(projectDir, { recursive: true });
    const registryPath = await writeRegistry([
      { key: "meridian", name: "Meridian", folder: projectDir },
    ]);
    const base = await startBridge({ registryPath });

    const routes = [
      "/insights/overview",
      "/insights/models",
      "/insights/work",
      "/insights/usage",
      "/insights/quality",
    ];

    for (const r of routes) {
      // 401 without auth
      const noAuth = await fetch(`${base}${r}`);
      expect(noAuth.status, `no auth for ${r}`).toBe(401);

      // 405 with POST
      const postRes = await fetch(`${base}${r}`, { method: "POST", headers: auth });
      expect(postRes.status, `POST for ${r}`).toBe(405);

      // 200 with GET and auth
      const getRes = await fetch(`${base}${r}`, { method: "GET", headers: auth });
      expect(getRes.status, `GET for ${r}`).toBe(200);
      const json = (await getRes.json()) as { schema: string; route: string };
      expect(json.schema).toBe("meridian-insights/v1");
      expect(r).toContain(json.route);
    }
  });

  it("returns 404 for unknown /insights subpaths", async () => {
    const projectDir = join(root, "proj-meridian");
    await mkdir(projectDir, { recursive: true });
    const registryPath = await writeRegistry([
      { key: "meridian", name: "Meridian", folder: projectDir },
    ]);
    const base = await startBridge({ registryPath });

    const res = await fetch(`${base}/insights/nonexistent`, { headers: auth });
    expect(res.status).toBe(404);
  });

  it("rejects unknown project and path traversal attempts", async () => {
    const projectDir = join(root, "proj-meridian");
    await mkdir(projectDir, { recursive: true });
    const registryPath = await writeRegistry([
      { key: "meridian", name: "Meridian", folder: projectDir },
    ]);
    const base = await startBridge({ registryPath });

    const unknownRes = await fetch(`${base}/insights/overview?project=unknown-proj`, { headers: auth });
    expect(unknownRes.status).toBe(400);

    const escapeRes = await fetch(`${base}/insights/overview?project=../../etc/passwd`, { headers: auth });
    expect(escapeRes.status).toBe(400);
  });

  it("reads real score records and real temporary FactsStore with truthful coverage", async () => {
    const projectDir = join(root, "proj-meridian");
    const docsDir = join(projectDir, "docs");
    await mkdir(docsDir, { recursive: true });

    const sampleRecord: ModelPerformanceRecord = {
      schemaVersion: 1,
      recordId: "11111111-2222-3333-4444-555555555555",
      recordType: "assessment",
      recordedAt: "2026-10-03T14:00:00.000Z",
      supersedes: null,
      projectKey: "meridian",
      plan: "docs/plans/p1.md",
      sliceId: "S-A",
      attempt: 1,
      role: "implementer",
      category: "feature",
      difficulty: "medium",
      seatId: "w1",
      sessionId: "s1",
      taskId: "t1",
      harness: "grok",
      requestedModel: "grok-4",
      launchedModel: "grok-4",
      observedModel: "grok-4",
      modelEvidence: [],
      modelConfidence: "observed",
      baseSha: "1111111111111111111111111111111111111111",
      candidateShas: ["2222222222222222222222222222222222222222"],
      mergeSha: "3333333333333333333333333333333333333333",
      startedAt: "2026-10-03T13:00:00.000Z",
      submittedAt: "2026-10-03T13:45:00.000Z",
      reviewedAt: "2026-10-03T13:50:00.000Z",
      acceptedAt: "2026-10-03T13:55:00.000Z",
      outcome: "clean",
      accepted: true,
      firstPass: true,
      sendBacks: 0,
      pmTakeover: false,
      failureAttribution: "none",
      rubricVersion: 1,
      scores: { correctness: 5, validation: 5, maintainability: 5, scope: 5, reporting: 5 },
      scoreRationale: { correctness: "ok", validation: "ok", maintainability: "ok", scope: "ok", reporting: "ok" },
      reviewer: { agent: "PM", harness: "grok", model: "grok-4" },
      evidence: [{ kind: "test", ref: "test.ts", summary: "passed" }],
      summary: "First pass clean",
      limitations: [],
      usageRefs: [],
      contributionRefs: [],
    };

    await writeFile(
      join(docsDir, "model-performance.jsonl"),
      JSON.stringify(sampleRecord) + "\n",
      "utf8",
    );

    const registryPath = await writeRegistry([
      { key: "meridian", name: "Meridian", folder: projectDir },
    ]);

    const base = await startBridge({
      registryPath,
      insightsClock: () => new Date("2026-10-03T15:00:00.000Z"),
    });

    // Test GET /insights/overview
    const overviewRes = await fetch(`${base}/insights/overview?project=meridian`, { headers: auth });
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as any;
    expect(overview.schema).toBe("meridian-insights/v1");
    expect(overview.reviewedAttempts).toBe(1);
    expect(overview.acceptedSlices).toBe(1);
    expect(overview.firstPassAccepted).toBe(1);

    // Test GET /insights/quality
    const qualityRes = await fetch(`${base}/insights/quality?project=meridian`, { headers: auth });
    expect(qualityRes.status).toBe(200);
    const quality = (await qualityRes.json()) as any;
    expect(quality.items).toHaveLength(1);
    expect(quality.items[0].recordId).toBe("11111111-2222-3333-4444-555555555555");
    expect(quality.items[0].scores.correctness).toBe(5);

    // Test GET /insights/usage with empty facts (truthful, not fabricated)
    const usageRes = await fetch(`${base}/insights/usage?project=meridian`, { headers: auth });
    expect(usageRes.status).toBe(200);
    const usage = (await usageRes.json()) as any;
    expect(usage.schema).toBe("meridian-insights/v1");
    expect(usage.observedEvents).toBe(0);
    expect(usage.tokens.total).toBeNull();
    expect(usage.cost.kind).toBe("unavailable");
  });

  it("returns safe 503 with no path separators or configured path when registry is missing", async () => {
    const missingRegistryPath = join(root, "missing-dir", "nonexistent-projects.json");
    const base = await startBridge({ registryPath: missingRegistryPath });

    const res = await fetch(`${base}/insights/overview`, { headers: auth });
    expect(res.status).toBe(503);
    const text = await res.text();
    // Must not contain configured path
    expect(text).not.toContain(missingRegistryPath);
    expect(text).not.toContain("nonexistent-projects.json");
    // Must not contain path separators in string values
    const json = JSON.parse(text);
    expect(json).toEqual({
      error: "project registry unavailable",
      code: "project_registry_unavailable",
      failure: "missing",
    });
    for (const val of Object.values(json)) {
      if (typeof val === "string") {
        expect(val).not.toContain("/");
        expect(val).not.toContain("\\");
      }
    }
  });

  it("POST /insights/collect requires auth and returns codes, not paths or prose", async () => {
    const base = await startBridge({
      insightsSynthetic: { mode: "seed" },
    });

    const denied = await fetch(`${base}/insights/collect`, { method: "POST" });
    expect(denied.status).toBe(401);

    const ok = await fetch(`${base}/insights/collect`, { method: "POST", headers: auth });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { partial: boolean; harnesses: unknown };
    expect(body).toEqual({
      partial: false,
      harnesses: [
        { harness: "claude", state: "ok", reason: null, appended: 1, skipped: 0 },
      ],
    });
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const item of value) walk(item);
        return;
      }
      if (value && typeof value === "object") {
        for (const item of Object.values(value)) walk(item);
        return;
      }
      if (typeof value === "string") expect(value).toMatch(/^[a-z0-9_-]+$/);
    };
    walk(body);

    const get = await fetch(`${base}/insights/collect`, { headers: auth });
    expect(get.status).toBe(405);
  }, 60_000);

  it("ignores caller paths on POST /insights/collect and does not echo them", async () => {
    const seat = join(root, "seat-w8");
    await mkdir(seat, { recursive: true });
    const longFolder = `C:\\${"a".repeat(5000)}`;
    const registryPath = await writeRegistry([
      {
        key: "meridian",
        name: "Meridian",
        folder: join(root, "proj"),
        workers: [
          { id: "w8", folder: seat, harness: "grok" },
          { id: "rel", folder: "relative-seat", harness: "grok" },
          { id: "blank", folder: seat, harness: "" },
          { id: "x".repeat(129), folder: seat, harness: "grok" },
          { id: "long-folder", folder: longFolder, harness: "claude" },
        ],
      },
      {
        key: "",
        workers: [{ id: "w1", folder: seat, harness: "claude" }],
      },
    ]);
    const base = await startBridge({
      registryPath,
      insightsCollectOnStart: true,
      insightsSynthetic: { mode: "seed" },
    });

    const res = await fetch(`${base}/insights/collect`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        folder: "C:\\caller-supplied",
        registeredWorktrees: [{ projectKey: "evil", seatId: "w0", folder: "C:\\caller-supplied", harness: "grok" }],
      }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("seat-w8");
    expect(text).not.toContain("caller-supplied");
    expect(text).not.toContain(longFolder);
  }, 60_000);

  it("a failed startup collect does not fail readiness", async () => {
    const base = await startBridge({
      insightsCollectOnStart: true,
      insightsSynthetic: { mode: "malformed-reply" },
    });

    const immediate = await fetch(`${base}/health`);
    expect(immediate.status).toBe(200);
    expect(((await immediate.json()) as { ready: boolean }).ready).toBe(true);

    await new Promise<void>((resolve) => setTimeout(resolve, 100));

    const after = await fetch(`${base}/health`);
    const text = await after.text();
    expect(after.status).toBe(200);
    expect((JSON.parse(text) as { ready: boolean }).ready).toBe(true);
  }, 60_000);
  it("serves collect and queries through the worker with unchanged route contracts", async () => {
    const projectDir = join(root, "proj-meridian");
    await mkdir(projectDir, { recursive: true });
    const registryPath = await writeRegistry([
      { key: "meridian", name: "Meridian", folder: projectDir },
    ]);
    const base = await startBridge({
      registryPath,
      insightsSynthetic: { mode: "seed" },
    });
    const bridge = bridges[bridges.length - 1];

    const denied = await fetch(`${base}/insights/collect`, { method: "POST" });
    expect(denied.status).toBe(401);

    const collected = await fetch(`${base}/insights/collect`, { method: "POST", headers: auth });
    expect(collected.status).toBe(200);
    const report = (await collected.json()) as { partial: boolean; harnesses: unknown };
    expect(report).toEqual({
      partial: false,
      harnesses: [{ harness: "claude", state: "ok", reason: null, appended: 1, skipped: 0 }],
    });
    expect(bridge?.insightsCollectAdmissions()).toBe(1);
    expect(bridge?.insightsWorkerPid()).not.toBeNull();

    const queried = await fetch(`${base}/insights/overview`, { headers: auth });
    expect(queried.status).toBe(200);
    const body = (await queried.json()) as { coverage: { source: string; sampleCount: number }[] };
    expect(body.coverage.find((entry) => entry.source === "facts")?.sampleCount).toBe(1);
  }, 60_000);

  it("never respawns the worker from a delayed registry continuation after close", async () => {
    const projectDir = join(root, "proj-meridian");
    await mkdir(projectDir, { recursive: true });
    const registryPath = await writeRegistry([
      { key: "meridian", name: "Meridian", folder: projectDir },
    ]);
    const base = await startBridge({
      registryPath,
    });
    const bridge = bridges[bridges.length - 1];
    if (!bridge) throw new Error("bridge did not start");
    const warm = await fetch(`${base}/insights/overview`, { headers: auth });
    expect(warm.status).toBe(200);
    expect(bridge.insightsWorkerPid()).not.toBeNull();

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { registryGateHooks.entered = resolve; });
    registryGateHooks.hold = gate;
    try {
      const pending = fetch(`${base}/insights/overview`, { headers: auth }).then(
        async (r) => ({ status: r.status }),
        () => ({ status: -1 }),
      );
      await entered;
      await bridge.close();
      bridges.splice(bridges.indexOf(bridge), 1);
      expect(bridge.server.listening).toBe(false);
      expect(bridge.insightsWorkerPid()).toBeNull();
      release();
      const outcome = await pending;
      expect(outcome.status).toBe(-1);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(bridge.insightsWorkerPid()).toBeNull();
    } finally {
      registryGateHooks.hold = null;
      registryGateHooks.entered = null;
    }
  }, 60_000);

  it("keeps the Bridge responsive while a long worker collection runs", async () => {
    const projectDir = join(root, "proj-meridian");
    await mkdir(projectDir, { recursive: true });
    const registryPath = await writeRegistry([
      { key: "meridian", name: "Meridian", folder: projectDir },
    ]);
    const base = await startBridge({
      registryPath,
      insightsSynthetic: { mode: "block", durationMs: 800 },
      insightsCollectTimeLimitMs: 20_000,
    });
    const bridge = bridges[bridges.length - 1];
    if (!bridge) throw new Error("bridge did not start");
    const baseline = await fetch(`${base}/health`);
    expect(baseline.status).toBe(200);

    const started = Date.now();
    const collectPromise = fetch(`${base}/insights/collect`, { method: "POST", headers: auth });
    for (let turn = 0; turn < 500 && bridge.insightsCollectAdmissions() < 1; turn += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(bridge.insightsCollectAdmissions()).toBe(1);
    const latencies: number[] = [];
    for (let sample = 0; sample < 5; sample += 1) {
      const sampleStart = Date.now();
      const health = await fetch(`${base}/health`);
      latencies.push(Date.now() - sampleStart);
      expect(health.status).toBe(200);
    }
    const queryStart = Date.now();
    const busy = await fetch(`${base}/insights/overview`, { headers: auth });
    const queryMs = Date.now() - queryStart;
    expect(busy.status).toBe(503);
    const collected = await collectPromise;
    expect(collected.status).toBe(200);
    // The blocked collect proves the load existed for well over 300 ms.
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
    expect(Math.max(...latencies, queryMs)).toBeLessThan(100);
  }, 60_000);

  it("stays responsive while a collect contends on a real held FactsStore lock", async () => {
    const projectDir = join(root, "proj-meridian");
    await mkdir(projectDir, { recursive: true });
    const registryPath = await writeRegistry([
      { key: "meridian", name: "Meridian", folder: projectDir },
    ]);
    const appIndex = bridges.length;
    const base = await startBridge({
      registryPath,
      insightsSynthetic: { mode: "seed" },
      insightsCollectTimeLimitMs: 20_000,
      insightsLockTimeoutMs: 5_000,
    });
    const bridge = bridges[bridges.length - 1];
    if (!bridge) throw new Error("bridge did not start");
    const holderDir = join(root, `app-${appIndex}`);
    await mkdir(join(holderDir, "insights"), { recursive: true });
    const local = new FactsStore({ allowedRoot: holderDir, appDataDir: holderDir });
    const releaseLock = local.holdOwnedLock();
    let held = true;
    try {
      const started = Date.now();
      const collectPromise = fetch(`${base}/insights/collect`, { method: "POST", headers: auth });
      for (let turn = 0; turn < 500 && bridge.insightsCollectAdmissions() < 1; turn += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(bridge.insightsCollectAdmissions()).toBe(1);
      // The worker blocks acquiring the held lock while the Bridge serves.
      await new Promise((resolve) => setTimeout(resolve, 400));
      const latencies: number[] = [];
      for (let sample = 0; sample < 3; sample += 1) {
        const sampleStart = Date.now();
        const health = await fetch(`${base}/health`);
        latencies.push(Date.now() - sampleStart);
        expect(health.status).toBe(200);
      }
      releaseLock();
      held = false;
      const collected = await collectPromise;
      expect(collected.status).toBe(200);
      const report = (await collected.json()) as { partial: boolean; harnesses: unknown };
      expect(report).toEqual({
        partial: false,
        harnesses: [{ harness: "claude", state: "ok", reason: null, appended: 1, skipped: 0 }],
      });
      expect(Date.now() - started).toBeGreaterThanOrEqual(400);
      expect(Math.max(...latencies)).toBeLessThan(100);
    } finally {
      if (held) releaseLock();
    }
  }, 60_000);

});
