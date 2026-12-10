import os from "node:os";
import path from "node:path";
import type {
  Capability,
  CollectorCheckpoint,
  CollectorResult,
  CollectorRunOptions,
  HarnessCollector,
} from "./types.js";
import { bindCollectorHome, resolveAndValidateHarnessHome } from "./util.js";

export const OPENCODE_CAPABILITIES: readonly Capability[] = [];

export class OpenCodeCollector implements HarnessCollector {
  readonly harness = "opencode";
  readonly supports = OPENCODE_CAPABILITIES;

  /** Canonical root, fixed at construction; collect payloads cannot widen or move it. */
  private readonly boundHome: string;
  constructor(home?: string) {
    this.boundHome = bindCollectorHome(home, path.join(os.homedir(), ".config", "opencode"));
  }

  async collect(options: CollectorRunOptions = {}): Promise<CollectorResult> {
    resolveAndValidateHarnessHome(
      this.harness,
      options.harnessHome,
      this.boundHome
    );

    const checkpoint: CollectorCheckpoint = {
      version: 1,
      files: { ...(options.checkpoint?.files ?? {}) },
      cumulativeCounters: { ...(options.checkpoint?.cumulativeCounters ?? {}) },
    };

    return {
      harness: this.harness,
      events: [],
      checkpoint,
      scannedFiles: 0,
      errors: [],
      unsupported: [
        { field: "tokens", reason: "no_plaintext_token_logs" },
        { field: "observedModel", reason: "only_configured_model_available" },
        { field: "timestamps", reason: "only_file_mtime_available" },
      ],
    };
  }
}
