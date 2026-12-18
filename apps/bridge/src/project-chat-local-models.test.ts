/** A chat on a model that runs on the user's own computer: listed, picked, started and told plainly when it cannot answer. */
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { LocalModelServer } from "../../../shared/contracts/local-models.js";
import type { ProjectChatEvent } from "../../../shared/contracts/project-chat.js";
import { opencodeTerminalConfigPath } from "./opencode-terminal-config.js";
import { ProjectChat } from "./project-chat.js";

const SPARROW = "opencode:ollama/sparrow:7b";

function ollama(fields: Partial<LocalModelServer> = {}): LocalModelServer {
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
      { id: "nest/heron-12b", name: "Heron 12B", contextWindow: null, state: "not_loaded" },
    ],
    ...fields,
  };
}
const off = () => ollama({ status: "not_running", available: false });

interface Frame { id?: number; method: string; params: Record<string, unknown> }

/** An OpenCode that speaks the Agent Client Protocol and answers every prompt. */
function fakeOpencode(frames: Frame[]): ChildProcessWithoutNullStreams {
  const child = new EventEmitter() as EventEmitter & { kill: () => boolean };
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let buffer = "";
  stdin.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      const frame = JSON.parse(line) as Frame;
      frames.push(frame);
      if (frame.id === undefined) continue;
      const result = frame.method === "session/prompt" ? { stopReason: "end_turn" } : { protocolVersion: 1, sessionId: "local-session" };
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }) + "\n");
    }
  });
  child.kill = () => { child.emit("close"); return true; };
  return Object.assign(child, { stdin, stdout, stderr }) as unknown as ChildProcessWithoutNullStreams;
}

function streamRes(chunks: string[]) {
  const res = new EventEmitter() as EventEmitter & Record<string, unknown>;
  Object.assign(res, {
    destroyed: false, writableLength: 0, socket: { setNoDelay: () => {} },
    flushHeaders: () => {}, writeHead: () => res, end: () => {},
    write: (chunk: string) => { chunks.push(chunk); return true; },
  });
  return res;
}

describe("a chat on a local model", () => {
  let root: string;
  let folder: string;
  let env: NodeJS.ProcessEnv;
  let servers: LocalModelServer[];
  let asked: Array<{ refresh?: boolean | undefined }>;
  let frames: Frame[];
  let spawned: Array<{ provider: string; modelId: string }>;
  let chat: ProjectChat;
  let chunks: string[];
  const project = () => ({ key: "alpha", folder });
  const events = () => chunks.join("").split("\n").filter(Boolean).map((line) => JSON.parse(line) as ProjectChatEvent);
  const prompts = () => frames.filter((frame) => frame.method === "session/prompt");

  async function until(predicate: (all: ProjectChatEvent[]) => boolean): Promise<void> {
    for (let attempt = 0; attempt < 300; attempt++) {
      if (predicate(events())) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("Timed out waiting for chat events.");
  }
  const turnsEnded = (count: number) => (all: ProjectChatEvent[]) =>
    all.filter((event) => event.type === "turn" && event.state !== "running" && event.state !== "interrupting").length >= count;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "meridian-chat-local-"));
    folder = join(root, "alpha");
    await mkdir(folder, { recursive: true });
    env = { USERPROFILE: join(root, "user"), HOME: join(root, "user") };
    servers = [ollama()];
    asked = [];
    frames = [];
    spawned = [];
    chunks = [];
    chat = new ProjectChat(join(root, "data"), {
      findProcessesInFolder: async () => ({ status: "ok" as const, processes: [] }),
      localModels: { servers: async (options = {}) => { asked.push(options); return servers; } },
      opencodeHomeEnv: env,
      log: () => {},
      spawnCli: (req) => {
        spawned.push({ provider: req.provider, modelId: req.modelId });
        return fakeOpencode(frames);
      },
    });
  });

  afterEach(async () => {
    await chat.dispose();
    await rm(root, { recursive: true, force: true });
  });

  it("lists each server's models after the catalogue, ids as the server reports them", async () => {
    const models = await chat.getAvailableModels();
    const local = models.filter((model) => model.local);
    expect(local).toEqual([
      { id: SPARROW, label: expect.stringContaining("Sparrow"), local: { server: "Ollama", available: true } },
      { id: "opencode:ollama/nest/heron-12b", label: expect.stringContaining("Heron 12B"), local: { server: "Ollama", available: true } },
    ]);
    expect(models.slice(-2)).toEqual(local);
    // No reasoning levels are invented for a local model.
    expect(local.every((model) => model.efforts === undefined)).toBe(true);
  });

  it("offers nothing local when nothing was ever found", async () => {
    servers = [];
    expect((await chat.getAvailableModels()).some((model) => model.local)).toBe(false);
    await expect(chat.edit(project(), SPARROW)).rejects.toThrow("Unknown model.");
  });

  it("starts OpenCode on the picked model and writes its provider into the private home, not the folder", async () => {
    await chat.stream(project(), streamRes(chunks) as never);
    await chat.edit(project(), SPARROW);

    expect(spawned.at(-1)).toEqual({ provider: "opencode", modelId: "ollama/sparrow:7b" });
    // The model reaches OpenCode exactly as `<provider>/<model>`.
    expect(frames.find((frame) => frame.method === "session/set_model")?.params).toMatchObject({ modelId: "ollama/sparrow:7b" });

    const settings = JSON.parse(await readFile(opencodeTerminalConfigPath(folder, env), "utf8")) as {
      provider: Record<string, { options: { baseURL: string }; models: Record<string, unknown> }>;
    };
    expect(settings.provider.ollama!.options.baseURL).toBe("http://127.0.0.1:11434/v1");
    expect(Object.keys(settings.provider.ollama!.models)).toEqual(["sparrow:7b", "nest/heron-12b"]);
    await expect(readFile(join(folder, "opencode.json"), "utf8")).rejects.toThrow();

    chat.send(project(), "hello", []);
    await until(turnsEnded(1));
    expect(prompts()).toHaveLength(1);
    expect(events().some((event) => event.type === "error")).toBe(false);
    // The server was asked afresh as the turn started, not answered from a few seconds ago.
    expect(asked.some((options) => options.refresh === true)).toBe(true);
  });

  it("keeps a model whose server is switched off, and says so plainly instead of running the turn", async () => {
    servers = [off()];
    expect((await chat.getAvailableModels()).find((model) => model.id === SPARROW)?.local)
      .toEqual({ server: "Ollama", available: false });

    await chat.stream(project(), streamRes(chunks) as never);
    // Known but unavailable is not unknown: the choice is accepted and kept.
    await chat.edit(project(), SPARROW);
    expect(events().filter((event) => event.type === "model" || event.type === "snapshot").at(-1)).toMatchObject({ model: SPARROW });

    chat.send(project(), "hello", []);
    await until(turnsEnded(1));
    expect(events().filter((event) => event.type === "error")).toEqual([{
      type: "error",
      message: "Ollama is not running, so sparrow:7b cannot answer. Start Ollama, then send your message again.",
    }]);
    expect(events().filter((event) => event.type === "turn").at(-1)).toMatchObject({ state: "failed" });
    // The CLI was never asked, so nothing it might say about a refused connection reaches the chat.
    expect(prompts()).toHaveLength(0);

    // Ollama is started: the same chat answers, on the same CLI session.
    servers = [ollama()];
    const before = spawned.length;
    chat.send(project(), "hello again", []);
    await until(turnsEnded(2));
    expect(prompts()).toHaveLength(1);
    expect(spawned).toHaveLength(before);
  });

  it("says when the server no longer has the model", async () => {
    await chat.stream(project(), streamRes(chunks) as never);
    await chat.edit(project(), SPARROW);
    servers = [ollama({ models: [{ id: "nest/heron-12b", name: "Heron 12B", contextWindow: null, state: "not_loaded" }] })];
    chat.send(project(), "hello", []);
    await until(turnsEnded(1));
    expect(events().filter((event) => event.type === "error").at(-1)).toMatchObject({
      message: "Ollama no longer has the model sparrow:7b. Add it to Ollama again, or pick another model, then send your message again.",
    });
    expect(prompts()).toHaveLength(0);
  });

  it("does not ask the local servers about a turn on any other model", async () => {
    await chat.stream(project(), streamRes(chunks) as never);
    await chat.edit(project(), "opencode:zai/glm-5.3");
    asked.length = 0;
    chat.send(project(), "hello", []);
    await until(turnsEnded(1));
    expect(prompts()).toHaveLength(1);
    expect(asked.some((options) => options.refresh === true)).toBe(false);
  });
});
