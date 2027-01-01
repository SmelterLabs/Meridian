import { execFile } from "node:child_process";
import { link, readFile, unlink, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** A live process is asked for its start time only once its lock has been seen unchanged this long. */
const START_CHECK_AFTER_MS = 500;
/** Node records its start a moment after the system creates the process; a minute is far beyond that. */
const START_TOLERANCE_MS = 60_000;

/** The lock records this process holds or is waiting to publish. */
const ownRecords = new Set<string>();

/** When the system says the process was created, in Unix milliseconds. Undefined when it cannot say. */
function processStartMs(pid: number): Promise<number | undefined> {
  if (process.platform !== "win32") return Promise.resolve(undefined);
  const script = `[DateTimeOffset]::new((Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`;
  return new Promise((resolveStart) => {
    // Named by its full path so that a program of the same name elsewhere is never run instead.
    const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    execFile(powershell, ["-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: 5_000, windowsHide: true }, (error, stdout) => {
        const value = Number(String(stdout).trim());
        resolveStart(error || !Number.isFinite(value) || value <= 0 ? undefined : value);
      });
  });
}

/** A lock record as one waiting writer has watched it. */
interface SeenRecord { raw: string; since: number; startChecked: boolean }

/**
 * True only when the process that wrote this lock record certainly no longer exists: the record
 * names this computer, and no process has its id, or the one that has it started at another time.
 * Everything else (another computer, a record that cannot be read, no start time to compare, a
 * check that fails) is a writer that may still be alive.
 */
async function ownerIsGone(seen: SeenRecord): Promise<boolean> {
  const { raw } = seen;
  let owner: unknown;
  try { owner = JSON.parse(raw); } catch { return false; }
  if (owner === null || typeof owner !== "object") return false;
  const { pid, host, process_start_ms: recordedStart } = owner as Record<string, unknown>;
  if (host !== hostname() || typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  // This process has the id now, so a record it did not write is from an earlier holder of the id.
  if (pid === process.pid) return !ownRecords.has(raw);
  try { process.kill(pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  if (typeof recordedStart !== "number" || !Number.isFinite(recordedStart)) return false;
  // Asked once for each record: the answer for a process that is still there does not change, and
  // asking starts a program, which a writer waiting on a live one would otherwise do over and over.
  if (seen.startChecked || Date.now() - seen.since < START_CHECK_AFTER_MS) return false;
  seen.startChecked = true;
  const actualStart = await processStartMs(pid);
  return actualStart !== undefined && Math.abs(actualStart - recordedStart) > START_TOLERANCE_MS;
}

/**
 * Remove the record `raw` from `path`, whose writer is gone. Two writers that both saw the dead record must
 * not both remove "it": the second would remove the lock the first has just taken. So the removal is done
 * holding `coordinator`, published the same atomic way, and only if `path` still holds the record that was
 * judged. Older Runtime builds reclaimed the lock through the same file, `<lock>.reclaim`.
 *
 * A process can be killed while it holds the coordinator. What it left is a dead record like any other and is
 * removed by the same rule, holding a file named after that record: only the holder of that name can remove
 * it, so here too nobody removes a coordinator that another writer has just taken. True when something dead
 * was removed and the lock is worth trying again.
 */
async function removeDead(
  path: string, raw: string, coordinator: string, own: { lockPath: string; staged: string; gone: (path: string) => Promise<string | undefined> },
): Promise<boolean> {
  try { await link(own.staged, coordinator); } catch {
    const left = await own.gone(coordinator);
    if (left === undefined) return false;
    const name = createHash("sha256").update(left).digest("hex").slice(0, 32);
    return removeDead(coordinator, left, `${own.lockPath}.reclaim-${name}`, own);
  }
  try {
    if (await readFile(path, "utf8") !== raw) return false;
    await unlink(path);
    // The dead writer's own staging file, which it would have removed on release.
    const nonce: unknown = (JSON.parse(raw) as Record<string, unknown>).nonce;
    if (typeof nonce === "string" && /^[\w-]+$/.test(nonce)) await unlink(`${own.lockPath}.owner-${nonce}`).catch(() => {});
    return true;
  } catch {
    return false;
  } finally {
    await unlink(coordinator).catch(() => {});
  }
}

/** Atomically publish owner metadata across Bridge writers and older Runtime builds. */
export async function withRegistryLock<T>(
  registryPath: string,
  run: () => Promise<T>,
  { waitMs = 3_000 } = {},
): Promise<T> {
  const lockPath = `${registryPath}.lock`;
  const nonce = randomUUID();
  const staged = `${lockPath}.owner-${nonce}`;
  const metadata = JSON.stringify({
    version: 1, pid: process.pid, nonce,
    process_started_at: new Date(Date.now() - process.uptime() * 1000).toISOString(),
    // Fixed when the process starts, so it can be compared with the system's record of the process.
    process_start_ms: Math.round(performance.timeOrigin),
    acquired_at: new Date().toISOString(), executable: basename(process.execPath), host: hostname(),
  });
  ownRecords.add(metadata);
  let owned = false;
  try {
    await writeFile(staged, metadata, { flag: "wx" });
    const deadline = Date.now() + waitMs;
    const seen = new Map<string, SeenRecord>();
    /** The record at `path` when its writer is certainly gone. */
    const gone = async (path: string): Promise<string | undefined> => {
      const raw = await readFile(path, "utf8").catch(() => undefined);
      if (raw === undefined) return undefined;
      let record = seen.get(path);
      if (record?.raw !== raw) seen.set(path, record = { raw, since: Date.now(), startChecked: false });
      return await ownerIsGone(record) ? raw : undefined;
    };
    while (!owned) {
      try { await link(staged, lockPath); owned = true; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        // A writer that stopped while it held the lock (the Bridge is stopped at every update)
        // left it behind. It is taken over only when that writer is certainly gone.
        const raw = await gone(lockPath);
        if (raw !== undefined && await removeDead(lockPath, raw, `${lockPath}.reclaim`, { lockPath, staged, gone })) continue;
        // Preserve a live or ambiguous owner's lock, including during a rolling upgrade.
        if (Date.now() >= deadline) throw new Error("Project registry is busy; retry after its current writer finishes.");
        await delay(25);
      }
    }
    return await run();
  } finally {
    try {
      if (owned) {
        const current = await readFile(lockPath, "utf8").catch(() => "");
        if (current === metadata) await unlink(lockPath);
      }
      await unlink(staged).catch(() => {});
    } finally {
      ownRecords.delete(metadata);
    }
  }
}
