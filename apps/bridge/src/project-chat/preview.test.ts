import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { killProcessTree, killTreeCommand } from "../bounded-spawn.js";
import {
  PreviewRunner,
  detectPreviewCommand,
  pickFreePort,
  previewSupervisorInvocation,
  printedLoopbackUrls,
  probeLoopbackPort,
  renderPreviewCommand,
  resolvePreviewCommand,
  validatePreviewCommand,
  type PreviewChild,
  type PreviewRunnerDeps,
} from "./preview.js";

const tempDirs: string[] = [];
const cleanupPids = new Set<number>();

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "meridian-preview-"));
  tempDirs.push(dir);
  return dir;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return Boolean(await check());
}

afterEach(async () => {
  for (const pid of cleanupPids) if (alive(pid)) killProcessTree(pid);
  // Windows keeps a dying process's folder locked for a moment after the kill returns.
  await until(() => [...cleanupPids].every((pid) => !alive(pid)), 5_000);
  cleanupPids.clear();
  // A supervisor that has just killed its tree is not one of the tracked processes and can hold its
  // folder a little longer, most often when the whole suite is running. The folder is waited for; one
  // still held after that is left in the system's temporary folder rather than failing a test whose
  // own checks passed.
  for (const dir of tempDirs.splice(0)) {
    await until(() => {
      try { rmSync(dir, { recursive: true, force: true }); return true; } catch { return false; }
    }, 15_000);
  }
});

class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  constructor(readonly pid: number) { super(); }
}

/** A runner whose processes, ports and kills are all in memory. */
function fakeRunner(overrides: PreviewRunnerDeps = {}) {
  const children: FakeChild[] = [];
  const spawned: { command: string; cwd: string; env: NodeJS.ProcessEnv }[] = [];
  const killed: number[] = [];
  const listening = new Set<number>();
  let nextPort = 41_000;
  const runner = new PreviewRunner({
    spawn: (request) => {
      spawned.push(request);
      const child = new FakeChild(5_000 + children.length);
      children.push(child);
      return child as unknown as PreviewChild;
    },
    killTree: async (pid) => {
      killed.push(pid);
      // A killed server stops listening.
      listening.clear();
      children.find((child) => child.pid === pid)?.emit("exit", null);
    },
    pickPort: async () => nextPort++,
    probe: async (port) => listening.has(port),
    env: { PATH: "x", ANTHROPIC_API_KEY: "secret", MERIDIAN_UI_DIR: "elsewhere" },
    pollMs: 5,
    printedUrlGraceMs: 0,
    ...overrides,
  });
  const request = { cwd: "/copy", command: "serve --port {port}", source: "settings" as const };
  return { runner, children, spawned, killed, listening, request };
}

describe("preview command", () => {
  it("accepts one bounded line and treats an empty command as cleared", () => {
    expect(validatePreviewCommand("  pnpm dev  ")).toEqual({ ok: true, command: "pnpm dev" });
    expect(validatePreviewCommand("")).toEqual({ ok: true, command: "" });
    expect(validatePreviewCommand(7).ok).toBe(false);
    expect(validatePreviewCommand("a\nb").ok).toBe(false);
    expect(validatePreviewCommand("x".repeat(501)).ok).toBe(false);
  });

  it("fills the port in wherever the command names it", () => {
    expect(renderPreviewCommand("vite --port {port} --open http://localhost:{port}", 4321))
      .toBe("vite --port 4321 --open http://localhost:4321");
    expect(renderPreviewCommand("node server.js", 4321)).toBe("node server.js");
  });

  it("detects the first of dev, start and preview from package.json with the folder's package manager", () => {
    const dir = tempDir();
    expect(detectPreviewCommand(dir)).toBeNull();
    writeFileSync(join(dir, "package.json"), "not json");
    expect(detectPreviewCommand(dir)).toBeNull();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { build: "tsc" } }));
    expect(detectPreviewCommand(dir)).toBeNull();

    // A dev server that reads PORT needs nothing appended; one that does not gets --port.
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { start: "node server.js", preview: "vite preview" } }));
    expect(detectPreviewCommand(dir)).toBe("npm run start");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { dev: "vite", start: "node server.js" } }));
    expect(detectPreviewCommand(dir)).toBe("npm run dev -- --port {port}");
    writeFileSync(join(dir, "pnpm-lock.yaml"), "");
    expect(detectPreviewCommand(dir)).toBe("pnpm run dev --port {port}");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ packageManager: "yarn@4.1.0", scripts: { preview: "next start" } }));
    expect(detectPreviewCommand(dir)).toBe("yarn run preview --port {port}");
  });

  it("prefers the project's saved command over detection", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { dev: "vite" } }));
    expect(resolvePreviewCommand(" custom {port} ", dir)).toEqual({ command: "custom {port}", source: "settings" });
    expect(resolvePreviewCommand(undefined, dir)).toEqual({ command: "npm run dev -- --port {port}", source: "package.json" });
    expect(resolvePreviewCommand("  ", tempDir())).toBeNull();
  });

  it("reads loopback addresses a server printed, through colour codes", () => {
    expect(printedLoopbackUrls("  \u001b[32m➜\u001b[39m  Local:   \u001b[36mhttp://localhost:\u001b[1m5173\u001b[22m/\u001b[39m\n"))
      .toEqual([{ url: "http://localhost:5173/", port: 5173 }]);
    expect(printedLoopbackUrls("listening on http://127.0.0.1:8080/app and https://0.0.0.0:8443"))
      .toEqual([{ url: "http://localhost:8080/app", port: 8080 }, { url: "https://localhost:8443/", port: 8443 }]);
    expect(printedLoopbackUrls("see https://example.test:8080/docs")).toEqual([]);
  });
});

describe("port selection", () => {
  it("picks a free loopback port that a server can then bind", async () => {
    const port = await pickFreePort();
    expect(port).toBeGreaterThan(1023);
    expect(await probeLoopbackPort(port)).toBe(false);
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    try {
      expect(await probeLoopbackPort(port)).toBe(true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("hands each preview its own port, in the command and in PORT, with secrets left out of the environment", async () => {
    const { runner, spawned, request } = fakeRunner();
    const first = await runner.start("a", request);
    const second = await runner.start("b", request);
    expect(first).toMatchObject({ state: "starting", port: 41_000, command: "serve --port 41000", commandSource: "settings" });
    expect(second.port).toBe(41_001);
    expect(spawned[0]).toMatchObject({ command: "serve --port 41000", cwd: "/copy" });
    expect(spawned[0]!.env).toMatchObject({ PORT: "41000", BROWSER: "none", PATH: "x" });
    expect(spawned[0]!.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(spawned[0]!.env.MERIDIAN_UI_DIR).toBeUndefined();
    expect(spawned[1]!.env.PORT).toBe("41001");
    await runner.dispose();
  });
});

describe("readiness", () => {
  it("is starting until the port accepts a connection, then ready with its address", async () => {
    const { runner, children, listening, request } = fakeRunner();
    await runner.start("a", request);
    children[0]!.stdout.emit("data", Buffer.from("building…\n"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runner.status("a")).toMatchObject({ state: "starting", url: null, log: "building…\n" });

    listening.add(41_000);
    expect(await until(() => runner.status("a").state === "ready")).toBe(true);
    expect(runner.status("a")).toMatchObject({ url: "http://localhost:41000/", port: 41_000, detail: null });
    // A second click answers with the running preview instead of starting another.
    expect(await runner.start("a", request)).toMatchObject({ state: "ready", port: 41_000 });
    expect(children).toHaveLength(1);
    await runner.dispose();
  });

  it("keeps the path and scheme the server printed for its own port", async () => {
    const { runner, children, listening, request } = fakeRunner();
    await runner.start("a", request);
    children[0]!.stderr.emit("data", "ready at https://127.0.0.1:41000/app/\n");
    listening.add(41_000);
    expect(await until(() => runner.status("a").state === "ready")).toBe(true);
    expect(runner.status("a").url).toBe("https://localhost:41000/app/");
    await runner.dispose();
  });

  it("follows a server that ignored the port to the address it printed, once that address answers", async () => {
    const { runner, children, listening, request } = fakeRunner();
    await runner.start("a", request);
    children[0]!.stdout.emit("data", "Local: http://localhost:5173/\n");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runner.status("a").state).toBe("starting");
    expect(await runner.runningServers()).toEqual([]);
    listening.add(5173);
    expect(await until(() => runner.status("a").state === "ready")).toBe(true);
    expect(runner.status("a")).toMatchObject({ url: "http://localhost:5173/", port: 41_000 });
    expect(await runner.runningServers()).toEqual([{ key: "a", port: 5173, pid: 5000 }]);
    listening.clear();
    expect(await runner.runningServers()).toEqual([]);
    await runner.dispose();
    expect(await runner.runningServers()).toEqual([]);
  });

  it("waits out the grace period before trusting a printed address on another port", async () => {
    const { runner, children, listening, request } = fakeRunner({ printedUrlGraceMs: 60_000 });
    listening.add(8740);
    await runner.start("a", request);
    children[0]!.stdout.emit("data", "proxying to http://localhost:8740\n");
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(runner.status("a").state).toBe("starting");
    await runner.dispose();
  });

  it("fails when the command ends before anything listens, keeping its output", async () => {
    const { runner, children, killed, request } = fakeRunner();
    await runner.start("a", request);
    children[0]!.stderr.emit("data", "\u001b[31mERR\u001b[39m missing script: dev\n");
    children[0]!.emit("exit", 1);
    expect(runner.status("a")).toMatchObject({
      state: "failed", url: null, detail: "The preview command ended before a server was listening (exit code 1).",
      log: "ERR missing script: dev\n",
    });
    expect(runner.activePids()).toEqual([]);
    expect(killed).toEqual([]);
    // A failed preview can be started again.
    expect((await runner.start("a", request)).state).toBe("starting");
    expect(children).toHaveLength(2);
    await runner.dispose();
  });

  it("fails when the command cannot be started", async () => {
    const runner = new PreviewRunner({ spawn: () => { throw new Error("spawn ENOENT"); }, pickPort: async () => 41_000 });
    expect(await runner.start("a", { cwd: "/copy", command: "x", source: "package.json" })).toMatchObject({
      state: "failed", detail: "The preview command could not be started: spawn ENOENT",
    });
  });

  it("kills the tree and fails when nothing listens in time", async () => {
    const { runner, killed, request } = fakeRunner({ readinessTimeoutMs: 20 });
    await runner.start("a", request);
    expect(await until(() => runner.status("a").state === "failed")).toBe(true);
    expect(killed).toEqual([5_000]);
    expect(runner.status("a").detail).toBe("Nothing was listening on port 41000 after 0 seconds.");
    expect(runner.activePids()).toEqual([]);
  });

  it("reports a ready server that ends on its own as stopped, with the reason", async () => {
    const { runner, children, listening, request } = fakeRunner();
    await runner.start("a", request);
    listening.add(41_000);
    await until(() => runner.status("a").state === "ready");
    children[0]!.emit("exit", 0);
    expect(runner.status("a")).toMatchObject({
      state: "stopped", url: null, detail: "The preview server ended on its own (exit code 0).",
    });
  });
});

describe("teardown", () => {
  async function ready(key = "a") {
    const made = fakeRunner();
    await made.runner.start(key, made.request);
    made.listening.add(41_000);
    await until(() => made.runner.status(key).state === "ready");
    expect(made.runner.activePids()).toEqual([5_000]);
    return made;
  }

  it("Stop kills the process tree and leaves a stopped record with its log", async () => {
    const { runner, children, killed } = await ready();
    children[0]!.stdout.emit("data", "served /\n");
    expect(await runner.stop("a", "stop")).toMatchObject({ state: "stopped", url: null, detail: null, log: "served /\n" });
    expect(killed).toEqual([5_000]);
    expect(runner.activePids()).toEqual([]);
    // Stopping again, or stopping a task that never had one, kills nothing.
    await runner.stop("a", "stop");
    expect((await runner.stop("never", "stop")).state).toBe("stopped");
    expect(killed).toEqual([5_000]);
  });

  it("closing the task kills the process tree and forgets the preview", async () => {
    const { runner, killed } = await ready();
    expect(await runner.stop("a", "task-close")).toMatchObject({ state: "stopped", command: null, log: "" });
    expect(killed).toEqual([5_000]);
    expect(runner.activePids()).toEqual([]);
    expect(runner.status("a").startedAt).toBeNull();
  });

  it("merging the task kills the process tree and forgets the preview", async () => {
    const { runner, killed } = await ready();
    await runner.stop("a", "merge");
    expect(killed).toEqual([5_000]);
    expect(runner.activePids()).toEqual([]);
    expect(runner.status("a").command).toBeNull();
  });

  it("Bridge shutdown kills every running preview and refuses new ones", async () => {
    const { runner, killed, listening, request } = await ready();
    await runner.start("b", request);
    listening.add(41_001);
    expect(runner.activePids()).toEqual([5_000, 5_001]);
    await runner.dispose();
    expect(killed.sort()).toEqual([5_000, 5_001]);
    expect(runner.activePids()).toEqual([]);
    await expect(runner.start("c", request)).rejects.toThrow("shut down");
  });

  it("holds a stop until the killed server has let go of its port", async () => {
    const made = fakeRunner();
    // The kill returns while the dying server still holds its port for a moment.
    const runner = new PreviewRunner({
      spawn: () => { const child = new FakeChild(6_000); made.children.push(child); return child as unknown as PreviewChild; },
      killTree: async (pid) => {
        made.killed.push(pid);
        made.children[0]!.emit("exit", null);
        setTimeout(() => made.listening.clear(), 120);
      },
      pickPort: async () => 41_700,
      probe: async (port) => made.listening.has(port),
      pollMs: 5,
    });
    await runner.start("a", made.request);
    made.listening.add(41_700);
    await until(() => runner.status("a").state === "ready");
    await runner.stop("a", "task-close");
    expect(made.killed).toEqual([6_000]);
    expect(made.listening.has(41_700)).toBe(false);
  });

  it("a stop that arrives while the preview is still starting kills it too", async () => {
    let releasePort!: (port: number) => void;
    const { runner, killed, request } = fakeRunner({
      pickPort: () => new Promise<number>((resolve) => { releasePort = resolve; }),
    });
    const starting = runner.start("a", request);
    const stopping = runner.stop("a", "task-close");
    releasePort(41_500);
    await Promise.all([starting, stopping]);
    expect(killed).toEqual([5_000]);
    expect(runner.activePids()).toEqual([]);
  });

  it("does not keep calling a preview live when its process is not seen to end", async () => {
    const { runner, request, listening } = fakeRunner({ killTree: async () => {}, releaseWaitMs: 20 });
    await runner.start("a", request);
    listening.add(41_000);
    await until(() => runner.status("a").state === "ready");
    expect((await runner.stop("a", "stop")).state).toBe("stopped");
    expect(runner.activePids()).toEqual([]);
  }, 15_000);
});

/**
 * A stand-in dev server: the command starts a second process that listens on
 * PORT, the way a package manager starts a dev server, and writes both pids.
 */
function writeServer(dir: string): { command: string; pidFile: string } {
  const pidFile = join(dir, "pids.json");
  const server = join(dir, "server.cjs");
  writeFileSync(server, [
    'const http = require("node:http");',
    'http.createServer((req, res) => res.end("preview ok")).listen(Number(process.env.PORT), "127.0.0.1", () => {',
    '  require("node:fs").writeFileSync(process.argv[2], JSON.stringify({ launcher: process.ppid, server: process.pid }));',
    "});",
  ].join("\n"));
  const launcher = join(dir, "launcher.cjs");
  writeFileSync(launcher, [
    'const { spawn } = require("node:child_process");',
    'spawn(process.execPath, [process.argv[2], process.argv[3]], { stdio: "inherit" });',
    "setInterval(() => {}, 60000);",
  ].join("\n"));
  return { command: `"${process.execPath}" "${launcher}" "${server}" "${pidFile}"`, pidFile };
}

async function readPids(pidFile: string): Promise<{ launcher: number; server: number }> {
  let pids: { launcher: number; server: number } | undefined;
  await until(() => {
    try { pids = JSON.parse(readFileSync(pidFile, "utf8")); return true; } catch { return false; }
  }, 20_000);
  if (!pids) throw new Error("The stand-in server never started.");
  cleanupPids.add(pids.launcher);
  cleanupPids.add(pids.server);
  return pids;
}

describe("real processes", () => {
  it("starts a server on the chosen port, serves it, and leaves no process behind after Stop", async () => {
    const dir = tempDir();
    const { command, pidFile } = writeServer(dir);
    const runner = new PreviewRunner({ pollMs: 50 });
    try {
      const started = await runner.start("a", { cwd: dir, command, source: "settings" });
      expect(started.state).toBe("starting");
      const [supervisor] = runner.activePids();
      cleanupPids.add(supervisor!);
      expect(await until(() => runner.status("a").state === "ready", 20_000)).toBe(true);
      const status = runner.status("a");
      expect(status.url).toBe(`http://localhost:${status.port}/`);
      expect(await (await fetch(`http://127.0.0.1:${status.port}/`)).text()).toBe("preview ok");
      const pids = await readPids(pidFile);
      expect(alive(pids.launcher) && alive(pids.server) && alive(supervisor!)).toBe(true);

      expect((await runner.stop("a", "stop")).state).toBe("stopped");
      expect(await until(() => !alive(pids.launcher) && !alive(pids.server) && !alive(supervisor!))).toBe(true);
      expect(await probeLoopbackPort(status.port!)).toBe(false);
    } finally {
      await runner.dispose();
    }
  }, 40_000);

  it("kills the tree when the process that started it dies without running any teardown", async () => {
    const dir = tempDir();
    const { command, pidFile } = writeServer(dir);
    const port = await pickFreePort();
    // Stands in for a Bridge that is ended by force: it starts the supervisor and is then killed outright.
    const parentScript = join(dir, "parent.cjs");
    writeFileSync(parentScript, [
      'const { spawn } = require("node:child_process");',
      "const { file, args } = JSON.parse(process.argv[2]);",
      'spawn(file, args, { stdio: ["pipe", "ignore", "ignore"], windowsHide: true, detached: true });',
      "setInterval(() => {}, 60000);",
    ].join("\n"));
    const parent = spawn(process.execPath, [parentScript, JSON.stringify(previewSupervisorInvocation(command))], {
      cwd: dir, env: { ...process.env, PORT: String(port) }, stdio: "ignore", windowsHide: true,
    });
    cleanupPids.add(parent.pid!);
    const pids = await readPids(pidFile);
    expect(await probeLoopbackPort(port)).toBe(true);

    parent.kill("SIGKILL");
    expect(await until(() => !alive(pids.launcher) && !alive(pids.server), 15_000)).toBe(true);
    // The system lets go of a killed process's listening socket a moment after the process is gone.
    expect(await until(async () => !(await probeLoopbackPort(port)), 5_000)).toBe(true);
  }, 40_000);

  it("runs the command through the resolved system shell and tree killer on Windows", () => {
    const { file, args } = previewSupervisorInvocation("pnpm dev", { platform: "win32", systemRoot: "X:\\Win" });
    expect(file).toBe(process.execPath);
    expect(args[0]).toBe("-e");
    const spec = JSON.parse(args[2]!) as { file: string; args: string[]; verbatim: boolean; killTree: string };
    expect(spec.args).toEqual(["/d", "/s", "/c", '"pnpm dev"']);
    expect(spec.verbatim).toBe(true);
    expect(spec.file.replace(/\\/g, "/").toLowerCase()).toMatch(/win\/system32\/cmd\.exe$/);
    expect(spec.killTree).toBe(killTreeCommand("X:\\Win"));
  });
});
