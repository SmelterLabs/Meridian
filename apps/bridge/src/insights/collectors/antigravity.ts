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
  computeFileFingerprint,
  collectorBudget,
  discoverFiles,
  isContainedFile,
  matchWorktree,
  reconcileCumulativeToDelta,
  bindCollectorHome,
  resolveAndValidateHarnessHome,
  stableEventId,
  validateDerivedScanDir,
} from "./util.js";

/** FactsStore rejects an empty sessionId or one longer than this. */
const SESSION_ID_MAX = 512;

function boundSessionId(value: string): string {
  if (value.length > 0 && value.length <= SESSION_ID_MAX) return value;
  return stableEventId(`antigravity:${value}`);
}

function sessionIdFromDocument(doc: Record<string, unknown>, filePath: string): string {
  const session = typeof doc.session_id === "string" ? doc.session_id : "";
  const conversation = typeof doc.conversation_id === "string" ? doc.conversation_id : "";
  const chosen = session.length > 0 ? session : conversation.length > 0 ? conversation : path.basename(filePath, ".json");
  return boundSessionId(chosen);
}

export const ANTIGRAVITY_CAPABILITIES: readonly Capability[] = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "timestamps",
  "cumulativeUsage",
  "sessionWorktreeMapping",
];

export class AntigravityCollector implements HarnessCollector {
  readonly harness = "antigravity";
  readonly supports = ANTIGRAVITY_CAPABILITIES;

  /** Canonical root, fixed at construction; collect payloads cannot widen or move it. */
  private readonly boundHome: string;
  constructor(home?: string) {
    this.boundHome = bindCollectorHome(home, path.join(os.homedir(), ".gemini", "antigravity-cli"));
  }

  async collect(options: CollectorRunOptions = {}): Promise<CollectorResult> {
    const home = resolveAndValidateHarnessHome(
      this.harness,
      options.harnessHome,
      this.boundHome
    );

    const usageDir = validateDerivedScanDir(path.join(home, "atlas-usage"), home);
    const checkpoint: CollectorCheckpoint = {
      version: 1,
      files: { ...(options.checkpoint?.files ?? {}) },
      cumulativeCounters: { ...(options.checkpoint?.cumulativeCounters ?? {}) },
    };

    if (!fs.existsSync(usageDir)) {
      return {
        harness: this.harness,
        events: [],
        checkpoint,
        scannedFiles: 0,
        errors: [],
      };
    }

    const budget = collectorBudget(options);
    const discovery = discoverFiles(usageDir, options.checkpoint?.discovery,
      (name) => name.endsWith(".json"), budget.maxFiles, budget.discoveryDeadline);
    let coverageReason: CoverageReason | undefined = discovery.coverageReason;
    let bytesLeft = budget.bytes;
    let scannedFiles = 0;
    let cursor = options.checkpoint?.discovery ?? { root: usageDir, stack: [] };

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
        if (!isContainedFile(filePath, usageDir)) continue;
        const stat = fs.statSync(filePath);
        const fingerprint = computeFileFingerprint(filePath);
        const previous = checkpoint.files[filePath];
        if (previous?.offset === stat.size && previous.mtimeMs === stat.mtimeMs && previous.fingerprint === fingerprint) continue;
        if (stat.size > Math.min(budget.perFile, bytesLeft)) { coverageReason = "byte_limit"; continue; }
        // Read at most the statted size even if a concurrent writer grows the file.
        const buffer = Buffer.alloc(stat.size);
        const fd = fs.openSync(filePath, "r");
        let bytesRead: number;
        try { bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0); }
        finally { fs.closeSync(fd); }
        bytesLeft -= bytesRead;
        const raw = buffer.subarray(0, bytesRead).toString("utf8");
        let doc: Record<string, unknown>;
        try {
          doc = JSON.parse(raw);
        } catch {
          continue;
        }

        if (typeof doc !== "object" || doc === null || Array.isArray(doc)) continue;
        const sessionId = sessionIdFromDocument(doc, filePath);

        const cwd =
          typeof doc.cwd === "string"
            ? doc.cwd
            : typeof (doc.workspace as Record<string, unknown> | undefined)?.project_dir === "string"
            ? ((doc.workspace as Record<string, unknown>).project_dir as string)
            : null;

        const match = matchWorktree(cwd, options.registeredWorktrees);

        const modelObj = doc.model as Record<string, unknown> | undefined;
        const observedModel =
          typeof modelObj?.id === "string"
            ? modelObj.id
            : typeof modelObj?.display_name === "string"
            ? modelObj.display_name
            : null;

        const ctx = doc.context_window as Record<string, unknown> | undefined;
        const cur = ctx?.current_usage as Record<string, unknown> | undefined;

        const cumInput = typeof cur?.input_tokens === "number" ? cur.input_tokens : (typeof ctx?.total_input_tokens === "number" ? ctx.total_input_tokens : 0);
        const cumOutput = typeof cur?.output_tokens === "number" ? cur.output_tokens : (typeof ctx?.total_output_tokens === "number" ? ctx.total_output_tokens : 0);
        const cacheRead = typeof cur?.cache_read_input_tokens === "number" ? cur.cache_read_input_tokens : 0;
        const cacheWrite = typeof cur?.cache_creation_input_tokens === "number" ? cur.cache_creation_input_tokens : 0;

        const counters = (checkpoint.cumulativeCounters as Record<string, SessionCumulativeCounter>);
        const prevCounter = counters[sessionId];

        const isReset = prevCounter ? (cumInput < prevCounter.input || cumOutput < prevCounter.output) : false;
        const currentEpoch = prevCounter
          ? isReset
            ? (prevCounter.epoch ?? 0) + 1
            : (prevCounter.epoch ?? 0)
          : 0;

        const recon = reconcileCumulativeToDelta(cumInput, cumOutput, prevCounter);

        // If no tokens changed and counter was already seen and not a reset, do not re-emit
        if (prevCounter && recon.deltaInput === 0 && recon.deltaOutput === 0 && !isReset) {
          checkpoint.files[filePath] = {
            offset: stat.size,
            fingerprint,
            mtimeMs: stat.mtimeMs,
          };
          continue;
        }

        const deltaIndex = isReset ? 0 : (prevCounter ? (prevCounter.deltaIndex ?? 0) + 1 : 0);

        counters[sessionId] = {
          input: recon.nextCounter.input,
          output: recon.nextCounter.output,
          epoch: currentEpoch,
          deltaIndex,
        };

        const eventId = stableEventId(`antigravity:${sessionId}:${currentEpoch}:${deltaIndex}`);

        if (seenEventIds.has(eventId)) continue;
        seenEventIds.add(eventId);

        const deltaInput = recon.deltaInput;
        const deltaOutput = recon.deltaOutput;
        const total = deltaInput + deltaOutput + cacheRead + cacheWrite;
        const recordedAt = typeof doc.timestamp === "string" ? doc.timestamp : new Date(stat.mtimeMs).toISOString();

        events.push({
          eventId,
          harness: this.harness,
          sessionId,
          turnId: null,
          recordedAt,
          observedModel,
          requestedModel: null,
          cwd,
          projectKey: match.projectKey,
          seatId: match.seatId,
          tokens: {
            input: deltaInput + cacheRead + cacheWrite,
            output: deltaOutput,
            cacheRead: cacheRead > 0 ? cacheRead : null,
            cacheWrite: cacheWrite > 0 ? cacheWrite : null,
            reasoning: null,
            total,
          },
          rawUnits: "tokens",
          sourceFile: filePath,
          sourceOffset: 0,
          unsupportedReasons: {
            reasoning: "not_broken_out_by_provider",
          },
        });

        checkpoint.files[filePath] = {
          offset: stat.size,
          fingerprint,
          mtimeMs: stat.mtimeMs,
          lastProcessedTimestamp: recordedAt,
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
