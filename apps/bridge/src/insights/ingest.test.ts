import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AntigravityCollector,
  ClaudeCollector,
  CodexCollector,
  GrokCollector,
  MuseCollector,
  OpenCodeCollector,
} from "./collectors/index.js";
import type { CollectorCheckpoint, CollectorResult, HarnessCollector, UsageEvent } from "./collectors/types.js";
import { FactsStore } from "./facts.js";
import { ingestUsage } from "./ingest.js";

const fixturesDir = path.resolve(__dirname, "collectors", "fixtures");

const roots: string[] = [];

function scratchDir(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

function storeAt(root: string): FactsStore {
  return new FactsStore({
    allowedRoot: root,
    appDataDir: root,
  });
}

function checkpointPath(root: string, harness: string): string {
  return path.join(root, "insights", `collector-checkpoint-${harness}.json`);
}

function savedInput(root: string, harness: string): Omit<CollectorCheckpoint, "scheduling"> {
  const { scheduling: _scheduling, ...input } = JSON.parse(fs.readFileSync(checkpointPath(root, harness), "utf8")) as CollectorCheckpoint;
  return input;
}

function emptyResult(harness: string, events: CollectorResult["events"] = []): CollectorResult {
  return {
    harness,
    events,
    checkpoint: { version: 1, files: {} },
    scannedFiles: 0,
    errors: [],
  };
}

function sampleEvent(id: string, harness: string): UsageEvent {
  return {
    eventId: `00000000-0000-0000-0000-${id.padStart(12, "0")}`,
    harness,
    sessionId: "sess-fixed",
    turnId: `turn-${id}`,
    recordedAt: "2026-10-01T12:00:00.000Z",
    observedModel: null,
    requestedModel: null,
    cwd: null,
    projectKey: null,
    seatId: null,
    tokens: {
      input: 1,
      output: 1,
      cacheRead: null,
      cacheWrite: null,
      reasoning: null,
      total: 2,
    },
    rawUnits: "tokens",
    sourceFile: "fixed.jsonl",
    sourceOffset: Number(id),
  };
}

function checkpointWith(name: string, offset: number): CollectorCheckpoint {
  return {
    version: 1,
    files: { [name]: { offset, fingerprint: name, mtimeMs: offset } },
  };
}

function seedCheckpoint(root: string, harness: string, checkpoint: CollectorCheckpoint): Buffer {
  const file = checkpointPath(root, harness);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(checkpoint)}\n`, "utf8");
  return fs.readFileSync(file);
}

function fixtureHomes(root: string): {
  claude: ClaudeCollector;
  codex: CodexCollector;
  antigravity: AntigravityCollector;
  grok: GrokCollector;
  opencode: OpenCodeCollector;
  muse: MuseCollector;
} {
  const claudeHome = path.join(root, "homes", "marker-not-for-report", "claude");
  const codexHome = path.join(root, "homes", "codex");
  const antigravityHome = path.join(root, "homes", "antigravity");
  const grokHome = path.join(root, "homes", "grok");
  const opencodeHome = path.join(root, "homes", "opencode");
  const museHome = path.join(root, "homes", "muse");

  fs.mkdirSync(path.join(claudeHome, "projects", "demo"), { recursive: true });
  fs.copyFileSync(
    path.join(fixturesDir, "claude-authentic.jsonl"),
    path.join(claudeHome, "projects", "demo", "sess-1.jsonl"),
  );
  fs.mkdirSync(path.join(codexHome, "sessions", "2026", "10", "01"), { recursive: true });
  fs.copyFileSync(
    path.join(fixturesDir, "codex-authentic.jsonl"),
    path.join(codexHome, "sessions", "2026", "10", "01", "rollout-1.jsonl"),
  );
  fs.mkdirSync(path.join(antigravityHome, "atlas-usage"), { recursive: true });
  fs.copyFileSync(
    path.join(fixturesDir, "antigravity-authentic.json"),
    path.join(antigravityHome, "atlas-usage", "session.json"),
  );
  const grokSession = path.join(grokHome, "sessions", "cwd", "750eb7ff-2043-480f-8c15-98281880b961");
  fs.mkdirSync(grokSession, { recursive: true });
  fs.copyFileSync(path.join(fixturesDir, "grok-authentic.jsonl"), path.join(grokSession, "events.jsonl"));
  fs.mkdirSync(opencodeHome, { recursive: true });
  fs.mkdirSync(museHome, { recursive: true });

  return {
    claude: new ClaudeCollector(claudeHome),
    codex: new CodexCollector(codexHome),
    antigravity: new AntigravityCollector(antigravityHome),
    grok: new GrokCollector(grokHome),
    opencode: new OpenCodeCollector(opencodeHome),
    muse: new MuseCollector(museHome),
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("usage ingest", () => {
  it("appends fixture facts once, then a second run adds nothing because checkpoints and dedup hold", async () => {
    const root = scratchDir("ingest-marker-not-for-report-");
    const facts = storeAt(root);
    const homes = fixtureHomes(root);
    let claudeCalls = 0;
    let secondClaudeEvents = -1;
    let secondSawCheckpoint = false;
    const claude: HarnessCollector = {
      harness: "claude",
      supports: homes.claude.supports,
      async collect(options) {
        claudeCalls += 1;
        const result = await homes.claude.collect(options);
        if (claudeCalls === 2) {
          secondClaudeEvents = result.events.length;
          secondSawCheckpoint = Object.keys(options.checkpoint?.files ?? {}).length > 0;
        }
        return result;
      },
    };
    const collectors = [claude, homes.codex, homes.antigravity, homes.grok, homes.opencode, homes.muse];

    const first = await ingestUsage({ factsStore: facts, collectors });
    const firstTotal = facts.getStats().totalEvents;
    expect(firstTotal).toBeGreaterThan(0);
    expect(first.partial).toBe(false);
    expect(first.harnesses.find((row) => row.harness === "claude")?.state).toBe("ok");
    expect(first.harnesses.find((row) => row.harness === "muse")?.state).toBe("unsupported");
    expect(first.harnesses.find((row) => row.harness === "opencode")?.state).toBe("unsupported");
    expect(JSON.stringify(first)).not.toContain("marker-not-for-report");
    expect(JSON.stringify(first)).not.toContain(".jsonl");
    const saved = fs.readFileSync(checkpointPath(root, "claude"), "utf8");
    expect(saved).toContain("marker-not-for-report");

    const second = await ingestUsage({ factsStore: facts, collectors });
    expect(secondClaudeEvents).toBe(0);
    expect(secondSawCheckpoint).toBe(true);
    expect(second.partial).toBe(false);
    expect(second.harnesses.reduce((sum, row) => sum + row.appended, 0)).toBe(0);
    expect(facts.getStats().totalEvents).toBe(firstTotal);

    for (const name of fs.readdirSync(path.join(root, "insights"))) {
      if (name.startsWith("collector-checkpoint-")) fs.rmSync(path.join(root, "insights", name));
    }
    const third = await ingestUsage({ factsStore: facts, collectors });
    expect(third.harnesses.find((row) => row.harness === "claude")?.appended).toBe(0);
    expect(facts.getStats().totalEvents).toBe(firstTotal);
  });

  it("keeps the other harness facts when one collector throws, and hides the error text", async () => {
    const root = scratchDir("ingest-throw-");
    const facts = storeAt(root);
    const homes = fixtureHomes(root);
    const throwing: HarnessCollector = {
      harness: "codex",
      supports: [],
      async collect() {
        throw new Error("C:\\Users\\dev\\.claude\\secret.jsonl marker-not-for-report");
      },
    };

    const report = await ingestUsage({
      factsStore: facts,
      collectors: [homes.claude, throwing, homes.muse],
    });

    expect(facts.getStats().totalEvents).toBeGreaterThan(0);
    expect(facts.query({ harness: "claude" }).length).toBeGreaterThan(0);
    expect(report.harnesses.find((row) => row.harness === "codex")).toEqual({
      harness: "codex",
      state: "failed",
      reason: "collector_failed",
      appended: 0,
      skipped: 0,
    });
    expect(report.harnesses.find((row) => row.harness === "claude")?.state).toBe("ok");
    expect(fs.existsSync(checkpointPath(root, "claude"))).toBe(true);
    expect(savedInput(root, "codex")).toEqual({ version: 1, files: {} });
    const text = JSON.stringify(report);
    expect(text).not.toContain("marker-not-for-report");
    expect(text).not.toContain("secret.jsonl");
    expect(text).not.toContain("dev");
  });

  it("runs one in-flight collect when a second call joins it", async () => {
    const root = scratchDir("ingest-flight-");
    const facts = storeAt(root);
    let calls = 0;
    const collectors: HarnessCollector[] = [
      {
        harness: "claude",
        supports: [],
        async collect() {
          calls += 1;
          await new Promise((resolve) => setTimeout(resolve, 40));
          return emptyResult("claude");
        },
      },
    ];

    const [first, second] = await Promise.all([
      ingestUsage({ factsStore: facts, collectors }),
      ingestUsage({ factsStore: facts, collectors }),
    ]);

    expect(calls).toBe(1);
    expect(second).toEqual(first);
  });

  it("shares the monotonic time budget so a pending early collector does not starve the next collector", async () => {
    const root = scratchDir("ingest-time-");
    const facts = storeAt(root);
    const started: string[] = [];
    const collectors: HarnessCollector[] = [
      {
        harness: "claude",
        supports: [],
        async collect() {
          started.push("claude");
          await new Promise((resolve) => setTimeout(resolve, 80));
          return emptyResult("claude");
        },
      },
      {
        harness: "codex",
        supports: [],
        async collect() {
          started.push("codex");
          return emptyResult("codex");
        },
      },
    ];

    const report = await ingestUsage({ factsStore: facts, collectors, timeLimitMs: 20 });

    expect(started).toEqual(["claude", "codex"]);
    expect(report.partial).toBe(true);
    expect(report.harnesses.find((row) => row.harness === "claude")).toMatchObject({
      state: "partial",
      reason: "timed-out",
      appended: 0,
    });
    expect(report.harnesses.find((row) => row.harness === "codex")).toMatchObject({
      state: "ok",
      reason: null,
    });
    expect(JSON.stringify(report)).not.toContain("partially truncated");
  });

  it("returns while a collector is still pending, marks it timed-out, and ignores a late result", async () => {
    const root = scratchDir("ingest-hang-");
    const facts = storeAt(root);
    let releaseLate: ((result: CollectorResult) => void) | undefined;
    const collectors: HarnessCollector[] = [
      {
        harness: "codex",
        supports: [],
        async collect() {
          return {
            ...emptyResult("codex", [sampleEvent("1", "codex")]),
            checkpoint: checkpointWith("codex.jsonl", 1),
          };
        },
      },
      {
        harness: "claude",
        supports: [],
        collect() {
          return new Promise((resolve) => {
            releaseLate = resolve;
          });
        },
      },
    ];

    const startedAt = performance.now();
    const report = await ingestUsage({ factsStore: facts, collectors, timeLimitMs: 5 });

    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(report.partial).toBe(true);
    expect(report.harnesses.find((row) => row.harness === "claude")).toMatchObject({
      state: "partial",
      reason: "timed-out",
      appended: 0,
    });
    expect(report.harnesses.find((row) => row.harness === "claude")?.state).not.toBe("ok");
    expect(facts.query({ harness: "codex" })).toHaveLength(1);
    expect(facts.query({ harness: "claude" })).toHaveLength(0);
    expect(fs.existsSync(checkpointPath(root, "codex"))).toBe(true);
    expect(savedInput(root, "claude")).toEqual({ version: 1, files: {} });

    let nextRan = false;
    await ingestUsage({
      factsStore: facts,
      collectors: [
        {
          harness: "muse",
          supports: [],
          async collect() {
            nextRan = true;
            return emptyResult("muse");
          },
        },
      ],
    });
    expect(nextRan).toBe(true);

    releaseLate?.({
      ...emptyResult("claude", [sampleEvent("2", "claude")]),
      checkpoint: checkpointWith("late.jsonl", 9),
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(facts.query({ harness: "claude" })).toHaveLength(0);
    expect(facts.getStats().totalEvents).toBe(1);
    expect(savedInput(root, "claude")).toEqual({ version: 1, files: {} });
    expect(fs.readFileSync(checkpointPath(root, "codex"), "utf8")).not.toContain("late");
  }, 2_000);

  it("stores every event a capped collector already returned, then a later run appends nothing", async () => {
    const root = scratchDir("ingest-cap-");
    const facts = storeAt(root);
    const saved = checkpointWith("fixed.jsonl", 3);
    let codexCalls = 0;
    const collectors: HarnessCollector[] = [
      {
        harness: "claude",
        supports: [],
        async collect(options) {
          if (Object.keys(options.checkpoint?.files ?? {}).length > 0) {
            return { ...emptyResult("claude"), checkpoint: options.checkpoint ?? saved };
          }
          return {
            ...emptyResult("claude", [sampleEvent("1", "claude"), sampleEvent("2", "claude"), sampleEvent("3", "claude")]),
            checkpoint: saved,
          };
        },
      },
      {
        harness: "codex",
        supports: [],
        async collect() {
          codexCalls += 1;
          return emptyResult("codex");
        },
      },
    ];

    const first = await ingestUsage({ factsStore: facts, collectors, maxEvents: 2 });
    expect(first.partial).toBe(true);
    expect(first.harnesses.find((row) => row.harness === "claude")).toMatchObject({
      state: "partial",
      reason: "event_limit",
      appended: 3,
    });
    expect(first.harnesses.find((row) => row.harness === "codex")).toMatchObject({
      state: "partial",
      reason: "event_limit",
      appended: 0,
    });
    expect(codexCalls).toBe(0);
    expect(facts.getStats().totalEvents).toBe(3);
    expect(fs.existsSync(checkpointPath(root, "claude"))).toBe(true);

    const second = await ingestUsage({ factsStore: facts, collectors, maxEvents: 2 });
    expect(second.harnesses.reduce((sum, row) => sum + row.appended, 0)).toBe(0);
    expect(facts.getStats().totalEvents).toBe(3);
    expect(facts.query({ harness: "claude" }).map((event) => event.eventId).sort()).toEqual([
      sampleEvent("1", "claude").eventId,
      sampleEvent("2", "claude").eventId,
      sampleEvent("3", "claude").eventId,
    ]);
  });

  it("leaves a skipped harness checkpoint byte-for-byte unchanged when the event cap stops it", async () => {
    const root = scratchDir("ingest-skip-checkpoint-");
    const facts = storeAt(root);
    const seeded = seedCheckpoint(root, "codex", checkpointWith("codex-seed.jsonl", 7));
    let codexCalls = 0;
    const collectors: HarnessCollector[] = [
      {
        harness: "claude",
        supports: [],
        async collect() {
          return {
            ...emptyResult("claude", [sampleEvent("1", "claude"), sampleEvent("2", "claude"), sampleEvent("3", "claude")]),
            checkpoint: checkpointWith("claude-new.jsonl", 3),
          };
        },
      },
      {
        harness: "codex",
        supports: [],
        async collect() {
          codexCalls += 1;
          return { ...emptyResult("codex"), checkpoint: checkpointWith("codex-ran.jsonl", 99) };
        },
      },
    ];

    const report = await ingestUsage({ factsStore: facts, collectors, maxEvents: 2 });

    expect(report.harnesses.find((row) => row.harness === "codex")).toMatchObject({
      state: "partial",
      reason: "event_limit",
      appended: 0,
    });
    expect(codexCalls).toBe(0);
    expect(fs.readFileSync(checkpointPath(root, "codex")).equals(seeded)).toBe(true);
  });

  it("keeps the previous checkpoint when the replacement rename fails", async () => {
    const root = scratchDir("ingest-rename-");
    const facts = storeAt(root);
    let call = 0;
    const collectors: HarnessCollector[] = [
      {
        harness: "claude",
        supports: [],
        async collect() {
          call += 1;
          return {
            ...emptyResult("claude"),
            checkpoint: checkpointWith(call === 1 ? "kept.jsonl" : "replaced.jsonl", call),
          };
        },
      },
    ];

    const first = await ingestUsage({ factsStore: facts, collectors });
    expect(first.harnesses[0]?.state).toBe("ok");
    const file = checkpointPath(root, "claude");
    const before = fs.readFileSync(file, "utf8");
    expect(before).toContain("kept.jsonl");

    const rename = vi.spyOn(fs, "renameSync").mockImplementation(() => {
      const error = new Error("simulated busy") as NodeJS.ErrnoException;
      error.code = "EPERM";
      throw error;
    });
    try {
      const second = await ingestUsage({ factsStore: facts, collectors });
      expect(second.partial).toBe(true);
      expect(second.harnesses[0]).toMatchObject({ state: "partial", reason: "checkpoint_failed", appended: 0 });
      const after = fs.readFileSync(file, "utf8");
      expect(after).toBe(before);
      expect(JSON.parse(after)).toMatchObject({ files: { "kept.jsonl": { fingerprint: "kept.jsonl" } } });
    } finally {
      rename.mockRestore();
    }
  });

  it("does not advance checkpoints when the facts append is rejected", async () => {
    const root = scratchDir("ingest-append-");
    const facts = storeAt(root);
    vi.spyOn(facts, "appendEvents").mockImplementationOnce(() => {
      throw new Error("injected disk failure");
    });
    const homes = fixtureHomes(root);

    const report = await ingestUsage({ factsStore: facts, collectors: [homes.claude] });

    expect(report.harnesses[0]).toMatchObject({ state: "failed", reason: "append_failed", appended: 0 });
    expect(facts.getStats().totalEvents).toBe(0);
    expect(savedInput(root, "claude")).toEqual({ version: 1, files: {} });
    expect(JSON.stringify(report)).not.toContain("marker-not-for-report");
  });

  it("does not advance a checkpoint when a later append batch fails, and leaves the other harness alone", async () => {
    const root = scratchDir("ingest-batch-");
    const facts = storeAt(root);
    const seeded = seedCheckpoint(root, "claude", checkpointWith("claude-old.jsonl", 4));
    const claudeEvents = Array.from({ length: 1_025 }, (_, index) => sampleEvent(String(index + 1), "claude"));
    const codexEvent = sampleEvent("900001", "codex");
    const collectors: HarnessCollector[] = [
      {
        harness: "codex",
        supports: [],
        async collect() {
          return { ...emptyResult("codex", [codexEvent]), checkpoint: checkpointWith("codex-new.jsonl", 1) };
        },
      },
      {
        harness: "claude",
        supports: [],
        async collect() {
          return { ...emptyResult("claude", claudeEvents), checkpoint: checkpointWith("claude-new.jsonl", 1_025) };
        },
      },
    ];
    const realAppend = facts.appendEvents.bind(facts);
    const append = vi.spyOn(facts, "appendEvents").mockImplementation((events) => {
      const first = events[0];
      if (events.length < 1_024 && first?.harness === "claude") {
        throw new Error("second batch failed");
      }
      return realAppend(events);
    });

    try {
      const report = await ingestUsage({ factsStore: facts, collectors, maxEvents: 1_024 });
      expect(report.harnesses.find((row) => row.harness === "claude")?.state).not.toBe("ok");
      expect(report.harnesses.find((row) => row.harness === "claude")).toMatchObject({
        state: "failed",
        reason: "append_failed",
      });
      expect(savedInput(root, "claude")).toEqual(JSON.parse(seeded.toString()));
      expect(facts.query({ harness: "claude" })).toHaveLength(1_024);
      expect(facts.query({ harness: "codex" }).map((event) => event.eventId)).toEqual([codexEvent.eventId]);
      expect(report.harnesses.find((row) => row.harness === "codex")).toMatchObject({ state: "ok", appended: 1 });
      expect(fs.readFileSync(checkpointPath(root, "codex"), "utf8")).toContain("codex-new.jsonl");
      expect(JSON.stringify(report)).not.toContain("second batch failed");
    } finally {
      append.mockRestore();
    }
  });

  it("stores a fixture cwd inside a registered seat with that project and seat, and leaves an outside cwd null", async () => {
    const root = scratchDir("ingest-seat-");
    const seat = fs.mkdtempSync(path.join(os.tmpdir(), "ingest-seat-folder-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ingest-outside-cwd-"));
    roots.push(seat, outside);
    const inside = path.join(seat, "nested");
    fs.mkdirSync(inside, { recursive: true });
    const home = path.join(root, "antigravity-home");
    const usageDir = path.join(home, "atlas-usage");
    fs.mkdirSync(usageDir, { recursive: true });
    fs.writeFileSync(
      path.join(usageDir, "inside.json"),
      JSON.stringify({
        session_id: "inside-sess",
        cwd: inside,
        timestamp: "2026-10-04T00:00:00.000Z",
        context_window: { total_input_tokens: 3, total_output_tokens: 1 },
      }),
    );
    fs.writeFileSync(
      path.join(usageDir, "outside.json"),
      JSON.stringify({
        session_id: "outside-sess",
        cwd: outside,
        timestamp: "2026-10-04T00:00:01.000Z",
        context_window: { total_input_tokens: 4, total_output_tokens: 1 },
      }),
    );

    const facts = storeAt(root);
    const report = await ingestUsage({
      factsStore: facts,
      collectors: [new AntigravityCollector(home)],
      registeredWorktrees: [
        { projectKey: "meridian", seatId: "w8", folder: seat, harness: "antigravity" },
      ],
    });

    const stored = facts.query({});
    const insideEvent = stored.find((event) => event.sessionId === "inside-sess");
    const outsideEvent = stored.find((event) => event.sessionId === "outside-sess");
    expect(insideEvent?.projectKey).toBe("meridian");
    expect(insideEvent?.seatId).toBe("w8");
    expect(outsideEvent?.projectKey).toBeNull();
    expect(outsideEvent?.seatId).toBeNull();
    expect(report.harnesses[0]).toMatchObject({ state: "ok", appended: 2 });
    expect(JSON.stringify(report)).not.toContain(seat);
    expect(JSON.stringify(report)).not.toContain(outside);
  });

  it("appends the valid events when one event is invalid, reports skipped 1, stays ok, and advances the checkpoint", async () => {
    const root = scratchDir("ingest-skip-");
    const facts = storeAt(root);
    const good = sampleEvent("1", "claude");
    const bad = { ...sampleEvent("2", "claude"), sessionId: "x".repeat(513) };
    const report = await ingestUsage({
      factsStore: facts,
      collectors: [
        {
          harness: "claude",
          supports: [],
          async collect() {
            return { ...emptyResult("claude", [good, bad]), checkpoint: checkpointWith("claude-new.jsonl", 2) };
          },
        },
      ],
    });

    expect(facts.query({ harness: "claude" }).map((event) => event.eventId)).toEqual([good.eventId]);
    expect(report.harnesses[0]).toMatchObject({
      state: "ok",
      reason: "invalid_event",
      appended: 1,
      skipped: 1,
    });
    expect(fs.readFileSync(checkpointPath(root, "claude"), "utf8")).toContain("claude-new.jsonl");
    expect(JSON.stringify(report)).not.toContain("bounded string");
    expect(JSON.stringify(report)).not.toContain("x".repeat(40));
  });

  it("does not advance the checkpoint when a valid event beside an invalid one is rejected", async () => {
    const root = scratchDir("ingest-skip-reject-");
    const facts = storeAt(root);
    const append = vi.spyOn(facts, "appendEvents").mockImplementationOnce(() => {
      throw new Error("injected disk failure");
    });
    const good = sampleEvent("1", "claude");
    const bad = { ...sampleEvent("2", "claude"), sessionId: "" };
    const report = await ingestUsage({
      factsStore: facts,
      collectors: [
        {
          harness: "claude",
          supports: [],
          async collect() {
            return { ...emptyResult("claude", [bad, good]), checkpoint: checkpointWith("should-not-land.jsonl", 2) };
          },
        },
      ],
    });

    expect(report.harnesses[0]).toMatchObject({ state: "failed", reason: "append_failed" });
    expect(append).toHaveBeenCalledExactlyOnceWith([good]);
    expect(savedInput(root, "claude")).toEqual({ version: 1, files: {} });
    expect(facts.getStats().totalEvents).toBe(0);
    expect(JSON.stringify(report)).not.toContain("bounded string");
  });
});


describe("fair persisted harness scheduling", () => {
  it("rotates across fresh ingest instances even if the first harness always fills the event budget", async () => {
    const root = scratchDir("ingest-fair-");
    const calls: string[] = [];
    const collectors: HarnessCollector[] = ["claude", "codex", "grok"].map((harness, index) => ({
      harness, supports: [],
      async collect() {
        calls.push(harness);
        return emptyResult(harness, [sampleEvent(String(index + 1), harness)]);
      },
    }));
    for (let run = 0; run < 6; run++) await ingestUsage({ factsStore: storeAt(root), collectors, maxEvents: 1 });
    expect(calls).toEqual(["claude", "codex", "grok", "claude", "codex", "grok"]);
    expect(storeAt(root).getStats().totalEvents).toBe(3);
  });

  it("exposes bounded discovery and byte coverage as fixed public reasons", async () => {
    for (const coverageReason of ["discovery_limit", "byte_limit"] as const) {
      const report = await ingestUsage({ factsStore: storeAt(scratchDir("ingest-coverage-")), collectors: [{
        harness: "claude", supports: [], async collect() { return { ...emptyResult("claude"), coverageReason }; },
      }] });
      expect(report).toMatchObject({ partial: true, harnesses: [{ state: "partial", reason: coverageReason }] });
    }
  });

  it("preserves discovery and offsets but advances scheduling when all emitted rows are invalid", async () => {
    const root = scratchDir("ingest-invalid-only-");
    const original = seedCheckpoint(root, "claude", checkpointWith("kept.jsonl", 1));
    const report = await ingestUsage({ factsStore: storeAt(root), collectors: [{
      harness: "claude", supports: [], async collect() { return {
        ...emptyResult("claude", [{ ...sampleEvent("1", "claude"), sessionId: "" }]),
        checkpoint: { ...checkpointWith("new.jsonl", 2), discovery: { root: "fixture", stack: [] } },
      }; },
    }] });
    expect(report.harnesses[0]).toMatchObject({ skipped: 1, appended: 0 });
    expect(savedInput(root, "claude")).toEqual(JSON.parse(original.toString()));
    expect(JSON.parse(fs.readFileSync(checkpointPath(root, "claude"), "utf8")).scheduling).toMatchObject({ sequence: 1, nextHarness: "claude" });
  });
});


it("retries the same discovery page after an append failure instead of persisting its cursor", async () => {
  const root = scratchDir("ingest-discovery-failure-");
  const source = path.join(root, "home", "projects");
  fs.mkdirSync(source, { recursive: true });
  for (let i = 0; i < 2; i++) fs.writeFileSync(path.join(source, `${i}.jsonl`), JSON.stringify({
    type: "assistant", sessionId: String(i), timestamp: "2026-10-01T00:00:00Z",
    message: { id: String(i), usage: { input_tokens: 1, output_tokens: 1 } },
  }) + "\n");
  const collector = new ClaudeCollector(path.dirname(source));
  const files: string[][] = [];
  const paged: HarnessCollector = { harness: "claude", supports: collector.supports,
    async collect(options) {
      const result = await collector.collect({ ...options, maxFiles: 1 });
      files.push(result.events.map((event) => event.sourceFile));
      return result;
    },
  };
  const facts = storeAt(root);
  const rejected = vi.spyOn(facts, "appendEvents").mockImplementation(() => { throw new Error("fixture append rejection"); });
  try {
    const failed = await ingestUsage({ factsStore: facts, collectors: [paged] });
    expect(failed.harnesses[0]).toMatchObject({ state: "failed", reason: "append_failed" });
    expect(savedInput(root, "claude")).toEqual({ version: 1, files: {} });
  } finally { rejected.mockRestore(); }
  await ingestUsage({ factsStore: facts, collectors: [paged] });
  expect(files[1]).toEqual(files[0]);
  await ingestUsage({ factsStore: facts, collectors: [paged] });
  expect(files[2]).not.toEqual(files[0]);
  expect(facts.getStats().totalEvents).toBe(2);
});


describe("failed attempts do not starve later valid harnesses", () => {
  it.each(["invalid-only", "collector-errors", "append-failure"])("rotates after %s without advancing failed input offsets", async (kind) => {
    const root = scratchDir("ingest-failed-fairness-");
    const source = path.join(root, "home", "projects");
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, "one.jsonl"), JSON.stringify({ type: "assistant",
      sessionId: kind === "append-failure" ? "valid" : "s".repeat(513), timestamp: "2026-10-01T00:00:00Z",
      message: { id: "one", usage: { input_tokens: 1, output_tokens: 1 } },
    }) + "\n");
    const prior: CollectorCheckpoint = { ...checkpointWith("kept.jsonl", 3),
      discovery: { root: source, stack: [{ directory: source, index: 0 }] },
      cumulativeCounters: { saved: { input: 9, output: 10 } },
    };
    seedCheckpoint(root, "claude", prior);
    const calls: string[] = [];
    const collectors: HarnessCollector[] = [
      { harness: "claude", supports: [], async collect(options) {
        calls.push("claude");
        const result = await new ClaudeCollector(path.dirname(source)).collect(options);
        return kind === "collector-errors" ? { ...result, errors: ["fixture error"] } : result;
      } },
      { harness: "codex", supports: [], async collect() {
        calls.push("codex");
        return emptyResult("codex", [sampleEvent("2", "codex")]);
      } },
    ];
    const facts = storeAt(root);
    const append = facts.appendEvents.bind(facts);
    const rejection = vi.spyOn(facts, "appendEvents").mockImplementation((events) => {
      if (kind === "append-failure" && events[0]?.harness === "claude") throw new Error("fixture append failure");
      return append(events);
    });
    try {
      for (let run = 0; run < 3; run++) await ingestUsage({ factsStore: facts, collectors, maxEvents: 1 });
      expect(calls.slice(0, 2)).toEqual(["claude", "codex"]);
      expect(facts.query({ harness: "codex" })).toHaveLength(1);
      expect(facts.query({ harness: "claude" })).toHaveLength(0);
      const persisted = JSON.parse(fs.readFileSync(checkpointPath(root, "claude"), "utf8")) as CollectorCheckpoint;
      expect(persisted.files).toEqual(prior.files);
      expect(persisted.discovery).toEqual(prior.discovery);
      expect(persisted.cumulativeCounters).toEqual(prior.cumulativeCounters);
      expect(persisted.scheduling?.nextHarness).toBe("codex");
    } finally { rejection.mockRestore(); }
  });
});
describe("multi-source ingest", () => {
  const CLAUDE_SESSION = "0dfc88db-3be6-44ae-94d4-0f3818719924";
  const CODEX_SESSION = "01a0f289-b9b4-7733-85bc-8225d5fab8b2";
  const CODEX_THREAD = "01a0f5e0-2af1-7fc0-b4aa-489175e17bc3";

  function claudeHome(root: string, name: string, sessionId: string | null): string {
    const home = path.join(root, "homes", name);
    const dir = path.join(home, "projects", "demo");
    fs.mkdirSync(dir, { recursive: true });
    let text = fs.readFileSync(path.join(fixturesDir, "claude-authentic.jsonl"), "utf8");
    if (sessionId) text = text.replaceAll(CLAUDE_SESSION, sessionId);
    fs.writeFileSync(path.join(dir, "sess-1.jsonl"), text, "utf8");
    return home;
  }

  function codexHome(root: string, name: string, ids: { session: string; thread: string } | null): string {
    const home = path.join(root, "homes", name);
    const dir = path.join(home, "sessions", "2026", "10", "01");
    fs.mkdirSync(dir, { recursive: true });
    let text = fs.readFileSync(path.join(fixturesDir, "codex-authentic.jsonl"), "utf8");
    if (ids) text = text.replaceAll(CODEX_SESSION, ids.session).replaceAll(CODEX_THREAD, ids.thread);
    fs.writeFileSync(path.join(dir, "rollout-1.jsonl"), text, "utf8");
    return home;
  }

  function source(harness: string, sourceId: string, home: string | null, adopt: boolean) {
    return {
      harness,
      sourceId,
      ...(home ? { harnessHome: home } : {}),
      adoptLegacyCheckpoint: adopt,
      unavailable: home === null,
    };
  }

  function sourceCheckpointPath(root: string, harness: string, sourceId: string): string {
    const safe = sourceId.toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 64);
    return path.join(root, "insights", `collector-checkpoint-${harness}--${safe}.json`);
  }

  function readCheckpoint(file: string): CollectorCheckpoint {
    return JSON.parse(fs.readFileSync(file, "utf8")) as CollectorCheckpoint;
  }

  it("progresses two claude and two codex homes with overlapping names, a duplicate root, and missing homes", async () => {
    const root = scratchDir("ingest-multisource-");
    const facts = storeAt(root);
    const homeA = claudeHome(root, "claude-a", null);
    const homeB = claudeHome(root, "claude-b", "11111111-2222-4333-8444-555555555555");
    const homeC = codexHome(root, "codex-c", null);
    const homeD = codexHome(root, "codex-d", {
      session: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      thread: "ffffffff-0000-4111-8222-333333333333",
    });
    const countA = (await new ClaudeCollector(homeA).collect({})).events.length;
    const countB = (await new ClaudeCollector(homeB).collect({})).events.length;
    const countC = (await new CodexCollector(homeC).collect({})).events.length;
    const countD = (await new CodexCollector(homeD).collect({})).events.length;
    expect(countA).toBeGreaterThan(0);
    expect(countB).toBe(countA);
    expect(countC).toBeGreaterThan(0);
    expect(countD).toBe(countC);

    const sources = [
      source("claude", "claude_personal", homeA, true),
      source("claude", "claude_personal_2", homeB, false),
      source("claude", "claude_duplicate", homeA, false),
      source("claude", "claude_work", null, false),
      source("codex", "codex_personal", homeC, true),
      source("codex", "codex_work_1", homeD, false),
      source("codex", "codex_down", null, false),
    ];
    const first = await ingestUsage({ factsStore: facts, sources });
    expect(first.partial).toBe(true);
    const claude = first.harnesses.find((row) => row.harness === "claude");
    const codex = first.harnesses.find((row) => row.harness === "codex");
    // The duplicate root re-scans homeA but its events dedupe: no double count.
    expect(claude).toMatchObject({ state: "partial", reason: "source_unavailable", appended: countA + countB });
    expect(codex).toMatchObject({ state: "partial", reason: "source_unavailable", appended: countC + countD });
    expect(facts.getStats().totalEvents).toBe(countA + countB + countC + countD);

    // Every eligible source checkpoints on its own file; overlapping relative
    // filenames in homeA and homeB cannot replace each other.
    for (const file of [
      checkpointPath(root, "claude"),
      sourceCheckpointPath(root, "claude", "claude_personal_2"),
      sourceCheckpointPath(root, "claude", "claude_duplicate"),
      checkpointPath(root, "codex"),
      sourceCheckpointPath(root, "codex", "codex_work_1"),
    ]) {
      expect(fs.existsSync(file)).toBe(true);
      expect(Object.keys(readCheckpoint(file).files).length).toBeGreaterThan(0);
    }
    expect(fs.existsSync(sourceCheckpointPath(root, "claude", "claude_work"))).toBe(false);
    expect(fs.existsSync(sourceCheckpointPath(root, "codex", "codex_down"))).toBe(false);
    const text = JSON.stringify(first);
    expect(text).not.toContain("claude-a");
    expect(text).not.toContain("rollout-1.jsonl");

    const second = await ingestUsage({ factsStore: facts, sources });
    expect(second.harnesses.reduce((sum, row) => sum + row.appended, 0)).toBe(0);
    expect(facts.getStats().totalEvents).toBe(countA + countB + countC + countD);
    expect(second.harnesses.find((row) => row.harness === "claude")?.reason).toBe("source_unavailable");
  });

  it("dedupes copied history across roots while each source checkpoint advances", async () => {
    // Event identity comes from native session/turn content, not from the
    // source root: identical history copied to two homes yields identical
    // event ids, so the facts store keeps one copy. Source identity only
    // tracks per-root resume offsets, which still advance independently.
    const root = scratchDir("ingest-copied-");
    const facts = storeAt(root);
    const homeE = claudeHome(root, "claude-e", null);
    const homeF = claudeHome(root, "claude-f", null);
    const baseline = (await new ClaudeCollector(homeE).collect({})).events.length;
    expect(baseline).toBeGreaterThan(0);

    const report = await ingestUsage({
      factsStore: facts,
      sources: [source("claude", "claude_personal", homeE, true), source("claude", "claude_personal_2", homeF, false)],
    });
    expect(report.harnesses.find((row) => row.harness === "claude")).toMatchObject({ state: "ok", appended: baseline });
    expect(facts.getStats().totalEvents).toBe(baseline);
    expect(Object.keys(readCheckpoint(checkpointPath(root, "claude")).files).length).toBeGreaterThan(0);
    const other = sourceCheckpointPath(root, "claude", "claude_personal_2");
    expect(Object.keys(readCheckpoint(other).files).length).toBeGreaterThan(0);
  });

  it("adopts the legacy checkpoint for a known home without skipping an unseen one", async () => {
    const root = scratchDir("ingest-migrate-");
    const facts = storeAt(root);
    const homeA = claudeHome(root, "claude-a", null);
    const homeB = claudeHome(root, "claude-b", "22222222-3333-4444-8555-666666666666");
    const countA = (await new ClaudeCollector(homeA).collect({})).events.length;
    const countB = (await new ClaudeCollector(homeB).collect({})).events.length;

    const legacy = await ingestUsage({ factsStore: facts, sources: [source("claude", "claude:default", homeA, true)] });
    expect(legacy.harnesses.find((row) => row.harness === "claude")).toMatchObject({ state: "ok", appended: countA });

    const migrated = await ingestUsage({
      factsStore: facts,
      sources: [
        source("claude", "claude_personal", homeA, true),
        source("claude", "claude_personal_2", homeB, false),
      ],
    });
    expect(migrated.harnesses.find((row) => row.harness === "claude")).toMatchObject({ state: "ok", appended: countB });
    expect(facts.getStats().totalEvents).toBe(countA + countB);

    const again = await ingestUsage({
      factsStore: facts,
      sources: [
        source("claude", "claude_personal", homeA, true),
        source("claude", "claude_personal_2", homeB, false),
      ],
    });
    expect(again.harnesses.reduce((sum, row) => sum + row.appended, 0)).toBe(0);
  });

  it("advances fair scheduling cursors on every attempted source", async () => {
    const root = scratchDir("ingest-fair-");
    const facts = storeAt(root);
    const emptyA = path.join(root, "homes", "empty-a");
    const emptyB = path.join(root, "homes", "empty-b");
    fs.mkdirSync(emptyA, { recursive: true });
    fs.mkdirSync(emptyB, { recursive: true });
    const sources = [
      source("claude", "claude_personal", emptyA, true),
      source("claude", "claude_personal_2", emptyB, false),
    ];
    await ingestUsage({ factsStore: facts, sources });
    const firstA = readCheckpoint(checkpointPath(root, "claude")).scheduling;
    const firstB = readCheckpoint(sourceCheckpointPath(root, "claude", "claude_personal_2")).scheduling;
    expect(firstA?.nextSource).toBe("claude_personal_2");
    expect(firstB?.nextSource).toBe("claude_personal");
    await ingestUsage({ factsStore: facts, sources });
    const secondA = readCheckpoint(checkpointPath(root, "claude")).scheduling;
    expect(secondA?.sequence).toBeGreaterThan(firstA?.sequence ?? 0);
  });
});
