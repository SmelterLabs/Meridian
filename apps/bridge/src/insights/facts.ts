import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { defaultAppDataDir } from "../config.js";
import type { UsageEvent } from "./collectors/types.js";
import { canonicalizePath } from "./collectors/util.js";
import { isIsoTimestamp } from "./records.js";

export const DEFAULT_FACTS_FILENAME = "usage-facts.jsonl";

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const MAX_LOCK_TIMEOUT_MS = 30_000;
const MAX_BATCH_EVENTS = 1_024;
const FACTS_RETENTION_MS = 400 * 24 * 60 * 60 * 1_000;
const READ_CHUNK_BYTES = 64 * 1024;
const ANCHOR_BYTES = 64;
const MAX_OWN_PROPERTIES = 128;
const MAX_SAFE_COUNT = Number.MAX_SAFE_INTEGER;

const TOKEN_FIELD_NAMES = ["input", "output", "cacheRead", "cacheWrite", "reasoning", "total"] as const;
const UNSUPPORTED_REASON_KEYS = new Set(["model", "tokens", "reasoning"]);

function assertPathUnderRoot(targetPath: string, rootDir: string): string {
  const canonicalRoot = canonicalizePath(rootDir);
  const canonicalTarget = canonicalizePath(targetPath);
  const relative = path.relative(canonicalRoot, canonicalTarget);
  const isUnder = relative === "" || (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );

  if (!isUnder) {
    throw new Error(`SecurityError: Path "${targetPath}" escapes allowed root "${canonicalRoot}"`);
  }

  return canonicalTarget;
}

/** Read only own data descriptors; never invoke payload getters or serialize caller objects. */
function ownDataProperties(value: unknown, label: string): Map<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Invalid facts payload: expected a plain object at ${label}`);
  }

  let prototype: object | null;
  let keys: PropertyKey[];
  try {
    prototype = Object.getPrototypeOf(value) as object | null;
    keys = Reflect.ownKeys(value);
  } catch {
    throw new Error(`Invalid facts payload: unreadable object at ${label}`);
  }
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error(`Invalid facts payload: expected a plain object at ${label}`);
  }
  if (keys.length > MAX_OWN_PROPERTIES) {
    throw new Error(`Invalid facts payload: too many properties at ${label}`);
  }

  const properties = new Map<string, unknown>();
  for (const key of keys) {
    if (typeof key !== "string") {
      throw new Error(`Invalid facts payload: symbol property at ${label}`);
    }
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      throw new Error(`Invalid facts payload: unreadable property at ${label}.${key}`);
    }
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, "value")) {
      throw new Error(`Invalid facts payload: accessor property at ${label}.${key}`);
    }
    if (key === "toJSON") {
      throw new Error(`Invalid facts payload: toJSON is not accepted at ${label}`);
    }
    properties.set(key, descriptor.value);
  }
  return properties;
}

function requiredProperty(properties: Map<string, unknown>, key: string, label: string): unknown {
  if (!properties.has(key)) {
    throw new Error(`Invalid facts payload: missing ${label}.${key}`);
  }
  return properties.get(key);
}

function boundedString(value: unknown, label: string, maxLength: number, allowEmpty = false): string {
  if (typeof value !== "string" || value.length > maxLength || (!allowEmpty && value.length === 0)) {
    throw new Error(`Invalid facts payload: ${label} must be a bounded string`);
  }
  return value;
}

function nullableString(value: unknown, label: string, maxLength: number): string | null {
  return value === null ? null : boundedString(value, label, maxLength, true);
}

/** Validated instant. Offset timestamps and whole seconds count; the stored text is left unchanged. */
function usageInstantMs(value: string): number | null {
  if (!isIsoTimestamp(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function compareUsageInstants(a: string, b: string): number {
  const aMs = usageInstantMs(a);
  const bMs = usageInstantMs(b);
  if (aMs !== null && bMs !== null && aMs !== bMs) return aMs - bMs;
  if (aMs === null && bMs !== null) return 1;
  if (aMs !== null && bMs === null) return -1;
  return a.localeCompare(b);
}

function nullableCount(value: unknown, label: string): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_SAFE_COUNT) {
    throw new Error(`Invalid facts payload: ${label} must be a non-negative safe integer or null`);
  }
  return value;
}

function sanitizeTokens(value: unknown): UsageEvent["tokens"] {
  const properties = ownDataProperties(value, "tokens");
  const tokens: Record<string, number | null> = Object.create(null) as Record<string, number | null>;
  for (const field of TOKEN_FIELD_NAMES) {
    tokens[field] = nullableCount(requiredProperty(properties, field, "tokens"), `tokens.${field}`);
  }
  return Object.freeze(tokens) as unknown as UsageEvent["tokens"];
}

function sanitizeUnsupportedReasons(value: unknown): Readonly<Record<string, string>> {
  const properties = ownDataProperties(value, "unsupportedReasons");
  const reasons: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [field, reason] of properties) {
    if (!UNSUPPORTED_REASON_KEYS.has(field)) continue;
    reasons[field] = boundedString(reason, `unsupportedReasons.${field}`, 160);
  }
  return Object.freeze(reasons);
}

function sanitizeUsageEvent(value: unknown): UsageEvent {
  const properties = ownDataProperties(value, "event");
  const get = (field: string): unknown => requiredProperty(properties, field, "event");
  const safe: Record<string, unknown> = Object.create(null) as Record<string, unknown>;

  safe.eventId = boundedString(get("eventId"), "event.eventId", 256);
  safe.harness = boundedString(get("harness"), "event.harness", 64);
  safe.sessionId = boundedString(get("sessionId"), "event.sessionId", 512);
  safe.turnId = nullableString(get("turnId"), "event.turnId", 512);
  safe.recordedAt = boundedString(get("recordedAt"), "event.recordedAt", 128);
  safe.observedModel = nullableString(get("observedModel"), "event.observedModel", 256);
  safe.requestedModel = nullableString(get("requestedModel"), "event.requestedModel", 256);
  safe.cwd = nullableString(get("cwd"), "event.cwd", 4_096);
  safe.projectKey = nullableString(get("projectKey"), "event.projectKey", 256);
  safe.seatId = nullableString(get("seatId"), "event.seatId", 128);
  safe.tokens = sanitizeTokens(get("tokens"));
  safe.rawUnits = boundedString(get("rawUnits"), "event.rawUnits", 32);
  safe.sourceFile = boundedString(get("sourceFile"), "event.sourceFile", 8_192);
  const sourceOffset = get("sourceOffset");
  if (typeof sourceOffset !== "number" || !Number.isSafeInteger(sourceOffset) || sourceOffset < 0) {
    throw new Error("Invalid facts payload: event.sourceOffset must be a non-negative safe integer");
  }
  safe.sourceOffset = sourceOffset;

  if (properties.has("unsupportedReasons")) {
    safe.unsupportedReasons = sanitizeUnsupportedReasons(properties.get("unsupportedReasons"));
  }

  return Object.freeze(safe) as unknown as UsageEvent;
}

function snapshotEventBatch(events: unknown): UsageEvent[] {
  if (!Array.isArray(events)) {
    throw new Error("Invalid facts payload: events must be an array");
  }
  let prototype: object | null;
  let keys: PropertyKey[];
  let length: unknown;
  try {
    prototype = Object.getPrototypeOf(events) as object | null;
    keys = Reflect.ownKeys(events);
    length = Object.getOwnPropertyDescriptor(events, "length")?.value;
  } catch {
    throw new Error("Invalid facts payload: unreadable event batch");
  }
  if (prototype !== Array.prototype) {
    throw new Error("Invalid facts payload: event batch must be a plain array");
  }
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > MAX_BATCH_EVENTS) {
    throw new Error(`Invalid facts payload: event batch exceeds ${MAX_BATCH_EVENTS} entries`);
  }
  if (keys.length !== length + 1) {
    throw new Error("Invalid facts payload: event batch must be dense and contain no extra properties");
  }

  const snapshots: UsageEvent[] = [];
  for (let index = 0; index < length; index++) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(events, String(index));
    } catch {
      throw new Error(`Invalid facts payload: unreadable event batch index ${index}`);
    }
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, "value")) {
      throw new Error(`Invalid facts payload: accessor or missing event at index ${index}`);
    }
    snapshots.push(sanitizeUsageEvent(descriptor.value));
  }
  return snapshots;
}

/** Pure allowlist check. Invalid batches throw; callers split those batches. Does not write. */
export function acceptUsageEventBatch(events: readonly unknown[]): UsageEvent[] {
  return snapshotEventBatch(events);
}

export interface OwnedLockAttestation {
  readonly pid: number;
  readonly nonce: string;
}

const LOCK_OWNER = "meridian-insights";

function validLockNonce(nonce: string): boolean {
  return /^[A-Za-z0-9_-]{8,80}$/.test(nonce);
}

function processIsDead(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * Removes a lock only when every owner file is our stamped record for this
 * pid and nonce and that pid is dead. Age, an empty directory, a live pid,
 * or any unrecognized file leaves the lock untouched.
 */
export function recoverAbandonedOwnedLock(factsFilePath: string, attestation: OwnedLockAttestation): boolean {
  if (!Number.isInteger(attestation.pid) || attestation.pid <= 0 || !validLockNonce(attestation.nonce)) return false;
  if (!processIsDead(attestation.pid)) return false;
  const lockDir = `${factsFilePath}.lock`;
  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(lockDir);
  } catch {
    return false;
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return false;
  let names: string[];
  try {
    names = fs.readdirSync(lockDir);
  } catch {
    return false;
  }
  if (names.length === 0) return false;
  const owned: string[] = [];
  for (const name of names) {
    const full = path.join(lockDir, name);
    let fileStat: fs.Stats;
    let text: string;
    try {
      fileStat = fs.lstatSync(full);
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) return false;
      text = fs.readFileSync(full, "utf8");
    } catch {
      return false;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return false;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
    const record = parsed as Record<string, unknown>;
    if (record.v !== 1 || record.owner !== LOCK_OWNER) return false;
    if (record.pid !== attestation.pid || record.nonce !== attestation.nonce) return false;
    if (record.token !== name) return false;
    owned.push(full);
  }
  for (const full of owned) {
    try {
      fs.unlinkSync(full);
    } catch {
      return false;
    }
  }
  try {
    fs.rmdirSync(lockDir);
  } catch {
    return false;
  }
  return true;
}

/**
 * Cross-process lock via atomic directory creation. Unknown/orphan locks are never
 * reclaimed by age; callers time out and leave them untouched.
 */
class LockManager {
  private readonly lockFilePath: string;
  private readonly ownerStamp: OwnedLockAttestation | null;

  constructor(targetFilePath: string, ownerStamp: OwnedLockAttestation | null) {
    this.lockFilePath = `${targetFilePath}.lock`;
    this.ownerStamp = ownerStamp;
  }

  acquireSync(timeoutMs = DEFAULT_LOCK_TIMEOUT_MS): () => void {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_LOCK_TIMEOUT_MS) {
      throw new Error(`Lock timeout must be between 1 and ${MAX_LOCK_TIMEOUT_MS} milliseconds`);
    }
    // Monotonic clock: a wall-clock step backward must not extend the wait.
    const start = performance.now();
    const sleeper = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    let backoffMs = 10;

    while (performance.now() - start < timeoutMs) {
      const token = randomUUID();
      try {
        fs.mkdirSync(this.lockFilePath);
      } catch (error: unknown) {
        const code = (error as { code?: string }).code;
        if (code !== "EEXIST") throw error;

        const remainingMs = timeoutMs - (performance.now() - start);
        if (remainingMs > 0) {
          Atomics.wait(sleeper, 0, 0, Math.min(backoffMs, remainingMs));
          backoffMs = Math.min(backoffMs * 2, 100);
        }
        continue;
      }

      const ownerPath = path.join(this.lockFilePath, token);
      const ownerBody = this.ownerStamp
        ? JSON.stringify({
          v: 1,
          owner: LOCK_OWNER,
          pid: this.ownerStamp.pid,
          nonce: this.ownerStamp.nonce,
          token,
        })
        : token;
      try {
        fs.writeFileSync(ownerPath, ownerBody, { flag: "wx" });
      } catch (error) {
        try {
          fs.rmdirSync(this.lockFilePath);
        } catch {
          // Leave an uncertain lock in place; the next writer will fail closed.
        }
        throw error;
      }

      const acquiredOwner = fs.lstatSync(ownerPath);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          const before = fs.lstatSync(ownerPath);
          if (!before.isFile() || before.isSymbolicLink() || before.dev !== acquiredOwner.dev || before.ino !== acquiredOwner.ino
            || fs.readFileSync(ownerPath, "utf-8") !== ownerBody) return;
          const after = fs.lstatSync(ownerPath);
          if (before.dev !== after.dev || before.ino !== after.ino) return;
          fs.unlinkSync(ownerPath);
          try {
            fs.rmdirSync(this.lockFilePath);
          } catch {
            // Do not recursively remove a directory that may now belong to another writer.
          }
        } catch {
          // Missing, replaced, or unreadable ownership is not permission to unlink the lock.
        }
      };
    }

    throw new Error(`Timeout acquiring lock on ${this.lockFilePath}; existing lock was left untouched`);
  }
}

export interface FactsQueryOptions {
  readonly projectKey?: string;
  readonly seatId?: string;
  readonly sessionId?: string;
  readonly harness?: string;
  readonly since?: string;
  readonly until?: string;
  readonly limit?: number;
}

export interface FactsIndexStats {
  readonly totalEvents: number;
  readonly fileSizeBytes: number;
  readonly tornLines: number;
  readonly lastRecordedAt: string | null;
}

export interface FactsStoreOptions {
  readonly appDataDir?: string;
  readonly customFilePath?: string;
  readonly allowedRoot?: string;
  readonly maxFileSizeBytes?: number;
  /** Clock for segment naming and retention. */
  readonly now?: () => Date;
  /** Bounded writer lock wait (1..30000 ms); defaults to 5 s. Test seam, no widening. */
  readonly lockTimeoutMs?: number;
  /** Stamps locks this process owns so a later collect can recover only that dead pid and nonce. */
  readonly lockOwner?: OwnedLockAttestation;
}

interface Archive {
  readonly at: number;
  readonly min: number | null;
  readonly max: number | null;
  readonly count: number;
  readonly torn: number;
}

interface SegmentFile {
  readonly path: string;
  readonly stat: fs.BigIntStats;
  readonly archive?: Archive;
}

interface ParsedLine {
  readonly event?: UsageEvent;
  readonly torn?: true;
}

interface SegmentIndex {
  stat: fs.BigIntStats;
  offset: number;
  anchor: Buffer;
  tail: ParsedLine;
  readonly events: Map<string, UsageEvent>;
  torn: number;
  last: string | null;
  min: number | null;
  max: number | null;
}

function generation(stat: fs.BigIntStats): string {
  if (stat.ino === 0n) throw new Error("facts_generation_identity_unavailable");
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function sameFile(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function readBytes(fd: number, count: number, position: number): Buffer {
  const buffer = Buffer.alloc(count);
  for (let offset = 0; offset < count;) {
    const read = fs.readSync(fd, buffer, offset, count - offset, position + offset);
    if (!read) throw new Error("facts_generation_changed");
    offset += read;
  }
  return buffer;
}

function parseLine(bytes: Buffer): ParsedLine {
  const text = bytes.toString("utf8").trim();
  if (!text) return {};
  try {
    return { event: sanitizeUsageEvent(JSON.parse(text) as unknown) };
  } catch {
    return { torn: true };
  }
}

function indexLine(segment: SegmentIndex, line: ParsedLine): void {
  if (line.torn) segment.torn++;
  const event = line.event;
  if (!event) return;
  segment.last = event.recordedAt;
  if (segment.events.has(event.eventId)) return;
  segment.events.set(event.eventId, event);
  const instant = usageInstantMs(event.recordedAt);
  if (instant === null) return;
  segment.min = Math.min(segment.min ?? instant, instant);
  segment.max = Math.max(segment.max ?? instant, instant);
}

function segmentEvents(segment: SegmentIndex): Iterable<UsageEvent> {
  const tail = segment.tail.event;
  if (!tail || segment.events.has(tail.eventId)) return segment.events.values();
  return (function* () { yield* segment.events.values(); yield tail; })();
}

// A segment is sealed only by rename. Its name carries exact recorded-time
// bounds and counts so scoped reads and the status endpoint can skip its bytes.
const ARCHIVE_SUFFIX = /^segment-(\d{4}-\d{2}-\d{2}T\d{6}\.\d{3}Z)\.(none|-?\d+)\.(none|-?\d+)\.(\d+)\.(\d+)\.jsonl$/u;

function archiveFromSuffix(name: string): Archive | undefined {
  const match = ARCHIVE_SUFFIX.exec(name);
  if (!match) return undefined;
  const at = Date.parse(match[1]!.replace(/T(\d{2})(\d{2})(\d{2})/u, "T$1:$2:$3"));
  const min = match[2] === "none" ? null : Number(match[2]);
  const max = match[3] === "none" ? null : Number(match[3]);
  const count = Number(match[4]);
  const torn = Number(match[5]);
  if (![at, min ?? 0, max ?? 0, count, torn].every(Number.isSafeInteger)
      || (min === null) !== (max === null) || (min !== null && max !== null && min > max)) return undefined;
  return { at, min, max, count, torn };
}


/**
 * Append-only facts store with serialized writer and rebuildable bounded index.
 */
export class FactsStore {
  readonly filePath: string;
  private readonly lockManager: LockManager;
  private readonly maxFileSizeBytes: number;
  private readonly lockTimeoutMs: number;
  private readonly now: () => Date;
  private readonly segments = new Map<string, SegmentIndex>();

  constructor(options: FactsStoreOptions = {}) {
    const rootDir = options.allowedRoot
      ? path.resolve(options.allowedRoot)
      : path.resolve(defaultAppDataDir());

    let targetPath: string;
    if (options.customFilePath) {
      targetPath = assertPathUnderRoot(options.customFilePath, rootDir);
    } else {
      let baseDir = rootDir;
      if (options.appDataDir) {
        baseDir = assertPathUnderRoot(options.appDataDir, rootDir);
      }
      const insightsDir = path.join(baseDir, "insights");
      targetPath = assertPathUnderRoot(path.join(insightsDir, DEFAULT_FACTS_FILENAME), rootDir);
    }

    this.filePath = targetPath;
    this.now = options.now ?? (() => new Date());
    this.maxFileSizeBytes = options.maxFileSizeBytes ?? 64 * 1024 * 1024;
    if (!Number.isSafeInteger(this.maxFileSizeBytes) || this.maxFileSizeBytes < 1) {
      throw new Error("maxFileSizeBytes must be a positive safe integer");
    }
    const lockOwner = options.lockOwner ?? null;
    if (lockOwner && (!Number.isInteger(lockOwner.pid) || lockOwner.pid <= 0 || !validLockNonce(lockOwner.nonce))) {
      throw new Error("lock owner attestation is invalid");
    }
    this.lockManager = new LockManager(this.filePath, lockOwner);
    const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 1 || lockTimeoutMs > MAX_LOCK_TIMEOUT_MS) {
      throw new Error(`lockTimeoutMs must be between 1 and ${MAX_LOCK_TIMEOUT_MS}`);
    }
    this.lockTimeoutMs = lockTimeoutMs;
  }

  /** Holds the facts lock until the caller releases it. The worker uses this for crash fixtures. */
  holdOwnedLock(): () => void {
    return this.lockManager.acquireSync(this.lockTimeoutMs);
  }

  /** Non-reentrant: append owns its own section; checkpoint/publisher callers use this separately. */
  async withExclusiveStorageLock<T>(operation: () => T | Promise<T>): Promise<T> {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const release = this.lockManager.acquireSync(this.lockTimeoutMs);
    try { return await operation(); } finally { release(); }
  }

  private stat(file: string): fs.BigIntStats | null {
    try {
      const stat = fs.lstatSync(file, { bigint: true });
      if (!stat.isFile()) throw new Error("Facts storage path is not a regular file.");
      return stat;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private files(): SegmentFile[] {
    const dir = path.dirname(this.filePath);
    // The archive scanner must stay in the canonical directory selected at open.
    if (canonicalizePath(dir) !== dir) throw new Error("Facts storage directory changed.");
    const prefix = path.basename(this.filePath) + ".";
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const archives: (SegmentFile & { archive: Archive })[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith(prefix)) continue;
      const archive = archiveFromSuffix(entry.name.slice(prefix.length));
      if (!archive) continue;
      const file = path.join(dir, entry.name);
      const stat = this.stat(file);
      if (stat) archives.push({ path: file, stat, archive });
    }
    archives.sort((left, right) => right.archive.at - left.archive.at);
    const active = this.stat(this.filePath);
    return active ? [{ path: this.filePath, stat: active }, ...archives] : archives;
  }

  private forgetMissing(files: readonly SegmentFile[]): void {
    const present = new Set(files.map((file) => file.path));
    for (const file of this.segments.keys()) {
      if (!present.has(file)) this.segments.delete(file);
    }
  }

  private reuseRenamedIndex(files: readonly SegmentFile[]): void {
    const previous = this.segments.get(this.filePath);
    if (!previous) return;
    const renamed = files.find((file) => file.archive && sameFile(file.stat, previous.stat)
      && file.stat.size === previous.stat.size && file.stat.mtimeNs === previous.stat.mtimeNs);
    if (!renamed) return;
    previous.stat = renamed.stat;
    this.segments.delete(this.filePath);
    this.segments.set(renamed.path, previous);
  }

  private readSegment(file: SegmentFile): SegmentIndex {
    const cached = this.segments.get(file.path);
    if (cached && generation(cached.stat) === generation(file.stat)) return cached;
    let fd: number;
    try {
      fd = fs.openSync(file.path, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("facts_generation_changed");
      throw error;
    }
    try {
      if (generation(file.stat) !== generation(fs.fstatSync(fd, { bigint: true }))) {
        throw new Error("facts_generation_changed");
      }
      const size = Number(file.stat.size);
      const previousSize = cached ? Number(cached.stat.size) : 0;
      // Only a growing instance of the same active file can extend a cached index.
      // Re-read the last line if it lacked a newline, so a repair or torn write can finish it.
      const canExtend = !file.archive && cached && sameFile(cached.stat, file.stat) && size > previousSize
        && cached.anchor.equals(readBytes(fd, cached.anchor.length, previousSize - cached.anchor.length));
      const segment: SegmentIndex = canExtend ? cached : {
        stat: file.stat, offset: 0, anchor: Buffer.alloc(0), tail: {}, events: new Map(),
        torn: 0, last: null, min: null, max: null,
      };
      const lineParts: Buffer[] = [];
      for (let position = segment.offset; position < size;) {
        const chunk = readBytes(fd, Math.min(READ_CHUNK_BYTES, size - position), position);
        let start = 0;
        for (let end = chunk.indexOf(0x0a); end >= 0; end = chunk.indexOf(0x0a, start)) {
          lineParts.push(chunk.subarray(start, end));
          indexLine(segment, parseLine(lineParts.length === 1 ? lineParts[0]! : Buffer.concat(lineParts)));
          lineParts.length = 0;
          start = end + 1;
          segment.offset = position + start;
        }
        if (start < chunk.length) lineParts.push(chunk.subarray(start));
        position += chunk.length;
      }
      segment.tail = lineParts.length ? parseLine(Buffer.concat(lineParts)) : {};
      segment.anchor = readBytes(fd, Math.min(ANCHOR_BYTES, size), Math.max(0, size - ANCHOR_BYTES));
      if (generation(file.stat) !== generation(fs.fstatSync(fd, { bigint: true }))) {
        throw new Error("facts_generation_changed");
      }
      segment.stat = file.stat;
      this.segments.set(file.path, segment);
      return segment;
    } catch (error) {
      // A delta may have changed the cached maps before encountering a concurrent write.
      this.segments.delete(file.path);
      throw error;
    } finally {
      fs.closeSync(fd);
    }
  }

  private readSnapshot<T>(read: (files: readonly SegmentFile[]) => T): T {
    const stamp = (files: readonly SegmentFile[]) => JSON.stringify(files.map((file) => [file.path, generation(file.stat)]));
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const files = this.files();
        this.reuseRenamedIndex(files);
        const result = read(files);
        if (stamp(files) === stamp(this.files())) {
          this.forgetMissing(files);
          return result;
        }
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "facts_generation_changed") throw error;
      }
    }
    throw new Error("facts_generation_changed");
  }

  recoverAbandonedOwnedLock(attestation: OwnedLockAttestation): boolean {
    return recoverAbandonedOwnedLock(this.filePath, attestation);
  }

  private events(files: readonly SegmentFile[]): Map<string, UsageEvent> {
    const indexes = files.map((file) => this.readSegment(file));
    const events = new Map<string, UsageEvent>();
    // Read newest first, but retain the first physical occurrence of each ID.
    for (const index of indexes.reverse()) {
      for (const event of segmentEvents(index)) {
        if (!events.has(event.eventId)) events.set(event.eventId, event);
      }
    }
    return events;
  }

  /** Explicitly rebuild all retained segments, including malformed-line counts. */
  rebuildIndex(): FactsIndexStats {
    this.segments.clear();
    return this.readSnapshot((files) => {
      const events = this.events(files);
      return {
        totalEvents: events.size,
        fileSizeBytes: files.reduce((total, file) => total + Number(file.stat.size), 0),
        tornLines: files.reduce((total, file) => {
          const index = this.readSegment(file);
          return total + index.torn + Number(!!index.tail.torn);
        }, 0),
        lastRecordedAt: this.lastRecordedAt(files),
      };
    });
  }

  private prune(files: readonly SegmentFile[], now: number): SegmentFile[] {
    return files.filter((file) => {
      if (!file.archive || file.archive.at >= now - FACTS_RETENTION_MS || file.stat.nlink !== 1n) return true;
      const current = this.stat(file.path);
      if (current && generation(current) !== generation(file.stat)) throw new Error("facts_generation_changed");
      if (current) fs.unlinkSync(file.path);
      this.segments.delete(file.path);
      return false;
    });
  }

  private rotate(active: SegmentFile, files: readonly SegmentFile[], now: number): void {
    const index = this.readSegment(active);
    const tail = index.tail.event;
    const extra = tail && !index.events.has(tail.eventId) ? tail : undefined;
    const instant = extra ? usageInstantMs(extra.recordedAt) : null;
    const min = instant === null ? index.min : Math.min(index.min ?? instant, instant);
    const max = instant === null ? index.max : Math.max(index.max ?? instant, instant);
    const newest = files.find((file) => file.archive)?.archive?.at;
    const date = new Date(Math.max(now, newest === undefined ? now : newest + 1)).toISOString().replaceAll(":", "");
    const target = `${this.filePath}.segment-${date}.${min ?? "none"}.${max ?? "none"}.${index.events.size + Number(!!extra)}.${index.torn + Number(!!index.tail.torn)}.jsonl`;
    fs.renameSync(active.path, target);
    this.segments.delete(active.path);
    const stat = this.stat(target);
    if (stat && sameFile(stat, active.stat) && stat.size === active.stat.size && stat.mtimeNs === active.stat.mtimeNs) {
      index.stat = stat;
      this.segments.set(target, index);
    }
    // An interrupted rename leaves a complete archive; the next writer can start the active file.
    fs.writeFileSync(this.filePath, "", { flag: "wx" });
  }

  /** Appends sanitized events and deduplicates across retained segments under the writer lock. */
  appendEvents(events: readonly UsageEvent[]): { readonly appendedCount: number; readonly skippedCount: number } {
    const snapshots = snapshotEventBatch(events);
    if (!snapshots.length) return { appendedCount: 0, skippedCount: 0 };

    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const releaseLock = this.lockManager.acquireSync(this.lockTimeoutMs);
    try {
      const now = this.now().getTime();
      if (!Number.isFinite(now)) throw new Error("Invalid facts retention clock.");
      const files = this.prune(this.files(), now);
      this.reuseRenamedIndex(files);
      const active = files[0]?.archive ? undefined : files[0];
      const indexes = files.map((file) => this.readSegment(file));
      this.forgetMissing(files);

      const seen = new Set<string>();
      const pending = snapshots.filter((event) => {
        if (seen.has(event.eventId) || indexes.some((index) => index.events.has(event.eventId)
            || index.tail.event?.eventId === event.eventId)) return false;
        seen.add(event.eventId);
        return true;
      });
      let remainingSize = active ? Number(active.stat.size) : 0;
      let separator = active && indexes[0]!.offset < remainingSize ? "\n" : "";
      const lines = pending.length ? pending.map((event) => JSON.stringify(event)).join("\n") + "\n" : "";
      const bytes = Buffer.byteLength(lines);
      const limit = this.maxFileSizeBytes;
      if (active && remainingSize > 0 && (remainingSize > limit
          || (lines && remainingSize + separator.length + bytes > limit))) {
        this.rotate(active, files, now);
        remainingSize = 0;
        separator = "";
      }
      if (lines) {
        fs.appendFileSync(this.filePath, separator + lines, "utf8");
        if (remainingSize + separator.length + bytes > limit) {
          const stat = this.stat(this.filePath)!;
          this.rotate({ path: this.filePath, stat }, this.files(), now);
        }
      } else if (!active && files.length) {
        fs.writeFileSync(this.filePath, "", { flag: "wx" });
      }
      return { appendedCount: pending.length, skippedCount: snapshots.length - pending.length };
    } finally {
      releaseLock();
    }
  }

  /**
   * Read only segments whose recorded-time range can overlap the query.
   * Preserve chronological results and apply all filters before the limit.
   */
  query(options: FactsQueryOptions = {}): readonly UsageEvent[] {
    const since = options.since ? usageInstantMs(options.since) : null;
    const until = options.until ? usageInstantMs(options.until) : null;
    if ((options.since && since === null) || (options.until && until === null)) return [];
    return this.readSnapshot((files) => {
      const relevant = files.filter(({ archive }) => !archive || (
        (since === null || (archive.max !== null && archive.max >= since))
        && (until === null || (archive.min !== null && archive.min <= until))
      ));
      const results = [...this.events(relevant).values()].filter((event) => {
        if ((options.projectKey && event.projectKey !== options.projectKey)
            || (options.seatId && event.seatId !== options.seatId)
            || (options.sessionId && event.sessionId !== options.sessionId)
            || (options.harness && event.harness !== options.harness)) return false;
        if (since === null && until === null) return true;
        const instant = usageInstantMs(event.recordedAt);
        return instant !== null && (since === null || instant >= since) && (until === null || instant <= until);
      });
      results.sort((a, b) => compareUsageInstants(a.recordedAt, b.recordedAt));
      return options.limit && options.limit > 0 ? results.slice(0, options.limit) : results;
    });
  }

  getEvent(eventId: string): UsageEvent | undefined {
    return this.readSnapshot((files) => {
      for (const file of files) {
        const index = this.readSegment(file);
        const event = index.events.get(eventId) ?? (index.tail.event?.eventId === eventId ? index.tail.event : undefined);
        if (event) return event;
      }
      return undefined;
    });
  }

  private lastRecordedAt(files: readonly SegmentFile[]): string | null {
    for (const file of files) {
      if (file.archive?.count === 0) continue;
      const index = this.readSegment(file);
      const last = index.tail.event?.recordedAt ?? index.last;
      if (last !== null) return last;
    }
    return null;
  }

  getStats(): FactsIndexStats {
    return this.readSnapshot((files) => {
      let totalEvents = 0;
      let fileSizeBytes = 0;
      let tornLines = 0;
      for (const file of files) {
        fileSizeBytes += Number(file.stat.size);
        if (file.archive) {
          totalEvents += file.archive.count;
          tornLines += file.archive.torn;
          continue;
        }
        const index = this.readSegment(file);
        totalEvents += index.events.size + Number(!!index.tail.event && !index.events.has(index.tail.event.eventId));
        tornLines += index.torn + Number(!!index.tail.torn);
      }
      return { totalEvents, fileSizeBytes, tornLines, lastRecordedAt: this.lastRecordedAt(files) };
    });
  }
}
