import { describe, expect, it } from "vitest";
import { resolveSeatLaunch } from "./seatLaunch";
import type { RailProfile } from "./railLabel";

describe("resolveSeatLaunch", () => {
  it("resolves an OpenCode seat with a Nemotron row as Nemotron", () => {
    const profiles: RailProfile[] = [
      {
        id: "opencode",
        label: "OpenCode",
        harness: "opencode",
        model: "llama.cpp/qwen3.8-27b",
      },
    ];
    const spec = resolveSeatLaunch(
      {
        id: "meridian-w1",
        folder: "C:\\Projects\\Meridian\\w1",
        harness: "opencode",
        model: "opencode/nemotron-3.5-lightning-free",
        lastProfileId: "opencode",
      },
      null,
      profiles,
    );
    expect(spec).toEqual({
      harness: "opencode",
      model: "opencode/nemotron-3.5-lightning-free",
      effort: "n/a",
      profileId: "opencode",
    });
  });

  it("resolves a Codex seat with a profile at effort high as effort high", () => {
    const profiles: (RailProfile & { effort?: string })[] = [
      {
        id: "codex-high",
        label: "Codex High",
        harness: "codex",
        model: "gpt-5.6-sol",
        effort: "high",
      },
    ];
    const spec = resolveSeatLaunch(
      {
        id: "meridian-w2",
        folder: "C:\\Projects\\Meridian\\w2",
        harness: "codex",
        lastProfileId: "codex-high",
      },
      null,
      profiles as RailProfile[],
    );
    expect(spec).toEqual({
      harness: "codex",
      model: "gpt-5.6-sol",
      effort: "high",
      profileId: "codex-high",
    });
  });

  it("resolves a Codex seat with a profile at effort medium as effort medium", () => {
    const profiles: (RailProfile & { effort?: string })[] = [
      {
        id: "codex-med",
        label: "Codex Med",
        harness: "codex",
        model: "gpt-5.6-sol",
        effort: "medium",
      },
    ];
    const spec = resolveSeatLaunch(
      {
        id: "meridian-w2",
        folder: "C:\\Projects\\Meridian\\w2",
        harness: "codex",
        lastProfileId: "codex-med",
      },
      null,
      profiles as RailProfile[],
    );
    expect(spec).toEqual({
      harness: "codex",
      model: "gpt-5.6-sol",
      effort: "medium",
      profileId: "codex-med",
    });
  });

  it("falls back to harness default effort when profile effort is n/a", () => {
    const profiles: (RailProfile & { effort?: string })[] = [
      {
        id: "codex-na",
        label: "Codex NA",
        harness: "codex",
        model: "gpt-5.6-sol",
        effort: "n/a",
      },
    ];
    const spec = resolveSeatLaunch(
      {
        id: "meridian-w2",
        folder: "C:\\Projects\\Meridian\\w2",
        harness: "codex",
        lastProfileId: "codex-na",
      },
      null,
      profiles as RailProfile[],
    );
    // Codex default effort is "medium"
    expect(spec).toEqual({
      harness: "codex",
      model: "gpt-5.6-sol",
      effort: "medium",
      profileId: "codex-na",
    });
  });

  it("allows row model to override profile model while keeping profile effort", () => {
    const profiles: (RailProfile & { effort?: string })[] = [
      {
        id: "codex-high",
        label: "Codex High",
        harness: "codex",
        model: "gpt-5.6-sol",
        effort: "high",
      },
    ];
    const spec = resolveSeatLaunch(
      {
        id: "meridian-w2",
        folder: "C:\\Projects\\Meridian\\w2",
        harness: "codex",
        model: "gpt-5.6-custom-beta",
        lastProfileId: "codex-high",
      },
      null,
      profiles as RailProfile[],
    );
    expect(spec).toEqual({
      harness: "codex",
      model: "gpt-5.6-custom-beta",
      effort: "high",
      profileId: "codex-high",
    });
  });

  it("returns null for an unassigned seat with no harness", () => {
    const spec = resolveSeatLaunch({ id: "empty", folder: "C:\\Projects\\Meridian\\empty" });
    expect(spec).toBeNull();
  });
});
