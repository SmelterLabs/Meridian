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
  /**
   * Set when the model is started and stopped by commands saved for it (a server
   * that runs one model per process). Such a model is listed even while its
   * server is not running, because starting it is how it is loaded.
   */
  readonly managed?: LocalModelManaged;
}

export interface LocalModelManaged {
  /** Models in one group share hardware: only one of them runs at a time. */
  readonly group: string;
  readonly canStart: boolean;
  readonly canStop: boolean;
  readonly conflictPort: number | null;
}

/** A program Meridian runs: the executable and each argument, passed as they are, with no shell. */
export interface LocalModelProgram {
  readonly executable: string;
  readonly args: readonly string[];
}

/** The commands saved for one model on one server. */
export interface LocalModelCommand {
  readonly endpointId: string;
  /** The model id the server reports once it is started. */
  readonly model: string;
  readonly start: LocalModelProgram | null;
  readonly stop: LocalModelProgram | null;
  readonly group: string;
  /** A port another program uses; something listening on it makes a start ask first. */
  readonly conflictPort: number | null;
}

/** `GET /models/local/commands`. */
export interface LocalModelCommands {
  /** Whether this browser may save commands: only one on the computer the Bridge runs on. */
  readonly editable: boolean;
  readonly commands: readonly LocalModelCommand[];
}

/** `PUT /models/local/commands`: one model's commands, or `command: null` to remove them. */
export interface LocalModelCommandUpdate {
  readonly endpointId: string;
  readonly model: string;
  readonly command: Omit<LocalModelCommand, "endpointId" | "model"> | null;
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
   * The OpenCode provider id of this server's models: a model's canonical id is
   * `opencode:<providerSlug>/<model id>`. The runtime's own name for a server on
   * a default port (`ollama`, `lmstudio`, `llamacpp`), otherwise `local-<row id>`.
   */
  readonly providerSlug: string;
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
