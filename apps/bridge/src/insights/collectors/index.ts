export * from "./types.js";
export * from "./util.js";
export * from "./claude.js";
export * from "./codex.js";
export * from "./antigravity.js";
export * from "./grok.js";
export * from "./opencode.js";
export * from "./muse.js";

import { ClaudeCollector } from "./claude.js";
import { CodexCollector } from "./codex.js";
import { AntigravityCollector } from "./antigravity.js";
import { GrokCollector } from "./grok.js";
import { OpenCodeCollector } from "./opencode.js";
import { MuseCollector } from "./muse.js";
import type {
  CollectorCheckpoint,
  CollectorResult,
  CollectorRunOptions,
  HarnessCollector,
  UsageEvent,
} from "./types.js";

export function createAllCollectors(): HarnessCollector[] {
  return [
    new ClaudeCollector(),
    new CodexCollector(),
    new AntigravityCollector(),
    new GrokCollector(),
    new OpenCodeCollector(),
    new MuseCollector(),
  ];
}

/** One collector bound to a fixed home. Omitted home keeps that harness's environment default. */
export function createCollector(harness: string, home?: string): HarnessCollector | null {
  switch (harness) {
    case "claude": return home === undefined ? new ClaudeCollector() : new ClaudeCollector(home);
    case "codex": return home === undefined ? new CodexCollector() : new CodexCollector(home);
    case "antigravity": return home === undefined ? new AntigravityCollector() : new AntigravityCollector(home);
    case "grok": return home === undefined ? new GrokCollector() : new GrokCollector(home);
    case "opencode": return home === undefined ? new OpenCodeCollector() : new OpenCodeCollector(home);
    case "muse": return home === undefined ? new MuseCollector() : new MuseCollector(home);
    default: return null;
  }
}

export async function runAllCollectors(
  options: CollectorRunOptions = {}
): Promise<{
  readonly events: readonly UsageEvent[];
  readonly checkpoints: Record<string, CollectorCheckpoint>;
  readonly results: readonly CollectorResult[];
}> {
  const collectors = createAllCollectors();
  const allEvents: UsageEvent[] = [];
  const checkpoints: Record<string, CollectorCheckpoint> = {};
  const results: CollectorResult[] = [];

  for (const c of collectors) {
    const res = await c.collect(options);
    results.push(res);
    allEvents.push(...res.events);
    checkpoints[c.harness] = res.checkpoint;
  }

  // Sort events chronologically
  allEvents.sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));

  return {
    events: allEvents,
    checkpoints,
    results,
  };
}
