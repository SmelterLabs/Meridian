import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import type { CollectorSource } from "./collector-sources.js";
import type { RegisteredSeatWorktree } from "./collectors/types.js";
import type { OwnedLockAttestation } from "./facts.js";
import type { IngestReport } from "./ingest.js";
import {
  boundedIngestReport,
  MAX_IPC_LINE_CHARS,
  type InsightsSynthetic,
  type WorkerProjectRef,
  type WorkerSeatRef,
} from "./worker-protocol.js";

export interface InsightsWorkerHostOptions {
  readonly appDataDir: string;
  readonly entryPath?: string;
  readonly cwd?: string;
  readonly timeLimitMs?: number;
  readonly lockTimeoutMs?: number;
  readonly synthetic?: InsightsSynthetic | null;
}

export interface WorkerCollectInput {
  readonly sources: readonly CollectorSource[];
  readonly worktrees: readonly RegisteredSeatWorktree[];
  readonly synthetic?: InsightsSynthetic | null;
}

export interface WorkerQueryInput {
  readonly path: string;
  readonly search: string;
  readonly now: string;
  readonly currentProjectKey: string;
  readonly projects: readonly WorkerProjectRef[];
  readonly workers: readonly WorkerSeatRef[];
}

export interface WorkerQueryAnswer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

const QUERY_BUDGET_MS = 10_000;
const BUSY_BODY = { error: "Insights are busy.", code: "usage_query_busy" } as const;
const QUERY_FAILED_BODY = { error: "Insights query failed.", code: "usage_query_failed" } as const;

function boundBudget(value: number | undefined): number {
  if (value === undefined) return 20_000;
  if (!Number.isFinite(value) || value < 1) return 1;
  return Math.min(Math.floor(value), 120_000);
}

function incompleteReport(): IngestReport {
  return {
    partial: true,
    harnesses: ["claude", "codex", "antigravity", "grok", "opencode", "muse"].map((harness) => ({
      harness,
      state: "partial" as const,
      reason: "timed-out",
      appended: 0,
      skipped: 0,
    })),
  };
}

function tsxCli(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "node_modules", "tsx", "dist", "cli.mjs");
}

function launchArgs(explicit: string | undefined): string[] {
  if (explicit) return explicit.endsWith(".ts") ? [tsxCli(), explicit] : [explicit];
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const compiled = path.join(dir, "worker-entry.js");
  if (fs.existsSync(compiled)) return [compiled];
  return [tsxCli(), path.join(dir, "worker-entry.ts")];
}

function childEnv(nonce: string, appDataDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    INSIGHTS_WORKER: "1",
    INSIGHTS_LOCK_NONCE: nonce,
    INSIGHTS_APP_DATA: appDataDir,
  };
  for (const key of ["SystemRoot", "WINDIR", "PATHEXT", "TEMP", "TMP", "TMPDIR"]) {
    const value = process.env[key];
    if (typeof value === "string" && value.length > 0) env[key] = value;
  }
  return env;
}

function waitExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/**
 * One Insights child. The parent records a monotonic deadline before the command
 * is written and does not append facts or rebuild the facts index itself.
 */
export class InsightsWorkerHost {
  private readonly budgetMs: number;
  private readonly lockTimeoutMs: number;
  private child: ChildProcessWithoutNullStreams | null = null;
  private generation = 0;
  private nonce = "";
  private pidValue: number | null = null;
  private phaseValue = "idle";
  private admissionCount = 0;
  private sequence = 0;
  private flight: Promise<IngestReport> | null = null;
  private recover: OwnedLockAttestation | null = null;
  private stdoutBuffer = "";
  private starting: Promise<void> | null = null;
  private startupHook: { child: ChildProcessWithoutNullStreams; ready: () => void; fail: () => void } | null = null;
  private activeCollectId: string | null = null;
  private finishCollect: ((report: IngestReport) => void) | null = null;
  private readonly queryWaiters = new Map<string, (answer: WorkerQueryAnswer) => void>();
  private killing: Promise<void> | null = null;
  /** Kill attempted but exit not yet observed. Admission stays closed until it dies. */
  private condemned: ChildProcessWithoutNullStreams | null = null;
  private closed = false;
  private shutdownPromise: Promise<void> | null = null;

  constructor(private readonly options: InsightsWorkerHostOptions) {
    if (!path.isAbsolute(options.appDataDir)) throw new Error("app data dir must be absolute");
    this.budgetMs = boundBudget(options.timeLimitMs);
    const lockTimeoutMs = options.lockTimeoutMs ?? 5_000;
    if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 1 || lockTimeoutMs > 30_000) {
      throw new Error("lock timeout is invalid");
    }
    this.lockTimeoutMs = lockTimeoutMs;
  }

  pid(): number | null {
    return this.pidValue;
  }

  phase(): string {
    return this.phaseValue;
  }

  admissions(): number {
    return this.admissionCount;
  }

  collect(input: WorkerCollectInput): Promise<IngestReport> {
    if (this.closed) return Promise.resolve(incompleteReport());
    if (this.flight) return this.flight;
    const started = performance.now();
    this.admissionCount += 1;
    const run = this.executeCollect(input, started).finally(() => {
      if (this.flight === run) this.flight = null;
    });
    this.flight = run;
    return run;
  }

  query(input: WorkerQueryInput): Promise<WorkerQueryAnswer> {
    if (this.closed || this.condemnedAlive() || this.flight || this.queryWaiters.size >= 4) {
      return Promise.resolve({ status: 503, body: BUSY_BODY });
    }
    const started = performance.now();
    return this.executeQuery(input, started);
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.closed = true;
    const hook = this.startupHook;
    this.startupHook = null;
    hook?.fail();
    for (const waiter of [...this.queryWaiters.values()]) waiter({ status: 500, body: QUERY_FAILED_BODY });
    this.queryWaiters.clear();
    this.shutdownPromise = this.terminate().finally(() => {
      const finish = this.finishCollect;
      this.finishCollect = null;
      this.activeCollectId = null;
      finish?.(incompleteReport());
    });
    return this.shutdownPromise;
  }

  private condemnedAlive(): boolean {
    return this.condemned !== null && this.condemned.exitCode === null && this.condemned.signalCode === null;
  }

  private async terminate(): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      if (!this.condemnedAlive()) {
        this.child = null;
        this.pidValue = null;
        this.phaseValue = "idle";
      }
      return;
    }
    try {
      this.send({ op: "shutdown", id: "stop", generation: this.generation });
    } catch {
      // The child is already gone.
    }
    const exited = await waitExit(child, 500);
    if (!exited) {
      await this.killChild();
    }
    if (!this.condemnedAlive() && (!this.child || this.child.exitCode !== null || this.child.signalCode !== null)) {
      this.phaseValue = "idle";
    }
  }

  private async executeCollect(input: WorkerCollectInput, started: number): Promise<IngestReport> {
    const deadlineAt = started + this.budgetMs;
    this.phaseValue = "starting";
    try {
      try {
        await this.ensureChild(deadlineAt);
      } catch {
        return incompleteReport();
      }
      if (performance.now() >= deadlineAt) {
        await this.killChild();
        return incompleteReport();
      }
      const synthetic = input.synthetic === undefined ? (this.options.synthetic ?? null) : input.synthetic;
      const recover = this.recover;
      const id = `c${this.sequence += 1}`;
      const report = await this.roundTrip(id, {
        op: "collect",
        id,
        generation: this.generation,
        deadlineMs: this.budgetMs,
        sources: input.sources,
        worktrees: input.worktrees,
        recover,
        synthetic,
        lockTimeoutMs: this.lockTimeoutMs,
      }, deadlineAt);
      if (report.partial !== true || !report.harnesses.some((row) => row.reason === "timed-out")) {
        this.recover = null;
      }
      return report;
    } finally {
      if (!this.condemnedAlive() && !this.closed) this.phaseValue = "idle";
    }
  }

  private executeQuery(input: WorkerQueryInput, started: number): Promise<WorkerQueryAnswer> {
    const deadlineAt = started + QUERY_BUDGET_MS;
    const id = `q${this.sequence += 1}`;
    return new Promise((resolve) => {
      let done = false;
      const finish = (answer: WorkerQueryAnswer): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.queryWaiters.delete(id);
        resolve(answer);
      };
      // Reserve admission before waiting for startup so concurrent cold
      // queries are bounded by the same waiter cap as warm queries.
      this.queryWaiters.set(id, finish);
      const remaining = Math.max(1, deadlineAt - performance.now());
      const timer = setTimeout(() => {
        void this.killChild().then(() => finish({ status: 500, body: QUERY_FAILED_BODY }));
      }, remaining);
      void this.ensureChild(deadlineAt).then(
        () => {
          if (done) return;
          try {
            this.send({
              op: "query",
              id,
              generation: this.generation,
              path: input.path,
              search: input.search,
              now: input.now,
              currentProjectKey: input.currentProjectKey,
              projects: input.projects,
              workers: input.workers,
              lockTimeoutMs: this.lockTimeoutMs,
            });
          } catch {
            void this.killChild().then(() => finish({ status: 500, body: QUERY_FAILED_BODY }));
          }
        },
        () => {
          void this.killChild().then(() => finish({ status: 500, body: QUERY_FAILED_BODY }));
        },
      );
    });
  }

  private roundTrip(id: string, command: unknown, deadlineAt: number): Promise<IngestReport> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (report: IngestReport): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (this.finishCollect === finish) this.finishCollect = null;
        if (this.activeCollectId === id) this.activeCollectId = null;
        resolve(report);
      };
      this.finishCollect = finish;
      this.activeCollectId = id;
      const remaining = Math.max(1, deadlineAt - performance.now());
      const timer = setTimeout(() => {
        void this.killChild().then(() => finish(incompleteReport()));
      }, remaining);
      try {
        this.send(command);
      } catch {
        void this.killChild().then(() => finish(incompleteReport()));
      }
    });
  }

  private ensureChild(deadlineAt: number): Promise<void> {
    if (this.closed) return Promise.reject(new Error("worker_closed"));
    if (this.condemnedAlive()) return Promise.reject(new Error("worker_terminating"));
    if (this.child && this.child.exitCode === null && this.pidValue !== null) return Promise.resolve();
    if (this.starting) return this.starting;
    this.spawn();
    const child = this.child;
    if (!child) return Promise.reject(new Error("worker_spawn_failed"));
    const run = new Promise<void>((resolve, reject) => {
      const remaining = Math.max(1, deadlineAt - performance.now());
      const timer = setTimeout(() => {
        cleanup();
        void this.killChild().then(() => reject(new Error("ready_timeout")));
      }, remaining);
      const cleanup = (): void => {
        clearTimeout(timer);
        if (this.startupHook?.child === child) this.startupHook = null;
      };
      this.startupHook = {
        child,
        ready: () => {
          cleanup();
          resolve();
        },
        fail: () => {
          cleanup();
          reject(new Error("worker_exit_during_startup"));
        },
      };
    });
    this.starting = run;
    const clear = (): void => {
      if (this.starting === run) this.starting = null;
    };
    run.then(clear, clear);
    return run;
  }

  private spawn(): void {
    this.generation += 1;
    this.nonce = randomUUID();
    this.pidValue = null;
    this.stdoutBuffer = "";
    const args = launchArgs(this.options.entryPath);
    const cwd = this.options.cwd ?? path.dirname(args[args.length - 1] ?? process.execPath);
    const child = spawn(process.execPath, args, {
      cwd,
      env: childEnv(this.nonce, this.options.appDataDir),
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    }) as unknown as ChildProcessWithoutNullStreams;
    this.child = child;
    child.stdin.on("error", () => {
      // A failed write only means the child is dying; the exit handler owns that state.
    });
    child.stdout.on("data", (chunk: Buffer) => this.onStdout(chunk.toString("utf8")));
    child.once("exit", () => {
      const hook = this.startupHook;
      if (hook && hook.child === child) {
        this.startupHook = null;
        hook.fail();
      }
      if (this.condemned === child) {
        // Observed death of a kill-attempted child: admission frees now, and only now.
        this.condemned = null;
        this.phaseValue = "idle";
      }
      if (this.child !== child) return;
      const pid = this.pidValue;
      const nonce = this.nonce;
      this.child = null;
      this.pidValue = null;
      this.generation += 1;
      if (pid !== null && nonce) this.recover = { pid, nonce };
      const finish = this.finishCollect;
      this.finishCollect = null;
      finish?.(incompleteReport());
      for (const waiter of this.queryWaiters.values()) waiter({ status: 500, body: QUERY_FAILED_BODY });
      this.queryWaiters.clear();
    });
    child.once("error", () => {
      if (this.child === child) child.kill();
    });
  }

  private abandon(): void {
    void this.killChild().then(() => {
      const finish = this.finishCollect;
      this.finishCollect = null;
      finish?.(incompleteReport());
      for (const waiter of [...this.queryWaiters.values()]) waiter({ status: 500, body: QUERY_FAILED_BODY });
      this.queryWaiters.clear();
    });
  }

  private onStdout(text: string): void {
    this.stdoutBuffer += text;
    if (this.stdoutBuffer.length > MAX_IPC_LINE_CHARS) {
      this.stdoutBuffer = "";
      this.abandon();
      return;
    }
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).replace(/\r$/, "");
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line.length > 0) this.onLine(line);
      newline = this.stdoutBuffer.indexOf("\n");
    }
  }

  private onLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        this.abandon();
        return;
      }
      message = parsed as Record<string, unknown>;
    } catch {
      this.abandon();
      return;
    }
    if (message.op === "ready") {
      if (message.nonce !== this.nonce || typeof message.pid !== "number" || !Number.isInteger(message.pid)) {
        this.abandon();
        return;
      }
      const hook = this.startupHook;
      if (hook && this.child !== hook.child) {
        this.abandon();
        return;
      }
      this.pidValue = message.pid;
      this.phaseValue = "ready";
      hook?.ready();
      return;
    }
    if (typeof message.generation !== "number" || message.generation !== this.generation) return;
    if (message.op === "working" || message.op === "lock-owned" || message.op === "publishing") {
      if (typeof message.id !== "string" || message.id !== this.activeCollectId) return;
      this.phaseValue = message.op;
      if (typeof message.pid === "number" && Number.isInteger(message.pid)) this.pidValue = message.pid;
      return;
    }
    if (message.op === "collect-result" && this.finishCollect) {
      if (typeof message.id !== "string" || message.id !== this.activeCollectId) return;
      const finish = this.finishCollect;
      this.finishCollect = null;
      finish(boundedIngestReport(message.report) ?? incompleteReport());
      return;
    }
    if (message.op === "query-result" && typeof message.id === "string") {
      const waiter = this.queryWaiters.get(message.id);
      if (!waiter) return;
      const status = message.status === 200 || message.status === 400 || message.status === 404 || message.status === 503
        ? message.status
        : 500;
      const body = typeof message.body === "object" && message.body !== null && !Array.isArray(message.body)
        ? message.body as Record<string, unknown>
        : QUERY_FAILED_BODY;
      waiter({ status, body });
      return;
    }
    if (message.op === "error") this.abandon();
  }

  private send(value: unknown): void {
    const child = this.child;
    if (!child || !child.stdin.writable) throw new Error("worker_closed");
    const line = JSON.stringify(value);
    if (line.length > MAX_IPC_LINE_CHARS) throw new Error("payload_too_large");
    child.stdin.write(`${line}\n`);
  }

  private killChild(): Promise<void> {
    if (this.killing) return this.killing;
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      if (!this.condemnedAlive()) this.condemned = null;
      return Promise.resolve();
    }
    this.generation += 1;
    this.activeCollectId = null;
    const hook = this.startupHook;
    this.startupHook = null;
    hook?.fail();
    // Ownership, PID, and admission stay with this child until its actual exit
    // is observed. A wait timeout is a failed termination, not proof of death,
    // so no recovery attestation is granted here; only the exit handler attests.
    this.condemned = child;
    this.phaseValue = "terminating";
    this.killing = waitExit(child, 3_000).then((exited) => {
      if (exited || child.exitCode !== null || child.signalCode !== null) {
        if (this.condemned === child) this.condemned = null;
      }
    }).finally(() => {
      this.killing = null;
    });
    try {
      child.kill();
    } catch {
      // Already exited.
    }
    return this.killing;
  }
}
