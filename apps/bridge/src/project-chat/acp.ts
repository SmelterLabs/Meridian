import { ChildProcess, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { findOpenCodeProgram } from "../opencode-install.js";
import { killProcessTreeAndWait } from "../bounded-spawn.js";
import { taskTimeout } from "../task-timeout.js";
import { programPath } from "../program-path.js";
import { CLAUDE_ASK_ENV, accessOf, acpAccessStart, claudeAccessArgs, type AcpTool, type ToolAccess } from "./tool-access.js";

export type RpcId = number | string;

/** A refusal from the CLI itself (an RPC error). `said` is the CLI's own sentence, e.g. a quota message. */
export class ChatBackendError extends Error {
  /** `detail`: what the CLI said about the failure beside its sentence (an HTTP status, an error code),
   *  which `account-failure.ts` reads before the words. */
  constructor(readonly said: string, readonly detail?: { status?: number | undefined; code?: string | undefined; type?: string | undefined }) {
    super("Chat backend rejected the request.");
  }
}

/** The CLI process ended on its own, or never started. `said` is what is known of why (its exit code and the
 *  end of what it wrote to stderr, cleaned by `sanitizeCliDiagnostic`). `resumeRefused`: it ended because it
 *  would not resume the session it was asked to, so a new session is the way on. */
export class ChatExitError extends ChatBackendError {
  constructor(said: string, readonly resumeRefused = false) {
    super(said);
  }
}
export type Fields = Record<string, unknown>;

const DIAGNOSTIC_LINES = 3;
const DIAGNOSTIC_CHARS = 400;
const OUTPUT_TAIL_CHARS = 8192;

/** What a CLI wrote, made fit to show in the chat: no terminal escapes, no credentials, no home folder, and
 *  only its last few lines. A CLI's stderr is whatever it chose to print, so nothing in it is trusted. */
export function sanitizeCliDiagnostic(text: string): string {
  const cleaned = text
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, "[redacted]")
    .replace(/\b(?:sk-|pk-|rk-|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|xox[abprs]-|AKIA|AIza)[A-Za-z0-9_-]{12,}/g, "[redacted]")
    .replace(/\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization)["']?\s*[:=]\s*["']?)(?!\[redacted\])[^\s"',;]{6,}/gi, "$1[redacted]")
    .replace(/[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'<>|:]+/g, "~")
    .replace(/\/(?:home|Users)\/[^/\s"'<>|:]+/g, "~");
  const lines = cleaned.split("\n").map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
  const said = lines.slice(-DIAGNOSTIC_LINES).join(" ");
  return said.length > DIAGNOSTIC_CHARS ? `${said.slice(0, DIAGNOSTIC_CHARS - 1)}…` : said;
}

/** The end of what a process wrote to a stream, bounded. */
export class OutputTail {
  private text = "";
  push(chunk: Buffer | string): void {
    this.text = (this.text + (typeof chunk === "string" ? chunk : chunk.toString("utf8"))).slice(-OUTPUT_TAIL_CHARS);
  }
  toString(): string {
    return this.text;
  }
}

/** One sentence for a CLI that ended on its own: how it ended, then what it last wrote to stderr. */
export function describeCliExit(
  label: string,
  ended: { code?: number | null | undefined; signal?: string | null | undefined; spawnError?: string | undefined; stderr?: string | undefined },
): string {
  const wrote = sanitizeCliDiagnostic(ended.stderr ?? "");
  if (ended.spawnError !== undefined) {
    // A missing program is named in words: the path in the error is where `programPath` sent the start so
    // that it would fail, not where the CLI belongs. The same error for a program that is there is about the
    // folder it was to run in, and is shown as it came.
    const program = /^spawn (.+) ENOENT$/.exec(ended.spawnError)?.[1];
    if (program !== undefined && !existsSync(program)) {
      return `${label} could not be started: its program was not found on this computer. Install ${label} again, then retry.`;
    }
    const why = sanitizeCliDiagnostic(ended.spawnError);
    return `${label} could not be started${why ? `: ${why}` : "."}`;
  }
  const how = typeof ended.code === "number" ? `${label} exited with code ${ended.code}`
    : ended.signal ? `${label} was stopped by ${ended.signal}`
      : `${label} closed its connection`;
  return wrote ? `${how}: ${wrote}` : `${how}.`;
}

export function fields(value: unknown): Fields | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
}

export function limitedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function firstExisting(candidates: readonly (string | null | undefined)[]): string | null {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

const DETACHED_NON_WINDOWS = process.platform !== "win32";
export const DEFAULT_TERMINATE_GRACE_MS = 300;
const CLOSE_SETTLE_TIMEOUT_MS = 2_000;

const terminationPromises = new WeakMap<ChildProcessWithoutNullStreams, Promise<void>>();

function destroyStdio(child: ChildProcessWithoutNullStreams): void {
  try { child.stdin.destroy(); } catch { /* ignore */ }
  try { child.stdout.destroy(); } catch { /* ignore */ }
  try { child.stderr.destroy(); } catch { /* ignore */ }
}

function isProcessExited(child: ChildProcessWithoutNullStreams): boolean {
  return typeof child.exitCode === "number" || typeof child.signalCode === "string";
}

function signalPosixGroup(child: ChildProcessWithoutNullStreams, pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
    return;
  } catch {
    // Fall back to direct child signal if the child is not a process group leader.
  }
  try { child.kill(signal); } catch { /* ignore */ }
}

function waitForExitOrGrace(
  child: ChildProcessWithoutNullStreams,
  childClosed: Promise<void> | undefined,
  graceMs: number,
): Promise<void> {
  if (isProcessExited(child) || graceMs <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("exit", done);
      child.off("close", done);
      resolve();
    };
    const timer = setTimeout(done, graceMs);
    timer.unref();
    child.once("exit", done);
    child.once("close", done);
    if (childClosed) void childClosed.then(done);
  });
}

/**
 * Cleanly stops a spawned CLI child and its entire descendant process tree:
 * closes stdin, gives the process a brief grace window to exit on its own, then
 * escalates to `taskkill /PID <pid> /T /F` on Windows (or a process-group SIGKILL
 * on POSIX) so helper subprocesses (e.g. Python/Node tools) cannot survive as orphans.
 * Resolves only after the process tree kill and child close have settled.
 */
export function terminateChildProcess(
  child: ChildProcessWithoutNullStreams,
  childClosed?: Promise<void>,
  graceMs = DEFAULT_TERMINATE_GRACE_MS,
): Promise<void> {
  const existing = terminationPromises.get(child);
  if (existing) return existing;

  const work = (async () => {
    const pid = child.pid;
    if (!(child instanceof ChildProcess) || typeof pid !== "number" || pid <= 0) {
      destroyStdio(child);
      try { child.kill(); } catch { /* ignore */ }
      return;
    }

    const waitClose = childClosed ?? new Promise<void>((resolve) => {
      if (isProcessExited(child)) {
        resolve();
        return;
      }
      child.once("close", () => resolve());
      child.once("error", () => { if (child.pid === undefined) resolve(); });
    });

    // Resume stdout/stderr so pipes cannot back-pressure during teardown.
    try { child.stdout.resume(); } catch { /* ignore */ }
    try { child.stderr.resume(); } catch { /* ignore */ }

    if (process.platform === "win32") {
      // Run the resolved System32 taskkill /T /F *before* closing stdin so a parent CLI that exits immediately
      // on stdin EOF cannot sever the parent-child link and orphan its helper subprocesses
      // before taskkill walks the process tree.
      if (!isProcessExited(child)) {
        await killProcessTreeAndWait(pid);
      }
      try { child.stdin.end(); } catch { /* ignore */ }
      destroyStdio(child);
      if (!isProcessExited(child)) {
        try { child.kill(); } catch { /* ignore */ }
      }
    } else {
      try { child.stdin.end(); } catch { /* ignore */ }
      if (!isProcessExited(child)) {
        signalPosixGroup(child, pid, "SIGTERM");
        await waitForExitOrGrace(child, waitClose, graceMs);
      }
      // Always SIGKILL the process group after the grace window even if the leader exited,
      // so any descendant that ignored SIGTERM cannot survive as an orphan.
      signalPosixGroup(child, pid, "SIGKILL");
      destroyStdio(child);
    }

    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      waitClose,
      new Promise<void>((resolve) => {
        settleTimer = setTimeout(resolve, CLOSE_SETTLE_TIMEOUT_MS);
        settleTimer.unref();
      }),
    ]);
    if (settleTimer) clearTimeout(settleTimer);
  })();

  terminationPromises.set(child, work);
  return work;
}

/**
 * `autoApprove` false starts Claude in its own default permission mode, which asks before an edit
 * as well as before a command; anything else accepts edits, as every chat used to.
 */
export function claudeArgs(modelId: string, resumeId?: string, readOnly?: boolean, effort?: string, autoApprove?: boolean, cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): string[] {
  const args = [
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    ...claudeAccessArgs(accessOf({ readOnly, autoApprove }), cwd, env),
    "--permission-prompt-tool", "stdio",
    "--model", modelId,
  ];
  if (effort) args.push("--effort", effort);
  if (resumeId) args.push("--resume", resumeId);
  return args;
}

export function spawnClaude(
  cwd: string,
  env: NodeJS.ProcessEnv,
  modelId: string,
  resumeId?: string,
  readOnly?: boolean,
  effort?: string,
  autoApprove?: boolean,
): ChildProcessWithoutNullStreams {
  const exe = claudeExecutable(env);
  const args = claudeArgs(modelId, resumeId, readOnly, effort, autoApprove, cwd, env);
  const childEnv = accessOf({ readOnly, autoApprove }) === "ask" ? { ...env, ...CLAUDE_ASK_ENV } : env;
  return spawn(programPath(exe, env), args, { cwd, env: childEnv, shell: false, windowsHide: true, detached: DETACHED_NON_WINDOWS, stdio: "pipe" });
}

export function claudeExecutable(env: NodeJS.ProcessEnv): string {
  const appData = env.APPDATA || process.env.APPDATA || "";
  return firstExisting([
    appData ? join(appData, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe") : null,
  ]) ?? "claude";
}

/** Every Codex launch (chat, PR review, model probe) uses the npm install: the one the terminal tiles launch
 *  and the CLI updater keeps current. A second copy elsewhere on the PC (a user's own, updated on its own
 *  schedule) is never used, so the models Meridian lists are always the models the running CLI accepts. */
export function spawnCodex(cwd: string, env: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams {
  const [exe, ...args] = codexCommand(env);
  return spawn(programPath(exe, env), [...args, "app-server", "--stdio"], { cwd, env, shell: false, windowsHide: true, detached: DETACHED_NON_WINDOWS, stdio: "pipe" });
}

export function codexCommand(env: NodeJS.ProcessEnv): [string, ...string[]] {
  const appData = env.APPDATA || process.env.APPDATA || "";
  const script = firstExisting([
    appData ? join(appData, "npm", "node_modules", "@openai", "codex", "bin", "codex.js") : null,
  ]);
  return script ? [process.execPath, script] : ["codex"];
}

/** Newest `muse-bin-<version>.exe` beside the launcher shim (the shim itself is a PowerShell script). */
function newestMuseBinary(env: NodeJS.ProcessEnv): string | null {
  const override = env.MUSE_BIN || process.env.MUSE_BIN;
  if (override && /\.exe$/i.test(override) && existsSync(override)) return override;
  const localAppData = env.LOCALAPPDATA || process.env.LOCALAPPDATA || "";
  if (!localAppData) return null;
  const dir = join(localAppData, "Programs", "muse");
  let names: string[];
  try { names = readdirSync(dir); } catch { return null; }
  const versions = names
    .map((name) => ({ name, parts: /^muse-bin-(\d+)\.(\d+)\.(\d+)-R(\d+)(?:\.(\d+))?\.exe$/i.exec(name) }))
    .filter((entry): entry is { name: string; parts: RegExpExecArray } => entry.parts !== null)
    .map(({ name, parts }) => ({ name, key: parts.slice(1).map((part) => Number(part ?? 0)) }));
  versions.sort((a, b) => {
    for (let i = 0; i < a.key.length; i++) if (a.key[i] !== b.key[i]) return a.key[i]! - b.key[i]!;
    return 0;
  });
  const newest = versions.at(-1);
  return newest ? join(dir, newest.name) : null;
}

/** The same OpenCode install Meridian's terminals use, found by the shared search order (opencode-install.ts). */
export function openCodeBinary(env: NodeJS.ProcessEnv): string {
  // The child's environment may be a trimmed one: what it lacks is read from the Bridge's own.
  const lookup = { ...process.env, ...env };
  return findOpenCodeProgram(lookup) ?? "opencode";
}

export type AcpCli = AcpTool;

/** The program that serves the Agent Client Protocol over stdio, per CLI. */
export function acpExecutable(cli: AcpCli, env: NodeJS.ProcessEnv): string {
  const localAppData = env.LOCALAPPDATA || process.env.LOCALAPPDATA || "";
  const userProfile = env.USERPROFILE || process.env.USERPROFILE || "";
  switch (cli) {
    case "antigravity": return firstExisting([localAppData ? join(localAppData, "agy", "bin", "agy.exe") : null]) ?? "agy";
    case "grok": return firstExisting([userProfile ? join(userProfile, ".grok", "bin", "grok.exe") : null]) ?? "grok";
    case "opencode": return openCodeBinary(env);
    case "muse": return newestMuseBinary(env) ?? "muse";
  }
}

export function spawnAcpProcess(
  exe: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): ChildProcessWithoutNullStreams {
  return spawn(programPath(exe, env), [...args], { cwd, env, shell: false, windowsHide: true, detached: DETACHED_NON_WINDOWS, stdio: "pipe" });
}

export function spawnAcp(cli: AcpCli, cwd: string, env: NodeJS.ProcessEnv, access: ToolAccess = "auto"): ChildProcessWithoutNullStreams {
  const exe = acpExecutable(cli, env);
  const start = acpAccessStart(cli, exe, env, access);
  const child = spawnAcpProcess(exe, start.args, cwd, start.env);
  if (start.ended) child.once("close", start.ended);
  return child;
}

/** Model ids Meridian keeps only as a label: the CLI chooses its own model (Muse bills the subscription). */
export const ACP_NO_MODEL = new Set(["subscription-default", "default"]);

async function setAcpConfigOption(
  rpc: JsonRpcStdio,
  provider: AcpCli,
  sessionId: string,
  configId: string,
  value: string,
  timeoutMs?: number,
): Promise<void> {
  const result = fields(await rpc.request("session/set_config_option", {
    sessionId, configId, value,
  }, timeoutMs));
  if (Array.isArray(result?.configOptions)) {
    const setting = result.configOptions.map(fields).find((option) => option?.id === configId);
    const variant = provider === "antigravity" && configId === "model"
      ? result.configOptions.map(fields).find((option) => option?.id === "thought_level") : undefined;
    if (setting?.currentValue !== value && (!variant || `${setting?.currentValue}-${variant.currentValue}` !== value)) {
      throw new ChatBackendError(`The CLI did not apply ${configId} "${value}".`);
    }
  }
}

export async function configureAcpModel(
  rpc: JsonRpcStdio,
  provider: AcpCli,
  sessionId: string,
  modelId: string,
  effort?: string,
  timeoutMs?: number,
): Promise<void> {
  if (!modelId || ACP_NO_MODEL.has(modelId)) return;
  const result = await rpc.request("session/set_model", { sessionId, modelId }, timeoutMs)
    .then((reply) => fields(reply) ?? {}, () => null);
  if (!result) {
    await setAcpConfigOption(rpc, provider, sessionId, "model", modelId, timeoutMs);
  } else if (provider === "grok") {
    const accepted = fields(fields(result._meta)?.model);
    if (accepted && accepted.Ok !== modelId) throw new ChatBackendError("Grok refused the selected model.");
  }
  // Antigravity selects the thought level with the concrete model id.
  if (effort && effort !== "n/a" && provider !== "antigravity") {
    await setAcpConfigOption(rpc, provider, sessionId, provider === "grok" ? "reasoning_effort" : "effort", effort, timeoutMs);
  }
}

export function spawnAntigravity(cwd: string, env: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams {
  return spawnAcp("antigravity", cwd, env);
}

const FRAME_BYTES = 12 * 1024 * 1024;
const MAX_PENDING = 64;
const LEAVE_WAIT_MS = 250;

/** Line-delimited JSON-RPC 2.0 client over stdio (used by Antigravity ACP and Codex app-server). */
export class JsonRpcStdio {
  readonly exited: Promise<void>;
  private readonly childClosed: Promise<void>;
  private resolveExited!: () => void;
  private serial = 0;
  private closed = false;
  private fragments: Buffer[] = [];
  private frameBytes = 0;
  private readonly stderrTail = new OutputTail();
  /** How the child ended, when it ended on its own rather than by `close()`. */
  private ended: { code?: number | null; signal?: string | null; spawnError?: string } | undefined;
  private leaving = false;
  private readonly pending = new Map<number, {
    stopTimer: () => void;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    onSettled?: (() => void) | undefined;
  }>();

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    onNotification: (method: string, params: Fields) => void,
    onRequest: (id: RpcId, method: string, params: Fields) => void,
    private readonly onClose: (exit?: ChatExitError) => void,
    private readonly label = "The CLI",
    private readonly promptFolder?: string,
  ) {
    this.exited = new Promise((resolve) => { this.resolveExited = resolve; });
    this.childClosed = new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      child.once("close", finish);
      child.once("error", () => { if (child.pid === undefined) finish(); });
    });
    void this.childClosed.then(() => {
      if (!this.closed) this.resolveExited();
    });
    child.once("error", (error: unknown) => {
      this.ended ??= { spawnError: error instanceof Error ? error.message : String(error) };
      this.close();
    });
    child.once("exit", (code: number | null, signal: string | null) => {
      this.ended ??= { code, signal };
      this.leave();
    });
    child.stdin.on("error", () => this.close());
    child.stdout.on("error", () => this.close());
    child.stdout.once("end", () => this.leave());
    child.stderr.on("error", () => this.close());
    child.stderr.on("data", (chunk: Buffer) => this.stderrTail.push(chunk));
    child.stdout.on("data", (chunk: Buffer) => {
      let start = 0;
      while (!this.closed && start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        const end = newline === -1 ? chunk.length : newline;
        this.frameBytes += end - start;
        if (this.frameBytes > FRAME_BYTES) { this.close(); return; }
        if (end > start) this.fragments.push(chunk.subarray(start, end));
        if (newline === -1) return;

        const line = Buffer.concat(this.fragments, this.frameBytes).toString("utf8").trim();
        this.fragments = [];
        this.frameBytes = 0;
        start = end + 1;
        if (!line.startsWith("{")) continue;
        let frame: Fields | undefined;
        try { frame = fields(JSON.parse(line)); } catch { this.close(); return; }
        if (!frame) continue;
        const { id, method } = frame;
        if (typeof method === "string") {
          const params = fields(frame.params) ?? {};
          if (typeof id === "number" || limitedString(id, 256)) {
            onRequest(id, method, params);
          } else if (id === undefined) {
            onNotification(method, params);
          }
        } else if (typeof id === "number") {
          const pending = this.pending.get(id);
          if (!pending) continue;
          this.pending.delete(id);
          pending.stopTimer();
          pending.onSettled?.();
          if ("error" in frame || !("result" in frame)) {
            const said = fields(frame.error)?.message;
            pending.reject(new ChatBackendError(typeof said === "string" ? said.slice(0, 500) : ""));
          }
          else pending.resolve(frame.result);
        }
      }
    });
  }

  request(method: string, params: Fields, timeoutMs = 60_000, onSettled?: () => void): Promise<unknown> {
    if (this.closed || this.pending.size >= MAX_PENDING) return Promise.reject(new Error("Chat backend is unavailable."));
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      let stopTimer: () => void;
      if (method === "session/prompt" && this.promptFolder) {
        stopTimer = taskTimeout(this.promptFolder, timeoutMs, () => this.close());
      } else {
        const timer = setTimeout(() => this.close(), timeoutMs).unref();
        stopTimer = () => clearTimeout(timer);
      }
      this.pending.set(id, { stopTimer, resolve, reject, onSettled });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: Fields): void {
    this.write({ method, params });
  }

  respond(id: RpcId, result: Fields | null): void {
    this.write({ id, result });
  }

  respondError(id: RpcId, code: number, message: string): void {
    this.write({ id, error: { code, message } });
  }

  private write(frame: Fields): void {
    if (this.closed) return;
    const line = JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n";
    if (this.child.stdin.writableLength + Buffer.byteLength(line) > FRAME_BYTES * 2 || !this.child.stdin.writable) {
      this.close();
      return;
    }
    this.child.stdin.write(line, (error) => { if (error) this.close(); });
  }

  /** The child is going on its own. Its exit code and the last of its stderr arrive with its `close`, a
   *  moment after its `exit` or the end of its stdout, so the connection is closed then: what it said about
   *  why it left is what the chat is told. A child that never reports `close` is not waited for. */
  private leave(): void {
    if (this.closed || this.leaving) return;
    this.leaving = true;
    const timer = setTimeout(() => this.close(), LEAVE_WAIT_MS);
    timer.unref();
    void this.childClosed.then(() => {
      clearTimeout(timer);
      this.close();
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.fragments = [];
    // Only a child that ended on its own has a reason to report; one this side closed says nothing.
    const exit = this.ended || this.leaving
      ? new ChatExitError(describeCliExit(this.label, { ...this.ended, stderr: this.stderrTail.toString() }))
      : undefined;
    for (const pending of this.pending.values()) {
      pending.stopTimer();
      pending.reject(exit ?? new Error("Chat connection closed."));
    }
    this.pending.clear();
    void terminateChildProcess(this.child, this.childClosed).finally(() => this.resolveExited());
    this.onClose(exit);
  }
}
