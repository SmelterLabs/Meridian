import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FactsStore } from "./facts.js";
import { InsightsWorkerHost, type WorkerQueryInput } from "./worker-host.js";

const REAL_ENTRY = path.resolve(__dirname, "worker-entry.ts");

const PEER_SOURCE = `import fs from "node:fs";
import path from "node:path";
const nonce = process.env.INSIGHTS_LOCK_NONCE ?? "";
const dir = path.dirname(process.argv[1]);
let config = { readyDelayMs: 0, spawnLog: "", staleFirst: false, hangCollect: false };
try {
  config = { ...config, ...JSON.parse(fs.readFileSync(path.join(dir, "peer-config.json"), "utf8")) };
} catch {}
if (config.spawnLog) fs.appendFileSync(config.spawnLog, process.pid + "\\n");
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
let collects = 0;
let firstCollectId = null;
let buffer = "";
const okReport = (appended) => ({ partial: false, harnesses: [{ harness: "claude", state: "ok", reason: null, appended, skipped: 0 }] });
setTimeout(() => send({ op: "ready", pid: process.pid, nonce }), config.readyDelayMs);
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let newline = buffer.indexOf("\\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf("\\n");
    if (!line) continue;
    let command;
    try {
      command = JSON.parse(line);
    } catch {
      continue;
    }
    if (command.op === "shutdown") {
      process.exit(0);
    } else if (command.op === "query") {
      send({ op: "query-result", id: command.id, generation: command.generation, status: 200, body: { ok: true } });
    } else if (command.op === "collect") {
      collects += 1;
      if (config.hangCollect) continue;
      if (config.staleFirst && collects === 1) {
        firstCollectId = command.id;
        send({ op: "collect-result", id: command.id, generation: command.generation, report: okReport(111) });
      } else if (config.staleFirst && collects === 2 && firstCollectId) {
        send({ op: "collect-result", id: firstCollectId, generation: command.generation, report: okReport(111) });
        send({ op: "collect-result", id: command.id, generation: command.generation, report: okReport(222) });
      } else {
        send({ op: "collect-result", id: command.id, generation: command.generation, report: okReport(0) });
      }
    }
  }
});
`;

const roots: string[] = [];
const hosts: InsightsWorkerHost[] = [];

function scratchDir(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

function track(host: InsightsWorkerHost): InsightsWorkerHost {
  hosts.push(host);
  return host;
}

function writePeer(root: string, config: { readyDelayMs?: number; staleFirst?: boolean; hangCollect?: boolean }): { entry: string; spawnLog: string } {
  const dir = path.join(root, "peer");
  fs.mkdirSync(dir, { recursive: true });
  const entry = path.join(dir, "peer.mjs");
  const spawnLog = path.join(dir, "spawns.log");
  fs.writeFileSync(entry, PEER_SOURCE, "utf8");
  fs.writeFileSync(
    path.join(dir, "peer-config.json"),
    JSON.stringify({
      readyDelayMs: config.readyDelayMs ?? 0,
      spawnLog,
      staleFirst: config.staleFirst ?? false,
      hangCollect: config.hangCollect ?? false,
    }),
    "utf8",
  );
  return { entry, spawnLog };
}

function queryInput(root: string): WorkerQueryInput {
  return {
    path: "/insights/overview",
    search: "",
    now: new Date().toISOString(),
    currentProjectKey: "meridian",
    projects: [{ key: "meridian", folder: root }],
    workers: [],
  };
}

function spawnCount(spawnLog: string): number {
  if (!fs.existsSync(spawnLog)) return 0;
  return fs.readFileSync(spawnLog, "utf8").split("\n").filter((line) => line.trim().length > 0).length;
}

function pidIsDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

async function waitForPidDeath(pid: number, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (pidIsDead(pid)) return;
    if (Date.now() - start > timeoutMs) throw new Error(`pid ${pid} still alive after ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function waitForHostPid(host: InsightsWorkerHost, timeoutMs = 15_000): Promise<number> {
  const start = Date.now();
  for (;;) {
    const pid = host.pid();
    if (pid !== null) return pid;
    if (Date.now() - start > timeoutMs) throw new Error("worker pid never appeared");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

afterEach(async () => {
  for (const host of hosts.splice(0)) {
    await host.shutdown();
  }
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("insights worker host", () => {
  it("spawns one child for concurrent cold queries and answers both", async () => {
    const root = scratchDir("worker-cold-");
    const { entry, spawnLog } = writePeer(root, { readyDelayMs: 150 });
    const host = track(new InsightsWorkerHost({ appDataDir: root, entryPath: entry }));

    const [first, second] = await Promise.all([host.query(queryInput(root)), host.query(queryInput(root))]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(spawnCount(spawnLog)).toBe(1);
    expect(host.pid()).not.toBeNull();

    const third = await host.query(queryInput(root));
    expect(third.status).toBe(200);
    expect(spawnCount(spawnLog)).toBe(1);
  }, 30_000);

  it("bounds query admission during slow startup", async () => {
    const root = scratchDir("worker-admit-");
    const { entry } = writePeer(root, { readyDelayMs: 150 });
    const host = track(new InsightsWorkerHost({ appDataDir: root, entryPath: entry }));

    const answers = await Promise.all([
      host.query(queryInput(root)),
      host.query(queryInput(root)),
      host.query(queryInput(root)),
      host.query(queryInput(root)),
      host.query(queryInput(root)),
    ]);
    expect(answers.filter((answer) => answer.status === 200)).toHaveLength(4);
    const busy = answers.filter((answer) => answer.status === 503);
    expect(busy).toHaveLength(1);
    expect(busy[0]?.body).toMatchObject({ code: "usage_query_busy" });
  }, 30_000);

  it("ignores a prior collect request id in the same generation", async () => {
    const root = scratchDir("worker-stale-");
    const { entry } = writePeer(root, { staleFirst: true });
    const host = track(new InsightsWorkerHost({ appDataDir: root, entryPath: entry }));

    const first = await host.collect({ sources: [], worktrees: [] });
    expect(first.harnesses[0]?.appended).toBe(111);
    const second = await host.collect({ sources: [], worktrees: [] });
    expect(second.harnesses[0]?.appended).toBe(222);
    expect(host.admissions()).toBe(2);
  }, 30_000);

  it("joins concurrent collects into one admission and reports busy queries", async () => {
    const root = scratchDir("worker-join-");
    const host = track(new InsightsWorkerHost({
      appDataDir: root,
      entryPath: REAL_ENTRY,
      timeLimitMs: 20_000,
    }));
    const input = { sources: [], worktrees: [], synthetic: { mode: "block", durationMs: 1500 } as const };
    const first = host.collect(input);
    const second = host.collect(input);
    expect(second).toBe(first);
    const busy = await host.query(queryInput(root));
    expect(busy.status).toBe(503);
    const [firstReport, secondReport] = await Promise.all([first, second]);
    expect(firstReport).toBe(secondReport);
    expect(host.admissions()).toBe(1);
  }, 60_000);

  it("kills timed-out CPU work, leaves it dead, and admits a later collect", async () => {
    const root = scratchDir("worker-deadline-");
    const host = track(new InsightsWorkerHost({
      appDataDir: root,
      entryPath: REAL_ENTRY,
      timeLimitMs: 3000,
    }));
    const pending = host.collect({ sources: [], worktrees: [], synthetic: { mode: "block", durationMs: 120_000 } });
    const workerPid = await waitForHostPid(host);
    const report = await pending;
    expect(report.partial).toBe(true);
    expect(report.harnesses.some((row) => row.reason === "timed-out")).toBe(true);
    await waitForPidDeath(workerPid);

    const factsCoverage = (await host.query(queryInput(root))).body as { coverage?: { source: string; sampleCount: number }[] };
    const facts = factsCoverage.coverage?.find((entry) => entry.source === "facts");
    expect(facts?.sampleCount ?? 0).toBe(0);

    const later = await host.collect({ sources: [], worktrees: [], synthetic: { mode: "seed" } });
    expect(later.partial).toBe(false);
    expect(host.admissions()).toBe(2);
  }, 60_000);

  it("resolves a malformed reply and a late generation result without hanging", async () => {
    const root = scratchDir("worker-faults-");
    const host = track(new InsightsWorkerHost({
      appDataDir: root,
      entryPath: REAL_ENTRY,
      timeLimitMs: 10_000,
    }));
    const malformed = await host.collect({ sources: [], worktrees: [], synthetic: { mode: "malformed-reply" } });
    expect(malformed.partial).toBe(true);
    const late = await host.collect({ sources: [], worktrees: [], synthetic: { mode: "late-result" } });
    expect(late.partial).toBe(true);
    const seed = await host.collect({ sources: [], worktrees: [], synthetic: { mode: "seed" } });
    expect(seed.partial).toBe(false);
  }, 60_000);

  it("recovers only a demonstrably abandoned owned lock after a crash during append", async () => {
    const root = scratchDir("worker-crash-");
    const host = track(new InsightsWorkerHost({
      appDataDir: root,
      entryPath: REAL_ENTRY,
      timeLimitMs: 15_000,
    }));
    const crashed = await host.collect({ sources: [], worktrees: [], synthetic: { mode: "crash-during-append" } });
    expect(crashed.partial).toBe(true);

    const recovered = await host.collect({ sources: [], worktrees: [], synthetic: { mode: "seed" } });
    expect(recovered.partial).toBe(false);
    expect(recovered.harnesses.find((row) => row.harness === "claude")?.state).toBe("ok");
    const answer = await host.query(queryInput(root));
    expect(answer.status).toBe(200);
    const coverage = (answer.body as { coverage?: { source: string; sampleCount: number }[] }).coverage;
    expect(coverage?.find((entry) => entry.source === "facts")?.sampleCount).toBe(1);
  }, 60_000);

  it("recovers after a kill during checkpoint publication", async () => {
    const root = scratchDir("worker-publish-");
    const facts = new FactsStore({ allowedRoot: root, appDataDir: root });
    const directory = path.dirname(facts.filePath);
    fs.mkdirSync(directory, { recursive: true });
    const checkpoint = path.join(directory, "collector-checkpoint-claude.json");
    const before = '{"version":1,"files":{}}\n';
    fs.writeFileSync(checkpoint, before);
    const host = track(new InsightsWorkerHost({
      appDataDir: root,
      entryPath: REAL_ENTRY,
      timeLimitMs: 20_000,
    }));
    const pending = host.collect({ sources: [], worktrees: [], synthetic: { mode: "crash-during-checkpoint" } });
    await vi.waitFor(() => expect(host.phase()).toBe("publishing"), { timeout: 10_000 });
    const pid = await waitForHostPid(host);
    expect(fs.existsSync(`${facts.filePath}.lock`)).toBe(true);
    expect(fs.existsSync(path.join(directory, `.collector-checkpoint-claude.json.${pid}.tmp`))).toBe(true);
    process.kill(pid, "SIGKILL");
    const killed = await pending;
    expect(killed.partial).toBe(true);
    await waitForPidDeath(pid);
    expect(fs.readFileSync(checkpoint, "utf8")).toBe(before);
    const next = await host.collect({ sources: [], worktrees: [], synthetic: { mode: "seed" } });
    expect(next.partial).toBe(false);
    expect(next.harnesses.find((row) => row.harness === "claude")).toMatchObject({ state: "ok", appended: 0 });
    expect(facts.query()).toMatchObject([{ eventId: "00000000-0000-4000-8000-000000000042" }]);
    expect(fs.existsSync(`${facts.filePath}.lock`)).toBe(false);
  }, 60_000);

  it("never steals an unknown lock", async () => {
    const root = scratchDir("worker-lock-");
    const factsDir = path.join(root, "insights");
    fs.mkdirSync(factsDir, { recursive: true });
    const lockDir = path.join(factsDir, "usage-facts.jsonl.lock");
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(path.join(lockDir, "foreign-token"), "not-our-lock", "utf8");
    const host = track(new InsightsWorkerHost({
      appDataDir: root,
      entryPath: REAL_ENTRY,
      timeLimitMs: 10_000,
      lockTimeoutMs: 300,
    }));
    const report = await host.collect({ sources: [], worktrees: [], synthetic: { mode: "seed" } });
    expect(report.partial).toBe(true);
    expect(report.harnesses).toHaveLength(1);
    expect(report.harnesses[0]).toMatchObject({ state: "partial", reason: "append_failed" });
    expect(fs.existsSync(path.join(lockDir, "foreign-token"))).toBe(true);
  }, 60_000);

  it("shows a collected fact to a later query without a restart", async () => {
    const root = scratchDir("worker-fresh-");
    const host = track(new InsightsWorkerHost({
      appDataDir: root,
      entryPath: REAL_ENTRY,
      timeLimitMs: 10_000,
    }));
    const before = await host.query(queryInput(root));
    expect(before.status).toBe(200);
    const beforeCoverage = (before.body as { coverage?: { source: string; sampleCount: number }[] }).coverage;
    expect(beforeCoverage?.find((entry) => entry.source === "facts")?.sampleCount ?? 0).toBe(0);

    const report = await host.collect({ sources: [], worktrees: [], synthetic: { mode: "seed" } });
    expect(report.harnesses.find((row) => row.harness === "claude")).toMatchObject({ state: "ok", appended: 1 });

    const after = await host.query(queryInput(root));
    expect(after.status).toBe(200);
    const afterCoverage = (after.body as { coverage?: { source: string; sampleCount: number }[] }).coverage;
    expect(afterCoverage?.find((entry) => entry.source === "facts")?.sampleCount).toBe(1);

    const again = await host.collect({ sources: [], worktrees: [], synthetic: { mode: "seed" } });
    expect(again.harnesses.find((row) => row.harness === "claude")).toMatchObject({ state: "ok", appended: 0 });
  }, 60_000);

  it("starts the entry from an unrelated working directory", async () => {
    const root = scratchDir("worker-cwd-");
    const elsewhere = scratchDir("worker-cwd-elsewhere-");
    const host = track(new InsightsWorkerHost({
      appDataDir: root,
      entryPath: REAL_ENTRY,
      cwd: elsewhere,
      timeLimitMs: 10_000,
    }));
    const report = await host.collect({ sources: [], worktrees: [], synthetic: { mode: "seed" } });
    expect(report.harnesses.find((row) => row.harness === "claude")).toMatchObject({ state: "ok", appended: 1 });
  }, 60_000);

  it("shuts down only the insights child", async () => {
    const root = scratchDir("worker-shutdown-");
    const host = track(new InsightsWorkerHost({
      appDataDir: root,
      entryPath: REAL_ENTRY,
      timeLimitMs: 10_000,
    }));
    await host.collect({ sources: [], worktrees: [], synthetic: { mode: "seed" } });
    const workerPid = host.pid();
    expect(workerPid).not.toBeNull();
    await host.shutdown();
    expect(host.pid()).toBeNull();
    await waitForPidDeath(workerPid as number);
    expect(spawnSync("node", ["--version"]).status).toBe(0);
  }, 60_000);

  it("retains ownership when termination fails and frees admission only after observed death", async () => {
    const root = scratchDir("worker-killfail-");
    // The hanging peer idles without burning CPU; only the exact owned kill is failed.
    const { entry, spawnLog } = writePeer(root, { hangCollect: true });
    const host = track(new InsightsWorkerHost({ appDataDir: root, entryPath: entry, timeLimitMs: 300 }));
    const warm = await host.query(queryInput(root));
    expect(warm.status).toBe(200);
    const internals = host as unknown as { child: { kill: () => boolean } | null };
    const child = internals.child;
    expect(child).not.toBeNull();
    const workerPid = host.pid();
    expect(workerPid).not.toBeNull();
    const realKill = child!.kill.bind(child);
    let failedKills = 0;
    child!.kill = () => {
      failedKills += 1;
      return false;
    };
    const report = await host.collect({ sources: [], worktrees: [] });
    expect(report.partial).toBe(true);
    expect(failedKills).toBeGreaterThan(0);
    expect(host.phase()).toBe("terminating");
    // Ownership retained: PID kept, child alive, no replacement admitted.
    expect(host.pid()).toBe(workerPid);
    expect(pidIsDead(workerPid as number)).toBe(false);
    const unavailable = await host.query(queryInput(root));
    expect(unavailable.status).toBe(503);
    expect(host.pid()).toBe(workerPid);
    expect(spawnCount(spawnLog)).toBe(1);

    child!.kill = realKill;
    realKill();
    await waitForPidDeath(workerPid as number);
    // PID death is observable before the host's exit event runs; wait for the
    // host itself to observe death and free admission.
    for (let turn = 0; turn < 200 && host.phase() !== "idle"; turn += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(host.phase()).toBe("idle");
    const after = await host.query(queryInput(root));
    expect(after.status).toBe(200);
    expect(host.pid()).not.toBe(workerPid);
    expect(spawnCount(spawnLog)).toBe(2);
  }, 30_000);

  it("closes admission permanently on shutdown and stays idempotent", async () => {
    const root = scratchDir("worker-closed-");
    const host = track(new InsightsWorkerHost({
      appDataDir: root,
      entryPath: REAL_ENTRY,
      timeLimitMs: 10_000,
    }));
    await host.collect({ sources: [], worktrees: [], synthetic: { mode: "seed" } });
    const workerPid = host.pid();
    await host.shutdown();
    expect(host.pid()).toBeNull();
    await waitForPidDeath(workerPid as number);
    const refusedQuery = await host.query(queryInput(root));
    expect(refusedQuery.status).toBe(503);
    const refusedCollect = await host.collect({ sources: [], worktrees: [], synthetic: { mode: "seed" } });
    expect(refusedCollect.partial).toBe(true);
    expect(host.pid()).toBeNull();
    await host.shutdown();
    expect(host.admissions()).toBe(1);
  }, 60_000);

  it("settles a startup query on shutdown without reopening the child", async () => {
    const root = scratchDir("worker-shutstart-");
    const { entry, spawnLog } = writePeer(root, { readyDelayMs: 5000 });
    const host = track(new InsightsWorkerHost({ appDataDir: root, entryPath: entry }));
    const pending = host.query(queryInput(root));
    await host.shutdown();
    const answer = await pending;
    expect(answer.status).toBe(500);
    // The first child may die before it boots enough to log; what matters is
    // that shutdown never admits a second one.
    const spawnsAfterShutdown = spawnCount(spawnLog);
    expect(spawnsAfterShutdown).toBeLessThanOrEqual(1);
    const again = await host.query(queryInput(root));
    expect(again.status).toBe(503);
    expect(spawnCount(spawnLog)).toBe(spawnsAfterShutdown);
    expect(host.pid()).toBeNull();
  }, 30_000);
});
