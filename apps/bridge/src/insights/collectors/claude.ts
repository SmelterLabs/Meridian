import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  Capability,
  CoverageReason,
  CollectorCheckpoint,
  CollectorResult,
  CollectorRunOptions,
  HarnessCollector,
  UsageEvent,
} from "./types.js";
import {
  matchWorktree,
  collectorBudget,
  discoverFiles,
  readIncrementalLines,
  bindCollectorHome,
  resolveAndValidateHarnessHome,
  stableEventId,
  validateDerivedScanDir,
} from "./util.js";

export const CLAUDE_CAPABILITIES: readonly Capability[] = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
  "modelPerTurn",
  "timestamps",
  "perTurnUsage",
  "sessionWorktreeMapping",
];

export class ClaudeCollector implements HarnessCollector {
  readonly harness = "claude";
  readonly supports = CLAUDE_CAPABILITIES;

  /** Canonical root, fixed at construction; collect payloads cannot widen or move it. */
  private readonly boundHome: string;
  constructor(home?: string) {
    this.boundHome = bindCollectorHome(home, process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"));
  }

  async collect(options: CollectorRunOptions = {}): Promise<CollectorResult> {
    const home = resolveAndValidateHarnessHome(
      this.harness,
      options.harnessHome,
      this.boundHome
    );

    const projectsDir = validateDerivedScanDir(path.join(home, "projects"), home);
    const checkpoint: CollectorCheckpoint = {
      version: 1,
      files: { ...(options.checkpoint?.files ?? {}) },
      cumulativeCounters: { ...(options.checkpoint?.cumulativeCounters ?? {}) },
    };

    if (!fs.existsSync(projectsDir)) {
      return {
        harness: this.harness,
        events: [],
        checkpoint,
        scannedFiles: 0,
        errors: [],
      };
    }

    const budget = collectorBudget(options);
    const discovery = discoverFiles(projectsDir, options.checkpoint?.discovery, (name) => name.endsWith(".jsonl"), budget.maxFiles, budget.discoveryDeadline);
    let coverageReason: CoverageReason | undefined = discovery.coverageReason;
    let bytesLeft = budget.bytes;
    let scannedFiles = 0;
    let cursor = options.checkpoint?.discovery ?? { root: projectsDir, stack: [] };

    const events: UsageEvent[] = [];
    const errors: string[] = [];
    const seenEventIds = new Set<string>();

    for (const candidate of discovery.files) {
      if (performance.now() >= budget.deadline) { coverageReason = "time_limit"; break; }
      if (bytesLeft <= 0) { coverageReason = "byte_limit"; break; }
      const filePath = candidate.file;
      scannedFiles++;
      cursor = candidate.cursor;
      try {
        const fileCp = checkpoint.files[filePath];
        const readRes = readIncrementalLines(
          filePath,
          fileCp,
          Math.min(budget.perFile, bytesLeft),
          home
        );
        bytesLeft -= readRes.bytesRead;
        if (readRes.partial) coverageReason = "byte_limit";

        let sessionCwd: string | null = readRes.rotated ? null : fileCp?.sessionCwd ?? null;
        const initialMatch = matchWorktree(sessionCwd, options.registeredWorktrees);
        let sessionProjectKey = initialMatch.projectKey;
        let sessionSeatId = initialMatch.seatId;

        for (const { line, offset } of readRes.lines) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(line);
          } catch {
            // Torn or malformed line, skip gracefully
            continue;
          }

          if (typeof parsed !== "object" || parsed === null) continue;

          // Extract session cwd if present on attachment/title
          if (typeof parsed.cwd === "string" && !sessionCwd) {
            sessionCwd = parsed.cwd;
            const match = matchWorktree(sessionCwd, options.registeredWorktrees);
            sessionProjectKey = match.projectKey;
            sessionSeatId = match.seatId;
          }

          if (parsed.type === "assistant") {
            const msg =
              typeof parsed.message === "object" && parsed.message !== null
                ? (parsed.message as Record<string, unknown>)
                : undefined;

            const usage =
              (msg?.usage as Record<string, unknown> | undefined) ||
              (parsed.usage as Record<string, unknown> | undefined);

            if (!usage) continue;

            const sessionId =
              typeof parsed.sessionId === "string"
                ? parsed.sessionId
                : path.basename(filePath, ".jsonl");

            const turnId =
              typeof msg?.id === "string"
                ? msg.id
                : typeof parsed.uuid === "string"
                ? parsed.uuid
                : null;

            const eventSeed = `claude:${sessionId}:${turnId ?? offset}`;
            const eventId = stableEventId(eventSeed);

            if (seenEventIds.has(eventId)) continue;
            seenEventIds.add(eventId);

            const recordedAt =
              typeof parsed.timestamp === "string"
                ? parsed.timestamp
                : new Date().toISOString();

            const observedModel =
              typeof msg?.model === "string"
                ? msg.model
                : typeof parsed.model === "string"
                ? parsed.model
                : null;

            const cwd = typeof parsed.cwd === "string" ? parsed.cwd : sessionCwd;
            const eventMatch = matchWorktree(cwd, options.registeredWorktrees);

            // Safe numeric parsing for tokens
            const rawInput = typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
            const cacheRead = typeof usage.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : 0;
            const cacheWrite = typeof usage.cache_creation_input_tokens === "number" ? usage.cache_creation_input_tokens : 0;
            const totalInput = rawInput + cacheRead + cacheWrite;

            const output = typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
            const details = usage.output_tokens_details as Record<string, unknown> | undefined;
            const reasoning = typeof details?.thinking_tokens === "number" ? details.thinking_tokens : 0;

            // Notice: reasoning is a subset of output, never double-added!
            const total = totalInput + output;

            events.push({
              eventId,
              harness: this.harness,
              sessionId,
              turnId,
              recordedAt,
              observedModel,
              requestedModel: null,
              cwd,
              projectKey: eventMatch.projectKey,
              seatId: eventMatch.seatId,
              tokens: {
                input: totalInput,
                output,
                cacheRead: cacheRead > 0 ? cacheRead : null,
                cacheWrite: cacheWrite > 0 ? cacheWrite : null,
                reasoning: reasoning > 0 ? reasoning : null,
                total,
              },
              rawUnits: "tokens",
              sourceFile: filePath,
              sourceOffset: offset,
            });
          }
        }
        checkpoint.files[filePath] = { ...readRes.newCheckpoint, sessionCwd,
          projectKey: sessionProjectKey, seatId: sessionSeatId };
      } catch (err: unknown) {
        errors.push(`Error reading ${filePath}: ${String(err)}`);
      }
    }

    return {
      harness: this.harness,
      events,
      checkpoint: { ...checkpoint, discovery: scannedFiles === discovery.files.length ? discovery.cursor : cursor },
      ...(coverageReason ? { coverageReason } : {}),
      scannedFiles,
      errors,
    };
  }
}
