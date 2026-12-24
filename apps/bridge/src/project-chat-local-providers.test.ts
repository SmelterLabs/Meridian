/** A chat on a model that a local server lists: OpenCode is told the provider and the model, and a server that is off is said in plain words. */
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { ProjectChatStreamEvent } from "../../../shared/contracts/project-chat.js";
import type { LocalCatalogModel } from "./local-models/catalog.js";
import { LocalModelLifecycleError } from "./local-models/lifecycle.js";
import { mergeLocalProviders, providerIdsDefinedIn, type OpencodeProviderConfig } from "./local-models/provider.js";
import type { LocalTurnGate } from "./local-models/turn-gate.js";
import { MODEL_DEFAULTS_BASELINE, MODEL_DEFAULTS_HARNESSES, SELECTABLE_MODELS } from "./model-defaults-policy.js";
import type { ModelFleet } from "./model-fleet.js";
import { opencodeTerminalConfigPath } from "./opencode-terminal-config.js";
import type { ChatSpawnRequest } from "./project-chat/cli-drivers.js";
import { ProjectChat } from "./project-chat.js";

const LOCAL = "opencode:ollama/sparrow:7b";
const OFFLINE = "opencode:lmstudio/aviary/wren-3b";
const CLOUD = "opencode:zai/glm-5.3";

const PROVIDERS: Record<string, OpencodeProviderConfig> = {
  ollama: {
    npm: "@ai-sdk/openai-compatible",
    name: "Ollama (this computer)",
    options: { baseURL: "http://127.0.0.1:11434/v1" },
    models: { "sparrow:7b": { name: "sparrow:7b", limit: { context: 8192, output: 2048 } } },
  },
};

const entry = (id: string, endpointName: string, available: boolean): LocalCatalogModel => ({
  id, providerSlug: id.slice(0, id.indexOf("/")), endpointId: `row-${endpointName}`, endpointName,
  model: id.slice(id.indexOf("/") + 1), name: id.slice(id.indexOf("/") + 1), contextWindow: null, available,
  state: available ? "loaded" : "unknown",
});
const CATALOG = [entry("ollama/sparrow:7b", "Ollama", true), entry("lmstudio/aviary/wren-3b", "LM Studio", false)];

let root: string;
let chat: ProjectChat;
let spawns: ChatSpawnRequest[];
let frames: { method: string; params: Record<string, unknown> }[];
let prompts: number;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "meridian-chat-local-providers-"));
  await mkdir(join(root, "project"), { recursive: true });
  spawns = [];
  frames = [];
  prompts = 0;
});

afterEach(async () => {
  await chat.dispose();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

/** A CLI that records what it is asked and answers every prompt with one word. */
function fakeCli(req: ChatSpawnRequest): ChildProcessWithoutNullStreams {
  spawns.push(req);
  const child = new EventEmitter() as EventEmitter & { kill: () => boolean };
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const emit = (frame: Record<string, unknown>): void => { stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`); };
  let buffer = "";
  stdin.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      const { id, method, params } = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
      if (method) frames.push({ method, params: params ?? {} });
      if (method === "session/prompt") {
        prompts += 1;
        emit({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
        emit({ id, result: { stopReason: "end_turn" } });
      } else if (method === "session/set_model") {
        // OpenCode takes its model as a configuration option, not through this request.
        emit({ id, error: { code: -32601, message: "Method not found" } });
      } else if (method === "session/set_config_option") {
        emit({ id, result: { configOptions: [{ id: params?.configId, currentValue: params?.value }] } });
      } else if (id !== undefined) {
        emit({ id, result: { protocolVersion: 1, sessionId: "s", configOptions: [] } });
      }
    }
  });
  child.kill = () => { child.emit("close"); return true; };
  return Object.assign(child, { stdin, stdout, stderr: new PassThrough() }) as unknown as ChildProcessWithoutNullStreams;
}

/** The fleet as the Bridge builds it: the catalogue of each CLI, with the local models among OpenCode's. */
const modelFleet = {
  snapshot: async () => ({
    schema: "meridian-model-fleet/v1" as const,
    refreshedAt: null,
    harnesses: Object.fromEntries(MODEL_DEFAULTS_HARNESSES.map((harness) => [harness, {
      source: "static" as const,
      error: null,
      models: [
        ...SELECTABLE_MODELS[harness].map((id) => ({ id, label: id, efforts: null })),
        ...(harness === "opencode" ? CATALOG.map((row) => ({ id: row.id, label: row.name, efforts: null })) : []),
      ],
    }])),
    defaults: Object.fromEntries(MODEL_DEFAULTS_HARNESSES.map((harness) => [harness, MODEL_DEFAULTS_BASELINE[harness].primary])),
    lastChanges: [],
  }),
} as unknown as ModelFleet;

async function openChat(localTurnGate?: LocalTurnGate) {
  chat = new ProjectChat(root, {
    spawnCli: fakeCli,
    modelFleet,
    localTurnGate,
    localModelCatalog: {
      list: async () => CATALOG,
      opencodeProviders: async (folderConfig) =>
        Object.fromEntries(Object.entries(PROVIDERS).filter(([id]) => !providerIdsDefinedIn(folderConfig ?? null).has(id))),
    },
  });
  const project = { key: "alpha", folder: join(root, "project") };
  const chunks: string[] = [];
  const res = new EventEmitter() as EventEmitter & Record<string, unknown>;
  Object.assign(res, {
    destroyed: false, writableLength: 0, socket: { setNoDelay: () => {} }, flushHeaders: () => {},
    writeHead: () => res, write: (chunk: string) => { chunks.push(chunk); return true; }, end: () => {},
  });
  await chat.stream(project, res as never);
  const events = () => chunks.join("").split("\n").filter(Boolean).map((line) => JSON.parse(line) as ProjectChatStreamEvent);
  async function until(predicate: (events: ProjectChatStreamEvent[]) => boolean): Promise<ProjectChatStreamEvent[]> {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      if (predicate(events())) return events();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("Timed out waiting for chat events.");
  }
  const turnEnded = (list: ProjectChatStreamEvent[]) =>
    list.some((event) => event.type === "turn" && event.state !== "running" && event.state !== "interrupting");
  return { project, events, until, turnEnded };
}

const configOf = (req: ChatSpawnRequest) => JSON.parse(req.env.OPENCODE_CONFIG_CONTENT ?? "null") as { provider?: Record<string, unknown> } | null;

it("offers local models in the chat's list, marked with their server and whether it is running", async () => {
  const { events } = await openChat();
  const snapshot = events().find((event) => event.type === "snapshot") as { models: { id: string; label: string; local?: unknown }[] };
  const byId = new Map(snapshot.models.map((model) => [model.id, model]));
  expect(byId.get(LOCAL)).toMatchObject({ local: { endpointId: "row-Ollama", endpointName: "Ollama", available: true } });
  expect(byId.get(OFFLINE)).toMatchObject({ local: { endpointId: "row-LM Studio", endpointName: "LM Studio", available: false } });
  expect(byId.get(CLOUD)?.local).toBeUndefined();
  expect(byId.get("claude:claude-opus-5-5")?.local).toBeUndefined();
});

it("starts OpenCode with the local provider and the picked model, and writes nothing into the project", async () => {
  const { project, until, turnEnded } = await openChat();
  await chat.edit(project, LOCAL);
  chat.send(project, "hello", []);
  const events = await until(turnEnded);
  expect(events.some((event) => event.type === "turn" && event.state === "finished")).toBe(true);
  expect(prompts).toBe(1);

  // The process that ran the turn was started knowing the server, through inline configuration.
  const started = spawns.at(-1)!;
  expect(started).toMatchObject({ provider: "opencode", cwd: project.folder, modelId: "ollama/sparrow:7b" });
  expect(configOf(started)).toEqual({ $schema: "https://opencode.ai/config.json", provider: PROVIDERS });
  // And it was told the model, as `<provider>/<model>` exactly as the server names it.
  expect(frames).toContainEqual({
    method: "session/set_config_option", params: expect.objectContaining({ configId: "model", value: "ollama/sparrow:7b" }),
  });
  await expect(import("node:fs/promises").then(({ readdir }) => readdir(project.folder))).resolves.toEqual([]);
});

it("restarts an idle OpenCode on a switch to a local model, so it knows the servers found now", async () => {
  const { project, until, turnEnded } = await openChat();
  await chat.edit(project, CLOUD);
  const before = spawns.length;
  expect(before).toBeGreaterThan(0);
  await chat.edit(project, LOCAL);
  // Nothing is started for the switch itself; the next turn starts the CLI on the saved choice.
  expect(spawns.length).toBe(before);
  chat.send(project, "hello", []);
  await until(turnEnded);
  expect(spawns.length).toBe(before + 1);
  expect(spawns.at(-1)).toMatchObject({ modelId: "ollama/sparrow:7b" });
  expect(configOf(spawns.at(-1)!)?.provider).toEqual(PROVIDERS);
});

it("leaves a provider id to a project whose own opencode.json defines it", async () => {
  const own = JSON.stringify({ provider: { ollama: { name: "The project's own" } } });
  await writeFile(join(root, "project", "opencode.json"), own, "utf8");
  const { project } = await openChat();
  await chat.edit(project, CLOUD);
  expect(spawns.at(-1)!.env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
  expect(await import("node:fs/promises").then(({ readFile }) => readFile(join(project.folder, "opencode.json"), "utf8"))).toBe(own);
});

it("does not start OpenCode on a model id it would expand in the settings a terminal left in the same home", async () => {
  vi.stubEnv("USERPROFILE", root);
  vi.stubEnv("HOME", root);
  const seed = JSON.stringify({ provider: { examplehost: { options: { apiKey: "{env:EXAMPLE_KEY}" } } } });
  const unsafe = { ollama: { ...PROVIDERS.ollama!, models: { ...PROVIDERS.ollama!.models, "nano-{file:./invented.txt}": { name: "nano" } } } };
  const settings = opencodeTerminalConfigPath(join(root, "project"));
  await mkdir(dirname(settings), { recursive: true });
  await writeFile(settings, mergeLocalProviders(seed, unsafe)!, "utf8");
  const { project } = await openChat();
  await chat.edit(project, CLOUD);
  expect(join(spawns.at(-1)!.env.OPENCODE_CONFIG_DIR!, "opencode.json")).toBe(settings);
  const { provider } = JSON.parse(await readFile(settings, "utf8")) as { provider: Record<string, unknown> };
  expect(provider).toMatchObject(JSON.parse(mergeLocalProviders(seed, PROVIDERS)!).provider);
  expect(JSON.stringify(provider)).not.toContain("invented.txt");
});

it("fails a turn on a model whose server is off with a plain notice, and asks the CLI nothing", async () => {
  const gate: LocalTurnGate = {
    resolve: async (modelId) => modelId === "lmstudio/aviary/wren-3b" ? { endpointId: "row-LM Studio", model: "aviary/wren-3b" } : null,
    lifecycle: {
      admitTurn: async () => {
        throw new LocalModelLifecycleError(409, "server_unavailable", "LM Studio is not running. Start it, then try again.");
      },
    },
  };
  const { project, until, turnEnded } = await openChat(gate);
  // A model whose server is off is still a valid choice.
  await chat.edit(project, OFFLINE);
  chat.send(project, "hello", []);
  const events = await until(turnEnded);
  expect(prompts).toBe(0);
  expect(events.some((event) => event.type === "turn" && event.state === "failed")).toBe(true);
  expect(events).toContainEqual({
    type: "error",
    message: "Could not complete the turn: aviary/wren-3b cannot be used right now: LM Studio is not running. Start it, then try again.",
  });
});
