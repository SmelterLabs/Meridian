import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import type { LocalModelOperations, LocalModelPlan } from "../../../../shared/contracts/local-model-lifecycle.js";
import type { LocalModelsSnapshot } from "../../../../shared/contracts/local-models.js";
import { createAccountBindingRegistry } from "../account-auth.js";
import { AccountStore, DurableAccountManager } from "../account-store.js";
import type { CliUpdatesManager } from "../cli-updates.js";
import { LocalModelsService } from "../local-models/service.js";
import { ModelsCatalog } from "../models-catalog.js";
import { ProfilesStore } from "../profiles.js";
import { createBridgeServer, type BridgeServer } from "../server.js";
import { fakeOllama, type FakeRuntime } from "../tests/local-model-lifecycle-servers.js";
import { closeFakeServers } from "../tests/local-model-servers.js";
import { UsageRosterService } from "../usage/roster.js";

const TOKEN = "test-local-lifecycle-token";
const headers = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };

let root: string;
let bridge: BridgeServer;
let base: string;
let ollama: FakeRuntime;
let updateRunning: boolean;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "meridian-local-lifecycle-feature-"));
  ollama = await fakeOllama(["sparrow:7b", "heron:latest"], ["sparrow:7b"]);
  updateRunning = false;
  bridge = createBridgeServer({
    config: { host: "127.0.0.1", port: 0, appDataDir: root, tokenFile: join(root, "unused"), maxBodyBytes: 65536, taskHome: join(root, "task-home") },
    token: TOKEN,
    accountManager: new DurableAccountManager(new AccountStore(root)),
    accountBindings: createAccountBindingRegistry([], { allowlistedRoots: [root] }),
    profilesStore: new ProfilesStore(root),
    usageRoster: new UsageRosterService({ fetch: async () => new Response("{}") }),
    modelsCatalog: new ModelsCatalog(root),
    registryPath: join(root, "registry.json"),
    uiDir: root,
    termhostOrigin: "http://127.0.0.1:1",
    log: () => {},
    localModels: new LocalModelsService({
      appDataDir: root, log: () => {}, env: {}, defaultPorts: [{ label: "Ollama", port: ollama.server.port }],
    }),
    localModelTiming: { pollMs: 15, budgetMs: 3000 },
    cliUpdatesManager: new Proxy({} as CliUpdatesManager, {
      get: (_target, property) =>
        property === "isUpdateRunning" ? () => updateRunning : property === "onRunComplete" ? () => () => {} : () => undefined,
    }),
  });
  await new Promise<void>((resolve) => bridge.server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(bridge.server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await bridge.close();
  await closeFakeServers();
  await rm(root, { recursive: true, force: true });
});

const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });

it("requires the bearer token and the right method on every lifecycle route", async () => {
  for (const path of ["/models/local/plan", "/models/local/apply", "/models/local/cancel"]) {
    expect((await fetch(`${base}${path}`, { method: "POST", body: "{}" })).status).toBe(401);
    const wrong = await fetch(`${base}${path}`, { headers });
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get("allow")).toBe("POST");
  }
  expect((await fetch(`${base}/models/local/operations`)).status).toBe(401);
  expect((await fetch(`${base}/models/local/settings`)).status).toBe(401);
  expect((await fetch(`${base}/models/local/operations`, { method: "POST", headers, body: "{}" })).status).toBe(405);
  expect(ollama.posts).toEqual([]);
});

it("plans a swap without touching the server, then applies it", async () => {
  const planned = await post("/models/local/plan", { endpointId: ollama.id, model: "heron:latest" });
  expect(planned.status).toBe(200);
  const plan = await planned.json() as LocalModelPlan;
  expect(plan).toMatchObject({ action: "swap", unload: ["sparrow:7b"], load: "heron:latest", endpointName: "Ollama" });
  expect(ollama.posts).toEqual([]);

  const applied = await post("/models/local/apply", { token: plan.token });
  expect(applied.status).toBe(200);
  expect(await applied.json()).toEqual({ endpointId: ollama.id, model: "heron:latest", action: "swap", loaded: ["heron:latest"] });

  // The model list is asked again after a change, not answered from before it.
  const listed = await (await fetch(`${base}/models/local`, { headers })).json() as LocalModelsSnapshot;
  expect(listed.runtimes[0]!.models.map((model) => [model.id, model.state])).toEqual([
    ["sparrow:7b", "not_loaded"], ["heron:latest", "loaded"],
  ]);
});

it("answers a refusal with its code, its words and the new plan", async () => {
  const plan = await (await post("/models/local/plan", { endpointId: ollama.id, model: "heron:latest" })).json() as LocalModelPlan;
  ollama.loaded.clear();
  const refused = await post("/models/local/apply", { token: plan.token });
  expect(refused.status).toBe(409);
  const body = await refused.json() as { code: string; error: string; plan: LocalModelPlan };
  expect(body.code).toBe("state_changed");
  expect(body.error).toBe("The server changed since this was planned. Check the new plan and confirm again.");
  expect(body.plan).toMatchObject({ action: "load", unload: [], load: "heron:latest" });

  expect((await post("/models/local/plan", { endpointId: ollama.id })).status).toBe(400);
  expect((await post("/models/local/plan", { endpointId: "default:1", model: "x" })).status).toBe(404);
  expect((await post("/models/local/apply", {})).status).toBe(400);
  expect((await fetch(`${base}/models/local/plan`, { method: "POST", headers, body: "{" })).status).toBe(400);
});

it("reports a running change and cancels it", async () => {
  ollama.holdLoads = new Promise(() => {});
  const plan = await (await post("/models/local/plan", { endpointId: ollama.id, model: "heron:latest" })).json() as LocalModelPlan;
  const applying = post("/models/local/apply", { token: plan.token });
  let status: LocalModelOperations | undefined;
  for (let attempt = 0; attempt < 100 && status?.operations[0]?.phase !== "loading"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    status = await (await fetch(`${base}/models/local/operations`, { headers })).json() as LocalModelOperations;
  }
  expect(status).toMatchObject({
    operations: [{ endpointId: ollama.id, phase: "loading", model: "heron:latest", message: "Loading heron:latest" }],
    turns: [],
    settings: { oneModelPerServer: true },
  });

  expect((await post("/models/local/cancel", {})).status).toBe(400);
  expect(await (await post("/models/local/cancel", { endpointId: ollama.id })).json()).toEqual({ cancelled: true });
  const ended = await applying;
  expect(ended.status).toBe(409);
  expect(await ended.json()).toMatchObject({ code: "cancelled" });
  expect(await (await post("/models/local/cancel", { endpointId: ollama.id })).json()).toEqual({ cancelled: false });
});

it("saves the one-model-per-server setting, on by default", async () => {
  expect(await (await fetch(`${base}/models/local/settings`, { headers })).json()).toEqual({ oneModelPerServer: true });
  const put = (body: unknown) => fetch(`${base}/models/local/settings`, { method: "PUT", headers, body: JSON.stringify(body) });
  expect((await put({ oneModelPerServer: "no" })).status).toBe(400);
  expect((await put({ oneModelPerServer: false, extra: 1 })).status).toBe(400);
  const saved = await put({ oneModelPerServer: false });
  expect(saved.status).toBe(200);
  expect(await saved.json()).toEqual({ oneModelPerServer: false });
  expect(JSON.parse(await readFile(join(root, "local-model-settings.json"), "utf8"))).toEqual({ version: 1, oneModelPerServer: false });

  const plan = await (await post("/models/local/plan", { endpointId: ollama.id, model: "heron:latest" })).json() as LocalModelPlan;
  expect(plan).toMatchObject({ action: "load", unload: [] });
});

it("plans and applies nothing while CLIs are being updated", async () => {
  updateRunning = true;
  const refused = await post("/models/local/plan", { endpointId: ollama.id, model: "heron:latest" });
  expect(refused.status).toBe(503);
  expect(await refused.json()).toMatchObject({ code: "cli_update_in_progress" });
  expect((await post("/models/local/apply", { token: "x" })).status).toBe(503);
  expect(ollama.server.requests).toEqual([]);
});
