import { afterEach, describe, expect, it } from "vitest";
import {
  cliChildEnvironment,
  isSccacheAvailable,
  isSccacheEnabled,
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
