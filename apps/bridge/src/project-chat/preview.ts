/**
 * A task's live web-app preview: one command, run in the task's copy with a free
 * loopback port, watched until something listens, and torn down as a whole
 * process tree on Stop, task close, merge and Bridge shutdown.
 *
 * Web apps only. There is no multi-service, container or desktop preview here.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import type {
  TaskPreviewCommandSource,
  TaskPreviewState,
  TaskPreviewStatus,
} from "../../../../shared/contracts/preview.js";
import { killProcessTreeAndWait, killTreeCommand, scrubChildEnv } from "../bounded-spawn.js";

export const MAX_PREVIEW_COMMAND_LENGTH = 500;
/** Replaced by the chosen port wherever it appears in a preview command. */
export const PREVIEW_PORT_PLACEHOLDER = "{port}";

const DEFAULT_READINESS_TIMEOUT_MS = 120_000;
const DEFAULT_POLL_MS = 250;
const DEFAULT_PROBE_TIMEOUT_MS = 400;
/** How long the handed-out port stays the only candidate before an address the server printed is tried. */
const DEFAULT_PRINTED_URL_GRACE_MS = 3_000;
const EXIT_WAIT_MS = 5_000;
/** How long a stop waits for the killed server to let go of its port. */
const DEFAULT_RELEASE_WAIT_MS = 3_000;
const LOG_TAIL_CHARS = 8 * 1024;

export type PreviewStopReason = "stop" | "task-close" | "merge" | "dispose";

/**
 * The project's saved preview command, checked. An empty string clears it.
 * One line, bounded: it is run through the system shell in a task's copy.
 */
export function validatePreviewCommand(value: unknown): { ok: true; command: string } | { ok: false; error: string } {
  if (typeof value !== "string") return { ok: false, error: "The preview command must be text." };
  const command = value.trim();
  if (command.length > MAX_PREVIEW_COMMAND_LENGTH) {
    return { ok: false, error: `The preview command is limited to ${MAX_PREVIEW_COMMAND_LENGTH} characters.` };
  }
  if (/[\u0000-\u001f\u007f]/u.test(command)) {
    return { ok: false, error: "The preview command must be a single line." };
  }
  return { ok: true, command };
}

/** Scripts tried in order: a dev server needs no build, so it shows the copy's current files. */
const PREVIEW_SCRIPTS = ["dev", "start", "preview"] as const;
/** Dev servers that ignore `PORT` and take `--port`. */
const PORT_FLAG_TOOLS = /\b(vite|astro|next|nuxt|webpack|rspack|rsbuild|parcel|svelte-kit|remix|ng\s+serve)\b/;

function packageManager(folder: string, manifest: Record<string, unknown>): "pnpm" | "yarn" | "bun" | "npm" {
  const declared = typeof manifest.packageManager === "string" ? manifest.packageManager.split("@")[0] : "";
  if (declared === "pnpm" || declared === "yarn" || declared === "bun" || declared === "npm") return declared;
  if (existsSync(join(folder, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(folder, "yarn.lock"))) return "yarn";
  if (existsSync(join(folder, "bun.lockb")) || existsSync(join(folder, "bun.lock"))) return "bun";
  return "npm";
}

/** The command for the first of `dev`, `start`, `preview` in the folder's `package.json`, or null. */
export function detectPreviewCommand(folder: string): string | null {
  let manifest: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    manifest = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const scripts = manifest.scripts;
  if (scripts === null || typeof scripts !== "object" || Array.isArray(scripts)) return null;
  const table = scripts as Record<string, unknown>;
  const name = PREVIEW_SCRIPTS.find((script) => typeof table[script] === "string" && (table[script] as string).trim());
  if (!name) return null;
  const manager = packageManager(folder, manifest);
  const run = `${manager} run ${name}`;
  if (!PORT_FLAG_TOOLS.test(table[name] as string)) return run;
  // npm keeps arguments for itself unless they follow `--`.
  return `${run}${manager === "npm" ? " --" : ""} --port ${PREVIEW_PORT_PLACEHOLDER}`;
}

/** The project's own command when one is saved, else whatever the task's `package.json` offers. */
export function resolvePreviewCommand(
  configured: string | undefined,
  folder: string,
): { command: string; source: TaskPreviewCommandSource } | null {
  const saved = configured?.trim();
  if (saved) return { command: saved, source: "settings" };
  const detected = detectPreviewCommand(folder);
  return detected ? { command: detected, source: "package.json" } : null;
}

export function renderPreviewCommand(command: string, port: number): string {
  return command.split(PREVIEW_PORT_PLACEHOLDER).join(String(port));
}

/** A port nothing is listening on, chosen by the OS. */
export function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address !== null && typeof address === "object" ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("No free port."))));
    });
  });
}

function connects(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    let settled = false;
    const finish = (up: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(up);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/** True when something accepts connections on the port. Dev servers bind `localhost` as IPv4 or IPv6. */
export async function probeLoopbackPort(port: number, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS): Promise<boolean> {
  const [v4, v6] = await Promise.all([connects("127.0.0.1", port, timeoutMs), connects("::1", port, timeoutMs)]);
  return v4 || v6;
}

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b[@-_]/g;
const PRINTED_URL = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})(?:\/[^\s"'<>)]*)?/g;

/** Loopback addresses a server printed, as `localhost` URLs with their port. */
export function printedLoopbackUrls(text: string): { url: string; port: number }[] {
  const found: { url: string; port: number }[] = [];
  for (const match of text.replace(ANSI, "").matchAll(PRINTED_URL)) {
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) continue;
    let parsed: URL;
    try { parsed = new URL(match[0]); } catch { continue; }
    parsed.hostname = "localhost";
    found.push({ url: parsed.toString(), port });
  }
  return found;
}

/**
 * Runs between the Bridge and the preview command. A Bridge that is stopped by
 * force never gets to run its own teardown, so this small process watches the
 * pipe it holds from the Bridge: when that pipe ends, it kills the command's
 * whole tree and exits. Stdout and stderr pass straight through.
 *
 * It must be started detached. On Windows, Node ends its own direct children
 * when it dies but not their descendants: a supervisor started the ordinary way
 * would be ended with the Bridge before it could act, leaving the dev server
 * (a grandchild) running with nothing left to stop it.
 */
const SUPERVISOR_SOURCE = [
  'const { spawn, spawnSync } = require("node:child_process");',
  "const spec = JSON.parse(process.argv[1]);",
  "const child = spawn(spec.file, spec.args, {",
  '  stdio: ["ignore", "inherit", "inherit"], windowsHide: true, windowsVerbatimArguments: spec.verbatim === true,',
  "});",
  "let ending = false;",
  "function end() {",
  "  if (ending) return;",
  "  ending = true;",
  '  if (process.platform === "win32") {',
  '    if (child.pid) try { spawnSync(spec.killTree, ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch {}',
  "  } else {",
  '    try { child.kill("SIGKILL"); } catch {}',
  '    try { process.kill(-process.pid, "SIGKILL"); } catch {}',
  "  }",
  "  process.exit(1);",
  "}",
  'child.on("error", (error) => { console.error(String((error && error.message) || error)); process.exit(127); });',
  'child.on("exit", (code) => process.exit(code === null ? 1 : code));',
  'process.stdin.on("end", end);',
  'process.stdin.on("close", end);',
  'process.stdin.on("error", end);',
  "process.stdin.resume();",
].join("\n");

/** The supervisor process that runs `command` through the system shell. */
export function previewSupervisorInvocation(
  command: string,
  options?: { readonly platform?: NodeJS.Platform; readonly systemRoot?: string },
): { file: string; args: string[] } {
  const platform = options?.platform ?? process.platform;
  const spec = platform === "win32"
    ? {
      // `/s /c "<command>"` hands the line to cmd as written, the way a terminal would take it.
      file: join(options?.systemRoot ?? process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"),
      args: ["/d", "/s", "/c", `"${command}"`],
      verbatim: true,
      killTree: killTreeCommand(options?.systemRoot),
    }
    : { file: "/bin/sh", args: ["-c", command], verbatim: false, killTree: "" };
  return { file: process.execPath, args: ["-e", SUPERVISOR_SOURCE, JSON.stringify(spec)] };
}

export interface PreviewChild {
  readonly pid?: number | undefined;
  readonly stdout?: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown } | null;
  readonly stderr?: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown } | null;
  on(event: "exit", listener: (code: number | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export type PreviewSpawn = (request: { command: string; cwd: string; env: NodeJS.ProcessEnv }) => PreviewChild;

const spawnSupervised: PreviewSpawn = ({ command, cwd, env }) => {
  const { file, args } = previewSupervisorInvocation(command);
  return nodeSpawn(file, args, {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    // Outlives a Bridge that dies (see SUPERVISOR_SOURCE); elsewhere also its own process group,
    // so one signal reaches the whole tree.
    detached: true,
    // The stdin pipe is never written to: its end is how the supervisor learns the Bridge is gone.
    stdio: ["pipe", "pipe", "pipe"],
  });
};

export interface PreviewRunnerDeps {
  readonly spawn?: PreviewSpawn;
  readonly killTree?: (pid: number) => Promise<void>;
  readonly pickPort?: () => Promise<number>;
  readonly probe?: (port: number) => Promise<boolean>;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly readinessTimeoutMs?: number;
  readonly pollMs?: number;
  readonly printedUrlGraceMs?: number;
  readonly releaseWaitMs?: number;
  readonly log?: (message: string) => void;
}

interface Entry {
  readonly command: string;
  readonly source: TaskPreviewCommandSource;
  readonly port: number;
  /** Where the server was found listening: `port`, or the one it printed when it ignored that. */
  listeningPort: number | null;
  readonly startedAt: number;
  state: TaskPreviewState;
  url: string | null;
  detail: string | null;
  log: string;
  pid: number | undefined;
  /** Set once the command's process has ended, or never started. */
  ended: boolean;
  exited: Promise<void>;
  markExited: () => void;
  stopReason: PreviewStopReason | "timeout" | null;
  stopping: Promise<void> | null;
  timer: NodeJS.Timeout | undefined;
  printed: Map<number, { url: string; seenAt: number }>;
}

const STOPPED: TaskPreviewStatus = {
  state: "stopped", url: null, port: null, command: null, commandSource: null, startedAt: null, detail: null, log: "",
};

function describeExit(code: number | null): string {
  return typeof code === "number" ? `exit code ${code}` : "no exit code";
}

/** Tracks one preview per task in Bridge memory. Nothing here starts a preview by itself. */
export class PreviewRunner {
  private readonly entries = new Map<string, Entry>();
  private readonly starting = new Map<string, Promise<TaskPreviewStatus>>();
  private disposed = false;

  constructor(private readonly deps: PreviewRunnerDeps = {}) {}

  /** Process ids of every preview whose command is still running. */
  activePids(): number[] {
    return [...this.entries.values()].flatMap((entry) => (!entry.ended && entry.pid ? [entry.pid] : []));
  }

  /** A supervisor can outlive its listener. Recheck the actual port, including any fallback. */
  async runningServers() {
    const probe = this.deps.probe ?? probeLoopbackPort;
    const candidates = [...this.entries].map(async ([key, entry]) => {
      const port = entry.listeningPort;
      if (entry.state !== "ready" || entry.stopping || port === null) return null;
      if (!await probe(port).catch(() => false)) return null;
      if (entry.ended || entry.stopping || this.entries.get(key) !== entry) return null;
      return { key, port, pid: entry.pid ?? null };
    });
    return (await Promise.all(candidates)).filter((server) => server !== null);
  }

  status(key: string): TaskPreviewStatus {
    const entry = this.entries.get(key);
    if (!entry) return STOPPED;
    return {
      state: entry.state,
      url: entry.state === "ready" ? entry.url : null,
      port: entry.port,
      command: entry.command,
      commandSource: entry.source,
      startedAt: new Date(entry.startedAt).toISOString(),
      detail: entry.detail,
      log: entry.log.replace(ANSI, "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ""),
    };
  }

  /** Starts the task's preview, or answers with the one already running. */
  start(
    key: string,
    request: { cwd: string; command: string; source: TaskPreviewCommandSource },
  ): Promise<TaskPreviewStatus> {
    const inFlight = this.starting.get(key);
    if (inFlight) return inFlight;
    const work = this.launch(key, request).finally(() => this.starting.delete(key));
    this.starting.set(key, work);
    return work;
  }

  private async launch(
    key: string,
    request: { cwd: string; command: string; source: TaskPreviewCommandSource },
  ): Promise<TaskPreviewStatus> {
    if (this.disposed) throw new Error("The preview runner is shut down.");
    const current = this.entries.get(key);
    if (current?.stopping) await current.stopping;
    if (current && !current.ended) return this.status(key);

    const now = this.deps.now ?? Date.now;
    const port = await (this.deps.pickPort ?? pickFreePort)();
    if (this.disposed) throw new Error("The preview runner is shut down.");
    const command = renderPreviewCommand(request.command, port);
    let markExited: () => void = () => {};
    const entry: Entry = {
      command,
      source: request.source,
      port,
      listeningPort: null,
      startedAt: now(),
      state: "starting",
      url: null,
      detail: null,
      log: "",
      pid: undefined,
      ended: false,
      exited: new Promise<void>((resolve) => { markExited = resolve; }),
      markExited: () => markExited(),
      stopReason: null,
      stopping: null,
      timer: undefined,
      printed: new Map(),
    };
    this.entries.set(key, entry);

    const end = (state: TaskPreviewState, detail: string | null): void => {
      if (entry.ended) return;
      entry.ended = true;
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = undefined;
      entry.state = state;
      entry.url = null;
      entry.detail = detail;
      entry.markExited();
    };

    let child: PreviewChild;
    try {
      child = (this.deps.spawn ?? spawnSupervised)({
        command,
        cwd: request.cwd,
        env: {
          ...scrubChildEnv(this.deps.env ?? process.env, { stripHarnessNesting: true }),
          PORT: String(port),
          // Dev servers that open a browser tab on start would open one per click.
          BROWSER: "none",
        },
      });
    } catch (error) {
      end("failed", `The preview command could not be started: ${error instanceof Error ? error.message : String(error)}`);
      return this.status(key);
    }
    entry.pid = child.pid;
    this.deps.log?.(`[preview] started pid ${child.pid ?? "?"} on port ${port} in ${request.cwd}`);

    const onData = (chunk: Buffer | string): void => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      entry.log = (entry.log + text).slice(-LOG_TAIL_CHARS);
      for (const found of printedLoopbackUrls(text)) {
        if (!entry.printed.has(found.port)) entry.printed.set(found.port, { url: found.url, seenAt: now() });
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", (error) => {
      end("failed", `The preview command could not be started: ${error.message}`);
    });
    child.on("exit", (code) => {
      if (entry.stopReason === "timeout") return end("failed", entry.detail);
      if (entry.stopReason) return end("stopped", null);
      if (entry.state === "starting") {
        return end("failed", `The preview command ended before a server was listening (${describeExit(code)}).`);
      }
      end("stopped", `The preview server ended on its own (${describeExit(code)}).`);
    });

    const probe = this.deps.probe ?? probeLoopbackPort;
    const pollMs = this.deps.pollMs ?? DEFAULT_POLL_MS;
    const timeoutMs = this.deps.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS;
    const graceMs = this.deps.printedUrlGraceMs ?? DEFAULT_PRINTED_URL_GRACE_MS;
    const check = async (): Promise<void> => {
      entry.timer = undefined;
      if (entry.ended || entry.stopReason || entry.state !== "starting") return;
      let url: string | null = null;
      let listeningPort = port;
      if (await probe(port)) {
        url = entry.printed.get(port)?.url ?? `http://localhost:${port}/`;
      } else {
        // A server that ignored the port says where it went. Wait a moment first, so a line about
        // some other local service is not mistaken for the preview while the real port is opening.
        for (const [printedPort, printed] of entry.printed) {
          if (printedPort === port || now() - printed.seenAt < graceMs) continue;
          if (await probe(printedPort)) { url = printed.url; listeningPort = printedPort; break; }
        }
      }
      if (entry.ended || entry.stopReason || entry.state !== "starting") return;
      if (url) {
        entry.state = "ready";
        entry.url = url;
        entry.listeningPort = listeningPort;
        this.deps.log?.(`[preview] ready at ${url}`);
        return;
      }
      if (now() - entry.startedAt >= timeoutMs) {
        entry.detail = `Nothing was listening on port ${port} after ${Math.round(timeoutMs / 1000)} seconds.`;
        void this.kill(key, entry, "timeout");
        return;
      }
      entry.timer = setTimeout(() => void check(), pollMs);
      entry.timer.unref();
    };
    entry.timer = setTimeout(() => void check(), pollMs);
    entry.timer.unref();
    return this.status(key);
  }

  private kill(key: string, entry: Entry, reason: PreviewStopReason | "timeout"): Promise<void> {
    if (entry.stopping) return entry.stopping;
    if (entry.ended) return Promise.resolve();
    entry.stopReason = reason;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    const pid = entry.pid;
    const work = (async () => {
      if (pid) await (this.deps.killTree ?? killProcessTreeAndWait)(pid);
      let waitTimer: NodeJS.Timeout | undefined;
      await Promise.race([
        entry.exited,
        new Promise<void>((resolve) => { waitTimer = setTimeout(resolve, EXIT_WAIT_MS); waitTimer.unref(); }),
      ]);
      if (waitTimer) clearTimeout(waitTimer);
      await this.waitForRelease(entry.listeningPort ?? entry.port);
      if (!entry.ended) {
        // The kill ran and the process was not seen to end; do not keep calling it live.
        entry.ended = true;
        entry.state = reason === "timeout" ? "failed" : "stopped";
        entry.url = null;
        if (reason !== "timeout") entry.detail = null;
        entry.markExited();
      }
      this.deps.log?.(`[preview] stopped pid ${pid ?? "?"} (${reason})`);
    })().finally(() => { entry.stopping = null; });
    entry.stopping = work;
    return work;
  }

  /**
   * The kill returns once the processes are told to end, not once the system has finished tearing them
   * down. A stop holds until the server's port is let go, so what follows it (a close removing the copy,
   * the next preview) starts from a server that is really gone.
   */
  private async waitForRelease(port: number): Promise<void> {
    const probe = this.deps.probe ?? probeLoopbackPort;
    const deadline = Date.now() + (this.deps.releaseWaitMs ?? DEFAULT_RELEASE_WAIT_MS);
    while (await probe(port).catch(() => false)) {
      if (Date.now() >= deadline) {
        this.deps.log?.(`[preview] port ${port} was still open after the preview was stopped`);
        return;
      }
      await new Promise<void>((resolve) => { setTimeout(resolve, 50).unref(); });
    }
  }

  /**
   * Stops the task's preview and resolves once its process tree has been killed.
   * A closed or merged task has no copy left to preview, so its record goes too.
   */
  async stop(key: string, reason: PreviewStopReason): Promise<TaskPreviewStatus> {
    const starting = this.starting.get(key);
    if (starting) await starting.catch(() => {});
    const entry = this.entries.get(key);
    if (!entry) return STOPPED;
    await this.kill(key, entry, reason);
    if (reason !== "stop") {
      if (this.entries.get(key) === entry) this.entries.delete(key);
      return STOPPED;
    }
    if (entry.state !== "failed") {
      entry.state = "stopped";
      entry.detail = null;
    }
    return this.status(key);
  }

  /** Bridge shutdown: refuses new previews and kills every running one. */
  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.allSettled([...this.starting.values()]);
    await Promise.allSettled([...this.entries.keys()].map((key) => this.stop(key, "dispose")));
  }
}
