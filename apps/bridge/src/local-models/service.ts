/**
 * Finds the model servers running on this computer and lists their models.
 *
 * It asks the loopback ports the supported runtimes publish as their defaults,
 * plus the servers the user added, all at once. What answers is recognised
 * from what it says about itself: the port a server listens on says nothing
 * about which server it is. Nothing here decides to load or unload a model:
 * `open` hands the lifecycle engine one server to read and to send its load and
 * unload requests to, through the same checked address.
 */
import type {
  LocalModelCommand,
  LocalEndpoint,
  LocalModelsSnapshot,
  LocalRuntime,
  LocalRuntimeError,
  LocalRuntimeStatus,
} from "../../../../shared/contracts/local-models.js";
import { NO_CAPABILITIES, ProbeClient, type RuntimeAdapter, type RuntimeIo } from "./adapter.js";
import { genericAdapter } from "./adapters/generic.js";
import { llamacppAdapter } from "./adapters/llamacpp.js";
import { lmstudioAdapter } from "./adapters/lmstudio.js";
import { ollamaAdapter } from "./adapters/ollama.js";
import { BlockedAddressError, endpointPaths, isLoopbackUrl } from "./address.js";
import { LocalModelCommandStore } from "./commands.js";
import { LocalEndpointStore, isLocalModelKeyVariable, parseEndpointsUpdate, type StoredEndpoint } from "./endpoints.js";
import { assignProviderSlugs, rowProviderSlug, withoutConfigPlaceholders } from "./provider.js";
import { PROBE_TIMEOUT_MS, pinAddresses, safeGet, safeRequest, type GetResult, type PinnedAddress, type ResolveHost } from "./http.js";

/**
 * Tried in this order, and the first to recognise the server wins. Ollama and
 * LM Studio also answer the OpenAI-compatible model list, so the generic
 * adapter must come last.
 */
export const RUNTIME_ADAPTERS: readonly RuntimeAdapter[] = [ollamaAdapter, lmstudioAdapter, llamacppAdapter, genericAdapter];

export interface DefaultRuntimePort {
  /** The runtime that publishes this port as its default. Used as the row's name until something answers. */
  readonly label: string;
  readonly port: number;
}

/** The default ports the supported runtimes document. Only `127.0.0.1` is asked. */
export const DEFAULT_RUNTIME_PORTS: readonly DefaultRuntimePort[] = [
  { label: "Ollama", port: 11434 },
  { label: "LM Studio", port: 1234 },
  { label: "llama.cpp", port: 8080 },
  { label: "vLLM", port: 8000 },
];

/** How long one answer is reused before the servers are asked again. */
export const LOCAL_MODELS_CACHE_MS = 5000;

export interface LocalModelsServiceOptions {
  readonly appDataDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly log?: (message: string) => void;
  readonly now?: () => number;
  readonly cacheMs?: number;
  readonly probeTimeoutMs?: number;
  readonly defaultPorts?: readonly DefaultRuntimePort[];
  readonly resolveHost?: ResolveHost;
}

/** One server, held open for a load or an unload: its address is resolved and checked once. */
export interface RuntimeHandle {
  /** Asks the server again and says what it is and which of its models are loaded. */
  inspect(): Promise<LocalRuntime>;
  /** The adapter that recognised the server at the last `inspect`, with its requests. */
  adapter(): RuntimeAdapter | null;
  readonly io: RuntimeIo;
}

interface ProbeTarget {
  readonly id: string;
  readonly source: "default" | "endpoint";
  readonly label: string;
  readonly baseUrl: string;
  readonly apiKeyEnv: string | null;
}

const ERRORS: Record<Exclude<LocalRuntimeStatus, "running" | "not_running">, LocalRuntimeError> = {
  unreachable: { code: "unreachable", message: "The server did not answer in time." },
  needs_key: { code: "needs_key", message: "The server asks for an API key." },
  unrecognized: { code: "unrecognized", message: "Something answers at this address, but not as a model server." },
  blocked: { code: "blocked_address", message: "Endpoint address is not supported." },
};

/** What a server that no adapter recognised is, judged from every answer it gave. */
function statusOfUnrecognized(results: readonly GetResult[]): { status: LocalRuntimeStatus; error: LocalRuntimeError | null } {
  if (results.length > 0 && results.every((result) => result.kind === "refused")) {
    return { status: "not_running", error: null };
  }
  const answered = results.filter((result) => result.kind !== "refused" && result.kind !== "timeout" && result.kind !== "error");
  if (answered.length === 0) return { status: "unreachable", error: ERRORS.unreachable };
  if (answered.some((result) => result.kind === "auth") && !answered.some((result) => result.kind === "ok")) {
    return { status: "needs_key", error: ERRORS.needs_key };
  }
  if (answered.every((result) => result.kind === "redirect")) {
    return {
      status: "unrecognized",
      error: { code: "redirect_refused", message: "The server answered with a redirect, which is not followed." },
    };
  }
  return { status: "unrecognized", error: ERRORS.unrecognized };
}

/**
 * `runtime` with the models that have saved commands on it marked `managed`.
 * Such a model is listed even while its server is off: starting it is how it
 * is loaded, so it is a model of that server either way. It reads `loaded`
 * only while the server serves exactly it.
 */
export function withManagedModels(runtime: LocalRuntime, commands: readonly LocalModelCommand[]): LocalRuntime {
  const mine = commands.filter((entry) => entry.endpointId === runtime.id);
  if (mine.length === 0) return runtime;
  const serving = runtime.status === "running" && runtime.models.length === 1 ? runtime.models[0]!.id : null;
  const managed = (entry: LocalModelCommand) => ({
    group: entry.group, canStart: entry.start !== null, canStop: entry.stop !== null, conflictPort: entry.conflictPort,
  });
  const models = runtime.models.map((model) => {
    const entry = mine.find((row) => row.model === model.id);
    return entry ? { ...model, state: model.id === serving ? "loaded" as const : "not_loaded" as const, managed: managed(entry) } : model;
  });
  for (const entry of mine) {
    if (models.some((model) => model.id === entry.model)) continue;
    models.push({ id: entry.model, name: entry.model, contextWindow: null, state: "not_loaded", managed: managed(entry) });
  }
  return { ...runtime, models };
}

export class LocalModelsService {
  /** The start and stop commands saved for models; the lifecycle engine runs them. */
  readonly commands: LocalModelCommandStore;
  private readonly store: LocalEndpointStore;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly cacheMs: number;
  private readonly probeTimeoutMs: number;
  private readonly defaultPorts: readonly DefaultRuntimePort[];
  private readonly resolveHost: ResolveHost | undefined;
  private cached: { readonly at: number; readonly snapshot: LocalModelsSnapshot } | null = null;
  private inFlight: Promise<LocalModelsSnapshot> | null = null;
  /** Raised by every endpoint change, so an answer gathered before it is never cached after it. */
  private generation = 0;

  constructor(options: LocalModelsServiceOptions) {
    this.store = new LocalEndpointStore(options.appDataDir, options.log ? { log: options.log } : {});
    this.commands = new LocalModelCommandStore(options.appDataDir, options.log ? { log: options.log } : {});
    this.env = options.env ?? process.env;
    this.now = options.now ?? Date.now;
    this.cacheMs = options.cacheMs ?? LOCAL_MODELS_CACHE_MS;
    this.probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
    this.defaultPorts = options.defaultPorts ?? DEFAULT_RUNTIME_PORTS;
    this.resolveHost = options.resolveHost;
  }

  /** The runtimes and their models. Reuses an answer a few seconds old unless `refresh` is set. */
  snapshot(options: { readonly refresh?: boolean } = {}): Promise<LocalModelsSnapshot> {
    if (!options.refresh && this.cached && this.now() - this.cached.at < this.cacheMs) {
      return Promise.resolve(this.cached.snapshot);
    }
    if (this.inFlight) return this.inFlight;
    const generation = this.generation;
    const run = this.detect().then((snapshot) => {
      if (generation === this.generation) this.cached = { at: this.now(), snapshot };
      return snapshot;
    }).finally(() => {
      if (this.inFlight === run) this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  /** Saves a whole replacement list of endpoints, then asks every server again. Throws `LocalEndpointsInputError`. */
  async replaceEndpoints(body: unknown): Promise<LocalModelsSnapshot> {
    const next = parseEndpointsUpdate(body);
    await this.store.replace(next);
    // Commands saved for a server that is no longer listed would run against nothing.
    await this.commands.prune(new Set(this.targets(next).map((target) => target.id)));
    this.invalidate();
    return this.snapshot({ refresh: true });
  }

  /** The server rows that exist now: the default ports not taken by a saved endpoint, and the saved endpoints. */
  async rows(): Promise<{ readonly id: string; readonly baseUrl: string; readonly name: string }[]> {
    return this.targets(await this.store.list()).map((target) => ({ id: target.id, baseUrl: target.baseUrl, name: target.label }));
  }

  /** Drops the reused answer: the next read asks every server again. Called after a load or an unload. */
  invalidate(): void {
    this.generation += 1;
    this.cached = null;
    this.inFlight = null;
  }

  /**
   * One server by its row id (`default:<port>` or a saved endpoint's id), for the lifecycle engine.
   * Null when there is no such row.
   */
  async open(id: string): Promise<RuntimeHandle | null> {
    const target = this.targets(await this.store.list()).find((candidate) => candidate.id === id);
    if (!target) return null;
    const paths = endpointPaths(target.baseUrl);
    let pinned: { readonly addresses: readonly PinnedAddress[] | null } | null = null;
    let adapter: RuntimeAdapter | null = null;
    return {
      inspect: async () => {
        const probed = await this.probe(target);
        adapter = RUNTIME_ADAPTERS.find((candidate) => candidate.kind === probed.runtime.kind) ?? null;
        if (probed.addresses !== undefined) pinned = { addresses: probed.addresses };
        return probed.runtime;
      },
      adapter: () => adapter,
      io: {
        probe: () => pinned === null
          ? new ProbeClient(paths.root, paths.openaiBase, async () => ({ kind: "error", code: "ENOTCHECKED" }))
          : this.client(target, pinned.addresses),
        post: async (path, body, options) => {
          // Only ever to the address the last read of this server was checked against.
          if (pinned === null) return { kind: "error", code: "ENOTCHECKED" };
          const apiKey = this.apiKeyFor(target.apiKeyEnv);
          return safeRequest(paths.root + path, {
            method: "POST", body, addresses: pinned.addresses, timeoutMs: options.timeoutMs,
            ...(options.signal ? { signal: options.signal } : {}),
            ...(apiKey ? { apiKey } : {}),
          });
        },
      },
    };
  }

  private async detect(): Promise<LocalModelsSnapshot> {
    const endpoints = await this.store.list();
    const [raw, commands] = await Promise.all([
      Promise.all(this.targets(endpoints).map(async (target) => (await this.probe(target)).runtime)),
      this.commands.list(),
    ]);
    const probed = raw.map((runtime) => {
      const listed = withManagedModels(runtime, commands);
      return { ...listed, models: withoutConfigPlaceholders(listed.models) };
    });
    // Provider ids are given across the whole list: two default ports can answer as the same runtime.
    const slugs = assignProviderSlugs(probed);
    const runtimes = probed.map((runtime) => ({ ...runtime, providerSlug: slugs.get(runtime.id)! }));
    return {
      checkedAt: new Date(this.now()).toISOString(),
      runtimes,
      endpoints: endpoints.map((endpoint) => this.publicEndpoint(endpoint)),
    };
  }

  private targets(endpoints: readonly StoredEndpoint[]): ProbeTarget[] {
    const taken = new Set<number>();
    for (const endpoint of endpoints) {
      const url = new URL(endpoint.baseUrl);
      // A saved endpoint on a default port replaces that default: one server, one row.
      if (url.protocol === "http:" && isLoopbackUrl(url)) taken.add(Number(url.port || 80));
    }
    return [
      ...this.defaultPorts.filter((preset) => !taken.has(preset.port)).map((preset): ProbeTarget => ({
        id: `default:${preset.port}`,
        source: "default",
        label: preset.label,
        baseUrl: `http://127.0.0.1:${preset.port}/v1`,
        apiKeyEnv: null,
      })),
      ...endpoints.map((endpoint): ProbeTarget => ({
        id: endpoint.id,
        source: "endpoint",
        label: endpoint.name,
        baseUrl: endpoint.baseUrl,
        apiKeyEnv: endpoint.apiKeyEnv,
      })),
    ];
  }

  private publicEndpoint(endpoint: StoredEndpoint): LocalEndpoint {
    return { ...endpoint, hasApiKey: this.apiKeyFor(endpoint.apiKeyEnv) !== undefined };
  }

  /** The one place a key is read. The name is checked again here, whatever the row it came from went through. */
  private apiKeyFor(name: string | null): string | undefined {
    const value = name !== null && isLocalModelKeyVariable(name) ? this.env[name]?.trim() : undefined;
    return value ? value : undefined;
  }

  private client(target: ProbeTarget, addresses: readonly PinnedAddress[] | null): ProbeClient {
    const paths = endpointPaths(target.baseUrl);
    const apiKey = this.apiKeyFor(target.apiKeyEnv);
    return new ProbeClient(paths.root, paths.openaiBase, (address) =>
      safeGet(address, { addresses, timeoutMs: this.probeTimeoutMs, ...(apiKey ? { apiKey } : {}) }));
  }

  /** `addresses` is what the host resolved to, and is absent when it could not be resolved or is refused. */
  private async probe(target: ProbeTarget): Promise<{ runtime: LocalRuntime; addresses?: readonly PinnedAddress[] | null }> {
    const paths = endpointPaths(target.baseUrl);
    const url = new URL(target.baseUrl);
    const base = {
      id: target.id,
      source: target.source,
      providerSlug: rowProviderSlug(target.id),
      name: target.label,
      runtime: null,
      kind: null,
      baseUrl: paths.openaiBase,
      loopback: isLoopbackUrl(url),
      version: null,
      capabilities: NO_CAPABILITIES,
      models: [],
    } satisfies Partial<LocalRuntime>;

    let addresses;
    try {
      addresses = await pinAddresses(url, {
        timeoutMs: this.probeTimeoutMs,
        ...(this.resolveHost ? { resolve: this.resolveHost } : {}),
      });
    } catch (error) {
      if (error instanceof BlockedAddressError) return { runtime: { ...base, status: "blocked", error: ERRORS.blocked } };
      return { runtime: { ...base, status: "unreachable", error: { code: "unresolved", message: "The host name could not be resolved." } } };
    }

    const client = this.client(target, addresses);
    const identities = await Promise.all(RUNTIME_ADAPTERS.map((adapter) => adapter.identify(client)));
    const index = identities.findIndex((identity) => identity !== null);
    if (index < 0) return { runtime: { ...base, ...statusOfUnrecognized(client.results()) }, addresses };

    const adapter = RUNTIME_ADAPTERS[index]!;
    const identity = identities[index]!;
    const models = await adapter.listModels(client);
    const runtime: LocalRuntime = {
      ...base,
      // A saved endpoint keeps the name its owner gave it.
      name: target.source === "endpoint" ? target.label : identity.runtime,
      runtime: identity.runtime,
      kind: adapter.kind,
      status: "running",
      version: identity.version,
      capabilities: identity.capabilities,
      models: models ?? [],
      error: models === null
        ? { code: "bad_model_list", message: "The server's model list could not be read." }
        : null,
    };
    return { runtime, addresses };
  }
}
