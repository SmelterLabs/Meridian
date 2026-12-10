/**
 * Cached, background-refreshed disk usage monitor for `MERIDIAN_TASK_HOME`.
 *
 * Keeps drive capacity (`statfs`) completely decoupled from the expensive
 * per-project directory walk:
 * - `driveOnly: true` (used by the cockpit low-free-space banner) answers in <1 ms
 *   from `statfs` plus whatever per-project totals are already cached, and never
 *   starts a filesystem walk.
 * - Full snapshots (Settings → Diagnostics / Projects) also answer immediately
 *   with fresh `statfs` data plus cached per-project totals, triggering at most
 *   one deduplicated background walk when the 15-minute cache is cold or stale
 *   (or on explicit `?refresh=1`).
 */
import { existsSync, type Dirent } from "node:fs";
import { lstat, readdir, statfs } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type {
  TaskDiskDriveInfo,
  TaskDiskProjectEntry,
  TaskDiskResponse,
} from "../../../shared/contracts/diagnostics.js";

const GIB = 1024 ** 3;
/** Free space below this always warns on a large drive. */
export const LOW_FREE_SPACE_CAP_BYTES = 50 * GIB;
/** On a drive too small for the cap to make sense, warn below this share of the drive. */
export const LOW_FREE_SPACE_FRACTION = 0.1;

/**
 * Free-space level below which the task drive counts as low:
 * `min(50 GiB, 10% of the drive)`. A percent-used rule alone warns forever on a
 * large drive that still has hundreds of GB free; a fixed 50 GiB alone would
 * warn forever on a small one.
 */
export function lowFreeSpaceThresholdBytes(totalBytes: number): number {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return 0;
  return Math.min(LOW_FREE_SPACE_CAP_BYTES, Math.floor(totalBytes * LOW_FREE_SPACE_FRACTION));
}
/** Per-project directory walk TTL: 15 minutes so large task homes are never walked continuously. */
export const DEFAULT_TASK_DISK_TTL_MS = 15 * 60_000;

export interface DriveStatsInput {
  readonly bsize: number;
  readonly blocks: number;
  readonly bavail: number;
}

export interface TaskDiskMonitorDeps {
  readonly taskHome: string;
  readonly ttlMs?: number;
  readonly now?: () => number;
  readonly statfsFn?: (path: string) => Promise<DriveStatsInput>;
  readonly measureDirBytes?: (dir: string) => Promise<number>;
}

interface CachedProjectScan {
  readonly projects: readonly TaskDiskProjectEntry[];
  readonly totalTaskBytes: number;
  readonly totalCopies: number;
  readonly measuredAt: string;
  readonly measuredAtMs: number;
}

/** Recursively sums file sizes inside `dir`, never following symlinks or junctions. */
export async function measureDirectoryBytes(dir: string): Promise<number> {
  let total = 0;
  const stack: string[] = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: Dirent[];
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else {
        try {
          const stat = await lstat(full);
          if (!stat.isSymbolicLink() && !stat.isDirectory()) {
            total += stat.size;
          }
        } catch {
          // File disappeared or locked during scan; skip cleanly.
        }
      }
    }
  }
  return total;
}

/** Finds `targetPath` or its nearest existing ancestor so `statfs` works even before the first task is created. */
function nearestExistingPath(targetPath: string): string | null {
  let current = resolve(targetPath);
  for (;;) {
    if (existsSync(current)) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function computeDriveInfo(
  path: string,
  stats: DriveStatsInput,
): TaskDiskDriveInfo {
  const bsize = Number(stats.bsize) || 0;
  const blocks = Number(stats.blocks) || 0;
  const bavail = Number(stats.bavail) || 0;
  const totalBytes = Math.max(0, bsize * blocks);
  const freeBytes = Math.max(0, Math.min(totalBytes, bsize * bavail));
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  const usedPercent = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0;
  return { path, totalBytes, freeBytes, usedBytes, usedPercent };
}

export class TaskDiskMonitor {
  private readonly taskHome: string;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly statfsFn: (path: string) => Promise<DriveStatsInput>;
  private readonly measureDirBytes: (dir: string) => Promise<number>;

  private cachedProjects: CachedProjectScan | null = null;
  private stale = true;
  private scanGeneration = 0;
  private inFlight: Promise<CachedProjectScan> | null = null;

  constructor(deps: TaskDiskMonitorDeps) {
    this.taskHome = resolve(deps.taskHome);
    this.ttlMs = deps.ttlMs ?? DEFAULT_TASK_DISK_TTL_MS;
    this.now = deps.now ?? (() => Date.now());
    this.statfsFn = deps.statfsFn ?? (async (target) => {
      const result = await statfs(target);
      return {
        bsize: Number(result.bsize),
        blocks: Number(result.blocks),
        bavail: Number(result.bavail),
      };
    });
    this.measureDirBytes = deps.measureDirBytes ?? measureDirectoryBytes;
  }

  /** Marks cached per-project sizes stale without starting a scan or clearing the last reading. */
  invalidate(): void {
    this.scanGeneration++;
    this.stale = true;
  }

  /** Returns cached total task bytes only when the last project scan is fresh (not invalidated and within TTL). */
  getFreshCachedTotalTaskBytes(): number | null {
    if (this.stale || !this.cachedProjects) return null;
    if (this.now() - this.cachedProjects.measuredAtMs >= this.ttlMs) return null;
    return this.cachedProjects.totalTaskBytes;
  }

  /** Fast drive capacity reading (`statfs` only). Never walks task directories. */
  async readDriveInfo(): Promise<TaskDiskDriveInfo | null> {
    const statTarget = nearestExistingPath(this.taskHome);
    if (!statTarget) return null;
    try {
      const stats = await this.statfsFn(statTarget);
      return computeDriveInfo(statTarget, stats);
    } catch {
      return null;
    }
  }

  /**
   * Returns a task-disk snapshot immediately without blocking on a multi-minute
   * directory walk:
   * - `driveOnly: true`: reads fresh `statfs`, returns the per-project totals already
   *   cached (if any) and never triggers a project scan.
   * - `force: true`: kicks off a deduplicated background project scan if none is running.
   * - `awaitScan: true`: awaits the project scan (intended for unit tests).
   */
  async getSnapshot(
    opts: { driveOnly?: boolean; force?: boolean; awaitScan?: boolean } = {},
  ): Promise<TaskDiskResponse> {
    const drive = await this.readDriveInfo();
    const warningThresholdBytes = drive ? lowFreeSpaceThresholdBytes(drive.totalBytes) : 0;
    const warning = drive !== null && drive.freeBytes < warningThresholdBytes;

    if (!opts.driveOnly) {
      const age = this.cachedProjects ? this.now() - this.cachedProjects.measuredAtMs : Infinity;
      const needsScan = opts.force === true || this.stale || this.cachedProjects === null || age >= this.ttlMs;
      if (needsScan && !this.inFlight) {
        void this.startProjectScan().catch(() => {});
      }
      if (opts.awaitScan && this.inFlight) {
        await this.inFlight;
        // If invalidate() ran while an earlier scan was already in flight, run one fresh post-invalidation scan.
        if (opts.force && this.stale) {
          await this.startProjectScan();
        }
      }
    }

    const proj = this.cachedProjects;
    return {
      taskHome: this.taskHome,
      projects: proj ? proj.projects : [],
      totalTaskBytes: proj ? proj.totalTaskBytes : 0,
      totalCopies: proj ? proj.totalCopies : 0,
      drive,
      warning,
      warningThresholdBytes,
      measuredAt: new Date(this.now()).toISOString(),
      projectsMeasuredAt: proj ? proj.measuredAt : null,
      refreshing: this.inFlight !== null,
    };
  }

  private startProjectScan(): Promise<CachedProjectScan> {
    if (this.inFlight) return this.inFlight;
    const generation = this.scanGeneration;
    const run = this.scanProjects().then(
      (scan) => {
        this.cachedProjects = scan;
        // Preserve staleness if invalidate() was called while this scan was in flight.
        this.stale = this.scanGeneration !== generation;
        this.inFlight = null;
        return scan;
      },
      (error) => {
        this.inFlight = null;
        throw error;
      },
    );
    this.inFlight = run;
    return run;
  }

  private async scanProjects(): Promise<CachedProjectScan> {
    const projects: TaskDiskProjectEntry[] = [];
    let totalTaskBytes = 0;
    let totalCopies = 0;

    if (existsSync(this.taskHome)) {
      let projectEntries: Dirent[];
      try {
        projectEntries = await readdir(this.taskHome, { withFileTypes: true });
      } catch {
        projectEntries = [];
      }
      for (const projEntry of projectEntries) {
        if (!projEntry.isDirectory() || projEntry.isSymbolicLink()) continue;
        const projPath = join(this.taskHome, projEntry.name);
        let copyEntries: Dirent[];
        try {
          copyEntries = await readdir(projPath, { withFileTypes: true });
        } catch {
          copyEntries = [];
        }
        let copyCount = 0;
        let bytes = 0;
        for (const copyEntry of copyEntries) {
          if (!copyEntry.isDirectory() || copyEntry.isSymbolicLink()) continue;
          copyCount++;
          bytes += await this.measureDirBytes(join(projPath, copyEntry.name));
        }
        if (copyCount > 0 || bytes > 0) {
          projects.push({ projectKey: projEntry.name, copyCount, bytes });
          totalTaskBytes += bytes;
          totalCopies += copyCount;
        }
      }
    }

    projects.sort((a, b) => b.bytes - a.bytes || a.projectKey.localeCompare(b.projectKey));
    const measuredAtMs = this.now();
    return {
      projects,
      totalTaskBytes,
      totalCopies,
      measuredAt: new Date(measuredAtMs).toISOString(),
      measuredAtMs,
    };
  }
}
