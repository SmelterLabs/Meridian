import {
  type ProjectEntry,
  getEntryList,
  RegistryWriter,
  normalizeFolder,
  setWorkerRetiring,
  type WorkerSeat,
  removeWorkerRow,
  workerNumberFromId,
} from "../registry-writer.js";
import {
  type WorkerRemoveRequest,
  type WorkerSetupDeps,
  type WorkerRemoveResponse,
  workerError,
  emptyGeneratedSeatResidue,
  type WorkerServiceError,
} from "./shared.js";
import {
  seatIsWorktree,
  type SeatWorktreeRemoval,
  removeSeatWorktree,
  seatRemovalFailureMessage,
} from "./worktree.js";
import { inspectSeatCleanliness } from "./worktree-state.js";

/* ------------------------------------------------------------------ */
/*  removeWorker                                                      */
/* ------------------------------------------------------------------ */

/**
 * Drop a harness from every project's `fleet_order` once its last seat row is
 * gone. 86akke6y6: `fleet_order` is legacy and nothing reads it at dispatch any
 * more — this does not start reading it — but a harness with no seat left is
 * still residue in it, and a stale entry keeps seeding
 * `reconcileSeatEligibility` and `inheritGlobalFleetPrefs` with a harness the
 * fleet does not have.
 *
 * This is exactly `finalizeWorker`'s first-seat write reversed, and only that:
 * the harness is dropped only when NO project in the registry still has a seat
 * row for it, no other entry in the order moves, and `fleet_disabled` is left
 * alone because a standby toggle is the user's choice, not residue.
 */
function pruneFleetOrderForGoneHarness(
  list: ProjectEntry[],
  harness: string | undefined,
): boolean {
  if (harness === undefined || harness.length === 0) return false;
  const stillSeated = list.some((project) =>
    getEntryList(project.workers).some((w) => w.harness === harness),
  );
  if (stillSeated) return false;
  let pruned = false;
  for (const project of list) {
    const order = getEntryList(project.fleet_order);
    if (!order.includes(harness)) continue;
    project.fleet_order = order.filter((h) => h !== harness);
    pruned = true;
  }
  return pruned;
}

export async function removeWorker(
  writer: RegistryWriter,
  request: WorkerRemoveRequest,
  deps: WorkerSetupDeps,
): Promise<WorkerRemoveResponse> {
  if (request.keepFolder !== undefined && typeof request.keepFolder !== "boolean") {
    throw workerError("invalid_request", "keepFolder must be a boolean when present");
  }

  await writer.rmw((list) => {
    const normalized = normalizeFolder(request.projectFolder);
    const project = list.find(
      (p: ProjectEntry) => normalizeFolder(p.folder) === normalized,
    );
    if (!project) {
      throw workerError("project_not_found", "project folder is not registered");
    }
    const worker = project.workers.find((w) => w.id === request.workerId);
    if (!worker) {
      throw workerError("worker_not_found", `worker not found: ${request.workerId}`);
    }
    if (!worker.retiring) {
      setWorkerRetiring(list, request.projectFolder, request.workerId, true);
    }
    return { list, result: undefined };
  });

  const unfence = async (): Promise<void> => {
    await writer.rmw((list) => {
      setWorkerRetiring(list, request.projectFolder, request.workerId, false);
      return { list, result: undefined };
    });
  };

  let worktreeDeleted = false;
  try {
    // Read the list to get the worker info
    const listSnapshot = await writer.rmw((list) => {
      const normalized = normalizeFolder(request.projectFolder);
      const project = list.find(
        (p: ProjectEntry) => normalizeFolder(p.folder) === normalized,
      );
      if (!project) {
        throw workerError("project_not_found", "project folder is not registered");
      }
      const worker = project.workers.find((w) => w.id === request.workerId);
      if (!worker) {
        throw workerError("worker_not_found", `worker not found: ${request.workerId}`);
      }
      return { list, result: { project, worker } };
    });
    const { project: projectEntry, worker } = listSnapshot;

    await deps.activity.ensureIdle(worker.folder, worker.harness ?? "");

    if (request.keepFolder) {
      let removedResult: { removed: WorkerSeat };
      try {
        removedResult = await writer.rmw((list) => {
          const result = removeWorkerRow(list, request.projectFolder, request.workerId);
          pruneFleetOrderForGoneHarness(result.list, result.removed.harness);
          return { list: result.list, result: { removed: result.removed } };
        });
      } catch (writeErr) {
        if (!worker.retiring) {
          try {
            await unfence();
          } catch {}
        }
        throw writeErr;
      }
      return {
        removed: removedResult.removed,
        folderDeleted: false,
      };
    }

    const normalized = normalizeFolder(request.projectFolder);
    if (normalizeFolder(projectEntry.folder) !== normalized) {
      throw workerError("project_not_found", "project folder is not registered");
    }

    // A folder git no longer lists as a worktree is a half-removed seat: its
    // tracked files are already gone, so there is nothing to inspect and the
    // git-in-folder checks would run against the main checkout instead. The
    // folder itself is still guarded — removeSeatWorktree deletes an
    // unregistered folder only when its listing came back verified empty.
    const registered = await seatIsWorktree(
      projectEntry.folder,
      worker.folder,
      deps,
    );
    const folderExists = await deps.fs.exists(worker.folder);

    let removal: SeatWorktreeRemoval;
    if (!registered && !folderExists) {
      worktreeDeleted = true;
      removal = {
        folderDeleted: true,
        worktreeUnregistered: true,
        restored: [],
      };
    } else {
      const cleanliness = registered
        ? await inspectSeatCleanliness(
            projectEntry,
            worker.folder,
            worker.harness ?? "",
            deps,
          )
        : {
            dirtyEntries: 0,
            unmergedCommits: 0,
            generated: emptyGeneratedSeatResidue(),
          };
      if (cleanliness.dirtyEntries > 0) {
        const noun = cleanliness.dirtyEntries === 1 ? "file" : "files";
        throw workerError(
          "worker_worktree_dirty",
          `${cleanliness.dirtyEntries} uncommitted or untracked ${noun} in the seat folder — nothing was deleted`,
        );
      }
      if (cleanliness.unmergedCommits > 0) {
        const noun =
          cleanliness.unmergedCommits === 1 ? "commit" : "commits";
        throw workerError(
          "worker_unmerged_commits",
          `${cleanliness.unmergedCommits} ${noun} on this seat's branch are not yet in main — nothing was deleted`,
        );
      }

      removal = await removeSeatWorktree(
        projectEntry.folder,
        worker.folder,
        worker.harness ?? "",
        deps,
        typeof worker.number === "number" ? `slot/w${worker.number}` : null,
        cleanliness.generated,
      );

      // 86akke6y6 invariant: the registry row is dropped only AFTER the disk and
      // git have been observed clear. The precheck above is not enough on its own
      // — it forgives generated output that git refuses over, so it passed while
      // `git worktree remove` exited 128 — and every line below here is
      // unreachable while any residue survives. That is what makes the
      // `folderDeleted` in the response derived rather than asserted.
      if (!removal.folderDeleted || !removal.worktreeUnregistered || removal.retainedBranch) {
        const failed = workerError(
          "worker_worktree_remove_failed",
          seatRemovalFailureMessage(removal),
        );
        // Only name what is really still there: a folder that was deleted is
        // not "retained", and the dialog prints these two fields as facts.
        if (!removal.folderDeleted) failed.folder = worker.folder;
        if (removal.retainedBranch) failed.branch = removal.retainedBranch;
        throw failed;
      }

      worktreeDeleted = true;
    }

    let removedResult: { removed: WorkerSeat };
    try {
      removedResult = await writer.rmw((list) => {
        const result = removeWorkerRow(list, request.projectFolder, request.workerId);
        pruneFleetOrderForGoneHarness(result.list, result.removed.harness);
        return { list: result.list, result: { removed: result.removed } };
      });
    } catch (writeErr) {
      const original = writeErr instanceof Error ? writeErr.message : String(writeErr);
      const partial = workerError(
        "worker_row_remove_failed",
        `Seat worktree was removed, but updating the project registry failed (${original}). The seat row remains fenced for safe recovery; retry Remove to complete removal.`,
      );
      partial.folder = worker.folder;
      if (typeof worker.number === "number") {
        partial.branch = `slot/w${worker.number}`;
      }
      throw partial;
    }

    const recycledNumber =
      projectEntry.key
        ? workerNumberFromId(projectEntry.key, removedResult.removed.harness, removedResult.removed.id)
        : undefined;

    const response: WorkerRemoveResponse = {
      removed: removedResult.removed,
      folderDeleted: removal.folderDeleted,
    };
    if (recycledNumber !== undefined) response.recycledNumber = recycledNumber;
    return response;
  } catch (err) {
    if (!worktreeDeleted) {
      try {
        await unfence();
      } catch (unfenceErr) {
        const unfenceMessage = unfenceErr instanceof Error ? unfenceErr.message : String(unfenceErr);
        const originalError = err as WorkerServiceError;
        const combined = workerError(
          originalError.code ?? "worker_remove_failed",
          `${originalError.message ?? "Worker removal failed"}; rollback also failed: ${unfenceMessage}`,
        );
        if (originalError.folder !== undefined) {
          combined.folder = originalError.folder;
        }
        if (originalError.branch !== undefined) {
          combined.branch = originalError.branch;
        }
        combined.rollbackFailed = true;
        combined.rollbackError = unfenceMessage;
        throw combined;
      }
    }
    throw err;
  }
}
