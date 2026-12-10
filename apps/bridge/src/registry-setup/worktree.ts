import {
  type ProjectEntry,
  type WorkerReservation,
  normalizeFolder,
  RegistryWriter,
  getEntryList,
  workerSuffix,
  DEFAULT_SLOT_HARNESS,
  worktreePath,
} from "../registry-writer.js";
import {
  type WorkerSetupDeps,
  workerError,
  emptyGeneratedSeatResidue,
  type WorkerServiceError,
  withWorkerContext,
  type GeneratedSeatResidue,
  TAIL_BYTES,
} from "./shared.js";
import { resolveWorkerBase, restoreGeneratedSeatDirt } from "./worktree-state.js";
import { stampSeatGitAuthor } from "./prepare.js";

/* ------------------------------------------------------------------ */
/*  validateAdoptedWorktree                                           */
/* ------------------------------------------------------------------ */
export async function validateAdoptedWorktree(
  project: ProjectEntry,
  reservation: WorkerReservation,
  deps: WorkerSetupDeps,
): Promise<void> {
  const gitProject = (args: string[]) => deps.git(args, project.folder);
  const gitFolder = (args: string[]) => deps.git(args, reservation.folder);

  const rootCommon = (
    await gitProject(["rev-parse", "--path-format=absolute", "--git-common-dir"])
  ).stdout.trim();
  const folderCommon = (
    await gitFolder(["rev-parse", "--path-format=absolute", "--git-common-dir"])
  ).stdout.trim();
  if (rootCommon !== folderCommon) {
    throw workerError(
      "worker_repository_mismatch",
      "worker folder belongs to a different Git repository",
    );
  }

  const branch = (await gitFolder(["branch", "--show-current"])).stdout.trim();
  if (branch !== reservation.branch) {
    throw workerError(
      "worker_branch_mismatch",
      "worker folder is not on the expected slot branch",
    );
  }

  const porcelain = (await gitFolder(["status", "--porcelain"])).stdout.trim();
  if (porcelain.length > 0) {
    throw workerError(
      "worker_worktree_dirty",
      "worker folder has uncommitted changes",
    );
  }

  const worktrees = (await gitProject(["worktree", "list", "--porcelain"])).stdout;
  const folderLower = reservation.folder.toLowerCase().replace(/\\/g, "/");
  const listed = worktrees
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice("worktree ".length).toLowerCase().replace(/\\/g, "/"));
  if (!listed.includes(folderLower)) {
    throw workerError(
      "worker_not_a_worktree",
      "worker folder is not registered as a Git worktree",
    );
  }
}

/* ------------------------------------------------------------------ */
/*  prepareWorkerWorktree                                             */
/* ------------------------------------------------------------------ */
export async function prepareWorkerWorktree(
  project: ProjectEntry,
  reservation: WorkerReservation,
  deps: WorkerSetupDeps,
): Promise<{ adopted: boolean }> {
  const gitProject = (args: string[]) => deps.git(args, project.folder);

  if (await deps.fs.exists(reservation.folder)) {
    await validateAdoptedWorktree(project, reservation, deps);
    return { adopted: true };
  }

  const branchExists =
    (
      await gitProject([
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/${reservation.branch}`,
      ])
    ).exitCode === 0;
  if (branchExists) {
    throw workerError(
      "worker_branch_conflict",
      "expected worker branch already exists",
    );
  }

  const base = await resolveWorkerBase(project.folder, deps);
  const result = await gitProject([
    "worktree",
    "add",
    "-b",
    reservation.branch,
    reservation.folder,
    base,
  ]);
  if (result.exitCode !== 0) {
    throw workerError(
      "worktree_create_failed",
      "git could not create the worker worktree from the resolved mainline",
    );
  }

  try {
    await stampSeatGitAuthor(project, reservation, deps);
    await validateAdoptedWorktree(project, reservation, deps);
  } catch (err) {
    let cleanupFailed = false;
    let cleanupError: string | undefined;
    try {
      const removal = await removeSeatWorktree(
        project.folder,
        reservation.folder,
        reservation.harness ?? "",
        deps,
        reservation.branch,
        emptyGeneratedSeatResidue(),
      );
      if (!removal.folderDeleted || !removal.worktreeUnregistered || removal.retainedBranch) {
        cleanupFailed = true;
        cleanupError = seatRemovalFailureMessage(removal);
      }
    } catch (cleanErr) {
      cleanupFailed = true;
      cleanupError = cleanErr instanceof Error ? cleanErr.message : String(cleanErr);
    }
    const serviceError = (typeof err === "object" && err !== null ? err : { message: String(err) }) as WorkerServiceError;
    const ctx: WorkerServiceError = withWorkerContext(
      workerError(
        serviceError.code ?? "worktree_validate_failed",
        serviceError.message ?? "failed to validate newly created worker worktree",
      ),
      reservation,
    );
    if (cleanupFailed) {
      ctx.cleanupFailed = true;
      if (cleanupError !== undefined) ctx.cleanupError = cleanupError;
    }
    throw ctx;
  }
  return { adopted: false };
}

/* ------------------------------------------------------------------ */
/*  removeSeatWorktree                                                */
/* ------------------------------------------------------------------ */

/** What a removal OBSERVED afterwards, never what it tried to do. */
export interface SeatWorktreeRemoval {
  /** The seat folder is gone from disk, re-checked after the removal ran. */
  folderDeleted: boolean;
  /** `git worktree list` no longer registers the folder, re-checked after. */
  worktreeUnregistered: boolean;
  /** Generated seat output put back or cleaned before the removal ran. */
  restored: string[];
  /** Set when `git worktree remove` itself refused — the exit-128 case. */
  failure?: { exitCode: number; stderr: string };
  /** Set when a branch was retained due to mismatched ownership or unmerged commits. */
  retainedBranch?: string;
  /** Why it was retained, in words a person can act on. */
  retainedBranchReason?: string;
}

/**
 * Is `folder` still a registered worktree of `projectFolder`? An unreadable
 * `worktree list` answers "yes": removal may only ever claim residue is gone
 * when it has actually seen it go.
 */
/** Windows refusals that mean "a process still has the folder", worth a short wait. */
const LOCKED_RE = /permission denied|EBUSY|EPERM|being used by another process|resource busy/i;

const LOCKED_RETRIES = 6;

const LOCKED_RETRY_MS = 1000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Is this seat folder still a git worktree? True when git lists it, or when the
 * folder still carries its `.git` link (git could not be asked). False only for
 * a folder git has already stripped and unregistered: the half-removed seat.
 */
export async function seatIsWorktree(
  projectFolder: string,
  folder: string,
  deps: WorkerSetupDeps,
): Promise<boolean> {
  if (await isWorktreeRegistered(projectFolder, folder, deps)) return true;
  const sep = folder.includes("\\") ? "\\" : "/";
  const marker = `${folder.replace(/[\\/]+$/, "")}${sep}.git`;
  return deps.fs.exists(marker).catch(() => true);
}

async function isWorktreeRegistered(
  projectFolder: string,
  folder: string,
  deps: WorkerSetupDeps,
): Promise<boolean> {
  const listed = await deps
    .git(["worktree", "list", "--porcelain"], projectFolder)
    .catch(() => ({ stdout: "", stderr: "", exitCode: 1 }));
  if (listed.exitCode !== 0) return true;
  const target = normalizeFolder(folder);
  return listed.stdout
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .some(
      (line) =>
        normalizeFolder(line.slice("worktree ".length).trim()) === target,
    );
}

/**
 * The top-level entries of a seat folder git no longer lists, or null when the
 * folder cannot be inspected. A missing registration proves nothing about the
 * folder's contents (audit finding 2): untracked notes or copied assets can
 * sit in a folder git forgot, so only a folder VERIFIED empty may be deleted
 * automatically as a half-removed seat. Anything else — or an unreadable
 * listing — is preserved for manual review.
 */
async function orphanSeatEntries(
  folder: string,
  deps: WorkerSetupDeps,
): Promise<string[] | null> {
  const readDir =
    deps.fs.readdir ??
    (async (path: string) => {
      const fs = await import("node:fs/promises");
      return fs.readdir(path);
    });
  try {
    return await readDir(folder);
  } catch {
    return null;
  }
}

export async function removeSeatWorktree(
  projectFolder: string,
  folder: string,
  harness: string,
  deps: WorkerSetupDeps,
  /** The seat's own `slot/w<n>` branch, whether or not it is checked out. */
  ownSlotBranch: string | null = null,
  /**
   * The generated output the caller's own cleanliness pass forgave. Passed in
   * rather than recomputed, so the removal undoes precisely what admission
   * waved through and nothing it never looked at.
   */
  generated: GeneratedSeatResidue | null = null,
): Promise<SeatWorktreeRemoval> {
  const exists = await deps.fs.exists(folder);
  let branch: string | null = null;
  let restored: string[] = [];
  let failure: { exitCode: number; stderr: string } | undefined;

  if (exists) {
    const branchResult = await deps.git(
      ["rev-parse", "--abbrev-ref", "HEAD"],
      folder,
    ).catch(() => ({ stdout: "", exitCode: 1 }));
    const name = branchResult.stdout.trim();
    if (branchResult.exitCode === 0 && name !== "HEAD" && name.length > 0) {
      branch = name;
    }
  }

  const registered =
    exists && (await seatIsWorktree(projectFolder, folder, deps));

  if (exists && registered) {
    // 86akke6y6: the cleanliness precheck forgives generated seat output and
    // git forgives none of it, which is why a seat that passed admission was
    // still refused with 128. Put that output back FIRST, so `worktree remove`
    // is asked to delete a worktree git itself agrees is clean — and keep the
    // NON-forced form, so git's own refusal still stops anything the precheck
    // misjudged instead of `--force` bulldozing it.
    if (generated) {
      restored = await restoreGeneratedSeatDirt(folder, generated, deps);
    }
    // A process that was just told to exit can hold the folder for a moment
    // after the tile is gone; a lock is retried, any other refusal is final.
    let removal = { stdout: "", stderr: "", exitCode: 0 };
    for (let attempt = 1; attempt <= LOCKED_RETRIES; attempt++) {
      removal = await deps
        .git(["worktree", "remove", folder], projectFolder)
        .catch((err: unknown) => ({
          stdout: "",
          stderr: err instanceof Error ? err.message : String(err),
          exitCode: 1,
        }));
      if (removal.exitCode === 0 || !LOCKED_RE.test(removal.stderr)) break;
      if (attempt < LOCKED_RETRIES) await sleep(LOCKED_RETRY_MS);
    }
    // The defect this function carried: the exit code was discarded, so a
    // refusal was indistinguishable from a deletion, and the caller went on to
    // drop the registry row and report success.
    if (removal.exitCode !== 0) {
      const text = (
        removal.stderr.trim().length > 0 ? removal.stderr : removal.stdout
      ).trim();
      failure = {
        exitCode: removal.exitCode,
        stderr: text.length > TAIL_BYTES ? text.slice(-TAIL_BYTES) : text,
      };
    }
  } else if (exists) {
    // Half-removed seat: an earlier `git worktree remove` stripped the tracked
    // files and unregistered the worktree, then failed to delete the folder
    // because a process was running in it (2026-09-23, Workers 1 and 5). Git
    // no longer knows the folder — but that is not evidence the folder is
    // empty (audit finding 2), so a direct recursive delete is allowed only
    // for a folder whose listing came back verified empty. A nonempty or
    // unlistable orphan is preserved: the row stays, the user inspects it.
    const entries = await orphanSeatEntries(folder, deps);
    if (entries === null) {
      failure = {
        exitCode: 1,
        stderr:
          "seat folder is no longer a git worktree and its contents could not be inspected; nothing was deleted — inspect the folder and delete it manually",
      };
    } else if (entries.length > 0) {
      const shown = entries.slice(0, 5).join(", ");
      failure = {
        exitCode: 1,
        stderr:
          `seat folder is no longer a git worktree and still holds ${entries.length} ` +
          `${entries.length === 1 ? "entry" : "entries"} (${shown}${entries.length > 5 ? ", …" : ""}); ` +
          "nothing was deleted — inspect the folder and delete it manually if nothing in it matters",
      };
    } else {
      // Proven-empty orphan: delete with a NON-recursive rmdir, so a file
      // that appears between the listing and the delete fails with ENOTEMPTY
      // and is preserved — a recursive force rm would erase exactly that
      // race (PM review, 2026-09-27). ENOTEMPTY is final, never retried;
      // a lock (process cwd'd inside) still gets the usual patience.
      const removeEmptyDir =
        deps.fs.rmdir ??
        (async (path: string) => {
          const fs = await import("node:fs/promises");
          await fs.rmdir(path);
        });
      let lastErrorCode: string | undefined;
      let lastErrorText = "";
      for (let attempt = 1; attempt <= LOCKED_RETRIES; attempt++) {
        try {
          await removeEmptyDir(folder);
          lastErrorCode = undefined;
          lastErrorText = "";
          break;
        } catch (err: unknown) {
          lastErrorCode = (err as NodeJS.ErrnoException)?.code;
          lastErrorText = err instanceof Error ? err.message : String(err);
          if (lastErrorCode === "ENOTEMPTY") break;
          if (attempt < LOCKED_RETRIES) await sleep(LOCKED_RETRY_MS);
        }
      }
      if (lastErrorText) {
        failure = {
          exitCode: 1,
          stderr:
            lastErrorCode === "ENOTEMPTY"
              ? "seat folder was empty when inspected but gained contents before deletion (ENOTEMPTY); nothing was deleted — inspect the folder and delete it manually"
              : `seat folder is no longer a git worktree and could not be deleted directly: ${lastErrorText}`,
        };
      }
    }
  }

  await deps.git(["worktree", "prune"], projectFolder).catch(() => {});

  // Derived from the disk and from git, after the fact. An `exists` that throws
  // counts as residue for the same reason an unreadable worktree list does:
  // nothing may be reported gone unless it was seen to go.
  const folderDeleted = !(await deps.fs.exists(folder).catch(() => true));
  const worktreeUnregistered = !(await isWorktreeRegistered(
    projectFolder,
    folder,
    deps,
  ));

  let retainedBranch: string | undefined;
  let retainedBranchReason: string | undefined;

  // Branches are only disposable once the worktree that held them is really
  // gone. Deleting them under a seat that survived would strand the caller with
  // a seat that can be neither opened nor retried — strictly worse than the
  // failed removal it has to recover from.
  if (folderDeleted && worktreeUnregistered) {
    const onSlotBranch = branch !== null && branch.startsWith("slot/");
    const isOwnBranch =
      (ownSlotBranch !== null && branch === ownSlotBranch) ||
      (harness.length > 0 && branch === `slot/${harness}`);

    const toDelete: string[] = [];
    if (onSlotBranch && (ownSlotBranch === null || isOwnBranch)) {
      toDelete.push(branch as string);
    } else if (onSlotBranch) {
      // Expected reservation ownership does not match what was checked out.
      // Never delete a mismatched slot branch: leave it and fail closed.
      retainedBranch = branch as string;
      retainedBranchReason = `the seat had ${branch} checked out, which is not its own branch ${ownSlotBranch}`;
    }
    // The seat's own slot branch when it was parked on another branch (a slice
    // or a legacy harness branch), so it cannot block the number for the next add.
    if (ownSlotBranch !== null && ownSlotBranch.startsWith("slot/") && ownSlotBranch !== branch) {
      toDelete.push(ownSlotBranch);
    }

    for (const name of toDelete) {
      const failed = (err: unknown) => ({
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        exitCode: 1,
      });
      const del = await deps.git(["branch", "-d", name], projectFolder).catch(failed);
      if (del.exitCode === 0 || /not found/i.test(`${del.stderr} ${del.stdout}`)) continue;

      // `git branch -d` compares against the branch's UPSTREAM when it has one.
      // Seat branches auto-push, and origin/slot/w<n> goes stale the moment the
      // seat is reset onto main, so `-d` refuses a branch whose every commit is
      // already in main. What decides it is the same question the cleanliness
      // check asks: does the branch hold anything the mainline lacks?
      const base = await resolveWorkerBase(projectFolder, deps).catch(() => null);
      const ahead = base === null
        ? { stdout: "", stderr: "", exitCode: 1 }
        : await deps.git(["rev-list", "--count", `${base}..${name}`], projectFolder).catch(failed);
      const count = ahead.exitCode === 0 ? Number.parseInt(ahead.stdout.trim(), 10) : Number.NaN;
      if (count === 0) {
        const forced = await deps.git(["branch", "-D", name], projectFolder).catch(failed);
        if (forced.exitCode === 0) continue;
        retainedBranch ??= name;
        retainedBranchReason ??= `git would not delete it: ${forced.stderr.trim()}`;
        continue;
      }
      retainedBranch ??= name;
      retainedBranchReason ??= Number.isNaN(count)
        ? `git would not delete it: ${del.stderr.trim()}`
        : `it holds ${count} ${count === 1 ? "commit" : "commits"} that ${base} does not have`;
    }
  }

  void harness;
  const result: SeatWorktreeRemoval = {
    folderDeleted,
    worktreeUnregistered,
    restored,
  };
  if (retainedBranch !== undefined) result.retainedBranch = retainedBranch;
  if (retainedBranchReason !== undefined) result.retainedBranchReason = retainedBranchReason;
  if (failure !== undefined) result.failure = failure;
  return result;
}

/**
 * The residue a failed removal left behind, named, plus the way out of it. The
 * registry row is still there and no longer fenced, so the seat is a working
 * seat again: open it, deal with what git is refusing over, and retry.
 */
export function seatRemovalFailureMessage(removal: SeatWorktreeRemoval): string {
  const branchWhy = removal.retainedBranchReason ? ` because ${removal.retainedBranchReason}` : "";
  // The folder and its git registration are gone; only a branch is left. The
  // seat cannot be opened any more, so say what is left and how to finish.
  if (removal.folderDeleted && removal.worktreeUnregistered && removal.retainedBranch) {
    return (
      `The seat folder was deleted, but branch ${removal.retainedBranch} was kept${branchWhy}. ` +
      `Merge or delete that branch if you want its number back, then press Confirm again to remove the seat row.`
    );
  }
  const residue: string[] = [];
  if (!removal.folderDeleted) residue.push("the seat folder is still on disk");
  if (!removal.worktreeUnregistered) {
    residue.push("git still registers it as a worktree");
  }
  if (removal.retainedBranch) {
    residue.push(`branch ${removal.retainedBranch} was retained${branchWhy}`);
  }
  const detail =
    removal.failure !== undefined
      ? ` git worktree remove exited ${removal.failure.exitCode}: ${removal.failure.stderr}`
      : "";
  return (
    `could not delete the seat worktree — ${residue.join(" and ")}. The seat ` +
    `row was KEPT and is usable again: open the seat, resolve what git is ` +
    `refusing over, then retry Remove (or "Remove row, keep folder").${detail}`
  );
}

/**
 * Numbers a new seat must skip because something is still on disk for them:
 * the seat folder, a registered worktree at that path, or a `slot/w<N>` branch
 * (a "Remove row, keep folder" leftover is the typical case). Bounded scan:
 * every number up to the project's counter plus a margin.
 */
export async function numbersTakenOnDisk(
  writer: RegistryWriter,
  projectFolder: string,
  deps: WorkerSetupDeps,
): Promise<Set<number>> {
  const normalized = normalizeFolder(projectFolder);
  const entry = await writer.rmw((list) => ({
    list,
    result: list.find((p) => normalizeFolder(p.folder) === normalized) ?? null,
  }));
  const taken = new Set<number>();
  if (!entry) return taken;
  const layout = entry.layout ?? "sibling";
  const counter =
    typeof entry.next_worker_number === "number" ? entry.next_worker_number : 1;
  const registered = getEntryList(entry.workers)
    .map((w) => w.number)
    .filter((n): n is number => typeof n === "number");
  const upper = Math.max(counter, ...registered, 0) + 2;

  const worktrees = new Set<string>();
  const wt = await deps
    .git(["worktree", "list", "--porcelain"], entry.folder)
    .catch(() => ({ stdout: "", stderr: "", exitCode: 1 }));
  for (const line of wt.stdout.split("\n")) {
    if (line.startsWith("worktree ")) {
      worktrees.add(normalizeFolder(line.slice("worktree ".length).trim()));
    }
  }

  for (let n = 1; n <= upper; n += 1) {
    const suffix = workerSuffix(DEFAULT_SLOT_HARNESS, n);
    const folder = worktreePath(entry.folder, suffix, layout);
    if (worktrees.has(normalizeFolder(folder))) {
      taken.add(n);
      continue;
    }
    if (await deps.fs.exists(folder)) {
      taken.add(n);
      continue;
    }
    const ref = await deps
      .git(["rev-parse", "--verify", "--quiet", `refs/heads/slot/${suffix}`], entry.folder)
      .catch(() => ({ stdout: "", stderr: "", exitCode: 1 }));
    if (ref.exitCode === 0 && ref.stdout.trim().length > 0) taken.add(n);
  }
  return taken;
}
