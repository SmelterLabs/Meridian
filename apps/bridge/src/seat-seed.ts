import { copyFile, mkdir, symlink } from "node:fs/promises";
import { dirname, resolve as pathResolve } from "node:path";
import { fileURLToPath } from "node:url";

import { killTreeCommand } from "./bounded-spawn.js";
import type { WorkerSetupDeps } from "./registry-setup.js";

export { killTreeCommand };

/** node:fs symlink type ("junction" on Windows for directory links). */
export type SeatSymlinkType = "dir" | "file" | "junction";

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

export const SEATINCLUDE_FILE = ".seatinclude";
export const MERIDIAN_FILE = "meridian.yaml";
export const OPENCODE_SEED_PATH = "shared/opencode.seed.json";
export const OPENCODE_CONFIG_FILE = "opencode.json";

/**
 * Meridian's own opencode seed: this repo's shared/opencode.seed.json,
 * resolved from this module's location — seat-seed.ts runs from
 * apps/bridge/{src,dist}/, three levels under the repo root that owns
 * shared/ (src/ in dev, the compiled dist/ module in production).
 */
export function meridianOpencodeSeedPath(
  moduleDir: string = dirname(fileURLToPath(import.meta.url)),
): string {
  return pathResolve(moduleDir, "..", "..", "..", OPENCODE_SEED_PATH);
}

/**
 * The seed content an opencode seat gets, or null when none exists. Fallback
 * order (2026-09-24): the project's own shared/opencode.seed.json, then
 * Meridian's own — the seed is Meridian-wide provider config, not project
 * content. A missing seed means "skip", never "fail the seat".
 */
export async function readOpencodeSeed(
  projectFolder: string,
  deps: WorkerSetupDeps,
  meridianSeed: string = meridianOpencodeSeedPath(),
): Promise<string | null> {
  for (const candidate of [
    pathResolve(projectFolder, OPENCODE_SEED_PATH),
    meridianSeed,
  ]) {
    try {
      return await deps.fs.readFile(candidate, "utf8");
    } catch {
      // missing or unreadable — try the next candidate
    }
  }
  return null;
}

export interface AtlasSeatConfig {
  sharedDirectories: string[];
  setup: string[];
  hasSeatBlock: boolean;
}

export interface SeatSeedReport {
  copied: string[];
  generated: string[];
  skippedExisting: string[];
  linked: string[];
  ran: { cmd: string; exitCode: number }[];
  errors: string[];
  stdoutTail: string;
  stderrTail: string;
  hasSeatBlock: boolean;
}

export interface PrepareSeatOptions {
  projectFolder: string;
  seatFolder: string;
  harness?: string;
  signal?: AbortSignal;
  /** Override where Meridian's own seed is read from (tests). */
  meridianSeedPath?: string;
  /** Skip slow setup commands (e.g. package installs) for instant task creation. */
  skipSetup?: boolean;
}

/* ------------------------------------------------------------------ */
/*  .seatinclude parser                                                */
/* ------------------------------------------------------------------ */

/**
 * One path per line, gitignore-style relative paths. Blank lines and
 * `#`-prefixed lines are ignored; CRLF is tolerated. No globs in v1.
 */
export function parseSeatInclude(content: string): string[] {
  const paths: string[] = [];
  for (const raw of content.replace(/^ï»¿/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const normalized = line.replace(/\\/g, "/").replace(/\/+$/, "");
    if (normalized.length === 0) continue;
    paths.push(normalized);
  }
  return paths;
}

/* ------------------------------------------------------------------ */
/*  meridian.yaml parser (hand parser for exactly the two seat keys)      */
/* ------------------------------------------------------------------ */

function stripQuotes(value: string): string {
  const v = value.trim();
  if (
    v.length >= 2 &&
    ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))
  ) {
    return v.slice(1, -1);
  }
  return v;
}

/**
 * Minimal YAML: a `seat:` section with only `sharedDirectories` and
 * `setup`, each an inline `[a, b]` list, a `- item` block list, or a
 * single scalar. Anything else is a clear parse error.
 */
export function parseAtlasYaml(content: string): AtlasSeatConfig {
  const result: AtlasSeatConfig = {
    sharedDirectories: [],
    setup: [],
    hasSeatBlock: false,
  };
  const seen = new Set<string>();
  let inSeat = false;
  let pendingListKey: "sharedDirectories" | "setup" | null = null;

  for (const raw of content.replace(/^ï»¿/, "").split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;

    if (indent === 0) {
      pendingListKey = null;
      if (trimmed !== "seat:") {
        throw new Error(`unexpected top-level entry: "${trimmed}"`);
      }
      result.hasSeatBlock = true;
      inSeat = true;
      continue;
    }

    if (!inSeat) {
      throw new Error(`entry before the seat section: "${trimmed}"`);
    }

    if (trimmed.startsWith("- ") || trimmed === "-") {
      if (pendingListKey === null) {
        throw new Error(`list item without a list key: "${trimmed}"`);
      }
      const value = stripQuotes(trimmed.slice(1));
      if (value.length > 0) result[pendingListKey].push(value);
      continue;
    }

    const colon = trimmed.indexOf(":");
    if (colon < 0) {
      throw new Error(`malformed entry: "${trimmed}"`);
    }
    const key = trimmed.slice(0, colon).trim();
    const value = trimmed.slice(colon + 1).trim();
    if (key !== "sharedDirectories" && key !== "setup") {
      throw new Error(`unknown seat key: "${key}"`);
    }
    if (seen.has(key)) {
      throw new Error(`duplicate key: "${key}"`);
    }
    seen.add(key);
    pendingListKey = null;

    if (value === "") {
      pendingListKey = key;
      continue;
    }
    if (value.startsWith("[") && value.endsWith("]")) {
      const inner = value.slice(1, -1).trim();
      if (inner.length > 0) {
        for (const item of inner.split(",")) {
          const v = stripQuotes(item);
          if (v.length > 0) result[key].push(v);
        }
      }
    } else {
      const v = stripQuotes(value);
      if (v.length > 0) result[key].push(v);
    }
  }

  return result;
}

/* ------------------------------------------------------------------ */
/*  Path containment                                                   */
/* ------------------------------------------------------------------ */

/**
 * Resolve a gitignore-style relative path under a root, rejecting
 * absolute paths and `..` escapes so the path stays inside both roots.
 */
export function resolveIncludePath(root: string, rel: string): string {
  const normalized = rel.replace(/\\/g, "/");
  if (normalized.length === 0) {
    throw new Error(`empty path entry in ${SEATINCLUDE_FILE}`);
  }
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`absolute path escapes the root: "${rel}"`);
  }
  const parts = normalized.split("/").filter((p) => p.length > 0 && p !== ".");
  for (const part of parts) {
    if (part === "..") {
      throw new Error(`path escapes the root: "${rel}"`);
    }
  }
  if (parts.length === 0) {
    throw new Error(`path resolves outside the root: "${rel}"`);
  }
  return pathResolve(root, ...parts);
}

/**
 * True when a shared directory already exists at the seat (a real
 * directory or a junction/symlink). Unresolvable paths do not cover.
 */
export async function sharedDirectoryCoversDeps(
  deps: WorkerSetupDeps,
  seatFolder: string,
  dir: string,
): Promise<boolean> {
  try {
    const seatPath = resolveIncludePath(seatFolder, dir);
    return await deps.fs.exists(seatPath);
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/*  Bounded command runner (mirrors runSetup's spawn semantics)        */
/* ------------------------------------------------------------------ */

const COMMAND_TIMEOUT_MS = 10 * 60 * 1000;
const COMMAND_ABORT_SETTLE_MS = 1000;
const COMMAND_ABORT_EXIT_CODE = 130;
const TAIL_BYTES = 4096;

interface Tails {
  stdout: Buffer[];
  stdoutLen: number;
  stderr: Buffer[];
  stderrLen: number;
}

function makeTails(): Tails {
  return { stdout: [], stdoutLen: 0, stderr: [], stderrLen: 0 };
}

function pushTail(tails: Tails, which: "stdout" | "stderr", chunk: Buffer): void {
  const chunks = tails[which];
  const lenKey: "stdoutLen" | "stderrLen" =
    which === "stdout" ? "stdoutLen" : "stderrLen";
  tails[lenKey] += chunk.length;
  chunks.push(chunk);
  while (tails[lenKey] > TAIL_BYTES && chunks.length > 1) {
    const shifted = chunks.shift();
    if (shifted !== undefined) tails[lenKey] -= shifted.length;
  }
}

function tailsText(tails: Tails): { stdoutTail: string; stderrTail: string } {
  return {
    stdoutTail: Buffer.concat(tails.stdout).toString("utf8"),
    stderrTail: Buffer.concat(tails.stderr).toString("utf8"),
  };
}

function runBoundedCommand(
  deps: WorkerSetupDeps,
  cwd: string,
  signal: AbortSignal | undefined,
  command: string,
  args: string[],
  tails: Tails,
): Promise<number> {
  const platform = deps.platform ?? process.platform;
  // Never spawn into an already-cancelled operation (PM review B): the caller
  // sees the cancellation exit code, with no child ever started.
  if (signal?.aborted) {
    return Promise.resolve(COMMAND_ABORT_EXIT_CODE);
  }
  const child = deps.spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });

  child.stdout?.on("data", (chunk: unknown) => pushTail(tails, "stdout", chunk as Buffer));
  child.stderr?.on("data", (chunk: unknown) => pushTail(tails, "stderr", chunk as Buffer));

  const kill = (): void => {
    const pid = child.pid;
    if (pid !== undefined) {
      if (platform === "win32") {
        const killChild = deps.spawn(killTreeCommand(), ["/PID", String(pid), "/T", "/F"], {
          cwd,
          stdio: ["ignore", "ignore", "ignore"],
        });
        killChild.on("error", () => {});
      } else {
        child.kill();
      }
    }
  };

  return new Promise<number>((resolvePromise) => {
    let settled = false;
    let aborted = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let abortSettleHandle: ReturnType<typeof setTimeout> | undefined;
    const settle = (code: number): void => {
      if (settled) return;
      settled = true;
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      if (abortSettleHandle !== undefined) clearTimeout(abortSettleHandle);
      signal?.removeEventListener("abort", onAbort);
      resolvePromise(code);
    };
    const onAbort = (): void => {
      aborted = true;
      kill();
      // This is a bounded outcome for the caller, not proof that the child and
      // its descendants have quiesced. A later close event settles too — as a
      // cancellation, never as the child's own exit code.
      abortSettleHandle ??= setTimeout(
        () => settle(COMMAND_ABORT_EXIT_CODE),
        COMMAND_ABORT_SETTLE_MS,
      );
    };
    signal?.addEventListener("abort", onAbort);
    if (signal?.aborted) onAbort();

    const start = deps.now();
    const checkTimeout = (): void => {
      if (settled) return;
      if (deps.now() - start >= COMMAND_TIMEOUT_MS) {
        kill();
        settle(124);
        return;
      }
      if (!signal?.aborted) timeoutHandle = setTimeout(checkTimeout, 250);
    };
    timeoutHandle = setTimeout(checkTimeout, 250);

    child.on("close", (code: unknown) => {
      // A close after abort is the kill taking effect — or the child racing
      // to completion — cancelled either way, so its raw exit code must never
      // read as success (PM review B).
      settle(
        aborted
          ? COMMAND_ABORT_EXIT_CODE
          : typeof code === "number"
            ? code
            : 1,
      );
    });
    child.on("error", () => settle(1));
  });
}

function tokenizeCommand(cmd: string): string[] {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  for (const ch of cmd) {
    if (ch === '"') {
      quoted = !quoted;
    } else if (ch === " " && !quoted) {
      if (current.length > 0) {
        out.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) out.push(current);
  return out;
}

/* ------------------------------------------------------------------ */
/*  prepareSeat                                                        */
/* ------------------------------------------------------------------ */

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Day-one seat preparation: copy `.seatinclude` files from the main checkout
 * (never overwriting files the seat already has), link `meridian.yaml` shared
 * directories, then run setup commands only when no shared directory covers
 * dependencies — explicit commands are not Node-only, so a non-Node seat
 * declaring setup runs it instead of silently skipping (audit finding 9).
 *
 * Any error throws a WorkerServiceError with code `seat-prepare-failed`
 * and the partial report attached under `seat`.
 */
export async function prepareSeat(
  deps: WorkerSetupDeps,
  options: PrepareSeatOptions,
): Promise<SeatSeedReport> {
  const report: SeatSeedReport = {
    copied: [],
    generated: [],
    skippedExisting: [],
    linked: [],
    ran: [],
    errors: [],
    stdoutTail: "",
    stderrTail: "",
    hasSeatBlock: false,
  };
  const fail = (message: string): never => {
    report.errors.push(message);
    const err = {
      code: "seat-prepare-failed",
      message,
      seat: report,
    };
    throw err;
  };

  const platform = deps.platform ?? process.platform;
  const copy =
    deps.fs.copyFile !== undefined
      ? deps.fs.copyFile
      : (src: string, dest: string) => copyFile(src, dest);
  const makeDir = (dir: string): Promise<void> =>
    deps.fs.mkdir !== undefined
      ? deps.fs.mkdir(dir, { recursive: true })
      : mkdir(dir, { recursive: true }).then(() => undefined);
  const link =
    deps.fs.symlink !== undefined
      ? deps.fs.symlink
      : (target: string, path: string, type: SeatSymlinkType) =>
          symlink(target, path, type);
  const tails = makeTails();

  /* .seatinclude */
  const includePaths: string[] = [];
  const seatIncludePath = pathResolve(options.projectFolder, SEATINCLUDE_FILE);
  if (await deps.fs.exists(seatIncludePath)) {
    let content: string;
    try {
      content = await deps.fs.readFile(seatIncludePath, "utf8");
    } catch (err) {
      return fail(`could not read ${SEATINCLUDE_FILE}: ${errorMessage(err)}`);
    }
    try {
      includePaths.push(...parseSeatInclude(content));
    } catch (err) {
      return fail(`${SEATINCLUDE_FILE}: ${errorMessage(err)}`);
    }
  }

  /* meridian.yaml */
  const atlas: AtlasSeatConfig = {
    sharedDirectories: [],
    setup: [],
    hasSeatBlock: false,
  };
  const atlasPath = pathResolve(options.projectFolder, MERIDIAN_FILE);
  if (await deps.fs.exists(atlasPath)) {
    let content: string;
    try {
      content = await deps.fs.readFile(atlasPath, "utf8");
    } catch (err) {
      return fail(`could not read ${MERIDIAN_FILE}: ${errorMessage(err)}`);
    }
    try {
      const parsed = parseAtlasYaml(content);
      atlas.sharedDirectories = parsed.sharedDirectories;
      atlas.setup = parsed.setup;
      atlas.hasSeatBlock = parsed.hasSeatBlock;
      report.hasSeatBlock = parsed.hasSeatBlock;
    } catch (err) {
      return fail(`${MERIDIAN_FILE}: ${errorMessage(err)}`);
    }
  }

  /* copy */
  for (const rel of includePaths) {
    let mainPath: string;
    let seatPath: string;
    try {
      mainPath = resolveIncludePath(options.projectFolder, rel);
      seatPath = resolveIncludePath(options.seatFolder, rel);
    } catch (err) {
      return fail(`${errorMessage(err)} (${SEATINCLUDE_FILE}: "${rel}")`);
    }
    if (!(await deps.fs.exists(mainPath))) continue; // copy only if present in the main checkout
    if (await deps.fs.exists(seatPath)) {
      report.skippedExisting.push(rel);
      continue; // never overwrite a file the seat already has
    }
    try {
      await makeDir(dirname(seatPath));
      await copy(mainPath, seatPath);
    } catch (err) {
      return fail(`copy failed for "${rel}": ${errorMessage(err)}`);
    }
    report.copied.push(rel);
  }

  /* link shared directories */
  for (const dir of atlas.sharedDirectories) {
    let seatPath: string;
    let mainPath: string;
    try {
      seatPath = resolveIncludePath(options.seatFolder, dir);
      mainPath = resolveIncludePath(options.projectFolder, dir);
    } catch (err) {
      return fail(`${errorMessage(err)} (${MERIDIAN_FILE}: sharedDirectories "${dir}")`);
    }
    // A real directory or an existing junction at the seat covers deps.
    if (await deps.fs.exists(seatPath)) continue;
    if (!(await deps.fs.exists(mainPath))) continue; // nothing to link yet
    try {
      await link(mainPath, seatPath, platform === "win32" ? "junction" : "dir");
    } catch (err) {
      return fail(`link failed for "${dir}": ${errorMessage(err)}`);
    }
    report.linked.push(dir);
  }

  /* setup — explicit commands run for ANY project, Node or not (audit
     finding 9): a Rust or Python seat declaring setup gets it executed.
     Only a shared directory that covers dependencies skips them; package.json
     detection belongs to the default Node install fallback in runSetup. */
  if (atlas.setup.length > 0 && !options.skipSetup) {
    const covered = await (async (): Promise<boolean> => {
      for (const dir of atlas.sharedDirectories) {
        if (await sharedDirectoryCoversDeps(deps, options.seatFolder, dir)) {
          return true;
        }
      }
      return false;
    })();
    if (!covered) {
      for (const cmd of atlas.setup) {
        const tokens = tokenizeCommand(cmd);
        if (tokens.length === 0) {
          return fail(`empty setup command in ${MERIDIAN_FILE}`);
        }
        const command = tokens[0];
        const args = tokens.slice(1);
        if (command === undefined) {
          return fail(`empty setup command in ${MERIDIAN_FILE}`);
        }
        const spawnCommand = platform === "win32" ? "cmd.exe" : command;
        const spawnArgs = platform === "win32" ? ["/C", command, ...args] : args;
        const exitCode = await runBoundedCommand(
          deps,
          options.seatFolder,
          options.signal,
          spawnCommand,
          spawnArgs,
          tails,
        );
        report.ran.push({ cmd, exitCode });
        if (exitCode !== 0) {
          return fail(`setup command exited ${exitCode}: ${cmd}`);
        }
      }
    }
  }

  const { stdoutTail, stderrTail } = tailsText(tails);
  report.stdoutTail = stdoutTail;
  report.stderrTail = stderrTail;

  /*
    opencode fallback seed: the main checkout's opencode.json is listed in
    .seatinclude and copied above; when the project has no local
    opencode.json at all, an opencode seat still gets a seed — the project's
    own shared/opencode.seed.json, else Meridian's own, else none (OpenCode
    then uses its user-level config). A missing seed skips, never fails.
  */
  if (options.harness === "opencode") {
    const seatConfig = pathResolve(options.seatFolder, OPENCODE_CONFIG_FILE);
    const mainConfig = pathResolve(options.projectFolder, OPENCODE_CONFIG_FILE);
    if (!(await deps.fs.exists(seatConfig)) && !(await deps.fs.exists(mainConfig))) {
      const seedContent = await readOpencodeSeed(
        options.projectFolder,
        deps,
        options.meridianSeedPath,
      );
      if (seedContent !== null) {
        try {
          await deps.fs.writeFile(seatConfig, seedContent, "utf8");
        } catch (err) {
          return fail(`could not write ${OPENCODE_CONFIG_FILE}: ${errorMessage(err)}`);
        }
        report.copied.push(OPENCODE_CONFIG_FILE);
      }
    }
  }

  return report;
}
