import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FactsStore } from "./facts.js";
import { ingestUsage } from "./ingest.js";
import { CodexCollector } from "./collectors/codex.js";
import type { UsageEvent } from "./collectors/types.js";
import { InsightsWorkerHost } from "./worker-host.js";
import { dryRunHistoricalRepair, historyHash, publishHistoricalRepair, recoverHistoricalRepair,
  rollbackHistoricalRepair, type PublicationInputs } from "./history-repair.js";

const roots: string[] = [], children: ChildProcess[] = [], hosts: InsightsWorkerHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.shutdown();
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await exited(child); }
  }
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function event(id = "a"): UsageEvent {
  return { eventId: id, harness: "codex", sessionId: "synthetic", turnId: id, recordedAt: "2026-10-01T00:00:00.000Z",
    observedModel: "fixture", requestedModel: null, cwd: "C:\\Projects\\A\\w2", projectKey: null, seatId: null,
    tokens: { input: 7, output: 3, total: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, rawUnits: "tokens",
    sourceFile: "fixture-only", sourceOffset: 0 };
}
function fixture(): PublicationInputs {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-process-")); roots.push(root);
  fs.mkdirSync(path.join(root, "insights"));
  const input = { root, source: path.join(root, "insights", "usage-facts.jsonl"), registry: path.join(root, "registry.json"),
    candidate: path.join(root, "candidate.jsonl"), manifest: path.join(root, "review.json"), backup: path.join(root, "backup.jsonl"),
    publication: path.join(root, "publication.json"), attempt: path.join(root, "attempt.json") };
  fs.writeFileSync(input.source, JSON.stringify(event()) + "\n");
  fs.writeFileSync(input.registry, JSON.stringify([{ key: "a", folder: "C:\\Projects\\A", workers: [{ folder: "C:\\Projects\\A\\w2", id: "recycled" }] }]));
  return input;
}
function moduleUrl(name: string): string { return pathToFileURL(path.resolve(__dirname, `${name}.ts`)).href; }
function launch(input: PublicationInputs, operation: string, boundary = "locked"): ChildProcess {
  const script = path.join(input.root, `peer-${operation}.mjs`);
  fs.writeFileSync(script, `
import fs from 'node:fs';
import path from 'node:path';
import { FactsStore } from ${JSON.stringify(moduleUrl("facts"))};
import { ingestUsage } from ${JSON.stringify(moduleUrl("ingest"))};
import { publishHistoricalRepair, dryRunHistoricalRepair } from ${JSON.stringify(moduleUrl("history-repair"))};
const input = ${JSON.stringify(input)};
const event = ${JSON.stringify(event("new"))};
const op = ${JSON.stringify(operation)};
try {
 if (op === 'candidate') {
  const originalOpen = fs.openSync.bind(fs), originalWrite = fs.writeFileSync.bind(fs);
  let candidateFd;
  fs.openSync = (...args) => { const fd = originalOpen(...args); if(args[0] === input.candidate) candidateFd = fd; return fd; };
  fs.writeFileSync = (...args) => {
    if(args[0] !== candidateFd) return originalWrite(...args);
    originalWrite(args[0],args[1].subarray(0,Math.floor(args[1].length/2)));
    originalWrite(path.join(input.root,'boundary'),String(process.pid));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);
  };
  dryRunHistoricalRepair(input);
 } else if (op === 'publish') {
  await publishHistoricalRepair({...input, async boundary(stage) {
    if(stage !== ${JSON.stringify(boundary)}) return;
    fs.writeFileSync(path.join(input.root,'boundary'),stage);
    while(!fs.existsSync(path.join(input.root,'release'))) await new Promise(r=>setTimeout(r,10));
  }});
  process.stdout.write('published');
 } else {
  const store = new FactsStore({allowedRoot:input.root,customFilePath:input.source,lockTimeoutMs:150});
  if(op === 'append') store.appendEvents([event]);
  else {
   const report = await ingestUsage({factsStore:store,collectors:[{harness:'codex',supports:[],async collect(){
    return {harness:'codex',events:[],checkpoint:{version:1,files:{}},scannedFiles:0,errors:[]};
   }}]});
   process.stdout.write(JSON.stringify(report));
  }
 }
} catch { process.stdout.write('fixed-failure'); process.exitCode=2; }
`);
  const child = spawn(process.execPath, [path.resolve(__dirname, "../../node_modules/tsx/dist/cli.mjs"), script], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  children.push(child); return child;
}
async function waitFor(predicate: () => boolean): Promise<void> {
  const start = Date.now();
  while (!predicate()) { if (Date.now() - start > 15_000) throw new Error("fixture-timeout"); await new Promise((resolve) => setTimeout(resolve, 20)); }
}
async function exited(child: ChildProcess): Promise<{ code: number | null; output: string }> {
  let output = "";
  child.stdout?.on("data", (chunk) => { output += String(chunk); });
  child.stderr?.on("data", (chunk) => { output += String(chunk); });
  if (child.exitCode !== null || child.signalCode !== null) return { code: child.exitCode, output };
  const code = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("fixture-exit-timeout")), 20_000);
    child.once("exit", (code) => { clearTimeout(timer); resolve(code); });
  });
  return { code, output };
}

describe("actual Insights worker freshness", () => {
  it("warm child sees publication, rollback and same-length replacement without restart", async () => {
    const input = fixture(); dryRunHistoricalRepair(input);
    const host = new InsightsWorkerHost({ appDataDir: input.root, entryPath: path.resolve(__dirname, "worker-entry.ts") }); hosts.push(host);
    const query = { path: "/insights/overview", search: "project=a&since=2026-10-01T00:00:00.000Z&until=2026-10-02T00:00:00.000Z", now: "2026-10-02T12:00:00.000Z",
      currentProjectKey: "a", projects: [{ key: "a", folder: input.root }, { key: "b", folder: input.root }], workers: [] };
    const before = await host.query(query); expect(before.status).toBe(200);
    const pid = host.pid();
    await publishHistoricalRepair(input);
    const after = await host.query(query); expect(after.status).toBe(200);
    expect(after.body.observedTokens).toBe(10);
    expect(before.body.observedTokens).not.toBe(10);
    await rollbackHistoricalRepair({ ...input, attempt: path.join(input.root, "rollback-attempt.json") });
    expect((await host.query(query)).body.observedTokens).toBe(before.body.observedTokens);
    // Distinct equal-length generations with identical mtime require replacement identity.
    const aa = Buffer.from(JSON.stringify({ ...event(), projectKey: "a" }) + "\n");
    const bb = Buffer.from(JSON.stringify({ ...event(), projectKey: "b" }) + "\n");
    expect(aa.length).toBe(bb.length);
    fs.writeFileSync(path.join(input.root, "equal.tmp"), aa); fs.renameSync(path.join(input.root, "equal.tmp"), input.source);
    expect((await host.query(query)).body.observedTokens).toBe(10);
    const stamp = fs.statSync(input.source).mtime;
    fs.writeFileSync(path.join(input.root, "equal.tmp"), bb); fs.utimesSync(path.join(input.root, "equal.tmp"), stamp, stamp);
    fs.renameSync(path.join(input.root, "equal.tmp"), input.source);
    expect((await host.query(query)).body.observedTokens).not.toBe(10);
    expect(host.pid()).toBe(pid);
  }, 60_000);
});

describe("process ownership and atomic commit", () => {
  it("termination during candidate write leaves source/checkpoints intact and no reviewed manifest", async () => {
    const input = fixture(), before = fs.readFileSync(input.source);
    const writer = launch(input, "candidate");
    await waitFor(() => fs.existsSync(path.join(input.root, "boundary")));
    // With tsx use the direct fixture process PID recorded through the injected write marker.
    const pid = Number(fs.readFileSync(path.join(input.root, "boundary"), "utf8"));
    writer.kill(); await exited(writer);
    try { process.kill(pid); } catch {}
    await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
    expect(fs.readFileSync(input.source).equals(before)).toBe(true);
    expect(fs.existsSync(input.manifest)).toBe(false);
    expect(fs.existsSync(input.backup)).toBe(false);
    await expect(publishHistoricalRepair(input)).rejects.toThrow("missing_input");
  }, 60_000);
  it("publisher excludes appends and checkpoint publication until release", async () => {
    const input = fixture(); dryRunHistoricalRepair(input);
    const publisher = launch(input, "publish");
    await waitFor(() => fs.existsSync(path.join(input.root, "boundary")));
    const append = await exited(launch(input, "append")); expect(append).toMatchObject({ code: 2, output: "fixed-failure" });
    const checkpoint = await exited(launch(input, "checkpoint"));
    expect(checkpoint.code).toBe(0); expect(JSON.parse(checkpoint.output).harnesses[0]).toMatchObject({ reason: "checkpoint_failed", state: "partial" });
    expect(fs.existsSync(path.join(path.dirname(input.source), "collector-checkpoint-codex.json"))).toBe(false);
    fs.writeFileSync(path.join(input.root, "release"), "go");
    expect((await exited(publisher)).code).toBe(0);
    expect((await exited(launch(input, "checkpoint"))).code).toBe(0);
    expect(fs.existsSync(path.join(path.dirname(input.source), "collector-checkpoint-codex.json"))).toBe(true);
    expect((await exited(launch(input, "append"))).code).toBe(0);
    expect(new FactsStore({ allowedRoot: input.root, customFilePath: input.source }).query()).toHaveLength(2);
  }, 60_000);
  it.each(["staged", "committed"])("killed publisher at %s has only complete active bytes and a known recoverable lock", async (boundary) => {
    const input = fixture(), review = dryRunHistoricalRepair(input);
    const publisher = launch(input, "publish", boundary);
    await waitFor(() => fs.existsSync(path.join(input.root, "boundary")));
    publisher.kill(); await exited(publisher);
    // tsx may launch another process: kill only the exact stamped disposable publisher PID if still alive.
    const attempt = JSON.parse(fs.readFileSync(input.attempt, "utf8"));
    try { process.kill(attempt.pid); } catch {}
    await waitFor(() => { try { process.kill(attempt.pid, 0); return false; } catch { return true; } });
    const attemptBytes = fs.readFileSync(input.attempt);
    fs.writeFileSync(input.attempt, JSON.stringify({ ...attempt, nonce: "different-fixture-nonce" }));
    expect(recoverHistoricalRepair(input).lockRecovered).toBe(false);
    expect(fs.existsSync(`${input.source}.lock`)).toBe(true);
    fs.writeFileSync(input.attempt, attemptBytes);
    const recovered = recoverHistoricalRepair(input);
    expect(recovered).toEqual({ state: boundary === "staged" ? "old" : "candidate", lockRecovered: true });
    expect(historyHash(fs.readFileSync(input.source))).toBe(boundary === "staged" ? review.sourceHash : review.candidateHash);
    expect(historyHash(fs.readFileSync(input.backup))).toBe(review.sourceHash);
    expect(fs.existsSync(`${input.source}.lock`)).toBe(false);
  }, 60_000);
  it("explicit recovery leaves unknown/replaced and live owner locks untouched", async () => {
    const input = fixture(); dryRunHistoricalRepair(input); await publishHistoricalRepair(input);
    const store = new FactsStore({ allowedRoot: input.root, customFilePath: input.source, lockOwner: { pid: process.pid, nonce: "livefixture" } });
    const release = store.holdOwnedLock();
    expect(recoverHistoricalRepair(input).lockRecovered).toBe(false); release();
    fs.mkdirSync(`${input.source}.lock`); fs.writeFileSync(path.join(`${input.source}.lock`, "foreign"), "unknown");
    const old = new Date(0); fs.utimesSync(`${input.source}.lock`, old, old);
    expect(recoverHistoricalRepair(input).lockRecovered).toBe(false);
    expect(fs.readFileSync(path.join(`${input.source}.lock`, "foreign"), "utf8")).toBe("unknown");
  });
});

function codexHome(input: PublicationInputs): CodexCollector {
  const home = path.join(input.root, "home"), sessions = path.join(home, "sessions"); fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, "rollout.jsonl"), JSON.stringify({ type: "event_msg", payload: { type: "thread_settings_applied", cwd: "C:\\Projects\\A\\w2" } }) + "\n" +
    fs.readFileSync(path.resolve(__dirname, "collectors/fixtures/synthetic-cumulative-rollover.jsonl"), "utf8"));
  return new CodexCollector(home);
}
describe("append/checkpoint interleavings and cumulative replay", () => {
  it("append before admission rejects a stale review without changing checkpoint state", async () => {
    const input = fixture(); dryRunHistoricalRepair(input);
    const store = new FactsStore({ allowedRoot: input.root, customFilePath: input.source }); store.appendEvents([event("later")]);
    await expect(publishHistoricalRepair(input)).rejects.toThrow("stale_review");
    expect(store.query()).toHaveLength(2);
  });
  it("publishes between a real cumulative append and its checkpoint, then replay adds no duplicates", async () => {
    const input = fixture(), store = new FactsStore({ allowedRoot: input.root, customFilePath: input.source });
    const collector = codexHome(input);
    let resume!: () => void, reached = false;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const original = store.withExclusiveStorageLock.bind(store);
    const spy = vi.spyOn(store, "withExclusiveStorageLock").mockImplementationOnce(async (callback) => { reached = true; await gate; return original(callback); });
    const pending = ingestUsage({ factsStore: store, collectors: [collector] });
    await waitFor(() => reached);
    expect(store.query()).toHaveLength(4);
    dryRunHistoricalRepair(input);
    await publishHistoricalRepair(input);
    expect(fs.existsSync(path.join(path.dirname(input.source), "collector-checkpoint-codex.json"))).toBe(false);
    resume(); expect((await pending).harnesses[0]?.appended).toBe(3); spy.mockRestore();
    const file = path.join(path.dirname(input.source), "collector-checkpoint-codex.json");
    const checkpoint = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(Object.keys(checkpoint.cumulativeCounters)).toHaveLength(1);
    const replay = await ingestUsage({ factsStore: store, collectors: [collector] });
    expect(replay.harnesses[0]?.appended).toBe(0); expect(store.query()).toHaveLength(4);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).cumulativeCounters).toEqual(checkpoint.cumulativeCounters);
    expect(store.query().every((row) => row.projectKey === "a" && row.seatId === null)).toBe(true);
    // Lost input checkpoint is accepted at-least-once replay, still preserving repaired IDs and counter progression.
    fs.unlinkSync(file);
    expect((await ingestUsage({ factsStore: store, collectors: [collector] })).harnesses[0]?.appended).toBe(0);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).cumulativeCounters).toEqual(checkpoint.cumulativeCounters);
    expect(store.query()).toHaveLength(4);
  }, 60_000);
  it("scan before publication appends afterward, retaining repaired IDs and cumulative counters", async () => {
    const input = fixture(), store = new FactsStore({ allowedRoot: input.root, customFilePath: input.source }), collector = codexHome(input);
    let resume!: () => void, scanned = false;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const pending = ingestUsage({ factsStore: store, collectors: [{ harness: "codex", supports: collector.supports, async collect(options) {
      const result = await collector.collect(options); scanned = true; await gate; return result;
    } }] });
    await waitFor(() => scanned); dryRunHistoricalRepair(input); await publishHistoricalRepair(input); resume();
    expect((await pending).harnesses[0]?.appended).toBe(3);
    expect(store.getEvent("a")?.projectKey).toBe("a");
    expect(store.query()).toHaveLength(4);
    expect((await ingestUsage({ factsStore: store, collectors: [collector] })).harnesses[0]?.appended).toBe(0);
  }, 60_000);
});
