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
  SessionCumulativeCounter,
  UsageEvent,
} from "./types.js";
import {
  matchWorktree,
  collectorBudget,
  discoverFiles,
  readIncrementalLines,
  reconcileCumulativeToDelta,
  bindCollectorHome,
  resolveAndValidateHarnessHome,
  stableEventId,
  validateDerivedScanDir,
} from "./util.js";

export const CODEX_CAPABILITIES: readonly Capability[] = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
  "modelPerTurn",
  "timestamps",
  "perTurnUsage",
  "cumulativeUsage",
  "sessionWorktreeMapping",
];

export class CodexCollector implements HarnessCollector {
  readonly harness = "codex";
  readonly supports = CODEX_CAPABILITIES;

  /** Canonical root, fixed at construction; collect payloads cannot widen or move it. */
  private readonly boundHome: string;
  constructor(home?: string) {
    this.boundHome = bindCollectorHome(home, process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
  }

  async collect(options: CollectorRunOptions = {}): Promise<CollectorResult> {
    const home = resolveAndValidateHarnessHome(
      this.harness,
      options.harnessHome,
      this.boundHome
    );

    const sessionsDir = validateDerivedScanDir(path.join(home, "sessions"), home);
    const checkpoint: CollectorCheckpoint = {
      version: 1,
      files: { ...(options.checkpoint?.files ?? {}) },
      cumulativeCounters: { ...(options.checkpoint?.cumulativeCounters ?? {}) },
    };

    if (!fs.existsSync(sessionsDir)) {
      return {
        harness: this.harness,
        events: [],
        checkpoint,
        scannedFiles: 0,
        errors: [],
      };
    }

    const budget = collectorBudget(options);
    const discovery = discoverFiles(sessionsDir, options.checkpoint?.discovery, (name) => name.endsWith(".jsonl"), budget.maxFiles, budget.discoveryDeadline);
    let coverageReason: CoverageReason | undefined = discovery.coverageReason;
    let bytesLeft = budget.bytes;
    let scannedFiles = 0;
    let cursor = options.checkpoint?.discovery ?? { root: sessionsDir, stack: [] };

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
        let sessionModel: string | null = readRes.rotated ? null : fileCp?.sessionModel ?? null;
        const initialMatch = matchWorktree(sessionCwd, options.registeredWorktrees);
        let sessionProjectKey = initialMatch.projectKey;
        let sessionSeatId = initialMatch.seatId;

        for (const { line, offset } of readRes.lines) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }

          if (typeof parsed !== "object" || parsed === null) continue;

          const payload =
            typeof parsed.payload === "object" && parsed.payload !== null
              ? (parsed.payload as Record<string, unknown>)
              : undefined;

          // Check for thread_settings_applied to capture cwd and model
          if (payload?.type === "thread_settings_applied") {
            if (typeof payload.cwd === "string") {
              sessionCwd = payload.cwd;
              const match = matchWorktree(sessionCwd, options.registeredWorktrees);
              sessionProjectKey = match.projectKey;
              sessionSeatId = match.seatId;
            }
            const settings = payload.thread_settings as Record<string, unknown> | undefined;
            if (typeof settings?.model === "string") {
              sessionModel = settings.model;
            }
          }

          // Check for token_usage_record or cumulative_report
          if ((parsed.type === "token_usage_record" || parsed.type === "cumulative_report") && payload) {
            const usage =
              (payload.turn_token_usage as Record<string, unknown> | undefined) ||
              (payload.usage as Record<string, unknown> | undefined);

            const threadUsage =
              (payload.thread_token_usage as Record<string, unknown> | undefined) ||
              (typeof payload.cumulative_input === "number"
                ? { input_tokens: payload.cumulative_input, output_tokens: payload.cumulative_output }
                : undefined);

            if (!usage && !threadUsage) continue;

            const sessionId =
              typeof payload.session_id === "string"
                ? payload.session_id
                : path.basename(filePath, ".jsonl");

            const turnId =
              typeof payload.turn_id === "string"
                ? payload.turn_id
                : typeof payload.response_id === "string"
                ? payload.response_id
                : null;

            const eventSeed = `codex:${sessionId}:${turnId ?? offset}`;
            const eventId = stableEventId(eventSeed);

            if (seenEventIds.has(eventId)) continue;
            seenEventIds.add(eventId);

            const recordedAt =
              typeof parsed.timestamp === "string"
                ? parsed.timestamp
                : new Date().toISOString();

            const counters = (checkpoint.cumulativeCounters as Record<string, SessionCumulativeCounter>);
            const prevCounter = counters[sessionId];

            let deltaInput = 0;
            let deltaOutput = 0;

            if (threadUsage) {
              const cumInput = typeof threadUsage.input_tokens === "number" ? threadUsage.input_tokens : 0;
              const cumOutput = typeof threadUsage.output_tokens === "number" ? threadUsage.output_tokens : 0;
              const recon = reconcileCumulativeToDelta(cumInput, cumOutput, prevCounter);
              counters[sessionId] = recon.nextCounter;
              deltaInput = recon.deltaInput;
              deltaOutput = recon.deltaOutput;
            } else if (usage) {
              deltaInput = typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
              deltaOutput = typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
            }

            const turnUsage = payload.turn_token_usage as Record<string, unknown> | undefined;
            let input: number;
            let output: number;

            if (turnUsage && typeof turnUsage.input_tokens === "number") {
              input = turnUsage.input_tokens;
              output = typeof turnUsage.output_tokens === "number" ? turnUsage.output_tokens : deltaOutput;
            } else if (usage && !threadUsage && typeof usage.input_tokens === "number") {
              input = usage.input_tokens;
              output = typeof usage.output_tokens === "number" ? usage.output_tokens : deltaOutput;
            } else {
              input = deltaInput;
              output = deltaOutput;
            }

            const cacheRead = typeof usage?.cached_input_tokens === "number" ? usage.cached_input_tokens : 0;
            const cacheWrite = typeof usage?.cache_write_input_tokens === "number" ? usage.cache_write_input_tokens : 0;
            const reasoning = typeof usage?.reasoning_output_tokens === "number" ? usage.reasoning_output_tokens : 0;
            const total = typeof usage?.total_tokens === "number" ? usage.total_tokens : input + output;

            const isCumulativeReport = parsed.type === "cumulative_report";

            // observedModel comes exclusively from a per-turn usage record's model field;
            // cumulative_report / thread-level model fields are requested/configured labels.
            let observedModel: string | null = null;
            let requestedModel: string | null = sessionModel;

            if (isCumulativeReport) {
              observedModel = null;
              const reportModel =
                typeof payload.model === "string"
                  ? payload.model
                  : typeof parsed.model === "string"
                  ? parsed.model
                  : null;
              if (reportModel) {
                requestedModel = reportModel;
              }
            } else {
              const turnModel =
                typeof usage?.model === "string"
                  ? (usage.model as string)
                  : typeof payload.model === "string"
                  ? payload.model
                  : null;
              observedModel = turnModel;
            }

            events.push({
              eventId,
              harness: this.harness,
              sessionId,
              turnId,
              recordedAt,
              observedModel,
              requestedModel,
              cwd: sessionCwd,
              projectKey: sessionProjectKey,
              seatId: sessionSeatId,
              tokens: {
                input,
                output,
                cacheRead: cacheRead > 0 ? cacheRead : null,
                cacheWrite: cacheWrite > 0 ? cacheWrite : null,
                reasoning: reasoning > 0 ? reasoning : null,
                total,
              },
              rawUnits: "tokens",
              sourceFile: filePath,
              sourceOffset: offset,
              ...(observedModel === null ? { unsupportedReasons: { model: "not_recorded_in_usage_record" } } : {}),
            });
          }
        }

        checkpoint.files[filePath] = {
          ...readRes.newCheckpoint,
          sessionCwd,
          sessionModel,
          projectKey: sessionProjectKey,
          seatId: sessionSeatId,
        };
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
