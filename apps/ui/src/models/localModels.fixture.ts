import type { LocalModelPlan, LocalModelProgress } from "../../../../shared/contracts/local-model-lifecycle";
import type { LocalModelsSnapshot, LocalRuntime } from "../../../../shared/contracts/local-models";

/**
 * Invented model servers for tests: one running Ollama with a loaded and an
 * unloaded model, one saved endpoint that cannot change what it serves, and a
 * default port with nothing on it.
 */
const base = {
  loopback: true, version: null, error: null,
  capabilities: { canLoad: false, canUnload: false, loadsOnRequest: false },
} satisfies Partial<LocalRuntime>;

export const NEST: LocalRuntime = {
  ...base, id: "default:11434", source: "default", providerSlug: "ollama", name: "Ollama", runtime: "Ollama", kind: "ollama",
  baseUrl: "http://127.0.0.1:11434/v1", status: "running", version: "9.8.7",
  capabilities: { canLoad: true, canUnload: true, loadsOnRequest: true },
  models: [
    { id: "sparrow:7b", name: "sparrow:7b", contextWindow: 8192, state: "loaded" },
    { id: "heron:latest", name: "heron:latest", contextWindow: null, state: "not_loaded" },
  ],
};

export const SHED: LocalRuntime = {
  ...base, id: "ep-0a1b2c3d", source: "endpoint", providerSlug: "local-ep-0a1b2c3d", name: "Shed server",
  runtime: "OpenAI-compatible server", kind: "generic", baseUrl: "http://192.168.1.20:9000/v1", loopback: false, status: "running",
  models: [{ id: "magpie-large", name: "magpie-large", contextWindow: 20000, state: "unknown" }],
};

export const SILENT_PORT: LocalRuntime = {
  ...base, id: "default:1234", source: "default", providerSlug: "local-default-1234", name: "LM Studio", runtime: null, kind: null,
  baseUrl: "http://127.0.0.1:1234/v1", status: "not_running", models: [],
};

export const SNAPSHOT: LocalModelsSnapshot = {
  checkedAt: "2030-01-01T00:00:00.000Z",
  runtimes: [NEST, SILENT_PORT, SHED],
  endpoints: [{ id: "ep-0a1b2c3d", name: "Shed server", baseUrl: "http://192.168.1.20:9000/v1", apiKeyEnv: null, hasApiKey: false }],
};

/** The chat's model list with those servers' models, and one remembered from a server that is off. */
export const CHAT_MODELS = [
  { id: "claude:claude-opus-5-5", label: "Opus 5.5", efforts: ["low", "medium", "high"] },
  { id: "opencode:zai/glm-5.3", label: "GLM 5.3", efforts: ["low", "high", "max", "default"] },
  { id: "opencode:ollama/sparrow:7b", label: "sparrow:7b", local: { endpointId: "default:11434", endpointName: "Ollama", available: true } },
  { id: "opencode:ollama/heron:latest", label: "heron:latest", local: { endpointId: "default:11434", endpointName: "Ollama", available: true } },
  { id: "opencode:local-ep-0a1b2c3d/magpie-large", label: "magpie-large", local: { endpointId: "ep-0a1b2c3d", endpointName: "Shed server", available: true } },
  { id: "opencode:lmstudio/aviary/wren-3b", label: "Wren 3B", local: { endpointId: "default:1234", endpointName: "LM Studio", available: false } },
];

export function plan(overrides: Partial<LocalModelPlan> = {}): LocalModelPlan {
  return {
    token: "token-1", endpointId: "default:11434", endpointName: "Ollama", model: "heron:latest", action: "swap",
    loaded: ["sparrow:7b"], unload: ["sparrow:7b"], load: "heron:latest", activeTurns: [], needsAllowActiveTurns: false,
    blocked: null, message: "Ollama will unload sparrow:7b, then load heron:latest.", ...overrides,
  };
}

export function progress(phase: LocalModelProgress["phase"], model: string | null, message = ""): LocalModelProgress {
  return { operationId: "op-1", endpointId: "default:11434", endpointName: "Ollama", phase, model, message, at: "2030-01-01T00:00:01.000Z" };
}
