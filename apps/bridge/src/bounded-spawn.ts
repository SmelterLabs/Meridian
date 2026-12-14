/**
 * Shared bounded child-process runner, Windows process-tree killer, and
 * single child-environment scrubber built on `child-env.ts`.
 */
import { spawn } from "node:child_process";
import { resolve as pathResolve, win32 as windowsPath } from "node:path";

import { isAuthEnvName, stripSecretEnvironment } from "./child-env.js";

export interface ProcessRunnerOptions {
  readonly stdin?: string;
  readonly windowsVerbatimArguments?: boolean;
  readonly cwd?: string;
  readonly env?: Record<string, string | undefined>;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly signal?: AbortSignal;
}

export interface ProcessRunResult {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted: boolean;
}

export type ProcessRunner = (
  executable: string,
  args: readonly string[],
  options?: ProcessRunnerOptions,
) => Promise<ProcessRunResult>;

const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024; // 64 KiB cap

const HARNESS_NESTING_ENV_NAMES: ReadonlySet<string> = new Set([
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_AGENT_SDK",
  "CODEX_SHELL",
  "ANTIGRAVITY_AGENT",
]);

/**
 * Single child-env secret scrubber built on `child-env.ts`.
 * Drops named API keys, credential-shaped names, `CLAUDE_CODE_OAUTH_TOKEN`,
 * and `AUTHORIZATION`. Optionally strips harness-nesting / `MERIDIAN_*` vars.
 */
export function scrubChildEnv(
  base: Readonly<NodeJS.ProcessEnv>,
  options?: { readonly stripHarnessNesting?: boolean },
): NodeJS.ProcessEnv {
  const next = stripSecretEnvironment({ ...base });
  delete next.CLAUDE_CODE_OAUTH_TOKEN;
  for (const key of Object.keys(next)) {
    const upper = key.toUpperCase();
    if (
      isAuthEnvName(key) ||
      upper === "AUTHORIZATION" ||
      (options?.stripHarnessNesting &&
        (HARNESS_NESTING_ENV_NAMES.has(upper) || upper.startsWith("MERIDIAN_")))
    ) {
      delete next[key];
    }
  }
  return next;
}

/**
 * The absolute taskkill.exe path for Windows process-tree kills. The bare
 * name `taskkill.exe` relied on PATH and, when missing, crashed the Bridge
 * with an unhandled `spawn taskkill.exe ENOENT` (2026-09-24). Callers must
 * still attach an `error` listener to the returned child.
 */
export function killTreeCommand(systemRoot?: string): string {
  const root = systemRoot ?? process.env.SystemRoot ?? "C:\\Windows";
  return pathResolve(root, "System32", "taskkill.exe");
}

/**
 * Invoke a trusted Windows CLI shim without a PATH lookup or shell:true.
 * Batch files introduce another cmd parse when they forward %*. Refuse
 * expansion/control characters rather than attempting recursive shell quoting.
 */
export function windowsCmdShimInvocation(
  shim: string,
  args: readonly string[],
  systemRoot: string,
): { executable: string; args: string[]; windowsVerbatimArguments: true } {
  if (!windowsPath.isAbsolute(systemRoot) || !windowsPath.isAbsolute(shim) || !/\.(?:cmd|bat)$/i.test(shim)) {
    throw new Error("A Windows shim requires absolute SystemRoot and batch file paths.");
  }
  if ([shim, ...args].some((value) => /[\u0000-\u001f\u007f"%!^&|<>()]/u.test(value))) {
    throw new Error("Windows shim arguments contain unsupported cmd characters.");
  }
  const quote = (value: string) => '"' + value.replace(/\\+$/, "$&$&") + '"';
  const command = '"' + [quote(shim), ...args.map(quote)].join(" ") + '"';
  if (command.length > 8000) throw new Error("Windows shim command is too long.");
  return {
    executable: windowsPath.join(systemRoot, "System32", "cmd.exe"),
    args: ["/d", "/s", "/v:off", "/c", command],
    windowsVerbatimArguments: true,
  };
}

/**
 * Safely kills a process tree without shell syntax. On Windows, invokes
 * `killTreeCommand()` with a fixed numeric PID and falls back to `process.kill`.
 */
export function killProcessTree(
  pid: number,
  options?: {
    readonly platform?: NodeJS.Platform;
    readonly systemRoot?: string;
  },
): void {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return;
  }
  const platform = options?.platform ?? process.platform;
  if (platform === "win32") {
    try {
      const killer = spawn(killTreeCommand(options?.systemRoot), ["/PID", String(pid), "/T", "/F"], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", () => {
        try {
          process.kill(pid);
        } catch {
          // Process may have already exited
        }
      });
    } catch {
      try {
        process.kill(pid);
      } catch {
        // Ignore
      }
    }
  } else {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Ignore
    }
  }
}

const KILL_TREE_TIMEOUT_MS = 5_000;

/**
 * Kills a process tree and resolves once the kill has run (or could not): on
 * Windows when the resolved `taskkill.exe /T /F` exits, elsewhere after a
 * SIGKILL to the process group with a fallback to the process alone. Never
 * rejects, and gives up waiting after `timeoutMs` so a stuck killer cannot
 * hold a close or a shutdown.
 */
export function killProcessTreeAndWait(
  pid: number,
  options?: {
    readonly platform?: NodeJS.Platform;
    readonly systemRoot?: string;
    readonly timeoutMs?: number;
  },
): Promise<void> {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return Promise.resolve();
  if ((options?.platform ?? process.platform) !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve();
    };
    try {
      const killer = spawn(killTreeCommand(options?.systemRoot), ["/PID", String(pid), "/T", "/F"], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });
      timer = setTimeout(() => {
        try { killer.kill(); } catch { /* ignore */ }
        finish();
      }, options?.timeoutMs ?? KILL_TREE_TIMEOUT_MS);
      timer.unref();
      killer.once("error", () => {
        try { process.kill(pid); } catch { /* already gone */ }
        finish();
      });
      killer.once("close", finish);
    } catch {
      try { process.kill(pid); } catch { /* already gone */ }
      finish();
    }
  });
}

/**
 * Production bounded process runner:
 * - shell: false, windowsHide: true, stdin: ignored unless supplied
 * - scrubbed env via `scrubChildEnv(..., { stripHarnessNesting: true })`
 * - bounded stdout/stderr collection
 * - timeout & AbortSignal killing own process tree via `killProcessTree`
 */
export const spawnBoundedProcess: ProcessRunner = (
  executable: string,
  args: readonly string[],
  options?: ProcessRunnerOptions,
): Promise<ProcessRunResult> => {
  return new Promise((resolve) => {
    const cwd = options?.cwd;
    const env = scrubChildEnv(options?.env ?? process.env, { stripHarnessNesting: true });
    const timeoutMs = options?.timeoutMs;
    const maxOutputBytes = options?.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const signal = options?.signal;

    if (signal?.aborted) {
      resolve({
        exitCode: null,
        signal: "SIGABRT",
        stdout: "",
        stderr: "",
        timedOut: false,
        aborted: true,
      });
      return;
    }

    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let aborted = false;
    let timer: NodeJS.Timeout | null = null;
    let settled = false;

    let child;
    try {
      child = spawn(executable, [...args], {
        windowsVerbatimArguments: options?.windowsVerbatimArguments ?? false,
        cwd,
        env,
        shell: false,
        windowsHide: true,
        stdio: [options?.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
    } catch {
      resolve({
        exitCode: 1,
        signal: null,
        stdout: "",
        stderr: "Failed to spawn process",
        timedOut: false,
        aborted: false,
      });
      return;
    }

    const pid = child.pid;
    const terminate = (): void => {
      if (pid) {
        killProcessTree(pid);
      }
    };

    if (timeoutMs && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, timeoutMs);
    }

    const onAbort = (): void => {
      aborted = true;
      terminate();
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (child.stdin) {
      // An unavailable CLI can exit before reading the request.
      child.stdin.on("error", () => {});
      child.stdin.end(options?.stdin);
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes < maxOutputBytes) {
        const remaining = maxOutputBytes - stdoutBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        stdoutChunks.push(slice);
        stdoutBytes += slice.length;
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes < maxOutputBytes) {
        const remaining = maxOutputBytes - stderrBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        stderrChunks.push(slice);
        stderrBytes += slice.length;
      }
    });

    const cleanup = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    child.on("error", () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode: 1,
        signal: null,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        aborted,
      });
    });

    child.on("close", (exitCode, sig) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode,
        signal: sig ? String(sig) : null,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        aborted,
      });
    });
  });
};

export interface BoundedTailSpawnChild {
  readonly pid?: number | undefined;
  readonly stdout?: { on(event: "data", listener: (...args: unknown[]) => void): unknown } | null;
  readonly stderr?: { on(event: "data", listener: (...args: unknown[]) => void): unknown } | null;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  kill(): unknown;
}

export interface BoundedTailCommandOptions {
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly platform: string;
  readonly timeoutMs: number;
  readonly tailBytes: number;
  readonly signal?: AbortSignal | undefined;
  readonly now: () => number;
  readonly spawn: (
    command: string,
    args: string[],
    options: { cwd: string; stdio: string[] },
  ) => BoundedTailSpawnChild;
}

export interface BoundedTailCommandResult {
  readonly outcome: "exited" | "timed_out" | "cancelled" | "error";
  readonly exitCode: number | null;
  readonly stdoutTail: string;
  readonly stderrTail: string;
}

/**
 * Injectable bounded-spawn runner keeping trailing stdout/stderr tails and
 * killing the process tree via `killTreeCommand()` on timeout or abort.
 */
export function runBoundedTailCommand(
  options: BoundedTailCommandOptions,
): Promise<BoundedTailCommandResult> {
  const { command, args, cwd, platform, timeoutMs, tailBytes, signal, now } = options;
  const child = options.spawn(command, args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const stdoutChunks: Buffer[] = [];
  let stdoutLen = 0;
  const stderrChunks: Buffer[] = [];
  let stderrLen = 0;

  child.stdout?.on("data", (...cbArgs: unknown[]) => {
    const chunk = cbArgs[0] as Buffer;
    stdoutChunks.push(chunk);
    stdoutLen += chunk.length;
    while (stdoutLen > tailBytes && stdoutChunks.length > 1) {
      const shifted = stdoutChunks.shift()!;
      stdoutLen -= shifted.length;
    }
  });

  child.stderr?.on("data", (...cbArgs: unknown[]) => {
    const chunk = cbArgs[0] as Buffer;
    stderrChunks.push(chunk);
    stderrLen += chunk.length;
    while (stderrLen > tailBytes && stderrChunks.length > 1) {
      const shifted = stderrChunks.shift()!;
      stderrLen -= shifted.length;
    }
  });

  return new Promise<BoundedTailCommandResult>((resolve) => {
    let settled = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
      }
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    const finish = (
      outcome: BoundedTailCommandResult["outcome"],
      exitCode: number | null,
    ): void => {
      if (settled) return;
      settled = true;
      cleanup();
      const s = Buffer.concat(stdoutChunks).toString("utf8");
      const e = Buffer.concat(stderrChunks).toString("utf8");
      resolve({
        outcome,
        exitCode,
        stdoutTail: s.length > tailBytes ? s.slice(-tailBytes) : s,
        stderrTail: e.length > tailBytes ? e.slice(-tailBytes) : e,
      });
    };

    const killChildTree = (): void => {
      const pid = child.pid;
      if (pid === undefined) return;
      if (platform === "win32") {
        const killChild = options.spawn(killTreeCommand(), ["/PID", String(pid), "/T", "/F"], {
          cwd,
          stdio: ["ignore", "ignore", "ignore"],
        });
        killChild.on("error", () => {});
      } else {
        child.kill();
      }
    };

    const onAbort = (): void => {
      if (settled) return;
      killChildTree();
      finish("cancelled", null);
    };

    if (signal) signal.addEventListener("abort", onAbort);
    if (signal?.aborted) {
      onAbort();
      return;
    }

    const start = now();

    child.on("close", (code: unknown) => {
      finish("exited", typeof code === "number" ? code : 1);
    });

    child.on("error", () => {
      finish("error", null);
    });

    const checkTimeout = (): void => {
      if (settled) return;
      if (now() - start >= timeoutMs) {
        killChildTree();
        finish("timed_out", null);
        return;
      }
      timeoutHandle = setTimeout(checkTimeout, 250);
    };

    timeoutHandle = setTimeout(checkTimeout, 250);
  });
}
