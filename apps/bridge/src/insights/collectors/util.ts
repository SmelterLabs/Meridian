import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  FileCheckpoint,
  CollectorRunOptions,
  DiscoveryCursor,
  CoverageReason,
  RegisteredSeatWorktree,
  SessionCumulativeCounter,
} from "./types.js";

/**
 * Creates a deterministic, stable UUID-formatted ID from an arbitrary input key.
 */
export function stableEventId(seed: string): string {
  const hash = crypto.createHash("sha256").update(seed).digest("hex");
  // Format as 8-4-4-4-12 UUID
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    hash.slice(12, 16),
    hash.slice(16, 20),
    hash.slice(20, 32),
  ].join("-");
}

/**
 * Matches a worktree folder path against registered seat worktrees.
 */
export function matchWorktree(
  cwd: string | null | undefined,
  worktrees: readonly RegisteredSeatWorktree[] | undefined
): { projectKey: string | null; seatId: string | null } {
  if (!cwd || !worktrees || worktrees.length === 0) {
    return { projectKey: null, seatId: null };
  }

  const normalizedCwd = comparablePath(path.resolve(cwd));
  let best: RegisteredSeatWorktree | undefined;
  let bestLength = -1;
  for (const w of worktrees) {
    const normalizedFolder = comparablePath(path.resolve(w.folder));
    if (!isSameOrUnder(normalizedCwd, normalizedFolder)) continue;
    if (normalizedFolder.length <= bestLength) continue;
    best = w;
    bestLength = normalizedFolder.length;
  }

  return best
    ? { projectKey: best.projectKey, seatId: best.seatId }
    : { projectKey: null, seatId: null };
}

/** Canonical absolute path; a missing tail is resolved against its nearest existing ancestor. */
export function canonicalizePath(target: string): string {
  const resolved = path.resolve(target);
  if (fs.existsSync(resolved)) return fs.realpathSync(resolved);
  let curr = path.dirname(resolved);
  while (!fs.existsSync(curr) && curr !== path.dirname(curr)) curr = path.dirname(curr);
  const realCurr = fs.existsSync(curr) ? fs.realpathSync(curr) : curr;
  return path.resolve(realCurr, path.relative(curr, resolved));
}

/**
 * Bind a collector root ONCE, at construction: canonicalized now so a later
 * symlink swap of the configured path cannot move the root under a live collector.
 */
export function bindCollectorHome(configured: string | undefined, fallback: string): string {
  return canonicalizePath(configured ?? fallback);
}

/** Path comparison folds case only where the filesystem does (Windows, macOS). */
const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";
function comparablePath(value: string): string {
  return CASE_INSENSITIVE_FS ? value.toLowerCase() : value;
}
function isSameOrUnder(child: string, root: string): boolean {
  const c = comparablePath(child);
  const base = comparablePath(root);
  return c === base || c.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
}

export function resolveAndValidateHarnessHome(
  harnessName: string,
  configuredHome: string | undefined,
  boundHome: string
): string {
  // The bound home arrives canonical from bindCollectorHome; re-canonicalizing a
  // now-swapped symlink would be the hole the binding exists to close.
  const boundRoot = path.resolve(boundHome);
  const canonicalBoundRoot = boundRoot;

  const targetHome = configuredHome ? path.resolve(configuredHome) : boundRoot;
  let canonicalTarget: string;
  if (fs.existsSync(targetHome)) {
    canonicalTarget = fs.realpathSync(targetHome);
  } else {
    let curr = path.dirname(targetHome);
    while (!fs.existsSync(curr) && curr !== path.dirname(curr)) {
      curr = path.dirname(curr);
    }
    const realCurr = fs.existsSync(curr) ? fs.realpathSync(curr) : curr;
    const rel = path.relative(curr, targetHome);
    canonicalTarget = path.resolve(realCurr, rel);
  }

  if (!isSameOrUnder(canonicalTarget, canonicalBoundRoot)) {
    throw new Error(
      `SecurityError: ${harnessName} harnessHome "${targetHome}" escapes bound home "${canonicalBoundRoot}"`
    );
  }

  return canonicalTarget;
}

export function validateDerivedScanDir(
  derivedDir: string,
  validatedHome: string
): string {
  const normHome = path.resolve(validatedHome);
  const canonicalHome = fs.existsSync(normHome) ? fs.realpathSync(normHome) : normHome;

  const normDerived = path.resolve(derivedDir);
  let canonicalDerived: string;
  if (fs.existsSync(normDerived)) {
    canonicalDerived = fs.realpathSync(normDerived);
  } else {
    let curr = path.dirname(normDerived);
    while (!fs.existsSync(curr) && curr !== path.dirname(curr)) {
      curr = path.dirname(curr);
    }
    const realCurr = fs.existsSync(curr) ? fs.realpathSync(curr) : curr;
    const rel = path.relative(curr, normDerived);
    canonicalDerived = path.resolve(realCurr, rel);
  }

  if (!isSameOrUnder(canonicalDerived, canonicalHome)) {
    throw new Error(
      `SecurityError: Derived scan directory "${derivedDir}" escapes harness home "${canonicalHome}"`
    );
  }

  return canonicalDerived;
}

/**
 * Computes a lightweight fingerprint for a file (header hash).
 */
export function computeFileFingerprint(filePath: string, sampleBytes = 256): string {
  try {
    const stat = fs.statSync(filePath);
    const lenToRead = Math.min(stat.size, sampleBytes);
    if (lenToRead === 0) return "0:empty";

    const fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(lenToRead);
    const bytesRead = fs.readSync(fd, buf, 0, lenToRead, 0);
    fs.closeSync(fd);

    const hash = crypto.createHash("sha256").update(buf.subarray(0, bytesRead)).digest("hex").slice(0, 16);
    return `${bytesRead}:${hash}`;
  } catch {
    return "unreadable";
  }
}

/**
 * Verifies if the file at filePath matches storedFingerprint.
 */
export function verifyFileFingerprint(filePath: string, storedFingerprint: string): boolean {
  if (!storedFingerprint || storedFingerprint === "unreadable") return false;
  if (storedFingerprint === "0:empty") {
    try {
      return fs.statSync(filePath).size === 0;
    } catch {
      return false;
    }
  }

  const parts = storedFingerprint.split(":");
  if (parts.length < 2) return false;
  const sampleLen = parseInt(parts[0]!, 10);
  const expectedHash = parts[1]!;
  if (isNaN(sampleLen) || sampleLen <= 0) return false;

  try {
    const stat = fs.statSync(filePath);
    if (stat.size < sampleLen) return false;

    const fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(sampleLen);
    const bytesRead = fs.readSync(fd, buf, 0, sampleLen, 0);
    fs.closeSync(fd);

    if (bytesRead !== sampleLen) return false;
    const actualHash = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);
    return actualHash === expectedHash;
  } catch {
    return false;
  }
}

export interface IncrementalReadResult {
  readonly lines: readonly { readonly line: string; readonly offset: number }[];
  readonly newCheckpoint: FileCheckpoint;
  readonly rotated: boolean;
  readonly bytesRead: number;
  readonly partial: boolean;
}

// Private symbol survives object spread but is never JSON serialized. Only unfinished raw bytes
// live here; persisted checkpoints hold the completed-line offset and safely reread after restart.
const pendingBytes = Symbol("collector pending bytes");
type MemoryCheckpoint = FileCheckpoint & { [pendingBytes]?: Buffer };
const MAX_PENDING_LINE_BYTES = 8 * 1024 * 1024;

function isPathContained(file: string, root: string): boolean {
  const relative = path.relative(root, file);
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep)
    && !path.isAbsolute(relative);
}

export function isContainedFile(file: string, root: string): boolean {
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile() && !stat.isSymbolicLink() && isPathContained(file, root)
      && isPathContained(fs.realpathSync(file), fs.realpathSync(root));
  } catch {
    return false;
  }
}

/** Bounded byte-oriented reader. Decode only complete lines, never partial UTF8 chunks. */
export function readIncrementalLines(
  filePath: string,
  existingCheckpoint?: FileCheckpoint,
  maxBytesToRead = 4 * 1024 * 1024,
  boundRoot?: string
): IncrementalReadResult {
  if (boundRoot && !isContainedFile(filePath, boundRoot)) {
    throw new Error("Telemetry file escapes bound scan directory or is not a regular file");
  }
  if (!fs.existsSync(filePath)) {
    return { lines: [], newCheckpoint: { offset: existingCheckpoint?.offset ?? 0,
      fingerprint: existingCheckpoint?.fingerprint ?? "", mtimeMs: 0 }, rotated: false, bytesRead: 0, partial: false };
  }
  const stat = fs.statSync(filePath);
  let rotated = !!existingCheckpoint && (stat.size < existingCheckpoint.offset
    || (!!existingCheckpoint.fingerprint && !verifyFileFingerprint(filePath, existingCheckpoint.fingerprint)));
  if (!rotated && existingCheckpoint?.offset === stat.size
    && !((existingCheckpoint as MemoryCheckpoint)[pendingBytes]?.length)) {
    return { lines: [], newCheckpoint: { ...existingCheckpoint, mtimeMs: stat.mtimeMs },
      rotated: false, bytesRead: 0, partial: false };
  }
  let startOffset = !rotated ? existingCheckpoint?.offset ?? 0 : 0;
  let carry = !rotated ? (existingCheckpoint as MemoryCheckpoint | undefined)?.[pendingBytes] ?? Buffer.alloc(0) : Buffer.alloc(0);
  if (stat.size < startOffset + carry.length) {
    rotated = true;
    startOffset = 0;
    carry = Buffer.alloc(0);
  }
  const readOffset = startOffset + carry.length;
  const budget = Number.isFinite(maxBytesToRead) ? Math.max(0, Math.min(4 * 1024 * 1024, Math.floor(maxBytesToRead))) : 0;
  const readLen = Math.min(Math.max(0, stat.size - readOffset), budget);
  const chunk = Buffer.alloc(readLen);
  let bytesRead = 0;
  if (readLen) {
    const fd = fs.openSync(filePath, "r");
    try { bytesRead = fs.readSync(fd, chunk, 0, readLen, readOffset); }
    finally { fs.closeSync(fd); }
  }
  const bytes = Buffer.concat([carry, chunk.subarray(0, bytesRead)]);
  const lines: { line: string; offset: number }[] = [];
  let cursor = 0;
  for (;;) {
    const newline = bytes.indexOf(10, cursor);
    if (newline < 0) break;
    if (newline - cursor > MAX_PENDING_LINE_BYTES) throw new Error("Telemetry record exceeds bounded line capacity");
    const line = bytes.subarray(cursor, newline).toString("utf8").trim();
    if (line) lines.push({ line, offset: startOffset + cursor });
    cursor = newline + 1;
  }
  const remainder = bytes.subarray(cursor);
  if (remainder.length > MAX_PENDING_LINE_BYTES) throw new Error("Telemetry record exceeds bounded line capacity");
  const newCheckpoint: MemoryCheckpoint = { offset: startOffset + cursor,
    fingerprint: computeFileFingerprint(filePath), mtimeMs: stat.mtimeMs };
  if (remainder.length) newCheckpoint[pendingBytes] = Buffer.from(remainder);
  return { lines, newCheckpoint, rotated, bytesRead, partial: newCheckpoint.offset < stat.size };
}

/**
 * Reconciles cumulative counters into delta turn usage.
 */
export function reconcileCumulativeToDelta(
  currentInput: number,
  currentOutput: number,
  previous?: SessionCumulativeCounter
): { deltaInput: number; deltaOutput: number; nextCounter: SessionCumulativeCounter } {
  if (!previous) {
    return {
      deltaInput: currentInput,
      deltaOutput: currentOutput,
      nextCounter: { input: currentInput, output: currentOutput },
    };
  }

  // Check if counter reset occurred (current < previous)
  let deltaInput = currentInput - previous.input;
  let deltaOutput = currentOutput - previous.output;

  if (deltaInput < 0) {
    deltaInput = currentInput;
  }
  if (deltaOutput < 0) {
    deltaOutput = currentOutput;
  }

  return {
    deltaInput,
    deltaOutput,
    nextCounter: { input: currentInput, output: currentOutput },
  };
}

/** Bounds are shared by discovery and reads; synchronous filesystem calls cannot be preempted. */
export function collectorBudget(options: CollectorRunOptions) {
  const bounded = (value: number | undefined, fallback: number, ceiling: number) =>
    value === undefined ? fallback : Number.isFinite(value) ? Math.max(0, Math.min(ceiling, Math.floor(value))) : 0;
  const now = performance.now();
  const time = bounded(options.timeLimitMs, 20_000, 120_000);
  return {
    maxFiles: bounded(options.maxFiles, 200, 200),
    perFile: bounded(options.maxBytesPerFile, 2 * 1024 * 1024, 4 * 1024 * 1024),
    bytes: bounded(options.maxBytesPerRun, 8 * 1024 * 1024, 8 * 1024 * 1024),
    // Leave half the cooperative budget for reading the discovered page.
    discoveryDeadline: now + time / 2,
    deadline: now + time,
  };
}

interface DiscoveredFile {
  readonly file: string;
  readonly cursor: DiscoveryCursor;
}

const DIRECTORY_INVENTORY_LIMIT = 256;
const TOTAL_INVENTORY_LIMIT = 2048;
const DISCOVERY_DEPTH_LIMIT = 256;

/**
 * A refresh streams at most a bounded inventory batch, then closes its handle.
 * The batch is retained even when its I/O crosses the cooperative deadline;
 * subsequent calls consume it without replaying a prefix. No hard syscall
 * deadline is promised. Entries beyond a ceiling have explicitly partial
 * coverage; we do not reopen and scan an unrestricted prefix to find them.
 */
export function discoverFiles(
  root: string,
  previous: DiscoveryCursor | undefined,
  eligible: (name: string) => boolean,
  maxFiles: number,
  deadline: number,
): { files: DiscoveredFile[]; cursor: DiscoveryCursor; coverageReason?: CoverageReason } {
  const validName = (name: unknown): name is string => typeof name === "string" && name.length > 0
    && name.length <= 255 && name !== "." && name !== ".." && path.basename(name) === name;
  type Frame = { directory: string; index: number; names?: readonly string[] };
  const stack: Frame[] = [];
  let limited = previous?.inventoryLimited === true;
  if (previous?.root === root && Array.isArray(previous.stack) && previous.stack.length) {
    if (previous.stack.length > DISCOVERY_DEPTH_LIMIT) limited = true;
    for (const raw of previous.stack.slice(0, DISCOVERY_DEPTH_LIMIT)) {
      if (!raw || typeof raw.directory !== "string"
        || (raw.directory !== root && !isPathContained(raw.directory, root))) { limited = true; continue; }
      const frame: Frame = { directory: raw.directory, index: 0 };
      if (raw.more === true) limited = true;
      if (raw.names !== undefined) {
        if (!Array.isArray(raw.names)) { limited = true; continue; }
        const indexValid = Number.isSafeInteger(raw.index) && raw.index >= 0 && raw.index <= raw.names.length;
        if (!indexValid || raw.names.length > DIRECTORY_INVENTORY_LIMIT) limited = true;
        // Reclaim consumed slots on load. Invalid indices cannot skip or seek
        // arbitrary input; preserve the bounded usable inventory from its start.
        const pending = raw.names.slice(indexValid ? raw.index : 0, (indexValid ? raw.index : 0) + DIRECTORY_INVENTORY_LIMIT);
        const names: string[] = pending.filter(validName);
        frame.names = names;
        if (names.length !== pending.length) limited = true;
      } else {
        if (Number.isSafeInteger(raw.index) && raw.index >= 0 && raw.index <= DIRECTORY_INVENTORY_LIMIT) frame.index = raw.index;
        else limited = true;
      }
      stack.push(frame);
    }
    // Oversized input is repaired explicitly, never accepted or silently reset.
    // Keep the active deepest inventory first, so bounded eligible names retain
    // usable progress; omitted ancestor tails remain explicitly uncovered.
    let room = TOTAL_INVENTORY_LIMIT;
    for (let at = stack.length - 1; at >= 0; at--) {
      const frame = stack[at]!;
      if (!frame.names) continue;
      if (frame.names.length > room) { limited = true; frame.names = frame.names.slice(0, room); }
      room -= frame.names.length;
    }
  } else if (previous && (!Array.isArray(previous.stack) || previous.stack.length)) limited = true;
  if (!stack.length) stack.push({ directory: root, index: 0 });
  // A completed cycle gets a fresh coverage assessment, including disappeared
  // directories or a tree that now fits the ceilings.
  if (previous?.root === root && Array.isArray(previous.stack) && previous.stack.length === 0) limited = false;
  const snapshot = (): DiscoveryCursor => ({ root, stack: stack.map((frame) => ({ ...frame })),
    ...(limited ? { inventoryLimited: true } : {}) });
  const files: DiscoveredFile[] = [];
  let entries = 0;
  let coverageReason: CoverageReason | undefined;
  while (stack.length) {
    if (performance.now() >= deadline) { coverageReason = "time_limit"; break; }
    if (files.length >= maxFiles || entries >= 2000) { coverageReason = "discovery_limit"; break; }
    const frame = stack[stack.length - 1]!;
    try {
      const stat = fs.lstatSync(frame.directory);
      const real = fs.realpathSync(frame.directory);
      if (!stat.isDirectory() || stat.isSymbolicLink() || (real !== root && !isPathContained(real, root))) {
        stack.pop(); continue;
      }
      if (frame.names === undefined) {
        const available = TOTAL_INVENTORY_LIMIT - stack.reduce((sum, item) => sum + (item.names?.length ?? 0), 0);
        if (available <= 0) {
          // Do not force an extra slot or stall on this frame indefinitely.
          // Pending ancestor inventories still make progress within the bound.
          limited = true;
          stack.pop();
          continue;
        }
        const ceiling = Math.min(DIRECTORY_INVENTORY_LIMIT, available);
        const names: string[] = [];
        const directory = fs.opendirSync(frame.directory, { bufferSize: Math.min(32, ceiling) });
        let exhausted = false;
        try {
          for (let read = 0; read < ceiling; read++) {
            const entry = directory.readSync();
            if (!entry) { exhausted = true; break; }
            names.push(entry.name);
          }
        } finally { directory.closeSync(); }
        // Hitting the ceiling is conservatively partial: no extra probe/read
        // past it, and no unrestricted continuation beyond the bounded batch.
        if (!exhausted) limited = true;
        frame.names = names.sort().slice(frame.index);
        frame.index = 0;
        if (performance.now() >= deadline) { coverageReason = "time_limit"; break; }
      }
      if (!frame.names.length) { stack.pop(); continue; }
      const name = frame.names[0]!;
      frame.names = frame.names.slice(1);
      entries++;
      const full = path.join(frame.directory, name);
      const entry = fs.lstatSync(full);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (stack.length >= DISCOVERY_DEPTH_LIMIT) { limited = true; continue; }
        stack.push({ directory: full, index: 0 });
      } else if (entry.isFile() && eligible(name) && isContainedFile(full, root)) {
        files.push({ file: full, cursor: snapshot() });
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      if (!fs.existsSync(frame.directory)) stack.pop();
    }
  }
  if ((stack.length || limited) && !coverageReason) coverageReason = performance.now() >= deadline ? "time_limit" : "discovery_limit";
  return { files, cursor: snapshot(), ...(coverageReason ? { coverageReason } : {}) };
}
