import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { DEFAULT_HOST, DEFAULT_PORT, loadConfig, parseServedOrigin } from "./config.js";

describe("loadConfig", () => {
  it("defaults to loopback on 8740 and the roaming app-data directory", () => {
    const appData = "C:\\Users\\dev\\AppData\\Roaming";
    const cfg = loadConfig({
      APPDATA: appData,
    });
    expect(cfg.host).toBe(DEFAULT_HOST);
    expect(cfg.port).toBe(DEFAULT_PORT);
    expect(cfg.appDataDir).toBe(join(appData, "com.smelterlabs.meridian"));
    expect(cfg.tokenFile).toMatch(/daemon-token$/);
  });

  it("allows env overrides without changing defaults when unset", () => {
    const customAppData = "C:\\tmp\\appdata";
    const cfg = loadConfig({
      APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
      MERIDIAN_BRIDGE_HOST: "127.0.0.1",
      MERIDIAN_BRIDGE_PORT: "9001",
      MERIDIAN_APP_DATA: customAppData,
    });
    expect(cfg.port).toBe(9001);
    expect(cfg.appDataDir).toBe(customAppData);
    expect(cfg.tokenFile).toBe(join(customAppData, "daemon-token"));
  });

  it("rejects an unusable port", () => {
    expect(() =>
      loadConfig({ APPDATA: "C:\\a", MERIDIAN_BRIDGE_PORT: "70000" }),
    ).toThrow(/MERIDIAN_BRIDGE_PORT/);
  });

  it("fails when APPDATA is unset and no override is given", () => {
    expect(() => loadConfig({})).toThrow(/APPDATA/);
  });

  it("reads the task home, and refuses one that is not an absolute path", () => {
    expect(loadConfig({ APPDATA: "C:\\a" }).taskHome).toBeUndefined();
    const home = resolve("task-home");
    expect(loadConfig({ APPDATA: "C:\\a", MERIDIAN_TASK_HOME: ` ${home} ` }).taskHome).toBe(home);
    expect(() => loadConfig({ APPDATA: "C:\\a", MERIDIAN_TASK_HOME: "task-home" })).toThrow(/MERIDIAN_TASK_HOME/);
    // Rooted, but on whatever drive the process happens to be on: pinned down once.
    expect(loadConfig({ APPDATA: "C:\\a", MERIDIAN_TASK_HOME: "/task-home" }).taskHome).toBe(resolve("/task-home"));
  });

  it("leaves the served origin unset by default", () => {
    expect(loadConfig({ APPDATA: "C:\\a" }).servedOrigin).toBeUndefined();
    expect(loadConfig({ APPDATA: "C:\\a", MERIDIAN_BRIDGE_SERVED_ORIGIN: "  " }).servedOrigin).toBeUndefined();
  });

  it("reads an exact served origin", () => {
    const cfg = loadConfig({ APPDATA: "C:\\a", MERIDIAN_BRIDGE_SERVED_ORIGIN: " https://cockpit.example.ts.net/ " });
    expect(cfg.servedOrigin).toBe("https://cockpit.example.ts.net");
    expect(parseServedOrigin("https://cockpit.example.ts.net:443")).toBe("https://cockpit.example.ts.net");
    expect(parseServedOrigin("https://cockpit.example.ts.net:8443")).toBe("https://cockpit.example.ts.net:8443");
  });

  it("rejects a malformed served origin instead of guessing", () => {
    for (const raw of [
      "cockpit.example.ts.net",
      "https://cockpit.example.ts.net/chat",
      "https://cockpit.example.ts.net/?x=1",
      "https://cockpit.example.ts.net/#x",
      "https://user:pw@cockpit.example.ts.net",
      "https://cockpit.example.ts.net\\",
      "ftp://cockpit.example.ts.net",
      "https://",
      "not a url",
    ]) {
      expect(() => loadConfig({ APPDATA: "C:\\a", MERIDIAN_BRIDGE_SERVED_ORIGIN: raw }), raw).toThrow(/MERIDIAN_BRIDGE_SERVED_ORIGIN/);
    }
  });
});
