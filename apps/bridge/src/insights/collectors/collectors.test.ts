import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ClaudeCollector,
  CodexCollector,
  AntigravityCollector,
  GrokCollector,
  OpenCodeCollector,
  MuseCollector,
  createAllCollectors,
  runAllCollectors,
} from "./index.js";
import {
  matchWorktree,
  readIncrementalLines,
  reconcileCumulativeToDelta,
  resolveAndValidateHarnessHome,
  stableEventId,
  validateDerivedScanDir,
} from "./util.js";
import type { RegisteredSeatWorktree } from "./types.js";
import { FactsStore } from "../facts.js";

describe("Insights Collectors & Capability Matrix", () => {
  const fixturesDir = path.resolve(__dirname, "fixtures");
  const registeredWorktrees: RegisteredSeatWorktree[] = [
    {
      projectKey: "meridian",
      seatId: "w1",
      folder: "C:\\Projects\\Meridian\\w1",
      harness: "claude",
    },
    {
      projectKey: "meridian",
      seatId: "w2",
      folder: "C:\\Projects\\Meridian\\w2",
      harness: "codex",
    },
    {
      projectKey: "meridian",
      seatId: "w7",
      folder: "C:\\Projects\\Meridian\\w7",
      harness: "antigravity",
    },
  ];

  it("exports correct capability flags for every harness", () => {
    const collectors = createAllCollectors();
    expect(collectors.length).toBe(6);

    const claude = collectors.find((c) => c.harness === "claude")!;
    expect(claude.supports).toContain("inputTokens");
    expect(claude.supports).toContain("reasoningTokens");
    expect(claude.supports).toContain("modelPerTurn");

    const codex = collectors.find((c) => c.harness === "codex")!;
    expect(codex.supports).toContain("inputTokens");
    expect(codex.supports).toContain("cumulativeUsage");

    const antigravity = collectors.find((c) => c.harness === "antigravity")!;
    expect(antigravity.supports).toContain("inputTokens");
    expect(antigravity.supports).not.toContain("reasoningTokens");

    const grok = collectors.find((c) => c.harness === "grok")!;
    expect(grok.supports).toContain("modelPerTurn");
    expect(grok.supports).not.toContain("inputTokens");

    const opencode = collectors.find((c) => c.harness === "opencode")!;
    expect(opencode.supports).toEqual([]);

    const muse = collectors.find((c) => c.harness === "muse")!;
    expect(muse.supports).toEqual([]);
  });

  describe("Claude Collector", () => {
    it("collects from authentic redacted Claude fixture with correct token accounting", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-test-"));
      try {
        const projDir = path.join(tmpDir, "projects", "C--Projects-Meridian-w1");
        fs.mkdirSync(projDir, { recursive: true });
        fs.copyFileSync(
          path.join(fixturesDir, "claude-authentic.jsonl"),
          path.join(projDir, "sess-1.jsonl")
        );

        const collector = new ClaudeCollector(tmpDir);
        const res = await collector.collect({
          harnessHome: tmpDir,

          registeredWorktrees,
        });

        expect(res.scannedFiles).toBe(1);
        expect(res.events.length).toBe(2);

        // Turn 1
        const t1 = res.events[0]!;
        expect(t1.sessionId).toBe("0dfc88db-3be6-44ae-94d4-0f3818719924");
        expect(t1.observedModel).toBe("claude-opus-5");
        expect(t1.cwd).toBe("C:\\Projects\\Meridian\\w1");
        expect(t1.projectKey).toBe("meridian");
        expect(t1.seatId).toBe("w1");
        // rawInput (2) + cacheRead (19439) + cacheWrite (9833) = 29274
        expect(t1.tokens.input).toBe(29274);
        expect(t1.tokens.cacheRead).toBe(19439);
        expect(t1.tokens.cacheWrite).toBe(9833);
        expect(t1.tokens.output).toBe(112);
        expect(t1.tokens.reasoning).toBeNull(); // 0 reasoning tokens reported as null or 0
        expect(t1.tokens.total).toBe(29274 + 112);

        // Turn 2
        const t2 = res.events[1]!;
        expect(t2.tokens.reasoning).toBe(25);
        expect(t2.tokens.output).toBe(152); // output already includes 25 thinking tokens
        // total is input + output, reasoning is not double-added
        expect(t2.tokens.total).toBe(t2.tokens.input! + 152);

        // Incremental checkpoint verification
        const secondRun = await collector.collect({
          harnessHome: tmpDir,

          checkpoint: res.checkpoint,
          registeredWorktrees,
        });
        expect(secondRun.events.length).toBe(0);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("handles synthetic duplicate events stably", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-dup-"));
      try {
        const projDir = path.join(tmpDir, "projects", "p1");
        fs.mkdirSync(projDir, { recursive: true });
        fs.copyFileSync(
          path.join(fixturesDir, "synthetic-duplicate-events.jsonl"),
          path.join(projDir, "session.jsonl")
        );

        const collector = new ClaudeCollector(tmpDir);
        const res = await collector.collect({ harnessHome: tmpDir });
        expect(res.events.length).toBe(2); // 3 lines in file, but 1 is duplicate
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("handles synthetic mixed models per turn", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-mixed-"));
      try {
        const projDir = path.join(tmpDir, "projects", "p1");
        fs.mkdirSync(projDir, { recursive: true });
        fs.copyFileSync(
          path.join(fixturesDir, "synthetic-mixed-models.jsonl"),
          path.join(projDir, "session.jsonl")
        );

        const collector = new ClaudeCollector(tmpDir);
        const res = await collector.collect({ harnessHome: tmpDir });
        expect(res.events.length).toBe(2);
        expect(res.events[0]!.observedModel).toBe("claude-sonnet-4");
        expect(res.events[1]!.observedModel).toBe("claude-opus-5");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("Codex Collector", () => {
    it("collects from authentic redacted Codex rollout with turn vs thread usage", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-test-"));
      try {
        const sessDir = path.join(tmpDir, "sessions", "2026", "10", "01");
        fs.mkdirSync(sessDir, { recursive: true });
        fs.copyFileSync(
          path.join(fixturesDir, "codex-authentic.jsonl"),
          path.join(sessDir, "rollout-1.jsonl")
        );

        const collector = new CodexCollector(tmpDir);
        const res = await collector.collect({
          harnessHome: tmpDir,

          registeredWorktrees,
        });

        expect(res.scannedFiles).toBe(1);
        expect(res.events.length).toBe(2);

        const e1 = res.events[0]!;
        expect(e1.sessionId).toBe("01a0f289-b9b4-7733-85bc-8225d5fab8b2");
        expect(e1.observedModel).toBeNull();
        expect(e1.requestedModel).toBe("codex-auto-review");
        expect(e1.unsupportedReasons?.model).toBe("not_recorded_in_usage_record");
        expect(e1.cwd).toBe("C:\\Projects\\Meridian\\w2");
        expect(e1.projectKey).toBe("meridian");
        expect(e1.seatId).toBe("w2");
        expect(e1.tokens.input).toBe(120248);
        expect(e1.tokens.cacheRead).toBe(118528); // subset of input
        expect(e1.tokens.output).toBe(84);
        expect(e1.tokens.reasoning).toBe(21); // subset of output
        expect(e1.tokens.total).toBe(120332); // exactly input + output, no double counting

        // Check cumulativeCounters updated
        expect(
          res.checkpoint.cumulativeCounters?.["01a0f289-b9b4-7733-85bc-8225d5fab8b2"]
        ).toEqual({ input: 3213659, output: 4980 });
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("persists sessionCwd and sessionModel across polls so subsequent events retain attribution", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-persist-"));
      try {
        const sessDir = path.join(tmpDir, "sessions", "persist");
        fs.mkdirSync(sessDir, { recursive: true });
        const filePath = path.join(sessDir, "rollout-persist.jsonl");

        // Write thread_settings_applied
        fs.writeFileSync(
          filePath,
          JSON.stringify({
            type: "event_msg",
            payload: {
              type: "thread_settings_applied",
              cwd: "C:\\Projects\\Meridian\\w2",
              thread_settings: { model: "codex-auto-review" },
            },
          }) + "\n"
        );

        const collector = new CodexCollector(tmpDir);
        // Poll 1: reads thread_settings_applied
        const res1 = await collector.collect({
          harnessHome: tmpDir,

          registeredWorktrees,
        });
        expect(res1.events.length).toBe(0);

        // Append token_usage_record
        fs.appendFileSync(
          filePath,
          JSON.stringify({
            type: "token_usage_record",
            payload: {
              session_id: "sess-persist-1",
              turn_id: "turn-p1",
              usage: { input_tokens: 50, output_tokens: 25 },
            },
          }) + "\n"
        );

        // Poll 2 with previous checkpoint: must retain sessionCwd, projectKey, seatId, requestedModel
        const res2 = await collector.collect({
          harnessHome: tmpDir,

          checkpoint: res1.checkpoint,
          registeredWorktrees,
        });
        expect(res2.events.length).toBe(1);
        const ev = res2.events[0]!;
        expect(ev.cwd).toBe("C:\\Projects\\Meridian\\w2");
        expect(ev.projectKey).toBe("meridian");
        expect(ev.seatId).toBe("w2");
        expect(ev.requestedModel).toBe("codex-auto-review");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("runs synthetic-cumulative-rollover.jsonl through Codex adapter and reconciles deltas with rollover", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-rollover-"));
      try {
        const sessDir = path.join(tmpDir, "sessions", "rollover");
        fs.mkdirSync(sessDir, { recursive: true });
        fs.copyFileSync(
          path.join(fixturesDir, "synthetic-cumulative-rollover.jsonl"),
          path.join(sessDir, "rollout-rollover.jsonl")
        );

        const collector = new CodexCollector(tmpDir);
        const res = await collector.collect({ harnessHome: tmpDir });
        expect(res.events.length).toBe(3);

        // Turn 1: 500, 100
        expect(res.events[0]!.tokens.input).toBe(500);
        expect(res.events[0]!.tokens.output).toBe(100);

        // Turn 2: 800, 150 -> delta: 300, 50
        expect(res.events[1]!.tokens.input).toBe(300);
        expect(res.events[1]!.tokens.output).toBe(50);

        // Turn 3: 200, 40 (rollover) -> delta: 200, 40
        expect(res.events[2]!.tokens.input).toBe(200);
        expect(res.events[2]!.tokens.output).toBe(40);

        // Cumulative counter is updated in checkpoint
        expect(res.checkpoint.cumulativeCounters?.["sess-roll"]).toEqual({
          input: 200,
          output: 40,
        });
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("verifies cache and reasoning subsets are never double added in synthetic fixture", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-subsets-"));
      try {
        const sessDir = path.join(tmpDir, "sessions", "subsets");
        fs.mkdirSync(sessDir, { recursive: true });
        fs.copyFileSync(
          path.join(fixturesDir, "synthetic-cache-reasoning-subsets.jsonl"),
          path.join(sessDir, "rollout-subsets.jsonl")
        );

        const collector = new CodexCollector(tmpDir);
        const res = await collector.collect({ harnessHome: tmpDir });
        expect(res.events.length).toBe(2);

        const ev = res.events[0]!;
        expect(ev.tokens.input).toBe(100);
        expect(ev.tokens.output).toBe(50);
        expect(ev.tokens.total).toBe(150);
        expect(ev.tokens.cacheRead).toBe(80);
        expect(ev.tokens.reasoning).toBe(30);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("handles synthetic torn tail gracefully", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-torn-"));
      try {
        const sessDir = path.join(tmpDir, "sessions", "torn");
        fs.mkdirSync(sessDir, { recursive: true });
        fs.copyFileSync(
          path.join(fixturesDir, "synthetic-torn-tail.jsonl"),
          path.join(sessDir, "rollout-torn.jsonl")
        );

        const collector = new CodexCollector(tmpDir);
        const res = await collector.collect({ harnessHome: tmpDir });
        expect(res.events.length).toBe(1); // 1 valid line before torn tail
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("treats model in cumulative_report as requested label and sets observedModel to null", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-cum-model-"));
      try {
        const sessDir = path.join(tmpDir, "sessions", "cum");
        fs.mkdirSync(sessDir, { recursive: true });
        const filePath = path.join(sessDir, "rollout-cum.jsonl");

        const records = [
          {
            timestamp: "2026-10-01T12:00:00Z",
            type: "cumulative_report",
            payload: {
              session_id: "cum-sess-1",
              model: "model-in-cum-report",
              cumulative_input: 100,
              cumulative_output: 50,
            },
          },
        ];
        fs.writeFileSync(filePath, records.map((r) => JSON.stringify(r)).join("\n") + "\n");

        const collector = new CodexCollector(tmpDir);
        const res = await collector.collect({ harnessHome: tmpDir });
        expect(res.events.length).toBe(1);
        const ev = res.events[0]!;
        expect(ev.observedModel).toBeNull();
        expect(ev.requestedModel).toBe("model-in-cum-report");
        expect(ev.unsupportedReasons?.model).toBe("not_recorded_in_usage_record");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("Antigravity Collector", () => {
    it("collects from authentic redacted Antigravity atlas-usage snapshot", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-test-"));
      try {
        const usageDir = path.join(tmpDir, "atlas-usage");
        fs.mkdirSync(usageDir, { recursive: true });
        fs.copyFileSync(
          path.join(fixturesDir, "antigravity-authentic.json"),
          path.join(usageDir, "session-1.json")
        );

        const collector = new AntigravityCollector(tmpDir);
        const res = await collector.collect({
          harnessHome: tmpDir,

          registeredWorktrees,
        });

        expect(res.scannedFiles).toBe(1);
        expect(res.events.length).toBe(1);

        const ev = res.events[0]!;
        expect(ev.sessionId).toBe("ef1d0f0b-94d0-4f0a-9fc6-7e66f8566d61");
        expect(ev.observedModel).toBe("Gemini 3.8 Flash (High)");
        expect(ev.cwd).toBe("C:\\Projects\\Meridian\\w7");
        expect(ev.projectKey).toBe("meridian");
        expect(ev.seatId).toBe("w7");
        expect(ev.tokens.output).toBe(123);
        expect(ev.tokens.reasoning).toBeNull();
        expect(ev.unsupportedReasons?.reasoning).toBe("not_broken_out_by_provider");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("reconciles session-cumulative fallback to delta with epoch stable event ID and avoids re-emitting on mtime touch", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-epoch-"));
      try {
        const usageDir = path.join(tmpDir, "atlas-usage");
        fs.mkdirSync(usageDir, { recursive: true });
        const filePath = path.join(usageDir, "session-epoch.json");

        const data1 = {
          session_id: "ag-sess-1",
          context_window: { total_input_tokens: 1000, total_output_tokens: 200 },
        };
        fs.writeFileSync(filePath, JSON.stringify(data1));

        const collector = new AntigravityCollector(tmpDir);
        const res1 = await collector.collect({ harnessHome: tmpDir });
        expect(res1.events.length).toBe(1);
        expect(res1.events[0]!.tokens.input).toBe(1000);
        expect(res1.events[0]!.tokens.output).toBe(200);
        const firstEventId = res1.events[0]!.eventId;

        // Touch the file (change mtime) without changing token counters
        const now = new Date(Date.now() + 5000);
        fs.utimesSync(filePath, now, now);

        const res2 = await collector.collect({
          harnessHome: tmpDir,

          checkpoint: res1.checkpoint,
        });
        // Must NOT re-emit event merely because mtime changed!
        expect(res2.events.length).toBe(0);

        // Advance token counters in snapshot
        const data2 = {
          session_id: "ag-sess-1",
          context_window: { total_input_tokens: 1500, total_output_tokens: 300 },
        };
        fs.writeFileSync(filePath, JSON.stringify(data2));

        const res3 = await collector.collect({
          harnessHome: tmpDir,

          checkpoint: res2.checkpoint,
        });
        expect(res3.events.length).toBe(1);
        expect(res3.events[0]!.tokens.input).toBe(500); // 1500 - 1000 delta
        expect(res3.events[0]!.tokens.output).toBe(100); // 300 - 200 delta
        expect(res3.events[0]!.eventId).not.toBe(firstEventId);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("assigns stable event IDs with reset-and-return epoch identity so returning to prior counter pair does not collide", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-epoch-test-"));
      try {
        const usageDir = path.join(tmpDir, "atlas-usage");
        fs.mkdirSync(usageDir, { recursive: true });
        const filePath = path.join(usageDir, "session-epoch.json");

        const collector = new AntigravityCollector(tmpDir);

        // Step 1: Initial state (100, 50)
        fs.writeFileSync(
          filePath,
          JSON.stringify({
            session_id: "ag-sess-epoch",
            context_window: { current_usage: { input_tokens: 100, output_tokens: 50 } },
          })
        );
        const res1 = await collector.collect({ harnessHome: tmpDir });
        expect(res1.events.length).toBe(1);
        const id1 = res1.events[0]!.eventId;

        // Step 2: Reset: drops to (20, 10)
        fs.writeFileSync(
          filePath,
          JSON.stringify({
            session_id: "ag-sess-epoch",
            context_window: { current_usage: { input_tokens: 20, output_tokens: 10 } },
          })
        );
        const res2 = await collector.collect({
          harnessHome: tmpDir,

          checkpoint: res1.checkpoint,
        });
        expect(res2.events.length).toBe(1);
        const id2 = res2.events[0]!.eventId;
        expect(id2).not.toBe(id1);

        // Step 3: Return to prior counter pair (100, 50)
        fs.writeFileSync(
          filePath,
          JSON.stringify({
            session_id: "ag-sess-epoch",
            context_window: { current_usage: { input_tokens: 100, output_tokens: 50 } },
          })
        );
        const res3 = await collector.collect({
          harnessHome: tmpDir,

          checkpoint: res2.checkpoint,
        });
        expect(res3.events.length).toBe(1);
        const id3 = res3.events[0]!.eventId;
        expect(id3).not.toBe(id1);
        expect(id3).not.toBe(id2);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("bounds a long or empty session id so the event is valid", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-session-bound-"));
      const factsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ag-session-facts-"));
      try {
        const usageDir = path.join(tmpDir, "atlas-usage");
        fs.mkdirSync(usageDir, { recursive: true });
        const longId = `sess-${"s".repeat(509)}`;
        const otherLongId = `other-${"t".repeat(508)}`;
        fs.writeFileSync(
          path.join(usageDir, "long.json"),
          JSON.stringify({
            session_id: longId,
            timestamp: "2026-10-04T01:00:00.000Z",
            context_window: { total_input_tokens: 8, total_output_tokens: 2 },
          }),
        );
        fs.writeFileSync(
          path.join(usageDir, "other-long.json"),
          JSON.stringify({
            session_id: otherLongId,
            timestamp: "2026-10-04T01:00:01.000Z",
            context_window: { total_input_tokens: 5, total_output_tokens: 1 },
          }),
        );
        fs.writeFileSync(
          path.join(usageDir, "empty.json"),
          JSON.stringify({
            session_id: "",
            conversation_id: "",
            timestamp: "2026-10-04T01:00:02.000Z",
            context_window: { total_input_tokens: 4, total_output_tokens: 1 },
          }),
        );

        const collector = new AntigravityCollector(tmpDir);
        const res = await collector.collect({ harnessHome: tmpDir });
        expect(res.errors).toEqual([]);
        expect(res.events).toHaveLength(3);
        const sessionIds = res.events.map((event) => event.sessionId);
        expect(new Set(sessionIds).size).toBe(3);
        for (const sessionId of sessionIds) {
          expect(sessionId.length).toBeGreaterThan(0);
          expect(sessionId.length).toBeLessThanOrEqual(512);
          expect(sessionId).not.toBe(longId);
          expect(sessionId).not.toBe(otherLongId);
        }
        expect(sessionIds).not.toContain("");

        const store = new FactsStore({ allowedRoot: factsRoot, appDataDir: factsRoot });
        expect(store.appendEvents(res.events).appendedCount).toBe(3);

        const again = await collector.collect({ harnessHome: tmpDir, checkpoint: res.checkpoint });
        expect(again.events).toHaveLength(0);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        fs.rmSync(factsRoot, { recursive: true, force: true });
      }
    });
  });

  describe("Grok Collector", () => {
    it("reports null tokens with reason from authentic Grok events", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "grok-test-"));
      try {
        const sessDir = path.join(
          tmpDir,
          "sessions",
          "C%3A%5CProjects%5CMeridian%5Cw8",
          "750eb7ff-2043-480f-8c15-98281880b961"
        );
        fs.mkdirSync(sessDir, { recursive: true });
        fs.copyFileSync(
          path.join(fixturesDir, "grok-authentic.jsonl"),
          path.join(sessDir, "events.jsonl")
        );

        const collector = new GrokCollector(tmpDir);
        const res = await collector.collect({
          harnessHome: tmpDir,

          registeredWorktrees: [
            {
              projectKey: "meridian",
              seatId: "w8",
              folder: "C:\\Projects\\Meridian\\w8",
              harness: "grok",
            },
          ],
        });

        expect(res.scannedFiles).toBe(1);
        expect(res.events.length).toBe(2); // 2 turn_started events

        const ev = res.events[0]!;
        expect(ev.observedModel).toBe("grok-4.7");
        expect(ev.cwd).toBe("C:\\Projects\\Meridian\\w8");
        expect(ev.projectKey).toBe("meridian");
        expect(ev.seatId).toBe("w8");
        expect(ev.tokens.input).toBeNull();
        expect(ev.tokens.output).toBeNull();
        expect(ev.tokens.total).toBeNull();
        expect(ev.unsupportedReasons?.tokens).toBe("not_recorded_in_local_events");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("Incremental Correctness (util.ts)", () => {
    it("re-reads from offset 0 upon same-size and larger replacement", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "util-rot-"));
      try {
        const filePath = path.join(tmpDir, "test.log");

        // Initial write: 30 bytes
        fs.writeFileSync(filePath, "line 1: initial content 1234\n");
        const read1 = readIncrementalLines(filePath);
        expect(read1.lines.length).toBe(1);
        expect(read1.rotated).toBe(false);

        // Same-size replacement: 30 bytes with different content
        fs.writeFileSync(filePath, "line 1: REPLACED content 123\n");
        expect(fs.statSync(filePath).size).toBe(read1.newCheckpoint.offset);
        const readSameSize = readIncrementalLines(filePath, read1.newCheckpoint);
        expect(readSameSize.rotated).toBe(true);
        expect(readSameSize.lines.length).toBe(1);
        expect(readSameSize.lines[0]!.line).toBe("line 1: REPLACED content 123");

        // Larger replacement: 50 bytes with different content
        fs.writeFileSync(filePath, "line 1: LARGER REPLACED content with extra bytes!!\n");
        const readLarger = readIncrementalLines(filePath, readSameSize.newCheckpoint);
        expect(readLarger.rotated).toBe(true);
        expect(readLarger.lines.length).toBe(1);
        expect(readLarger.lines[0]!.line).toBe("line 1: LARGER REPLACED content with extra bytes!!");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("leaves unterminated final line un-checkpointed and completes it on next poll with no loss", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "util-unterminated-"));
      try {
        const filePath = path.join(tmpDir, "test.log");

        // Write line 1 (terminated) and line 2 (unterminated)
        fs.writeFileSync(filePath, "complete line 1\nunterminated line");

        // Poll 1: only complete line 1 should be consumed; line 2 left uncheckpointed
        const read1 = readIncrementalLines(filePath);
        expect(read1.lines.length).toBe(1);
        expect(read1.lines[0]!.line).toBe("complete line 1");

        // Append the rest of line 2 and newline
        fs.appendFileSync(filePath, " 2 completed\n");

        // Poll 2 with previous checkpoint: line 2 completed with no loss
        const read2 = readIncrementalLines(filePath, read1.newCheckpoint);
        expect(read2.lines.length).toBe(1);
        expect(read2.lines[0]!.line).toBe("unterminated line 2 completed");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("reads a line longer than maxBytesToRead across polls without discarding it", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "util-long-"));
      try {
        const filePath = path.join(tmpDir, "test.log");
        const longPayload = "x".repeat(120);
        fs.writeFileSync(filePath, `long line: ${longPayload}\n`);

        // Read with maxBytesToRead = 50 (smaller than the 132 byte line)
        const read1 = readIncrementalLines(filePath, undefined, 50);
        expect(read1.lines.length).toBe(0); // Not complete yet

        const read2 = readIncrementalLines(filePath, read1.newCheckpoint, 50);
        expect(read2.lines.length).toBe(0); // Still not complete

        const read3 = readIncrementalLines(filePath, read2.newCheckpoint, 50);
        expect(read3.lines.length).toBe(1); // Complete line assembled!
        expect(read3.lines[0]!.line).toBe(`long line: ${longPayload}`);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("retains prefix across polls for 3-chunk line with EOF after chunk 2 and completes on poll 3", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "util-3chunk-"));
      try {
        const filePath = path.join(tmpDir, "test.log");
        const chunk1 = "A".repeat(20);
        const chunk2 = "B".repeat(20);
        const chunk3 = "C".repeat(20) + "\n";

        // Poll 1: only chunk1 written (20 bytes), maxBytes = 20
        fs.writeFileSync(filePath, chunk1);
        const read1 = readIncrementalLines(filePath, undefined, 20);
        expect(read1.lines.length).toBe(0);
        expect(read1.newCheckpoint.offset).toBe(0); // checkpoint offset must NEVER advance past start of unterminated line

        // Poll 2: chunk2 appended (total 40 bytes). Reaches EOF after chunk 2 with no newline
        fs.appendFileSync(filePath, chunk2);
        const read2 = readIncrementalLines(filePath, read1.newCheckpoint, 20);
        expect(read2.lines.length).toBe(0);
        expect(read2.newCheckpoint.offset).toBe(0); // still 0!

        // Poll 3: chunk3 appended with newline (total 61 bytes)
        fs.appendFileSync(filePath, chunk3);
        const read3 = readIncrementalLines(filePath, read2.newCheckpoint, 25);
        expect(read3.lines.length).toBe(1); // One complete record!
        expect(read3.lines[0]!.line).toBe(chunk1 + chunk2 + "C".repeat(20));
        expect(read3.newCheckpoint.offset).toBe(61); // advances past completed line
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("Harness Home Boundary Tests", () => {
    it("returns canonical path from resolveAndValidateHarnessHome and validateDerivedScanDir to close symlink swaps", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "util-canonical-"));
      try {
        const realHome = path.join(tmpDir, "real-home");
        const realProjects = path.join(realHome, "projects");
        fs.mkdirSync(realProjects, { recursive: true });

        const symlinkHome = path.join(tmpDir, "symlink-home");
        fs.symlinkSync(realHome, symlinkHome);

        // Validate symlinkHome
        const resolvedHome = resolveAndValidateHarnessHome("Claude", symlinkHome, tmpDir);
        // Must return canonical path, NOT the lexical symlink
        expect(resolvedHome).toBe(fs.realpathSync(realHome));

        const derivedLexical = path.join(resolvedHome, "projects");
        const resolvedDerived = validateDerivedScanDir(derivedLexical, resolvedHome);
        expect(resolvedDerived).toBe(fs.realpathSync(realProjects));
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("verifies that a run option cannot widen containment", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "home-boundary-"));
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "outside-home-"));
      try {
        const collectors = createAllCollectors();
        for (const collector of collectors) {
          // Attempting to pass allowedHomeRoot in run options cannot widen containment to outsideDir
          await expect(
            collector.collect({
              harnessHome: outsideDir,
              ...({ allowedHomeRoot: outsideDir } as any),
            })
          ).rejects.toThrow(/escapes bound home/i);
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }
    });

    it("throws when harnessHome escapes constructor-bound home for every collector", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "home-boundary-"));
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "outside-home-"));
      try {
        const collectors = createAllCollectors();
        for (const collector of collectors) {
          await expect(
            collector.collect({

              harnessHome: outsideDir,
            })
          ).rejects.toThrow(/escapes bound home/i);
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }
    });
  });

  describe("Stubs (Muse & OpenCode)", () => {
    it("returns scannedFiles: 0 and explicit unsupported array for Muse and OpenCode", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stubs-test-"));
      try {
        const muse = new MuseCollector(tmpDir);
        const museRes = await muse.collect({});
        expect(museRes.scannedFiles).toBe(0);
        expect(museRes.unsupported).toBeDefined();
        expect(museRes.unsupported!.some((u) => u.field === "tokens")).toBe(true);

        const opencode = new OpenCodeCollector(tmpDir);
        const ocRes = await opencode.collect({});
        expect(ocRes.scannedFiles).toBe(0);
        expect(ocRes.unsupported).toBeDefined();
        expect(ocRes.unsupported!.some((u) => u.field === "tokens")).toBe(true);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("matchWorktree", () => {
    it("attributes a deeper cwd to the nested seat in either registry order, and ignores lookalike prefixes", () => {
      const parent = path.join("C:\\Projects\\Meridian", "w1");
      const nested = path.join(parent, "nested");
      const deeper = path.join(nested, "deeper");
      const parentSeat: RegisteredSeatWorktree = {
        projectKey: "meridian",
        seatId: "w1",
        folder: parent,
        harness: "grok",
      };
      const nestedSeat: RegisteredSeatWorktree = {
        projectKey: "meridian",
        seatId: "nested",
        folder: nested,
        harness: "grok",
      };
      const w10 = path.join("C:\\Projects\\Meridian", "w10");
      const legacy = path.join("C:\\Projects", "Meridian-legacy");
      const project = path.join("C:\\Projects", "Meridian");

      for (const worktrees of [
        [parentSeat, nestedSeat],
        [nestedSeat, parentSeat],
      ]) {
        expect(matchWorktree(deeper, worktrees)).toEqual({ projectKey: "meridian", seatId: "nested" });
        expect(matchWorktree(deeper.replaceAll("\\", "/"), worktrees)).toEqual({
          projectKey: "meridian",
          seatId: "nested",
        });
        expect(matchWorktree(deeper.toUpperCase(), worktrees)).toEqual({
          projectKey: "meridian",
          seatId: "nested",
        });
        expect(matchWorktree(parent, worktrees)).toEqual({ projectKey: "meridian", seatId: "w1" });
        expect(matchWorktree(nested, worktrees)).toEqual({ projectKey: "meridian", seatId: "nested" });
      }

      const parentOnly = [parentSeat];
      expect(matchWorktree(w10, parentOnly)).toEqual({ projectKey: null, seatId: null });
      expect(matchWorktree(path.join(w10, "src"), parentOnly)).toEqual({ projectKey: null, seatId: null });
      expect(matchWorktree(legacy, [{ ...parentSeat, folder: project }])).toEqual({
        projectKey: null,
        seatId: null,
      });
      expect(matchWorktree(path.join(legacy, "w1"), [{ ...parentSeat, folder: project }])).toEqual({
        projectKey: null,
        seatId: null,
      });
    });
  });

  describe("Reconciliation & Utilities", () => {
    it("reconciles cumulative counters to delta and handles resets", () => {
      // First turn
      const t1 = reconcileCumulativeToDelta(500, 100);
      expect(t1.deltaInput).toBe(500);
      expect(t1.deltaOutput).toBe(100);

      // Second turn with higher cumulative
      const t2 = reconcileCumulativeToDelta(800, 150, t1.nextCounter);
      expect(t2.deltaInput).toBe(300);
      expect(t2.deltaOutput).toBe(50);

      // Third turn with reset/rollover (current < previous)
      const t3 = reconcileCumulativeToDelta(200, 40, t2.nextCounter);
      expect(t3.deltaInput).toBe(200);
      expect(t3.deltaOutput).toBe(40);
    });

    it("generates deterministic stable event IDs", () => {
      const id1 = stableEventId("test:seed:1");
      const id2 = stableEventId("test:seed:1");
      const id3 = stableEventId("test:seed:2");
      expect(id1).toBe(id2);
      expect(id1).not.toBe(id3);
      expect(id1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    });
  });

});
