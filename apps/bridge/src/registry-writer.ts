import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  legacyModelUpgrade,
  legacyModelUpgradeAnyHarness,
} from "./model-defaults-policy.js";
import { withRegistryLock } from "./registry-lock.js";

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

export interface WorkerSeat {
  id: string;
  harness?: string;
  folder: string;
  label: string;
  number?: number;
  provenance?: "ui" | "cli" | "automation" | "adopted";
  lastProfileId?: string;
  model?: string;
  retiring?: boolean;
  [key: string]: unknown;
}

export type LegacyNextWorkerNumbers = Record<string, number>;

type ReviewerRole = "primary" | "backup";

export interface SeatEligibility {
  id: string;
  standby?: boolean;
  reviewer?: ReviewerRole;
  [key: string]: unknown;
}

export interface SeatEligibilityUpdate {
  id: string;
  standby?: boolean;
  reviewer?: ReviewerRole | null;
}

export interface ProjectEntry {
  key?: string;
  dev_queue_tag?: string;
  name: string;
  folder: string;
  created_at: string;
  last_active_at: string;
  permanent?: boolean;
  pinned?: boolean;
  order?: number;
  layout?: string;
  fleet_order?: string[];
  fleet_disabled?: string[];
  workers: WorkerSeat[];
  next_worker_number?: number | LegacyNextWorkerNumbers;
  seat_eligibility?: SeatEligibility[];
  [key: string]: unknown;
}

export interface WorkerReservation {
  projectFolder: string;
  id: string;
  harness?: string;
  number: number;
  folder: string;
  branch: string;
  model?: string;
  label: string;
  provenance?: WorkerSeat["provenance"];
}

export interface WorkerAddResult {
  worker: WorkerSeat;
  workers: WorkerSeat[];
  fleetOrder: string[];
  fleetDisabled: string[];
}

export interface RegistryWriterError {
  code: string;
  message: string;
}

/* ------------------------------------------------------------------ */
/*  Constants                                                          */
/* ------------------------------------------------------------------ */

const DEFAULT_SEAT_ELIGIBILITY_ORDER = ["grok", "codex", "antigravity", "claude"];
const WORKER_SLOT_PREFIX = "w";
export const DEFAULT_SLOT_HARNESS = "w";

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

export function isValidProjectKey(key: string): boolean {
  if (key.length === 0 || key.length > 64) return false;
  if (!/^[a-z]/.test(key)) return false;
  return /^[a-z0-9-]+$/.test(key);
}

export function isValidWorkerToken(value: string): boolean {
  if (value.length === 0) return false;
  const chars = value.split("");
  if (!/^[a-z]/.test(chars[0]!)) return false;
  return chars.every((ch) => /[a-z0-9-]/.test(ch));
}

/** Empty / whitespace harness is a generic seat — same as omitting the key. */
export function isBlankHarness(harness: string | undefined): boolean {
  return harness === undefined || harness.trim().length === 0;
}

function normalizeWorkerHarness(worker: WorkerSeat): boolean {
  if (worker.harness === undefined) return false;
  if (isBlankHarness(worker.harness) || worker.harness === DEFAULT_SLOT_HARNESS) {
    delete worker.harness;
    return true;
  }
  return false;
}

/**
 * Persisted worker rows carrying a retired model id migrate to the current id
 * on write, for every harness, through the shared legacy table
 * (`shared/models.json`; e.g. `grok-4.6` → `grok-4.7`, `gpt-5.6-terra-900k` →
 * `gpt-5.6-sol-900k`). A seat on a harness uses that harness's table; a
 * generic slot seat with no harness of its own uses whichever table names the
 * id. A harness carrying another harness's legacy id is a corrupt mismatch,
 * not a migration: it is left untouched so the existing fail-safe behavior
 * (no launch, no substitution) still holds. Every other model passes through
 * byte-identical. Blank or omitted Antigravity models use the shared default.
 */
export function migratePersistedWorkerModel(worker: WorkerSeat): boolean {
  if (worker.model !== undefined && typeof worker.model !== "string") return false;
  const harness =
    typeof worker.harness === "string" ? worker.harness.trim().toLowerCase() : "";
  const generic = harness === "" || harness === DEFAULT_SLOT_HARNESS;
  const upgraded = generic
    ? (worker.model === undefined ? undefined : legacyModelUpgradeAnyHarness(worker.model))
    : legacyModelUpgrade(harness, worker.model);
  if (upgraded === undefined || upgraded === worker.model) return false;
  worker.model = upgraded;
  return true;
}

export function normalizeFolder(folder: string): string {
  return folder
    .replace(/\//g, "\\")
    .replace(/\\+$/, "")
    .toLowerCase();
}

export function workerSuffix(_harness: string, number: number): string {
  return `${WORKER_SLOT_PREFIX}${number}`;
}

export function workerHarnessLabel(harness: string): string {
  return harness.charAt(0).toUpperCase() + harness.slice(1);
}

export function workerNumberFromId(
  projectKey: string,
  harness: string | undefined,
  id: string,
): number | undefined {
  if (harness === undefined || harness.length === 0) {
    return parseSeatNumberFromId(id);
  }
  const base = `${projectKey}-${harness}`;
  if (!id.startsWith(base)) return undefined;
  const suffix = id.slice(base.length);
  const match = suffix.match(/^(.*?)(\d+)$/);
  if (match === null) return 1;
  const n = Number(match[2]);
  return Number.isInteger(n) && n >= 1 ? n : undefined;
}

function parseSeatNumberFromId(id: string): number | undefined {
  const match = id.match(/(\d+)$/);
  if (match === null) return undefined;
  const n = Number(match[1]);
  return Number.isInteger(n) && n >= 1 ? n : undefined;
}

function preferredSeatNumber(worker: WorkerSeat): number | undefined {
  if (
    worker.number !== undefined &&
    Number.isInteger(worker.number) &&
    worker.number >= 1
  ) {
    return worker.number;
  }
  return parseSeatNumberFromId(worker.id);
}

function startingWorkerCounter(entry: ProjectEntry): number {
  if (typeof entry.next_worker_number === "number") {
    if (Number.isInteger(entry.next_worker_number) && entry.next_worker_number >= 1) {
      return entry.next_worker_number;
    }
    return 1;
  }
  if (isLegacyNextWorkers(entry.next_worker_number)) {
    const values = Object.values(entry.next_worker_number);
    if (values.length > 0) return Math.max(1, ...values);
  }
  return 1;
}

function isLegacyDefaultLabel(
  label: string,
  projectName: string,
  harness: string | undefined,
): boolean {
  if (harness === undefined || harness.length === 0) return false;
  const prefix = `${projectName} ${workerHarnessLabel(harness)}`;
  if (label === prefix) return true;
  if (!label.startsWith(`${prefix} `)) return false;
  return /^\d+$/.test(label.slice(prefix.length + 1));
}

function relabelSeat(
  worker: WorkerSeat,
  number: number,
  projectName: string,
): string {
  const current = worker.label;
  if (/^Worker \d+( \(was .+\))?$/.test(current)) return `Worker ${number}`;
  if (isLegacyDefaultLabel(current, projectName, worker.harness)) {
    return `Worker ${number}`;
  }
  return current;
}

function isWorkerIdNumbered(
  _projectKey: string,
  worker: WorkerSeat,
): number | undefined {
  if (worker.number !== undefined) {
    if (Number.isInteger(worker.number) && worker.number >= 1) {
      return worker.number;
    }
    return undefined;
  }
  return parseSeatNumberFromId(worker.id);
}


function isLegacyNextWorkers(value: unknown): value is LegacyNextWorkerNumbers {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (keys.length === 0) return true;
  return (
    keys.every((key) => isValidWorkerToken(key)) &&
    Object.values(rec).every(
      (next) => typeof next === "number" && Number.isInteger(next) && next >= 1,
    )
  );
}


export function getEntryList<T>(arr: T[] | undefined): T[] {
  return arr ?? [];
}

/* ------------------------------------------------------------------ */
/*  repairNextWorkerNumbers                                            */
/* ------------------------------------------------------------------ */

export function repairNextWorkerNumbers(entry: ProjectEntry): boolean {
  const projectKey = entry.key;
  if (!projectKey || !isValidProjectKey(projectKey)) return false;

  let changed = false;
  let next = 1;
  if (typeof entry.next_worker_number === "number") {
    next = entry.next_worker_number;
  } else if (isLegacyNextWorkers(entry.next_worker_number)) {
    const values = Object.values(entry.next_worker_number);
    if (values.length > 0) {
      next = Math.max(1, ...values);
    }
    changed = true;
  } else if (entry.next_worker_number !== undefined) {
    changed = true;
  }

  let parsedMax = 0;
  for (const worker of getEntryList(entry.workers)) {
    const workerNumber = isWorkerIdNumbered(projectKey, worker);
    if (workerNumber !== undefined) {
      parsedMax = Math.max(parsedMax, workerNumber);
    }
  }
  if (parsedMax >= 1) {
    next = Math.max(next, parsedMax + 1);
  }

  if (!Number.isInteger(next) || next < 1) {
    next = 1;
  }
  if (entry.next_worker_number !== next) {
    entry.next_worker_number = next;
    changed = true;
  }
  return changed;
}

function migrateWorkerShape(entry: ProjectEntry): boolean {
  const projectName = entry.name;
  const projectKey = entry.key;
  if (!projectName || !projectKey || !isValidProjectKey(projectKey)) return false;

  const workers = getEntryList(entry.workers);
  let changed = false;

  const preferred = workers.map(preferredSeatNumber);
  const assigned: Array<number | undefined> = workers.map(() => undefined);
  const used = new Set<number>();
  // Keep the number for the first row (array order) that holds it; reallocate
  // later collisions from the project counter. Never fill gaps below the counter.
  for (let i = 0; i < workers.length; i += 1) {
    const n = preferred[i];
    if (n === undefined || used.has(n)) continue;
    assigned[i] = n;
    used.add(n);
  }
  let next = startingWorkerCounter(entry);
  for (let i = 0; i < workers.length; i += 1) {
    if (assigned[i] !== undefined) continue;
    while (used.has(next) || next < 1) next += 1;
    assigned[i] = next;
    used.add(next);
    next += 1;
  }

  for (let i = 0; i < workers.length; i += 1) {
    const worker = workers[i]!;
    const number = assigned[i]!;
    if (worker.number !== number) {
      worker.number = number;
      changed = true;
    }
    if (worker.provenance === undefined) {
      worker.provenance = "adopted";
      changed = true;
    }
    if (typeof worker.label === "string" && worker.label.length > 0) {
      const updated = relabelSeat(worker, number, projectName);
      if (worker.label !== updated) {
        worker.label = updated;
        changed = true;
      }
    }
    if (normalizeWorkerHarness(worker)) {
      changed = true;
    }
    if (migratePersistedWorkerModel(worker)) {
      changed = true;
    }
  }
  return changed;
}


function applyLoadMigrations(entry: ProjectEntry): boolean {
  const shape = migrateWorkerShape(entry);
  const counter = repairNextWorkerNumbers(entry);
  return shape || counter;
}

/* ------------------------------------------------------------------ */
/*  inheritGlobalFleetPrefs                                            */
/* ------------------------------------------------------------------ */

export function inheritGlobalFleetPrefs(
  list: ProjectEntry[],
): [string[], string[]] {
  for (const entry of list) {
    const order = getEntryList(entry.fleet_order);
    const disabled = getEntryList(entry.fleet_disabled);
    if (order.length > 0 || disabled.length > 0) {
      return [[...order], [...disabled]];
    }
  }
  return [
    ["grok", "codex", "antigravity", "claude"],
    [],
  ];
}

/* ------------------------------------------------------------------ */
/*  reconcileSeatEligibility                                           */
/* ------------------------------------------------------------------ */

export function reconcileSeatEligibility(entry: ProjectEntry): boolean {
  const before = getEntryList(entry.seat_eligibility);

  if (getEntryList(entry.workers).length === 0) {
    entry.seat_eligibility = [];
    return JSON.stringify(entry.seat_eligibility) !== JSON.stringify(before);
  }

  if (getEntryList(entry.seat_eligibility).length === 0) {
    const order =
      getEntryList(entry.fleet_order).length > 0
        ? getEntryList(entry.fleet_order)
        : DEFAULT_SEAT_ELIGIBILITY_ORDER;
    const rank = (harness: string | undefined) => {
      if (harness === undefined) return Number.MAX_SAFE_INTEGER;
      const idx = order.indexOf(harness);
      return idx >= 0 ? idx : Number.MAX_SAFE_INTEGER;
    };
    const ranked = getEntryList(entry.workers)
      .map((w, i) => ({ worker: w, index: i }))
      .sort((a, b) =>
        rank(a.worker.harness) - rank(b.worker.harness) ||
        a.index - b.index
      );
    const disabledSet = new Set(getEntryList(entry.fleet_disabled));
    entry.seat_eligibility = ranked.map(({ worker }) => ({
      id: worker.id,
      standby: worker.harness !== undefined && disabledSet.has(worker.harness),
    }));
    return JSON.stringify(entry.seat_eligibility) !== JSON.stringify(before);
  }

  const workerIds = new Set(getEntryList(entry.workers).map((w) => w.id));
  const result: SeatEligibility[] = [];
  const seen = new Set<string>();
  let backup: SeatEligibility | undefined;
  let primary: SeatEligibility | undefined;

  for (const existing of before) {
    if (workerIds.has(existing.id) && !seen.has(existing.id)) {
      seen.add(existing.id);
      const { reviewOnly: _retired, reviewer, ...seat } = existing;
      if (reviewer === "backup" && !backup) {
        backup = { ...seat, reviewer };
      } else if (reviewer === "primary" && !primary) {
        primary = { ...seat, reviewer };
      } else {
        result.push(seat);
      }
    }
  }

  const disabledSet = new Set(getEntryList(entry.fleet_disabled));
  for (const worker of getEntryList(entry.workers)) {
    if (!seen.has(worker.id)) {
      result.push({
        id: worker.id,
        standby: worker.harness !== undefined && disabledSet.has(worker.harness),
      });
      seen.add(worker.id);
    }
  }

  if (backup) result.push(backup);
  if (primary) result.push(primary);
  entry.seat_eligibility = result;
  return JSON.stringify(entry.seat_eligibility) !== JSON.stringify(before);
}

/* ------------------------------------------------------------------ */
/*  validateProjectEntries                                             */
/* ------------------------------------------------------------------ */

export function validateProjectEntries(list: ProjectEntry[]): void {
  const seenKeys = new Set<string>();
  const workerIds = new Set<string>();
  const workerFolders = new Set<string>();

  for (const entry of list) {
    if (entry.key !== undefined) {
      if (!isValidProjectKey(entry.key)) {
        throw new Error(`invalid project key for ${entry.name}: ${entry.key}`);
      }
      if (seenKeys.has(entry.key)) {
        throw new Error(`duplicate project key: ${entry.key}`);
      }
      seenKeys.add(entry.key);
    }

    if (entry.workers !== undefined && !Array.isArray(entry.workers)) {
      throw new Error(`invalid workers list for ${entry.name}: expected array or undefined`);
    }

    for (const worker of getEntryList(entry.workers)) {
      if (worker.number !== undefined) {
        if (!Number.isInteger(worker.number) || worker.number < 1) {
          throw new Error(`invalid worker number: ${String(worker.number)}`);
        }
      }
      if (
        worker.provenance !== undefined &&
        worker.provenance !== "ui" &&
        worker.provenance !== "cli" &&
        worker.provenance !== "automation" &&
        worker.provenance !== "adopted"
      ) {
        throw new Error(`invalid worker provenance: ${String(worker.provenance)}`);
      }
      if (
        !isValidWorkerToken(worker.id) ||
        (!isBlankHarness(worker.harness) &&
          !isValidWorkerToken(worker.harness as string)) ||
        !worker.folder ||
        worker.folder.trim().length === 0 ||
        !worker.label ||
        worker.label.trim().length === 0 ||
        worker.label.trim() !== worker.label ||
        (worker.model !== undefined &&
          (worker.model.trim().length === 0 || worker.model.trim() !== worker.model))
      ) {
        throw new Error(`invalid worker seat: ${worker.id}`);
      }
      if (workerIds.has(worker.id)) {
        throw new Error(`duplicate worker id: ${worker.id}`);
      }
      workerIds.add(worker.id);
      const folder = normalizeFolder(worker.folder);
      if (workerFolders.has(folder)) {
        throw new Error(`duplicate worker folder: ${worker.folder}`);
      }
      workerFolders.add(folder);
    }

    const next = entry.next_worker_number;
    if (next !== undefined) {
      if (typeof next === "number") {
        if (!Number.isInteger(next) || next < 1) {
          throw new Error(`invalid next worker number: ${String(next)}`);
        }
      } else if (!isLegacyNextWorkers(next)) {
        throw new Error(`invalid next worker number: ${String(next)}`);
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/*  worktreePath                                                       */
/* ------------------------------------------------------------------ */

export function worktreePath(folder: string, suffix: string, layout: string): string {
  if (layout === "nested") {
    return `${folder}\\${suffix}`;
  }
  const parts = folder.split("\\");
  const name = parts[parts.length - 1] ?? "project";
  const parent = parts.slice(0, -1).join("\\");
  return `${parent}\\${name}-${suffix}`;
}

/* ------------------------------------------------------------------ */
/*  reserveWorkerNumber                                                */
/* ------------------------------------------------------------------ */

export function reserveWorkerNumber(
  list: ProjectEntry[],
  projectFolder: string,
  harness?: string,
  model?: string,
  provenance: WorkerSeat["provenance"] = "ui",
  isNumberTaken?: (number: number) => boolean,
): WorkerReservation {
  const normalized = normalizeFolder(projectFolder);
  const index = list.findIndex(
    (p) => normalizeFolder(p.folder) === normalized,
  );
  if (index === -1) {
    throw new Error(`project not found: ${projectFolder}`);
  }

  const project = list[index]!;
  repairNextWorkerNumbers(project);

  const projectKey = project.key;
  if (!projectKey || !isValidProjectKey(projectKey)) {
    throw new Error(
      "project requires a stable key before allocating workers",
    );
  }

  const resolvedHarness =
    typeof harness === "string" &&
    harness.trim().length > 0 &&
    harness !== DEFAULT_SLOT_HARNESS
      ? harness.trim()
      : undefined;
  // Lowest free number wins (the maintainer, 2026-09-11): a retired seat's number is
  // recycled. "Free" = no row holds the number or the derived id, and the
  // caller's on-disk check (folder / worktree / slot branch) is clear. The
  // counter only advances when a seat lands at or above it.
  const nextByProject = project.next_worker_number;
  const counter =
    typeof nextByProject === "number" && Number.isInteger(nextByProject) && nextByProject >= 1
      ? nextByProject
      : 1;
  const workers = getEntryList(project.workers);
  const workerIds = new Set(workers.map((w) => w.id));
  const usedNumbers = new Set<number>();
  for (const w of workers) {
    if (typeof w.number === "number") usedNumbers.add(w.number);
    const legacy = workerNumberFromId(projectKey, w.harness, w.id);
    if (legacy !== undefined) usedNumbers.add(legacy);
  }
  let number = 1;
  let suffix = workerSuffix(DEFAULT_SLOT_HARNESS, number);
  let id = `${projectKey}-${suffix}`;
  while (
    usedNumbers.has(number) ||
    workerIds.has(id) ||
    (isNumberTaken !== undefined && isNumberTaken(number))
  ) {
    number += 1;
    suffix = workerSuffix(DEFAULT_SLOT_HARNESS, number);
    id = `${projectKey}-${suffix}`;
  }

  if (number >= counter) {
    project.next_worker_number = number + 1;
  }
  const label = `Worker ${number}`;
  const folder = worktreePath(project.folder, suffix, project.layout ?? "sibling");

  return {
    projectFolder: project.folder,
    id,
    ...(resolvedHarness !== undefined ? { harness: resolvedHarness } : {}),
    number,
    folder,
    branch: `slot/${suffix}`,
    label,
    provenance,
    ...(model !== undefined ? { model } : {}),
  };
}

/* ------------------------------------------------------------------ */
/*  finalizeWorker                                                     */
/* ------------------------------------------------------------------ */

export function finalizeWorker(
  list: ProjectEntry[],
  reservation: WorkerReservation,
  disabled: boolean,
  adopted: boolean,
): { list: ProjectEntry[]; result: WorkerAddResult } {
  const normalized = normalizeFolder(reservation.projectFolder);
  const matches: number[] = [];
  for (let i = 0; i < list.length; i++) {
    if (normalizeFolder(list[i]!.folder) === normalized) {
      matches.push(i);
    }
  }

  if (matches.length === 0) {
    throw new Error(`project not found: ${reservation.projectFolder}`);
  }
  if (matches.length > 1) {
    throw new Error(`duplicate project folder: ${reservation.projectFolder}`);
  }

  const index = matches[0]!;

  for (const project of list) {
    for (const worker of getEntryList(project.workers)) {
      if (worker.id === reservation.id) {
        throw new Error(`worker id already exists: ${reservation.id}`);
      }
    }
  }

  const normalizedFolder = normalizeFolder(reservation.folder);
  for (const project of list) {
    for (const worker of getEntryList(project.workers)) {
      if (normalizeFolder(worker.folder) === normalizedFolder) {
        throw new Error(
          `worker folder already exists: ${reservation.folder}`,
        );
      }
    }
  }

  const firstHarnessSeat =
    reservation.harness !== undefined &&
    !list.some((project) =>
      getEntryList(project.workers).some(
        (worker) => worker.harness === reservation.harness,
      ),
    );

  const worker: WorkerSeat = {
    id: reservation.id,
    ...(reservation.harness !== undefined ? { harness: reservation.harness } : {}),
    folder: reservation.folder,
    label: reservation.label,
    number: reservation.number,
    provenance: reservation.provenance ?? (adopted ? "adopted" : "ui"),
    ...(reservation.model !== undefined ? { model: reservation.model } : {}),
  };
  if (worker.harness?.toLowerCase() === "antigravity") migratePersistedWorkerModel(worker);

  const project = list[index]!;
  project.workers = [...getEntryList(project.workers), worker];

  project.seat_eligibility = [
    ...getEntryList(project.seat_eligibility).filter((seat) => seat.id !== worker.id),
    { id: worker.id, standby: disabled },
  ];
  reconcileSeatEligibility(project);

  if (firstHarnessSeat) {
    const harness = reservation.harness;
    if (harness !== undefined) {
      const [order, disabledHarnesses] = inheritGlobalFleetPrefs(list);
      if (!order.includes(harness)) {
        order.push(harness);
      }
      const filtered = disabledHarnesses.filter((h) => h !== harness);
      if (disabled) {
        filtered.push(harness);
      }
      for (const p of list) {
        p.fleet_order = [...order];
        p.fleet_disabled = [...filtered];
      }
    }
  }

  validateProjectEntries(list);

  // R7b: opencode seed copy — leave a comment
  // if (reservation.harness === "opencode" && !adopted) { ... }

  return {
    list,
    result: {
      worker: { ...worker },
      workers: [...getEntryList(project.workers)],
      fleetOrder: [...getEntryList(project.fleet_order)],
      fleetDisabled: [...getEntryList(project.fleet_disabled)],
    },
  };
}

/* ------------------------------------------------------------------ */
/*  setWorkerRetiring                                                  */
/* ------------------------------------------------------------------ */

export function setWorkerRetiring(
  list: ProjectEntry[],
  projectFolder: string,
  workerId: string,
  retiring: boolean,
): { list: ProjectEntry[]; worker: WorkerSeat } {
  const normalized = normalizeFolder(projectFolder);
  const matches: number[] = [];
  for (let i = 0; i < list.length; i++) {
    if (normalizeFolder(list[i]!.folder) === normalized) {
      matches.push(i);
    }
  }

  if (matches.length === 0) {
    throw new Error(`project not found: ${projectFolder}`);
  }
  if (matches.length > 1) {
    throw new Error(`duplicate project folder: ${projectFolder}`);
  }

  const projectIndex = matches[0]!;
  const project = list[projectIndex]!;
  const workers = getEntryList(project.workers);
  const workerIndex = workers.findIndex((w) => w.id === workerId);
  if (workerIndex === -1) {
    throw new Error(`worker not found: ${workerId}`);
  }

  const worker = workers[workerIndex]!;
  if (retiring && worker.retiring) {
    throw new Error(`worker removal already in progress: ${workerId}`);
  }

  repairNextWorkerNumbers(project);
  const updatedWorker: WorkerSeat = { ...worker, retiring };
  project.workers = [
    ...workers.slice(0, workerIndex),
    updatedWorker,
    ...workers.slice(workerIndex + 1),
  ];

  return { list, worker: { ...updatedWorker } };
}

/* ------------------------------------------------------------------ */
/*  removeWorkerRow                                                    */
/* ------------------------------------------------------------------ */

export function removeWorkerRow(
  list: ProjectEntry[],
  projectFolder: string,
  workerId: string,
): { list: ProjectEntry[]; removed: WorkerSeat } {
  const normalized = normalizeFolder(projectFolder);
  const matches: number[] = [];
  for (let i = 0; i < list.length; i++) {
    if (normalizeFolder(list[i]!.folder) === normalized) {
      matches.push(i);
    }
  }

  if (matches.length === 0) {
    throw new Error(`project not found: ${projectFolder}`);
  }
  if (matches.length > 1) {
    throw new Error(`duplicate project folder: ${projectFolder}`);
  }

  const projectIndex = matches[0]!;
  const project = list[projectIndex]!;
  const workers = getEntryList(project.workers);
  const workerIndex = workers.findIndex((w) => w.id === workerId);
  if (workerIndex === -1) {
    throw new Error(`worker not found: ${workerId}`);
  }

  const removed = workers[workerIndex]!;
  project.workers = [
    ...workers.slice(0, workerIndex),
    ...workers.slice(workerIndex + 1),
  ];

  reconcileSeatEligibility(project);
  // next_worker_number left untouched (monotonic)

  return { list, removed: { ...removed } };
}

export function setWorkerLastProfile(
  entry: ProjectEntry,
  seatId: string,
  profileId: string,
  identity?: { harness: string; model: string },
): WorkerSeat {
  const workers = getEntryList(entry.workers);
  const index = workers.findIndex((worker) => worker.id === seatId);
  if (index === -1) {
    throw new Error(`worker not found: ${seatId}`);
  }
  const updated: WorkerSeat = { ...workers[index]!, ...identity, lastProfileId: profileId };
  // Defense in depth: a prepare that resolves to the stale Grok id (the
  // seat keeping its own pre-upgrade model) is persisted migrated, so the
  // stale id cannot resurrect on the next reload.
  migratePersistedWorkerModel(updated);
  entry.workers = [
    ...workers.slice(0, index),
    updated,
    ...workers.slice(index + 1),
  ];
  return updated;
}


/* ------------------------------------------------------------------ */
/*  setSeatEligibility                                                 */
/* ------------------------------------------------------------------ */

export function setSeatEligibility(
  list: ProjectEntry[],
  folder: string,
  seats: SeatEligibilityUpdate[],
): void {
  const requested = new Map<string, SeatEligibilityUpdate>();
  const named = new Set<ReviewerRole>();
  for (const seat of seats) {
    const previous = requested.get(seat.id);
    const { reviewer } = seat;
    if (reviewer != null) {
      if (named.has(reviewer) || previous?.reviewer != null) {
        throw Object.assign(new Error("Each reviewer role and seat may be assigned only once."), {
          code: "duplicate_reviewer_assignment",
        });
      }
      named.add(reviewer);
    }
    if (!previous) {
      requested.set(seat.id, seat);
    } else if (previous.reviewer == null && reviewer !== undefined) {
      // Keep the first row's order and standby while honoring an explicit role.
      requested.set(seat.id, { ...previous, reviewer });
    }
  }

  const key = normalizeFolder(folder);
  const entry = list.find((e) => normalizeFolder(e.folder) === key);
  if (!entry) {
    throw new Error(`project not found: ${folder}`);
  }

  const workerIds = new Set(getEntryList(entry.workers).map((worker) => worker.id));
  const stored = getEntryList(entry.seat_eligibility);
  entry.seat_eligibility = Array.from(requested.values(), (seat) => {
    if (!workerIds.has(seat.id)) {
      throw new Error(`unknown worker seat: ${seat.id}`);
    }
    // Resolve omissions from the registry snapshot held by the writer lock.
    const previous = stored.find((row) => row.id === seat.id);
    const reviewer = seat.reviewer === undefined && previous?.reviewer && !named.has(previous.reviewer)
      ? previous.reviewer
      : seat.reviewer;
    const { reviewer: _input, ...row } = { ...previous, ...seat, standby: Boolean(seat.standby) };
    return reviewer == null ? row : { ...row, reviewer };
  });
  reconcileSeatEligibility(entry);
}

/* ------------------------------------------------------------------ */
/*  RegistryWriter I/O wrapper                                         */
/* ------------------------------------------------------------------ */

export interface RegistryWriterIo {
  readFile: typeof readFile;
  writeFile: typeof writeFile;
  rename: typeof rename;
}

const DEFAULT_IO: RegistryWriterIo = { readFile, writeFile, rename };

interface RegistryMutation<T> {
  list: ProjectEntry[];
  result: T;
  skipWrite?: boolean;
  afterCommit?: () => Promise<void>;
}

interface RegistryMutationOptions {
  readonly operation?: string;
  readonly initialize?: () => ProjectEntry[];
}

function serializeWorkerSeat(worker: WorkerSeat): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: worker.id,
    folder: worker.folder,
    label: worker.label,
  };
  if (!isBlankHarness(worker.harness)) out.harness = worker.harness;
  if (worker.number !== undefined) out.number = worker.number;
  if (worker.provenance !== undefined) out.provenance = worker.provenance;
  if (worker.lastProfileId !== undefined) out.lastProfileId = worker.lastProfileId;
  if (worker.model !== undefined) out.model = worker.model;
  if (worker.retiring) out.retiring = true;
  for (const [k, v] of Object.entries(worker)) {
    if (
      k !== "id" &&
      k !== "harness" &&
      k !== "folder" &&
      k !== "label" &&
      k !== "number" &&
      k !== "provenance" &&
      k !== "lastProfileId" &&
      k !== "model" &&
      k !== "retiring"
    ) {
      out[k] = v;
    }
  }
  return out;
}

function serializeSeatEligibility(seat: SeatEligibility): Record<string, unknown> {
  const { standby, reviewOnly: _retired, reviewer, ...row } = seat;
  return {
    ...row,
    ...(standby ? { standby: true } : {}),
    ...(reviewer === "primary" || reviewer === "backup" ? { reviewer } : {}),
  };
}

function serializeEntry(entry: ProjectEntry): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (entry.key !== undefined) out.key = entry.key;
  if (entry.dev_queue_tag !== undefined) out.dev_queue_tag = entry.dev_queue_tag;
  out.name = entry.name;
  out.folder = entry.folder;
  out.created_at = entry.created_at;
  out.last_active_at = entry.last_active_at;
  if (entry.permanent) out.permanent = true;
  if (entry.pinned) out.pinned = true;
  if (entry.order !== undefined) out.order = entry.order;
  if (entry.layout !== undefined) out.layout = entry.layout;
  if (getEntryList(entry.fleet_order).length > 0) out.fleet_order = entry.fleet_order;
  if (getEntryList(entry.fleet_disabled).length > 0) out.fleet_disabled = entry.fleet_disabled;
  if (getEntryList(entry.workers).length > 0) {
    out.workers = entry.workers.map(serializeWorkerSeat);
  }
  const next = entry.next_worker_number;
  if (typeof next === "number" && Number.isInteger(next) && next >= 1) {
    out.next_worker_number = next;
  } else if (isLegacyNextWorkers(next) && Object.keys(next).length > 0) {
    out.next_worker_number = next;
  }
  if (getEntryList(entry.seat_eligibility).length > 0) {
    out.seat_eligibility = entry.seat_eligibility!.map(serializeSeatEligibility);
  }
  // `profile_order` / `profile_standby` are deliberately never written: the
  // hidden per-project lists were removed on 2026-09-16 (the visible seat list
  // is the only eligibility authority). Keeping them in `knownKeys` below is
  // what stops the passthrough from re-emitting a legacy row's copy.
  const knownKeys = new Set([
    "key", "dev_queue_tag", "name", "folder", "created_at", "last_active_at",
    "permanent", "pinned", "order", "layout", "fleet_order", "fleet_disabled",
    "workers", "next_worker_number", "seat_eligibility",
    "profile_order", "profile_standby",
  ]);
  for (const [k, v] of Object.entries(entry)) {
    if (!knownKeys.has(k)) out[k] = v;
  }
  return out;
}

function serializeProjectList(list: ProjectEntry[]): string {
  const output = list.map(serializeEntry);
  return JSON.stringify(output, null, 2);
}

export class RegistryWriter {
  readonly registryPath: string;
  private writer: Promise<unknown> = Promise.resolve();
  private readonly io: RegistryWriterIo;

  constructor(registryPath: string, io?: Partial<RegistryWriterIo>) {
    this.registryPath = registryPath;
    this.io = { ...DEFAULT_IO, ...io };
  }

  async rmw<T>(
    mutate: (list: ProjectEntry[]) => RegistryMutation<T> | Promise<RegistryMutation<T>>,
    options: RegistryMutationOptions = {},
  ): Promise<T> {
    const run = async (): Promise<T> => {
      let raw: string | undefined;
      try {
        raw = await this.io.readFile(this.registryPath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !options.initialize) throw error;
      }
      let parsed: unknown = raw === undefined ? options.initialize!() : undefined;
      if (raw !== undefined) {
        try { parsed = JSON.parse(raw); }
        catch { throw new Error(`Project registry at ${this.registryPath} is not valid JSON.`); }
      }
      if (!Array.isArray(parsed)) {
        throw new Error("registry is not a project list");
      }
      const list: ProjectEntry[] = parsed as ProjectEntry[];
      for (const entry of list) applyLoadMigrations(entry);
      if (options.operation) validateProjectEntries(list);
      const { list: updated, result, skipWrite, afterCommit } = await mutate(list);
      if (skipWrite) return result;
      validateProjectEntries(updated);
      const content = serializeProjectList(updated);
      if (content === raw) return result;
      const bakPath = `${this.registryPath}.bak`;
      const tmpPath = `${this.registryPath}.tmp`;
      // Backup the bytes we read before any replace. A failed backup leaves
      // the live file untouched.
      if (raw !== undefined) await this.io.writeFile(bakPath, raw, "utf8");
      try {
        await this.io.writeFile(tmpPath, content, "utf8");
        await this.io.rename(tmpPath, this.registryPath);
      } catch (err) {
        await unlink(tmpPath).catch(() => {});
        throw err;
      }
      if (options.operation) console.info(`[bridge] project registry committed ${options.operation}`);
      await afterCommit?.();
      return result;
    };

    const lockedRun = async () => {
      if (options.initialize) await mkdir(dirname(this.registryPath), { recursive: true });
      return withRegistryLock(this.registryPath, run);
    };
    const next = this.writer.then(lockedRun, lockedRun);
    this.writer = next.catch(() => {});
    return next;
  }
}
