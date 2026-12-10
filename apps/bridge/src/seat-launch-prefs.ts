/**
 * `seat-launch-prefs.json` in the Bridge state directory: the per-seat launch
 * choices that used to live only in one browser's localStorage, so a seat
 * opened from the phone, another browser profile or `scripts/pm/open_seat.py`
 * resolves the same account and fast lane as the cockpit (UI-9).
 *
 *  - `seats[<normSeatFolder(folder)>].accountId`: the seat's explicit Account
 *    pick (was `meridian.account.seatChoice.<folder>`);
 *  - `fast.<harness>`: the paid fast lane per harness (was
 *    `meridian.fastMode.<harness>`; per harness, not per seat, as before).
 *
 * Writes are serialized and atomic (temp file in the same folder, then
 * rename). A file that exists but cannot be parsed is refused, never
 * overwritten: GET, PUT and /seats/open answer 503 until it is repaired.
 */
import { randomUUID } from "node:crypto";
import { promises as fsp } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";

import {
  FAST_CAPABLE_HARNESSES,
  normSeatFolder,
  type SeatLaunchPrefs,
} from "../../../shared/seat-launch.js";
import { readBodyBuffer, sendJson } from "./http-util.js";

export const SEAT_LAUNCH_PREFS_FILE = "seat-launch-prefs.json";
export const SEAT_LAUNCH_PREFS_ERROR_CODE = "seat_launch_prefs_unavailable";

const MAX_SEATS = 1024;
const MAX_FOLDER_CHARS = 1024;
const MAX_PREFS_BODY_BYTES = 256 * 1024;
const ACCOUNT_ID_RE = /^[a-z][a-z0-9]*_[a-z0-9_]{1,62}$/;

export interface SeatLaunchPrefsDocument {
  readonly version: 1;
  readonly revision: number;
  readonly seats: Readonly<Record<string, { readonly accountId: string }>>;
  readonly fast: Readonly<Record<string, boolean>>;
}

/**
 * A PUT body. `null` clears a value. With `fillOnly`, values the file already
 * holds are kept (the cockpit's one-time localStorage migration).
 */
export interface SeatLaunchPrefsPatch {
  readonly seats?: Readonly<Record<string, { readonly accountId: string | null } | null>>;
  readonly fast?: Readonly<Record<string, boolean | null>>;
  readonly fillOnly?: boolean;
}

export class SeatLaunchPrefsUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SeatLaunchPrefsUnavailableError";
  }
}

export interface SeatLaunchPrefsIo {
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
  mkdir(path: string): Promise<void>;
}

const NODE_IO: SeatLaunchPrefsIo = {
  readFile: (path) => fsp.readFile(path, "utf8"),
  writeFile: (path, content) => fsp.writeFile(path, content, "utf8"),
  rename: (from, to) => fsp.rename(from, to),
  unlink: (path) => fsp.unlink(path),
  mkdir: async (path) => {
    await fsp.mkdir(path, { recursive: true });
  },
};

export function emptySeatLaunchPrefs(): SeatLaunchPrefsDocument {
  return { version: 1, revision: 0, seats: {}, fast: {} };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFastHarness(harness: string): boolean {
  return FAST_CAPABLE_HARNESSES.includes(harness);
}

/** A stored file → a document, keeping only well-formed entries. */
function documentFromFile(raw: unknown): SeatLaunchPrefsDocument {
  if (!isPlainObject(raw) || raw.version !== 1) {
    throw new SeatLaunchPrefsUnavailableError(`${SEAT_LAUNCH_PREFS_FILE} is not a version 1 document`);
  }
  const seats: Record<string, { accountId: string }> = {};
  if (isPlainObject(raw.seats)) {
    for (const [folder, entry] of Object.entries(raw.seats)) {
      if (isPlainObject(entry) && typeof entry.accountId === "string" && ACCOUNT_ID_RE.test(entry.accountId)) {
        seats[normSeatFolder(folder)] = { accountId: entry.accountId };
      }
    }
  }
  const fast: Record<string, boolean> = {};
  if (isPlainObject(raw.fast)) {
    for (const [harness, on] of Object.entries(raw.fast)) {
      if (isFastHarness(harness) && typeof on === "boolean") fast[harness] = on;
    }
  }
  const revision = typeof raw.revision === "number" && Number.isSafeInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0;
  return { version: 1, revision, seats, fast };
}

/** Validate a PUT body; the error is a sentence for the 400. */
export function validateSeatLaunchPrefsPatch(
  body: unknown,
): { ok: true; patch: SeatLaunchPrefsPatch } | { ok: false; error: string } {
  if (!isPlainObject(body)) return { ok: false, error: "Body must be a JSON object." };
  for (const key of Object.keys(body)) {
    if (key !== "seats" && key !== "fast" && key !== "fillOnly") {
      return { ok: false, error: `Unknown field "${key}".` };
    }
  }
  if (body.fillOnly !== undefined && typeof body.fillOnly !== "boolean") {
    return { ok: false, error: "fillOnly must be a boolean." };
  }
  const seats: Record<string, { accountId: string | null } | null> = {};
  if (body.seats !== undefined) {
    if (!isPlainObject(body.seats)) return { ok: false, error: "seats must be an object keyed by seat folder." };
    const entries = Object.entries(body.seats);
    if (entries.length > MAX_SEATS) return { ok: false, error: `At most ${MAX_SEATS} seats per write.` };
    for (const [folder, entry] of entries) {
      if (!folder.trim() || folder.length > MAX_FOLDER_CHARS) {
        return { ok: false, error: "Each seat key must be a folder path of at most 1024 characters." };
      }
      if (entry === null) {
        seats[folder] = null;
        continue;
      }
      if (!isPlainObject(entry) || Object.keys(entry).some((key) => key !== "accountId")) {
        return { ok: false, error: `Seat "${folder}" must be { accountId } or null.` };
      }
      const accountId = entry.accountId;
      if (accountId !== null && (typeof accountId !== "string" || !ACCOUNT_ID_RE.test(accountId))) {
        return { ok: false, error: `Seat "${folder}" has an invalid accountId.` };
      }
      seats[folder] = { accountId: accountId as string | null };
    }
  }
  const fast: Record<string, boolean | null> = {};
  if (body.fast !== undefined) {
    if (!isPlainObject(body.fast)) return { ok: false, error: "fast must be an object keyed by harness." };
    for (const [harness, on] of Object.entries(body.fast)) {
      if (!isFastHarness(harness)) return { ok: false, error: `Harness "${harness}" has no fast lane.` };
      if (on !== null && typeof on !== "boolean") return { ok: false, error: `fast.${harness} must be true, false or null.` };
      fast[harness] = on as boolean | null;
    }
  }
  return {
    ok: true,
    patch: {
      ...(body.seats !== undefined ? { seats } : {}),
      ...(body.fast !== undefined ? { fast } : {}),
      ...(body.fillOnly === true ? { fillOnly: true } : {}),
    },
  };
}

export function applySeatLaunchPrefsPatch(
  current: SeatLaunchPrefsDocument,
  patch: SeatLaunchPrefsPatch,
): SeatLaunchPrefsDocument {
  const seats: Record<string, { accountId: string }> = { ...current.seats };
  const fast: Record<string, boolean> = { ...current.fast };
  const fillOnly = patch.fillOnly === true;
  for (const [folder, entry] of Object.entries(patch.seats ?? {})) {
    const key = normSeatFolder(folder);
    if (fillOnly && seats[key] !== undefined) continue;
    if (entry === null || entry.accountId === null) delete seats[key];
    else seats[key] = { accountId: entry.accountId };
  }
  for (const [harness, on] of Object.entries(patch.fast ?? {})) {
    if (fillOnly && fast[harness] !== undefined) continue;
    if (on === null) delete fast[harness];
    else fast[harness] = on;
  }
  const changed =
    JSON.stringify(seats) !== JSON.stringify(current.seats) || JSON.stringify(fast) !== JSON.stringify(current.fast);
  return changed ? { version: 1, revision: current.revision + 1, seats, fast } : current;
}

export class SeatLaunchPrefsStore {
  private readonly io: SeatLaunchPrefsIo;
  /** Serializes read-modify-write; a failed write never blocks the next. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly filePath: string,
    io: Partial<SeatLaunchPrefsIo> = {},
  ) {
    this.io = { ...NODE_IO, ...io };
  }

  static inStateDir(appDataDir: string, io?: Partial<SeatLaunchPrefsIo>): SeatLaunchPrefsStore {
    return new SeatLaunchPrefsStore(join(appDataDir, SEAT_LAUNCH_PREFS_FILE), io);
  }

  private async readDirect(): Promise<SeatLaunchPrefsDocument> {
    let text: string;
    try {
      text = await this.io.readFile(this.filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return emptySeatLaunchPrefs();
      throw new SeatLaunchPrefsUnavailableError(
        `${SEAT_LAUNCH_PREFS_FILE} unreadable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new SeatLaunchPrefsUnavailableError(`${SEAT_LAUNCH_PREFS_FILE} is not valid JSON`);
    }
    return documentFromFile(parsed);
  }

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** The current document (empty when the file does not exist yet). */
  load(): Promise<SeatLaunchPrefsDocument> {
    return this.enqueue(() => this.readDirect());
  }

  /** The resolver's view of the document. */
  async prefs(): Promise<SeatLaunchPrefs> {
    const doc = await this.load();
    return { seats: doc.seats, fast: doc.fast };
  }

  /** Merge a validated patch and write the result atomically when it changed. */
  update(patch: SeatLaunchPrefsPatch): Promise<SeatLaunchPrefsDocument> {
    return this.enqueue(async () => {
      const current = await this.readDirect();
      const next = applySeatLaunchPrefsPatch(current, patch);
      if (next !== current) await this.writeAtomic(`${JSON.stringify(next, null, 2)}\n`);
      return next;
    });
  }

  private async writeAtomic(content: string): Promise<void> {
    const dir = dirname(this.filePath);
    await this.io.mkdir(dir);
    const tmp = join(dir, `.seat-launch-prefs-${process.pid}-${randomUUID()}.tmp`);
    await this.io.writeFile(tmp, content);
    let lastError: unknown;
    // Windows can refuse a rename for a moment while another reader holds the target.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await this.io.rename(tmp, this.filePath);
        return;
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
      }
    }
    await this.io.unlink(tmp).catch(() => undefined);
    throw new SeatLaunchPrefsUnavailableError(
      `${SEAT_LAUNCH_PREFS_FILE} could not be replaced: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  }
}

function sendPrefsUnavailable(res: ServerResponse, error: SeatLaunchPrefsUnavailableError): void {
  sendJson(res, 503, { error: error.message, code: SEAT_LAUNCH_PREFS_ERROR_CODE });
}

/** GET · PUT /seats/launch-prefs. The caller has already authenticated the request. */
export async function handleSeatLaunchPrefsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  store: SeatLaunchPrefsStore,
): Promise<void> {
  if (method !== "GET" && method !== "PUT") {
    res.setHeader("Allow", "GET, PUT");
    sendJson(res, 405, { error: "Method not allowed.", code: "method_not_allowed" });
    return;
  }
  try {
    if (method === "GET") {
      sendJson(res, 200, (await store.load()) as unknown as Record<string, unknown>);
      return;
    }
    const raw = await readBodyBuffer(req, MAX_PREFS_BODY_BYTES);
    if (!Buffer.isBuffer(raw)) {
      sendJson(res, raw.status, { error: raw.message, code: raw.status === 413 ? "payload_too_large" : "invalid_request" });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "Malformed JSON body.", code: "invalid_json" });
      return;
    }
    const validation = validateSeatLaunchPrefsPatch(parsed);
    if (!validation.ok) {
      sendJson(res, 400, { error: validation.error, code: "bad_request" });
      return;
    }
    sendJson(res, 200, (await store.update(validation.patch)) as unknown as Record<string, unknown>);
  } catch (error) {
    if (error instanceof SeatLaunchPrefsUnavailableError) {
      sendPrefsUnavailable(res, error);
      return;
    }
    throw error;
  }
}
