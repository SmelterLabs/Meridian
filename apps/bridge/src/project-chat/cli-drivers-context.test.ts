import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ContextReading } from "../usage/context-usage.js";
import { createChatDriver, type ChatProvider } from "./cli-drivers.js";

// What each driver hands on as the session's context reading, from a stand-in CLI that sends the frames
// the real one does (figures invented).

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function run(provider: ChatProvider, script: string[], modelId = "model-main", resumeId?: string) {
  const dir = mkdtempSync(join(tmpdir(), "meridian-context-driver-"));
  tempDirs.push(dir);
  const scriptPath = join(dir, "fake-cli.mjs");
  writeFileSync(scriptPath, script.join("\n"));
  const readings: ContextReading[] = [];
  const driver = await createChatDriver(
    { provider, cwd: dir, env: process.env, modelId, resumeId },
    () => spawn(process.execPath, [scriptPath], { cwd: dir, stdio: ["pipe", "pipe", "pipe"] }),
    {
      onContext: (reading) => readings.push(reading),
      onMessageDelta: () => {},
      onToolCall: () => {},
      onPermission: (req) => req.respond(null),
      onSessionId: () => {},
      onClose: () => {},
    },
  );
  const turn = async (text = "go") => {
    const outcome = await driver.send(text, []);
    // A notice written just before the reply's last frame is read in the same pass; one tick settles it.
    await new Promise((resolve) => setTimeout(resolve, 20));
    return outcome;
  };
  const close = async () => { driver.close(); await driver.exited; };
  return { driver, readings, turn, close };
}

const RPC = [
  "import { createInterface } from 'node:readline';",
  "const send = (f) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...f }) + '\\n');",
];

describe("ClaudeDriver context readings", () => {
  const script = (turns: string) => [
    "import { createInterface } from 'node:readline';",
    "const out = (f) => console.log(JSON.stringify(f));",
    "const usage = (read) => ({ input_tokens: 10, cache_read_input_tokens: read, cache_creation_input_tokens: 500, output_tokens: 40 });",
    "let turn = 0;",
    "createInterface({ input: process.stdin }).on('line', (line) => {",
    "  if (JSON.parse(line).type !== 'user') return;",
    "  turn += 1;",
    turns,
    "});",
  ];

  it("reports each main-loop request as it happens and adds the window when the reply ends", async () => {
    const { readings, turn, close } = await run("claude", script([
      "  out({ type: 'system', subtype: 'init', session_id: 's-1' });",
      // Two requests in one reply: the second is what the window holds now.
      "  out({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-1', model: 'model-main', usage: usage(20000), content: [] } });",
      // A subagent's request is its own window and is left out.
      "  out({ type: 'assistant', parent_tool_use_id: 'tool-9', message: { id: 'm-sub', model: 'model-helper', usage: usage(700000), content: [] } });",
      "  out({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-2', model: 'model-main', usage: usage(31000), content: [] } });",
      "  out({ type: 'result', session_id: 's-1', is_error: false, usage: usage(51000), modelUsage: {",
      "    'model-main': { contextWindow: 200000 }, 'model-helper': { contextWindow: 1000000 } } });",
    ].join("\n")));
    expect(await turn()).toBe("finished");
    expect(readings).toEqual([
      { used: 20_510, window: null, basis: "request", input: 10, cacheRead: 20_000, cacheWrite: 500 },
      { used: 31_510, window: null, basis: "request", input: 10, cacheRead: 31_000, cacheWrite: 500 },
      // Not the turn's summed usage (51,000 read): the last request, now with its window.
      { used: 31_510, window: 200_000, basis: "request", input: 10, cacheRead: 31_000, cacheWrite: 500 },
    ]);
    await close();
  });

  it("carries the window it learned into the next reply's requests", async () => {
    const { readings, turn, close } = await run("claude", script([
      "  out({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-' + turn, model: 'model-main', usage: usage(turn * 1000), content: [] } });",
      "  out({ type: 'result', session_id: 's-1', is_error: false, modelUsage: { 'model-main': { contextWindow: 200000 } } });",
    ].join("\n")));
    await turn();
    await turn();
    expect(readings.map(({ used, window }) => [used, window])).toEqual([
      [1_510, null], [1_510, 200_000], [2_510, 200_000], [2_510, 200_000],
    ]);
    await close();
  });

  it("does not pair the old model's last request with a new model's window", async () => {
    const { driver, readings, turn, close } = await run("claude", script([
      // A model change starts the CLI again, so the stand-in tells its first start from its second by a file.
      "  const fs = process.getBuiltinModule('node:fs');",
      "  const first = !fs.existsSync('started');",
      "  fs.writeFileSync('started', '');",
      // The first reply has a request; the second ends with a result before any request reports usage.
      "  if (first) out({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-1', model: 'model-main', usage: usage(20000), content: [] } });",
      "  out({ type: 'result', session_id: 's-1', is_error: false, modelUsage: { [first ? 'model-main' : 'model-big']: { contextWindow: first ? 200000 : 1000000 } } });",
    ].join("\n")));
    await turn();
    await driver.setModel("model-big");
    await turn();
    expect(readings.map(({ used, window }) => [used, window])).toEqual([[20_510, null], [20_510, 200_000]]);
    await close();
  });

  it("reports nothing for a reply whose frames carry no usage", async () => {
    const { readings, turn, close } = await run("claude", script([
      "  out({ type: 'assistant', message: { id: 'm-1', content: [{ type: 'text', text: 'hello' }] } });",
      "  out({ type: 'result', session_id: 's-1', is_error: false });",
    ].join("\n")));
    await turn();
    expect(readings).toEqual([]);
    await close();
  });
});

describe("CodexDriver context readings", () => {
  it("reports the last response of this thread with Codex's own window", async () => {
    const { readings, turn, close } = await run("codex", [
      ...RPC,
      "const part = (input, cached) => ({ totalTokens: input + 5, inputTokens: input, cachedInputTokens: cached, cacheWriteInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0 });",
      "const usage = (threadId, input) => send({ method: 'thread/tokenUsage/updated', params: { threadId, turnId: 'turn-1',",
      "  tokenUsage: { total: part(input * 4, 0), last: part(input, 1000), modelContextWindow: 258400 } } });",
      "createInterface({ input: process.stdin }).on('line', (line) => {",
      "  const msg = JSON.parse(line);",
      "  if (msg.method === 'initialize') return send({ id: msg.id, result: {} });",
      "  if (msg.method === 'thread/start') return send({ id: msg.id, result: { thread: { id: 'thr-1' } } });",
      "  if (msg.method === 'turn/start') {",
      "    send({ id: msg.id, result: { turn: { id: 'turn-1' } } });",
      "    usage('thr-1', 22000);",
      // Another thread (a subagent's) is not this session.
      "    usage('thr-other', 900000);",
      "    usage('thr-1', 26000);",
      "    send({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: 'turn-1', status: 'completed' } } });",
      "  }",
      "});",
    ]);
    expect(await turn()).toBe("finished");
    expect(readings).toEqual([
      { used: 22_000, window: 258_400, basis: "request", input: 21_000, cacheRead: 1_000, cacheWrite: 0 },
      { used: 26_000, window: 258_400, basis: "request", input: 25_000, cacheRead: 1_000, cacheWrite: 0 },
    ]);
    await close();
  });
});

const ACP = (extra: string[]) => [
  ...RPC,
  "const update = (update, sessionId = 'acp-1') => send({ method: 'session/update', params: { sessionId, update } });",
  "createInterface({ input: process.stdin }).on('line', (line) => {",
  "  const msg = JSON.parse(line);",
  "  if (msg.method === 'initialize') return send({ id: msg.id, result: { protocolVersion: 1 } });",
  "  if (msg.method?.startsWith('session/set_')) return send({ id: msg.id, result: {} });",
  ...extra,
  "});",
];

describe("AcpDriver context readings", () => {
  it.each(["antigravity", "opencode", "muse"] as const)("%s: passes on the agent's usage_update gauge", async (provider) => {
    const { readings, turn, close } = await run(provider, ACP([
      "  if (msg.method === 'session/new') return send({ id: msg.id, result: { sessionId: 'acp-1' } });",
      "  if (msg.method === 'session/prompt') {",
      "    update({ sessionUpdate: 'usage_update', used: 41790, size: 1007997 });",
      "    update({ sessionUpdate: 'usage_update', used: 999999, size: 1007997 }, 'another-session');",
      "    update({ sessionUpdate: 'usage_update', used: 42034, size: 1007997, _meta: { vendor: { pressure: 'normal' } } });",
      // The prompt's own usage is the bill for the turn, not a context reading.
      "    send({ id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 80000, outputTokens: 20, totalTokens: 80020 } } });",
      "  }",
    ]), "default");
    expect(await turn()).toBe("finished");
    expect(readings).toEqual([
      { used: 41_790, window: 1_007_997, basis: "gauge" },
      { used: 42_034, window: 1_007_997, basis: "gauge" },
    ]);
    await close();
  });

  it("grok: joins a response's tokens with the current model's window from its own notices", async () => {
    const { readings, turn, close } = await run("grok", ACP([
      "  const models = (currentModelId) => ({ currentModelId, availableModels: [",
      "    { modelId: 'model-main', _meta: { totalContextTokens: 256000 } }, { modelId: 'model-small', _meta: { totalContextTokens: 128000 } }] });",
      "  const notice = (update, sessionId = 'acp-1') => send({ method: '_x.ai/session_notification', params: { sessionId, update } });",
      "  const response = (input, sessionId) => notice({ sessionUpdate: 'response_completed',",
      "    usage: { input_tokens: input, output_tokens: 31, cache_read_input_tokens: 1792, cache_creation_input_tokens: 8 } }, sessionId);",
      "  if (msg.method === 'session/new') return send({ id: msg.id, result: { sessionId: 'acp-1', models: models('model-main') } });",
      "  if (msg.method === 'session/prompt') {",
      "    response(30000);",
      "    response(500000, 'a-subagent');",
      "    notice({ sessionUpdate: 'model_changed', model_id: 'model-small' });",
      "    response(31000);",
      "    send({ method: '_x.ai/models/update', params: models('model-main') });",
      "    response(32000);",
      // The turn's total adds its responses together and is not a reading.
      "    notice({ sessionUpdate: 'turn_completed', usage: { inputTokens: 93000, outputTokens: 93 } });",
      "    send({ id: msg.id, result: { stopReason: 'end_turn' } });",
      "  }",
    ]));
    expect(await turn()).toBe("finished");
    expect(readings.map(({ used, window, basis }) => [used, window, basis])).toEqual([
      [31_800, 256_000, "request"], [32_800, 128_000, "request"], [33_800, 256_000, "request"],
    ]);
    expect(readings[0]).toMatchObject({ input: 30_000, cacheRead: 1_792, cacheWrite: 8 });
    await close();
  });

  it("grok: reads the model list of a resumed session, which may send no model notice", async () => {
    const { readings, turn, close } = await run("grok", ACP([
      "  if (msg.method === 'session/load') return send({ id: msg.id, result: { models: { currentModelId: 'model-main',",
      "    availableModels: [{ modelId: 'model-main', _meta: { totalContextTokens: 256000 } }] } } });",
      "  if (msg.method === 'session/prompt') {",
      "    send({ method: '_x.ai/session_notification', params: { sessionId: 'acp-1', update: { sessionUpdate: 'response_completed', usage: { input_tokens: 30000 } } } });",
      "    send({ id: msg.id, result: { stopReason: 'end_turn' } });",
      "  }",
    ]), "model-main", "acp-1");
    await turn();
    expect(readings.map(({ used, window }) => [used, window])).toEqual([[30_000, 256_000]]);
    await close();
  });

  it("an agent other than Grok is not read for Grok's notices", async () => {
    const { readings, turn, close } = await run("opencode", ACP([
      "  if (msg.method === 'session/new') return send({ id: msg.id, result: { sessionId: 'acp-1' } });",
      "  if (msg.method === 'session/prompt') {",
      "    send({ method: '_x.ai/session_notification', params: { sessionId: 'acp-1', update: { sessionUpdate: 'response_completed', usage: { input_tokens: 5 } } } });",
      "    send({ id: msg.id, result: { stopReason: 'end_turn' } });",
      "  }",
    ]), "default");
    await turn();
    expect(readings).toEqual([]);
    await close();
  });
});
