import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { describe, expect, it, vi } from "vitest";
import { FactsStore } from "./facts.js";
import type { UsageEvent } from "./collectors/types.js";

function makeSampleEvent(id: string, harness = "claude", seatId = "w1"): UsageEvent {
  return {
    eventId: `00000000-0000-0000-0000-${id.padStart(12, "0")}`,
    harness,
    sessionId: "sess-1",
    turnId: `turn-${id}`,
    recordedAt: `2026-10-01T12:00:${id.padStart(2, "0")}.000Z`,
    observedModel: "model-v1",
    requestedModel: null,
    cwd: "C:\\Projects\\Meridian\\w1",
    projectKey: "meridian",
    seatId,
    tokens: {
      input: 100,
      output: 50,
      cacheRead: 20,
      cacheWrite: 10,
      reasoning: 5,
      total: 150,
    },
    rawUnits: "tokens",
    sourceFile: "sample.jsonl",
    sourceOffset: 0,
  };
}

describe("FactsStore", () => {
  it("initializes and appends usage events to an append-only JSONL file", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "facts-test-"));
    try {
      const store = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir });
      const ev1 = makeSampleEvent("1");
      const ev2 = makeSampleEvent("2");

      const res = store.appendEvents([ev1, ev2]);
      expect(res.appendedCount).toBe(2);
      expect(res.skippedCount).toBe(0);

      // Verify file exists
      expect(fs.existsSync(store.filePath)).toBe(true);

      // Check stats
      const stats = store.getStats();
      expect(stats.totalEvents).toBe(2);
      expect(stats.tornLines).toBe(0);
      expect(stats.lastRecordedAt).toBe(ev2.recordedAt);

      // Verify idempotency / duplicate skip
      const dupRes = store.appendEvents([ev1]);
      expect(dupRes.appendedCount).toBe(0);
      expect(dupRes.skippedCount).toBe(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("queries events by projectKey, seatId, sessionId, harness, and time bounds", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "facts-query-"));
    try {
      const store = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir });
      const ev1 = makeSampleEvent("1", "claude", "w1");
      const ev2 = makeSampleEvent("2", "codex", "w2");
      const ev3 = makeSampleEvent("3", "claude", "w1");

      store.appendEvents([ev1, ev2, ev3]);

      // Query by seat
      const w1Events = store.query({ projectKey: "meridian", seatId: "w1" });
      expect(w1Events.length).toBe(2);
      expect(w1Events.map((e) => e.eventId)).toEqual([ev1.eventId, ev3.eventId]);

      // Query by harness
      const codexEvents = store.query({ harness: "codex" });
      expect(codexEvents.length).toBe(1);
      expect(codexEvents[0]!.eventId).toBe(ev2.eventId);

      // Query with limit
      const limited = store.query({ limit: 1 });
      expect(limited.length).toBe(1);
      expect(limited[0]!.eventId).toBe(ev1.eventId);

      // Query by timestamp range
      const bounded = store.query({ since: ev2.recordedAt, until: ev2.recordedAt });
      expect(bounded.length).toBe(1);
      expect(bounded[0]!.eventId).toBe(ev2.eventId);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles torn tail / corrupted lines gracefully and preserves valid events", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "facts-torn-"));
    try {
      const store = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir });
      const ev1 = makeSampleEvent("1");
      store.appendEvents([ev1]);

      // Corrupt the end of the file with a torn tail
      fs.appendFileSync(store.filePath, '{"eventId":"broken-line-unclosed', "utf-8");

      // Rebuild index on corrupted file
      const stats = store.rebuildIndex();
      expect(stats.totalEvents).toBe(1);
      expect(stats.tornLines).toBe(1);

      // Querying still works for the valid event
      const events = store.query();
      expect(events.length).toBe(1);
      expect(events[0]!.eventId).toBe(ev1.eventId);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("serializes concurrent writers cleanly without data corruption", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "facts-concurrent-"));
    try {
      const store1 = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir });
      const store2 = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir });

      const batch1 = [makeSampleEvent("10"), makeSampleEvent("11")];
      const batch2 = [makeSampleEvent("20"), makeSampleEvent("21")];

      // Execute parallel writes
      await Promise.all([
        new Promise<void>((resolve) => {
          store1.appendEvents(batch1);
          resolve();
        }),
        new Promise<void>((resolve) => {
          store2.appendEvents(batch2);
          resolve();
        }),
      ]);

      const verifierStore = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir });
      const stats = verifierStore.rebuildIndex();
      expect(stats.totalEvents).toBe(4);
      expect(stats.tornLines).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rotates a batch larger than the threshold without dropping its records", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "facts-limit-"));
    try {
      const store = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir, maxFileSizeBytes: 100 });
      const ev1 = makeSampleEvent("1");

      expect(store.appendEvents([ev1])).toEqual({ appendedCount: 1, skippedCount: 0 });
      expect(fs.statSync(store.filePath).size).toBe(0);
      expect(store.query()).toMatchObject([ev1]);
      expect(store.getStats().fileSizeBytes).toBeGreaterThan(100);
      expect(fs.existsSync(`${store.filePath}.lock`)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("throws when customFilePath or appDataDir escapes allowed root or uses symlink escape", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "facts-root-"));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "facts-outside-"));
    try {
      // Direct path traversal outside allowed root
      expect(() => {
        new FactsStore({
          allowedRoot: tmpDir,
          customFilePath: path.join(tmpDir, "..", "outside.jsonl"),
        });
      }).toThrow(/escapes/i);

      // appDataDir outside allowed root
      expect(() => {
        new FactsStore({
          allowedRoot: tmpDir,
          appDataDir: outsideDir,
        });
      }).toThrow(/escapes/i);

      // Symlink escape outside allowed root
      const symlinkPath = path.join(tmpDir, "symlink-dir");
      try {
        fs.symlinkSync(outsideDir, symlinkPath, "junction");
        expect(() => {
          new FactsStore({
            allowedRoot: tmpDir,
            customFilePath: path.join(symlinkPath, "escaped.jsonl"),
          });
        }).toThrow(/escapes/i);
      } catch (err: unknown) {
        // If symlinks not permitted by OS without elevation, junction fallback or skip symlink part
        if ((err as { code?: string }).code !== "EPERM") throw err;
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("isolates torn tail before appending so new events survive rebuild", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "facts-torn-append-"));
    try {
      const store = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir });
      const ev1 = makeSampleEvent("1");
      const ev2 = makeSampleEvent("2");

      store.appendEvents([ev1]);

      // Corrupt the end of the file with an unterminated torn line (no trailing newline)
      fs.appendFileSync(store.filePath, '{"eventId":"torn-unterminated', "utf-8");

      // Append ev2; store should isolate the torn tail with a separator before appending
      const res = store.appendEvents([ev2]);
      expect(res.appendedCount).toBe(1);

      // Rebuild index and verify ev2 survived
      const stats = store.rebuildIndex();
      expect(stats.totalEvents).toBe(2);
      expect(stats.tornLines).toBe(1);

      const queried = store.query();
      expect(queried.map((e) => e.eventId)).toEqual([ev1.eventId, ev2.eventId]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("acquires lock before duplicate filtering so two instances appending same id result in one surviving", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "facts-two-instances-"));
    try {
      const storeA = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir });
      const storeB = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir });

      // Pre-load index on storeB so it has a stale empty index
      storeB.getStats();

      const ev1 = makeSampleEvent("1");

      // storeA appends ev1
      const resA = storeA.appendEvents([ev1]);
      expect(resA.appendedCount).toBe(1);

      // storeB (which loaded index before storeA wrote) tries to append ev1
      // Under lock, storeB must sync/re-read index and see ev1, skipping it
      const resB = storeB.appendEvents([ev1]);
      expect(resB.appendedCount).toBe(0);
      expect(resB.skippedCount).toBe(1);

      // File should have only 1 event
      const stats = storeA.rebuildIndex();
      expect(stats.totalEvents).toBe(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("uses canonical path so symlink swaps after validation cannot redirect reads or writes", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "facts-canonical-path-"));
    try {
      const realFileA = path.join(tmpDir, "real-a.jsonl");
      const realFileB = path.join(tmpDir, "real-b.jsonl");
      const symlinkFile = path.join(tmpDir, "symlink-facts.jsonl");

      const evA = makeSampleEvent("ev-a");
      const evB = makeSampleEvent("ev-b");

      fs.writeFileSync(realFileA, JSON.stringify(evA) + "\n", "utf-8");
      fs.writeFileSync(realFileB, JSON.stringify(evB) + "\n", "utf-8");

      // Point symlink at file A initially
      fs.symlinkSync(realFileA, symlinkFile);

      // Construct store with symlinkFile. It validates and should resolve to canonical path realFileA
      const store = new FactsStore({ allowedRoot: tmpDir, customFilePath: symlinkFile });
      expect(store.filePath).toBe(fs.realpathSync(realFileA));

      // Now swap the symlink to point to file B
      fs.unlinkSync(symlinkFile);
      fs.symlinkSync(realFileB, symlinkFile);

      // Reading from store must go to originally resolved file A, NOT file B
      const events = store.query();
      expect(events.length).toBe(1);
      expect(events[0]?.eventId).toBe(evA.eventId);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("includes the torn-tail separator in the threshold and rotates when exceeding it", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "facts-size-sep-"));
    try {
      const filePath = path.join(tmpDir, "torn-size.jsonl");
      fs.writeFileSync(filePath, '{"torn":true}', "utf-8");
      const initialSize = fs.statSync(filePath).size;
      const ev = makeSampleEvent("size-1");
      const evBytes = Buffer.byteLength(`${JSON.stringify(ev)}\n`, "utf-8");
      const exactLimit = initialSize + 1 + evBytes;

      const smaller = new FactsStore({
        allowedRoot: tmpDir,
        customFilePath: filePath,
        maxFileSizeBytes: exactLimit - 1,
      });
      expect(smaller.appendEvents([ev]).appendedCount).toBe(1);
      expect(fs.statSync(filePath).size).toBe(evBytes);
      expect(smaller.getStats()).toMatchObject({ totalEvents: 1, tornLines: 1 });

      const exactPath = path.join(tmpDir, "exact.jsonl");
      fs.writeFileSync(exactPath, '{"torn":true}', "utf-8");
      const storeAccept = new FactsStore({
        allowedRoot: tmpDir,
        customFilePath: exactPath,
        maxFileSizeBytes: exactLimit,
      });
      expect(storeAccept.appendEvents([ev]).appendedCount).toBe(1);
      expect(fs.statSync(exactPath).size).toBe(exactLimit);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("persists only bounded allowlisted snapshots and rebuilds only sanitized events", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "facts-sanitize-"));
    try {
      const store = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir });
      const base = makeSampleEvent("sanitize-1");
      const contaminated = {
        ...base,
        prompt: "PRIVATE PROMPT",
        apiKey: "PRIVATE API KEY",
        reply: "PRIVATE REPLY",
        tokens: { ...base.tokens, prompt: "PRIVATE NESTED PROMPT", apiKey: "PRIVATE NESTED KEY" },
        unsupportedReasons: {
          model: "not_recorded_in_usage_record",
          apiKey: "PRIVATE REASON KEY",
        },
      } as unknown as UsageEvent & Record<string, unknown>;

      expect(store.appendEvents([contaminated])).toEqual({ appendedCount: 1, skippedCount: 0 });
      const line = fs.readFileSync(store.filePath, "utf-8").trim();
      const persisted = JSON.parse(line) as Record<string, unknown>;
      expect(Object.keys(persisted).sort()).toEqual([
        "cwd", "eventId", "harness", "observedModel", "projectKey", "rawUnits", "recordedAt",
        "requestedModel", "seatId", "sessionId", "sourceFile", "sourceOffset", "tokens", "turnId",
        "unsupportedReasons",
      ].sort());
      expect(Object.keys(persisted.tokens as object).sort()).toEqual([
        "cacheRead", "cacheWrite", "input", "output", "reasoning", "total",
      ]);
      expect(persisted.unsupportedReasons).toEqual({ model: "not_recorded_in_usage_record" });
      expect(line).not.toContain("PRIVATE");

      (contaminated.tokens as unknown as { input: number }).input = 999;
      expect(store.getEvent(contaminated.eventId)?.tokens.input).toBe(100);
      expect(store.getEvent(contaminated.eventId)).not.toHaveProperty("prompt");

      // Existing JSONL may contain unknown fields; rebuilding must not expose them through the index.
      fs.writeFileSync(store.filePath, `${JSON.stringify(contaminated)}\n`, "utf-8");
      store.rebuildIndex();
      const rebuilt = store.getEvent(contaminated.eventId);
      expect(rebuilt?.tokens.input).toBe(999);
      expect(rebuilt).not.toHaveProperty("prompt");
      expect(rebuilt?.tokens).not.toHaveProperty("prompt");
      expect(rebuilt?.unsupportedReasons).not.toHaveProperty("apiKey");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("preserves null accounting values through append, rebuild, and query", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "facts-null-accounting-"));
    try {
      const store = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir });
      const base = makeSampleEvent("null-accounting");
      const event = {
        ...base,
        tokens: { input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total: null },
      } as UsageEvent;

      expect(store.appendEvents([event]).appendedCount).toBe(1);
      const persisted = JSON.parse(fs.readFileSync(store.filePath, "utf-8").trim()) as UsageEvent;
      expect(Object.values(persisted.tokens).every((value) => value === null)).toBe(true);
      store.rebuildIndex();
      expect(Object.values(store.query()[0]!.tokens).every((value) => value === null)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("deduplicates repeated IDs within a batch and reports accurate counts", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "facts-batch-dedup-"));
    try {
      const store = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir });
      const first = makeSampleEvent("batch-1");
      const second = makeSampleEvent("batch-2");

      expect(store.appendEvents([first, first, second, first])).toEqual({
        appendedCount: 2,
        skippedCount: 2,
      });
      expect(store.appendEvents([second, second])).toEqual({ appendedCount: 0, skippedCount: 2 });
      expect(store.rebuildIndex().totalEvents).toBe(2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects malformed events and refuses accessors or toJSON hooks without invoking them", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "facts-invalid-"));
    try {
      const store = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir });
      const malformed = {
        ...makeSampleEvent("invalid-1"),
        tokens: { ...makeSampleEvent("invalid-1").tokens, input: -1 },
      } as unknown as UsageEvent;
      expect(() => store.appendEvents([malformed])).toThrow(/tokens\.input/i);

      let getterInvoked = false;
      const accessor = makeSampleEvent("invalid-2") as UsageEvent & Record<string, unknown>;
      Object.defineProperty(accessor, "reply", {
        enumerable: true,
        get() {
          getterInvoked = true;
          return "untrusted reply";
        },
      });
      expect(() => store.appendEvents([accessor])).toThrow(/accessor/i);
      expect(getterInvoked).toBe(false);

      const withToJson = Object.assign(makeSampleEvent("invalid-3"), {
        toJSON: () => ({ eventId: "forged" }),
      }) as unknown as UsageEvent & Record<string, unknown>;
      expect(() => store.appendEvents([withToJson])).toThrow(/toJSON/i);

      const invalidReason = {
        ...makeSampleEvent("invalid-4"),
        unsupportedReasons: { model: { detail: "not a string" } },
      } as unknown as UsageEvent;
      expect(() => store.appendEvents([invalidReason])).toThrow(/unsupportedReasons\.model/i);
      expect(fs.existsSync(store.filePath)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not steal an old-mtime held or unknown lock", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "facts-old-lock-"));
    try {
      const store = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir });
      const internals = store as unknown as {
        lockManager: { lockFilePath: string; acquireSync(timeoutMs?: number): () => void };
      };
      const lockPath = internals.lockManager.lockFilePath;
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
      const releaseActiveWriter = internals.lockManager.acquireSync(100);
      try {
        const lockIsDirectory = fs.statSync(lockPath).isDirectory();
        const ownerMarker = lockIsDirectory
          ? path.join(lockPath, fs.readdirSync(lockPath)[0]!)
          : lockPath;
        const ownerToken = fs.readFileSync(ownerMarker, "utf-8");
        const oldTime = new Date(Date.now() - 60_000);
        fs.utimesSync(lockPath, oldTime, oldTime);

        let acquireError: unknown;
        try {
          internals.lockManager.acquireSync(60);
        } catch (error) {
          acquireError = error;
        }
        expect(acquireError).toBeInstanceOf(Error);
        expect(fs.existsSync(ownerMarker)).toBe(true);
        expect(fs.readFileSync(ownerMarker, "utf-8")).toBe(ownerToken);
      } finally {
        releaseActiveWriter();
      }
      expect(fs.existsSync(lockPath)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not remove a replacement owner's lock during release", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "facts-replaced-lock-"));
    try {
      const store = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir });
      const internals = store as unknown as {
        lockManager: { lockFilePath: string; acquireSync(timeoutMs?: number): () => void };
      };
      const lockPath = internals.lockManager.lockFilePath;
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
      const release = internals.lockManager.acquireSync(100);
      const movedPath = `${lockPath}.displaced`;
      const lockWasDirectory = fs.statSync(lockPath).isDirectory();
      fs.renameSync(lockPath, movedPath);
      if (lockWasDirectory) {
        fs.mkdirSync(lockPath);
        fs.writeFileSync(path.join(lockPath, "replacement-owner"), "foreign-token", "utf-8");
      } else {
        fs.writeFileSync(lockPath, "foreign-owner-token", "utf-8");
      }

      release();
      expect(fs.existsSync(lockPath)).toBe(true);
      if (lockWasDirectory) {
        expect(fs.readFileSync(path.join(lockPath, "replacement-owner"), "utf-8")).toBe("foreign-token");
      } else {
        expect(fs.readFileSync(lockPath, "utf-8")).toBe("foreign-owner-token");
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("serializes true concurrent duplicate writers and isolates a torn tail", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "facts-process-race-"));
    const children: ReturnType<typeof spawn>[] = [];
    try {
      const filePath = path.join(tmpDir, "facts.jsonl");
      const gatePath = path.join(tmpDir, "start-gate");
      fs.writeFileSync(filePath, '{"torn":true', "utf-8");
      const event = makeSampleEvent("process-race");
      const factsModuleUrl = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "facts.ts")).href;
      const bridgeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
      const workerCode = `
        import fs from "node:fs";
        import { FactsStore } from ${JSON.stringify(factsModuleUrl)};
        const [filePath, rootDir, gatePath, eventJson] = process.argv.slice(1);
        process.stdout.write("READY\\n");
        while (!fs.existsSync(gatePath)) await new Promise((resolve) => setTimeout(resolve, 5));
        const store = new FactsStore({ allowedRoot: rootDir, customFilePath: filePath });
        process.stdout.write(JSON.stringify(store.appendEvents([JSON.parse(eventJson)])) + "\\n");
      `;
      let readyCount = 0;
      let resolveReady!: () => void;
      let rejectReady!: (error: Error) => void;
      const allReady = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });
      const workers = [0, 1].map(() => {
        const child = spawn(process.execPath, [
          "--import", "tsx", "--input-type=module", "-e", workerCode,
          filePath, tmpDir, gatePath, JSON.stringify(event),
        ], { cwd: bridgeRoot, stdio: ["ignore", "pipe", "pipe"] });
        children.push(child);
        let output = "";
        let stderr = "";
        let resolveResult!: (value: { appendedCount: number; skippedCount: number }) => void;
        let rejectResult!: (error: Error) => void;
        const result = new Promise<{ appendedCount: number; skippedCount: number }>((resolve, reject) => {
          resolveResult = resolve;
          rejectResult = reject;
        });
        void result.catch(() => undefined);
        child.stdout.on("data", (chunk: Buffer) => {
          output += chunk.toString("utf-8");
          const lines = output.split(/\r?\n/);
          output = lines.pop() ?? "";
          for (const line of lines) {
            if (line === "READY") {
              readyCount++;
              if (readyCount === 2) resolveReady();
            } else if (line.startsWith("{")) {
              try {
                resolveResult(JSON.parse(line) as { appendedCount: number; skippedCount: number });
              } catch (error) {
                rejectResult(error as Error);
              }
            }
          }
        });
        child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf-8"); });
        child.on("error", (error) => {
          rejectResult(error);
          rejectReady(error);
        });
        child.on("close", (code) => {
          if (code !== 0) {
            const error = new Error(`writer exited ${code}: ${stderr}`);
            rejectResult(error);
            if (readyCount < 2) rejectReady(error);
          } else if (output.trim()) {
            try {
              resolveResult(JSON.parse(output.trim()) as { appendedCount: number; skippedCount: number });
            } catch (error) {
              rejectResult(error as Error);
            }
          }
        });
        return { child, result };
      });

      const readyTimeout = setTimeout(() => resolveReady(), 10_000);
      try {
        await allReady;
      } finally {
        clearTimeout(readyTimeout);
      }
      expect(readyCount).toBe(2);
      fs.writeFileSync(gatePath, "go", "utf-8");
      const results = await Promise.all(workers.map((worker) => worker.result));
      expect(results.map((result) => [result.appendedCount, result.skippedCount]).sort()).toEqual([
        [0, 1], [1, 0],
      ]);

      const verifier = new FactsStore({ allowedRoot: tmpDir, customFilePath: filePath });
      expect(verifier.rebuildIndex()).toMatchObject({ totalEvents: 1, tornLines: 1 });
      expect(fs.readFileSync(filePath, "utf-8").split(event.eventId).length - 1).toBe(1);
      expect(verifier.query()[0]?.eventId).toBe(event.eventId);
    } finally {
      for (const child of children) child.kill();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("FactsStore scoped query", () => {
  it("applies project-only and seat-only filters before the page limit", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "facts-scope-"));
    try {
      const store = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir });
      const other = {
        ...makeSampleEvent("11"),
        projectKey: "other",
        seatId: "w9",
        recordedAt: "2026-10-01T00:00:01.000Z",
      };
      const early = {
        ...makeSampleEvent("12"),
        projectKey: "meridian",
        seatId: "w1",
        recordedAt: "2026-10-01T00:00:02.000Z",
      };
      const otherSeat = {
        ...makeSampleEvent("13"),
        projectKey: "other",
        seatId: "w1",
        recordedAt: "2026-10-01T00:00:03.000Z",
      };
      const late = {
        ...makeSampleEvent("14"),
        projectKey: "meridian",
        seatId: "w2",
        recordedAt: "2026-10-01T00:00:04.000Z",
      };
      const unseated = {
        ...makeSampleEvent("15"),
        projectKey: "meridian",
        seatId: null,
        recordedAt: "2026-10-01T00:00:05.000Z",
      };
      store.appendEvents([other, early, otherSeat, late, unseated]);

      expect(store.query({ projectKey: "meridian" }).map((event) => event.eventId)).toEqual([
        early.eventId,
        late.eventId,
        unseated.eventId,
      ]);
      expect(store.query({ seatId: "w1" }).map((event) => event.eventId)).toEqual([
        early.eventId,
        otherSeat.eventId,
      ]);
      expect(store.query({ projectKey: "meridian", seatId: "w1" }).map((event) => event.eventId)).toEqual([
        early.eventId,
      ]);
      expect(store.query({ projectKey: "meridian", limit: 1 }).map((event) => event.eventId)).toEqual([
        early.eventId,
      ]);
      expect(store.query({ seatId: "w2", limit: 1 }).map((event) => event.eventId)).toEqual([
        late.eventId,
      ]);
      expect(store.query({ projectKey: "missing" })).toEqual([]);

      const reopened = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir });
      expect(reopened.query({ projectKey: "meridian" }).map((event) => event.eventId)).toEqual([
        early.eventId,
        late.eventId,
        unseated.eventId,
      ]);
      expect(reopened.query({ seatId: "w2", limit: 1 }).map((event) => event.eventId)).toEqual([
        late.eventId,
      ]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("FactsStore instant bounds", () => {
  it("compares offset and whole-second timestamps as instants and keeps the stored text", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "facts-instant-"));
    try {
      const store = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir });
      const stamped = (id: string, recordedAt: string, total: number): UsageEvent => ({
        ...makeSampleEvent(id),
        recordedAt,
        tokens: { input: total, output: null, cacheRead: null, cacheWrite: null, reasoning: null, total },
      });
      const insideOffset = stamped("21", "2026-10-03T14:00:00+02:00", 3);
      const insideZ = stamped("22", "2026-10-03T12:00:00Z", 5);
      const outsideOffset = stamped("23", "2026-10-03T12:00:00+02:00", 9);
      const laterInstant = stamped("24", "2026-10-03T12:00:01Z", 1);
      store.appendEvents([laterInstant, insideZ, outsideOffset, insideOffset]);

      const ranged = store.query({
        since: "2026-10-03T11:59:59Z",
        until: "2026-10-03T12:00:00Z",
      });
      expect(ranged.map((event) => event.recordedAt)).toEqual([
        "2026-10-03T12:00:00Z",
        "2026-10-03T14:00:00+02:00",
      ]);
      expect(ranged.reduce((sum, event) => sum + (event.tokens.total ?? 0), 0)).toBe(8);

      const ordered = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir });
      expect(ordered.query({ limit: 1 }).map((event) => event.recordedAt)).toEqual([
        "2026-10-03T12:00:00+02:00",
      ]);
      const pair = new FactsStore({ allowedRoot: tmpDir, customFilePath: path.join(tmpDir, "pair.jsonl") });
      pair.appendEvents([laterInstant, insideOffset]);
      expect(pair.query({ limit: 1 }).map((event) => event.recordedAt)).toEqual([
        "2026-10-03T14:00:00+02:00",
      ]);
      expect(pair.query({ since: "not-a-time" })).toEqual([]);

      const raw = fs.readFileSync(store.filePath, "utf8");
      expect(raw).toContain("2026-10-03T14:00:00+02:00");
      expect(raw).toContain("2026-10-03T12:00:00Z");
      expect(raw).not.toContain("2026-10-03T12:00:00.000Z");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("FactsStore lock timeout clock", () => {
  it("bounds the wait with a monotonic clock even when the wall clock steps backward", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "facts-clock-"));
    const realNow = Date.now;
    try {
      const store = new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir, lockTimeoutMs: 150 });
      fs.mkdirSync(path.dirname(store.filePath), { recursive: true });
      fs.mkdirSync(`${store.filePath}.lock`); // orphan lock, never released
      let reads = 0;
      // Every wall-clock read jumps a further minute into the past; a wall-clock
      // elapsed computation would never reach the timeout.
      Date.now = () => realNow() - 60_000 * ++reads;
      const startedAt = performance.now();
      expect(() => store.appendEvents([makeSampleEvent("clock")])).toThrow(/Timeout acquiring lock/);
      expect(performance.now() - startedAt).toBeLessThan(1_500);
      expect(fs.existsSync(`${store.filePath}.lock`)).toBe(true);
    } finally {
      Date.now = realNow;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects an out-of-range lockTimeoutMs", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "facts-clock-range-"));
    try {
      expect(() => new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir, lockTimeoutMs: 0 })).toThrow(/lockTimeoutMs/);
      expect(() => new FactsStore({ allowedRoot: tmpDir, appDataDir: tmpDir, lockTimeoutMs: 30_001 })).toThrow(/lockTimeoutMs/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("atomic facts generations", () => {
  it("refreshes missing/present transitions and same-length replacement with retained mtime", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "facts-generation-"));
    try {
      const store = new FactsStore({ allowedRoot: root, appDataDir: root });
      expect(store.query()).toHaveLength(0);
      fs.mkdirSync(path.dirname(store.filePath));
      const first = { ...makeSampleEvent("1"), projectKey: "aaa" };
      const second = { ...first, projectKey: "bbb" };
      fs.writeFileSync(store.filePath, JSON.stringify(first) + "\n");
      expect(store.query({ projectKey: "aaa" })).toHaveLength(1);
      const stamp = fs.statSync(store.filePath).mtime;
      const stage = path.join(root, "replacement");
      fs.writeFileSync(stage, JSON.stringify(second) + "\n");
      expect(fs.statSync(stage).size).toBe(fs.statSync(store.filePath).size);
      fs.utimesSync(stage, stamp, stamp); fs.renameSync(stage, store.filePath);
      expect(store.query({ projectKey: "aaa" })).toHaveLength(0);
      expect(store.query({ projectKey: "bbb" })).toHaveLength(1);
      fs.unlinkSync(store.filePath); expect(store.query()).toHaveLength(0);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("retains exclusive scope across awaited work, releases on rejection, and leaves foreign ownership", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "facts-scope-"));
    try {
      const store = new FactsStore({ allowedRoot: root, appDataDir: root });
      await expect(store.withExclusiveStorageLock(async () => {
        await Promise.resolve();
        expect(fs.existsSync(`${store.filePath}.lock`)).toBe(true);
        throw new Error("fixture-failure");
      })).rejects.toThrow("fixture-failure");
      expect(fs.existsSync(`${store.filePath}.lock`)).toBe(false);
      await store.withExclusiveStorageLock(async () => {
        const lock = `${store.filePath}.lock`;
        for (const name of fs.readdirSync(lock)) fs.unlinkSync(path.join(lock, name));
        fs.writeFileSync(path.join(lock, "foreign-owner"), "foreign");
        await Promise.resolve();
      });
      expect(fs.readFileSync(path.join(`${store.filePath}.lock`, "foreign-owner"), "utf8")).toBe("foreign");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe("FactsStore rotation", () => {
  function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "facts-rotation-"));
    const file = path.join(root, "events.jsonl");
    const threshold = Buffer.byteLength(JSON.stringify(makeSampleEvent("1")) + "\n");
    const options = { allowedRoot: root, customFilePath: file, maxFileSizeBytes: threshold };
    const archives = () => fs.readdirSync(root).filter((name) => name.startsWith("events.jsonl.") && name.endsWith(".jsonl")).sort();
    return { root, file, threshold, options, archives };
  }

  it("recovers an append when the writer dies before refreshing its index or rotating", () => {
    const f = fixture();
    try {
      const event = makeSampleEvent("1");
      const later = makeSampleEvent("2");
      const nonce = "append-crash-fixture";
      const mode = { ...f.options, maxFileSizeBytes: 1 };
      const factsModule = new URL("./facts.ts", import.meta.url).href;
      const script = `
        import fs from "node:fs";
        import { FactsStore } from ${JSON.stringify(factsModule)};
        const [rawOptions, rawEvent, nonce] = process.argv.slice(1);
        const options = JSON.parse(rawOptions);
        const store = new FactsStore({ ...options, lockOwner: { pid: process.pid, nonce } });
        const write = fs.appendFileSync;
        fs.appendFileSync = (file, ...args) => {
          write(file, ...args);
          if (file === store.filePath) {
            fs.writeSync(1, "appended while locked\\n");
            process.kill(process.pid, "SIGKILL");
          }
        };
        store.appendEvents([JSON.parse(rawEvent)]);
      `;
      const child = spawnSync(process.execPath, [
        "--import", "tsx", "--input-type=module", "-e", script,
        JSON.stringify(mode), JSON.stringify(event), nonce,
      ], { cwd: path.resolve(__dirname, "../.."), encoding: "utf8", timeout: 10_000, windowsHide: true });
      expect(child.error).toBeUndefined();
      expect(child.status).not.toBe(0);
      expect(child.stdout, child.stderr).toBe("appended while locked\n");
      expect(f.archives()).toHaveLength(0);
      expect(fs.existsSync(`${f.file}.lock`)).toBe(true);

      const reopened = new FactsStore(mode);
      expect(reopened.recoverAbandonedOwnedLock({ pid: child.pid, nonce })).toBe(true);
      expect(reopened.appendEvents([event, later])).toEqual({ appendedCount: 1, skippedCount: 1 });
      expect(reopened.query()).toEqual([event, later]);
      const storedIds = [f.file, ...f.archives().map((file) => path.join(f.root, file))]
        .flatMap((file) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean))
        .map((line) => (JSON.parse(line) as UsageEvent).eventId);
      expect(storedIds.sort()).toEqual([event.eventId, later.eventId].sort());
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });

  it("reads across rotations, skips out-of-period archives, and deduplicates after reopening", () => {
    const f = fixture();
    try {
      const events = [
        { ...makeSampleEvent("1"), recordedAt: "2026-01-01T00:00:00.000Z" },
        { ...makeSampleEvent("2"), recordedAt: "2026-01-03T00:00:00.000Z" },
        { ...makeSampleEvent("3"), recordedAt: "2026-01-02T00:00:00.000Z" },
      ];
      const writer = new FactsStore(f.options);
      writer.appendEvents([events[0]!]);
      expect(fs.statSync(f.file).size).toBe(f.threshold);
      expect(f.archives()).toHaveLength(0);
      for (const event of events.slice(1)) writer.appendEvents([event]);
      expect(f.archives()).toHaveLength(2);
      const reader = new FactsStore(f.options);
      const opened = vi.spyOn(fs, "openSync");
      try {
        expect(reader.getStats().totalEvents).toBe(3);
        expect(reader.query({
          since: "2026-01-02T00:00:00Z", until: "2026-01-02T00:00:00Z",
        })).toEqual([events[2]]);
        for (const name of f.archives()) {
          expect(opened.mock.calls.some(([file]) => file === path.join(f.root, name))).toBe(false);
        }
      } finally { opened.mockRestore(); }
      expect(reader.query()).toEqual([events[0], events[2], events[1]]);
      expect(reader.getEvent(events[0]!.eventId)).toEqual(events[0]);
      expect(reader.appendEvents([events[0]!, events[1]!, events[2]!])).toEqual({ appendedCount: 0, skippedCount: 3 });
      expect(reader.rebuildIndex().totalEvents).toBe(3);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });

  it("recovers a legacy oversized file when interrupted after rename", () => {
    const f = fixture();
    try {
      const legacy = [makeSampleEvent("1"), makeSampleEvent("2")];
      const legacyText = legacy.map((event) => JSON.stringify(event)).join("\n") + "\n";
      fs.writeFileSync(f.file, legacyText);
      const writer = new FactsStore(f.options);
      expect(writer.query()).toEqual(legacy);
      const original = fs.writeFileSync;
      const creation = vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
        if (file === f.file) throw new Error("interrupted after rename");
        original(file, data, options);
      });
      try {
        expect(() => writer.appendEvents([makeSampleEvent("3")])).toThrow("interrupted after rename");
      } finally { creation.mockRestore(); }
      expect(fs.existsSync(f.file)).toBe(false);
      expect(fs.readFileSync(path.join(f.root, f.archives()[0]!), "utf8")).toBe(legacyText);
      const reopened = new FactsStore(f.options);
      expect(reopened.query()).toEqual(legacy);
      expect(reopened.appendEvents([legacy[0]!])).toEqual({ appendedCount: 0, skippedCount: 1 });
      expect(fs.statSync(f.file).size).toBe(0);
      reopened.appendEvents([makeSampleEvent("3")]);
      expect(reopened.query()).toEqual([...legacy, makeSampleEvent("3")]);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });

  it("deletes only archive files more than 400 days past their rotation", () => {
    const f = fixture();
    const day = 24 * 60 * 60 * 1_000;
    let clock = Date.parse("2025-01-01T00:00:00Z");
    try {
      const writer = new FactsStore({ ...f.options, now: () => new Date(clock) });
      writer.appendEvents([makeSampleEvent("1")]);
      writer.appendEvents([makeSampleEvent("2")]);
      const expired = path.join(f.root, f.archives()[0]!);
      const unrelated = path.join(f.root, "events.jsonl.2025-01-01.backup.jsonl");
      fs.writeFileSync(unrelated, "keep");
      clock += 400 * day;
      writer.appendEvents([makeSampleEvent("3")]);
      expect(fs.existsSync(expired)).toBe(true);
      clock += 1;
      writer.appendEvents([makeSampleEvent("4")]);
      expect(fs.existsSync(expired)).toBe(false);
      expect(f.archives().filter((name) => !name.includes("backup"))).toHaveLength(2);
      expect(fs.readFileSync(unrelated, "utf8")).toBe("keep");
      expect(writer.query()).toEqual([makeSampleEvent("2"), makeSampleEvent("3"), makeSampleEvent("4")]);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });

  it("only reads the appended range and a bounded anchor for a growing active file", () => {
    const f = fixture();
    try {
      const original = Array.from({ length: 600 }, (_, index) => ({
        ...makeSampleEvent("1"), eventId: `fixture-${index}`,
      }));
      fs.writeFileSync(f.file, original.map((event) => JSON.stringify(event) + "\n").join(""));
      const options = { ...f.options, maxFileSizeBytes: 2 * 1024 * 1024 };
      const writer = new FactsStore(options);
      const anotherWriter = new FactsStore(options);
      expect(writer.getStats().totalEvents).toBe(original.length);
      expect(anotherWriter.getStats().totalEvents).toBe(original.length);
      const read = vi.spyOn(fs, "readSync");
      try {
        writer.appendEvents([makeSampleEvent("2")]);
        anotherWriter.appendEvents([makeSampleEvent("2"), makeSampleEvent("3")]);
        expect(writer.getStats().totalEvents).toBe(original.length + 2);
        const bytes = read.mock.results.reduce((count, result) => count + (result.type === "return" ? result.value : 0), 0);
        expect(bytes).toBeLessThan(4_096);
      } finally { read.mockRestore(); }
      expect(new FactsStore(options).query()).toHaveLength(original.length + 2);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });

  it("reuses an indexed file when another writer rotates it", () => {
    const f = fixture();
    try {
      const writer = new FactsStore(f.options);
      const observer = new FactsStore(f.options);
      const first = makeSampleEvent("1");
      writer.appendEvents([first]);
      expect(observer.getStats().totalEvents).toBe(1);
      writer.appendEvents([makeSampleEvent("2")]);
      const archive = path.join(f.root, f.archives()[0]!);
      const opened = vi.spyOn(fs, "openSync");
      try {
        expect(observer.appendEvents([first])).toEqual({ appendedCount: 0, skippedCount: 1 });
        expect(opened.mock.calls.some(([file]) => file === archive)).toBe(false);
      } finally { opened.mockRestore(); }
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });
});

it("does not release a replaced owner file even when its token/body were copied", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "facts-replaced-owner-"));
  try {
    const store = new FactsStore({ allowedRoot: root, appDataDir: root });
    let ownerPath = "";
    await store.withExclusiveStorageLock(() => {
      const lock = `${store.filePath}.lock`;
      ownerPath = path.join(lock, fs.readdirSync(lock)[0]!);
      const replacement = path.join(root, "replaced-owner");
      fs.writeFileSync(replacement, fs.readFileSync(ownerPath));
      fs.renameSync(replacement, ownerPath);
    });
    expect(fs.existsSync(ownerPath)).toBe(true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
