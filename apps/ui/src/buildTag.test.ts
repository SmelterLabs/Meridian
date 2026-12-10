import { describe, it, expect, vi } from "vitest";
import { buildIdentityMismatch, formatTabTitle, parseBridgeBuildIdentity, readBuildInfo } from "./buildTag";

describe("Bridge build provenance", () => {
  it("keeps missing stamps explicit and distinguishes dirty or mismatched artifacts", () => {
    expect(parseBridgeBuildIdentity({ sha: "legacy" })).toEqual({ sha: "unstamped", date: "unstamped", dirty: null });
    expect(parseBridgeBuildIdentity({ buildSha: "abc1234", uiSourceSha: "1111111", bridgeSourceSha: "2222222" }).source)
      .toEqual({ ui: "1111111", bridge: "2222222" });
    expect(parseBridgeBuildIdentity({ buildSha: "abc1234", uiSourceSha: "unstamped", bridgeSourceSha: "2222222" }).source)
      .toBeUndefined();
  });

  it("raises a mismatch only when neither package's source agrees", () => {
    const bridge = (ui: string, bridgeSrc: string) =>
      ({ sha: "f00dfeed", date: "stamp", dirty: false, source: { ui, bridge: bridgeSrc } });
    // A UI-only release: the UI is newer, the Bridge code is the one it was built beside.
    expect(buildIdentityMismatch({ ui: "cccccccc", bridge: "bbbbbbb1" }, bridge("aaaaaaa1", "bbbbbbb1ffff"))).toBe(false);
    // A Bridge-only release: the Bridge is newer, the UI code is the one it was built beside.
    expect(buildIdentityMismatch({ ui: "aaaaaaa1", bridge: "bbbbbbb1" }, bridge("aaaaaaa1", "bbbbbbb3"))).toBe(false);
    // Both changed and the running Bridge was left behind.
    expect(buildIdentityMismatch({ ui: "cccccccc", bridge: "bbbbbbb4" }, bridge("aaaaaaa1", "bbbbbbb3"))).toBe(true);
    // A missing stamp proves nothing.
    expect(buildIdentityMismatch({ ui: "", bridge: "" }, bridge("aaaaaaa1", "bbbbbbb3"))).toBe(false);
    expect(buildIdentityMismatch({ ui: "cccccccc", bridge: "bbbbbbb4" }, { sha: "f00dfeed", date: "stamp", dirty: false })).toBe(false);
  });
});

describe("formatTabTitle", () => {
  it("returns 'Meridian · dev' when isDev is true", () => {
    expect(formatTabTitle("a1b2c3d 14:30", true)).toBe("Meridian · dev");
    expect(formatTabTitle(undefined, true)).toBe("Meridian · dev");
  });

  it("returns 'Meridian · v<semver>' when a version is provided in production", () => {
    expect(formatTabTitle("1.0.0", false)).toBe("Meridian · v1.0.0");
    expect(formatTabTitle(" 2.14.3 ", false)).toBe("Meridian · v2.14.3");
  });

  it("returns plain 'Meridian' when buildTag is missing or empty and isDev is false", () => {
    expect(formatTabTitle(undefined, false)).toBe("Meridian");
    expect(formatTabTitle(null, false)).toBe("Meridian");
    expect(formatTabTitle("", false)).toBe("Meridian");
    expect(formatTabTitle("   ", false)).toBe("Meridian");
  });

  it("titles the Builder page as its own product", () => {
    expect(formatTabTitle("1.3.12", false, "Meridian Builder")).toBe("Meridian Builder · v1.3.12");
    expect(formatTabTitle(undefined, true, "Meridian Builder")).toBe("Meridian Builder · dev");
    expect(formatTabTitle("1.3.12", false)).toBe("Meridian · v1.3.12"); // default unchanged
  });
});

describe("readBuildInfo", () => {
  it("reads stamped version, sha, and date from globals", () => {
    vi.stubGlobal("__MERIDIAN_VERSION__", "1.2.3");
    vi.stubGlobal("__MERIDIAN_BUILD_SHA__", "ff54d2b");
    vi.stubGlobal("__MERIDIAN_BUILD_DATE__", "2026-09-17");

    expect(readBuildInfo()).toEqual({
      version: "v1.2.3",
      sha: "ff54d2b",
      date: "2026-09-17",
    });
    vi.unstubAllGlobals();
  });

  it("handles sha with dirty suffix", () => {
    vi.stubGlobal("__MERIDIAN_VERSION__", "1.2.3");
    vi.stubGlobal("__MERIDIAN_BUILD_SHA__", "ff54d2b-dirty");
    vi.stubGlobal("__MERIDIAN_BUILD_DATE__", "2026-09-17");

    expect(readBuildInfo()).toEqual({
      version: "v1.2.3",
      sha: "ff54d2b-dirty",
      date: "2026-09-17",
    });
    vi.unstubAllGlobals();
  });

  it("returns empty strings when globals are undefined", () => {
    vi.stubGlobal("__MERIDIAN_VERSION__", undefined);
    vi.stubGlobal("__MERIDIAN_BUILD_SHA__", undefined);
    vi.stubGlobal("__MERIDIAN_BUILD_DATE__", undefined);

    expect(readBuildInfo()).toEqual({
      version: "",
      sha: "",
      date: "",
    });
    vi.unstubAllGlobals();
  });
});
