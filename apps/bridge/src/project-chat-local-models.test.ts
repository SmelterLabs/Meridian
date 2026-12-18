/** A chat turn on a local model: the model is made ready first, and the chat says what is happening. */
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it } from "vitest";

import type { ProjectChatStreamEvent } from "../../../shared/contracts/project-chat.js";
import { LocalModelLifecycleError, type TurnAdmission } from "./local-models/lifecycle.js";
import type { LocalTurnGate } from "./local-models/turn-gate.js";
import { ProjectChat } from "./project-chat.js";

const MODEL = "opencode:zai/glm-5.3";

let root: string;
let chat: ProjectChat;
let prompts: number;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "meridian-chat-local-models-"));
  await mkdir(join(root, "project"), { recursive: true });
  prompts = 0;
});

afterEach(async () => {
  await chat.dispose();
  await rm(root, { recursive: true, force: true });
});

/** A CLI that answers every prompt with one word. */
function fakeCli(): ChildProcessWithoutNullStreams {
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
      if (method === "session/prompt") {
        prompts += 1;
        emit({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
        emit({ id, result: { stopReason: "end_turn" } });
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

/** A chat on `MODEL`, which the gate treats as a model on a local server. */
async function localChat(admit: (admission: TurnAdmission) => Promise<() => void>) {
  const localTurnGate: LocalTurnGate = {
    lifecycle: { admitTurn: admit },
    resolve: async (modelId) => modelId === "zai/glm-5.3" ? { endpointId: "default:1", model: "glm-5.3" } : null,
  };
  chat = new ProjectChat(root, { spawnCli: fakeCli, localTurnGate });
  const project = { key: "alpha", folder: join(root, "project") };
  const chunks: string[] = [];
  const res = new EventEmitter() as EventEmitter & Record<string, unknown>;
  Object.assign(res, {
    destroyed: false, writableLength: 0, socket: { setNoDelay: () => {} }, flushHeaders: () => {},
    writeHead: () => res, write: (chunk: string) => { chunks.push(chunk); return true; }, end: () => {},
  });
  await chat.stream(project, res as never, { localModels: true });
  await chat.edit(project, MODEL);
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
  const notices = (list: ProjectChatStreamEvent[]) => {
    const rows = new Map<string, string>();
    for (const event of list) {
      if (event.type === "message" && event.message.role === "notice") rows.set(event.message.id, event.message.text);
    }
    return [...rows.values()];
  };
  return { project, until, turnEnded, notices };
}

it("loads the model before the CLI is asked and shows the phases as one notice line", async () => {
  const order: string[] = [];
  let released = 0;
  const { project, until, turnEnded, notices } = await localChat(async (admission) => {
    expect(admission).toMatchObject({ endpointId: "default:1", model: "glm-5.3", label: "Project Chat of alpha" });
    const step = { operationId: "op-1", endpointId: "default:1", endpointName: "Nest", at: "2030-01-01T00:00:00.000Z" };
    admission.onProgress?.({ ...step, phase: "unloading", model: "sparrow:7b", message: "Unloading sparrow:7b" });
    admission.onProgress?.({ ...step, phase: "loading", model: "glm-5.3", message: "Loading glm-5.3" });
    admission.onProgress?.({ ...step, phase: "ready", model: "glm-5.3", message: "Ready" });
    order.push(`admitted with ${prompts} prompts sent`);
    return () => { released += 1; };
  });
  chat.send(project, "hello", []);
  const events = await until(turnEnded);
  expect(order).toEqual(["admitted with 0 prompts sent"]);
  expect(prompts).toBe(1);
  expect(released).toBe(1);
  expect(events.some((event) => event.type === "turn" && event.state === "finished")).toBe(true);
  // One line, rewritten as the swap went.
  expect(notices(events)).toEqual(["Nest: glm-5.3 is ready."]);
  const texts = events.flatMap((event) => event.type === "message" && event.message.role === "notice" ? [event.message.text] : []);
  expect(texts).toEqual(["Nest: unloading sparrow:7b…", "Nest: loading glm-5.3…", "Nest: glm-5.3 is ready."]);
});

it("fails the turn with a plain message when the swap would interrupt another turn", async () => {
  const message = 'Nest cannot switch to glm-5.3: "Tidy the nest" is running on sparrow:7b, which would be unloaded. ' +
    "Wait for it to finish or stop it, then try again.";
  const { project, until, turnEnded } = await localChat(async () => {
    throw new LocalModelLifecycleError(409, "turn_running", message);
  });
  chat.send(project, "hello", []);
  const events = await until(turnEnded);
  expect(prompts).toBe(0);
  expect(events.some((event) => event.type === "turn" && event.state === "failed")).toBe(true);
  expect(events).toContainEqual({ type: "error", message: `Could not complete the turn: ${message}` });
});

it("Stop ends a turn that is still waiting for its model", async () => {
  const { project, until, turnEnded } = await localChat((admission) => new Promise((_, reject) => {
    admission.signal?.addEventListener("abort", () => reject(new LocalModelLifecycleError(409, "cancelled", "Cancelled.")));
  }));
  chat.send(project, "hello", []);
  const running = await until((list) => list.some((event) => event.type === "turn" && event.state === "running"));
  const turn = running.find((event) => event.type === "turn" && event.state === "running") as { turnId: string };
  // The turn has to have reached the gate before it is stopped.
  await new Promise((resolve) => setTimeout(resolve, 50));
  chat.cancel(project, turn.turnId);
  const events = await until(turnEnded);
  expect(prompts).toBe(0);
  expect(events.some((event) => event.type === "turn" && event.state === "interrupted")).toBe(true);
});

it("sends local model progress only to a stream that asked for it", async () => {
  const { project, until } = await localChat(async () => () => {});
  const plain: string[] = [];
  const res = new EventEmitter() as EventEmitter & Record<string, unknown>;
  Object.assign(res, {
    destroyed: false, writableLength: 0, socket: { setNoDelay: () => {} }, flushHeaders: () => {},
    writeHead: () => res, write: (chunk: string) => { plain.push(chunk); return true; }, end: () => {},
  });
  await chat.stream(project, res as never);
  const progress = {
    operationId: "op-2", endpointId: "default:1", endpointName: "Nest", phase: "loading" as const,
    model: "glm-5.3", message: "Loading glm-5.3", at: "2030-01-01T00:00:00.000Z",
  };
  chat.broadcastLocalModel(progress);
  const events = await until((list) => list.some((event) => event.type === "local-model"));
  expect(events).toContainEqual({ type: "local-model", progress });
  expect(plain.join("")).not.toContain("local-model");
});
