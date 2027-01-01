import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { LocalRuntime } from "../../../../shared/contracts/local-models.js";
import {
  LLAMA_ROUTER, LLAMA_SERVER, LM_STUDIO, OLLAMA, VLLM,
  closeFakeServers, closedPort, fakeServer, type FakeAnswer,
} from "../tests/local-model-servers.js";
import { LOCAL_ENDPOINTS_FILE } from "./endpoints.js";
import { LocalModelsService, type LocalModelsServiceOptions } from "./service.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "meridian-local-models-"));
});

afterEach(async () => {
  await closeFakeServers();
  await rm(dir, { recursive: true, force: true });
});

function service(ports: readonly { label: string; port: number }[], options: Partial<LocalModelsServiceOptions> = {}) {
  return new LocalModelsService({ appDataDir: dir, defaultPorts: ports, log: () => {}, env: {}, ...options });
}

/** Detects one fake server on a "default port" and returns its row. */
async function detectOne(routes: Record<string, FakeAnswer>, label = "Some runtime"): Promise<LocalRuntime> {
  const server = await fakeServer(routes);
  const snapshot = await service([{ label, port: server.port }]).snapshot();
  expect(snapshot.runtimes).toHaveLength(1);
  return snapshot.runtimes[0]!;
}

describe("runtime adapters", () => {
  it("recognises Ollama and reads which models are in memory", async () => {
    const runtime = await detectOne(OLLAMA);
    expect(runtime).toMatchObject({
      kind: "ollama", runtime: "Ollama", name: "Ollama", status: "running", version: "9.8.7", error: null, loopback: true,
      capabilities: { canLoad: true, canUnload: true, loadsOnRequest: true },
    });
    expect(runtime.models).toEqual([
      { id: "sparrow:7b", name: "sparrow:7b", contextWindow: 8192, state: "loaded" },
      { id: "heron:latest", name: "heron:latest", contextWindow: null, state: "not_loaded" },
    ]);
  });

  it("reports Ollama's loaded state as unknown when the running list cannot be read", async () => {
    const runtime = await detectOne({ ...OLLAMA, "/api/ps": { status: 200, body: "<html>" } });
    expect(runtime.status).toBe("running");
    expect(runtime.models.map((model) => model.state)).toEqual(["unknown", "unknown"]);
  });

  it("recognises LM Studio, skips embedding models and prefers the loaded context", async () => {
    const runtime = await detectOne(LM_STUDIO);
    expect(runtime).toMatchObject({
      kind: "lmstudio", runtime: "LM Studio", status: "running", version: null,
      capabilities: { canLoad: true, canUnload: true, loadsOnRequest: true },
    });
    expect(runtime.models).toEqual([
      { id: "aviary/kestrel-12b", name: "Kestrel 12B", contextWindow: 16384, state: "loaded" },
      { id: "aviary/wren-3b", name: "Wren 3B", contextWindow: 32768, state: "not_loaded" },
    ]);
  });

  it("reads an LM Studio build that only has the older model list, without load or unload", async () => {
    const runtime = await detectOne({
      "/api/v0/models": {
        object: "list",
        data: [
          { id: "kestrel-12b", type: "llm", state: "loaded", max_context_length: 131072, loaded_context_length: 8192 },
          { id: "wren-3b", type: "vlm", state: "not-loaded", max_context_length: 32768 },
          { id: "embed-small", type: "embeddings", state: "not-loaded", max_context_length: 2048 },
        ],
      },
    });
    expect(runtime).toMatchObject({ kind: "lmstudio", capabilities: { canLoad: false, canUnload: false, loadsOnRequest: true } });
    expect(runtime.models).toEqual([
      { id: "kestrel-12b", name: "kestrel-12b", contextWindow: 8192, state: "loaded" },
      { id: "wren-3b", name: "wren-3b", contextWindow: 32768, state: "not_loaded" },
    ]);
  });

  it("recognises a llama.cpp server started with one model", async () => {
    const runtime = await detectOne(LLAMA_SERVER);
    expect(runtime).toMatchObject({
      kind: "llamacpp", runtime: "llama.cpp", status: "running", version: "b1234-abcdef0",
      capabilities: { canLoad: false, canUnload: false, loadsOnRequest: false },
    });
    expect(runtime.models).toEqual([{ id: "osprey-9b-q4", name: "osprey-9b-q4", contextWindow: 4096, state: "loaded" }]);
  });

  it("recognises a llama.cpp router and its per-model status", async () => {
    const runtime = await detectOne(LLAMA_ROUTER);
    expect(runtime).toMatchObject({ kind: "llamacpp", capabilities: { canLoad: true, canUnload: true, loadsOnRequest: true } });
    expect(runtime.models).toEqual([
      { id: "nest/osprey-9b:Q4", name: "nest/osprey-9b:Q4", contextWindow: 12288, state: "loaded" },
      { id: "nest/pipit-2b:Q8", name: "nest/pipit-2b:Q8", contextWindow: null, state: "not_loaded" },
      { id: "nest/sleepy-5b:Q4", name: "nest/sleepy-5b:Q4", contextWindow: null, state: "not_loaded" },
    ]);
  });

  it("lists any other OpenAI-compatible server with an unknown loaded state", async () => {
    const runtime = await detectOne({ "/v1/models": { object: "list", data: [{ id: "magpie-large", context_window: 20000 }] } });
    expect(runtime).toMatchObject({
      kind: "generic", runtime: "OpenAI-compatible server", status: "running", version: null,
      capabilities: { canLoad: false, canUnload: false, loadsOnRequest: false },
    });
    expect(runtime.models).toEqual([{ id: "magpie-large", name: "magpie-large", contextWindow: 20000, state: "unknown" }]);
  });

  it("names vLLM from what it serves and reads its context size and version", async () => {
    const runtime = await detectOne(VLLM);
    expect(runtime).toMatchObject({ kind: "generic", runtime: "vLLM", name: "vLLM", version: "0.42.0" });
    expect(runtime.models).toEqual([{ id: "nest/falcon-20b", name: "nest/falcon-20b", contextWindow: 65536, state: "loaded" }]);
  });
});

describe("detection", () => {
  it("reads a refused connection as not running, with no error", async () => {
    const snapshot = await service([{ label: "Ollama", port: await closedPort() }]).snapshot();
    expect(snapshot.runtimes[0]).toMatchObject({
      name: "Ollama", kind: null, runtime: null, status: "not_running", error: null, models: [],
    });
  });

  it("never takes the runtime from the port", async () => {
    // LM Studio answering on the port another runtime publishes.
    const runtime = await detectOne(LM_STUDIO, "Ollama");
    expect(runtime).toMatchObject({ kind: "lmstudio", name: "LM Studio" });
  });

  it("finds two runtimes at once and leaves the silent ports as not running", async () => {
    const ollama = await fakeServer(OLLAMA);
    const llama = await fakeServer(LLAMA_SERVER);
    const snapshot = await service([
      { label: "Ollama", port: ollama.port },
      { label: "LM Studio", port: await closedPort() },
      { label: "llama.cpp", port: llama.port },
    ]).snapshot();
    expect(snapshot.runtimes.map((runtime) => [runtime.id, runtime.kind, runtime.status])).toEqual([
      [`default:${ollama.port}`, "ollama", "running"],
      [expect.stringMatching(/^default:\d+$/), null, "not_running"],
      [`default:${llama.port}`, "llamacpp", "running"],
    ]);
    expect(Date.parse(snapshot.checkedAt)).not.toBeNaN();
  });

  it("does not recognise a server whose bodies are malformed", async () => {
    const junk = { status: 200, body: "{not json" };
    const runtime = await detectOne({
      "/api/version": junk, "/api/tags": junk, "/api/v1/models": junk, "/api/v0/models": junk, "/props": junk, "/v1/models": junk,
    });
    expect(runtime).toMatchObject({ status: "unrecognized", kind: null, models: [], error: { code: "unrecognized" } });
  });

  it("does not take an unrelated web server for a model server", async () => {
    const runtime = await detectOne({
      "/api/version": { version: 3 },
      "/api/tags": { models: "many" },
      "/api/v1/models": { models: [{ name: "no key" }] },
      "/props": { title: "A page" },
      "/v1/models": { data: [] },
    });
    expect(runtime.status).toBe("unrecognized");
  });

  it("keeps only well-formed model ids and numbers from a model list", async () => {
    const runtime = await detectOne({
      "/v1/models": {
        data: [
          { id: "good-model", context_length: 4096 },
          { id: "good-model", context_length: 1 },
          { id: 42 },
          { id: "bad\u0007bell" },
          { id: "x".repeat(600) },
          "not a row",
          { id: "odd-context", context_length: "8192" },
          { id: "negative-context", context_length: -5 },
        ],
      },
    });
    expect(runtime.models).toEqual([
      { id: "good-model", name: "good-model", contextWindow: 4096, state: "unknown" },
      { id: "odd-context", name: "odd-context", contextWindow: null, state: "unknown" },
      { id: "negative-context", name: "negative-context", contextWindow: null, state: "unknown" },
    ]);
  });

  it("refuses a redirect and never contacts the address it points at", async () => {
    const elsewhere = await fakeServer(OLLAMA);
    const redirecting = await fakeServer((req) => ({ status: 302, headers: { Location: `${elsewhere.base}${req.url}` } }));
    const snapshot = await service([{ label: "Ollama", port: redirecting.port }]).snapshot();
    expect(snapshot.runtimes[0]).toMatchObject({ status: "unrecognized", kind: null, error: { code: "redirect_refused" } });
    expect(redirecting.requests.length).toBeGreaterThan(0);
    expect(elsewhere.requests).toEqual([]);
  });

  it("gives up on a server that accepts the connection and never answers", async () => {
    const slow = await fakeServer(() => "hang");
    const started = Date.now();
    const snapshot = await service([{ label: "vLLM", port: slow.port }], { probeTimeoutMs: 150 }).snapshot();
    expect(snapshot.runtimes[0]).toMatchObject({ status: "unreachable", error: { code: "unreachable" } });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("does not wait for a slow server before reporting a fast one", async () => {
    const slow = await fakeServer(() => "hang");
    const fast = await fakeServer(OLLAMA);
    const started = Date.now();
    const snapshot = await service(
      [{ label: "vLLM", port: slow.port }, { label: "Ollama", port: fast.port }],
      { probeTimeoutMs: 200 },
    ).snapshot();
    expect(snapshot.runtimes.map((runtime) => runtime.status)).toEqual(["unreachable", "running"]);
    // In parallel: about one timeout, not one per server per request.
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("reuses an answer for a few seconds and asks again on refresh", async () => {
    const server = await fakeServer(OLLAMA);
    let now = 1_000_000;
    const local = service([{ label: "Ollama", port: server.port }], { now: () => now });
    await local.snapshot();
    const asked = server.requests.length;
    await local.snapshot();
    expect(server.requests.length).toBe(asked);
    await local.snapshot({ refresh: true });
    expect(server.requests.length).toBe(asked * 2);
    now += 6000;
    await local.snapshot();
    expect(server.requests.length).toBe(asked * 3);
  });
});

describe("endpoints the user added", () => {
  it("lists a saved endpoint under its own name and replaces the default on the same port", async () => {
    const server = await fakeServer(OLLAMA);
    const local = service([{ label: "Ollama", port: server.port }]);
    const snapshot = await local.replaceEndpoints({ endpoints: [{ name: "Desk tower", baseUrl: `${server.base}/v1/` }] });
    expect(snapshot.endpoints).toEqual([
      { id: expect.stringMatching(/^ep-[0-9a-f]{8}$/), name: "Desk tower", baseUrl: `${server.base}/v1`, apiKeyEnv: null, hasApiKey: false },
    ]);
    expect(snapshot.runtimes).toHaveLength(1);
    expect(snapshot.runtimes[0]).toMatchObject({
      id: snapshot.endpoints[0]!.id, source: "endpoint", name: "Desk tower", runtime: "Ollama", kind: "ollama", status: "running",
    });
    // Saved to disk: a new service reads it back.
    const again = await service([]).snapshot();
    expect(again.endpoints.map((endpoint) => endpoint.name)).toEqual(["Desk tower"]);
  });

  it("sends the key from the named variable and never returns it", async () => {
    const secret = "invented-key-for-this-test";
    const server = await fakeServer((req) =>
      req.headers.authorization === `Bearer ${secret}`
        ? (LLAMA_SERVER as Record<string, FakeAnswer>)[(req.url ?? "").split("?")[0]!]
        : { status: 401, body: '{"error":"key required"}' });

    const withoutKey = await service([{ label: "llama.cpp", port: server.port }]).snapshot();
    expect(withoutKey.runtimes[0]).toMatchObject({ status: "needs_key", error: { code: "needs_key" } });

    const local = service([], { env: { MERIDIAN_LOCAL_MODEL_DEMO: secret } });
    const snapshot = await local.replaceEndpoints({
      endpoints: [{ name: "Keyed", baseUrl: server.base, apiKeyEnv: "MERIDIAN_LOCAL_MODEL_DEMO" }],
    });
    expect(snapshot.runtimes[0]).toMatchObject({ status: "running", kind: "llamacpp" });
    expect(snapshot.endpoints[0]).toMatchObject({ apiKeyEnv: "MERIDIAN_LOCAL_MODEL_DEMO", hasApiKey: true });
    expect(JSON.stringify(snapshot)).not.toContain(secret);
  });

  it("never reads, sends or reports on another variable of this computer, even one named in the saved file", async () => {
    const server = await fakeServer(OLLAMA);
    await writeFile(join(dir, LOCAL_ENDPOINTS_FILE), JSON.stringify({
      version: 1, endpoints: [{ id: "ep-old", name: "Old", baseUrl: `${server.base}/v1`, apiKeyEnv: "OPENAI_API_KEY" }],
    }));
    const read: string[] = [];
    const env = new Proxy({ OPENAI_API_KEY: "invented-secret" } as NodeJS.ProcessEnv, {
      get: (target, name) => { read.push(String(name)); return target[String(name)]; },
    });
    const local = service([], { env });
    const snapshot = await local.snapshot();
    expect(snapshot.endpoints).toEqual([{ id: "ep-old", name: "Old", baseUrl: `${server.base}/v1`, apiKeyEnv: null, hasApiKey: false }]);
    expect(snapshot.runtimes[0]).toMatchObject({ status: "running" });
    expect(server.authorizations.every((value) => value === undefined)).toBe(true);
    await expect(local.replaceEndpoints({ endpoints: [{ name: "New", baseUrl: server.base, apiKeyEnv: "OPENAI_API_KEY" }] })).rejects.toThrow("MERIDIAN_LOCAL_MODEL_");
    // The name is checked where the key is read, whatever row asks for it.
    expect((local as unknown as { apiKeyFor(name: string): string | undefined }).apiKeyFor("OPENAI_API_KEY")).toBeUndefined();
    expect(read).toEqual([]);
  });

  it("pins a host name to the addresses it was checked against", async () => {
    const server = await fakeServer(OLLAMA);
    const lookups: string[] = [];
    const local = service([], {
      resolveHost: async (hostname) => {
        lookups.push(hostname);
        return [{ address: "127.0.0.1", family: 4 }];
      },
    });
    const snapshot = await local.replaceEndpoints({
      endpoints: [{ name: "Named", baseUrl: `http://models.example.test:${server.port}/v1` }],
    });
    expect(snapshot.runtimes[0]).toMatchObject({ status: "running", kind: "ollama", loopback: false });
    // Resolved once for the probe, though the probe made several requests.
    expect(lookups).toEqual(["models.example.test"]);
    expect(server.requests.length).toBeGreaterThan(1);
  });

  it("refuses a host name that resolves to a link-local address, without contacting it", async () => {
    const server = await fakeServer(OLLAMA);
    const local = service([], {
      resolveHost: async () => [{ address: "127.0.0.1", family: 4 }, { address: "169.254.169.254", family: 4 }],
    });
    const snapshot = await local.replaceEndpoints({
      endpoints: [{ name: "Metadata", baseUrl: `http://models.example.test:${server.port}/v1` }],
    });
    expect(snapshot.runtimes[0]).toMatchObject({ status: "blocked", error: { code: "blocked_address" }, models: [] });
    expect(server.requests).toEqual([]);
  });

  it("reports a host name that does not resolve as unreachable", async () => {
    const local = service([], { resolveHost: async () => { throw Object.assign(new Error("no such host"), { code: "ENOTFOUND" }); } });
    const snapshot = await local.replaceEndpoints({ endpoints: [{ name: "Gone", baseUrl: "http://models.example.test:9/v1" }] });
    expect(snapshot.runtimes[0]).toMatchObject({ status: "unreachable", error: { code: "unresolved" } });
  });

  it("asks a server under a path prefix at that prefix", async () => {
    const server = await fakeServer({ "/gateway/v1/models": { data: [{ id: "magpie-large" }] } });
    const snapshot = await service([]).replaceEndpoints({ endpoints: [{ name: "Behind a prefix", baseUrl: `${server.base}/gateway/v1` }] });
    expect(snapshot.runtimes[0]).toMatchObject({ status: "running", kind: "generic", baseUrl: `${server.base}/gateway/v1` });
    expect(server.requests).toContain("GET /gateway/api/version");
  });
});
