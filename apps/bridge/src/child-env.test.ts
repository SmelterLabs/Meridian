import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cliChildEnvironment,
  isSccacheAvailable,
  isSccacheEnabled,
  opencodeHome,
  setSccacheDetectorForTests,
} from "./child-env.js";

describe("cliChildEnvironment — opt-in sccache support", () => {
  afterEach(() => {
    setSccacheDetectorForTests(null);
  });

  it("does not inject RUSTC_WRAPPER by default even when sccache is installed", () => {
    setSccacheDetectorForTests(() => true);
    expect(isSccacheAvailable()).toBe(true);
    expect(isSccacheEnabled({ PATH: "/usr/bin" })).toBe(false);
    const env = cliChildEnvironment({ PATH: "/usr/bin" });
    expect(env.RUSTC_WRAPPER).toBeUndefined();
    expect(env.CARGO_TARGET_DIR).toBeUndefined();
  });

  it("injects RUSTC_WRAPPER=sccache when opted in via MERIDIAN_USE_SCCACHE=1 and sccache is installed", () => {
    setSccacheDetectorForTests(() => true);
    const env = cliChildEnvironment({ PATH: "/usr/bin", MERIDIAN_USE_SCCACHE: "1" });
    expect(env.RUSTC_WRAPPER).toBe("sccache");
    expect(env.CARGO_TARGET_DIR).toBeUndefined();
  });

  it("preserves an existing RUSTC_WRAPPER without overwriting it", () => {
    setSccacheDetectorForTests(() => true);
    const env = cliChildEnvironment({
      PATH: "/usr/bin",
      MERIDIAN_USE_SCCACHE: "1",
      RUSTC_WRAPPER: "/custom/wrapper",
    });
    expect(env.RUSTC_WRAPPER).toBe("/custom/wrapper");
    expect(env.CARGO_TARGET_DIR).toBeUndefined();
  });

  it("does not inject RUSTC_WRAPPER when opted in but sccache is not installed", () => {
    setSccacheDetectorForTests(() => false);
    expect(isSccacheAvailable()).toBe(false);
    const env = cliChildEnvironment({ PATH: "/usr/bin", MERIDIAN_USE_SCCACHE: "1" });
    expect(env.RUSTC_WRAPPER).toBeUndefined();
    expect(env.CARGO_TARGET_DIR).toBeUndefined();
  });
});

describe("opencodeHome", () => {
  // The Runtime starts an OpenCode terminal in the home it names itself (`folder_key` in
  // apps/runtime/src/harness/opencode.rs), and the Bridge writes that terminal's settings into the home it
  // names here. Both are tested against the same list, so the two cannot name different folders.
  const { samples } = JSON.parse(readFileSync(new URL("../../../shared/opencode-folder-names.json", import.meta.url), "utf8")) as { samples: [string, string][] };

  it.each(samples)("names the home of %j as the Runtime does: %s", (folder, name) => {
    const home = opencodeHome(folder, { USERPROFILE: "/users/dev" });
    expect(basename(home)).toBe(name);
    expect(home.replace(/\\/g, "/")).toBe(`/users/dev/.meridian/opencode-homes/${name}`);
  });

  it("has samples of every kind, and refuses to guess a home without a user folder", () => {
    expect(samples.length).toBeGreaterThanOrEqual(12);
    expect(samples.some(([folder]) => [...folder].length < folder.length)).toBe(true);
    expect(() => opencodeHome("C:/work", {})).toThrow(/USERPROFILE or HOME/);
  });
});
