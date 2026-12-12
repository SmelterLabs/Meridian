import { describe, expect, it } from "vitest";

import { harnessDisplayName } from "./harnessDisplayName";
import { CHAT_HARNESSES, CHAT_HARNESS_IDS } from "./harnessTypes";

describe("harnessDisplayName", () => {
  it("names every native harness, never falling through to Claude", () => {
    expect(harnessDisplayName("claude")).toBe("Claude");
    expect(harnessDisplayName("codex")).toBe("Codex");
    expect(harnessDisplayName("grok")).toBe("Grok");
    expect(harnessDisplayName("antigravity")).toBe("Antigravity");
    expect(harnessDisplayName("opencode")).toBe("Opencode");
    // 86akke6y6 rework: without this branch a Muse tile header reads "Claude".
    expect(harnessDisplayName("muse")).toBe("Muse");
  });

  it("names every harness the canonical registry declares", () => {
    // 86akkupvu: driven by the registry rather than a retyped list, so a new
    // harness is covered here the moment it is declared — the Muse miss cannot
    // recur silently.
    for (const id of CHAT_HARNESS_IDS) {
      expect(harnessDisplayName(id)).toBe(CHAT_HARNESSES[id].label);
    }
  });

  it("never renders an unknown harness as a real one", () => {
    // 86akkupvu requirement 4. The old default was "Claude", which is how a Muse
    // tile could carry a Claude header for a whole release: a wrong name is
    // worse than an ugly one, because it is believable.
    expect(harnessDisplayName("nope")).toBe("Nope");
    expect(harnessDisplayName("some-future-harness")).toBe("Some-future-harness");
    // Casing that missed the old exact-match chain used to land on "Claude" too.
    expect(harnessDisplayName("Codex")).toBe("Codex");
  });

  it("claims nothing when nothing was set", () => {
    // Empty/undefined is not Claude either — the rail already refused to call an
    // unset harness "Claude"; that rule now lives here, once, for every caller.
    expect(harnessDisplayName(undefined)).toBe("");
    expect(harnessDisplayName("")).toBe("");
    expect(harnessDisplayName("   ")).toBe("");
  });
});
