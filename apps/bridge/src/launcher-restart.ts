/**
 * Restarting the Bridge through the service launcher (`scripts/run-service-hidden.vbs`).
 *
 * The launcher keeps the Bridge up: whenever the process exits it starts it again. A Bridge it started can
 * therefore restart by closing and exiting with `RESTART_EXIT_CODE`, which the launcher answers by starting
 * the new build at once. That takes about a second; `scripts/restart-service.ps1` takes fifteen or more.
 *
 * The Bridge only does this when the launcher told it so and is still running. The launcher names, in
 * `MERIDIAN_LAUNCHER_RESTART`, a file it keeps open for as long as it lives; Windows refuses every other
 * process write access to it meanwhile. A Bridge started any other way, or whose launcher has gone, restarts
 * through the script as before.
 */
import { appendFileSync, closeSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** The exit code that asks the launcher to start the Bridge again at once. The launcher has the same value. */
export const RESTART_EXIT_CODE = 75;
export const LAUNCHER_RESTART_ENV = "MERIDIAN_LAUNCHER_RESTART";
export const RESTART_ATTEMPT_ENV = "MERIDIAN_RESTART_ATTEMPT";
/** Grace period before forcibly stopping any remaining task CLIs. */
export const RESTART_CLOSE_LIMIT_MS = 5_000;

export interface LauncherStart {
  /** The file the launcher holds open, or null when no launcher that restarts on exit started this Bridge. */
  readonly lockFile: string | null;
  /** Which start of a requested restart this is: 0 when none was requested, 1 for the first start after it. */
  readonly restartAttempt: number;
  readonly readyFile?: string;
}

/**
 * Reads what the launcher told this process and takes it out of the environment, so that nothing this
 * Bridge starts (a CLI, a terminal, another Bridge run by hand from one) believes the launcher is its own.
 */
export function takeLauncherStart(env: NodeJS.ProcessEnv = process.env): LauncherStart {
  const lockFile = env[LAUNCHER_RESTART_ENV]?.trim() || null;
  const attempt = Number.parseInt(env[RESTART_ATTEMPT_ENV] ?? "", 10);
  const readyFile = env.MERIDIAN_RESTART_READY;
  delete env.MERIDIAN_RESTART_READY;
  delete env[LAUNCHER_RESTART_ENV];
  delete env[RESTART_ATTEMPT_ENV];
  return { lockFile, ...(lockFile && readyFile ? { readyFile } : {}), restartAttempt: Number.isInteger(attempt) && attempt > 0 ? attempt : 0 };
}

/**
 * True while the launcher that started this Bridge is running: its lock file cannot be opened for writing.
 * Any other answer (the file opens, is missing, or the check fails another way) is false, which sends the
 * restart through the script.
 */
export function launcherIsRunning(lockFile: string | null, platform: NodeJS.Platform = process.platform): boolean {
  if (!lockFile || platform !== "win32") return false;
  try {
    closeSync(openSync(lockFile, "r+"));
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EBUSY" || code === "EPERM" || code === "EACCES";
  }
}

/** `bridge-restart.log`, beside the service logs. Null when the folder is unknown. */
export function restartLogPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const local = env.LOCALAPPDATA?.trim();
  return local ? join(local, "com.smelterlabs.meridian", "bridge-restart.log") : null;
}

/** Local time with its offset, as the restart script stamps its lines (`2026-01-31T09:05:07.123+01:00`). */
export function localStamp(now: Date): string {
  const pad = (value: number, width = 2) => String(Math.trunc(Math.abs(value))).padStart(width, "0");
  const offset = -now.getTimezoneOffset();
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:` +
    `${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}${offset < 0 ? "-" : "+"}${pad(offset / 60)}:${pad(offset % 60)}`;
}

/** Appends one line to the restart log in the form the restart script writes. Never throws. */
export function appendRestartLog(message: string, path: string | null = restartLogPath(), now: Date = new Date()): boolean {
  if (!path) return false;
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `[${localStamp(now)}] ${message}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

export interface LauncherRestartDeps {
  /** Closes the Bridge the way a stop does. */
  readonly close: () => Promise<void>;
  readonly stopRemainingClis: () => Promise<void>;
  /** Ends the process with the given code. */
  readonly exit: (code: number) => void;
  readonly log?: (message: string) => void;
  readonly appendLog?: (message: string) => void;
  readonly closeLimitMs?: number;
}

/**
 * The restart itself: one restart-log line, a clean close, then the exit the launcher restarts on. The close
 * starts on the next turn of the event loop so the request that asked for the restart is answered first.
 * If closing fails or times out, stop surviving CLIs before the launcher can resume their tasks.
 * Calling it again while it runs does nothing.
 */
export function createLauncherRestart(deps: LauncherRestartDeps): () => void {
  let started = false;
  return () => {
    if (started) return;
    started = true;
    (deps.appendLog ?? appendRestartLog)(
      "Restarting Bridge through its launcher because no Project Chat, review or pull request turns are in flight.",
    );
    let finishing = false;
    const finish = async (why?: string): Promise<void> => {
      if (finishing) return;
      finishing = true;
      clearTimeout(timer);
      if (why) {
        deps.log?.(`[bridge] restart: ${why}; stopping remaining CLIs`);
        await deps.stopRemainingClis();
      }
      deps.exit(RESTART_EXIT_CODE);
    };
    const limit = deps.closeLimitMs ?? RESTART_CLOSE_LIMIT_MS;
    const timer = setTimeout(() => void finish(`the Bridge did not close within ${limit} ms`), limit);
    setImmediate(() => {
      void Promise.resolve().then(deps.close).then(
        () => finish(),
        (error: unknown) => finish(`close failed (${error instanceof Error ? error.message : String(error)})`),
      );
    });
  };
}

/**
 * What the Bridge writes once it is listening after a requested restart: the ready line, and, when earlier
 * starts of the same restart failed, how many, for the page to show.
 */
export function reportRestartOutcome(
  start: LauncherStart,
  facts: { readonly pid: number; readonly version: string },
  report: { readonly appendLog?: (message: string) => void; readonly failed?: (message: string) => void } = {},
): void {
  if (start.restartAttempt < 1) return;
  if (start.readyFile) {
    try { writeFileSync(start.readyFile, "", { flag: "wx" }); }
    catch { /* A missing marker leaves the launcher on its time-based fallback. */ }
  }
  (report.appendLog ?? appendRestartLog)(`Bridge is ready. Listener PID: ${facts.pid}. Version: ${facts.version}.`);
  const failures = start.restartAttempt - 1;
  if (failures > 0) {
    report.failed?.(
      `Bridge restart failed ${failures === 1 ? "once" : `${failures} times`} before the new build started. ` +
      "The reason is in bridge-restart.log and bridge.log.",
    );
  }
}
