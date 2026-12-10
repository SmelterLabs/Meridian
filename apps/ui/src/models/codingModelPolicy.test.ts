import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { harnessLaunchSpec } from "../mc/launchDefaults";
import { MODEL_REGISTRY } from "./registry";

/**
 * The same model constant used to live in four files across three languages
 * (Rust `harness/codex.rs`, `mc/launchDefaults.ts`, `models/registry.ts`,
 * phone-bridge `cli-harness.ts`) with nothing tying them together. A bump that
 * missed one file made chat silently run a different model than terminals, and
 * no test failed.
 *
 * `shared/coding-model-policy.json` is now the single checked-in source of the
 * defaults. The cockpit (`mc/launchDefaults.ts`, `models/registry.ts`) and the
 * Bridge (`model-defaults-policy.ts`) read it directly; the Rust harness keeps
 * its own constants and asserts them against it (`harness/codex.rs`,
 * `harness/claude.rs`). These tests pin the cockpit's reading of the file.
 */
const REPO_ROOT = join(fileURLToPath(import.meta.url), "..", "..", "..", "..", "..");
const POLICY_PATH = join(REPO_ROOT, "shared", "coding-model-policy.json");

interface CodingModelPolicy {
  harnesses: Record<string, { model: string; effort: string }>;
  fastLane: { codex: string[]; claude: string[] };
}

const policy = JSON.parse(
  readFileSync(POLICY_PATH, "utf8"),
) as CodingModelPolicy;

describe("shared coding-model policy", () => {
  it("is readable and covers every coding harness", () => {
    expect(Object.keys(policy.harnesses).sort()).toEqual([
      "antigravity",
      "claude",
      "codex",
      "grok",
      "opencode",
    ]);
  });

  it("matches launchDefaults' model + effort for every harness", () => {
    for (const [harness, expected] of Object.entries(policy.harnesses)) {
      const spec = harnessLaunchSpec(harness);
      expect(spec.model, `${harness} model`).toBe(expected.model);
      expect(spec.opts.effort, `${harness} effort`).toBe(expected.effort);
    }
  });

  it("names a canonical model in the registry for every harness", () => {
    for (const [harness, expected] of Object.entries(policy.harnesses)) {
      const entry = MODEL_REGISTRY.find(
        (model) => model.canonicalId === expected.model,
      );
      expect(entry, `${expected.model} must exist in MODEL_REGISTRY`).toBeDefined();
      expect(entry?.harness, `${expected.model} harness`).toBe(harness);
      expect(entry?.defaultForHarness, `${expected.model} default`).toBe(true);
    }
  });

  it("defines the paid fast-lane args for every supported harness", () => {
    expect(policy.fastLane.codex).toEqual([
      "-c",
      'service_tier="fast"',
      "--enable",
      "fast_mode",
    ]);
    expect(policy.fastLane.claude).toEqual([
      "--settings",
      '{"fastMode":true}',
    ]);
  });
});
