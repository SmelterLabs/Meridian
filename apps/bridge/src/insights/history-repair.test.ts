import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FactsStore } from "./facts.js";
import { dryRunHistoricalRepair, historyHash, HISTORY_LIMITS, projectProjection, publishHistoricalRepair,
  recoverHistoricalRepair, repairHistoricalBytes, rollbackHistoricalRepair, type PublicationInputs } from "./history-repair.js";
import { publicHistoryError, runHistoryRepairCli } from "./history-repair-cli.js";
import type { UsageEvent } from "./collectors/types.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function event(id = "a", cwd: string | null = "C:\\Projects\\A\\w2"): UsageEvent {
  return { eventId: id, harness: "codex", sessionId: "session", turnId: null, recordedAt: "2026-10-01T12:00:00+00:00",
    observedModel: "observed", requestedModel: null, cwd, projectKey: null, seatId: null,
    tokens: { input: 0, output: null, cacheRead: 0, cacheWrite: null, reasoning: null, total: 0 }, rawUnits: "tokens",
    sourceFile: "absent-history.jsonl", sourceOffset: 7 };
}
const projection = projectProjection({ projects: [{ key: "a", folder: "C:\\Projects\\A", created_at: "2026-10-01",
  workers: [{ id: "recycled", folder: "C:\\Projects\\A\\w2" }] }, { key: "nested", folder: "C:\\Projects\\A\\nested" }] });
function fixture(): PublicationInputs {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "history-unit-")); roots.push(root);
  const input = { root, source: path.join(root, "usage-facts.jsonl"), registry: path.join(root, "registry.json"),
    candidate: path.join(root, "candidate.jsonl"), manifest: path.join(root, "review.json"), backup: path.join(root, "backup.jsonl"),
    publication: path.join(root, "publication.json"), attempt: path.join(root, "attempt.json") };
  fs.writeFileSync(input.source, JSON.stringify(event()) + "\r\n\r\n{torn");
  fs.writeFileSync(input.registry, JSON.stringify(projection));
  fs.writeFileSync(path.join(root, "collector-checkpoint-codex.json"), '{"version":1,"files":{},"cumulativeCounters":{"s":{"input":0,"output":0}}}\r\n');
  return input;
}
const rollbackInput = (input: PublicationInputs) => ({ ...input, attempt: path.join(input.root, "rollback-attempt.json") });

describe("historical project projection", () => {
  it("uses current roots and workers as project evidence only; rejects seat inference", () => {
    expect(projection.every((entry) => entry.seatId === null)).toBe(true);
    expect(() => repairHistoricalBytes(Buffer.from(JSON.stringify(event())), projection, "seat-fill")).toThrow("seat_fill_unsupported");
    expect(() => projectProjection({ projects: [{ key: "bad", folder: "relative" }] })).toThrow("malformed_registry");
  });
  it("handles nested projects, boundaries, case, separators, ambiguity, missing and relative cwd", () => {
    const rows = [event("a", "c:/PROJECTS/a/w2/src"), event("b", "C:\\Projects\\A\\nested\\src"),
      event("c", "C:\\Projects\\AB"), event("d", "C:\\Projects\\A-old"), event("e", null), event("f", "relative"),
      event("g", "C:\\Projects\\conflict"), event("h", "C:\\Projects\\A")];
    const map = [...projection, ...projectProjection([{ projectKey: "one", folder: "C:\\Projects\\conflict" },
      { projectKey: "two", folder: "c:/projects/CONFLICT" }])];
    const result = repairHistoricalBytes(Buffer.from(rows.map((row) => JSON.stringify(row)).join("\n")), map);
    const parsed = result.candidate.toString().split("\n").map((line) => JSON.parse(line));
    expect(parsed.map((row) => row.projectKey)).toEqual(["a", "nested", null, null, null, null, null, "a"]);
    expect(parsed.every((row) => row.seatId === null)).toBe(true);
    expect(result.counts).toMatchObject({ changed: 3, unmapped: 2, missingCwd: 1, invalidCwd: 1, ambiguous: 1 });
  });
  it("preserves known and partial conflicts without inventing paired seats", () => {
    const rows = [{ ...event(), projectKey: "old", seatId: "old-seat" }, { ...event("b"), seatId: "known-seat" },
      { ...event("c"), projectKey: "old" }, { ...event("d"), projectKey: "a", seatId: "known-seat" }];
    const source = Buffer.from(rows.map((row) => JSON.stringify(row)).join("\r\n"));
    const result = repairHistoricalBytes(source, projection);
    expect(result.candidate.equals(source)).toBe(true);
    expect(result.counts.conflict).toBe(3);
  });
  it("preserves unknown fields, duplicate IDs, timestamp spellings, blanks, invalid bytes and torn tail; is idempotent", async () => {
    const before = Buffer.concat([Buffer.from(`  ${JSON.stringify({ ...event(), unknown: { retained: true } })}\r\n\n${JSON.stringify({ ...event(), recordedAt: "2026-10-01T12:00:00.000Z" })}\n`), Buffer.from([0xff, 0x0a]), Buffer.from("{torn")]);
    const result = repairHistoricalBytes(before, projection);
    expect(result.counts).toMatchObject({ changed: 2, invalid: 2, blank: 1 });
    expect(result.candidate.subarray(-8).equals(before.subarray(-8))).toBe(true);
    expect(repairHistoricalBytes(result.candidate, projection).candidate.equals(result.candidate)).toBe(true);
    // An independent check of the repair, written apart from the implementation.
    const oraclePath = path.resolve(__dirname, "fixtures/history-repair-oracle.mjs");
    const { pathToFileURL } = await import("node:url");
    const oracle = await import(/* @vite-ignore */ pathToFileURL(oraclePath).href);
    expect(oracle.verifyHistoricalRepair({ before: before.toString(), after: result.candidate.toString(), worktrees: projection,
      checkpointBefore: "same-bytes", checkpointAfter: "same-bytes" })).toMatchObject({ ok: true, enriched: 2 });
  });
});

describe("reviewed maintenance publication", () => {
  it("retains exact backup, candidate and checkpoints; publishes and rolls back without a restart", async () => {
    const input = fixture(), before = fs.readFileSync(input.source), checkpoint = fs.readFileSync(path.join(input.root, "collector-checkpoint-codex.json"));
    const store = new FactsStore({ allowedRoot: input.root, customFilePath: input.source });
    expect(store.query({ projectKey: "a" })).toHaveLength(0);
    const report = dryRunHistoricalRepair(input);
    expect(report).toMatchObject({ projection: "current-registry-project-path", validated: true, counts: { changed: 1 } });
    expect(fs.readFileSync(input.source).equals(before)).toBe(true);
    await publishHistoricalRepair(input);
    expect(fs.readFileSync(input.backup).equals(before)).toBe(true);
    expect(historyHash(fs.readFileSync(input.source))).toBe(report.candidateHash);
    expect(store.query({ projectKey: "a" })).toHaveLength(1);
    expect(store.query()[0]?.seatId).toBeNull();
    expect(recoverHistoricalRepair(input)).toMatchObject({ state: "candidate", lockRecovered: false });
    await rollbackHistoricalRepair(rollbackInput(input));
    expect(store.query({ projectKey: "a" })).toHaveLength(0);
    expect(fs.readFileSync(input.source).equals(before)).toBe(true);
    expect(fs.readFileSync(path.join(input.root, "collector-checkpoint-codex.json")).equals(checkpoint)).toBe(true);
  });
  it.each(["source", "registry", "candidate", "checkpoint", "added-checkpoint", "removed-checkpoint"])("rejects stale %s", async (field) => {
    const input = fixture(); dryRunHistoricalRepair(input);
    const cp = path.join(input.root, "collector-checkpoint-codex.json");
    if (field === "checkpoint") fs.appendFileSync(cp, " ");
    else if (field === "added-checkpoint") fs.writeFileSync(path.join(input.root, "collector-checkpoint-claude.json"), "{}");
    else if (field === "removed-checkpoint") fs.unlinkSync(cp);
    else fs.appendFileSync(input[field as "source" | "registry" | "candidate"], " ");
    const source = fs.readFileSync(input.source);
    await expect(publishHistoricalRepair(input)).rejects.toThrow("stale_review");
    expect(fs.readFileSync(input.source).equals(source)).toBe(true);
    expect(fs.existsSync(input.backup)).toBe(false);
  });
  it.each(["source", "checkpoint", "inventory"])("rejects rollback after %s progression", async (field) => {
    const input = fixture(); dryRunHistoricalRepair(input); await publishHistoricalRepair(input);
    if (field === "source") new FactsStore({ allowedRoot: input.root, customFilePath: input.source }).appendEvents([event("new")]);
    if (field === "checkpoint") fs.appendFileSync(path.join(input.root, "collector-checkpoint-codex.json"), " ");
    if (field === "inventory") fs.writeFileSync(path.join(input.root, "collector-checkpoint-claude.json"), "{}");
    const source = fs.readFileSync(input.source);
    await expect(rollbackHistoricalRepair(rollbackInput(input))).rejects.toThrow("rollback_progressed");
    expect(fs.readFileSync(input.source).equals(source)).toBe(true);
  });
  it.each(["staged", "committed"] as const)("interruption at %s retains a recoverable prepared manifest", async (boundary) => {
    const input = fixture(); const manifest = dryRunHistoricalRepair(input);
    await expect(publishHistoricalRepair({ ...input, boundary(stage) { if (stage === boundary) throw new Error("fixture-stop"); } })).rejects.toThrow("fixture-stop");
    expect(JSON.parse(fs.readFileSync(input.publication, "utf8")).status).toBe("prepared");
    expect(historyHash(fs.readFileSync(input.backup))).toBe(manifest.sourceHash);
    expect(recoverHistoricalRepair(input).state).toBe(boundary === "staged" ? "old" : "candidate");
    fs.appendFileSync(input.source, "unknown");
    expect(recoverHistoricalRepair(input).state).toBe("unknown");
  });
  it("append after replacement preserves repaired IDs and adds only new facts", async () => {
    const input = fixture(); dryRunHistoricalRepair(input); await publishHistoricalRepair(input);
    const store = new FactsStore({ allowedRoot: input.root, customFilePath: input.source });
    expect(store.appendEvents([event(), event("new")])).toEqual({ appendedCount: 1, skippedCount: 1 });
    expect(store.query().map((row) => [row.eventId, row.projectKey])).toEqual([["a", "a"], ["new", null]]);
  });
});

describe("bounded sanitized local inputs", () => {
  it("rejects source overwrite, aliases, escaping paths and links", () => {
    const input = fixture();
    expect(() => dryRunHistoricalRepair({ ...input, candidate: input.source })).toThrow("unsafe_destination");
    expect(() => dryRunHistoricalRepair({ ...input, candidate: path.join(input.root, "..", "escape") })).toThrow("unsafe_destination");
    fs.linkSync(input.source, input.candidate);
    expect(() => dryRunHistoricalRepair(input)).toThrow("unsafe_destination");
    fs.unlinkSync(input.candidate);
    fs.symlinkSync(input.root, path.join(input.root, "junction"), "junction");
    expect(() => dryRunHistoricalRepair({ ...input, candidate: path.join(input.root, "junction", "candidate") })).toThrow("unsafe_destination");
  });
  it.each(["source", "registry", "checkpoint", "manifest"])("checks %s size before reading", (field) => {
    const input = fixture();
    const limits = { source: HISTORY_LIMITS.facts, registry: HISTORY_LIMITS.registry, checkpoint: HISTORY_LIMITS.checkpoint, manifest: HISTORY_LIMITS.manifest };
    const file = field === "checkpoint" ? path.join(input.root, "collector-checkpoint-codex.json") : input[field as "source" | "registry" | "manifest"];
    const fd = fs.openSync(file, "w"); fs.ftruncateSync(fd, limits[field as keyof typeof limits] + 1); fs.closeSync(fd);
    if (field === "manifest") {
      fs.writeFileSync(input.candidate, "candidate");
      return expect(publishHistoricalRepair(input)).rejects.toThrow("size_limit");
    } else expect(() => dryRunHistoricalRepair(input)).toThrow("size_limit");
  });
  it("bounds checkpoint count and malformed diagnostics", () => {
    const input = fixture();
    for (let i = 0; i < HISTORY_LIMITS.checkpoints; i++) fs.writeFileSync(path.join(input.root, `collector-checkpoint-source_${i}.json`), "{}");
    expect(() => dryRunHistoricalRepair(input)).toThrow("size_limit");
    expect(publicHistoryError(new Error("transcript-secret"))).toEqual({ error: "history_operation_failed" });
  });
  it("bounds total checkpoint bytes and projection inventory", () => {
    const input = fixture();
    for (let i = 0; i < 5; i++) {
      const fd = fs.openSync(path.join(input.root, `collector-checkpoint-total_${i}.json`), "w");
      fs.ftruncateSync(fd, HISTORY_LIMITS.checkpoint); fs.closeSync(fd);
    }
    expect(() => dryRunHistoricalRepair(input)).toThrow("size_limit");
    expect(() => projectProjection(Array.from({ length: HISTORY_LIMITS.bindings + 1 }, () => ({ folder: "C:\\A", projectKey: "a" })))).toThrow("size_limit");
  });
  it("supports a read-only preview without destinations", async () => {
    const input = fixture();
    const result = await runHistoryRepairCli(["--root", input.root, "--source", input.source, "--registry", input.registry]);
    expect(result).toMatchObject({ validated: true, counts: { changed: 1, unknownProject: 0, unknownSeat: 1 } });
    expect(fs.existsSync(input.candidate)).toBe(false); expect(fs.existsSync(input.manifest)).toBe(false);
  });
  it("requires explicit CLI inputs and defaults to dry-run, with bounded console shape", async () => {
    await expect(runHistoryRepairCli([])).rejects.toThrow("invalid_arguments");
    const input = fixture();
    const args = Object.entries(input).filter(([key]) => ["root", "source", "registry", "candidate", "manifest"].includes(key)).flatMap(([key, value]) => [`--${key}`, value]);
    const result = await runHistoryRepairCli(args);
    expect(JSON.stringify(result)).not.toContain(input.root);
    expect(JSON.stringify(result)).not.toContain("session");
    expect(result).toMatchObject({ validated: true, counts: { changed: 1 } });
  });
});
