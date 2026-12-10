import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

import type { CollectorSource } from "./collector-sources.js";
import { createAllCollectors, createCollector } from "./collectors/index.js";
import type {
  CollectorCheckpoint,
  CollectorResult,
  CollectorRunOptions,
  HarnessCollector,
  RegisteredSeatWorktree,
  UsageEvent,
} from "./collectors/types.js";
import { acceptUsageEventBatch, FactsStore, type OwnedLockAttestation } from "./facts.js";

/**
 * runAllCollectors shares one checkpoint and stops the batch on the first throw.
 * Each harness is collected on its own so a failure keeps the others' events
 * and each persisted checkpoint stays that harness's.
 */

const HARNESS_NAMES = new Set(["claude", "codex", "antigravity", "grok", "opencode", "muse"]);
const STATES = new Set(["ok", "partial", "unsupported", "failed"]);
const FIXED_REASONS = new Set([
  "time_limit",
  "timed-out",
  "event_limit",
  "collector_failed",
  "collector_errors",
  "append_failed",
  "checkpoint_failed",
  "unsupported",
  "partial",
  "no_local_token_telemetry",
  "only_configured_model_available",
  "no_per_turn_timestamps",
  "no_plaintext_token_logs",
  "only_file_mtime_available",
  "not_recorded_in_local_events",
  "not_broken_out_by_provider",
  "not_recorded_in_usage_record",
  "invalid_event",
  "source_unavailable",
  "discovery_limit",
  "byte_limit",
]);

const DEFAULT_TIME_LIMIT_MS = 20_000;
const MAX_TIME_LIMIT_MS = 120_000;
const DEFAULT_MAX_EVENTS = 1_024;
/** FactsStore rejects a batch larger than this. Bigger collector results are appended in slices. */
const FACTS_APPEND_BATCH = 1_024;
const MAX_CHECKPOINT_CHARS = 1_048_576;
const RENAME_ATTEMPTS = 4;
const RENAME_BACKOFF_MS = [5, 15, 30];

const inFlight = new Map<string, Promise<IngestReport>>();

export interface IngestHarnessReport {
  readonly harness: string;
  readonly state: "ok" | "partial" | "unsupported" | "failed";
  readonly reason: string | null;
  readonly appended: number;
  /** Events FactsStore rejected. A fixed reason, never the payload error text. */
  readonly skipped: number;
}

export interface IngestReport {
  readonly partial: boolean;
  readonly harnesses: readonly IngestHarnessReport[];
}

export interface IngestOptions {
  readonly factsStore: FactsStore;
  /** Defaults to the six production collectors. Tests pass fixture-bound instances. */
  readonly collectors?: readonly HarnessCollector[];
  /** Monotonic budget for the whole run. A collector still running when the budget ends is timed-out; its result is ignored. */
  readonly timeLimitMs?: number;
  /**
   * Once this many events have been returned, later collectors are not started.
   * Events a collector already returned are stored in full; they are not dropped to fit the cap.
   */
  readonly maxEvents?: number;
  /** Seat folders from the project registry. Collectors match cwd against these; callers do not supply paths. */
  readonly registeredWorktrees?: readonly RegisteredSeatWorktree[];
  /** Per-home sources. Omitted: one default source per collector, legacy checkpoint names. */
  readonly sources?: readonly CollectorSource[];
  /** Recover only this dead owned lock before appending. Unknown locks stay. */
  readonly recover?: OwnedLockAttestation;
  /** Test seam: runs immediately before a checkpoint rename. Production omits it. */
  readonly beforeCheckpointWrite?: () => void;
}

interface PendingHarness {
  readonly harness: string;
  readonly sourceKey: string;
  readonly attempted: boolean;
  state: IngestHarnessReport["state"];
  reason: string | null;
  readonly events: UsageEvent[];
  readonly checkpoint: CollectorCheckpoint | null;
}

function boundTime(value: number | undefined): number {
  if (value === undefined) return DEFAULT_TIME_LIMIT_MS;
  if (!Number.isFinite(value) || value < 1) return 1;
  return Math.min(Math.floor(value), MAX_TIME_LIMIT_MS);
}

function boundEvents(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_EVENTS;
  if (!Number.isSafeInteger(value) || value < 1) return 1;
  return Math.min(value, DEFAULT_MAX_EVENTS);
}

function fallbackReason(state: IngestHarnessReport["state"]): string | null {
  if (state === "ok") return null;
  if (state === "partial") return "partial";
  if (state === "unsupported") return "unsupported";
  return "collector_failed";
}

function fixedReason(state: IngestHarnessReport["state"], reason: string | null, skipped: number): string | null {
  if (state === "ok") return skipped > 0 ? "invalid_event" : null;
  if (reason !== null && FIXED_REASONS.has(reason)) return reason;
  return fallbackReason(state);
}

function boundSkipped(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return 0;
  return value;
}

export function publicIngestReport(report: IngestReport): IngestReport {
  const harnesses: IngestHarnessReport[] = [];
  for (const row of report.harnesses) {
    if (!HARNESS_NAMES.has(row.harness) || !STATES.has(row.state)) continue;
    const appended = Number.isSafeInteger(row.appended) && row.appended > 0 ? Math.min(row.appended, DEFAULT_MAX_EVENTS) : 0;
    const skipped = boundSkipped(row.skipped);
    harnesses.push({
      harness: row.harness,
      state: row.state,
      reason: fixedReason(row.state, row.reason, skipped),
      appended,
      skipped,
    });
    if (harnesses.length >= HARNESS_NAMES.size) break;
  }
  return {
    partial: report.partial === true || harnesses.some((row) => row.state === "partial"),
    harnesses,
  };
}

function isCheckpoint(value: unknown): value is CollectorCheckpoint {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const version = Reflect.get(value, "version");
  const files = Reflect.get(value, "files");
  return version === 1 && typeof files === "object" && files !== null && !Array.isArray(files);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isRetryableRename(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EPERM" || code === "EBUSY";
}

/** Writes a temp file, then renames it over the target. A failed rename leaves the old file in place. */
async function writeAtomic(filePath: string, contents: string): Promise<void> {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, contents, { encoding: "utf8" });
  let lastError: unknown;
  for (let attempt = 0; attempt < RENAME_ATTEMPTS; attempt += 1) {
    try {
      // Node renameSync replaces an existing file, including on Windows.
      fs.renameSync(tmp, filePath);
      return;
    } catch (error) {
      lastError = error;
      if (!isRetryableRename(error) || attempt === RENAME_ATTEMPTS - 1) break;
      await delay(RENAME_BACKOFF_MS[attempt] ?? 30);
    }
  }
  try {
    fs.rmSync(tmp, { force: true });
  } catch {
    // The previous checkpoint is unchanged either way.
  }
  throw lastError instanceof Error ? lastError : new Error("checkpoint_rename_failed");
}

async function writeNamedCheckpoint(dir: string, fileName: string, checkpoint: CollectorCheckpoint): Promise<void> {
  const payload = JSON.stringify(checkpoint);
  if (payload.length > MAX_CHECKPOINT_CHARS) {
    throw new Error("checkpoint_too_large");
  }
  await writeAtomic(path.join(dir, fileName), `${payload}\n`);
}

function unsupportedReason(result: CollectorResult): string {
  for (const entry of result.unsupported ?? []) {
    if (FIXED_REASONS.has(entry.reason)) return entry.reason;
  }
  return "unsupported";
}

type RacedCollect = { kind: "result"; result: CollectorResult } | { kind: "error" } | { kind: "timeout" };

/**
 * collector.collect() cannot be cancelled. A result that arrives after the
 * budget is ignored: it is not stored, checkpointed, or reported as ok.
 */
async function collectWithinBudget(
  collector: HarnessCollector,
  checkpoint: CollectorCheckpoint | undefined,
  budgetMs: number,
  registeredWorktrees: readonly RegisteredSeatWorktree[] | undefined,
): Promise<RacedCollect> {
  let pending: Promise<CollectorResult>;
  try {
    const collectOptions: CollectorRunOptions = {
      timeLimitMs: budgetMs,
      ...(checkpoint ? { checkpoint } : {}),
      ...(registeredWorktrees ? { registeredWorktrees } : {}),
    };
    pending = Promise.resolve(collector.collect(collectOptions));
  } catch {
    return { kind: "error" };
  }
  void pending.catch(() => undefined);
  const guarded: Promise<RacedCollect> = pending.then(
    (result) => ({ kind: "result", result }),
    () => ({ kind: "error" }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<RacedCollect>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "timeout" }), budgetMs);
  });
  try {
    return await Promise.race([guarded, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function appendInBatches(store: FactsStore, events: readonly UsageEvent[]): number {
  let appended = 0;
  for (let index = 0; index < events.length; index += FACTS_APPEND_BATCH) {
    appended += store.appendEvents(events.slice(index, index + FACTS_APPEND_BATCH)).appendedCount;
  }
  return appended;
}

function isInvalidFactsPayload(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("Invalid facts payload:");
}

/**
 * Splits a collector batch with the pure facts allowlist. Invalid events are
 * counted and left out. Nothing is written here.
 */
function partitionEvents(events: readonly UsageEvent[]): { valid: UsageEvent[]; skipped: number } {
  const valid: UsageEvent[] = [];
  let skipped = 0;
  if (events.length === 0) return { valid, skipped };

  const accept = (batch: readonly UsageEvent[]): boolean => {
    try {
      acceptUsageEventBatch(batch);
      return true;
    } catch (error) {
      if (isInvalidFactsPayload(error)) return false;
      throw error;
    }
  };
  const consider = (batch: UsageEvent[]): void => {
    if (batch.length === 0) return;
    if (accept(batch)) {
      valid.push(...batch);
      return;
    }
    if (batch.length === 1) {
      skipped += 1;
      return;
    }
    const mid = Math.ceil(batch.length / 2);
    consider(batch.slice(0, mid));
    consider(batch.slice(mid));
  };

  for (let index = 0; index < events.length; index += FACTS_APPEND_BATCH) {
    consider(events.slice(index, index + FACTS_APPEND_BATCH));
  }
  return { valid, skipped };
}

interface SourcePlan {
  readonly source: CollectorSource;
  readonly collector: HarnessCollector | null;
}

function sourceKey(source: CollectorSource): string {
  return `${source.harness}\u0000${source.sourceId}`;
}

function sourceFileName(source: CollectorSource): string {
  if (source.adoptLegacyCheckpoint) return `collector-checkpoint-${source.harness}.json`;
  const safe = source.sourceId.toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 64) || "source";
  return `collector-checkpoint-${source.harness}--${safe}.json`;
}

function loadSourceCheckpoint(dir: string, source: CollectorSource): CollectorCheckpoint | undefined {
  return loadCheckpointFile(path.join(dir, sourceFileName(source)));
}

function loadCheckpointFile(filePath: string): CollectorCheckpoint | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isCheckpoint(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function resolvePlan(options: IngestOptions): SourcePlan[] {
  if (options.sources) {
    const plans: SourcePlan[] = [];
    const legacyUsed = new Set<string>();
    for (const source of options.sources) {
      if (!HARNESS_NAMES.has(source.harness) || plans.length >= 32) continue;
      const adopt = source.adoptLegacyCheckpoint && !legacyUsed.has(source.harness);
      if (adopt) legacyUsed.add(source.harness);
      const normalized: CollectorSource = adopt === source.adoptLegacyCheckpoint
        ? source
        : { ...source, adoptLegacyCheckpoint: false };
      const collector = normalized.unavailable
        ? null
        : (normalized.harnessHome === undefined
          ? createCollector(normalized.harness)
          : createCollector(normalized.harness, normalized.harnessHome));
      plans.push({ source: normalized, collector });
    }
    return plans;
  }
  const collectors = (options.collectors ?? createAllCollectors()).filter((collector) => HARNESS_NAMES.has(collector.harness));
  return collectors.map((collector) => ({
    source: {
      harness: collector.harness,
      sourceId: `${collector.harness}:default`,
      adoptLegacyCheckpoint: true,
      unavailable: false,
    },
    collector,
  }));
}

function mergeHarness(harness: string, rows: readonly IngestHarnessReport[]): IngestHarnessReport {
  if (rows.length === 1) return rows[0]!;
  const rank: Record<IngestHarnessReport["state"], number> = { ok: 0, unsupported: 1, partial: 2, failed: 3 };
  let state: IngestHarnessReport["state"] = "ok";
  for (const row of rows) {
    if (rank[row.state] > rank[state]) state = row.state;
  }
  const appended = rows.reduce((sum, row) => sum + row.appended, 0);
  const skipped = rows.reduce((sum, row) => sum + row.skipped, 0);
  const reasons = rows.map((row) => row.reason).filter((reason): reason is string => reason !== null);
  let reason: string | null = null;
  if (state !== "ok") {
    reason = reasons.find((entry) => entry === "append_failed")
      ?? reasons.find((entry) => entry === "checkpoint_failed")
      ?? reasons.find((entry) => entry === "source_unavailable")
      ?? reasons[0]
      ?? fallbackReason(state);
  } else if (skipped > 0) {
    reason = "invalid_event";
  }
  return { harness, state, reason, appended, skipped };
}

function aggregateByHarness(rows: readonly IngestHarnessReport[]): IngestHarnessReport[] {
  const order = ["claude", "codex", "antigravity", "grok", "opencode", "muse"];
  const grouped = new Map<string, IngestHarnessReport[]>();
  for (const row of rows) {
    const list = grouped.get(row.harness) ?? [];
    list.push(row);
    grouped.set(row.harness, list);
  }
  const harnesses: IngestHarnessReport[] = [];
  for (const harness of order) {
    const list = grouped.get(harness);
    if (!list || list.length === 0) continue;
    harnesses.push(mergeHarness(harness, list));
  }
  return harnesses;
}

async function executeIngest(options: IngestOptions): Promise<IngestReport> {
  if (options.recover) options.factsStore.recoverAbandonedOwnedLock(options.recover);
  const plan = resolvePlan(options);
  const timeLimitMs = boundTime(options.timeLimitMs);
  const maxEvents = boundEvents(options.maxEvents);
  const checkpointDir = path.dirname(options.factsStore.filePath);
  // Scheduling rotates after every attempted source. Offsets stay on that source's file.
  const saved = new Map(plan.map((entry) => [sourceKey(entry.source), loadSourceCheckpoint(checkpointDir, entry.source)]));
  let sequence = 0;
  let nextSource: string | undefined;
  let nextHarness: string | undefined;
  for (const checkpoint of saved.values()) {
    const scheduling = checkpoint?.scheduling;
    if (scheduling && Number.isSafeInteger(scheduling.sequence) && scheduling.sequence > sequence
      && typeof scheduling.nextHarness === "string") {
      sequence = scheduling.sequence;
      nextHarness = scheduling.nextHarness;
      nextSource = typeof scheduling.nextSource === "string" ? scheduling.nextSource : undefined;
    }
  }
  const cursorIndex = nextSource
    ? plan.findIndex((entry) => entry.source.sourceId === nextSource)
    : plan.findIndex((entry) => entry.source.harness === nextHarness);
  const startIndex = Math.max(0, cursorIndex);
  const ordered = [...plan.slice(startIndex), ...plan.slice(0, startIndex)];
  const started = performance.now();
  const pending: PendingHarness[] = [];
  let room = maxEvents;
  let stopForEvents = false;

  for (const [index, entry] of ordered.entries()) {
    const harness = entry.source.harness;
    if (!HARNESS_NAMES.has(harness)) continue;
    if (entry.source.unavailable || !entry.collector) {
      pending.push({ harness, attempted: false, state: "partial", reason: "source_unavailable", events: [], checkpoint: null, sourceKey: sourceKey(entry.source) });
      continue;
    }

    if (performance.now() - started >= timeLimitMs) {
      pending.push({ harness, attempted: false, state: "partial", reason: "time_limit", events: [], checkpoint: null, sourceKey: sourceKey(entry.source) });
      continue;
    }
    if (stopForEvents) {
      pending.push({ harness, attempted: false, state: "partial", reason: "event_limit", events: [], checkpoint: null, sourceKey: sourceKey(entry.source) });
      continue;
    }

    const checkpoint = saved.get(sourceKey(entry.source));
    const remaining = timeLimitMs - (performance.now() - started);
    const raced = await collectWithinBudget(entry.collector, checkpoint, remaining / (ordered.length - index), options.registeredWorktrees);
    const overBudget = performance.now() - started >= timeLimitMs;
    if (raced.kind === "error" && !overBudget) {
      pending.push({ harness, attempted: true, state: "failed", reason: "collector_failed", events: [], checkpoint: null, sourceKey: sourceKey(entry.source) });
      continue;
    }
    if (raced.kind !== "result" || overBudget) {
      pending.push({ harness, attempted: true, state: "partial", reason: "timed-out", events: [], checkpoint: null, sourceKey: sourceKey(entry.source) });
      continue;
    }
    const result = raced.result;

    const events = Array.isArray(result.events) ? [...result.events] : [];
    const errors = Array.isArray(result.errors) ? result.errors : [];
    let state: PendingHarness["state"] = "ok";
    let reason: string | null = null;
    let keepCheckpoint = true;

    if (errors.length > 0) {
      state = "failed";
      reason = "collector_errors";
      keepCheckpoint = false;
    } else if (events.length === 0 && (result.unsupported?.length ?? 0) > 0) {
      state = "unsupported";
      reason = unsupportedReason(result);
    } else if (result.coverageReason) {
      state = "partial";
      reason = result.coverageReason;
    } else if (events.length > room) {
      state = "partial";
      reason = "event_limit";
    }

    if (events.length >= room) stopForEvents = true;
    room = Math.max(0, room - events.length);

    pending.push({
      harness,
      sourceKey: sourceKey(entry.source),
      attempted: true,
      state,
      reason,
      events,
      checkpoint: keepCheckpoint ? result.checkpoint : null,
    });
  }

  const harnesses: IngestHarnessReport[] = [];
  for (const row of pending) {
    let appended = 0;
    let skipped = 0;
    let validEvents: UsageEvent[] = [];
    let state = row.state;
    let reason = row.reason;
    let appendFailed = false;
    if (row.events.length > 0) {
      try {
        const split = partitionEvents(row.events);
        validEvents = split.valid;
        skipped = split.skipped;
        if (validEvents.length > 0) appended = appendInBatches(options.factsStore, validEvents);
      } catch {
        state = "failed";
        reason = "append_failed";
        appendFailed = true;
      }
    }
    if (row.attempted) {
      const commitInput = !appendFailed && row.checkpoint && (skipped === 0 || validEvents.length > 0);
      // Failed/invalid attempts retain all prior input state. Only their fair
      // scheduling position advances; no returned offsets are claimed committed.
      const checkpoint = commitInput ? row.checkpoint! : saved.get(row.sourceKey) ?? { version: 1 as const, files: {} };
      const source = plan.find((entry) => sourceKey(entry.source) === row.sourceKey)?.source;
      try {
        if (!source) throw new Error("checkpoint_failed");
        const position = Math.max(0, plan.findIndex((entry) => sourceKey(entry.source) === row.sourceKey));
        const next = plan[(position + 1) % plan.length]!.source;
        await options.factsStore.withExclusiveStorageLock(async () => {
          if (options.beforeCheckpointWrite) options.beforeCheckpointWrite();
          await writeNamedCheckpoint(checkpointDir, sourceFileName(source), {
            ...checkpoint,
            scheduling: { sequence: sequence + 1, nextHarness: next.harness, nextSource: next.sourceId },
          });
        });
        sequence++;
      } catch {
        state = "partial";
        reason = "checkpoint_failed";
      }
    }
    harnesses.push({ harness: row.harness, state, reason, appended, skipped });
  }

  const aggregated = aggregateByHarness(harnesses);
  return publicIngestReport({
    partial: aggregated.some((row) => row.state === "partial"),
    harnesses: aggregated,
  });
}

/** One collect for a facts file. A concurrent call joins the in-flight run. The hold ends when the run returns, even if a collector is still pending. */
export function ingestUsage(options: IngestOptions): Promise<IngestReport> {
  const key = options.factsStore.filePath;
  const existing = inFlight.get(key);
  if (existing) return existing;
  const run = executeIngest(options).finally(() => {
    if (inFlight.get(key) === run) inFlight.delete(key);
  });
  inFlight.set(key, run);
  return run;
}
