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

export const MUSE_CAPABILITIES: readonly Capability[] = [];

export class MuseCollector implements HarnessCollector {
  readonly harness = "muse";
  readonly supports = MUSE_CAPABILITIES;

  /** Canonical root, fixed at construction; collect payloads cannot widen or move it. */
  private readonly boundHome: string;
  constructor(home?: string) {
    this.boundHome = bindCollectorHome(home, path.join(os.homedir(), ".config", "muse"));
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
        { field: "tokens", reason: "no_local_token_telemetry" },
        { field: "observedModel", reason: "only_configured_model_available" },
        { field: "timestamps", reason: "no_per_turn_timestamps" },
      ],
    };
  }
}
