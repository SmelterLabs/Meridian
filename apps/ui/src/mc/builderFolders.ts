import { normPath, worktreePaths, type Project } from "./projectModel";
import { HOME_BASE_FOLDER } from "./homeBase";

/** Deletion protection is independent of coding capability. Only the legacy
 * Home Base desk lacks a worker fleet; protected coding projects keep theirs. */
export function supportsWorkerSeats(project?: Project | null): project is Project {
  return Boolean(
    project &&
      project.key !== "home-base" &&
      normPath(project.folder) !== normPath(HOME_BASE_FOLDER),
  );
}

/** Minimal A1 WorkerSeat shape consumed by cockpit folder lists. */
export type WorkerSeatLite = {
  id?: string;
  harness?: string;
  folder?: string;
  label?: string;
  model?: string | null;
  number?: number | null;
  lastProfileId?: string | null;
  retiring?: boolean;
  [extra: string]: unknown;
};

export type ListWorkersResult = {
  projectFolder?: string;
  workers?: WorkerSeatLite[];
  fleetOrder?: string[];
  fleetDisabled?: string[];
};

/** Designated reviewer role for a seat: the primary reviews and takes no
 *  coding work; the backup reviews when the primary is busy and still codes. */
export type SeatReviewerRole = "primary" | "backup";

/** One per-seat eligibility record as stored by Rust (`seat_eligibility`). */
export type SeatEligibilityEntry = {
  id: string;
  standby?: boolean;
  reviewer?: SeatReviewerRole;
};

/** A worker seat resolved into an eligibility row: label · harness · model +
 *  standby. */
export type EligibleSeat = {
  id: string;
  harness: string;
  label: string;
  model: string | null;
  standby: boolean;
  reviewer: SeatReviewerRole | null;
};

function readSeatEligibility(project: unknown): SeatEligibilityEntry[] {
  if (project === null || typeof project !== "object") return [];
  const raw =
    (project as { seatEligibility?: unknown }).seatEligibility ??
    (project as { seat_eligibility?: unknown }).seat_eligibility;
  return Array.isArray(raw) ? (raw as SeatEligibilityEntry[]) : [];
}

/**
 * Resolve a project's per-seat dispatch eligibility into ordered rows.
 *
 * Mirrors the Rust reconcile so the rail matches the registry even before a write:
 * stored `seat_eligibility` order/standby wins for seats that still exist, seats
 * missing from the stored list (freshly added) append at the end, and stored ids
 * with no matching seat (removed) drop. Reviewer seats pin to the end —
 * ordinary seats first, then the backup, then the primary last — so they sit
 * last in lists and on the far right of the worker tile row. Each row carries
 * the seat's label, harness and model so the rail can show
 * "label · harness · model" and the dispatch walk can read the model.
 */
export function eligibleSeats(project: unknown): EligibleSeat[] {
  const workers = workersFromProject(project).filter(
    (w): w is WorkerSeatLite & { id: string } =>
      typeof w?.id === "string" && w.id.length > 0,
  );
  const stored = readSeatEligibility(project);
  const standbyById = new Map<string, boolean>();
  const reviewerById = new Map<string, SeatReviewerRole | null>();
  const orderIndex = new Map<string, number>();
  stored.forEach((entry, index) => {
    if (typeof entry?.id === "string" && !orderIndex.has(entry.id)) {
      orderIndex.set(entry.id, index);
      standbyById.set(entry.id, Boolean(entry.standby));
      reviewerById.set(
        entry.id,
        entry.reviewer === "primary" || entry.reviewer === "backup" ? entry.reviewer : null,
      );
    }
  });

  const seen = new Set<string>();
  const ordered: (WorkerSeatLite & { id: string })[] = [];
  for (const [id] of [...orderIndex.entries()].sort((a, b) => a[1] - b[1])) {
    const worker = workers.find((w) => w.id === id);
    if (worker && !seen.has(id)) {
      ordered.push(worker);
      seen.add(id);
    }
  }
  for (const worker of workers) {
    if (!seen.has(worker.id)) {
      ordered.push(worker);
      seen.add(worker.id);
    }
  }

  const rows: EligibleSeat[] = ordered.map((worker) => ({
    id: worker.id,
    harness: typeof worker.harness === "string" ? worker.harness : "",
    label:
      typeof worker.label === "string" && worker.label.trim().length > 0
        ? worker.label
        : worker.id,
    model: typeof worker.model === "string" ? worker.model : null,
    standby: standbyById.get(worker.id) ?? false,
    reviewer: reviewerById.get(worker.id) ?? null,
  }));

  const ordinary = rows.filter((seat) => seat.reviewer === null);
  const backups = rows.filter((seat) => seat.reviewer === "backup");
  const primaries = rows.filter((seat) => seat.reviewer === "primary");
  return [...ordinary, ...backups, ...primaries];
}

/**
 * Registered worker folders in tile-stage (eligibility) order.
 * Resolves each staged seat id to that seat's registered folder. Standby
 * rows stay in the sequence; seats without a folder are skipped. Identity is
 * the normalized folder, never harness, model, title, or lastProfileId.
 */
export function railOrderedWorkerFolders(project: unknown): string[] {
  const folderById = new Map<string, string>();
  for (const worker of workersFromProject(project)) {
    if (typeof worker?.id !== "string" || worker.id.length === 0) continue;
    if (typeof worker.folder !== "string" || worker.folder.trim().length === 0) {
      continue;
    }
    if (!folderById.has(worker.id)) folderById.set(worker.id, worker.folder);
  }
  const folders: string[] = [];
  const seen = new Set<string>();
  for (const seat of eligibleSeats(project)) {
    const folder = folderById.get(seat.id);
    if (!folder) continue;
    const key = normPath(folder);
    if (seen.has(key)) continue;
    seen.add(key);
    folders.push(folder);
  }
  return folders;
}

/**
 * Sort staged worker items into the current rail sequence. Registered seats
 * follow the rail; staged workers that are not on the rail keep their incoming
 * relative order at the end so they cannot reshuffle registered tiles.
 */
export function orderItemsByRail<T>(
  items: readonly T[],
  folderOf: (item: T) => string,
  railFolders: readonly string[],
): T[] {
  const remaining = items.map((item) => ({ item, folder: folderOf(item) }));
  const result: T[] = [];
  const takeMatching = (folder: string) => {
    const key = normPath(folder);
    if (!key) return;
    const pos = remaining.findIndex((entry) => normPath(entry.folder) === key);
    if (pos < 0) return;
    result.push(remaining[pos].item);
    remaining.splice(pos, 1);
  };
  for (const railFolder of railFolders) takeMatching(railFolder);
  for (const extra of remaining) result.push(extra.item);
  return result;
}

export function orderStagedWorkerFolders(
  stagedFolders: readonly string[],
  railFolders: readonly string[],
): string[] {
  return orderItemsByRail(stagedFolders, (folder) => folder, railFolders);
}

export function workersFromProject(project: unknown): WorkerSeatLite[] {
  if (project === null || typeof project !== "object" || Array.isArray(project)) {
    return [];
  }
  const workers = (project as { workers?: unknown }).workers;
  return Array.isArray(workers) ? (workers as WorkerSeatLite[]) : [];
}

export function seatsFromListWorkersResult(result: unknown): WorkerSeatLite[] {
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    return [];
  }
  const workers = (result as ListWorkersResult).workers;
  return Array.isArray(workers) ? workers : [];
}

/**
 * Registered worker folders for a project. Registered seats win; a
 * missing/empty workers list falls back to layout worktrees until Rust
 * migration seeds the roster.
 */
export function builderFoldersFromSeats(
  project: Pick<Project, "folder" | "layout">,
  seats: WorkerSeatLite[] | null | undefined,
): Set<string> {
  const registered = (seats ?? []).filter(
    (seat): seat is WorkerSeatLite & { folder: string } =>
      typeof seat?.folder === "string" && seat.folder.trim().length > 0,
  );
  if (registered.length > 0) {
    return new Set(registered.map((seat) => normPath(seat.folder)));
  }
  return new Set(Object.values(worktreePaths(project.folder, project.layout)).map(normPath));
}
