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

export const GROK_CAPABILITIES: readonly Capability[] = [
  "modelPerTurn",
  "timestamps",
  "sessionWorktreeMapping",
];

export class GrokCollector implements HarnessCollector {
  readonly harness = "grok";
  readonly supports = GROK_CAPABILITIES;

  /** Canonical root, fixed at construction; collect payloads cannot widen or move it. */
  private readonly boundHome: string;
  constructor(home?: string) {
    this.boundHome = bindCollectorHome(home, path.join(os.homedir(), ".grok"));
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
    const discovery = discoverFiles(sessionsDir, options.checkpoint?.discovery, (name) => name === "events.jsonl", budget.maxFiles, budget.discoveryDeadline);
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


        // Directory structure: ~/.grok/sessions/<url-encoded-cwd>/<session-id>/events.jsonl
        const sessionDir = path.dirname(filePath);
        const encodedCwdDir = path.dirname(sessionDir);
        let decodedCwd: string | null = null;
        try {
          decodedCwd = decodeURIComponent(path.basename(encodedCwdDir));
        } catch {
          decodedCwd = null;
        }

        const match = matchWorktree(decodedCwd, options.registeredWorktrees);

        for (const { line, offset } of readRes.lines) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }

          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
          if (parsed.type === "turn_started") {
            const sessionId =
              typeof parsed.session_id === "string"
                ? parsed.session_id
                : path.basename(sessionDir);

            const turnNumber =
              typeof parsed.turn_number === "number" ? parsed.turn_number : offset;

            const eventSeed = `grok:${sessionId}:${turnNumber}`;
            const eventId = stableEventId(eventSeed);

            if (seenEventIds.has(eventId)) continue;
            seenEventIds.add(eventId);

            const recordedAt =
              typeof parsed.ts === "string" ? parsed.ts : new Date().toISOString();

            const observedModel =
              typeof parsed.model_id === "string" ? parsed.model_id : null;

            events.push({
              eventId,
              harness: this.harness,
              sessionId,
              turnId: String(turnNumber),
              recordedAt,
              observedModel,
              requestedModel: null,
              cwd: decodedCwd,
              projectKey: match.projectKey,
              seatId: match.seatId,
              tokens: {
                input: null,
                output: null,
                cacheRead: null,
                cacheWrite: null,
                reasoning: null,
                total: null,
              },
              rawUnits: "tokens",
              sourceFile: filePath,
              sourceOffset: offset,
              unsupportedReasons: {
                tokens: "not_recorded_in_local_events",
              },
            });
          }
        }
        checkpoint.files[filePath] = readRes.newCheckpoint;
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
