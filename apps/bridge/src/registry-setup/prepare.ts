import {
  workerHarnessLabel,
  type ProjectEntry,
  type WorkerReservation,
  workerNumberFromId,
} from "../registry-writer.js";
import { type WorkerSetupDeps, type WorkerSetupReport, TAIL_BYTES } from "./shared.js";
import {
  prepareSeat,
  sharedDirectoryCoversDeps,
  OPENCODE_CONFIG_FILE,
  readOpencodeSeed,
} from "../seat-seed.js";
import { resolve as pathResolve } from "node:path";
import { lstat } from "node:fs/promises";
import { runBoundedTailCommand } from "../bounded-spawn.js";

/**
 * Display names for the git author on a seat. OpenCode keeps its inner
 * capital; every other known harness is the Bridge's usual first-letter
 * capital, and an unknown harness uses that same rule.
 */
const SEAT_HARNESS_AUTHOR_NAMES: Readonly<Record<string, string>> = {
  claude: "Claude",
  codex: "Codex",
  grok: "Grok",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  muse: "Muse",
};

function harnessAuthorName(harness: string): string {
  const key = harness.trim().toLowerCase();
  return SEAT_HARNESS_AUTHOR_NAMES[key] ?? workerHarnessLabel(key);
}

function seatAuthorNumber(
  project: ProjectEntry,
  reservation: WorkerReservation,
): number | undefined {
  if (Number.isInteger(reservation.number) && reservation.number >= 1) {
    return reservation.number;
  }
  const key = project.key;
  if (typeof key !== "string" || key.length === 0) return undefined;
  return workerNumberFromId(key, reservation.harness, reservation.id);
}

/**
 * Point a new seat's commits at `Worker N · Harness` / `wN@meridian.local`.
 * `extensions.worktreeConfig` is turned on once for the project repo so
 * `git config --worktree` stays inside that seat. Any failure is logged;
 * the add continues.
 */
export async function stampSeatGitAuthor(
  project: ProjectEntry,
  reservation: WorkerReservation,
  deps: WorkerSetupDeps,
): Promise<void> {
  const gitProject = (args: string[]) => deps.git(args, project.folder);
  const gitFolder = (args: string[]) => deps.git(args, reservation.folder);
  try {
    const current = await gitProject([
      "config",
      "--get",
      "extensions.worktreeConfig",
    ]);
    const alreadyOn =
      current.exitCode === 0 && current.stdout.trim() === "true";
    if (!alreadyOn) {
      const set = await gitProject([
        "config",
        "extensions.worktreeConfig",
        "true",
      ]);
      if (set.exitCode !== 0) {
        console.warn(
          `[bridge] seat ${reservation.id}: extensions.worktreeConfig was not set (${set.stderr.trim() || set.exitCode})`,
        );
      }
    }

    const number = seatAuthorNumber(project, reservation);
    const harness = reservation.harness?.trim() ?? "";
    if (number === undefined || harness.length === 0) {
      console.warn(
        `[bridge] seat ${reservation.id}: git author not set (no seat number or harness)`,
      );
      return;
    }

    const name = `Worker ${number} · ${harnessAuthorName(harness)}`;
    const email = `w${number}@meridian.local`;
    const nameResult = await gitFolder([
      "config",
      "--worktree",
      "user.name",
      name,
    ]);
    const emailResult = await gitFolder([
      "config",
      "--worktree",
      "user.email",
      email,
    ]);
    if (nameResult.exitCode !== 0 || emailResult.exitCode !== 0) {
      const detail =
        nameResult.stderr.trim() ||
        emailResult.stderr.trim() ||
        "git config failed";
      console.warn(
        `[bridge] seat ${reservation.id}: git author not set (${detail})`,
      );
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(
      `[bridge] seat ${reservation.id}: git author not set (${detail})`,
    );
  }
}

/* ------------------------------------------------------------------ */
/*  runSetup                                                          */
/* ------------------------------------------------------------------ */
const SETUP_TIMEOUT_MS = 10 * 60 * 1000;

export interface RunSetupOptions {
  harness?: string;
}

export interface InstallCommand {
  command: string;
  args: string[];
  label: string;
}

/**
 * Lockfile → install command, first match in this order wins (2026-09-24):
 * pnpm-lock.yaml → pnpm install; package-lock.json / npm-shrinkwrap.json →
 * npm ci (a stale lockfile is the project's problem — npm ci's failure is
 * reported, not swallowed); yarn.lock → yarn install --frozen-lockfile;
 * bun.lockb / bun.lock → bun install; no lockfile → npm install.
 */
const LOCKFILE_INSTALLS: ReadonlyArray<{ name: string } & InstallCommand> = [
  { name: "pnpm-lock.yaml", command: "pnpm", args: ["install"], label: "pnpm install" },
  { name: "package-lock.json", command: "npm", args: ["ci"], label: "npm ci" },
  { name: "npm-shrinkwrap.json", command: "npm", args: ["ci"], label: "npm ci" },
  { name: "yarn.lock", command: "yarn", args: ["install", "--frozen-lockfile"], label: "yarn install --frozen-lockfile" },
  { name: "bun.lockb", command: "bun", args: ["install"], label: "bun install" },
  { name: "bun.lock", command: "bun", args: ["install"], label: "bun install" },
];

const NO_LOCKFILE_INSTALL: InstallCommand = {
  command: "npm",
  args: ["install"],
  label: "npm install",
};

/**
 * The dependency install a seat gets, chosen from the lockfile in its folder
 * (see LOCKFILE_INSTALLS). On win32 the spawn keeps the `cmd.exe /C <command>`
 * shape; the label is the plain command for the report.
 */
export async function installCommandForSeat(
  files: { exists(name: string): Promise<boolean> },
  platform: string,
): Promise<InstallCommand> {
  let chosen = NO_LOCKFILE_INSTALL;
  for (const candidate of LOCKFILE_INSTALLS) {
    if (await files.exists(candidate.name)) {
      chosen = candidate;
      break;
    }
  }
  if (platform === "win32") {
    return {
      command: "cmd.exe",
      args: ["/C", chosen.command, ...chosen.args],
      label: chosen.label,
    };
  }
  return { command: chosen.command, args: [...chosen.args], label: chosen.label };
}

export async function runSetup(
  project: ProjectEntry,
  workerFolder: string,
  signal: AbortSignal,
  deps: WorkerSetupDeps,
  opts?: RunSetupOptions,
): Promise<WorkerSetupReport> {
  // Day-one seeding: copy .seatinclude files, link shared directories,
  // and (when meridian.yaml defines seat.setup) run those commands instead
  // of the default pnpm install. No meridian.yaml → today's behaviour.
  const seeded = await prepareSeat(deps, {
    projectFolder: project.folder,
    seatFolder: workerFolder,
    signal,
    ...(opts?.harness !== undefined ? { harness: opts.harness } : {}),
  });

  if (seeded.ran.length > 0) {
    return {
      status: "succeeded",
      completed: ["dependencies"],
      stdoutTail: seeded.stdoutTail,
      stderrTail: seeded.stderrTail,
    };
  }

  const hasPackageJson = await deps.fs
    .exists(pathResolve(workerFolder, "package.json"))
    .catch(() => false);

  if (!hasPackageJson) {
    return {
      status: "succeeded",
      completed: ["dependencies"],
      stdoutTail: "",
      stderrTail: "",
    };
  }

  let linkedCovers = false;
  for (const dir of seeded.linked) {
    if (await sharedDirectoryCoversDeps(deps, workerFolder, dir)) {
      linkedCovers = true;
      break;
    }
  }
  // meridian.yaml with a seat block means the project opted into seeding;
  // the default install is the no-meridian.yaml behaviour.
  if (linkedCovers || seeded.hasSeatBlock) {
    return {
      status: "succeeded",
      completed: ["dependencies"],
      stdoutTail: `copied ${seeded.copied.length} · linked ${seeded.linked.length} · ran ${seeded.ran.length}`,
      stderrTail: seeded.stderrTail,
    };
  }

  try {
    const st = await lstat(pathResolve(workerFolder, "node_modules"));
    if (st.isSymbolicLink()) {
      return {
        status: "failed",
        completed: [],
        failed: "dependencies",
        stdoutTail: "",
        stderrTail:
          "refusing to run the default install: seat node_modules is a junction/symlink",
      };
    }
  } catch {
    // missing node_modules is fine — the default install creates it
  }

  const platform = deps.platform ?? process.platform;
  const install = await installCommandForSeat(
    {
      exists: (name) =>
        deps.fs.exists(pathResolve(workerFolder, name)).catch(() => false),
    },
    platform,
  );

  const result = await runBoundedTailCommand({
    command: install.command,
    args: install.args,
    cwd: workerFolder,
    platform,
    timeoutMs: SETUP_TIMEOUT_MS,
    tailBytes: TAIL_BYTES,
    signal,
    now: deps.now,
    spawn: deps.spawn,
  });

  if (result.outcome === "exited" && result.exitCode === 0) {
    return {
      status: "succeeded",
      completed: ["dependencies"],
      stdoutTail: result.stdoutTail,
      stderrTail: result.stderrTail,
    };
  }
  const status =
    result.outcome === "cancelled"
      ? "cancelled"
      : result.outcome === "timed_out"
        ? "timed_out"
        : "failed";
  // A failed report names the install that ran, first line — the UI shows
  // stdoutTail verbatim in the error.
  return {
    status,
    completed: [],
    failed: "dependencies",
    stdoutTail: `ran: ${install.label}\n${result.stdoutTail}`,
    stderrTail: result.stderrTail,
  };
}

/* ------------------------------------------------------------------ */
/*  seedOpencodeConfig                                                */
/* ------------------------------------------------------------------ */

/**
 * Superseded on the add path by prepareSeat's opencode fallback
 * (seat-seed.ts); kept exported for existing consumers/tests. Both use the
 * same resolution: the project's own seed, else Meridian's own, else none —
 * a missing seed skips the copy instead of failing.
 */
export async function seedOpencodeConfig(
  reservation: WorkerReservation,
  adopted: boolean,
  deps: WorkerSetupDeps,
): Promise<void> {
  if (reservation.harness !== "opencode" || adopted) return;

  const seatConfig = pathResolve(reservation.folder, OPENCODE_CONFIG_FILE);
  const mainConfig = pathResolve(reservation.projectFolder, OPENCODE_CONFIG_FILE);
  if ((await deps.fs.exists(seatConfig)) || (await deps.fs.exists(mainConfig))) {
    return;
  }

  const seedContent = await readOpencodeSeed(reservation.projectFolder, deps);
  if (seedContent === null) return;
  await deps.fs.writeFile(seatConfig, seedContent, "utf8");
}
