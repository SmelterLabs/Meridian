import {
  type WorkerSetupDeps,
  workerError,
  type GeneratedSeatResidue,
  emptyGeneratedSeatResidue,
  type SeatCleanliness,
} from "./shared.js";
import { resolve as pathResolve } from "node:path";
import {
  SEATINCLUDE_FILE,
  parseSeatInclude,
  OPENCODE_CONFIG_FILE,
  readOpencodeSeed,
} from "../seat-seed.js";
import { type ProjectEntry } from "../registry-writer.js";

/* ------------------------------------------------------------------ */
/*  resolveWorkerBase                                                 */
/* ------------------------------------------------------------------ */
export async function resolveWorkerBase(
  projectFolder: string,
  deps: WorkerSetupDeps,
): Promise<string> {
  const git = (args: string[]) => deps.git(args, projectFolder);

  const refExists = async (ref: string): Promise<boolean> => {
    const output = await git(["rev-parse", "--verify", "--quiet", ref]);
    return output.exitCode === 0 && output.stdout.trim().length > 0;
  };

  const remoteHead = await git([
    "symbolic-ref",
    "--quiet",
    "--short",
    "refs/remotes/origin/HEAD",
  ]).then((o) => {
    if (o.exitCode !== 0) return null;
    const val = o.stdout.trim();
    return val.length > 0 ? val : null;
  }).catch(() => null);

  if (remoteHead) {
    const local = remoteHead.startsWith("origin/")
      ? remoteHead.slice("origin/".length)
      : remoteHead;
    if (await refExists(local)) return local;
    if (await refExists(remoteHead)) return remoteHead;
    throw workerError(
      "worker_base_unavailable",
      "origin/HEAD does not resolve to an available commit",
    );
  }

  for (const branch of ["main", "master"]) {
    if (await refExists(branch)) return branch;
  }

  throw workerError(
    "worker_base_unavailable",
    "project has no unambiguous origin/HEAD, main, or master base",
  );
}

/* ------------------------------------------------------------------ */
/*  inspectSeatCleanliness                                            */
/* ------------------------------------------------------------------ */

/**
 * The paths seat seeding copies into every seat, read from the project's
 * `.seatinclude` with the parser seeding itself uses (seat-seed.ts) so the
 * two can never drift.
 *
 * Missing or unreadable `.seatinclude` yields no exemptions and everything
 * counts as dirt. Failing closed is deliberate: refusing to retire a seat is
 * recoverable, silently retiring one holding real uncommitted work is not.
 */
async function seededSeatPaths(
  projectFolder: string,
  deps: WorkerSetupDeps,
): Promise<ReadonlySet<string>> {
  const path = pathResolve(projectFolder, SEATINCLUDE_FILE);
  try {
    if (!(await deps.fs.exists(path))) return new Set();
    return new Set(parseSeatInclude(await deps.fs.readFile(path, "utf8")));
  } catch {
    return new Set();
  }
}

/**
 * The path of an UNTRACKED porcelain line (`?? opencode.json`), or undefined
 * for any other status. Only half of the exemption: the caller still has to
 * find the path in the seeded set. Keeping the status check here is what makes
 * a *tracked* change to a seeded path (` M opencode.json`) a real edit that
 * counts as dirt -- the status gates the exemption as much as the path does.
 *
 * `line` arrives already trimmed; no porcelain status other than untracked
 * leaves `??` at the front, so the trim cannot remotehost an exemption. Paths git
 * has to quote never match a plain `.seatinclude` entry, and stay dirt.
 */
function untrackedSeatPath(line: string): string | undefined {
  if (!line.startsWith("?? ")) return undefined;
  const path = line
    .slice(3)
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  return path.length > 0 ? path : undefined;
}

async function isUnchangedOpencodeFallbackSeed(
  projectFolder: string,
  folder: string,
  deps: WorkerSetupDeps,
): Promise<boolean> {
  const mainConfig = pathResolve(projectFolder, OPENCODE_CONFIG_FILE);
  try {
    if (await deps.fs.exists(mainConfig)) return false;
  } catch {
    return false;
  }

  let expectedSeed: string | null = null;
  try {
    expectedSeed = await readOpencodeSeed(projectFolder, deps);
  } catch {
    return false;
  }
  if (expectedSeed === null) return false;

  const seatConfig = pathResolve(folder, OPENCODE_CONFIG_FILE);
  try {
    const actual = await deps.fs.readFile(seatConfig, "utf8");
    return actual === expectedSeed;
  } catch {
    return false;
  }
}

/**
 * Classify every porcelain entry in a seat: generated output (and which kind),
 * or real dirt. ONE place decides, and both callers read the same verdict --
 * `inspectSeatCleanliness` counts the dirt to admit or refuse a retire, and
 * `removeSeatWorktree` undoes the generated output so git stops refusing over
 * it. Deriving both from this function is what keeps admission and removal
 * from drifting apart the way admission and the dispatch reset once did.
 */
export async function inspectGeneratedSeatResidue(
  projectFolder: string,
  folder: string,
  deps: WorkerSetupDeps,
): Promise<GeneratedSeatResidue> {
  // Seeded files are generated output on ANY seat (generic seats run opencode
  // profiles too), never dirt, so the seat's harness does not gate the
  // exemption; the set is exactly what `.seatinclude` tells seeding to copy.
  const seeded = await seededSeatPaths(projectFolder, deps);

  // `--untracked-files=all` is load-bearing, not decoration: plain porcelain
  // collapses a wholly-untracked directory into one `?? .codex/` line, which
  // matches no `.seatinclude` entry, so a seat holding only seeded files
  // scored dirt and retire refused it. Asking for every untracked path
  // individually lets each one be judged against the seeded set on its own
  // merits -- and keeps an unseeded sibling like `.codex/other.toml` visible,
  // which exempting the directory prefix would have hidden.
  const porcelain = (
    await deps.git(["status", "--porcelain", "--untracked-files=all"], folder)
  ).stdout;
  const lines = porcelain
    .split("\n")
    .filter((line) => line.trim().length > 0);

  const residue = emptyGeneratedSeatResidue();
  for (const line of lines) {
    const seededPath = untrackedSeatPath(line);
    if (seededPath !== undefined && seeded.has(seededPath)) {
      residue.untrackedSeeded.push(seededPath);
    } else if (
      seededPath === OPENCODE_CONFIG_FILE &&
      (await isUnchangedOpencodeFallbackSeed(projectFolder, folder, deps))
    ) {
      residue.untrackedSeeded.push(seededPath);
    } else {
      residue.dirtyLines.push(line);
    }
  }
  return residue;
}

export async function inspectSeatCleanliness(
  project: ProjectEntry,
  folder: string,
  harness: string,
  deps: WorkerSetupDeps,
): Promise<SeatCleanliness> {
  if (!(await deps.fs.exists(folder))) {
    return {
      dirtyEntries: 0,
      unmergedCommits: 0,
      generated: emptyGeneratedSeatResidue(),
    };
  }

  // Kept in the signature for call-site clarity; the exemptions do not depend
  // on it (see inspectGeneratedSeatResidue).
  void harness;

  const generated = await inspectGeneratedSeatResidue(
    project.folder,
    folder,
    deps,
  );

  const base = await resolveWorkerBase(project.folder, deps);
  const range = `${base}..HEAD`;
  const countStr = (
    await deps.git(["rev-list", "--count", range], folder)
  ).stdout.trim();
  const unmergedCommits = Number.parseInt(countStr, 10) || 0;

  return {
    dirtyEntries: generated.dirtyLines.length,
    unmergedCommits,
    generated,
  };
}

/**
 * Undo exactly the generated output `inspectGeneratedSeatResidue` forgave, so
 * that git's notion of clean matches the cleanliness check's before
 * `worktree remove` runs: `clean -f -d` drops the seeded untracked files.
 *
 * The command is handed the explicit forgiven paths after `--`, and does not
 * run at all when the list is empty, so a bare pathspec can never reach git
 * and nothing outside the forgiven set can be touched. A failure here is NOT
 * thrown: the following `worktree remove` is still the non-forced form, so it
 * refuses, and the caller fails closed on git's own words rather than on this
 * function's guess.
 */
export async function restoreGeneratedSeatDirt(
  folder: string,
  generated: GeneratedSeatResidue,
  deps: WorkerSetupDeps,
): Promise<string[]> {
  const restored: string[] = [];
  const run = async (args: string[]): Promise<boolean> => {
    const result = await deps
      .git(args, folder)
      .catch(() => ({ stdout: "", stderr: "", exitCode: 1 }));
    return result.exitCode === 0;
  };

  if (generated.untrackedSeeded.length > 0) {
    if (await run(["clean", "-f", "-d", "--", ...generated.untrackedSeeded])) {
      restored.push(...generated.untrackedSeeded);
    }
  }
  return restored;
}
