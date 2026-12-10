import {
  normalizeFolder,
  RegistryWriter,
  isBlankHarness,
  isValidWorkerToken,
  setWorkerRetiring,
  type WorkerReservation,
  type ProjectEntry,
  reserveWorkerNumber,
  finalizeWorker,
} from "../registry-writer.js";
import {
  workerError,
  type WorkerCancelRequest,
  type WorkerAddRequest,
  type WorkerSetupDeps,
  type WorkerAddResponse,
  type WorkerSetupReport,
  withWorkerContext,
  type WorkerServiceError,
} from "./shared.js";
import {
  numbersTakenOnDisk,
  prepareWorkerWorktree,
  removeSeatWorktree,
  seatRemovalFailureMessage,
} from "./worktree.js";
import { inspectGeneratedSeatResidue } from "./worktree-state.js";
import { runSetup } from "./prepare.js";

/* ------------------------------------------------------------------ */
/*  Module-level state                                                 */
/* ------------------------------------------------------------------ */
const cancellations = new Map<string, AbortController>();

/**
 * One add at a time per project (audit finding 7): the next allocation learns
 * `w1` is taken from the disk the current add creates, so the window from the
 * number scan through worktree creation must be exclusive. Lowest-free-number
 * behavior is unchanged — only the overlapping scan is. Scope is this Bridge
 * process; the registry lock still serializes the file writes themselves.
 */
const projectAddLocks = new Map<string, Promise<unknown>>();

async function withProjectAddLock<T>(
  projectFolder: string,
  run: () => Promise<T>,
): Promise<T> {
  const key = normalizeFolder(projectFolder);
  const previous = projectAddLocks.get(key) ?? Promise.resolve();
  let release: (() => void) | undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  projectAddLocks.set(key, current);
  await previous.catch(() => {});
  try {
    return await run();
  } finally {
    release?.();
    if (projectAddLocks.get(key) === current) projectAddLocks.delete(key);
  }
}

/* ------------------------------------------------------------------ */
/*  Operation management                                               */
/* ------------------------------------------------------------------ */
function validateOperationId(operationId: string): void {
  if (
    operationId.length === 0 ||
    operationId.length > 128 ||
    !/^[a-zA-Z0-9_-]+$/.test(operationId)
  ) {
    throw workerError(
      "invalid_operation_id",
      "operationId must be 1-128 ASCII letters, numbers, hyphens, or underscores",
    );
  }
}

export function cancelWorkerSetup(request: WorkerCancelRequest): boolean {
  const controller = cancellations.get(request.operationId);
  if (!controller) return false;
  controller.abort();
  return true;
}

/* ------------------------------------------------------------------ */
/*  addWorker                                                         */
/* ------------------------------------------------------------------ */
export async function addWorker(
  writer: RegistryWriter,
  request: WorkerAddRequest,
  deps: WorkerSetupDeps,
): Promise<WorkerAddResponse> {
  validateOperationId(request.operationId);
  if (typeof request.projectFolder !== "string" || request.projectFolder.trim().length === 0) {
    throw workerError("invalid_project_folder", "projectFolder must be a non-empty string");
  }
  if (
    request.harness !== undefined &&
    (typeof request.harness !== "string" ||
      (!isBlankHarness(request.harness) && !isValidWorkerToken(request.harness)))
  ) {
    throw workerError("invalid_harness", `invalid harness: ${String(request.harness)}`);
  }
  if (
    request.model !== undefined &&
    (typeof request.model !== "string" ||
      request.model.trim().length === 0 ||
      request.model.trim() !== request.model)
  ) {
    throw workerError("invalid_model", "worker model must be a non-empty trimmed string");
  }
  if (request.disabled !== undefined && typeof request.disabled !== "boolean") {
    throw workerError("invalid_disabled", "disabled must be a boolean when present");
  }
  if (
    request.provenance !== undefined &&
    request.provenance !== "ui" &&
    request.provenance !== "cli" &&
    request.provenance !== "automation" &&
    request.provenance !== "adopted"
  ) {
    throw workerError("invalid_provenance", "worker provenance must be ui, cli, automation, or adopted");
  }

  if (cancellations.has(request.operationId)) {
    throw workerError(
      "operation_in_progress",
      "worker operation already exists",
    );
  }
  const controller = new AbortController();
  cancellations.set(request.operationId, controller);

  // The whole queued reservation/create/setup flow sits inside the
  // cancellation cleanup (PM review, 2026-09-27): a preflight or Git failure
  // before the old try boundary used to leak the cancellations entry, leaving
  // this operationId permanently "in progress".
  try {
    const unfence = async (): Promise<void> => {
      try {
        await writer.rmw((list) => {
          setWorkerRetiring(list, request.projectFolder, reservation.id, false);
          return { list, result: undefined };
        });
      } catch {
        // best-effort unfence
      }
    };

    // Finding 7: scan, reserve, idle-close and worktree creation run as one
    // exclusive section per project, so an overlapping Add cannot select the
    // same lowest free number before this add's worktree exists on disk.
    // Setup and finalize stay outside the section — a ten-minute install must
    // not queue the next seat behind it.
    const { reservation, project, adopted } = await withProjectAddLock(
      request.projectFolder,
      async (): Promise<{
        reservation: WorkerReservation;
        project: ProjectEntry;
        adopted: boolean;
      }> => {
        const takenOnDisk = await numbersTakenOnDisk(writer, request.projectFolder, deps);
        const reserved = await writer.rmw((list) => {
          const r = reserveWorkerNumber(
            list,
            request.projectFolder,
            request.harness,
            request.model,
            request.provenance ?? "ui",
            (n) => takenOnDisk.has(n),
          );
          return { list, result: r };
        });

        await deps.activity.ensureIdle(reserved.folder, reserved.harness ?? "");

        const found = await writer.rmw((list) => {
          const normalized = normalizeFolder(request.projectFolder);
          const entry = list.find(
            (p: ProjectEntry) => normalizeFolder(p.folder) === normalized,
          );
          if (!entry) {
            throw workerError("project_not_found", "project folder is not registered");
          }
          return { list, result: entry };
        });

        const prepared = await prepareWorkerWorktree(found, reserved, deps);
        return {
          reservation: reserved,
          project: found,
          adopted: prepared.adopted,
        };
      },
    );

    // A fresh worktree (addWorker created it) is discarded when setup fails or
    // is cancelled — without that it orphans the folder, the worktree and the
    // slot branch, and the leftover branch steals the seat number (SampleApp
    // collected w1/w2/w6/w7 that way, 2026-09-24). An adopted worktree is
    // never removed. Best-effort: the setup error is what the caller sees.
    const discardFreshWorktree = async (): Promise<{ discarded: boolean; reason?: string }> => {
      if (adopted) return { discarded: true };
      try {
        const generated = await inspectGeneratedSeatResidue(
          project.folder,
          reservation.folder,
          deps,
        );
        const removal = await removeSeatWorktree(
          project.folder,
          reservation.folder,
          reservation.harness ?? "",
          deps,
          reservation.branch,
          generated,
        );
        if (!removal.folderDeleted || !removal.worktreeUnregistered || removal.retainedBranch) {
          const reason = seatRemovalFailureMessage(removal);
          console.warn(
            `[bridge] seat ${reservation.id}: fresh worktree survived a failed setup (${reason})`,
          );
          return { discarded: false, reason };
        }
        return { discarded: true };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        console.warn(
          `[bridge] seat ${reservation.id}: fresh worktree removal failed (${reason})`,
        );
        return { discarded: false, reason };
      }
    };

    if (controller.signal.aborted) {
      const report: WorkerSetupReport = {
        status: "cancelled",
        completed: ["worktree"],
        failed: "dependencies",
        stdoutTail: "",
        stderrTail: "",
      };
      const discardResult = await discardFreshWorktree();
      const ctx = withWorkerContext(
        workerError("setup_cancelled", "worker setup was cancelled"),
        reservation,
        report,
      );
      if (!adopted && discardResult && !discardResult.discarded) {
        ctx.cleanupFailed = true;
        if (discardResult.reason !== undefined) {
          ctx.cleanupError = discardResult.reason;
        }
      }
      throw ctx;
    }

    let setup: WorkerSetupReport;
    try {
      setup = await runSetup(
        project,
        reservation.folder,
        controller.signal,
        deps,
        {
          ...(reservation.harness !== undefined
            ? { harness: reservation.harness }
            : {}),
        },
      );
    } catch (err) {
      const discardResult = await discardFreshWorktree();
      const error = (typeof err === "object" && err !== null ? err : { message: String(err) }) as WorkerServiceError;
      const ctx = withWorkerContext(
        workerError(error.code ?? "seat-prepare-failed", error.message ?? "worker setup failed"),
        reservation,
      );
      if (error.seat !== undefined) ctx.seat = error.seat;
      if (!adopted && discardResult && !discardResult.discarded) {
        ctx.cleanupFailed = true;
        if (discardResult.reason !== undefined) {
          ctx.cleanupError = discardResult.reason;
        }
      }
      throw ctx;
    }
    setup = { ...setup, completed: ["worktree", ...setup.completed] };

    if (setup.status !== "succeeded") {
      const code =
        setup.status === "cancelled"
          ? "setup_cancelled"
          : setup.status === "timed_out"
            ? "setup_timed_out"
            : "setup_failed";
      const discardResult = await discardFreshWorktree();
      const ctx = withWorkerContext(
        workerError(code, "worker dependency setup did not complete"),
        reservation,
        setup,
      );
      if (!adopted && discardResult && !discardResult.discarded) {
        ctx.cleanupFailed = true;
        if (discardResult.reason !== undefined) {
          ctx.cleanupError = discardResult.reason;
        }
      }
      throw ctx;
    }

    try {
      await deps.activity.ensureIdle(reservation.folder, reservation.harness ?? "");

      // The opencode seed copy is now part of prepareSeat (called inside
      // runSetup above): .seatinclude lists opencode.json for projects that
      // have one, and the shared seed fallback covers projects that do not.

      const finalized = await writer.rmw((list) =>
        finalizeWorker(list, reservation, request.disabled ?? false, adopted),
      );

      return {
        worker: finalized.worker,
        workers: finalized.workers,
        fleetOrder: finalized.fleetOrder,
        fleetDisabled: finalized.fleetDisabled,
        adopted,
        setup,
      };
    } catch (err) {
      const discardResult = await discardFreshWorktree();
      const serviceError = err as WorkerServiceError;
      const ctx = withWorkerContext(
        workerError(
          serviceError.code ?? "worker_finalize_failed",
          serviceError.message ?? "failed to finalize worker",
        ),
        reservation,
        setup,
      );
      if (!adopted && discardResult && !discardResult.discarded) {
        ctx.cleanupFailed = true;
        if (discardResult.reason !== undefined) {
          ctx.cleanupError = discardResult.reason;
        }
      }
      throw ctx;
    }
  } finally {
    cancellations.delete(request.operationId);
  }
}
