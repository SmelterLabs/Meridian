import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { claudeArgs } from "./acp.js";
import { createChatDriver, type ChatSpawnRequest } from "./cli-drivers.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "meridian-cli-drivers-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("claudeArgs", () => {
  it("passes --permission-mode acceptEdits by default and when readOnly is false", () => {
    const defaultArgs = claudeArgs("claude-opus-4-6");
    expect(defaultArgs).toContain("--permission-mode");
    expect(defaultArgs[defaultArgs.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
    expect(defaultArgs).toContain("--model");
    expect(defaultArgs[defaultArgs.indexOf("--model") + 1]).toBe("claude-opus-4-6");
    expect(defaultArgs).not.toContain("--resume");

    const writableArgs = claudeArgs("claude-opus-4-6", "sess-1", false);
    expect(writableArgs[writableArgs.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
    expect(writableArgs[writableArgs.indexOf("--resume") + 1]).toBe("sess-1");
  });

  it("passes --permission-mode plan when readOnly is true", () => {
    const roArgs = claudeArgs("claude-opus-4-6", "sess-ro", true);
    expect(roArgs[roArgs.indexOf("--permission-mode") + 1]).toBe("plan");
    expect(roArgs[roArgs.indexOf("--model") + 1]).toBe("claude-opus-4-6");
    expect(roArgs[roArgs.indexOf("--resume") + 1]).toBe("sess-ro");
  });
});

describe("createChatDriver readOnly propagation and permission toolKind", () => {
  it("propagates readOnly, tags edit/ExitPlanMode toolKind, and passes full multiline command in ClaudeDriver", async () => {
    const dir = makeTempDir();
    const scriptPath = join(dir, "fake-claude-perm.mjs");
    writeFileSync(
      scriptPath,
      [
        "import { createInterface } from 'node:readline';",
        "const rl = createInterface({ input: process.stdin });",
        "let step = 0;",
        "rl.on('line', (line) => {",
        "  const msg = JSON.parse(line);",
        "  if (msg.type === 'user') {",
        "    console.log(JSON.stringify({ type: 'control_request', request_id: 'req-edit', request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: 'src/a.ts' } } }));",
        "    return;",
        "  }",
        "  if (msg.type === 'control_response') {",
        "    step += 1;",
        "    if (step === 1) {",
        "      console.log(JSON.stringify({ type: 'control_request', request_id: 'req-exit-plan', request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: {} } }));",
        "      return;",
        "    }",
        "    if (step === 2) {",
        "      console.log(JSON.stringify({ type: 'control_request', request_id: 'req-ps', request: { subtype: 'can_use_tool', tool_name: 'PowerShell', input: { command: 'git status\\nSet-Content src/a.ts x' } } }));",
        "      return;",
        "    }",
        "    if (step === 3) {",
        "      console.log(JSON.stringify({ type: 'control_request', request_id: 'req-read', request: { subtype: 'can_use_tool', tool_name: 'Read', input: { file_path: 'src/a.ts' } } }));",
        "      return;",
        "    }",
        "    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false }));",
        "  }",
        "});",
      ].join("\n"),
    );

    const spawns: ChatSpawnRequest[] = [];
    const seenPerms: Array<{ title: string; toolKind?: string | undefined; command?: string | undefined }> = [];
    const driver = await createChatDriver(
      { provider: "claude", cwd: dir, env: process.env, modelId: "claude-opus-4-6", readOnly: true },
      (req) => {
        spawns.push(req);
        return spawn(process.execPath, [scriptPath], { cwd: dir, stdio: ["pipe", "pipe", "pipe"] });
      },
      {
        onMessageDelta: () => {},
        onToolCall: () => {},
        onPermission: (req) => {
          seenPerms.push({ title: req.title, toolKind: req.toolKind, command: req.command });
          req.respond(req.toolKind === "edit" || req.toolKind === "switch_mode" ? "deny" : "allow");
        },
        onSessionId: () => {},
        onClose: () => {},
      },
    );

    const outcome = await driver.send("review this", []);
    expect(outcome).toBe("finished");
    expect(spawns).toHaveLength(1);
    expect(spawns[0]!.readOnly).toBe(true);
    expect(seenPerms).toEqual([
      { title: "Write: src/a.ts", toolKind: "edit", command: undefined },
      { title: "ExitPlanMode", toolKind: "switch_mode", command: undefined },
      { title: "PowerShell: git status", toolKind: undefined, command: "git status\nSet-Content src/a.ts x" },
      { title: "Read: src/a.ts", toolKind: undefined, command: undefined },
    ]);

    driver.close();
    await driver.exited;
  });

  it("propagates readOnly and tags fileChange vs commandExecution in CodexDriver", async () => {
    const dir = makeTempDir();
    const scriptPath = join(dir, "fake-codex-perm.mjs");
    writeFileSync(
      scriptPath,
      [
        "import { createInterface } from 'node:readline';",
        "const send = (f) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...f }) + '\\n');",
        "let step = 0;",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') { send({ id: msg.id, result: {} }); return; }",
        "  if (msg.method === 'initialized') return;",
        "  if (msg.method === 'thread/start') { send({ id: msg.id, result: { thread: { id: 'thr-1' } } }); return; }",
        "  if (msg.method === 'turn/start') {",
        "    send({ id: msg.id, result: { turn: { id: 'turn-1' } } });",
        "    send({ id: 'p-1', method: 'item/fileChange/requestApproval', params: { itemId: 'fc-1', reason: 'Apply patch' } });",
        "    return;",
        "  }",
        "  if (msg.result && msg.id === 'p-1') {",
        "    send({ id: 'p-2', method: 'item/commandExecution/requestApproval', params: { itemId: 'cmd-1', command: 'git status' } });",
        "    return;",
        "  }",
        "  if (msg.result && msg.id === 'p-2') {",
        "    step += 1;",
        "    send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });",
        "  }",
        "});",
      ].join("\n"),
    );

    const spawns: ChatSpawnRequest[] = [];
    const seenPerms: Array<{ title: string; toolKind?: string | undefined }> = [];
    const driver = await createChatDriver(
      { provider: "codex", cwd: dir, env: process.env, modelId: "gpt-5.4", readOnly: true },
      (req) => {
        spawns.push(req);
        return spawn(process.execPath, [scriptPath], { cwd: dir, stdio: ["pipe", "pipe", "pipe"] });
      },
      {
        onMessageDelta: () => {},
        onToolCall: () => {},
        onPermission: (req) => {
          seenPerms.push({ title: req.title, toolKind: req.toolKind });
          req.respond(req.toolKind === "edit" ? "decline" : "accept");
        },
        onSessionId: () => {},
        onClose: () => {},
      },
    );

    expect(spawns).toHaveLength(1);
    expect(spawns[0]!.readOnly).toBe(true);

    const outcome = await driver.send("review this", []);
    expect(outcome).toBe("finished");
    expect(seenPerms).toEqual([
      { title: "Apply patch", toolKind: "edit" },
      { title: "Run: git status", toolKind: "execute" },
    ]);

    driver.close();
    await driver.exited;
  });

  it("propagates readOnly and forwards toolCall.kind in AcpDriver", async () => {
    const dir = makeTempDir();
    const scriptPath = join(dir, "fake-acp-perm.mjs");
    writeFileSync(
      scriptPath,
      [
        "import { createInterface } from 'node:readline';",
        "const send = (f) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...f }) + '\\n');",
        "let promptId = null;",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') { send({ id: msg.id, result: { protocolVersion: 1 } }); return; }",
        "  if (msg.method === 'session/new') { send({ id: msg.id, result: { sessionId: 'acp-1' } }); return; }",
        "  if (msg.method === 'session/set_mode' || msg.method === 'session/set_model') { send({ id: msg.id, result: {} }); return; }",
        "  if (msg.method === 'session/prompt') {",
        "    promptId = msg.id;",
        "    send({ id: 'perm-1', method: 'session/request_permission', params: { sessionId: 'acp-1', toolCall: { toolCallId: 'tc-1', title: 'Modify file', kind: 'edit' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } });",
        "    return;",
        "  }",
        "  if (msg.id === 'perm-1' && promptId !== null) {",
        "    send({ id: promptId, result: { stopReason: 'end_turn' } });",
        "  }",
        "});",
      ].join("\n"),
    );

    const spawns: ChatSpawnRequest[] = [];
    const seenPerms: Array<{ title: string; toolKind?: string | undefined }> = [];
    const driver = await createChatDriver(
      { provider: "antigravity", cwd: dir, env: process.env, modelId: "gemini-3-flash", readOnly: true },
      (req) => {
        spawns.push(req);
        return spawn(process.execPath, [scriptPath], { cwd: dir, stdio: ["pipe", "pipe", "pipe"] });
      },
      {
        onMessageDelta: () => {},
        onToolCall: () => {},
        onPermission: (req) => {
          seenPerms.push({ title: req.title, toolKind: req.toolKind });
          req.respond("deny");
        },
        onSessionId: () => {},
        onClose: () => {},
      },
    );

    expect(spawns).toHaveLength(1);
    expect(spawns[0]!.readOnly).toBe(true);

    const outcome = await driver.send("review this", []);
    expect(outcome).toBe("finished");
    expect(seenPerms).toEqual([{ title: "Modify file", toolKind: "edit" }]);

    driver.close();
    await driver.exited;
  });
});
