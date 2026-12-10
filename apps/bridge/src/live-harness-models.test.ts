import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { museSettingsPath, parseMuseSettingsModel, readLiveHarnessModels } from "./live-harness-models.js";

describe("live harness models", () => {
  it("reads the model Muse's own settings file names", async () => {
    const seen: string[] = [];
    const models = await readLiveHarnessModels({
      env: { USERPROFILE: "C:/Users/fixture" },
      readText: async (path) => {
        seen.push(path);
        return JSON.stringify({ schema_version: 1, provider: "meta", model: "muse-wonder-1.0" });
      },
    });
    expect(models).toEqual({ muse: "muse-wonder-1.0" });
    expect(seen).toEqual([join("C:/Users/fixture", ".config", "muse", "settings.json")]);
  });

  it("honours XDG_CONFIG_HOME", () => {
    expect(museSettingsPath({ XDG_CONFIG_HOME: "D:/cfg", USERPROFILE: "C:/Users/fixture" }))
      .toBe(join("D:/cfg", "muse", "settings.json"));
  });

  it("names nothing when the file is missing, malformed or carries no usable model", async () => {
    expect(await readLiveHarnessModels({ readText: async () => { throw new Error("ENOENT"); } })).toEqual({});
    expect(parseMuseSettingsModel("not json")).toBeNull();
    expect(parseMuseSettingsModel("[]")).toBeNull();
    expect(parseMuseSettingsModel(JSON.stringify({ model: 7 }))).toBeNull();
    expect(parseMuseSettingsModel(JSON.stringify({ model: "two words" }))).toBeNull();
    expect(parseMuseSettingsModel(JSON.stringify({ model: " muse-spark-1.3 " }))).toBe("muse-spark-1.3");
  });
});
