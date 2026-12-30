import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { killProcessTree } from "../bounded-spawn.js";
import { ProjectChat } from "../project-chat.js";
import { ReviewSettingsStore } from "../review-settings.js";
import type { GitRunner } from "../sessions/worktree.js";
import { AcpDriver, type ChatSpawnFn } from "./cli-drivers.js";
import { TaskReviewRunner, type TaskReviewInfo } from "./review.js";

const tempDirs: string[] = [];
const cleanupPids = new Set<number>();

function makeTempDir(prefix = "meridian-proc-lifecycle-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

async function waitForPidDead(pid: number, timeoutMs = 6_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isPidAlive(pid);
}

async function waitForFileContent(path: string, timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = readFileSync(path, "utf8").trim();
      if (text) return text;
    } catch {
      // Wait for child to write file.
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for file: ${path}`);
}

/**
 * Writes a fake ACP CLI script (simulating `agy.exe acp`) that spawns a persistent
 * grandchild process (simulating a `python.exe` helper), writes the grandchild PID to
 * `GRANDCHILD_PID_FILE`, and intentionally stays alive when stdin closes so tests verify
 * process-tree termination (taskkill /T /F on Windows, process-group SIGKILL on POSIX).
 */
function createFakeAcpTreeScript(dir: string): string {
  const scriptPath = join(dir, "fake-acp-tree.mjs");
  const script = `
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const mode = process.env.FAKE_ACP_MODE || "normal";
const pidFile = process.env.GRANDCHILD_PID_FILE || "";
const promptLogFile = process.env.PROMPT_LOG_FILE || "";
const toolBurstCount = Number(process.env.FAKE_ACP_TOOL_BURST || "0");
const sessionId = process.env.FAKE_ACP_SESSION_ID || "acp-sess-1";
const stayAliveOnEof = process.env.FAKE_ACP_STAY_ALIVE_ON_EOF !== "0";

// Spawn a persistent grandchild that ignores stdin and sleeps for 2 minutes.
const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000);"], {
  stdio: "ignore",
  windowsHide: true,
});
if (pidFile && grandchild.pid) {
  writeFileSync(pidFile, String(grandchild.pid), "utf8");
}

// Keep the parent alive even after stdin EOF so we test tree termination.
const keepAlive = stayAliveOnEof ? setInterval(() => {}, 60_000) : null;

const writeFrame = (frame) => {
  try { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n"); } catch {}
};

let activePromptId = null;

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  const { id, method, params } = frame;

  if (method === "initialize") {
    if (mode === "init-fail") {
      writeFrame({ id, error: { code: -32000, message: "Synthetic initialize failure" } });
      return;
    }
    writeFrame({ id, result: { protocolVersion: 1 } });
    return;
  }

  if (method === "session/load") {
    const loaded = params?.sessionId || sessionId;
    writeFrame({ id, result: { sessionId: loaded } });
    return;
  }

  if (method === "session/new") {
    writeFrame({ id, result: { sessionId } });
    return;
  }

  if (method === "session/set_config_option") {
    writeFrame({ id, result: { configOptions: [{ id: params.configId, currentValue: params.value }] } });
    return;
  }

  if (method === "session/set_mode" || method === "session/set_model") {
    writeFrame({ id, result: {} });
    return;
  }

  if (method === "session/cancel") {
    if (mode === "ignore-cancel") return;
    if (activePromptId !== null) {
      const pidToCancel = activePromptId;
      activePromptId = null;
      writeFrame({ id: pidToCancel, result: { stopReason: "cancelled" } });
    }
    return;
  }

  if (method === "session/prompt") {
    const sid = params?.sessionId || sessionId;
    if (promptLogFile && Array.isArray(params?.prompt)) {
      const text = params.prompt.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text).join("\\n");
      appendFileSync(promptLogFile, JSON.stringify(text) + "\\n", "utf8");
    }
    if (mode === "hang" || mode === "ignore-cancel") {
      activePromptId = id;
      writeFrame({
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Working..." },
          },
        },
      });
      return;
    }
    if (mode === "prompt-fail") {
      writeFrame({ id, error: { code: -32000, message: "Synthetic ACP prompt failure" } });
      return;
    }
    if (toolBurstCount > 0) {
      for (let i = 0; i < toolBurstCount; i++) {
        writeFrame({
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "burst-tool-" + i,
              title: "Tool " + i,
              status: "completed",
            },
          },
        });
      }
    }
    const replyText = mode === "review"
      ? [
          "Looks good.",
          "",
          "\`\`\`meridian-review",
          JSON.stringify({ verdict: "approve", summary: "Clean change.", findings: [] }),
          "\`\`\`",
        ].join("\\n")
      : "Reply from " + sid;
    writeFrame({
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: replyText },
        },
      },
    });
    writeFrame({ id, result: { stopReason: "end_turn" } });
  }
});

process.stdin.on("end", () => {
  if (!stayAliveOnEof && keepAlive) clearInterval(keepAlive);
});
`;
  writeFileSync(scriptPath, script, "utf8");
  return scriptPath;
}

function mockStreamRes(chunks: string[]): ServerResponse {
  const res = new EventEmitter() as EventEmitter & Record<string, unknown>;
  Object.assign(res, {
    destroyed: false,
    writableEnded: false,
    writableLength: 0,
    socket: { setNoDelay: () => {} },
    writeHead: () => res,
    flushHeaders: () => {},
    write: (chunk: string) => { chunks.push(chunk); return true; },
    end: () => { res.writableEnded = true; res.emit("close"); },
    destroy: () => { res.destroyed = true; res.emit("close"); },
  });
  return res as unknown as ServerResponse;
}

afterEach(() => {
  for (const pid of cleanupPids) {
    if (isPidAlive(pid)) {
      try {
        if (process.platform === "win32") {
          killProcessTree(pid);
        } else {
          process.kill(pid, "SIGKILL");
        }
      } catch {
        // Ignore cleanup failures.
      }
    }
  }
  cleanupPids.clear();
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("AcpDriver process-tree termination", () => {
  it("terminates both the ACP child and its spawned grandchild when close() is called", async () => {
    const dir = makeTempDir();
    const scriptPath = createFakeAcpTreeScript(dir);
    const pidFile = join(dir, "grandchild.pid");
    let parentPid = 0;

    const spawnCli: ChatSpawnFn = (req) => {
      const child = spawn(process.execPath, [scriptPath], {
        cwd: req.cwd,
        env: { ...process.env, GRANDCHILD_PID_FILE: pidFile, FAKE_ACP_MODE: "normal" },
        stdio: "pipe",
        windowsHide: true,
        detached: process.platform !== "win32",
      });
      if (child.pid) {
        parentPid = child.pid;
        cleanupPids.add(child.pid);
      }
      return child;
    };

    const driver = await AcpDriver.create("antigravity", dir, process.env, "gemini-3-flash", undefined, spawnCli, {
      onMessageDelta: () => {},
      onToolCall: () => {},
      onPermission: () => {},
      onSessionId: () => {},
      onClose: () => {},
    });

    const grandchildPid = Number(await waitForFileContent(pidFile));
    cleanupPids.add(grandchildPid);
    expect(isPidAlive(parentPid)).toBe(true);
    expect(isPidAlive(grandchildPid)).toBe(true);

    driver.close();
    await driver.exited;

    expect(isPidAlive(parentPid)).toBe(false);
    // Killed with its group, but still listed until the system has collected it.
    expect(await waitForPidDead(grandchildPid)).toBe(true);
  });

  it("terminates the spawned process tree when ACP initialize fails", async () => {
    const dir = makeTempDir();
    const scriptPath = createFakeAcpTreeScript(dir);
    const pidFile = join(dir, "grandchild-init-fail.pid");
    let parentPid = 0;

    const spawnCli: ChatSpawnFn = (req) => {
      const child = spawn(process.execPath, [scriptPath], {
        cwd: req.cwd,
        env: { ...process.env, GRANDCHILD_PID_FILE: pidFile, FAKE_ACP_MODE: "init-fail" },
        stdio: "pipe",
        windowsHide: true,
        detached: process.platform !== "win32",
      });
      if (child.pid) {
        parentPid = child.pid;
        cleanupPids.add(child.pid);
      }
      return child;
    };

    await expect(
      AcpDriver.create("antigravity", dir, process.env, "gemini-3-flash", undefined, spawnCli, {
        onMessageDelta: () => {},
        onToolCall: () => {},
        onPermission: () => {},
        onSessionId: () => {},
        onClose: () => {},
      }),
    ).rejects.toThrow();

    const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
    cleanupPids.add(grandchildPid);
    expect(await waitForPidDead(parentPid)).toBe(true);
    expect(await waitForPidDead(grandchildPid)).toBe(true);
  });

  it("terminates the spawned grandchild even when the ACP parent exits immediately on stdin EOF", async () => {
    const dir = makeTempDir();
    const scriptPath = createFakeAcpTreeScript(dir);
    const pidFile = join(dir, "grandchild-eof.pid");
    let parentPid = 0;

    const spawnCli: ChatSpawnFn = (req) => {
      const child = spawn(process.execPath, [scriptPath], {
        cwd: req.cwd,
        env: {
          ...process.env,
          GRANDCHILD_PID_FILE: pidFile,
          FAKE_ACP_MODE: "normal",
          FAKE_ACP_STAY_ALIVE_ON_EOF: "0",
        },
        stdio: "pipe",
        windowsHide: true,
        detached: process.platform !== "win32",
      });
      if (child.pid) {
        parentPid = child.pid;
        cleanupPids.add(child.pid);
      }
      return child;
    };

    const driver = await AcpDriver.create("antigravity", dir, process.env, "gemini-3-flash", undefined, spawnCli, {
      onMessageDelta: () => {},
      onToolCall: () => {},
      onPermission: () => {},
      onSessionId: () => {},
      onClose: () => {},
    });

    const grandchildPid = Number(await waitForFileContent(pidFile));
    cleanupPids.add(grandchildPid);
    expect(isPidAlive(parentPid)).toBe(true);
    expect(isPidAlive(grandchildPid)).toBe(true);

    driver.close();
    await driver.exited;

    expect(isPidAlive(parentPid)).toBe(false);
    // Killed with its group, but still listed until the system has collected it.
    expect(await waitForPidDead(grandchildPid)).toBe(true);
  });
});

describe("TaskReviewRunner process-tree teardown", () => {
  const noopGit: GitRunner = async (args) => {
    if (args[0] === "rev-parse") return { code: 0, stdout: "deadbeef1234567890\n", stderr: "" };
    if (args[0] === "rev-list") return { code: 0, stdout: "1\n", stderr: "" };
    if (args[0] === "diff") return { code: 0, stdout: "apps/bridge/src/a.ts\n", stderr: "" };
    if (args[0] === "status") return { code: 0, stdout: "", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };

  function makeRunner(dir: string, spawnCli: ChatSpawnFn, reviewTimeoutMs?: number): TaskReviewRunner {
    const settingsStore = new ReviewSettingsStore(dir);
    settingsStore.save({
      rankedModels: ["antigravity:gemini-3-flash"],
      excludeAuthorProvider: false,
      verifyUiByDefault: false,
      instructions: "",
    });
    const task: TaskReviewInfo = {
      root: dir,
      folder: dir,
      branch: "task/test-1",
      base: "main",
      title: "Test review",
      model: "claude:claude-sonnet-4-6",
      landed: false,
      running: false,
    };
    return new TaskReviewRunner(dir, settingsStore, {
      getTask: () => task,
      getAvailableModels: async () => [{ id: "antigravity:gemini-3-flash", label: "Gemini 3 Flash" }],
      resolveAccountEnv: async () => ({ env: process.env, accountId: undefined }),
      spawnCli,
      git: noopGit,
      reviewTimeoutMs,
    });
  }

  async function waitForReviewIdle(runner: TaskReviewRunner, timeoutMs = 8_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (runner.activeRuns === 0) return;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error("Timed out waiting for review to finish.");
  }

  it.each([
    { label: "completion", mode: "review", action: "none" as const, expectedStatus: "completed" },
    { label: "failure", mode: "prompt-fail", action: "none" as const, expectedStatus: "failed" },
    { label: "cancellation", mode: "hang", action: "cancel" as const, expectedStatus: "canceled" },
    { label: "timeout", mode: "hang", action: "timeout" as const, expectedStatus: "failed" },
  ])("always closes its ACP process tree on review $label", async ({ mode, action, expectedStatus }) => {
    const dir = makeTempDir();
    const scriptPath = createFakeAcpTreeScript(dir);
    const pidFile = join(dir, `rev-${mode}-${action}.pid`);
    let parentPid = 0;

    const spawnCli: ChatSpawnFn = (req) => {
      const child = spawn(process.execPath, [scriptPath], {
        cwd: req.cwd,
        env: { ...process.env, GRANDCHILD_PID_FILE: pidFile, FAKE_ACP_MODE: mode },
        stdio: "pipe",
        windowsHide: true,
        detached: process.platform !== "win32",
      });
      if (child.pid) {
        parentPid = child.pid;
        cleanupPids.add(child.pid);
      }
      return child;
    };

    const runner = makeRunner(dir, spawnCli, action === "timeout" ? 250 : 10_000);
    try {
      await runner.start("proj", "sess-1", { model: "antigravity:gemini-3-flash" });
      const grandchildPid = Number(await waitForFileContent(pidFile));
      cleanupPids.add(grandchildPid);

      if (action === "cancel") {
        runner.cancel("proj", "sess-1");
      }

      await waitForReviewIdle(runner);
      const snap = await runner.snapshot("proj", "sess-1");
      expect(snap.latest?.status).toBe(expectedStatus);
      expect(await waitForPidDead(parentPid)).toBe(true);
      expect(await waitForPidDead(grandchildPid)).toBe(true);
    } finally {
      await runner.dispose();
    }
  });
});

describe("ProjectChat idle driver eviction and session resume", () => {
  it("evicts an idle ACP driver after idleDriverTimeoutMs without erroring open streams and resumes sessionId on the next turn", async () => {
    const dir = makeTempDir();
    const projectDir = makeTempDir("meridian-proj-");
    const scriptPath = createFakeAcpTreeScript(dir);
    const spawned: Array<{ pid: number; pidFile: string; resumeId?: string | undefined }> = [];

    const spawnCli: ChatSpawnFn = (req) => {
      const idx = spawned.length;
      const pidFile = join(dir, `chat-idle-${idx}.pid`);
      const child = spawn(process.execPath, [scriptPath], {
        cwd: req.cwd,
        env: {
          ...process.env,
          GRANDCHILD_PID_FILE: pidFile,
          FAKE_ACP_MODE: "normal",
          FAKE_ACP_SESSION_ID: "acp-resume-42",
        },
        stdio: "pipe",
        windowsHide: true,
        detached: process.platform !== "win32",
      });
      if (child.pid) {
        cleanupPids.add(child.pid);
        spawned.push({ pid: child.pid, pidFile, resumeId: req.resumeId });
      }
      return child;
    };

    const chat = new ProjectChat(dir, {
      spawnCli,
      idleDriverTimeoutMs: 150,
      maxIdleDrivers: 4,
    });

    try {
      const agyModel = (await chat.getAvailableModels()).find((m) => m.id.startsWith("antigravity:"))!.id;
      const project = { key: "alpha", folder: projectDir };
      await chat.edit(project, agyModel);

      // Attach an open browser stream and run the first turn.
      const streamChunks: string[] = [];
      const res = mockStreamRes(streamChunks);
      await chat.stream(project, res);
      chat.send(project, "First question", []);

      const deadline1 = Date.now() + 5_000;
      while (chat.activeTurns > 0 && Date.now() < deadline1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(chat.activeTurns).toBe(0);
      expect(spawned).toHaveLength(1);
      const firstGrandchild = Number(await waitForFileContent(spawned[0]!.pidFile));
      cleanupPids.add(firstGrandchild);

      // Wait for idle TTL to evict the live ACP driver + grandchild.
      expect(await waitForPidDead(spawned[0]!.pid, 4_000)).toBe(true);
      expect(await waitForPidDead(firstGrandchild, 4_000)).toBe(true);

      // Eviction must be silent: no error event pushed to the still-open browser stream.
      const events = streamChunks
        .join("")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type: string });
      expect(events.some((e) => e.type === "error")).toBe(false);

      // Next message seamlessly respawns with the persisted sessionId (session/load).
      chat.send(project, "Follow-up after idle", []);
      const deadline2 = Date.now() + 5_000;
      while (chat.activeTurns > 0 && Date.now() < deadline2) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(chat.activeTurns).toBe(0);
      expect(spawned).toHaveLength(2);
      expect(spawned[1]!.resumeId).toBe("acp-resume-42");

      res.end();
    } finally {
      await chat.dispose();
    }
  });

  it("caps idle live CLI drivers via LRU and terminates evicted process trees while keeping active turns untouched", async () => {
    const dir = makeTempDir();
    const projectDirs = [0, 1, 2, 3].map((i) => makeTempDir(`meridian-lru-${i}-`));
    const scriptPath = createFakeAcpTreeScript(dir);
    const spawnedByProject = new Map<string, { pid: number; pidFile: string; child: ChildProcessWithoutNullStreams }>();

    const spawnCli: ChatSpawnFn = (req) => {
      const idx = projectDirs.indexOf(req.cwd);
      const pidFile = join(dir, `lru-${idx}-${Date.now()}-${Math.random().toString(16).slice(2)}.pid`);
      const child = spawn(process.execPath, [scriptPath], {
        cwd: req.cwd,
        env: {
          ...process.env,
          GRANDCHILD_PID_FILE: pidFile,
          FAKE_ACP_MODE: "normal",
          FAKE_ACP_SESSION_ID: `acp-lru-${idx}`,
        },
        stdio: "pipe",
        windowsHide: true,
        detached: process.platform !== "win32",
      });
      if (child.pid) {
        cleanupPids.add(child.pid);
        spawnedByProject.set(`p${idx}`, { pid: child.pid, pidFile, child });
      }
      return child;
    };

    const chat = new ProjectChat(dir, {
      spawnCli,
      idleDriverTimeoutMs: 0,
      maxIdleDrivers: 2,
    });

    try {
      const agyModel = (await chat.getAvailableModels()).find((m) => m.id.startsWith("antigravity:"))!.id;
      for (let i = 0; i < 4; i++) {
        await chat.edit({ key: `p${i}`, folder: projectDirs[i]! }, agyModel);
      }

      // p0 and p1 are the two oldest idle drivers -> evicted when p2 and p3 opened.
      const p0 = spawnedByProject.get("p0")!;
      const p1 = spawnedByProject.get("p1")!;
      const p2 = spawnedByProject.get("p2")!;
      const p3 = spawnedByProject.get("p3")!;

      const p0Grandchild = Number(await waitForFileContent(p0.pidFile));
      const p1Grandchild = Number(await waitForFileContent(p1.pidFile));
      cleanupPids.add(p0Grandchild);
      cleanupPids.add(p1Grandchild);

      expect(await waitForPidDead(p0.pid, 4_000)).toBe(true);
      expect(await waitForPidDead(p0Grandchild, 4_000)).toBe(true);
      expect(await waitForPidDead(p1.pid, 4_000)).toBe(true);
      expect(await waitForPidDead(p1Grandchild, 4_000)).toBe(true);

      // The 2 most recently used idle drivers (p2 and p3) stay warm.
      expect(isPidAlive(p2.pid)).toBe(true);
      expect(isPidAlive(p3.pid)).toBe(true);

      // dispose() tears down the remaining warm drivers and their grandchildren.
      const p2Grandchild = Number(await waitForFileContent(p2.pidFile));
      const p3Grandchild = Number(await waitForFileContent(p3.pidFile));
      cleanupPids.add(p2Grandchild);
      cleanupPids.add(p3Grandchild);

      await chat.dispose();
      expect(await waitForPidDead(p2.pid, 4_000)).toBe(true);
      expect(await waitForPidDead(p2Grandchild, 4_000)).toBe(true);
      expect(await waitForPidDead(p3.pid, 4_000)).toBe(true);
      expect(await waitForPidDead(p3Grandchild, 4_000)).toBe(true);
    } finally {
      await chat.dispose();
    }
  });

  it("preserves a non-default model when starting a New conversation after idle eviction", async () => {
    const dir = makeTempDir();
    const projectDir = makeTempDir("meridian-new-after-evict-");
    const scriptPath = createFakeAcpTreeScript(dir);
    const spawned: Array<{ pid: number; provider: string; modelId: string }> = [];

    const spawnCli: ChatSpawnFn = (req) => {
      const pidFile = join(dir, `new-evict-${spawned.length}.pid`);
      const child = spawn(process.execPath, [scriptPath], {
        cwd: req.cwd,
        env: { ...process.env, GRANDCHILD_PID_FILE: pidFile, FAKE_ACP_MODE: "normal" },
        stdio: "pipe",
        windowsHide: true,
        detached: process.platform !== "win32",
      });
      if (child.pid) {
        cleanupPids.add(child.pid);
        spawned.push({ pid: child.pid, provider: req.provider, modelId: req.modelId });
      }
      return child;
    };

    const chat = new ProjectChat(dir, {
      spawnCli,
      idleDriverTimeoutMs: 120,
      maxIdleDrivers: 4,
    });

    try {
      const agyModel = (await chat.getAvailableModels()).find((m) => m.id.startsWith("antigravity:"))!.id;
      const project = { key: "alpha", folder: projectDir };
      await chat.edit(project, agyModel);
      expect(spawned).toHaveLength(1);
      expect(spawned[0]!.provider).toBe("antigravity");

      // Wait for idle eviction.
      expect(await waitForPidDead(spawned[0]!.pid, 4_000)).toBe(true);

      // Start a New conversation (model === undefined): must keep the chat's Antigravity model, not fall back to default.
      await chat.edit(project);
      expect(spawned).toHaveLength(2);
      expect(spawned[1]!.provider).toBe("antigravity");
      expect(`antigravity:${spawned[1]!.modelId}`).toBe(agyModel);

      const chunks: string[] = [];
      const res = mockStreamRes(chunks);
      await chat.stream(project, res);
      const snap = JSON.parse(chunks[0]!) as { type: string; model: string; messages: unknown[] };
      expect(snap.type).toBe("snapshot");
      expect(snap.model).toBe(agyModel);
      expect(snap.messages).toEqual([]);
      res.end();
    } finally {
      await chat.dispose();
    }
  });

  it("preserves pending provider-switch handoff across idle eviction before the first turn completes", async () => {
    const dir = makeTempDir();
    const projectDir = makeTempDir("meridian-handoff-evict-");
    const scriptPath = createFakeAcpTreeScript(dir);
    const promptLogFile = join(dir, "prompts.jsonl");
    const spawned: Array<{ pid: number; provider: string }> = [];

    const spawnCli: ChatSpawnFn = (req) => {
      const pidFile = join(dir, `handoff-${spawned.length}.pid`);
      const child = spawn(process.execPath, [scriptPath], {
        cwd: req.cwd,
        env: {
          ...process.env,
          GRANDCHILD_PID_FILE: pidFile,
          PROMPT_LOG_FILE: promptLogFile,
          FAKE_ACP_MODE: "normal",
          FAKE_ACP_SESSION_ID: `${req.provider}-sess-${spawned.length}`,
        },
        stdio: "pipe",
        windowsHide: true,
        detached: process.platform !== "win32",
      });
      if (child.pid) {
        cleanupPids.add(child.pid);
        spawned.push({ pid: child.pid, provider: req.provider });
      }
      return child;
    };

    const chat = new ProjectChat(dir, {
      spawnCli,
      idleDriverTimeoutMs: 120,
      maxIdleDrivers: 4,
    });

    try {
      const models = await chat.getAvailableModels();
      const agyModel = models.find((m) => m.id.startsWith("antigravity:"))!.id;
      const grokModel = models.find((m) => m.id.startsWith("grok:"))!.id;
      const project = { key: "alpha", folder: projectDir };

      // 1. Run a turn on Antigravity so the conversation has history.
      await chat.edit(project, agyModel);
      chat.send(project, "Prior user question about architecture", []);
      const deadline1 = Date.now() + 5_000;
      while (chat.activeTurns > 0 && Date.now() < deadline1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(chat.activeTurns).toBe(0);

      // 2. Switch to Grok (sets needsHandoff = true), then let the Grok driver idle-evict before sending.
      await chat.edit(project, grokModel);
      const grokInitial = spawned.at(-1)!;
      expect(grokInitial.provider).toBe("grok");
      expect(await waitForPidDead(grokInitial.pid, 4_000)).toBe(true);

      // 3. Send the first turn on Grok after eviction: it must still include the prior-conversation handoff.
      chat.send(project, "Continue from here", []);
      const deadline2 = Date.now() + 5_000;
      while (chat.activeTurns > 0 && Date.now() < deadline2) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(chat.activeTurns).toBe(0);

      const promptsAfterSwitch = readFileSync(promptLogFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string);
      expect(promptsAfterSwitch).toHaveLength(2);
      expect(promptsAfterSwitch[1]).toContain("[Meridian] Continuing this conversation in a new CLI session.");
      expect(promptsAfterSwitch[1]).toContain("Prior user question about architecture");
      expect(promptsAfterSwitch[1]).toContain("Continue from here");

      // 4. Once that turn finished, a subsequent eviction + turn must NOT resend the handoff.
      const grokResumed = spawned.at(-1)!;
      expect(await waitForPidDead(grokResumed.pid, 4_000)).toBe(true);
      chat.send(project, "Third message", []);
      const deadline3 = Date.now() + 5_000;
      while (chat.activeTurns > 0 && Date.now() < deadline3) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(chat.activeTurns).toBe(0);

      const promptsFinal = readFileSync(promptLogFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string);
      expect(promptsFinal).toHaveLength(3);
      expect(promptsFinal[2]).not.toContain("Continuing this conversation in a new CLI session.");
    } finally {
      await chat.dispose();
    }
  });

  it("preserves long in-memory transcripts (>200 messages) across idle eviction without truncating to the 200 persisted messages", async () => {
    const dir = makeTempDir();
    const projectDir = makeTempDir("meridian-long-transcript-");
    const scriptPath = createFakeAcpTreeScript(dir);
    const spawned: Array<{ pid: number }> = [];

    const spawnCli: ChatSpawnFn = (req) => {
      const pidFile = join(dir, `long-${spawned.length}.pid`);
      const child = spawn(process.execPath, [scriptPath], {
        cwd: req.cwd,
        env: {
          ...process.env,
          GRANDCHILD_PID_FILE: pidFile,
          FAKE_ACP_MODE: "normal",
          FAKE_ACP_SESSION_ID: "acp-long-1",
          FAKE_ACP_TOOL_BURST: spawned.length === 0 ? "215" : "0",
        },
        stdio: "pipe",
        windowsHide: true,
        detached: process.platform !== "win32",
      });
      if (child.pid) {
        cleanupPids.add(child.pid);
        spawned.push({ pid: child.pid });
      }
      return child;
    };

    const chat = new ProjectChat(dir, {
      spawnCli,
      idleDriverTimeoutMs: 120,
      maxIdleDrivers: 4,
    });

    try {
      const agyModel = (await chat.getAvailableModels()).find((m) => m.id.startsWith("antigravity:"))!.id;
      const project = { key: "alpha", folder: projectDir };
      await chat.edit(project, agyModel);

      chat.send(project, "Very first user message before 215 tools", []);
      const deadline = Date.now() + 5_000;
      while (chat.activeTurns > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(chat.activeTurns).toBe(0);
      expect(spawned).toHaveLength(1);

      // Wait for idle eviction to close the first CLI process.
      expect(await waitForPidDead(spawned[0]!.pid, 4_000)).toBe(true);

      // Reopen via stream(): must preserve all 217 in-memory messages (1 user + 215 tools + 1 assistant),
      // not truncate to the 200 persisted messages on disk.
      const chunks: string[] = [];
      const res = mockStreamRes(chunks);
      await chat.stream(project, res);

      // Shown at once from the transcript kept in memory, before the CLI is started again.
      const snap = JSON.parse(chunks[0]!) as { type: string; messages: Array<{ role: string; text: string }> };
      expect(snap.type).toBe("snapshot");
      expect(snap.messages.length).toBe(217);
      expect(snap.messages[0]).toMatchObject({
        role: "user",
        text: "Very first user message before 215 tools",
      });

      // The CLI then starts behind it. The live conversation is those same 217 messages, so they are not
      // sent to the stream a second time.
      for (const until = Date.now() + 5_000; spawned.length < 2 && Date.now() < until;) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(spawned).toHaveLength(2);
      await new Promise((r) => setTimeout(r, 500));
      expect(chunks.join("").split("\n").filter(Boolean)).toHaveLength(1);
      res.end();
    } finally {
      await chat.dispose();
    }
  });
});
