import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import type { LocalModelsSnapshot } from "../../../../shared/contracts/local-models.js";
import { createAccountBindingRegistry } from "../account-auth.js";
import { AccountStore, DurableAccountManager } from "../account-store.js";
import type { CliUpdatesManager } from "../cli-updates.js";
import { LocalModelCatalog } from "../local-models/catalog.js";
import { LOCAL_ENDPOINTS_FILE } from "../local-models/endpoints.js";
import { LocalModelsService } from "../local-models/service.js";
import { ModelsCatalog } from "../models-catalog.js";
import { ProfilesStore } from "../profiles.js";
import { createBridgeServer, type BridgeServer } from "../server.js";
import { OLLAMA, closeFakeServers, closedPort, fakeServer, type FakeServer } from "../tests/local-model-servers.js";
import { UsageRosterService } from "../usage/roster.js";

const TOKEN = "test-local-models-token";
const SERVED = "https://meridian.example.test";
const headers = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };

let root: string;
let bridge: BridgeServer;
let base: string;
let ollama: FakeServer;
let updateRunning: boolean;
let logged: string[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "meridian-local-models-feature-"));
  ollama = await fakeServer(OLLAMA);
  updateRunning = false;
  logged = [];
  const log = (message: string): void => { logged.push(message); };
  const localModels = new LocalModelsService({
    appDataDir: root,
    log,
    env: { MERIDIAN_LOCAL_MODEL_DEMO: "invented-key-for-this-test" },
    defaultPorts: [{ label: "Ollama", port: ollama.port }, { label: "LM Studio", port: await closedPort() }],
  });
  bridge = createBridgeServer({
    config: { host: "127.0.0.1", port: 0, appDataDir: root, tokenFile: join(root, "unused"), maxBodyBytes: 65536, taskHome: join(root, "task-home"), servedOrigin: SERVED },
    token: TOKEN,
    accountManager: new DurableAccountManager(new AccountStore(root)),
    accountBindings: createAccountBindingRegistry([], { allowlistedRoots: [root] }),
    profilesStore: new ProfilesStore(root),
    usageRoster: new UsageRosterService({ fetch: async () => new Response("{}") }),
    modelsCatalog: new ModelsCatalog(root),
    registryPath: join(root, "registry.json"),
    uiDir: root,
    termhostOrigin: "http://127.0.0.1:1",
    log,
    localModels,
    localModelCatalog: new LocalModelCatalog({ service: localModels, appDataDir: root, log }),
    cliUpdatesManager: new Proxy({} as CliUpdatesManager, {
      get: (_target, property) =>
        property === "holdsStarts" ? () => updateRunning : property === "onRunComplete" ? () => () => {} : () => undefined,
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

it("requires the bearer token on both routes", async () => {
  expect((await fetch(`${base}/models/local`)).status).toBe(401);
  expect((await fetch(`${base}/models/local/endpoints`, { method: "PUT", body: "{}" })).status).toBe(401);
  expect(ollama.requests).toEqual([]);
});

it("lists the runtimes found, from a short cache unless refresh is asked", async () => {
  const first = await fetch(`${base}/models/local`, { headers });
  expect(first.status).toBe(200);
  const snapshot = await first.json() as LocalModelsSnapshot;
  expect(snapshot.runtimes.map((runtime) => [runtime.name, runtime.kind, runtime.status])).toEqual([
    ["Ollama", "ollama", "running"],
    ["LM Studio", null, "not_running"],
  ]);
  expect(snapshot.runtimes[0]!.models.map((model) => [model.id, model.state])).toEqual([
    ["sparrow:7b", "loaded"], ["heron:latest", "not_loaded"],
  ]);
  expect(snapshot.endpoints).toEqual([]);

  const asked = ollama.requests.length;
  await fetch(`${base}/models/local`, { headers });
  expect(ollama.requests.length).toBe(asked);
  await fetch(`${base}/models/local?refresh=1`, { headers });
  expect(ollama.requests.length).toBe(asked * 2);
});

it("refuses other methods", async () => {
  const post = await fetch(`${base}/models/local`, { method: "POST", headers, body: "{}" });
  expect(post.status).toBe(405);
  expect(post.headers.get("allow")).toBe("GET");
  const get = await fetch(`${base}/models/local/endpoints`, { headers });
  expect(get.status).toBe(405);
  expect(get.headers.get("allow")).toBe("PUT");
});

it("answers 503 on both routes while a CLI update runs, as the catalogue does", async () => {
  updateRunning = true;
  for (const response of [
    await fetch(`${base}/models/local`, { headers }),
    await fetch(`${base}/models/local/endpoints`, { method: "PUT", headers, body: JSON.stringify({ endpoints: [] }) }),
  ]) {
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "CLI update is in progress.", code: "cli_update_in_progress" });
  }
  expect(ollama.requests).toEqual([]);
});

it("adds, edits and removes endpoints, and never returns or logs a key", async () => {
  const keyed = await fakeServer(OLLAMA);
  const put = (endpoints: unknown) =>
    fetch(`${base}/models/local/endpoints`, { method: "PUT", headers, body: JSON.stringify({ endpoints }) });

  const added = await put([{ name: "Second box", baseUrl: `${keyed.base}/v1`, apiKeyEnv: "MERIDIAN_LOCAL_MODEL_DEMO" }]);
  expect(added.status).toBe(200);
  const afterAdd = await added.json() as LocalModelsSnapshot;
  expect(afterAdd.endpoints).toEqual([
    { id: expect.any(String), name: "Second box", baseUrl: `${keyed.base}/v1`, apiKeyEnv: "MERIDIAN_LOCAL_MODEL_DEMO", hasApiKey: true },
  ]);
  expect(afterAdd.runtimes.map((runtime) => runtime.name)).toEqual(["Ollama", "LM Studio", "Second box"]);
  expect(keyed.authorizations.every((value) => value === "Bearer invented-key-for-this-test")).toBe(true);
  // The key goes to the endpoint it belongs to and nowhere else.
  expect(ollama.authorizations.every((value) => value === undefined)).toBe(true);

  const id = afterAdd.endpoints[0]!.id;
  const edited = await (await put([{ id, name: "Renamed box", baseUrl: `${keyed.base}/v1` }])).json() as LocalModelsSnapshot;
  expect(edited.endpoints).toEqual([{ id, name: "Renamed box", baseUrl: `${keyed.base}/v1`, apiKeyEnv: null, hasApiKey: false }]);

  const removed = await (await put([])).json() as LocalModelsSnapshot;
  expect(removed.endpoints).toEqual([]);
  expect(removed.runtimes.map((runtime) => runtime.name)).toEqual(["Ollama", "LM Studio"]);

  for (const text of [JSON.stringify(afterAdd), JSON.stringify(edited), ...logged]) {
    expect(text).not.toContain("invented-key-for-this-test");
  }
});

it.each([
  ["through the served origin a proxy presents", { Host: "meridian.example.test", Origin: SERVED }],
  ["with a forwarding header", { "X-Forwarded-For": "192.168.1.44" }],
  ["with a proxy's identity header", { "Tailscale-User-Login": "someone@example.test" }],
])("refuses to change the servers from another device (%s), and asks and saves nothing", async (_label, extra) => {
  const target = await fakeServer(OLLAMA);
  // A raw request, so the `Host` header can be the one a proxy presents.
  const send = (method: string, path: string, body?: unknown) => new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const req = httpRequest(`${base}${path}`, { method, headers: { ...headers, ...extra } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  for (const endpoints of [[{ name: "Mine", baseUrl: target.base, apiKeyEnv: "MERIDIAN_LOCAL_MODEL_DEMO" }], []]) {
    expect(await send("PUT", "/models/local/endpoints", { endpoints })).toEqual({
      status: 403,
      body: { error: "Model servers can be added, changed or removed only from a browser on the computer Meridian runs on.", code: "endpoints_local_only" },
    });
  }
  expect(target.requests).toEqual([]);
  await expect(readFile(join(root, LOCAL_ENDPOINTS_FILE), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  // Looking is not changing.
  expect((await send("GET", "/models/local")).status).toBe(200);
});

it("refuses another variable of this computer as a key", async () => {
  const response = await fetch(`${base}/models/local/endpoints`, {
    method: "PUT", headers, body: JSON.stringify({ endpoints: [{ name: "A", baseUrl: ollama.base, apiKeyEnv: "OPENAI_API_KEY" }] }),
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ code: "bad_request", error: expect.stringContaining("MERIDIAN_LOCAL_MODEL_") });
});

it("refuses a body it cannot save and leaves the saved list alone", async () => {
  const put = (body: string) => fetch(`${base}/models/local/endpoints`, { method: "PUT", headers, body });
  await put(JSON.stringify({ endpoints: [{ name: "Kept", baseUrl: "http://127.0.0.1:9/v1" }] }));

  const malformed = await put("{nope");
  expect(malformed.status).toBe(400);
  const unsafe = await put(JSON.stringify({ endpoints: [{ name: "Metadata", baseUrl: "http://169.254.169.254/v1" }] }));
  expect(unsafe.status).toBe(400);
  expect(await unsafe.json()).toEqual({ error: "Endpoint 1: Endpoint address is not supported.", code: "bad_request" });
  const withKey = await put(JSON.stringify({ endpoints: [{ name: "A", baseUrl: "http://127.0.0.1:9", apiKey: "secret-value" }] }));
  expect(withKey.status).toBe(400);
  expect(JSON.stringify(await withKey.json())).not.toContain("secret-value");
  const tooLarge = await put(JSON.stringify({ endpoints: [], padding: "x".repeat(70_000) }));
  expect(tooLarge.status).toBe(413);

  const snapshot = await (await fetch(`${base}/models/local`, { headers })).json() as LocalModelsSnapshot;
  expect(snapshot.endpoints.map((endpoint) => endpoint.name)).toEqual(["Kept"]);
});

it("lists a local model among OpenCode's models, saves it as the default, and keeps it when the server stops", async () => {
  const listed = await (await fetch(`${base}/models/local`, { headers })).json() as LocalModelsSnapshot;
  expect(listed.runtimes.map((runtime) => runtime.providerSlug)).toEqual(["ollama", expect.stringMatching(/^local-default-\d+$/)]);

  type Inventory = { harnesses: { opencode: { models: { id: string }[] } }; defaults: { opencode: { model: string } } };
  const inventory = await (await fetch(`${base}/models/inventory`, { headers })).json() as Inventory;
  expect(inventory.harnesses.opencode.models.map((model) => model.id)).toEqual(
    expect.arrayContaining(["zai/glm-5.3", "ollama/sparrow:7b", "ollama/heron:latest"]),
  );

  const put = (model: string) => fetch(`${base}/models/defaults`, {
    method: "PUT", headers, body: JSON.stringify({ harness: "opencode", model, effort: "n/a" }),
  });
  const saved = await put("ollama/heron:latest");
  expect(saved.status).toBe(200);
  expect((await saved.json() as Inventory).defaults.opencode.model).toBe("ollama/heron:latest");
  const unknown = await put("ollama/never-pulled");
  expect(unknown.status).toBe(400);
  expect(await unknown.json()).toMatchObject({ code: "model_not_selectable" });

  // The server stops. The model is still known, and the saved default is still the saved default.
  await ollama.close();
  await fetch(`${base}/models/local?refresh=1`, { headers });
  const after = await (await fetch(`${base}/models/inventory`, { headers })).json() as Inventory;
  expect(after.harnesses.opencode.models.map((model) => model.id)).toContain("ollama/heron:latest");
  expect(after.defaults.opencode.model).toBe("ollama/heron:latest");
  expect((await put("ollama/sparrow:7b")).status).toBe(200);
});
