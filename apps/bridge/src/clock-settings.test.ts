import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AccountStore, DurableAccountManager } from "./account-store.js";
import { ClockSettingsError, ClockSettingsStore, EARLIER_CLOCK_ZONES, MAX_CLOCK_ZONES, canonicalTimeZone } from "./clock-settings.js";
import { ModelsCatalog } from "./models-catalog.js";
import { ProfilesStore } from "./profiles.js";
import { createBridgeServer, type BridgeServer } from "./server.js";
import { UsageRosterService } from "./usage/roster.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "meridian-clock-settings-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("the title bar clock setting", () => {
  const file = () => join(root, "clock-settings.json");

  it("a new install has no extra zones and writes nothing until one is saved", () => {
    const store = new ClockSettingsStore(root);
    expect(store.get()).toEqual({ zones: [] });
    expect(store.keepEarlierZones(false)).toBe(false);
    expect(existsSync(file())).toBe(false);
  });

  it("an install already in use keeps the two zones it showed, once", async () => {
    const store = new ClockSettingsStore(root);
    expect(store.keepEarlierZones(true)).toBe(true);
    expect(store.get()).toEqual({ zones: ["UTC", "America/Chicago"] });
    expect(store.get().zones).toEqual(EARLIER_CLOCK_ZONES);

    // Whatever the person then saves stands, an empty list included: the earlier zones never come back.
    expect(store.set({ zones: [] })).toEqual({ zones: [] });
    expect(store.keepEarlierZones(true)).toBe(false);
    expect(new ClockSettingsStore(root).get()).toEqual({ zones: [] });
    expect(JSON.parse(await readFile(file(), "utf8"))).toEqual({ zones: [] });
  });

  it("saves real zones under their proper names, each once, in the order given", () => {
    const store = new ClockSettingsStore(root);
    expect(store.set({ zones: ["europe/paris", "UTC", "Europe/Paris", " Asia/Tokyo "] })).toEqual({ zones: ["Europe/Paris", "UTC", "Asia/Tokyo"] });
    expect(new ClockSettingsStore(root).get()).toEqual({ zones: ["Europe/Paris", "UTC", "Asia/Tokyo"] });
    expect(canonicalTimeZone("Mars/Olympus")).toBeNull();
  });

  it("refuses what is not a list of zones and keeps what was saved", () => {
    const store = new ClockSettingsStore(root);
    store.set({ zones: ["UTC"] });
    const tooMany = ["UTC", "Europe/Paris", "Asia/Tokyo", "Australia/Sydney", "America/Lima"];
    expect(tooMany.length).toBe(MAX_CLOCK_ZONES + 1);
    for (const bad of [null, [], {}, { zones: "UTC" }, { zones: ["Mars/Olympus"] }, { zones: [7] }, { zones: tooMany }]) {
      expect(() => store.set(bad), JSON.stringify(bad)).toThrow(ClockSettingsError);
    }
    expect(() => store.set({ zones: ["Mars/Olympus"] })).toThrow('"Mars/Olympus" is not a time zone. Use a name such as UTC or Europe/Paris.');
    expect(store.get()).toEqual({ zones: ["UTC"] });
  });

  it("reads a damaged file as nothing saved, drops entries that are not zones, and refuses to save over it", async () => {
    const store = new ClockSettingsStore(root);
    await writeFile(file(), "{ not json");
    expect(store.get()).toEqual({ zones: [] });
    // A file is there, so the earlier zones are not written over it.
    expect(store.keepEarlierZones(true)).toBe(false);
    expect(() => store.set({ zones: ["UTC"] })).toThrow(/clock-settings\.json/);
    expect(await readFile(file(), "utf8")).toBe("{ not json");

    const withBadZone = JSON.stringify({ zones: ["UTC", "Nowhere/Land", 4, "UTC"] });
    await writeFile(file(), withBadZone);
    expect(store.get()).toEqual({ zones: ["UTC"] });
    expect(() => store.set({ zones: ["UTC", "Asia/Tokyo"] })).toThrow(/clock-settings\.json/);
    expect(await readFile(file(), "utf8")).toBe(withBadZone);

    // An unreadable path counts as there for keepEarlierZones too.
    await rm(file());
    await mkdir(file());
    expect(store.keepEarlierZones(true)).toBe(false);
  });
});

describe("GET and PUT /clock/settings", () => {
  const headers = { Authorization: "Bearer clock-token", "Content-Type": "application/json" };
  let bridge: BridgeServer;
  let base: string;

  async function start(withStore: boolean) {
    bridge = createBridgeServer({
      config: { host: "127.0.0.1", port: 0, appDataDir: root, tokenFile: join(root, "unused"), maxBodyBytes: 65536, taskHome: join(root, "tasks") },
      token: "clock-token",
      accountManager: new DurableAccountManager(new AccountStore(root)),
      profilesStore: new ProfilesStore(root),
      usageRoster: new UsageRosterService({ fetch: async () => new Response("{}") }),
      modelsCatalog: new ModelsCatalog(root),
      ...(withStore ? { clockSettings: new ClockSettingsStore(root) } : {}),
      uiDir: root,
      termhostOrigin: "http://127.0.0.1:1",
    });
    await new Promise<void>((done) => bridge.server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(bridge.server.address() as AddressInfo).port}`;
  }

  afterEach(async () => {
    await bridge.close();
  });

  const put = (body: unknown) => fetch(base + "/clock/settings", { method: "PUT", headers, body: typeof body === "string" ? body : JSON.stringify(body) });

  it("reads the zones, saves a list and refuses what it does not understand", async () => {
    await start(true);
    expect(await (await fetch(base + "/clock/settings", { headers })).json()).toEqual({ zones: [] });
    const saved = await put({ zones: ["utc", "Europe/Paris"] });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ zones: ["UTC", "Europe/Paris"] });

    expect((await fetch(base + "/clock/settings")).status).toBe(401);
    expect((await fetch(base + "/clock/settings", { method: "POST", headers, body: "{}" })).status).toBe(405);
    for (const bad of ["{ not json", "[]", { zones: ["Mars/Olympus"] }, { somethingElse: true }]) {
      const res = await put(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(typeof (await res.json()).error).toBe("string");
    }
    expect(await (await fetch(base + "/clock/settings", { headers })).json()).toEqual({ zones: ["UTC", "Europe/Paris"] });
  });

  it("says so when the Bridge was started without the setting", async () => {
    await start(false);
    expect((await fetch(base + "/clock/settings", { headers })).status).toBe(503);
  });

  it("answers 503 with recovery guidance when saving over a damaged clock-settings.json", async () => {
    await start(true);
    const file = join(root, "clock-settings.json");
    await writeFile(file, "{ damaged", "utf8");
    const res = await put({ zones: ["UTC"] });
    expect(res.status).toBe(503);
    expect((await res.json() as { error: string }).error).toContain("clock-settings.json");
    expect(await readFile(file, "utf8")).toBe("{ damaged");
  });
});
