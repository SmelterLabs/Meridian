import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import type { RegisteredSeatWorktree, UsageEvent } from "./collectors/types.js";
import type { CollectorSource } from "./collector-sources.js";
import { FactsStore, type OwnedLockAttestation } from "./facts.js";
import { ingestUsage, type IngestReport } from "./ingest.js";
import { handleInsightsRoute, type InsightsIdentity, type InsightsWorkerRef } from "./routes.js";
import { loadPerformanceRecords } from "./store.js";
import {
  parseWorkerCommand,
  type WorkerCollectCommand,
  type WorkerCommand,
  type WorkerProjectRef,
  type WorkerQueryCommand,
  type WorkerSeatRef,
  MAX_IPC_LINE_CHARS,
} from "./worker-protocol.js";

const SEED_EVENT: UsageEvent = {
  eventId: "00000000-0000-4000-8000-000000000042",
  harness: "claude",
  sessionId: "sess-seed",
  turnId: "turn-seed",
  recordedAt: "2026-10-11T00:00:00.000Z",
  observedModel: "claude-test",
  requestedModel: null,
  cwd: null,
  projectKey: "meridian",
  seatId: "meridian-w8",
  tokens: { input: 40, output: 2, cacheRead: null, cacheWrite: null, reasoning: null, total: 42 },
  rawUnits: "tokens",
  sourceFile: "seed.jsonl",
  sourceOffset: 0,
};

const HARNESSES = new Set(["claude", "codex", "antigravity", "grok", "opencode", "muse"]);

function writeLine(value: unknown): void {
  const line = JSON.stringify(value);
  if (line.length > MAX_IPC_LINE_CHARS) {
    process.stdout.write(`${JSON.stringify({ op: "error", reason: "payload_too_large" })}\n`);
    return;
  }
  process.stdout.write(`${line}\n`);
}

function blockCpu(durationMs: number): void {
  const end = performance.now() + durationMs;
  while (performance.now() < end) {
    // Deliberate event-loop stall inside this child only.
  }
}

function nonceFromEnv(): string {
  const nonce = process.env.INSIGHTS_LOCK_NONCE ?? "";
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(nonce)) {
    throw new Error("missing lock nonce");
  }
  return nonce;
}

function storeFor(appDataDir: string, lockTimeoutMs: number, nonce: string): FactsStore {
  return new FactsStore({
    allowedRoot: appDataDir,
    appDataDir,
    lockTimeoutMs,
    lockOwner: { pid: process.pid, nonce },
  });
}

function boundedString(value: unknown, max: number): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > max) return null;
  return value;
}

function cleanSources(value: readonly CollectorSource[]): CollectorSource[] | null {
  const sources: CollectorSource[] = [];
  for (const source of value) {
    if (!source || typeof source !== "object") return null;
    const harness = boundedString(source.harness, 64);
    const sourceId = boundedString(source.sourceId, 64);
    if (!harness || !HARNESSES.has(harness) || !sourceId || !/^[a-z0-9:_-]+$/i.test(sourceId)) return null;
    if (typeof source.adoptLegacyCheckpoint !== "boolean" || typeof source.unavailable !== "boolean") return null;
    let harnessHome: string | undefined;
    if (source.harnessHome !== undefined) {
      if (typeof source.harnessHome !== "string" || !path.isAbsolute(source.harnessHome) || source.harnessHome.length > 4096) {
        return null;
      }
      harnessHome = source.harnessHome;
    }
    sources.push({
      harness,
      sourceId,
      adoptLegacyCheckpoint: source.adoptLegacyCheckpoint,
      unavailable: source.unavailable,
      ...(harnessHome !== undefined ? { harnessHome } : {}),
    });
  }
  return sources;
}

function cleanWorktrees(value: readonly RegisteredSeatWorktree[]): RegisteredSeatWorktree[] | null {
  const worktrees: RegisteredSeatWorktree[] = [];
  for (const row of value) {
    if (!row || typeof row !== "object") return null;
    const projectKey = boundedString(row.projectKey, 256);
    const seatId = boundedString(row.seatId, 128);
    const folder = boundedString(row.folder, 4096);
    const harness = boundedString(row.harness, 64);
    if (!projectKey || !seatId || !folder || !harness || !path.isAbsolute(folder)) return null;
    worktrees.push({ projectKey, seatId, folder, harness });
  }
  return worktrees;
}

function cleanProjects(value: readonly WorkerProjectRef[]): WorkerProjectRef[] | null {
  const projects: WorkerProjectRef[] = [];
  for (const row of value) {
    if (!row || typeof row !== "object") return null;
    const key = boundedString(row.key, 256);
    const folder = boundedString(row.folder, 4096);
    if (!key || !folder || !path.isAbsolute(folder)) return null;
    projects.push({ key, folder });
  }
  return projects;
}

function cleanWorkers(value: readonly WorkerSeatRef[]): InsightsWorkerRef[] | null {
  const workers: InsightsWorkerRef[] = [];
  for (const row of value) {
    if (!row || typeof row !== "object") return null;
    const projectKey = boundedString(row.projectKey, 256);
    const id = boundedString(row.id, 128);
    if (!projectKey || !id) return null;
    let number: number | null = null;
    if (row.number !== null && row.number !== undefined) {
      if (typeof row.number !== "number" || !Number.isSafeInteger(row.number) || row.number < 1 || row.number > 9999) {
        return null;
      }
      number = row.number;
    }
    workers.push({ projectKey, id, number });
  }
  return workers;
}

function cleanRecover(value: OwnedLockAttestation | null): OwnedLockAttestation | null {
  if (value === null || value === undefined) return null;
  if (typeof value.pid !== "number" || !Number.isInteger(value.pid) || value.pid <= 0) return null;
  if (typeof value.nonce !== "string" || !/^[A-Za-z0-9_-]{8,80}$/.test(value.nonce)) return null;
  return { pid: value.pid, nonce: value.nonce };
}

function appDataFromEnv(): string {
  const dir = process.env.INSIGHTS_APP_DATA ?? "";
  if (!path.isAbsolute(dir) || dir.length > 4096) throw new Error("missing app data");
  return dir;
}

function failedReport(reason: string): IngestReport {
  return {
    partial: true,
    harnesses: [{ harness: "claude", state: "partial", reason, appended: 0, skipped: 0 }],
  };
}

async function runCollect(command: WorkerCollectCommand, store: FactsStore): Promise<void> {
  const synthetic = command.synthetic;
  if (synthetic?.mode === "malformed-reply") {
    process.stdout.write("not-json\n");
    return;
  }
  if (synthetic?.mode === "late-result") {
    writeLine({
      op: "collect-result",
      id: command.id,
      generation: command.generation - 1,
      report: { partial: false, harnesses: [] },
    });
    process.exit(0);
  }
  if (synthetic?.mode === "block") {
    writeLine({ op: "working", id: command.id, generation: command.generation, pid: process.pid });
    blockCpu(synthetic.durationMs);
    writeLine({
      op: "collect-result",
      id: command.id,
      generation: command.generation,
      report: { partial: false, harnesses: [] },
    });
    return;
  }
  if (synthetic?.mode === "hold-lock") {
    store.holdOwnedLock();
    writeLine({ op: "lock-owned", id: command.id, generation: command.generation, pid: process.pid });
    blockCpu(120_000);
    return;
  }
  if (synthetic?.mode === "crash-during-append") {
    store.appendEvents([SEED_EVENT]);
    store.holdOwnedLock();
    process.exit(97);
  }
  if (synthetic?.mode === "crash-during-checkpoint") {
    store.appendEvents([SEED_EVENT]);
    store.holdOwnedLock();
    const dir = path.dirname(store.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.collector-checkpoint-claude.json.${process.pid}.tmp`);
    fs.writeFileSync(tmp, "{\"version\":1,\"files\":{}}\n", "utf8");
    writeLine({ op: "publishing", id: command.id, generation: command.generation, pid: process.pid });
    blockCpu(120_000);
    return;
  }
  if (synthetic?.mode === "seed") {
    try {
      if (command.recover) store.recoverAbandonedOwnedLock(command.recover);
      const appended = store.appendEvents([SEED_EVENT]).appendedCount;
      writeLine({
        op: "collect-result",
        id: command.id,
        generation: command.generation,
        report: {
          partial: false,
          harnesses: [{ harness: "claude", state: "ok", reason: null, appended, skipped: 0 }],
        },
      });
    } catch {
      writeLine({
        op: "collect-result",
        id: command.id,
        generation: command.generation,
        report: failedReport("append_failed"),
      });
    }
    return;
  }

  const sources = cleanSources(command.sources);
  const worktrees = cleanWorktrees(command.worktrees);
  if (!sources || !worktrees) {
    writeLine({
      op: "collect-result",
      id: command.id,
      generation: command.generation,
      report: failedReport("collector_failed"),
    });
    return;
  }
  writeLine({ op: "working", id: command.id, generation: command.generation, pid: process.pid });
  const report = await ingestUsage({
    factsStore: store,
    sources,
    registeredWorktrees: worktrees,
    timeLimitMs: command.deadlineMs,
    ...(command.recover ? { recover: command.recover } : {}),
  });
  writeLine({ op: "collect-result", id: command.id, generation: command.generation, report });
}

function runQuery(command: WorkerQueryCommand, store: FactsStore, appDataDir: string): void {
  const projects = cleanProjects(command.projects);
  const workers = cleanWorkers(command.workers);
  if (!projects || !workers || !Number.isFinite(Date.parse(command.now))) {
    writeLine({ op: "query-result", id: command.id, generation: command.generation, status: 500, body: { error: "Insights query failed.", code: "usage_query_failed" } });
    return;
  }
  const identity: InsightsIdentity | undefined = workers.length > 0 ? { workers } : undefined;
  const folders = new Map(projects.map((project) => [project.key, project.folder]));
  const result = handleInsightsRoute(command.path, command.search, {
    clock: () => new Date(command.now),
    currentProjectKey: command.currentProjectKey,
    registeredProjectKeys: projects.map((project) => project.key),
    loadScores: (projectKey: string) => {
      const folder = folders.get(projectKey);
      if (!folder) {
        return { resolvedRecords: [], malformedRows: [], conflicts: [], errors: [`Project ${projectKey} not found in registry`] };
      }
      try {
        const loaded = loadPerformanceRecords(folder, { projectRoot: folder });
        return {
          resolvedRecords: loaded.resolvedRecords,
          malformedRows: loaded.malformedRows,
          conflicts: loaded.conflicts,
          errors: loaded.errors,
        };
      } catch (error) {
        return {
          resolvedRecords: [],
          malformedRows: [],
          conflicts: [],
          errors: [error instanceof Error ? error.message : "score store failed"],
        };
      }
    },
    facts: store,
    ...(identity ? { identity } : {}),
  });
  writeLine({
    op: "query-result",
    id: command.id,
    generation: command.generation,
    status: result.status,
    body: result.body,
  });
}

function main(): void {
  const nonce = nonceFromEnv();
  const appDataDir = appDataFromEnv();
  let store: FactsStore | null = null;
  const storeWith = (lockTimeoutMs: number): FactsStore => {
    if (!store) store = storeFor(appDataDir, lockTimeoutMs, nonce);
    return store;
  };
  writeLine({ op: "ready", pid: process.pid, nonce });

  let buffer = "";
  const lines: string[] = [];
  let pumping = false;
  const pump = (): void => {
    if (pumping) return;
    pumping = true;
    const step = (): void => {
      const line = lines.shift();
      if (line === undefined) {
        pumping = false;
        return;
      }
      const command: WorkerCommand | null = parseWorkerCommand(line);
      if (!command) {
        writeLine({ op: "error", reason: "malformed_command" });
        step();
        return;
      }
      if (command.op === "shutdown") {
        writeLine({ op: "ack-cancel", id: command.id, generation: command.generation });
        process.exit(0);
      }
      if (command.op === "query") {
        try {
          runQuery(command, storeWith(command.lockTimeoutMs), appDataDir);
        } catch {
          writeLine({ op: "query-result", id: command.id, generation: command.generation, status: 500, body: { error: "Insights query failed.", code: "usage_query_failed" } });
        }
        step();
        return;
      }
      if (command.op !== "collect") {
        writeLine({ op: "error", reason: "malformed_command" });
        step();
        return;
      }
      void runCollect(command, storeWith(command.lockTimeoutMs)).then(() => step()).catch(() => {
        writeLine({
          op: "collect-result",
          id: command.id,
          generation: command.generation,
          report: failedReport("collector_failed"),
        });
        step();
      });
    };
    step();
  };

  process.stdin.on("data", (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (buffer.length > MAX_IPC_LINE_CHARS) {
      writeLine({ op: "error", reason: "payload_too_large" });
      process.exit(1);
    }
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      lines.push(buffer.slice(0, newline).replace(/\r$/, ""));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
    pump();
  });
}

const entryPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(entryPath)) {
  try {
    main();
  } catch {
    writeLine({ op: "error", reason: "worker_failed" });
    process.exit(1);
  }
}
