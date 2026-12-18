import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { LLAMA_SERVER, OLLAMA, closeFakeServers, closedPort, fakeServer } from "../tests/local-model-servers.js";
import { SEEN_LOCAL_MODELS_FILE } from "./seen.js";
import { DEFAULT_RUNTIME_PORTS, LocalModelsService, type DefaultRuntimePort, type LocalModelsServiceOptions } from "./service.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "meridian-local-servers-"));
});

afterEach(async () => {
  await closeFakeServers();
  await rm(dir, { recursive: true, force: true });
});

function service(ports: readonly DefaultRuntimePort[], options: Partial<LocalModelsServiceOptions> = {}) {
  return new LocalModelsService({ appDataDir: dir, defaultPorts: ports, log: () => {}, env: {}, cacheMs: 0, ...options });
}

describe("provider ids", () => {
  it("gives each default port its runtime's id, none of them a retired one", () => {
    expect(DEFAULT_RUNTIME_PORTS.map((preset) => preset.providerId)).toEqual(["ollama", "lmstudio", "llamacpp", "vllm"]);
  });

  it("names a default port, a port without an id and a saved endpoint, answering or not", async () => {
    const ollama = await fakeServer(OLLAMA);
    const saved = await fakeServer(LLAMA_SERVER);
    const local = service([
      { label: "Ollama", port: ollama.port, providerId: "ollama" },
      { label: "Some runtime", port: await closedPort() },
    ]);
    const snapshot = await local.replaceEndpoints({
      endpoints: [{ id: "Shed-1", name: "Shed", baseUrl: `http://127.0.0.1:${saved.port}/v1` }],
    });
    expect(snapshot.runtimes.map((runtime) => [runtime.providerId, runtime.status])).toEqual([
      ["ollama", "running"],
      [expect.stringMatching(/^local-port-\d+$/), "not_running"],
      ["local-shed-1", "running"],
    ]);
  });

  it("refuses two saved endpoints whose ids differ only in case", async () => {
    await expect(service([]).replaceEndpoints({
      endpoints: [
        { id: "shed", name: "One", baseUrl: "http://127.0.0.1:9001/v1" },
        { id: "Shed", name: "Two", baseUrl: "http://127.0.0.1:9002/v1" },
      ],
    })).rejects.toThrow('Two endpoints share the id "Shed".');
  });
});

describe("servers a model can be named on", () => {
  it("lists what a running server lists now", async () => {
    const ollama = await fakeServer(OLLAMA);
    const servers = await service([{ label: "Ollama", port: ollama.port, providerId: "ollama" }]).servers();
    expect(servers).toEqual([{
      providerId: "ollama",
      runtimeId: `default:${ollama.port}`,
      name: "Ollama",
      baseUrl: `http://127.0.0.1:${ollama.port}/v1`,
      apiKeyEnv: null,
      status: "running",
      available: true,
      models: [
        { id: "sparrow:7b", name: "sparrow:7b", contextWindow: 8192, state: "loaded" },
        { id: "heron:latest", name: "heron:latest", contextWindow: null, state: "not_loaded" },
      ],
    }]);
  });

  it("leaves out a port nothing has ever answered on", async () => {
    expect(await service([{ label: "Ollama", port: await closedPort(), providerId: "ollama" }]).servers()).toEqual([]);
  });

  it("keeps a server that was switched off as known but unavailable, across a restart", async () => {
    const ollama = await fakeServer(OLLAMA);
    const ports = [{ label: "Ollama", port: ollama.port, providerId: "ollama" }];
    await service(ports).servers();
    await ollama.close();

    // A new service is the Bridge starting again with the server off.
    const servers = await service(ports).servers();
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({ providerId: "ollama", name: "Ollama", status: "not_running", available: false });
    // What was in memory then is not known to be in memory now.
    expect(servers[0]!.models).toEqual([
      { id: "sparrow:7b", name: "sparrow:7b", contextWindow: 8192, state: "unknown" },
      { id: "heron:latest", name: "heron:latest", contextWindow: null, state: "unknown" },
    ]);
  });

  it("forgets a server Meridian no longer asks, and one that now lists nothing", async () => {
    const saved = await fakeServer(LLAMA_SERVER);
    const local = service([]);
    await local.replaceEndpoints({ endpoints: [{ id: "shed", name: "Shed", baseUrl: `http://127.0.0.1:${saved.port}/v1` }] });
    expect(JSON.parse(await readFile(join(dir, SEEN_LOCAL_MODELS_FILE), "utf8"))).toEqual({
      version: 1,
      servers: { "local-shed": [{ id: "osprey-9b-q4", name: "osprey-9b-q4", contextWindow: 4096 }] },
    });
    await local.replaceEndpoints({ endpoints: [] });
    expect(JSON.parse(await readFile(join(dir, SEEN_LOCAL_MODELS_FILE), "utf8"))).toEqual({ version: 1, servers: {} });
    expect(await local.servers()).toEqual([]);
  });

  it("reads only ids, names and sizes back from the file, and survives a broken one", async () => {
    const port = await closedPort();
    await writeFile(join(dir, SEEN_LOCAL_MODELS_FILE), JSON.stringify({
      version: 1,
      servers: { ollama: [{ id: "sparrow:7b", name: 7, contextWindow: -3, extra: "x" }, { id: "bad\u0007id" }, "junk"] },
    }));
    const servers = await service([{ label: "Ollama", port, providerId: "ollama" }]).servers();
    expect(servers[0]!.models).toEqual([{ id: "sparrow:7b", name: "sparrow:7b", contextWindow: null, state: "unknown" }]);

    await writeFile(join(dir, SEEN_LOCAL_MODELS_FILE), "{ not json");
    expect(await service([{ label: "Ollama", port, providerId: "ollama" }]).servers()).toEqual([]);
  });
});
