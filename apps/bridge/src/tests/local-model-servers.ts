/** Fake model servers for the local-models tests: real HTTP listeners on loopback with invented answers. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** A JSON body, `{ status, body?, headers? }` for anything else, or `"hang"` to never answer. */
export type FakeAnswer =
  | "hang"
  | { readonly status: number; readonly body?: string; readonly headers?: Record<string, string> }
  | Record<string, unknown>;

export interface FakeServer {
  readonly port: number;
  readonly base: string;
  /** Every request received, as `METHOD path`. */
  readonly requests: string[];
  /** The `Authorization` header of each request, in order. */
  readonly authorizations: (string | undefined)[];
  close(): Promise<void>;
}

const open: Server[] = [];

function isRaw(answer: FakeAnswer): answer is { status: number; body?: string; headers?: Record<string, string> } {
  return typeof answer === "object" && typeof (answer as { status?: unknown }).status === "number";
}

/** Serves `routes` by path; a path that is not listed answers 404. */
export async function fakeServer(
  routes: Record<string, FakeAnswer> | ((req: IncomingMessage, res: ServerResponse) => FakeAnswer | undefined),
): Promise<FakeServer> {
  const requests: string[] = [];
  const authorizations: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0]!;
    requests.push(`${req.method} ${path}`);
    authorizations.push(req.headers.authorization);
    const answer = typeof routes === "function" ? routes(req, res) : routes[path];
    if (answer === "hang") return;
    if (answer === undefined) {
      res.writeHead(404, { "Content-Type": "application/json" }).end('{"error":"not found"}');
    } else if (isRaw(answer)) {
      res.writeHead(answer.status, answer.headers ?? {}).end(answer.body ?? "");
    } else {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(answer));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  open.push(server);
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    base: `http://127.0.0.1:${port}`,
    requests,
    authorizations,
    close: () => closeServer(server),
  };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

/** A loopback port with nothing listening on it. */
export async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await closeServer(server);
  return port;
}

/** Closes every fake server a test opened. */
export async function closeFakeServers(): Promise<void> {
  await Promise.all(open.splice(0).map(closeServer));
}

/** Invented answers, shaped as each runtime's documentation describes. */
export const OLLAMA = {
  "/api/version": { version: "9.8.7" },
  "/api/tags": { models: [{ name: "sparrow:7b", model: "sparrow:7b" }, { name: "heron:latest", model: "heron:latest" }] },
  "/api/ps": { models: [{ name: "sparrow:7b", model: "sparrow:7b", context_length: 8192 }] },
} satisfies Record<string, FakeAnswer>;

export const LM_STUDIO = {
  "/api/v1/models": {
    models: [
      {
        type: "llm", key: "aviary/kestrel-12b", display_name: "Kestrel 12B", max_context_length: 131072,
        loaded_instances: [{ id: "aviary/kestrel-12b", config: { context_length: 16384 } }],
      },
      { type: "llm", key: "aviary/wren-3b", display_name: "Wren 3B", max_context_length: 32768, loaded_instances: [] },
      { type: "embedding", key: "aviary/embed-small", display_name: "Embed Small", max_context_length: 2048, loaded_instances: [] },
    ],
  },
} satisfies Record<string, FakeAnswer>;

export const LLAMA_SERVER = {
  "/props": { build_info: "b1234-abcdef0", default_generation_settings: { n_ctx: 4096 } },
  "/v1/models": { object: "list", data: [{ id: "osprey-9b-q4", object: "model", owned_by: "llamacpp", meta: { n_ctx_train: 65536 } }] },
} satisfies Record<string, FakeAnswer>;

export const LLAMA_ROUTER = {
  "/v1/models": {
    object: "list",
    data: [
      { id: "nest/osprey-9b:Q4", status: { value: "loaded", args: ["llama-server"] }, meta: { n_ctx: 12288 } },
      { id: "nest/pipit-2b:Q8", status: { value: "unloaded" } },
      { id: "nest/sleepy-5b:Q4", status: { value: "sleeping" } },
      { id: "nest/arriving-30b:Q4", status: { value: "downloading" } },
    ],
  },
} satisfies Record<string, FakeAnswer>;

export const VLLM = {
  "/version": { version: "0.42.0" },
  "/v1/models": { object: "list", data: [{ id: "nest/falcon-20b", object: "model", owned_by: "vllm", max_model_len: 65536 }] },
} satisfies Record<string, FakeAnswer>;
