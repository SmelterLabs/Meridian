import { describe, expect, it } from "vitest";

import { legacyModelTarget, SHARED_LAUNCH_DEFAULTS, SHARED_MODELS } from "./sharedModels";

describe("legacyModelTarget", () => {
  it("maps a retired id to its current id, for the named harness or any", () => {
    expect(legacyModelTarget("grok", "grok-4.6")).toBe("grok-4.7");
    expect(legacyModelTarget(undefined, "grok-4.6")).toBe("grok-4.7");
    expect(legacyModelTarget("codex", "grok-4.6")).toBeUndefined();
    expect(legacyModelTarget("grok", "grok-4.7")).toBeUndefined();
  });

  it("maps a model of a provider Meridian no longer configures to the OpenCode default", () => {
    const [retiredProvider] = SHARED_MODELS.harnesses.opencode!.retiredProviders!;
    const stored = `${retiredProvider}/finch-7b`;
    const fallback = SHARED_LAUNCH_DEFAULTS.opencode!.model;
    expect(legacyModelTarget("opencode", stored)).toBe(fallback);
    expect(legacyModelTarget(undefined, ` ${stored} `)).toBe(fallback);
    expect(legacyModelTarget("codex", stored)).toBeUndefined();
    // The default is not itself under a retired provider, and other providers are left alone.
    expect(fallback.startsWith(`${retiredProvider}/`)).toBe(false);
    expect(legacyModelTarget("opencode", "example-local/finch-7b")).toBeUndefined();
    expect(legacyModelTarget("opencode", retiredProvider!)).toBeUndefined();
  });
});
