import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { FactsStore, acceptUsageEventBatch, type OwnedLockAttestation } from "./facts.js";

export const HISTORY_LIMITS = { facts: 64 * 1024 * 1024, registry: 1024 * 1024, manifest: 256 * 1024,
  checkpoints: 256, checkpoint: 4 * 1024 * 1024, checkpointTotal: 16 * 1024 * 1024, bindings: 4096 } as const;
const PROJECTION = "current-registry-project-path";
function fail(reason: string): never { throw new Error(reason); }
export const historyHash = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");
export interface ProjectionEntry { readonly folder: string; readonly projectKey: string; readonly seatId: null }
export interface RepairCounts { rows: number; changed: number; unchanged: number; invalid: number; blank: number;
  missingCwd: number; invalidCwd: number; unmapped: number; ambiguous: number; conflict: number; unknownProject: number; unknownSeat: number }
export interface RepairManifest {
  schema: 1; projection: typeof PROJECTION; toolHash: string; sourceHash: string; registryHash: string;
  checkpoints: Record<string, string>; candidateHash: string; counts: RepairCounts; validated: true;
}
export interface RepairInputs { root: string; source: string; registry: string; candidate: string; manifest: string }
export interface PublicationInputs extends RepairInputs { backup: string; publication: string; attempt: string;
  /** Fixture-only interruption seam. Omitted by CLI. */
  boundary?: (stage: "locked" | "staged" | "committed") => void | Promise<void>;
}
interface Publication { schema: 1; status: "prepared" | "committed" | "rolled-back"; repair: RepairManifest; backupHash: string }
interface Attempt { schema: 1; target: string; pid: number; nonce: string }

/** Explicit storage authority; reject link components and filesystem aliasing, including hardlinks. */
function safePath(root: string, target: string, existing: boolean): string {
  const base = path.resolve(root), full = path.resolve(target), relative = path.relative(base, full);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) fail("unsafe_destination");
  // Check every component, including authority ancestors (Windows junctions report as links).
  const parts: string[] = [];
  for (let current = full; ; current = path.dirname(current)) {
    parts.push(current);
    if (path.dirname(current) === current) break;
  }
  for (const component of parts.reverse()) {
    try {
      const stat = fs.lstatSync(component);
      if (stat.isSymbolicLink()) fail("unsafe_destination");
      if (component === full && !stat.isFile()) fail("unsafe_destination");
      if (component !== full && !stat.isDirectory()) fail("unsafe_destination");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (component !== full || existing) fail("missing_input");
    }
  }
  return full;
}
function distinct(root: string, inputs: readonly [string, boolean][]): void {
  const paths = new Set<string>(), identities = new Set<string>();
  for (const [input, existing] of inputs) {
    const full = safePath(root, input, existing), key = process.platform === "win32" ? full.toLowerCase() : full;
    if (paths.has(key)) fail("unsafe_destination");
    paths.add(key);
    if (fs.existsSync(full)) {
      const stat = fs.statSync(full, { bigint: true }), id = `${stat.dev}:${stat.ino}`;
      if (stat.nlink !== 1n || identities.has(id)) fail("unsafe_destination");
      identities.add(id);
    }
  }
}
function readBounded(root: string, input: string, limit: number): Buffer {
  const full = safePath(root, input, true), fd = fs.openSync(full, "r");
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size > BigInt(limit)) fail("size_limit");
    const bytes = Buffer.alloc(Number(before.size));
    let position = 0;
    while (position < bytes.length) {
      const count = fs.readSync(fd, bytes, position, bytes.length - position, position);
      if (!count) fail("input_changed");
      position += count;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) fail("input_changed");
    return bytes;
  } finally { fs.closeSync(fd); }
}
function json(bytes: Buffer): unknown { try { return JSON.parse(bytes.toString("utf8")); } catch { return fail("malformed_input"); } }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("malformed_input");
  return value as Record<string, unknown>;
}
function normalized(value: unknown): string | null {
  if (typeof value !== "string" || !value || value.includes("\0")) return null;
  const win = /^[a-z]:[\\/]/i.test(value) || value.startsWith("\\\\");
  const api = win ? path.win32 : path.posix;
  if (!api.isAbsolute(value)) return null;
  const absolute = api.normalize(value);
  const result = absolute === api.parse(absolute).root ? absolute : absolute.replace(/[\\/]+$/, "");
  return win || process.platform === "win32" || process.platform === "darwin" ? result.toLowerCase() : result;
}
/** Pinned flat project map, registry array, or {projects:[{key,folder,workers:[{folder}]}]}. Seat IDs are ignored. */
export function projectProjection(snapshot: unknown): ProjectionEntry[] {
  const flat: unknown[] = [];
  if (Array.isArray(snapshot) && snapshot.length > HISTORY_LIMITS.bindings) fail("size_limit");
  if (Array.isArray(snapshot) && snapshot.every((value) => object(value).projectKey !== undefined)) flat.push(...snapshot);
  else {
    const projects = Array.isArray(snapshot) ? snapshot : object(snapshot).projects;
    if (!Array.isArray(projects) || projects.length > HISTORY_LIMITS.bindings) fail("malformed_registry");
    for (const value of projects) {
      const project = object(value);
      flat.push({ folder: project.folder, projectKey: project.key });
      if (project.workers !== undefined) {
        if (!Array.isArray(project.workers) || project.workers.length > HISTORY_LIMITS.bindings) fail("malformed_registry");
        for (const worker of project.workers) flat.push({ folder: object(worker).folder, projectKey: project.key });
      }
    }
  }
  if (flat.length > HISTORY_LIMITS.bindings) fail("size_limit");
  return flat.map((value) => {
    const row = object(value), folder = normalized(row.folder);
    if (!folder || typeof row.projectKey !== "string" || !row.projectKey || row.projectKey.length > 256) fail("malformed_registry");
    return { folder, projectKey: row.projectKey, seatId: null };
  });
}
/** Work only on preserved facts. Unchanged/torn/blank bytes and delimiters are copied verbatim. */
export function repairHistoricalBytes(source: Buffer, projection: readonly ProjectionEntry[], mode = "project-only"):
  { candidate: Buffer; counts: RepairCounts } {
  if (mode !== "project-only") fail("seat_fill_unsupported");
  if (source.length > HISTORY_LIMITS.facts || projection.length > HISTORY_LIMITS.bindings) fail("size_limit");
  const counts: RepairCounts = { rows: 0, changed: 0, unchanged: 0, invalid: 0, blank: 0,
    missingCwd: 0, invalidCwd: 0, unmapped: 0, ambiguous: 0, conflict: 0, unknownProject: 0, unknownSeat: 0 };
  const chunks: Buffer[] = [];
  let start = 0, size = 0;
  while (start < source.length) {
    const newline = source.indexOf(10, start), end = newline < 0 ? source.length : newline + 1;
    const original = source.subarray(start, end);
    const bodyEnd = newline < 0 ? end : newline > start && source[newline - 1] === 13 ? newline - 1 : newline;
    const body = source.subarray(start, bodyEnd), delimiter = source.subarray(bodyEnd, end);
    let output = original;
    counts.rows++;
    if (counts.rows > 1_000_000) fail("size_limit");
    if (!body.toString("utf8").trim()) counts.blank++;
    else {
      let row: Record<string, unknown> | null = null;
      try {
        row = object(JSON.parse(body.toString("utf8")));
        // Validate via the accepted facts contract without serializing its sanitized copy.
        acceptUsageEventBatch([row]);
        if (!Buffer.from(body.toString("utf8")).equals(body)) row = null;
      } catch { row = null; }
      if (!row) counts.invalid++;
      else {
        const cwd = normalized(row.cwd);
        if (row.cwd === null || row.cwd === "") counts.missingCwd++;
        else if (!cwd) counts.invalidCwd++;
        else {
          const matches = projection.filter((entry) => cwd === entry.folder || cwd.startsWith(entry.folder.endsWith("/") || entry.folder.endsWith("\\") ? entry.folder : `${entry.folder}${/^[a-z]:|^\\\\/i.test(entry.folder) ? "\\" : "/"}`))
            .sort((a, b) => b.folder.length - a.folder.length);
          const best = matches[0];
          if (!best) counts.unmapped++;
          else if (matches.some((entry) => entry.folder.length === best.folder.length && entry.projectKey !== best.projectKey)) counts.ambiguous++;
          // A known seat without a matching known project is insufficient to validate a project fill.
          else if ((row.projectKey !== null && row.projectKey !== best.projectKey) || (row.projectKey === null && row.seatId !== null)) counts.conflict++;
          else if (row.projectKey === null) {
            output = Buffer.concat([Buffer.from(JSON.stringify({ ...row, projectKey: best.projectKey })), delimiter]);
            counts.changed++;
          }
        }
        if (row.projectKey === null && output === original) counts.unknownProject++;
        if (row.seatId === null) counts.unknownSeat++;
      }
    }
    if (output === original) counts.unchanged++;
    chunks.push(output); size += output.length;
    if (size > HISTORY_LIMITS.facts) fail("size_limit");
    start = end;
  }
  return { candidate: Buffer.concat(chunks, size), counts };
}
function checkpointHashes(root: string, source: string): Record<string, string> {
  const dir = path.dirname(safePath(root, source, true));
  // Bound the checkpoint inventory before reading payloads.
  const names: string[] = [];
  const handle = fs.opendirSync(dir);
  try {
    let entry: fs.Dirent | null;
    while ((entry = handle.readSync())) {
      if (!entry.name.startsWith("collector-checkpoint-")) continue;
      if (!/^collector-checkpoint-[a-z0-9_-]+\.json$/.test(entry.name)) fail("malformed_checkpoint_inventory");
      names.push(entry.name);
      if (names.length > HISTORY_LIMITS.checkpoints) fail("size_limit");
    }
  } finally { handle.closeSync(); }
  const result: Record<string, string> = {};
  let total = 0;
  for (const name of names.sort()) {
    const bytes = readBounded(root, path.join(dir, name), HISTORY_LIMITS.checkpoint);
    total += bytes.length;
    if (total > HISTORY_LIMITS.checkpointTotal) fail("size_limit");
    result[name] = historyHash(bytes);
  }
  return result;
}
function toolHash(): string {
  // Pins implementation bytes, whether invoked from TS source or a compiled scratch build.
  const own = fileURLToPath(import.meta.url);
  return historyHash(Buffer.concat([fs.readFileSync(own), ...["facts", "ingest", "history-repair-cli"].map((name) => fs.readFileSync(path.join(path.dirname(own), `${name}${path.extname(own)}`)))]));
}
function writeNew(root: string, file: string, bytes: Buffer): void {
  safePath(root, file, false);
  const fd = fs.openSync(file, "wx");
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function manifestBytes(value: unknown): Buffer {
  const bytes = Buffer.from(JSON.stringify(value) + "\n");
  if (bytes.length > HISTORY_LIMITS.manifest) fail("size_limit");
  return bytes;
}
function atomicWrite(root: string, target: string, bytes: Buffer): void {
  safePath(root, target, true);
  const stage = path.join(path.dirname(target), `.history-${randomUUID()}.tmp`);
  writeNew(root, stage, bytes);
  try { fs.renameSync(stage, target); } finally { if (fs.existsSync(stage)) fs.unlinkSync(stage); }
}
function prepareRepair(input: Pick<RepairInputs, "root" | "source" | "registry">, mode: string): { manifest: RepairManifest; candidate: Buffer } {
  distinct(input.root, [[input.source, true], [input.registry, true]]);
  const source = readBounded(input.root, input.source, HISTORY_LIMITS.facts);
  const registry = readBounded(input.root, input.registry, HISTORY_LIMITS.registry);
  const checkpoints = checkpointHashes(input.root, input.source);
  const repaired = repairHistoricalBytes(source, projectProjection(json(registry)), mode);
  const manifest: RepairManifest = { schema: 1, projection: PROJECTION, toolHash: toolHash(), sourceHash: historyHash(source),
    registryHash: historyHash(registry), checkpoints, candidateHash: historyHash(repaired.candidate), counts: repaired.counts, validated: true };
  return { manifest, candidate: repaired.candidate };
}
export function previewHistoricalRepair(input: Pick<RepairInputs, "root" | "source" | "registry">, mode = "project-only"): RepairManifest {
  return prepareRepair(input, mode).manifest;
}
export function dryRunHistoricalRepair(input: RepairInputs, mode = "project-only"): RepairManifest {
  distinct(input.root, [[input.source, true], [input.registry, true], [input.candidate, false], [input.manifest, false]]);
  const { manifest, candidate } = prepareRepair(input, mode);
  writeNew(input.root, input.candidate, candidate);
  writeNew(input.root, input.manifest, manifestBytes(manifest));
  return manifest;
}
function reviewed(input: RepairInputs): RepairManifest {
  const manifest = object(json(readBounded(input.root, input.manifest, HISTORY_LIMITS.manifest)));
  if (manifest.schema !== 1 || manifest.projection !== PROJECTION || manifest.validated !== true || manifest.toolHash !== toolHash()) fail("invalid_manifest");
  for (const field of ["sourceHash", "registryHash", "candidateHash"]) if (typeof manifest[field] !== "string" || !/^[a-f0-9]{64}$/.test(manifest[field] as string)) fail("invalid_manifest");
  object(manifest.checkpoints); object(manifest.counts);
  return manifest as unknown as RepairManifest;
}
function same(a: unknown, b: unknown): boolean { return JSON.stringify(a) === JSON.stringify(b); }
function publicationPaths(input: PublicationInputs): void {
  distinct(input.root, [[input.source, true], [input.registry, true], [input.candidate, true], [input.manifest, true],
    [input.backup, false], [input.publication, false], [input.attempt, false]]);
}
function newAttempt(input: PublicationInputs): FactsStore {
  const attempt: Attempt = { schema: 1, target: path.relative(path.resolve(input.root), path.resolve(input.source)), pid: process.pid, nonce: randomUUID() };
  writeNew(input.root, input.attempt, manifestBytes(attempt));
  return new FactsStore({ allowedRoot: input.root, customFilePath: input.source, lockOwner: attempt });
}
export async function publishHistoricalRepair(input: PublicationInputs): Promise<Publication> {
  publicationPaths(input);
  const store = newAttempt(input);
  return store.withExclusiveStorageLock(async () => {
    publicationPaths(input);
    const manifest = reviewed(input), source = readBounded(input.root, input.source, HISTORY_LIMITS.facts);
    const registry = readBounded(input.root, input.registry, HISTORY_LIMITS.registry);
    const candidate = readBounded(input.root, input.candidate, HISTORY_LIMITS.facts);
    if (historyHash(source) !== manifest.sourceHash || historyHash(registry) !== manifest.registryHash || historyHash(candidate) !== manifest.candidateHash
      || !same(checkpointHashes(input.root, input.source), manifest.checkpoints)) fail("stale_review");
    const repair = repairHistoricalBytes(source, projectProjection(json(registry)));
    if (!repair.candidate.equals(candidate) || !same(repair.counts, manifest.counts)) fail("preservation_failed");
    await input.boundary?.("locked");
    writeNew(input.root, input.backup, source);
    const publication: Publication = { schema: 1, status: "prepared", repair: manifest, backupHash: historyHash(source) };
    writeNew(input.root, input.publication, manifestBytes(publication));
    const stage = path.join(path.dirname(input.source), `.history-${randomUUID()}.tmp`);
    writeNew(input.root, stage, candidate);
    try {
      await input.boundary?.("staged");
      fs.renameSync(stage, input.source);
      await input.boundary?.("committed");
      publication.status = "committed";
      atomicWrite(input.root, input.publication, manifestBytes(publication));
      return publication;
    } finally { if (fs.existsSync(stage)) fs.unlinkSync(stage); }
  });
}
function readPublication(input: PublicationInputs): Publication {
  const publication = object(json(readBounded(input.root, input.publication, HISTORY_LIMITS.manifest)));
  const manifest = reviewed(input);
  if (publication.schema !== 1 || !["prepared", "committed", "rolled-back"].includes(publication.status as string)
    || !same(publication.repair, manifest) || publication.backupHash !== manifest.sourceHash) fail("invalid_publication");
  return publication as unknown as Publication;
}
/** Explicit known-attempt recovery; no age-based reclamation or automatic rollback. */
export function recoverHistoricalRepair(input: PublicationInputs): { state: "old" | "candidate" | "unknown"; lockRecovered: boolean } {
  publicationPaths(input);
  const attempt = object(json(readBounded(input.root, input.attempt, HISTORY_LIMITS.manifest)));
  if (attempt.schema !== 1 || attempt.target !== path.relative(path.resolve(input.root), path.resolve(input.source))
    || typeof attempt.pid !== "number" || typeof attempt.nonce !== "string") fail("invalid_attempt");
  const store = new FactsStore({ allowedRoot: input.root, customFilePath: input.source });
  const lockRecovered = store.recoverAbandonedOwnedLock(attempt as unknown as OwnedLockAttestation);
  const publication = readPublication(input);
  if (historyHash(readBounded(input.root, input.backup, HISTORY_LIMITS.facts)) !== publication.backupHash) fail("backup_changed");
  const active = historyHash(readBounded(input.root, input.source, HISTORY_LIMITS.facts));
  const state = active === publication.repair.sourceHash ? "old" : active === publication.repair.candidateHash ? "candidate" : "unknown";
  return { state, lockRecovered };
}
export async function rollbackHistoricalRepair(input: PublicationInputs): Promise<Publication> {
  publicationPaths(input);
  // Rollback requires a fresh explicit attempt destination; an interrupted publish's attempt is retained separately.
  const store = newAttempt(input);
  return store.withExclusiveStorageLock(() => {
    publicationPaths(input);
    const publication = readPublication(input), manifest = publication.repair;
    if (historyHash(readBounded(input.root, input.source, HISTORY_LIMITS.facts)) !== manifest.candidateHash
      || !same(checkpointHashes(input.root, input.source), manifest.checkpoints)
      || historyHash(readBounded(input.root, input.registry, HISTORY_LIMITS.registry)) !== manifest.registryHash
      || historyHash(readBounded(input.root, input.candidate, HISTORY_LIMITS.facts)) !== manifest.candidateHash) fail("rollback_progressed");
    const backup = readBounded(input.root, input.backup, HISTORY_LIMITS.facts);
    if (historyHash(backup) !== manifest.sourceHash) fail("backup_changed");
    const repaired = repairHistoricalBytes(backup, projectProjection(json(readBounded(input.root, input.registry, HISTORY_LIMITS.registry))));
    if (historyHash(repaired.candidate) !== manifest.candidateHash || !same(repaired.counts, manifest.counts)) fail("preservation_failed");
    atomicWrite(input.root, input.source, backup);
    publication.status = "rolled-back";
    atomicWrite(input.root, input.publication, manifestBytes(publication));
    return publication;
  });
}
