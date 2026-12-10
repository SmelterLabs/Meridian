import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  SeatRestoreEntry, SeatRestoreRecord, SeatRestoreSettings, SeatRestoreStatus,
} from "../../../shared/contracts/seat-restore.js";
import { normSeatFolder } from "../../../shared/seat-launch.js";
import { openSeat, parseSeatOpenRequest, type SeatOpenDeps } from "./seat-open.js";

export interface SeatRestoreRuntime {
  /** Null when a process cannot yet be positively identified as ready. */
  readyIdentity(): Promise<string | null>;
  readManifest(): Promise<unknown>;
}

export interface RestoreSeat {
  readonly projectFolder: string;
  readonly folder: string;
  readonly seatId: string;
}

export interface SeatRestoreDeps {
  readonly runtime: SeatRestoreRuntime;
  readonly seatOpen: SeatOpenDeps;
  readonly stateDir: string;
  readonly now?: () => Date;
  /** Reserve against a job start until the interactive start has settled. */
  readonly reserveSeat: (seat: RestoreSeat) => Promise<(() => void) | null>;
}

type JsonObject = Record<string, unknown>;
type PlannedEntry = { entry: SeatRestoreEntry; seat?: RestoreSeat; request?: unknown; order: number };
type Observation = { runtimeId: string; lastRestoreId: string | null };

function object(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function registeredIdentity(raw: unknown) {
  const value = object(raw);
  const projectFolder = text(value?.projectFolder ?? value?.project_folder);
  const seatId = text(value?.seatId ?? value?.seat_id);
  return projectFolder && seatId ? { projectFolder, seatId } : null;
}

function restoredSeats(registry: readonly JsonObject[]) {
  let order = 0;
  const seats = new Map<string, { seat: RestoreSeat; order: number }>();
  for (const project of registry) {
    const projectFolder = text(project.folder);
    if (!projectFolder || project.key === "home-base" || !Array.isArray(project.workers)) continue;
    const eligibility = project.seatEligibility ?? project.seat_eligibility;
    const ids = Array.isArray(eligibility) ? eligibility.map((row) => text(object(row)?.id)) : [];
    const workers = project.workers.map(object).filter((worker): worker is JsonObject => worker !== null);
    const workerIds = new Set([...ids, ...workers.map((worker) => text(worker.id))]);
    for (const seatId of workerIds) {
      const folder = text(workers.find((worker) => worker.id === seatId)?.folder);
      if (!seatId || !folder) continue;
      seats.set(seatKey(projectFolder, seatId), { seat: { projectFolder, folder, seatId }, order: order++ });
    }
  }
  return seats;
}

function seatKey(projectFolder: string, seatId: string) {
  return JSON.stringify([normSeatFolder(projectFolder), seatId]);
}

function planManifest(raw: unknown, registry: readonly JsonObject[]): PlannedEntry[] {
  if (!Array.isArray(raw)) throw new Error("Runtime manifest is not an array.");
  const registered = restoredSeats(registry);
  const seen = new Set<string>();
  const home = registry.find((row) => row.key === "home-base");
  const homeFolder = text(home?.folder);
  return raw.map((value, index): PlannedEntry => {
    const row = object(value);
    const manifestId = text(row?.id) ?? "invalid-row-" + index;
    const skip = (reason: string): PlannedEntry => ({ entry: { manifestId, outcome: "skipped", reason }, order: Infinity });
    const folder = text(row?.folder);
    if (!row || !folder || !text(row.id)) return skip("invalid_manifest_entry");
    if (homeFolder) {
      const key = normSeatFolder(homeFolder);
      const cwd = normSeatFolder(folder);
      if (cwd === key || cwd.startsWith(key + "\\")) return skip("home_base");
    }
    const hasKind = "terminalKind" in row || "terminal_kind" in row;
    const hasSeat = "registeredSeat" in row || "registered_seat" in row;
    if (hasKind && hasSeat) return skip("invalid_seat_intent");
    if (hasKind) {
      const kinds = [row.terminalKind, row.terminal_kind].filter((kind) => kind !== undefined);
      return skip(kinds.every((kind) => kind === "freeform") ? "freeform" : "invalid_seat_intent");
    }
    if (!hasSeat) return skip("legacy_without_registered_intent");
    const camel = "registeredSeat" in row ? registeredIdentity(row.registeredSeat) : undefined;
    const snake = "registered_seat" in row ? registeredIdentity(row.registered_seat) : undefined;
    if (camel === null || snake === null ||
        (camel && snake && (camel.projectFolder !== snake.projectFolder || camel.seatId !== snake.seatId))) {
      return skip("invalid_seat_intent");
    }
    const identity = camel ?? snake;
    if (!identity) return skip("invalid_seat_intent");
    const key = seatKey(identity.projectFolder, identity.seatId);
    const registeredSeat = registered.get(key);
    if (!registeredSeat) return skip("seat_no_longer_registered");
    const { seat, order } = registeredSeat;
    if (normSeatFolder(seat.folder) !== normSeatFolder(folder)) return skip("registered_folder_changed");
    if (seen.has(key)) return skip("duplicate_registered_seat");
    seen.add(key);
    const launch = object(row.launch);
    const accountId = text(row.accountId ?? row.account_id);
    return {
      entry: { manifestId, projectFolder: seat.projectFolder, seatId: seat.seatId, outcome: "pending" },
      seat,
      request: {
        projectFolder: seat.projectFolder,
        seatId: seat.seatId,
        resume: text(launch?.resume) ?? "latest",
        overrides: accountId ? { accountId } : {},
      },
      order,
    };
  }).sort((a, b) => a.order - b.order);
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function writeJson(path: string, data: unknown, create = false): Promise<boolean> {
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    await fs.writeFile(tmp, JSON.stringify(data) + "\n", { flag: "wx", mode: 0o600 });
    if (create) await fs.link(tmp, path);
    else await fs.rename(tmp, path);
    return true;
  } catch (error) {
    if (create && (error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
}

/** Single-flight observer. A published record is the durable once-per-boot claim. */
export class SeatRestore {
  private readonly root: string;
  private readonly now: () => Date;
  private running: Promise<void> | undefined;

  constructor(private readonly deps: SeatRestoreDeps) {
    this.root = join(deps.stateDir, "seat-restore");
    this.now = deps.now ?? (() => new Date());
  }

  private recordPath(runtimeId: string): string {
    return join(this.root, createHash("sha256").update(runtimeId).digest("hex") + ".json");
  }

  async settings(): Promise<SeatRestoreSettings> {
    const doc = await readJson<SeatRestoreSettings>(join(this.root, "settings.json"));
    if (doc === null) return { enabled: true };
    if (typeof doc.enabled !== "boolean") throw new Error("Invalid seat restore settings.");
    return doc;
  }

  async setEnabled(enabled: boolean): Promise<SeatRestoreSettings> {
    const settings = { enabled };
    await fs.mkdir(this.root, { recursive: true });
    await writeJson(join(this.root, "settings.json"), settings);
    return settings;
  }

  async status(): Promise<SeatRestoreStatus> {
    const observed = await readJson<Observation>(join(this.root, "observed.json"));
    return {
      settings: await this.settings(),
      lastRestore: observed?.lastRestoreId ? await readJson(this.recordPath(observed.lastRestoreId)) : null,
    };
  }

  tick(): Promise<void> {
    this.running ??= this.observe().finally(() => { this.running = undefined; });
    return this.running;
  }

  private async observe(): Promise<void> {
    const runtimeId = await this.deps.runtime.readyIdentity();
    if (!runtimeId) return;
    await fs.mkdir(this.root, { recursive: true });
    const observation = join(this.root, "observed.json");
    const previous = await readJson<Observation>(observation);
    if (previous?.runtimeId === runtimeId) return;
    if (!previous) {
      await writeJson(observation, { runtimeId, lastRestoreId: null }, true);
      return;
    }

    const path = this.recordPath(runtimeId);
    if (await readJson<SeatRestoreRecord>(path)) {
      await writeJson(observation, { runtimeId, lastRestoreId: runtimeId });
      return;
    }
    const [manifest, registry] = await Promise.all([
      this.deps.runtime.readManifest(),
      this.deps.seatOpen.readRegistry(),
    ]);
    if (await this.deps.runtime.readyIdentity() !== runtimeId) return;
    const plan = planManifest(manifest, registry);
    const enabled = (await this.settings()).enabled;
    const entries = plan.map(({ entry }): SeatRestoreEntry =>
      !enabled && entry.outcome === "pending" ? { ...entry, outcome: "skipped", reason: "disabled" } : entry);
    const record: SeatRestoreRecord = {
      runtimeId, startedAt: this.now().toISOString(), finishedAt: null, entries,
    };
    const claimed = await writeJson(path, record, true);
    await writeJson(observation, { runtimeId, lastRestoreId: runtimeId });
    if (!claimed) return;
    for (let index = 0; index < plan.length; index += 2) {
      const results = await Promise.all(plan.slice(index, index + 2).map((item, offset) =>
        entries[index + offset]!.outcome === "pending" ? this.restore(item, runtimeId) : entries[index + offset]!));
      entries.splice(index, results.length, ...results);
      await writeJson(path, record);
    }
    await writeJson(path, { ...record, finishedAt: this.now().toISOString() });
  }

  private async restore(item: PlannedEntry, runtimeId: string): Promise<SeatRestoreEntry> {
    const { entry, seat, request } = item;
    if (!seat) return entry;
    let release: (() => void) | null = null;
    try {
      release = await this.deps.reserveSeat(seat);
      if (!release) return { ...entry, outcome: "skipped", reason: "seat_reserved_or_job_active" };
      const result = await openSeat(parseSeatOpenRequest(request), {
        ...this.deps.seatOpen,
        startPty: async (body) => {
          if (typeof body.cwd !== "string" || normSeatFolder(body.cwd) !== normSeatFolder(seat.folder)) {
            return { status: 409, body: { code: "registered_folder_changed" } };
          }
          if (await this.deps.runtime.readyIdentity() !== runtimeId) {
            return { status: 503, body: { code: "runtime_changed" } };
          }
          return this.deps.seatOpen.startPty(body);
        },
      });
      return {
        ...entry,
        outcome: result.reused ? "skipped" : "restored",
        ...(result.reused ? { reason: "already_running" } : {}),
        ...(result.sessionId ? { sessionId: result.sessionId } : {}),
      };
    } catch (error) {
      const code = object(error)?.code;
      return { ...entry, outcome: "failed", reason: typeof code === "string" && /^[a-z_]{1,70}$/.test(code) ? code : "restore_failed" };
    } finally {
      release?.();
    }
  }
}

/** The current Runtime writes both files after binding its listener. /health
 * confirms readiness but carries build stamps, which can repeat across boots. */
export function createSeatRestoreRuntime(
  origin: string,
  token: string,
  runtimeDir = join(process.env.LOCALAPPDATA ?? tmpdir(), "com.smelterlabs.meridian"),
): SeatRestoreRuntime {
  const base = new URL(origin);
  const discovery = join(runtimeDir, "fleet-bus.json");
  const lock = join(runtimeDir, "termhost.lock");
  const headers = { authorization: "Bearer " + token };
  async function get(path: string): Promise<unknown> {
    const res = await fetch(new URL(path, origin), { headers, signal: AbortSignal.timeout(3000), redirect: "error" });
    if (!res.ok) throw new Error("Runtime read failed.");
    return res.json();
  }
  async function identity(): Promise<string | null> {
    const [pid, address, marker, lockMarker] = await Promise.all([
      fs.readFile(lock, "utf8"),
      readJson<{ host: string; port: number }>(discovery),
      fs.stat(discovery, { bigint: true }),
      fs.stat(lock, { bigint: true }),
    ]);
    if (!/^[1-9]\d*$/.test(pid.trim()) || !address ||
        address.port !== Number(base.port || "80") ||
        !["127.0.0.1", "localhost"].includes(base.hostname) ||
        !["127.0.0.1", "localhost"].includes(address.host) ||
        marker.mtimeNs < lockMarker.mtimeNs) return null;
    return pid.trim() + ":" + marker.mtimeNs;
  }
  return {
    async readyIdentity() {
      try {
        const before = await identity();
        if (!before) return null;
        const health = object(await get("/health"));
        if (health?.service !== "meridian-runtime" || health.ready === false) return null;
        return before === await identity() ? before : null;
      } catch {
        return null;
      }
    },
    readManifest: () => get("/fleet/manifest"),
  };
}
