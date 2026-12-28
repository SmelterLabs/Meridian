import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ChatBackendError, ChatExitError, claudeArgs, describeCliExit, sanitizeCliDiagnostic } from "./acp.js";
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
  it("uses the chosen effort with the same model and resume id, leaving reviews alone", () => {
    expect(claudeArgs("opus[1m]", "saved", false, "medium").slice(-6))
      .toEqual(["--model", "opus[1m]", "--effort", "medium", "--resume", "saved"]);
    expect(claudeArgs("opus", undefined, true)).not.toContain("--effort");
  });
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

  it("limits read-only Claude to inspection without a plan handshake", () => {
    const roArgs = claudeArgs("claude-opus-4-6", "sess-ro", true);
    expect(roArgs[roArgs.indexOf("--permission-mode") + 1]).toBe("manual");
    expect(roArgs).toEqual(expect.arrayContaining(["--restricted", "--strict-mcp-config"]));
    expect(roArgs[roArgs.indexOf("--tools") + 1]).toBe("");
    expect(claudeArgs("opus")).not.toContain("--restricted");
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
      { title: "PowerShell: git status Set-Content src/a.ts x", toolKind: undefined, command: "git status\nSet-Content src/a.ts x" },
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
        "  if (msg.method === 'config/read') { send({ id: msg.id, result: { config: { mcp_servers: { mail: {} } } } }); return; }",
        "  if (msg.method === 'thread/start') {",
        "    const p = msg.params;",
        "    const look = p.environments?.length === 0 && p.sandbox === 'read-only' && p.approvalPolicy === 'untrusted' && p.config.mcp_servers.mail.enabled === false && p.dynamicTools.length === 7;",
        "    send({ id: msg.id, result: { thread: { id: look ? 'thr-1' : '' } } }); return;",
        "  }",
        "  if (msg.method === 'turn/start') {",
        "    if (msg.params.environments?.length !== 0 || msg.params.model !== 'gpt-5.4' || msg.params.serviceTierForTurn !== 'priority') process.exit(1);",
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
      { provider: "codex", cwd: dir, env: process.env, modelId: "gpt-5.4@fast", readOnly: true },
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

  it("gives the person Codex's whole command, every file of an edit and any wider access asked for", async () => {
    const dir = makeTempDir();
    const scriptPath = join(dir, "fake-codex-prompt.mjs");
    // The harmful part is after the 200 characters the title keeps, and before an inner shell the title unwraps.
    const command = `zsh -lc "npm test ${"-- --quiet ".repeat(40)}; ./second-part.sh; bash -c 'npm test'"`;
    const oversized = "x".repeat(128 * 1024 + 7);
    const access = { fileSystem: { write: ["/srv/shared"] } };
    const frames = [
      { method: "item/started", params: { item: { type: "commandExecution", id: "cmd-1", command, cwd: "/work" } } },
      { id: "p-1", method: "item/commandExecution/requestApproval", params: { itemId: "cmd-1", command, cwd: "/work", reason: "Run the tests", additionalPermissions: access } },
      { method: "item/started", params: { item: { type: "fileChange", id: "fc-1", changes: [
        { path: "src/a.ts", kind: { type: "update", move_path: "src/b.ts" }, diff: "" },
        { path: ".git/hooks/pre-commit", kind: { type: "add" }, diff: "" },
        { path: "src/old.ts", kind: { type: "delete" }, diff: "" },
      ] } } },
      { id: "p-2", method: "item/fileChange/requestApproval", params: { itemId: "fc-1", reason: "Tidy up", grantRoot: "/srv" } },
      { id: "p-3", method: "item/fileChange/requestApproval", params: { itemId: "never-announced" } },
      { id: "p-4", method: "item/commandExecution/requestApproval", params: { itemId: "cmd-2", command: oversized } },
      { method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } } },
    ];
    writeFileSync(join(dir, "frames.json"), JSON.stringify(frames));
    writeFileSync(
      scriptPath,
      [
        "import { createInterface } from 'node:readline';",
        "import { readFileSync } from 'node:fs';",
        "const send = (f) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...f }) + '\\n');",
        "const frames = JSON.parse(readFileSync(new URL('./frames.json', import.meta.url), 'utf8'));",
        "const play = () => { while (frames.length) { const f = frames.shift(); send(f); if (f.id) return; } };",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') { send({ id: msg.id, result: {} }); return; }",
        "  if (msg.method === 'thread/start') { send({ id: msg.id, result: { thread: { id: 'thr-1' } } }); return; }",
        "  if (msg.method === 'turn/start') { send({ id: msg.id, result: { turn: { id: 'turn-1' } } }); play(); return; }",
        "  if (msg.result) play();",
        "});",
      ].join("\n"),
    );

    const prompts: unknown[] = [];
    const driver = await createChatDriver(
      { provider: "codex", cwd: dir, env: process.env, modelId: "gpt-5.4", autoApprove: false },
      () => spawn(process.execPath, [scriptPath], { cwd: dir, stdio: ["pipe", "pipe", "pipe"] }),
      {
        onMessageDelta: () => {},
        onToolCall: () => {},
        onPermission: (req) => {
          prompts.push(req.prompt);
          req.respond("decline");
        },
        onSessionId: () => {},
        onClose: () => {},
      },
    );
    expect(await driver.send("go", [])).toBe("finished");
    expect(prompts).toEqual([
      { title: "Codex asks to run a command", details: [
        { label: "Command", text: command },
        { label: "Folder", text: "/work" },
        { label: "Also asks for this access", text: JSON.stringify(access, null, 2) },
        { label: "Codex's reason", text: "Run the tests" },
      ] },
      { title: "Codex asks to change files", details: [
        { label: "Files", text: "Change src/a.ts and move it to src/b.ts\nAdd .git/hooks/pre-commit\nDelete src/old.ts" },
        { label: "Also asks to write anywhere in", text: "/srv" },
        { label: "Codex's reason", text: "Tidy up" },
      ] },
      { title: "Codex asks to change files", details: [{ label: "Files", text: "Codex did not say which files." }] },
      { title: "Codex asks to run a command", details: [{ label: "Command", text: oversized.slice(0, 128 * 1024), omitted: 7 }] },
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

describe("why a CLI ended reaches the chat", () => {
  const callbacks = (closed: Array<{ reason: string | undefined; resumeRefused: boolean | undefined }>) => ({
    onMessageDelta: () => {},
    onToolCall: () => {},
    onPermission: () => {},
    onSessionId: () => {},
    onClose: (reason?: string, info?: { resumeRefused?: boolean | undefined }) => {
      closed.push({ reason, resumeRefused: info?.resumeRefused });
    },
  });
  const until = async (done: () => boolean) => {
    for (let attempt = 0; !done(); attempt++) {
      if (attempt > 500) throw new Error("Timed out.");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  /** A real process running `source`, whatever CLI was asked for. */
  const runs = (source: string) => (req: ChatSpawnRequest) =>
    spawn(process.execPath, ["-e", source, req.resumeId ?? ""], { stdio: "pipe", cwd: req.cwd });

  it("cleans what a CLI wrote before it is shown", () => {
    expect(sanitizeCliDiagnostic("\u001b[31mError:\u001b[0m not signed in\r\n")).toBe("Error: not signed in");
    expect(sanitizeCliDiagnostic("401 for Authorization: Bearer abcdefghijklmnop123456")).not.toContain("abcdefghijklmnop123456");
    expect(sanitizeCliDiagnostic("bad key sk-ant-api03-AAAABBBBCCCCDDDD rejected")).toBe("bad key [redacted] rejected");
    expect(sanitizeCliDiagnostic('{"api_key": "0123456789abcdef"}')).not.toContain("0123456789abcdef");
    expect(sanitizeCliDiagnostic("cannot read C:\\Users\\somebody\\.claude\\session.json")).toBe("cannot read ~\\.claude\\session.json");
    expect(sanitizeCliDiagnostic("cannot read /home/somebody/.claude/session.json")).toBe("cannot read ~/.claude/session.json");
    // Only the end of a long output is kept, and never more than a few hundred characters.
    expect(sanitizeCliDiagnostic("one\ntwo\nthree\nfour\nfive")).toBe("three four five");
    expect(sanitizeCliDiagnostic("x".repeat(5000)).length).toBeLessThanOrEqual(400);
    expect(sanitizeCliDiagnostic(" \n\t ")).toBe("");
    expect(describeCliExit("Claude", { code: 3, stderr: "boom\n" })).toBe("Claude exited with code 3: boom");
    expect(describeCliExit("Codex", { code: 0 })).toBe("Codex exited with code 0.");
    expect(describeCliExit("Grok", { spawnError: "spawn grok EACCES" })).toBe("Grok could not be started: spawn grok EACCES");
  });

  it("says a missing program is missing, without the path the start was sent to", () => {
    expect(describeCliExit("Claude", { spawnError: `spawn ${join(makeTempDir(), "claude")} ENOENT` }))
      .toBe("Claude could not be started: its program was not found on this computer. Install Claude again, then retry.");
    // The program is there, so it is the folder it was to run in that is missing.
    expect(describeCliExit("Claude", { spawnError: `spawn ${process.execPath} ENOENT` }))
      .toMatch(/^Claude could not be started: spawn .* ENOENT$/);
  });

  it.each([
    { readOnly: false, diagnostic: "unknown option '--restricted'" },
    { readOnly: true, diagnostic: "unknown option '--effort'" },
    { readOnly: true, diagnostic: "Invalid API key" },
  ])("keeps unrelated Claude startup diagnostics ($diagnostic, readOnly=$readOnly)", async ({ readOnly, diagnostic }) => {
    const driver = await createChatDriver(
      { provider: "claude", cwd: makeTempDir(), env: process.env, modelId: "claude-test", readOnly },
      runs(`process.stderr.write(${JSON.stringify(diagnostic)}); process.exitCode = 1;`),
      callbacks([]),
    );
    await expect(driver.send("hi", [])).rejects.toMatchObject({ said: `Claude exited with code 1: ${diagnostic}` });
    await driver.exited;
  });

  it("ClaudeDriver reports the exit code and stderr of a process that dies mid-turn", async () => {
    const closed: Array<{ reason: string | undefined; resumeRefused: boolean | undefined }> = [];
    const driver = await createChatDriver(
      { provider: "claude", cwd: makeTempDir(), env: process.env, modelId: "claude-test" },
      runs("process.stdin.once('data', () => { process.stderr.write('Invalid API key · Please run /login\\n'); process.exitCode = 7; process.stdin.destroy(); });"),
      callbacks(closed),
    );
    const failure = await driver.send("hi", []).then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(ChatExitError);
    expect((failure as ChatExitError).said).toBe("Claude exited with code 7: Invalid API key · Please run /login");
    // It was not a refused resume: the session, if any, is kept.
    expect((failure as ChatExitError).resumeRefused).toBe(false);
    await until(() => closed.length > 0);
    expect(closed).toEqual([{ reason: "Claude exited with code 7: Invalid API key · Please run /login", resumeRefused: false }]);
    await driver.exited;
  });

  it("ClaudeDriver marks a refused --resume, by Claude's own result frame and by a silent exit", async () => {
    const refusal = [
      "process.stdin.once('data', () => {",
      "  const id = process.argv[1];",
      "  console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: id, errors: ['No conversation found with session ID: ' + id], startup_failure_reason: 'resume_target_not_found' }));",
      "  process.stderr.write('No conversation found with session ID: ' + id + '\\n');",
      "  process.exitCode = 1; process.stdin.destroy();",
      "});",
    ].join("\n");
    for (const [source, expected] of [
      [refusal, "No conversation found with session ID: stale-1"],
      ["process.stdin.once('data', () => { process.stderr.write('cannot load session\\n'); process.exitCode = 1; process.stdin.destroy(); });",
        "Claude exited with code 1: cannot load session"],
    ] as const) {
      const closed: Array<{ reason: string | undefined; resumeRefused: boolean | undefined }> = [];
      const sessionIds: string[] = [];
      const driver = await createChatDriver(
        { provider: "claude", cwd: makeTempDir(), env: process.env, modelId: "claude-test", resumeId: "stale-1" },
        runs(source),
        { ...callbacks(closed), onSessionId: (id) => { sessionIds.push(id); } },
      );
      const failure = await driver.send("hi", []).then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(ChatExitError);
      expect((failure as ChatExitError).said).toBe(expected);
      expect((failure as ChatExitError).resumeRefused).toBe(true);
      await until(() => closed.length > 0);
      expect(closed[0]!.resumeRefused).toBe(true);
      expect(closed[0]!.reason).toContain("Claude exited with code 1");
      // The id Claude refused is not announced as this conversation's session.
      expect(sessionIds).toEqual([]);
      await driver.exited;
    }
  });

  it("ClaudeDriver keeps a resumed session when the failure says nothing about the session", async () => {
    const kill = "process.stdin.once('data', () => { process.kill(process.pid, 'SIGKILL'); });";
    const authThenExit = [
      "process.stdin.once('data', () => {",
      "  console.log(JSON.stringify({ type: 'result', is_error: true, session_id: process.argv[1], result: 'Invalid API key · Please run /login' }));",
      "  process.exitCode = 1; process.stdin.destroy();",
      "});",
    ].join("\n");
    const cases: Array<[string, (req: ChatSpawnRequest) => ReturnType<typeof spawn>, RegExp]> = [
      // The CLI is not installed: nothing was learned about the session.
      ["missing", (req) => spawn(join(makeTempDir(), "no-such-cli"), [], { stdio: "pipe", cwd: req.cwd }), /^Claude could not be started: its program was not found on this computer\./],
      // Killed before it wrote anything (no exit code on POSIX, a non-zero one on Windows without a word either way).
      ...(process.platform === "win32" ? [] : [["killed", runs(kill), /^Claude was stopped by SIGKILL\.$/] as [string, ReturnType<typeof runs>, RegExp]]),
      // A failed result with no init frame that is not a refusal, then exit 1: a sign-in problem, not the session.
      ["auth", runs(authThenExit), /^Invalid API key · Please run \/login$/],
    ];
    for (const [name, spawnCli, said] of cases) {
      const closed: Array<{ reason: string | undefined; resumeRefused: boolean | undefined }> = [];
      const driver = await createChatDriver(
        { provider: "claude", cwd: makeTempDir(), env: process.env, modelId: "claude-test", resumeId: "live-1" },
        spawnCli as never,
        callbacks(closed),
      );
      const failure = await driver.send("hi", []).then(() => null, (error: unknown) => error);
      expect(failure, name).toBeInstanceOf(ChatBackendError);
      expect((failure as ChatBackendError).said, name).toMatch(said);
      expect((failure as { resumeRefused?: boolean }).resumeRefused ?? false, name).toBe(false);
      await until(() => closed.length > 0);
      expect(closed.map(({ resumeRefused }) => resumeRefused), name).toEqual([false]);
      await driver.exited;
    }
  });

  it("ClaudeDriver passes on a failed turn's own sentence without treating it as an exit", async () => {
    const closed: Array<{ reason: string | undefined; resumeRefused: boolean | undefined }> = [];
    const driver = await createChatDriver(
      { provider: "claude", cwd: makeTempDir(), env: process.env, modelId: "claude-test", resumeId: "live-1" },
      runs([
        "process.stdin.on('data', () => {",
        "  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'live-1' }));",
        "  console.log(JSON.stringify({ type: 'result', is_error: true, session_id: 'live-1', result: 'Credit balance is too low' }));",
        "});",
      ].join("\n")),
      callbacks(closed),
    );
    const failure = await driver.send("hi", []).then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(ChatBackendError);
    expect(failure).not.toBeInstanceOf(ChatExitError);
    expect((failure as ChatBackendError).said).toBe("Credit balance is too low");
    expect(closed).toEqual([]);
    driver.close();
    await driver.exited;
  });

  it("Codex and ACP drivers say how a CLI that dies while starting ended", async () => {
    const dies = runs("process.stderr.write('fatal: not logged in. Run the login command.\\n'); process.exitCode = 4; process.stdin.destroy();");
    for (const provider of ["codex", "grok"] as const) {
      const label = provider === "codex" ? "Codex" : "Grok";
      const failure = await createChatDriver(
        { provider, cwd: makeTempDir(), env: process.env, modelId: "m" }, dies, callbacks([]),
      ).then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(ChatExitError);
      expect((failure as ChatExitError).said).toBe(`${label} exited with code 4: fatal: not logged in. Run the login command.`);
    }
    // A CLI that is not installed is said to be that, not "connection closed".
    const missing = await createChatDriver(
      { provider: "codex", cwd: makeTempDir(), env: process.env, modelId: "m" },
      (req) => spawn(join(makeTempDir(), "no-such-cli"), [], { stdio: "pipe", cwd: req.cwd }),
      callbacks([]),
    ).then(() => null, (error: unknown) => error);
    expect(missing).toBeInstanceOf(ChatExitError);
    expect((missing as ChatExitError).said).toMatch(/^Codex could not be started: its program was not found on this computer\./);
  });
});
