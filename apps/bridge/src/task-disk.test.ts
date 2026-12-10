import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  computeDriveInfo,
  DEFAULT_TASK_DISK_TTL_MS,
  LOW_FREE_SPACE_CAP_BYTES,
  lowFreeSpaceThresholdBytes,
  TaskDiskMonitor,
} from "./task-disk.js";

describe("TaskDiskMonitor & drive warning threshold", () => {
  let taskHome: string;

  beforeEach(() => {
    taskHome = mkdtempSync(join(tmpdir(), "meridian-task-disk-"));
  });

  afterEach(() => {
    rmSync(taskHome, { recursive: true, force: true });
  });

  const GIB = 1024 ** 3;
  /** statfs reading for a drive of `totalGib` with `freeGib` free (1 GiB blocks keep the maths exact). */
  const driveOf = (totalGib: number, freeGib: number) => ({ bsize: GIB / 1024, blocks: totalGib * 1024, bavail: Math.round(freeGib * 1024) });
  const snapshotFor = (totalGib: number, freeGib: number) =>
    new TaskDiskMonitor({ taskHome, statfsFn: async () => driveOf(totalGib, freeGib) }).getSnapshot({ driveOnly: true });

  it("computes drive usage from statfs", () => {
    expect(DEFAULT_TASK_DISK_TTL_MS).toBe(15 * 60_000);
    const info = computeDriveInfo("/data", { bsize: 4096, blocks: 1000, bavail: 75 });
    expect(info.totalBytes).toBe(4096 * 1000);
    expect(info.freeBytes).toBe(4096 * 75);
    expect(info.usedPercent).toBe(92.5);
  });

  it("sets the low-free-space threshold to min(50 GiB, 10% of the drive)", () => {
    expect(LOW_FREE_SPACE_CAP_BYTES).toBe(50 * GIB);
    expect(lowFreeSpaceThresholdBytes(2000 * GIB)).toBe(50 * GIB);
    expect(lowFreeSpaceThresholdBytes(500 * GIB)).toBe(50 * GIB);
    expect(lowFreeSpaceThresholdBytes(100 * GIB)).toBe(10 * GIB);
    expect(lowFreeSpaceThresholdBytes(0)).toBe(0);
  });

  it("does not warn on a large drive that is mostly full but has plenty free", async () => {
    // 2 TB drive, 85% used, 300 GiB free: the old percent rule warned here forever.
    const snapshot = await snapshotFor(2000, 300);
    expect(snapshot.drive?.usedPercent).toBe(85);
    expect(snapshot.warningThresholdBytes).toBe(50 * GIB);
    expect(snapshot.warning).toBe(false);
  });

  it("warns on a large drive once free space is under 50 GiB, and not at exactly 50 GiB", async () => {
    expect((await snapshotFor(2000, 50)).warning).toBe(false);
    const low = await snapshotFor(2000, 49.5);
    expect(low.warning).toBe(true);
    expect(low.warningThresholdBytes).toBe(50 * GIB);
  });

  it("uses the 10% rule on a small drive", async () => {
    // 100 GiB drive: threshold is 10 GiB, so 30 GiB free (under the 50 GiB cap) is fine.
    const roomy = await snapshotFor(100, 30);
    expect(roomy.warningThresholdBytes).toBe(10 * GIB);
    expect(roomy.warning).toBe(false);
    expect((await snapshotFor(100, 10)).warning).toBe(false);
    expect((await snapshotFor(100, 9.5)).warning).toBe(true);
  });

  it("reports no warning and a zero threshold when the drive cannot be read", async () => {
    const snapshot = await new TaskDiskMonitor({
      taskHome,
      statfsFn: async () => { throw new Error("unreadable"); },
    }).getSnapshot({ driveOnly: true });
    expect(snapshot.drive).toBeNull();
    expect(snapshot.warning).toBe(false);
    expect(snapshot.warningThresholdBytes).toBe(0);
  });

  it("answers driveOnly snapshots from statfs alone without walking task directories", async () => {
    mkdirSync(join(taskHome, "atlas", "task-1"), { recursive: true });
    writeFileSync(join(taskHome, "atlas", "task-1", "a.bin"), "a".repeat(3000));

    let walkCalls = 0;
    const monitor = new TaskDiskMonitor({
      taskHome,
      statfsFn: async () => ({ bsize: 1000, blocks: 1000, bavail: 50 }), // 5% free: under the 10% rule
      measureDirBytes: async () => {
        walkCalls++;
        return 3000;
      },
    });

    const driveOnly = await monitor.getSnapshot({ driveOnly: true });
    expect(driveOnly.drive?.usedPercent).toBe(95);
    expect(driveOnly.warning).toBe(true);
    expect(driveOnly.projectsMeasuredAt).toBeNull();
    expect(driveOnly.refreshing).toBe(false);
    expect(walkCalls).toBe(0);
  });

  it("aggregates per-project copy counts and bytes, sorts largest first, and caches snapshots until TTL expires", async () => {
    mkdirSync(join(taskHome, "atlas", "task-1"), { recursive: true });
    mkdirSync(join(taskHome, "atlas", "task-2"), { recursive: true });
    mkdirSync(join(taskHome, "meridian", "task-a"), { recursive: true });
    writeFileSync(join(taskHome, "atlas", "task-1", "a.bin"), "a".repeat(3000));
    writeFileSync(join(taskHome, "atlas", "task-2", "b.bin"), "b".repeat(2000));
    writeFileSync(join(taskHome, "meridian", "task-a", "c.bin"), "c".repeat(1000));

    let clock = 1_000_000;
    let measureCalls = 0;
    const monitor = new TaskDiskMonitor({
      taskHome,
      ttlMs: 15 * 60_000,
      now: () => clock,
      statfsFn: async () => ({ bsize: 1000, blocks: 1000, bavail: 150 }),
      measureDirBytes: async (dir) => {
        measureCalls++;
        if (dir.endsWith("task-1")) return 3000;
        if (dir.endsWith("task-2")) return 2000;
        return 1000;
      },
    });

    const first = await monitor.getSnapshot({ awaitScan: true });
    expect(first.totalCopies).toBe(3);
    expect(first.totalTaskBytes).toBe(6000);
    expect(first.projectsMeasuredAt).not.toBeNull();
    expect(first.projects).toEqual([
      { projectKey: "atlas", copyCount: 2, bytes: 5000 },
      { projectKey: "meridian", copyCount: 1, bytes: 1000 },
    ]);
    expect(first.drive?.usedPercent).toBe(85);
    expect(first.warning).toBe(false);
    expect(measureCalls).toBe(3);

    // Within 15-min TTL: per-project totals served from cache without re-walking.
    clock += 60_000;
    const cached = await monitor.getSnapshot();
    expect(cached.totalTaskBytes).toBe(6000);
    expect(cached.refreshing).toBe(false);
    expect(measureCalls).toBe(3);

    // After invalidate + awaitScan: rescans and sees removed files.
    rmSync(join(taskHome, "atlas", "task-2"), { recursive: true, force: true });
    monitor.invalidate();
    const refreshed = await monitor.getSnapshot({ force: true, awaitScan: true });
    expect(refreshed.totalCopies).toBe(2);
    expect(refreshed.totalTaskBytes).toBe(4000);
    expect(measureCalls).toBe(5);
  });

  it("preserves staleness when invalidate() is called while a scan is already in flight", async () => {
    mkdirSync(join(taskHome, "atlas", "task-1"), { recursive: true });
    let calls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

    const monitor = new TaskDiskMonitor({
      taskHome,
      ttlMs: 15 * 60_000,
      statfsFn: async () => ({ bsize: 1000, blocks: 1000, bavail: 500 }),
      measureDirBytes: async () => {
        calls++;
        if (calls === 1) {
          await firstGate;
          return 9000;
        }
        return 1000;
      },
    });

    const firstPromise = monitor.getSnapshot({ awaitScan: true });
    // Yield so scan #1 enters measureDirBytes, then invalidate mid-scan.
    await Promise.resolve();
    await Promise.resolve();
    monitor.invalidate();
    releaseFirst();

    const first = await firstPromise;
    expect(first.totalTaskBytes).toBe(9000);

    // Because invalidate() ran mid-scan, the next read must re-scan instead of serving 9000 for 15 min.
    const second = await monitor.getSnapshot({ awaitScan: true });
    expect(second.totalTaskBytes).toBe(1000);
    expect(calls).toBe(2);
  });
});
