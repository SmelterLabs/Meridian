/**
 * Fake model servers that keep state, for the lifecycle tests: each answers its
 * runtime's load and unload requests as that runtime's documentation describes,
 * with invented models.
 */
import { fakeServer, type FakeServer } from "./local-model-servers.js";

export interface FakeRuntime {
  readonly server: FakeServer;
  /** `default:<port>`: the row id a service gives this server on a default port. */
  readonly id: string;
  /** The models in memory. Tests may change it to act as another program. */
  readonly loaded: Set<string>;
  /** Every POST received, as `[path, body]`. */
  readonly posts: [string, Record<string, unknown>][];
  /** While set, a load does not finish until the promise does. */
  holdLoads: Promise<void> | null;
  /** While true, a load is accepted and the model never becomes ready. */
  neverReady: boolean;
}

type Handler = (method: string, path: string, body: Record<string, unknown>) => unknown | Promise<unknown>;

/** `handler` answers a JSON body, a bare status number, or undefined for 404. */
async function stateful(build: (runtime: FakeRuntime) => Handler, loaded: readonly string[]): Promise<FakeRuntime> {
  const runtime = { loaded: new Set(loaded), posts: [], holdLoads: null, neverReady: false } as unknown as {
    -readonly [K in keyof FakeRuntime]: FakeRuntime[K];
  };
  const handler = build(runtime);
  runtime.server = await fakeServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> : {};
      const path = req.url ?? "/";
      if (req.method === "POST") runtime.posts.push([path, body]);
      void Promise.resolve(handler(req.method ?? "GET", path, body)).then((answer) => {
        if (res.destroyed) return;
        if (answer === undefined) res.writeHead(404, { "Content-Type": "application/json" }).end('{"error":"not found"}');
        else if (typeof answer === "number") res.writeHead(answer, { "Content-Type": "application/json" }).end("{}");
        else res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(answer));
      });
    });
    return "hang";
  });
  runtime.id = `default:${runtime.server.port}`;
  return runtime;
}

/** Ollama: `/api/generate` with no prompt loads and answers when loaded; `keep_alive: 0` unloads. */
export function fakeOllama(models: readonly string[], loaded: readonly string[] = []): Promise<FakeRuntime> {
  return stateful((runtime) => async (method, path, body) => {
    if (method === "GET" && path === "/api/version") return { version: "9.8.7" };
    if (method === "GET" && path === "/api/tags") return { models: models.map((model) => ({ name: model, model })) };
    if (method === "GET" && path === "/api/ps") {
      return { models: [...runtime.loaded].map((model) => ({ name: model, model, context_length: 8192 })) };
    }
    if (method !== "POST" || path !== "/api/generate") return undefined;
    const model = String(body.model);
    if (!models.includes(model)) return 404;
    if (body.keep_alive === 0) {
      runtime.loaded.delete(model);
      return { model, response: "", done: true, done_reason: "unload" };
    }
    if (runtime.holdLoads) await runtime.holdLoads;
    if (runtime.neverReady) await new Promise(() => {});
    runtime.loaded.add(model);
    return { model, response: "", done: true };
  }, loaded);
}

/** LM Studio: load by model key, answered when loaded; unload by instance id. */
export function fakeLmStudio(models: readonly string[], loaded: readonly string[] = []): Promise<FakeRuntime> {
  return stateful((runtime) => async (method, path, body) => {
    if (method === "GET" && path === "/api/v1/models") {
      return {
        models: models.map((key) => ({
          type: "llm", key, display_name: key, max_context_length: 32768,
          loaded_instances: runtime.loaded.has(key) ? [{ id: `${key}#1`, config: { context_length: 16384 } }] : [],
        })),
      };
    }
    if (method !== "POST") return undefined;
    if (path === "/api/v1/models/load") {
      const model = String(body.model);
      if (!models.includes(model)) return 404;
      if (runtime.holdLoads) await runtime.holdLoads;
      runtime.loaded.add(model);
      return { type: "llm", instance_id: `${model}#1`, load_time_seconds: 0.1, status: "loaded" };
    }
    if (path === "/api/v1/models/unload") {
      const instance = String(body.instance_id);
      runtime.loaded.delete(instance.replace(/#1$/, ""));
      return { instance_id: instance };
    }
    return undefined;
  }, loaded);
}

/** llama.cpp as a router: a load is answered at once and the model's status turns `loaded` a moment later. */
export function fakeLlamaRouter(
  models: readonly string[], loaded: readonly string[] = [], sleeping: readonly string[] = [],
): Promise<FakeRuntime> {
  const loading = new Set<string>();
  return stateful((runtime) => (method, path, body) => {
    if (method === "GET" && path === "/v1/models") {
      return {
        object: "list",
        data: models.map((id) => ({
          id,
          status: {
            value: runtime.loaded.has(id) ? "loaded" : loading.has(id) ? "loading" : sleeping.includes(id) ? "sleeping" : "unloaded",
          },
        })),
      };
    }
    if (method !== "POST") return undefined;
    const model = String(body.model);
    if (path === "/models/load") {
      loading.add(model);
      if (!runtime.neverReady) {
        setTimeout(() => {
          loading.delete(model);
          runtime.loaded.add(model);
        }, 40);
      }
      return { success: true };
    }
    if (path === "/models/unload?wait=1") {
      runtime.loaded.delete(model);
      return { success: true };
    }
    return undefined;
  }, loaded);
}
