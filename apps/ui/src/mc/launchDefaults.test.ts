import { describe, expect, it } from "vitest";
import { harnessLaunchSpec, resolveBuilderFleetSpawn } from "./launchDefaults";

describe("harnessLaunchSpec", () => {
  it("launches the requested real Opus 5.6 and GPT-6 Sol models", () => {
    expect(harnessLaunchSpec("claude").model).toBe("claude-opus-5-6");
    expect(harnessLaunchSpec("codex").model).toBe("gpt-6.2-sol");
  });
  it("returns the approved launch table for every coding harness", () => {
    expect(harnessLaunchSpec("claude")).toEqual({ model: "claude-opus-5-6", opts: { effort: "medium" } });
    expect(harnessLaunchSpec("codex")).toEqual({
      model: "gpt-6.2-sol",
      opts: { effort: "medium" },
    });
    expect(harnessLaunchSpec("grok")).toEqual({ model: "grok-4.7", opts: { effort: "high" } });
    expect(harnessLaunchSpec("antigravity")).toEqual({
      model: "gemini-4-hydrogen-high",
      opts: { effort: "high" },
    });
    // "default" is OpenCode's own choice of model: the Runtime passes it no model at all.
    expect(harnessLaunchSpec("opencode")).toEqual({
      model: "default",
      opts: { effort: "n/a" },
    });
    expect(harnessLaunchSpec("muse")).toEqual({
      model: "",
      opts: { effort: "n/a" },
    });
  });

  it("never auto-selects Fable", () => {
    for (const harness of ["claude", "codex", "grok", "antigravity", "opencode", "muse"] as const) {
      const spec = harnessLaunchSpec(harness);
      expect(spec.model.toLowerCase()).not.toContain("fable");
      expect(JSON.stringify(spec).toLowerCase()).not.toContain("fable");
    }
  });

  it("returns empty model and no effort for literal/unknown harnesses", () => {
    expect(harnessLaunchSpec("cmd")).toEqual({ model: "", opts: {} });
    expect(harnessLaunchSpec("unknown")).toEqual({ model: "", opts: {} });
  });
});

describe("resolveBuilderFleetSpawn", () => {
  it("fills an empty bus model from Builder policy and carries its effort", () => {
    expect(resolveBuilderFleetSpawn("codex", "")).toEqual({
      model: "gpt-6.2-sol",
      opts: { effort: "medium" },
    });
  });

  it("preserves an explicit bus model while applying the Builder effort", () => {
    expect(resolveBuilderFleetSpawn("claude", "sonnet")).toEqual({
      model: "sonnet",
      opts: { effort: "medium" },
    });
  });
});
