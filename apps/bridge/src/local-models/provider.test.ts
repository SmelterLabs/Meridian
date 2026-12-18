import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { LLAMA_ROUTER, LM_STUDIO, OLLAMA, closeFakeServers, closedPort, fakeServer } from "../tests/local-model-servers.js";
import { LOCAL_MODELS_SEEN_FILE, LocalModelCatalog, localInventoryModels } from "./catalog.js";
import { LocalModelLifecycleError } from "./lifecycle.js";
import {
  assignProviderSlugs,
  isLocalCanonicalModel,
  isLocalModelId,
  mergeLocalProviders,
  opencodeLocalProviders,
  outputLimitFor,
  providerIdsDefinedIn,
  rowProviderSlug,
  splitLocalModelId,
} from "./provider.js";
import { LocalModelsService } from "./service.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "meridian-local-provider-"));
});

afterEach(async () => {
  await closeFakeServers();
  await rm(dir, { recursive: true, force: true });
});

function service(ports: readonly { label: string; port: number }[], env: NodeJS.ProcessEnv = {}) {
  return new LocalModelsService({ appDataDir: dir, defaultPorts: ports, log: () => {}, env, cacheMs: 0 });
}

describe("provider ids", () => {
  it("names a default-port server after its runtime and every other row after its id", () => {
    expect([...assignProviderSlugs([
      { id: "default:11434", source: "default", kind: "ollama" },
      { id: "default:1234", source: "default", kind: "lmstudio" },
      { id: "default:8080", source: "default", kind: "llamacpp" },
      { id: "default:8000", source: "default", kind: "generic" },
      { id: "default:9000", source: "default", kind: null },
      { id: "ep-1a2b3c4d", source: "endpoint", kind: "ollama" },
      { id: "Garage_Box", source: "endpoint", kind: null },
    ])]).toEqual([
      ["default:11434", "ollama"],
      ["default:1234", "lmstudio"],
      ["default:8080", "llamacpp"],
      // No runtime name to go by: the row's own id.
      ["default:8000", "local-default-8000"],
      ["default:9000", "local-default-9000"],
      // A saved endpoint never takes a runtime's name, so its id does not change with what runs there.
      ["ep-1a2b3c4d", "local-ep-1a2b3c4d"],
      ["Garage_Box", "local-garage-box"],
    ]);
  });

  it("keeps ids unique when two default ports answer as the same runtime", () => {
    const slugs = assignProviderSlugs([
      { id: "default:11434", source: "default", kind: "ollama" },
      { id: "default:8080", source: "default", kind: "ollama" },
    ]);
    expect([...slugs.values()]).toEqual(["ollama", "local-default-8080"]);
    expect(rowProviderSlug("default:8080")).toBe("local-default-8080");
  });

  it("splits an id at the first slash and keeps the server's model id exactly", () => {
    expect(splitLocalModelId("ollama/sparrow:7b")).toEqual({ slug: "ollama", model: "sparrow:7b" });
    expect(splitLocalModelId("lmstudio/aviary/kestrel-12b")).toEqual({ slug: "lmstudio", model: "aviary/kestrel-12b" });
    expect(splitLocalModelId("local-ep-1a2b3c4d/nest/osprey-9b:Q4")).toEqual({ slug: "local-ep-1a2b3c4d", model: "nest/osprey-9b:Q4" });
    for (const id of ["zai/glm-5.3", "opencode/some-free", "local-/x", "ollama/", "/x", "ollama", "generic/x"]) {
      expect(splitLocalModelId(id), id).toBeNull();
    }
  });

  it("recognises a local model only on OpenCode", () => {
    expect(isLocalModelId("opencode", "ollama/sparrow:7b")).toBe(true);
    expect(isLocalModelId("opencode", "zai/glm-5.3")).toBe(false);
    expect(isLocalModelId("codex", "ollama/sparrow:7b")).toBe(false);
    expect(isLocalCanonicalModel("opencode:local-ep-1a2b3c4d/finch-7b")).toBe(true);
    expect(isLocalCanonicalModel("opencode:zai/glm-5.3")).toBe(false);
    expect(isLocalCanonicalModel("claude:claude-opus-5-5")).toBe(false);
    expect(isLocalCanonicalModel("ollama/sparrow:7b")).toBe(false);
  });
});

describe("OpenCode provider configuration", () => {
  it("writes one provider for one running server, with a context limit only where one is known", async () => {
    const ollama = await fakeServer(OLLAMA);
    const snapshot = await service([{ label: "Ollama", port: ollama.port }, { label: "LM Studio", port: await closedPort() }]).snapshot();
    expect(snapshot.runtimes.map((runtime) => runtime.providerSlug)).toEqual(["ollama", expect.stringMatching(/^local-default-\d+$/)]);
    expect(opencodeLocalProviders(snapshot.runtimes, snapshot.endpoints)).toEqual({
      ollama: {
        npm: "@ai-sdk/openai-compatible",
        name: "Ollama (this computer)",
        options: { baseURL: `${ollama.base}/v1` },
        models: {
          // Loaded: its context is known.
          "sparrow:7b": { name: "sparrow:7b", limit: { context: 8192, output: 2048 } },
          // Not loaded: the server reports no context, so no limit is claimed.
          "heron:latest": { name: "heron:latest" },
        },
      },
    });
  });

  it("writes one provider per running server and passes a key by reference", async () => {
    const ollama = await fakeServer(OLLAMA);
    const lmstudio = await fakeServer(LM_STUDIO);
    const router = await fakeServer(LLAMA_ROUTER);
    const local = service([{ label: "Ollama", port: ollama.port }, { label: "LM Studio", port: lmstudio.port }], { DEMO_MODEL_KEY: "invented-key" });
    const snapshot = await local.replaceEndpoints({
      endpoints: [{ id: "ep-0a1b2c3d", name: "Shed router", baseUrl: `${router.base}/v1`, apiKeyEnv: "DEMO_MODEL_KEY" }],
    });
    const providers = opencodeLocalProviders(snapshot.runtimes, snapshot.endpoints);
    expect(Object.keys(providers)).toEqual(["ollama", "lmstudio", "local-ep-0a1b2c3d"]);
    expect(providers.lmstudio).toMatchObject({
      name: "LM Studio (this computer)",
      options: { baseURL: `${lmstudio.base}/v1` },
      models: {
        "aviary/kestrel-12b": { name: "Kestrel 12B", limit: { context: 16384, output: 4096 } },
        "aviary/wren-3b": { name: "Wren 3B", limit: { context: 32768, output: 8192 } },
      },
    });
    expect(providers["local-ep-0a1b2c3d"]).toMatchObject({
      name: "Shed router",
      // OpenCode reads the variable itself; the key is not in the configuration.
      options: { baseURL: `${router.base}/v1`, apiKey: "{env:DEMO_MODEL_KEY}" },
      models: { "nest/osprey-9b:Q4": { name: "nest/osprey-9b:Q4", limit: { context: 12288, output: 3072 } }, "nest/pipit-2b:Q8": { name: "nest/pipit-2b:Q8" } },
    });
    expect(JSON.stringify(providers)).not.toContain("invented-key");
  });

  it("writes nothing for a server that is not running", async () => {
    const snapshot = await service([{ label: "Ollama", port: await closedPort() }]).snapshot();
    expect(opencodeLocalProviders(snapshot.runtimes, snapshot.endpoints)).toEqual({});
  });

  it("reserves part of the context for the reply", () => {
    expect(outputLimitFor(4096)).toBe(1024);
    expect(outputLimitFor(200_000)).toBe(8192);
    expect(outputLimitFor(2)).toBe(1);
  });

  it("adds providers to settings and leaves an id the settings define as written", () => {
    const providers = opencodeLocalProviders([{
      id: "default:11434", source: "default", providerSlug: "ollama", name: "Ollama", runtime: "Ollama", kind: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1", loopback: true, status: "running", version: "9.8.7",
      capabilities: { canLoad: true, canUnload: true, loadsOnRequest: true },
      models: [{ id: "sparrow:7b", name: "sparrow:7b", contextWindow: null, state: "loaded" }], error: null,
    }]);
    const seed = JSON.stringify({ permission: "allow", provider: { examplehost: { name: "Example host" } } });
    expect(JSON.parse(mergeLocalProviders(seed, providers)!)).toEqual({
      permission: "allow",
      provider: { examplehost: { name: "Example host" }, ollama: providers.ollama },
    });
    expect(JSON.parse(mergeLocalProviders(null, providers)!)).toEqual({
      $schema: "https://opencode.ai/config.json", provider: { ollama: providers.ollama },
    });
    // Defined by the settings, under either key: theirs.
    const own = JSON.stringify({ provider: { ollama: { name: "My own" } } });
    expect(mergeLocalProviders(own, providers)).toBe(own);
    expect(mergeLocalProviders(JSON.stringify({ providers: { ollama: {} } }), providers)).toBe(JSON.stringify({ providers: { ollama: {} } }));
    // Nothing to add: the text is not rewritten.
    expect(mergeLocalProviders(seed, {})).toBe(seed);
    expect(mergeLocalProviders(null, {})).toBeNull();
    // Not a JSON object: cannot be merged into.
    expect(mergeLocalProviders("// comments\n{}", providers)).toBeNull();
    expect(mergeLocalProviders("[]", providers)).toBeNull();
    expect([...providerIdsDefinedIn("// comments\n{}")]).toEqual([]);
    expect([...providerIdsDefinedIn(JSON.stringify({ provider: { a: {} }, providers: { b: {} } }))]).toEqual(["a", "b"]);
  });
});

describe("local model catalogue", () => {
  it("lists what running servers list, and remembers it when a server is switched off", async () => {
    const ollama = await fakeServer(OLLAMA);
    const ports = [{ label: "Ollama", port: ollama.port }];
    const catalog = new LocalModelCatalog({ service: service(ports), appDataDir: dir });
    expect(await catalog.list()).toEqual([
      {
        id: "ollama/sparrow:7b", providerSlug: "ollama", endpointId: `default:${ollama.port}`, endpointName: "Ollama",
        model: "sparrow:7b", name: "sparrow:7b", contextWindow: 8192, available: true, state: "loaded",
      },
      {
        id: "ollama/heron:latest", providerSlug: "ollama", endpointId: `default:${ollama.port}`, endpointName: "Ollama",
        model: "heron:latest", name: "heron:latest", contextWindow: null, available: true, state: "not_loaded",
      },
    ]);
    expect(await localInventoryModels(catalog)()).toEqual([
      { id: "ollama/sparrow:7b", label: "sparrow:7b", efforts: null },
      { id: "ollama/heron:latest", label: "heron:latest", efforts: null },
    ]);
    expect(await catalog.resolve("ollama/heron:latest")).toEqual({ endpointId: `default:${ollama.port}`, model: "heron:latest" });

    // The server is switched off and the Bridge restarts: a new catalogue reads what was seen.
    await ollama.close();
    const afterRestart = new LocalModelCatalog({ service: service(ports), appDataDir: dir });
    expect((await afterRestart.list()).map((entry) => [entry.id, entry.available, entry.state])).toEqual([
      ["ollama/sparrow:7b", false, "unknown"],
      ["ollama/heron:latest", false, "unknown"],
    ]);
    expect(await afterRestart.find("ollama/sparrow:7b")).toMatchObject({ available: false, endpointName: "Ollama" });
    // Still matched to its server, so a turn is told to start it.
    expect(await afterRestart.resolve("ollama/sparrow:7b")).toEqual({ endpointId: `default:${ollama.port}`, model: "sparrow:7b" });
    expect(await afterRestart.opencodeProviders()).toEqual({});
  });

  it("forgets a server whose row is gone, and refuses its models in plain words", async () => {
    const router = await fakeServer(LLAMA_ROUTER);
    const local = service([]);
    await local.replaceEndpoints({ endpoints: [{ id: "ep-0a1b2c3d", name: "Shed router", baseUrl: `${router.base}/v1` }] });
    const catalog = new LocalModelCatalog({ service: local, appDataDir: dir });
    expect((await catalog.list()).map((entry) => entry.id)).toContain("local-ep-0a1b2c3d/nest/pipit-2b:Q8");

    await local.replaceEndpoints({ endpoints: [] });
    expect(await catalog.list()).toEqual([]);
    expect(JSON.parse(await readFile(join(dir, LOCAL_MODELS_SEEN_FILE), "utf8"))).toEqual({ version: 1, rows: {} });
    const refusal = await catalog.resolve("local-ep-0a1b2c3d/nest/pipit-2b:Q8").catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(LocalModelLifecycleError);
    expect((refusal as Error).message).toBe(
      'nest/pipit-2b:Q8 cannot be used: the model server it belongs to ("local-ep-0a1b2c3d") is not running, or is no longer set up in Meridian. ' +
        "Start the server, or pick another model.",
    );
  });

  it("is not asked about a model that is not local", async () => {
    const catalog = new LocalModelCatalog({ service: service([]), appDataDir: dir });
    expect(await catalog.resolve("zai/glm-5.3")).toBeNull();
    expect(await catalog.find("zai/glm-5.3")).toBeNull();
  });

  it("leaves a provider id to a folder whose own configuration defines it", async () => {
    const ollama = await fakeServer(OLLAMA);
    const lmstudio = await fakeServer(LM_STUDIO);
    const catalog = new LocalModelCatalog({
      service: service([{ label: "Ollama", port: ollama.port }, { label: "LM Studio", port: lmstudio.port }]), appDataDir: dir,
    });
    expect(Object.keys(await catalog.opencodeProviders())).toEqual(["ollama", "lmstudio"]);
    expect(Object.keys(await catalog.opencodeProviders(JSON.stringify({ provider: { ollama: { name: "Mine" } } })))).toEqual(["lmstudio"]);
  });
});
