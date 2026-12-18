import { describe, expect, it } from "vitest";

import type { LocalModelServer } from "../../../../shared/contracts/local-models.js";
import {
  isLocalModel, isLocalProviderId, localModelId, localProviderIdForEndpoint, parseLocalModel, parseLocalModelId,
} from "../../../../shared/local-model-id.js";
import { localModelProblem, opencodeProvidersFor, outputLimitFor, withLocalProviders } from "./opencode-providers.js";

function server(fields: Partial<LocalModelServer> = {}): LocalModelServer {
  return {
    providerId: "ollama",
    runtimeId: "default:11434",
    name: "Ollama",
    baseUrl: "http://127.0.0.1:11434/v1",
    apiKeyEnv: null,
    status: "running",
    available: true,
    models: [
      { id: "sparrow:7b", name: "sparrow:7b", contextWindow: 8192, state: "loaded" },
      { id: "heron:latest", name: "heron:latest", contextWindow: null, state: "not_loaded" },
    ],
    ...fields,
  };
}

const SAVED = server({
  providerId: "local-ep-1a2b3c4d",
  runtimeId: "ep-1a2b3c4d",
  name: "Workshop box",
  baseUrl: "http://192.168.50.20:9000/v1",
  apiKeyEnv: "WORKSHOP_KEY",
  models: [{ id: "nest/falcon-20b", name: "Falcon 20B", contextWindow: 65536, state: "unknown" }],
});

describe("local model ids", () => {
  it("names a server by its default port's runtime or by its saved endpoint", () => {
    expect(localProviderIdForEndpoint("ep-1A2B3C4D")).toBe("local-ep-1a2b3c4d");
    for (const id of ["ollama", "lmstudio", "llamacpp", "vllm", "local-ep-1a2b3c4d", "local-port-4321"]) {
      expect(isLocalProviderId(id)).toBe(true);
    }
    // `llama.cpp` is a retired provider id, and a provider that is merely called local is not one of these.
    for (const id of ["llama.cpp", "local", "local-", "zai", "openrouter", "", null, undefined]) {
      expect(isLocalProviderId(id)).toBe(false);
    }
  });

  it("keeps a model id exactly as the server reports it", () => {
    expect(localModelId("ollama", "sparrow:7b")).toBe("opencode:ollama/sparrow:7b");
    expect(parseLocalModelId("opencode:ollama/sparrow:7b")).toEqual({ providerId: "ollama", modelId: "sparrow:7b" });
    expect(parseLocalModelId("opencode:local-ep-1a2b3c4d/nest/falcon-20b:Q4"))
      .toEqual({ providerId: "local-ep-1a2b3c4d", modelId: "nest/falcon-20b:Q4" });
    expect(parseLocalModel("lmstudio/aviary/kestrel-12b")).toEqual({ providerId: "lmstudio", modelId: "aviary/kestrel-12b" });
  });

  it("tells a local model from every other kind", () => {
    expect(isLocalModel("opencode", "ollama/sparrow:7b")).toBe(true);
    expect(isLocalModel("opencode", "zai/glm-5.3")).toBe(false);
    expect(isLocalModel("opencode", "ollama/")).toBe(false);
    expect(isLocalModel("opencode", "ollama")).toBe(false);
    // Only OpenCode runs local models: the same text under another CLI is that CLI's own model.
    expect(isLocalModel("codex", "ollama/sparrow:7b")).toBe(false);
    expect(isLocalModel(undefined, undefined)).toBe(false);
    expect(parseLocalModelId("claude:claude-opus-5-5")).toBeNull();
    expect(parseLocalModelId("ollama/sparrow:7b")).toBeNull();
    expect(parseLocalModelId("opencode:zai/glm-5.3")).toBeNull();
  });
});

describe("OpenCode providers for local servers", () => {
  it("writes one OpenAI-compatible provider for one server, with a context limit only where one is known", () => {
    expect(opencodeProvidersFor([server()])).toEqual({
      ollama: {
        npm: "@ai-sdk/openai-compatible",
        name: "Ollama",
        options: { baseURL: "http://127.0.0.1:11434/v1" },
        models: {
          "sparrow:7b": { name: "sparrow:7b", limit: { context: 8192, output: 2048 } },
          "heron:latest": { name: "heron:latest" },
        },
      },
    });
  });

  it("writes one provider per server and names the key's variable, never the key", () => {
    const providers = opencodeProvidersFor([server(), SAVED]);
    expect(Object.keys(providers)).toEqual(["ollama", "local-ep-1a2b3c4d"]);
    expect(providers["local-ep-1a2b3c4d"]).toEqual({
      npm: "@ai-sdk/openai-compatible",
      name: "Workshop box",
      options: { baseURL: "http://192.168.50.20:9000/v1", apiKey: "{env:WORKSHOP_KEY}" },
      models: { "nest/falcon-20b": { name: "Falcon 20B", limit: { context: 65536, output: 8192 } } },
    });
    expect(opencodeProvidersFor([])).toEqual({});
  });

  it("reserves a quarter of a context window for the reply, at most 8192 tokens", () => {
    expect(outputLimitFor(4096)).toBe(1024);
    expect(outputLimitFor(32768)).toBe(8192);
    expect(outputLimitFor(1_000_000)).toBe(8192);
    expect(outputLimitFor(2)).toBe(1);
  });
});

describe("local providers in OpenCode settings", () => {
  const providers = opencodeProvidersFor([server()]);
  const read = (text: string | null) => JSON.parse(text ?? "null") as { provider: Record<string, { name?: string }>; permission?: string; $schema?: string };

  it("writes nothing when there is nothing to write", () => {
    expect(withLocalProviders(null, {}, "generated")).toBeNull();
    expect(withLocalProviders(null, {}, "authored")).toBeNull();
  });

  it("starts a settings file when there is none", () => {
    const made = read(withLocalProviders(null, providers, "generated"));
    expect(made.$schema).toBe("https://opencode.ai/config.json");
    expect(Object.keys(made.provider)).toEqual(["ollama"]);
  });

  it("adds to a settings file someone wrote without changing what it says", () => {
    const authored = '{"permission":"allow","provider":{"zai":{"name":"Z"},"ollama":{"name":"Mine"}}}\n';
    expect(withLocalProviders(authored, {}, "authored")).toBe(authored);
    const merged = read(withLocalProviders(authored, opencodeProvidersFor([server(), SAVED]), "authored"));
    expect(merged.permission).toBe("allow");
    expect(merged.provider.zai).toEqual({ name: "Z" });
    // The file's own provider of the same id wins.
    expect(merged.provider.ollama).toEqual({ name: "Mine" });
    expect(merged.provider["local-ep-1a2b3c4d"]?.name).toBe("Workshop box");
  });

  it("replaces the local providers an earlier start wrote and keeps the rest", () => {
    const earlier = withLocalProviders('{"permission":"allow","provider":{"zai":{"name":"Z"}}}', opencodeProvidersFor([server(), SAVED]), "authored")!;
    const now = read(withLocalProviders(earlier, opencodeProvidersFor([server({ name: "Ollama again" })]), "generated"));
    expect(Object.keys(now.provider).sort()).toEqual(["ollama", "zai"]);
    expect(now.provider.ollama?.name).toBe("Ollama again");
    expect(now.permission).toBe("allow");
    // Nothing changed: the same text comes back, so the file is not rewritten.
    expect(withLocalProviders(earlier, opencodeProvidersFor([server(), SAVED]), "generated")).toBe(earlier);
    // No server left: the stale providers go.
    expect(Object.keys(read(withLocalProviders(earlier, {}, "generated")).provider)).toEqual(["zai"]);
  });

  it("leaves settings it cannot read as JSON alone", () => {
    const commented = '{ // my notes\n "provider": {} }';
    expect(withLocalProviders(commented, providers, "generated")).toBe(commented);
    expect(withLocalProviders(commented, providers, "authored")).toBe(commented);
  });
});

describe("why a local model cannot answer", () => {
  it("says nothing for a model that can, and for any model that is not local", () => {
    expect(localModelProblem([server()], "opencode:ollama/sparrow:7b")).toBeNull();
    expect(localModelProblem([], "opencode:zai/glm-5.3")).toBeNull();
    expect(localModelProblem([], "claude:claude-opus-5-5")).toBeNull();
  });

  it("names the server and the model and says what to do when the server is off", () => {
    const off = server({ status: "not_running", available: false });
    expect(localModelProblem([off], "opencode:ollama/sparrow:7b"))
      .toBe("Ollama is not running, so sparrow:7b cannot answer. Start Ollama, then send your message again.");
  });

  it("tells a server that does not answer, or wants a key, from one that is off", () => {
    expect(localModelProblem([server({ status: "unreachable", available: false })], "opencode:ollama/sparrow:7b"))
      .toBe("Ollama is not answering, so sparrow:7b cannot answer. Check that Ollama is running, then send your message again.");
    const locked = { ...SAVED, status: "needs_key" as const, available: false };
    expect(localModelProblem([locked], "opencode:local-ep-1a2b3c4d/nest/falcon-20b"))
      .toContain("Workshop box asks for an API key, so Falcon 20B cannot answer.");
  });

  it("says when the server no longer has the model, or is no longer known", () => {
    expect(localModelProblem([server()], "opencode:ollama/owl:3b"))
      .toBe("Ollama no longer has the model owl:3b. Add it to Ollama again, or pick another model, then send your message again.");
    expect(localModelProblem([], "opencode:vllm/nest/falcon-20b")).toContain("nest/falcon-20b runs on a model server on this computer that Meridian no longer finds.");
  });
});
