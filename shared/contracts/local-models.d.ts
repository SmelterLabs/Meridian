/** Wire shapes for model servers on the user's own computer (`/models/local`). */

/**
 * Which server answered, decided by what it says about itself and never by its port.
 * `generic` is any other OpenAI-compatible server (vLLM among them).
 */
export type LocalRuntimeKind = "ollama" | "lmstudio" | "llamacpp" | "generic";

/**
 * - `running`: a model server answered and was recognised.
 * - `not_running`: the connection was refused. Nothing listens there; this is not an error.
 * - `unreachable`: no answer in time, or the connection failed another way.
 * - `needs_key`: the server refused every request for want of an API key.
 * - `unrecognized`: something answered, but not as a model server.
 * - `blocked`: the address is one Meridian refuses to contact.
 */
export type LocalRuntimeStatus =
  | "running"
  | "not_running"
  | "unreachable"
  | "needs_key"
  | "unrecognized"
  | "blocked";

/** `unknown` when the server does not say which of its models are in memory. */
export type LocalModelLoadState = "loaded" | "not_loaded" | "unknown";

export interface LocalModel {
  /** The id the server's OpenAI-compatible API accepts. */
  readonly id: string;
  /** The server's display name for the model, or the id when it has none. */
  readonly name: string;
  /** Tokens. For a loaded model, the context it was loaded with. Null when the server reports none. */
  readonly contextWindow: number | null;
  readonly state: LocalModelLoadState;
}

export interface LocalRuntimeCapabilities {
  /** The server has a request that loads a named model. */
  readonly canLoad: boolean;
  /** The server has a request that unloads a named model. */
  readonly canUnload: boolean;
  /** A chat request for a model that is not loaded loads it (with the server's default settings). */
  readonly loadsOnRequest: boolean;
}

export interface LocalRuntimeError {
  readonly code: string;
  readonly message: string;
}

export interface LocalRuntime {
  /** `default:<port>` for a default port, otherwise the saved endpoint's id. */
  readonly id: string;
  readonly source: "default" | "endpoint";
  /**
   * The key of the provider Meridian writes into OpenCode's settings for this server, so a model here is
   * `opencode:<providerId>/<model id>`. The same whether or not the server is answering
   * (`shared/local-model-id.js`).
   */
  readonly providerId: string;
  /** The saved endpoint's name, else the recognised runtime, else the runtime that publishes this port. */
  readonly name: string;
  /** The recognised runtime's own name ("Ollama", "vLLM"). Null until something is recognised. */
  readonly runtime: string | null;
  readonly kind: LocalRuntimeKind | null;
  /** The OpenAI-compatible base URL. */
  readonly baseUrl: string;
  readonly loopback: boolean;
  readonly status: LocalRuntimeStatus;
  readonly version: string | null;
  readonly capabilities: LocalRuntimeCapabilities;
  readonly models: readonly LocalModel[];
  readonly error: LocalRuntimeError | null;
}

/** A server the user added. The key itself is never stored or returned, only where to find it. */
export interface LocalEndpoint {
  readonly id: string;
  readonly name: string;
  readonly baseUrl: string;
  /** Name of the environment variable that holds the API key, when the server needs one. */
  readonly apiKeyEnv: string | null;
  /** Whether that variable is set where the Bridge runs. */
  readonly hasApiKey: boolean;
}

export interface LocalModelsSnapshot {
  /** ISO time the servers were last asked. */
  readonly checkedAt: string;
  readonly runtimes: readonly LocalRuntime[];
  readonly endpoints: readonly LocalEndpoint[];
}

/**
 * A server Meridian can name models of: one that lists its models now, or one that is not answering but
 * listed models the last time it did.
 */
export interface LocalModelServer {
  readonly providerId: string;
  /** The `LocalRuntime.id` this is. */
  readonly runtimeId: string;
  readonly name: string;
  /** The OpenAI-compatible base URL. */
  readonly baseUrl: string;
  /** Name of the environment variable that holds the API key, when one is set for this server. */
  readonly apiKeyEnv: string | null;
  readonly status: LocalRuntimeStatus;
  /** True when `models` is what the server lists now; false when it is what it listed last. */
  readonly available: boolean;
  readonly models: readonly LocalModel[];
}

/** One row of `PUT /models/local/endpoints`. A row without an `id` is new. */
export interface LocalEndpointInput {
  readonly id?: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly apiKeyEnv?: string | null;
}

/** The body of `PUT /models/local/endpoints`: the whole list, replacing the saved one. */
export interface LocalEndpointsUpdate {
  readonly endpoints: readonly LocalEndpointInput[];
}
