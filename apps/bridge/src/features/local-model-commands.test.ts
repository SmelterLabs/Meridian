import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { LocalModelPlan } from "../../../../shared/contracts/local-model-lifecycle.js";
import type { LocalModelCommands } from "../../../../shared/contracts/local-models.js";
import { createAccountBindingRegistry } from "../account-auth.js";
import { AccountStore, DurableAccountManager } from "../account-store.js";
import { isThisComputerRequest } from "../auth.js";
import type { CliUpdatesManager } from "../cli-updates.js";
import { LOCAL_MODEL_COMMANDS_FILE } from "../local-models/commands.js";
import { LocalModelsService } from "../local-models/service.js";
import { ModelsCatalog } from "../models-catalog.js";
import { ProfilesStore } from "../profiles.js";
import { createBridgeServer, type BridgeServer } from "../server.js";
import { fakeOllama, type FakeRuntime } from "../tests/local-model-lifecycle-servers.js";
import { closeFakeServers } from "../tests/local-model-servers.js";
import { OneModelServer, fakeProgram, fakeRunner, freePort, type FakeRunner } from "../tests/one-model-servers.js";
import { UsageRosterService } from "../usage/roster.js";

const TOKEN = "test-local-commands-token";
const SERVED = "https://meridian.example.test";
const headers = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };

let root: string;
let bridge: BridgeServer;
let base: string;
let port: number;
let osprey: OneModelServer;
let ollama: FakeRuntime;
let runner: FakeRunner;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "meridian-local-commands-feature-"));
  osprey = new OneModelServer(await freePort());
  ollama = await fakeOllama(["sparrow:7b"], ["sparrow:7b"]);
  runner = fakeRunner([osprey]);
  const localModels = new LocalModelsService({ appDataDir: root, log: () => {}, env: {}, defaultPorts: [], cacheMs: 0 });
  await localModels.replaceEndpoints({
    endpoints: [
      { id: "ep-osprey", name: "Osprey box", baseUrl: osprey.base },
      { id: "ep-ollama", name: "Ollama", baseUrl: `http://127.0.0.1:${ollama.server.port}/v1` },
      { id: "ep-remote", name: "Workshop PC", baseUrl: "http://192.168.1.20:8080/v1" },
    ],
  });
  bridge = createBridgeServer({
    config: {
      host: "127.0.0.1", port: 0, appDataDir: root, tokenFile: join(root, "unused"), maxBodyBytes: 65536,
      taskHome: join(root, "task-home"), servedOrigin: SERVED,
    },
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
    localModels,
    localModelTiming: { pollMs: 15, budgetMs: 3000 },
    localModelProcesses: { runCommand: runner.run, portInUse: async () => false },
    cliUpdatesManager: new Proxy({} as CliUpdatesManager, {
      get: (_target, property) =>
        property === "holdsStarts" ? () => false : property === "onRunComplete" ? () => () => {} : () => undefined,
    }),
  });
  await new Promise<void>((resolve) => bridge.server.listen(0, "127.0.0.1", resolve));
  port = (bridge.server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await bridge.close();
  await osprey.down();
  await closeFakeServers();
  await rm(root, { recursive: true, force: true });
});

const START = () => fakeProgram("serve", String(osprey.port), "osprey-9b");
const STOP = () => fakeProgram("stop", String(osprey.port));
const save = (body: unknown) => fetch(`${base}/models/local/commands`, { method: "PUT", headers, body: JSON.stringify(body) });
const ospreyCommand = () => ({ endpointId: "ep-osprey", model: "osprey-9b", command: { start: START(), stop: STOP(), group: "gpu-0", conflictPort: null } });

/** A raw request, so the `Host` header can be the one a proxy presents. */
function rawRequest(method: string, path: string, extraHeaders: Record<string, string>, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers: { ...headers, ...extraHeaders } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown> }));
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

describe("a commands file that is there and cannot be read", () => {
  it("is an error when the commands are read or saved, never an empty list to save over it", async () => {
    // A folder in the file's place cannot be read as one, on any system.
    await mkdir(join(root, LOCAL_MODEL_COMMANDS_FILE));
    const read = await fetch(`${base}/models/local/commands`, { headers });
    expect(read.status).toBe(503);
    expect(await read.json()).toMatchObject({ code: "commands_unreadable", error: expect.stringContaining("could not read") });
    const saved = await save(ospreyCommand());
    expect(saved.status).toBe(503);
    expect((await stat(join(root, LOCAL_MODEL_COMMANDS_FILE))).isDirectory()).toBe(true);
  });
});

describe("who may say what is run", () => {
  it("saves commands from a browser on this computer and says it may", async () => {
    const saved = await save(ospreyCommand());
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({
      editable: true,
      commands: [{ endpointId: "ep-osprey", model: "osprey-9b", start: START(), stop: STOP(), group: "gpu-0", conflictPort: null }],
    });
    expect(JSON.parse(await readFile(join(root, LOCAL_MODEL_COMMANDS_FILE), "utf8")).commands).toHaveLength(1);
    expect(runner.calls).toEqual([]);
  });

  it.each([
    ["through the served origin a proxy presents", { Host: "meridian.example.test", Origin: SERVED }],
    ["with a forwarding header", { "X-Forwarded-For": "192.168.1.44" }],
    ["with a proxy's identity header", { "Tailscale-User-Login": "someone@example.test" }],
  ])("refuses to save commands from another device (%s), and saves nothing", async (_label, extra) => {
    const refused = await rawRequest("PUT", "/models/local/commands", extra, ospreyCommand());
    expect(refused).toEqual({
      status: 403,
      body: { error: "Start and stop commands can be changed only from a browser on the computer Meridian runs on.", code: "commands_local_only" },
    });
    await expect(readFile(join(root, LOCAL_MODEL_COMMANDS_FILE), "utf8")).rejects.toThrow();
    // Removing is changing too.
    expect((await rawRequest("PUT", "/models/local/commands", extra, { endpointId: "ep-osprey", model: "osprey-9b", command: null })).status).toBe(403);
  });

  it("lets another device see the commands and start a model with them, but says it cannot edit them", async () => {
    await save(ospreyCommand());
    const remote = { Host: "meridian.example.test", Origin: SERVED };
    const listed = await rawRequest("GET", "/models/local/commands", remote);
    expect(listed.status).toBe(200);
    expect((listed.body as unknown as LocalModelCommands).editable).toBe(false);
    const planned = await rawRequest("POST", "/models/local/plan", remote, { endpointId: "ep-osprey", model: "osprey-9b" });
    expect(planned.body).toMatchObject({ action: "load", load: "osprey-9b" });
    const applied = await rawRequest("POST", "/models/local/apply", remote, { token: (planned.body as unknown as LocalModelPlan).token });
    expect(applied.status).toBe(200);
    expect(osprey.model).toBe("osprey-9b");
    expect(runner.calls).toEqual([`${START().executable} serve ${osprey.port} osprey-9b`]);
  });

  it("tells a request from this computer from every other", () => {
    const local = { peerAddress: "127.0.0.1", host: "127.0.0.1:8740", headerNames: ["host", "authorization"] };
    expect(isThisComputerRequest(local)).toBe(true);
    expect(isThisComputerRequest({ ...local, peerAddress: "::ffff:127.0.0.1", host: "localhost:8740" })).toBe(true);
    expect(isThisComputerRequest({ ...local, peerAddress: "192.168.1.44" })).toBe(false);
    expect(isThisComputerRequest({ ...local, host: "meridian.example.test" })).toBe(false);
    for (const header of ["x-forwarded-for", "X-Forwarded-Host", "forwarded", "x-real-ip", "via", "tailscale-user-login"]) {
      expect(isThisComputerRequest({ ...local, headerNames: [...local.headerNames, header] }), header).toBe(false);
    }
  });
});

describe("what may be saved", () => {
  it.each([
    ["a server that loads models itself", { endpointId: "ep-ollama", model: "heron:latest" }, "Ollama loads and unloads models itself; it needs no commands."],
    ["a server on another computer", { endpointId: "ep-remote", model: "osprey-9b" }, "Workshop PC is on another computer. Start and stop commands are for servers on this one."],
    ["a server that does not exist", { endpointId: "ep-gone", model: "osprey-9b" }, "There is no such model server."],
  ])("refuses commands for %s", async (_label, target, message) => {
    const refused = await save({ ...target, command: { start: START(), stop: STOP(), group: "gpu-0", conflictPort: null } });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: message, code: "bad_request" });
  });

  it("refuses a program that is not a full path, and a body with fields it does not know", async () => {
    const relative = await save({ ...ospreyCommand(), command: { start: { executable: "model-runner", args: [] }, stop: null, group: "gpu-0" } });
    expect(relative.status).toBe(400);
    expect((await save({ ...ospreyCommand(), shell: true })).status).toBe(400);
  });

  it("removes a model's commands", async () => {
    await save(ospreyCommand());
    const removed = await save({ endpointId: "ep-osprey", model: "osprey-9b", command: null });
    expect(await removed.json()).toEqual({ editable: true, commands: [] });
  });
});
