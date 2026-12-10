import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AntigravityCollector, ClaudeCollector, CodexCollector, GrokCollector } from "./index.js";
import type { CollectorCheckpoint, DiscoveryCursor } from "./types.js";
import { discoverFiles, readIncrementalLines } from "./util.js";

const roots: string[] = [];
function home() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fair-discovery-"));
  roots.push(root);
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function claudeLine(id: string, cwd?: string) {
  return JSON.stringify({ type: "assistant", sessionId: id, timestamp: "2026-10-01T00:00:00Z",
    ...(cwd ? { cwd } : {}), message: { id, model: "claude", usage: { input_tokens: 1, output_tokens: 2 } } }) + "\n";
}

describe("fair bounded discovery", () => {
  it.each(["claude", "codex"])("%s visits more than 200 nested files across restarted runs despite a growing early file", async (harness) => {
    const root = home();
    const base = path.join(root, harness === "claude" ? "projects" : "sessions");
    for (let i = 0; i < 215; i++) {
      const dir = path.join(base, String(Math.floor(i / 25)).padStart(2, "0"), "nested");
      fs.mkdirSync(dir, { recursive: true });
      const text = harness === "claude" ? claudeLine(String(i)) : JSON.stringify({ type: "token_usage_record",
        timestamp: "2026-10-01T00:00:00Z", payload: { session_id: String(i), turn_id: String(i),
          usage: { input_tokens: 1, output_tokens: 2 } } }) + "\n";
      fs.writeFileSync(path.join(dir, `${i}.jsonl`), text);
    }
    let checkpoint: CollectorCheckpoint | undefined;
    const seen = new Set<string>();
    for (let run = 0; run < 5; run++) {
      const collector = harness === "claude" ? new ClaudeCollector(root) : new CodexCollector(root);
      const result = await collector.collect({ ...(checkpoint ? { checkpoint } : {}) });
      if (run === 0) expect(result.coverageReason).toBe("discovery_limit");
      expect(result.scannedFiles).toBeLessThanOrEqual(200);
      for (const event of result.events) seen.add(event.sessionId);
      checkpoint = JSON.parse(JSON.stringify(result.checkpoint));
      const busy = harness === "claude" ? claudeLine(`busy-${run}`) : JSON.stringify({ type: "token_usage_record",
        timestamp: "2026-10-01T00:00:00Z", payload: { session_id: "0", turn_id: `busy-${run}`,
          usage: { input_tokens: 1, output_tokens: 2 } } }) + "\n";
      fs.appendFileSync(path.join(base, "00", "nested", "0.jsonl"), busy);
    }
    for (let i = 0; i < 215; i++) expect(seen.has(String(i))).toBe(true);
  });

  it("preserves Claude cwd and most-specific worktree on byte-limited resumed reads without later metadata", async () => {
    const root = home();
    const base = path.join(root, "projects");
    fs.mkdirSync(base);
    const cwd = path.join(root, "project", "w2", "src");
    const metadata = JSON.stringify({ type: "user", cwd }) + "\n";
    fs.writeFileSync(path.join(base, "session.jsonl"), metadata + claudeLine("later"));
    const collector = new ClaudeCollector(root);
    const registeredWorktrees = [
      { folder: path.join(root, "project"), projectKey: "parent", seatId: "root", harness: "claude" },
      { folder: path.join(root, "project", "w2"), projectKey: "child", seatId: "w2", harness: "claude" },
    ];
    const first = await collector.collect({ maxBytesPerFile: Buffer.byteLength(metadata), registeredWorktrees });
    expect(first.coverageReason).toBe("byte_limit");
    const second = await new ClaudeCollector(root).collect({ checkpoint: JSON.parse(JSON.stringify(first.checkpoint)), registeredWorktrees });
    expect(second.events).toHaveLength(1);
    expect(second.events[0]).toMatchObject({ cwd, projectKey: "child", seatId: "w2" });
  });
});


describe("discovery changes and bounds", () => {
  it.each(["grok", "antigravity"])("%s rotates discovery beyond the default file cap", async (harness) => {
    const root = home();
    for (let i = 0; i < 205; i++) {
      const file = harness === "grok" ? path.join(root, "sessions", "cwd", String(i), "events.jsonl")
        : path.join(root, "atlas-usage", `${i}.json`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, harness === "grok" ? JSON.stringify({ type: "turn_started", session_id: String(i), turn_number: 1,
        ts: "2026-10-01T00:00:00Z", model_id: "grok" }) + "\n" : JSON.stringify({ session_id: String(i),
        context_window: { current_usage: { input_tokens: 1, output_tokens: 2 } } }));
    }
    let checkpoint: CollectorCheckpoint | undefined;
    const seen = new Set<string>();
    for (let run = 0; run < 3; run++) {
      const collector = harness === "grok" ? new GrokCollector(root) : new AntigravityCollector(root);
      const result = await collector.collect({ ...(checkpoint ? { checkpoint } : {}) });
      expect(result.scannedFiles).toBeLessThanOrEqual(200);
      for (const event of result.events) seen.add(event.sessionId);
      checkpoint = JSON.parse(JSON.stringify(result.checkpoint));
    }
    expect(seen.size).toBe(205);
  });

  it("recovers removed cursor directories and discovers added files and rewritten sessions without stale attribution", async () => {
    const root = home();
    const base = path.join(root, "projects");
    for (const dir of ["a", "b", "c"]) {
      fs.mkdirSync(path.join(base, dir), { recursive: true });
      fs.writeFileSync(path.join(base, dir, "one.jsonl"), claudeLine(dir, path.join(root, dir)));
    }
    const collector = new ClaudeCollector(root);
    const first = await collector.collect({ maxFiles: 1 });
    const firstFile = first.events[0]!.sourceFile;
    fs.rmSync(path.dirname(firstFile), { recursive: true });
    fs.writeFileSync(path.join(base, "added.jsonl"), claudeLine("added"));
    let checkpoint = JSON.parse(JSON.stringify(first.checkpoint)) as CollectorCheckpoint;
    const seen = new Set<string>();
    for (let run = 0; run < 10; run++) {
      const result = await new ClaudeCollector(root).collect({ maxFiles: 1, checkpoint });
      for (const event of result.events) seen.add(event.sessionId);
      checkpoint = JSON.parse(JSON.stringify(result.checkpoint));
    }
    expect(seen.has("added")).toBe(true);
    const survivor = Object.keys(checkpoint.files).find((file) => fs.existsSync(file) && file !== path.join(base, "added.jsonl"))!;
    fs.writeFileSync(survivor, claudeLine("replacement"));
    let replacement;
    for (let run = 0; run < 10; run++) {
      const result = await collector.collect({ maxFiles: 1, checkpoint });
      replacement ??= result.events.find((event) => event.sessionId === "replacement");
      checkpoint = JSON.parse(JSON.stringify(result.checkpoint));
    }
    expect(replacement).toMatchObject({ cwd: null, projectKey: null, seatId: null });
  });

  it("bounds total bytes and progresses past a busy file, then skips unchanged transcript reads", async () => {
    const root = home();
    const base = path.join(root, "projects");
    fs.mkdirSync(base);
    for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(base, `${i}.jsonl`), claudeLine(String(i)));
    let checkpoint: CollectorCheckpoint | undefined;
    const seen = new Set<string>();
    const cap = Buffer.byteLength(claudeLine("0"));
    for (let run = 0; run < 5; run++) {
      const result = await new ClaudeCollector(root).collect({ maxBytesPerRun: cap, ...(checkpoint ? { checkpoint } : {}) });
      for (const event of result.events) seen.add(event.sessionId);
      checkpoint = JSON.parse(JSON.stringify(result.checkpoint));
    }
    expect(seen).toEqual(new Set(["0", "1", "2"]));
    const file = path.join(base, "0.jsonl");
    const unchanged = readIncrementalLines(file, checkpoint!.files[file], cap, root);
    expect(unchanged).toMatchObject({ bytesRead: 0, partial: false, lines: [] });
  });

  it("does not read an oversized Antigravity document or reparse an unchanged one", async () => {
    const root = home();
    const base = path.join(root, "atlas-usage");
    fs.mkdirSync(base);
    const small = path.join(base, "small.json");
    fs.writeFileSync(small, JSON.stringify({ session_id: "small", context_window: { current_usage: { input_tokens: 2 } } }));
    fs.writeFileSync(path.join(base, "large.json"), " ".repeat(1000));
    const collector = new AntigravityCollector(root);
    const first = await collector.collect({ maxBytesPerFile: 500 });
    expect(first.coverageReason).toBe("byte_limit");
    expect(first.events).toHaveLength(1);
    expect(first.checkpoint.files[path.join(base, "large.json")]).toBeUndefined();
    const spy = vi.spyOn(fs, "readSync");
    try {
      const second = await collector.collect({ checkpoint: first.checkpoint, maxBytesPerFile: 500 });
      expect(second.events).toHaveLength(0);
      // Only fixed-size fingerprint reads; neither source document is reread.
      expect(spy.mock.calls.every((call) => call[1].byteLength <= 256)).toBe(true);
    } finally { spy.mockRestore(); }
  });

  it("returns an explicit time limit without scanning when its cooperative budget is zero", async () => {
    const root = home();
    fs.mkdirSync(path.join(root, "projects"));
    fs.writeFileSync(path.join(root, "projects", "one.jsonl"), claudeLine("one"));
    const result = await new ClaudeCollector(root).collect({ timeLimitMs: 0 });
    expect(result).toMatchObject({ coverageReason: "time_limit", scannedFiles: 0, events: [] });
  });
});


it("retains Codex session metadata and cumulative counters across resumed reads and clears metadata on replacement", async () => {
  const root = home();
  const base = path.join(root, "sessions");
  fs.mkdirSync(base);
  const file = path.join(base, "rollout.jsonl");
  const cwd = path.join(root, "project", "w2", "src");
  const metadata = JSON.stringify({ payload: { type: "thread_settings_applied", cwd, thread_settings: { model: "configured" } } }) + "\n";
  const usage = (turn: string, input: number) => JSON.stringify({ type: "cumulative_report", timestamp: "2026-10-01T00:00:00Z",
    payload: { session_id: "session", turn_id: turn, cumulative_input: input, cumulative_output: input } }) + "\n";
  fs.writeFileSync(file, metadata + usage("one", 5));
  const registeredWorktrees = [
    { folder: path.join(root, "project"), projectKey: "parent", seatId: "root", harness: "codex" },
    { folder: path.join(root, "project", "w2"), projectKey: "child", seatId: "w2", harness: "codex" },
  ];
  const first = await new CodexCollector(root).collect({ maxBytesPerFile: Buffer.byteLength(metadata), registeredWorktrees });
  const second = await new CodexCollector(root).collect({ checkpoint: JSON.parse(JSON.stringify(first.checkpoint)), registeredWorktrees });
  expect(second.events[0]).toMatchObject({ cwd, projectKey: "child", seatId: "w2", requestedModel: "configured", tokens: { input: 5, output: 5 } });
  fs.appendFileSync(file, usage("two", 8));
  const third = await new CodexCollector(root).collect({ checkpoint: JSON.parse(JSON.stringify(second.checkpoint)), registeredWorktrees });
  expect(third.events[0]).toMatchObject({ cwd, requestedModel: "configured", tokens: { input: 3, output: 3 } });
  fs.writeFileSync(file, usage("replaced", 2));
  const fourth = await new CodexCollector(root).collect({ checkpoint: third.checkpoint, registeredWorktrees });
  expect(fourth.events[0]).toMatchObject({ cwd: null, projectKey: null, seatId: null, requestedModel: null, tokens: { input: 2, output: 2 } });
});

it("reports partial coverage beyond a capped inventory of unrelated entries", async () => {
  const root = home();
  const base = path.join(root, "projects");
  fs.mkdirSync(base);
  for (let i = 0; i < 2100; i++) fs.writeFileSync(path.join(base, `${String(i).padStart(5, "0")}.txt`), "");
  fs.writeFileSync(path.join(base, "zz.jsonl"), claudeLine("eligible"));
  let checkpoint: CollectorCheckpoint | undefined;
  let visited = false;
  for (let run = 0; run < 3; run++) {
    const result = await new ClaudeCollector(root).collect({ ...(checkpoint ? { checkpoint } : {}) });
    visited ||= result.events.some((event) => event.sessionId === "eligible");
    expect(result.coverageReason).toBe("discovery_limit");
    checkpoint = JSON.parse(JSON.stringify(result.checkpoint));
  }
  expect(visited).toBe(false);
});


it("advances a restarted index-200 directory cursor without repeating a slow mandatory prefix seek", () => {
  const root = home();
  for (let i = 0; i < 201; i++) fs.writeFileSync(path.join(root, `${String(i).padStart(3, "0")}.jsonl`), claudeLine(String(i)));
  let cursor: DiscoveryCursor = { root, stack: [{ directory: root, index: 200 }] };
  let now = 0;
  const clock = vi.spyOn(globalThis.performance, "now").mockImplementation(() => now);
  const original = fs.Dir.prototype.readSync;
  const reads = vi.spyOn(fs.Dir.prototype, "readSync").mockImplementation(function(this: fs.Dir) {
    now += 10;
    return original.call(this);
  });
  try {
    const visited = new Set<string>();
    for (let run = 0; run < 3; run++) {
      const result = discoverFiles(root, JSON.parse(JSON.stringify(cursor)), (name) => name.endsWith(".jsonl"), 200, now + 40);
      for (const candidate of result.files) visited.add(path.basename(candidate.file));
      cursor = result.cursor;
    }
    expect(visited.has("200.jsonl")).toBe(true);
  } finally { reads.mockRestore(); clock.mockRestore(); }
});


it("persists an inventory refresh that overruns a cooperative deadline and consumes it after restart", () => {
  const root = home();
  for (let i = 0; i < 11; i++) fs.writeFileSync(path.join(root, `${i}.jsonl`), claudeLine(String(i)));
  let now = 0;
  const clock = vi.spyOn(globalThis.performance, "now").mockImplementation(() => now);
  const original = fs.Dir.prototype.readSync;
  const listings = vi.spyOn(fs.Dir.prototype, "readSync").mockImplementation(function(this: fs.Dir) {
    now += 50;
    return original.call(this);
  });
  try {
    const first = discoverFiles(root, undefined, (name) => name.endsWith(".jsonl"), 200, now + 40);
    expect(first).toMatchObject({ files: [], coverageReason: "time_limit" });
    expect(first.cursor.stack[0]?.names).toHaveLength(11);
    const second = discoverFiles(root, JSON.parse(JSON.stringify(first.cursor)), (name) => name.endsWith(".jsonl"), 200, now + 40);
    expect(second.files).toHaveLength(11);
    expect(listings).toHaveBeenCalledTimes(12);
  } finally { listings.mockRestore(); clock.mockRestore(); }
});

it("progresses through a slow stable directory inventory across bounded restarted calls", () => {
  const root = home();
  for (let i = 0; i < 21; i++) fs.writeFileSync(path.join(root, `${String(i).padStart(3, "0")}.jsonl`), claudeLine(String(i)));
  let cursor: DiscoveryCursor | undefined;
  let now = 0;
  const clock = vi.spyOn(globalThis.performance, "now").mockImplementation(() => now);
  const original = fs.lstatSync;
  const slow = vi.spyOn(fs, "lstatSync").mockImplementation(((...args: unknown[]) => {
    now += 10;
    return Reflect.apply(original, fs, args);
  }) as typeof fs.lstatSync);
  const listings = vi.spyOn(fs, "opendirSync");
  try {
    const visited = new Set<string>();
    for (let run = 0; run < 40 && visited.size < 21; run++) {
      const result = discoverFiles(root, cursor, (name) => name.endsWith(".jsonl"), 200, now + 40);
      expect(result.files.length).toBeLessThanOrEqual(2);
      for (const candidate of result.files) visited.add(candidate.file);
      cursor = JSON.parse(JSON.stringify(result.cursor));
    }
    expect(visited.size).toBe(21);
    expect(listings).toHaveBeenCalledTimes(1);
  } finally { listings.mockRestore(); slow.mockRestore(); clock.mockRestore(); }
});


it("streams and closes a capped inventory in a real 2301-entry directory with maxFiles 1", () => {
  const root = home();
  for (let i = 0; i < 2301; i++) fs.writeFileSync(path.join(root, `${String(i).padStart(4, "0")}.jsonl`), "");
  const reads = vi.spyOn(fs.Dir.prototype, "readSync");
  const closes = vi.spyOn(fs.Dir.prototype, "closeSync");
  const whole = vi.spyOn(fs, "readdirSync");
  try {
    const result = discoverFiles(root, undefined, (name) => name.endsWith(".jsonl"), 1, performance.now() + 20_000);
    expect(result.files).toHaveLength(1);
    expect(whole).not.toHaveBeenCalled();
    expect(reads.mock.calls.length).toBeGreaterThan(0);
    expect(reads.mock.calls.length).toBeLessThanOrEqual(256);
    expect(closes).toHaveBeenCalledTimes(1);
    expect(result.coverageReason).toBe("discovery_limit");
    let cursor = result.cursor;
    for (let run = 0; run < 3; run++) {
      const next = discoverFiles(root, JSON.parse(JSON.stringify(cursor)), () => true, 200, performance.now() + 20_000);
      expect(next.coverageReason).toBe("discovery_limit");
      cursor = next.cursor;
      if (!cursor.stack.length) break;
    }
  } finally { whole.mockRestore(); closes.mockRestore(); reads.mockRestore(); }
});

it("enforces the total name ceiling through a real eleven-level directory tree", () => {
  const root = home();
  let directory = root;
  for (let depth = 0; depth < 11; depth++) {
    for (let i = 0; i < 205; i++) fs.writeFileSync(path.join(directory, `${String(i).padStart(3, "0")}.jsonl`), "");
    const child = path.join(directory, "000-child");
    fs.mkdirSync(child);
    directory = child;
  }
  fs.writeFileSync(path.join(directory, "leaf.jsonl"), "");
  const result = discoverFiles(root, undefined, () => true, 1, performance.now() + 20_000);
  for (const cursor of [result.cursor, ...result.files.map((file) => file.cursor)]) {
    expect(cursor.stack.reduce((sum, frame) => sum + (frame.names?.length ?? 0), 0)).toBeLessThanOrEqual(2048);
    expect(cursor.stack.length).toBeLessThanOrEqual(256);
  }
  expect(result.files).toHaveLength(1);
  expect(result.coverageReason).toBe("discovery_limit");
});


function loadedInventory(levels: number) {
  const root = home();
  const stack: DiscoveryCursor["stack"][number][] = [];
  let directory = root;
  for (let level = 0; level < levels; level++) {
    const names = Array.from({ length: 256 }, (_, index) => `${String(index).padStart(3, "0")}.jsonl`);
    for (const name of names) fs.writeFileSync(path.join(directory, name), "");
    stack.push({ directory, index: 0, names });
    directory = path.join(directory, "child");
    fs.mkdirSync(directory);
  }
  return { root, directory, stack };
}

it("repairs an oversized loaded inventory without resetting away its active eligible names", () => {
  const { root, stack } = loadedInventory(9);
  const active = path.join(stack[8]!.directory, "000.jsonl");
  const result = discoverFiles(root, JSON.parse(JSON.stringify({ root, stack })), () => true, 1, performance.now() + 20_000);
  expect(result.files[0]?.file).toBe(active);
  expect(result.coverageReason).toBe("discovery_limit");
  for (const cursor of [result.cursor, ...result.files.map((candidate) => candidate.cursor)]) {
    expect(cursor.stack.reduce((sum, frame) => sum + (frame.names?.length ?? 0), 0)).toBeLessThanOrEqual(2048);
    expect(cursor.inventoryLimited).toBe(true);
  }
});

it("makes progress in retained inventories when there is no slot for a new deep inventory", () => {
  const { root, directory, stack } = loadedInventory(8);
  fs.writeFileSync(path.join(directory, "outside-inventory.jsonl"), "");
  stack.push({ directory, index: 0 });
  const opens = vi.spyOn(fs, "opendirSync");
  try {
    const result = discoverFiles(root, { root, stack }, () => true, 1, performance.now() + 20_000);
    expect(result.files[0]?.file).toBe(path.join(stack[7]!.directory, "000.jsonl"));
    expect(result.coverageReason).toBe("discovery_limit");
    expect(opens).not.toHaveBeenCalled();
    expect(result.cursor.stack.reduce((sum, frame) => sum + (frame.names?.length ?? 0), 0)).toBeLessThanOrEqual(2048);
  } finally { opens.mockRestore(); }
});

it.each([-1, Number.NaN, Number.MAX_SAFE_INTEGER])("repairs unsafe loaded index %s while retaining the bounded eligible inventory", (index) => {
  const root = home();
  fs.writeFileSync(path.join(root, "a-first.jsonl"), "");
  fs.writeFileSync(path.join(root, "z-kept.jsonl"), "");
  const result = discoverFiles(root, { root, stack: [{ directory: root, index, names: ["z-kept.jsonl"] }] }, () => true, 1, performance.now() + 20_000);
  expect(result.files[0]?.file).toBe(path.join(root, "z-kept.jsonl"));
  expect(result.coverageReason).toBe("discovery_limit");
  expect(result.cursor.stack.every((frame) => Number.isSafeInteger(frame.index) && frame.index >= 0 && frame.index <= (frame.names?.length ?? 256))).toBe(true);
});

it("bounds loaded stack depth while retaining eligible inventories rather than resetting the walk", () => {
  const root = home();
  fs.writeFileSync(path.join(root, "a-first.jsonl"), "");
  fs.writeFileSync(path.join(root, "z-kept.jsonl"), "");
  const stack = Array.from({ length: 257 }, () => ({ directory: root, index: 0, names: ["z-kept.jsonl"] }));
  const result = discoverFiles(root, { root, stack }, () => true, 1, performance.now() + 20_000);
  expect(result.files[0]?.file).toBe(path.join(root, "z-kept.jsonl"));
  expect(result.cursor.stack.length).toBeLessThanOrEqual(256);
  expect(result.coverageReason).toBe("discovery_limit");
});
