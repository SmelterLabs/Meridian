import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AccountStore, DurableAccountManager } from "./account-store.js";
import { ModelsCatalog } from "./models-catalog.js";
import { ProfilesStore } from "./profiles.js";
import {
  LEGACY_PROJECTS_FOLDER,
  ProjectsFolderError,
  ProjectsFolderStore,
  checkProjectsFolder,
  defaultProjectsFolder,
} from "./projects-folder.js";
import type { RegistryRouteDeps } from "./registry-routes.js";
import { RegistryWriter } from "./registry-writer.js";
import { createBridgeServer, type BridgeServer } from "./server.js";
import { UsageRosterService } from "./usage/roster.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "meridian-projects-folder-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("the projects folder setting", () => {
  const home = () => join(root, "home");
  const store = () => new ProjectsFolderStore(join(root, "data"), { USERPROFILE: home() });

  it("defaults to Projects under the user's home, on any computer", () => {
    expect(defaultProjectsFolder({ USERPROFILE: home() })).toBe(join(home(), "Projects"));
    expect(defaultProjectsFolder({ HOME: "/home/dev" })).toBe(join("/home/dev", "Projects"));
    expect(defaultProjectsFolder({})).toBeNull();
    expect(store().get()).toEqual({ folder: join(home(), "Projects"), defaultFolder: join(home(), "Projects"), saved: false });
  });

  it("saves a chosen folder, survives a new store, and null goes back to the default", () => {
    const chosen = join(root, "work", "code");
    expect(store().set(chosen + "\\")).toEqual({ folder: resolve(chosen), defaultFolder: join(home(), "Projects"), saved: true });
    expect(store().get().folder).toBe(resolve(chosen));
    expect(store().set(null)).toMatchObject({ folder: join(home(), "Projects"), saved: false });
  });

  it("refuses what is not a full folder path and keeps the saved one", () => {
    const chosen = join(root, "kept");
    store().set(chosen);
    for (const bad of ["", "   ", "relative\\folder", "one\ntwo", 7, undefined, { folder: chosen }, "x".repeat(2000)]) {
      expect(() => store().set(bad), JSON.stringify(bad)).toThrow(ProjectsFolderError);
    }
    expect(() => checkProjectsFolder("projects")).toThrow(/full path/);
    expect(store().get().folder).toBe(resolve(chosen));
  });

  it("says so when there is no saved folder and no home to default to", () => {
    const homeless = new ProjectsFolderStore(join(root, "data"), {});
    expect(() => homeless.get()).toThrow(ProjectsFolderError);
    expect(homeless.set(join(root, "picked")).folder).toBe(resolve(join(root, "picked")));
  });

  it("an unreadable settings file reads as the default", async () => {
    store().set(join(root, "chosen"));
    await writeFile(join(root, "data", "projects-folder.json"), "{ not json", "utf8");
    expect(store().get()).toMatchObject({ folder: join(home(), "Projects"), saved: false });
  });

  describe("an install from before the setting", () => {
    it("with projects keeps the folder it always created them in", async () => {
      expect(store().keepEarlierFolder(true)).toBe(true);
      expect(store().get()).toEqual({ folder: LEGACY_PROJECTS_FOLDER, defaultFolder: join(home(), "Projects"), saved: true });
      expect(JSON.parse(await readFile(join(root, "data", "projects-folder.json"), "utf8"))).toEqual({ projectsFolder: LEGACY_PROJECTS_FOLDER });
    });

    it("is migrated once: a later choice, or a return to the default, is never overwritten", () => {
      store().keepEarlierFolder(true);
      store().set(join(root, "moved"));
      expect(store().keepEarlierFolder(true)).toBe(false);
      expect(store().get().folder).toBe(resolve(join(root, "moved")));
      store().set(null);
      expect(store().keepEarlierFolder(true)).toBe(false);
      expect(store().get()).toMatchObject({ folder: join(home(), "Projects"), saved: false });
    });

    it("a new install with no projects gets the default and no settings file", () => {
      expect(store().keepEarlierFolder(false)).toBe(false);
      expect(store().get()).toMatchObject({ folder: join(home(), "Projects"), saved: false });
      expect(existsSync(join(root, "data", "projects-folder.json"))).toBe(false);
    });
  });
});

describe("GET and PUT /projects/folder", () => {
  let bridge: BridgeServer;
  let base: string;
  let registryPath: string;
  const headers = { Authorization: "Bearer folder-token", "Content-Type": "application/json" };
  const git: RegistryRouteDeps["git"] = (args, cwd) => new Promise((done) => {
    execFile("git", args, { cwd, windowsHide: true }, (error, stdout, stderr) => done({ stdout, stderr, exitCode: error ? 1 : 0 }));
  });
  const put = (folder: unknown) => fetch(base + "/projects/folder", { method: "PUT", headers, body: JSON.stringify({ folder }) });

  beforeEach(async () => {
    registryPath = join(root, "registry.json");
    bridge = createBridgeServer({
      config: { host: "127.0.0.1", port: 0, appDataDir: root, tokenFile: join(root, "unused"), maxBodyBytes: 65536, taskHome: join(root, "tasks") },
      token: "folder-token",
      accountManager: new DurableAccountManager(new AccountStore(root)),
      profilesStore: new ProfilesStore(root),
      usageRoster: new UsageRosterService({ fetch: async () => new Response("{}") }),
      modelsCatalog: new ModelsCatalog(root),
      registryPath,
      // No fixed folder here: the routes use the saved setting, as the running Bridge does.
      registryRouteDeps: { writer: new RegistryWriter(registryPath), git, now: Date.now },
      uiDir: root,
      termhostOrigin: "http://127.0.0.1:1",
    });
    await new Promise<void>((done) => bridge.server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(bridge.server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await bridge.close();
  });

  it("reports the default, saves a choice and resets it", async () => {
    const fallback = defaultProjectsFolder();
    expect(await (await fetch(base + "/projects/folder", { headers })).json()).toEqual({ folder: fallback, defaultFolder: fallback, saved: false });
    const chosen = join(root, "My Projects");
    const saved = await put(chosen);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ folder: resolve(chosen), defaultFolder: fallback, saved: true });
    expect(await (await fetch(base + "/projects/folder", { headers })).json()).toMatchObject({ folder: resolve(chosen), saved: true });
    expect(await (await put(null)).json()).toMatchObject({ folder: fallback, saved: false });
  });

  it("requires authorization, refuses other methods and bad folders", async () => {
    expect((await fetch(base + "/projects/folder")).status).toBe(401);
    expect((await fetch(base + "/projects/folder", { method: "POST", headers, body: "{}" })).status).toBe(405);
    for (const body of ["{ not json", "[]", "{}", JSON.stringify({ folder: "relative" }), JSON.stringify({ folder: 3 })]) {
      const res = await fetch(base + "/projects/folder", { method: "PUT", headers, body });
      expect(res.status, body).toBe(400);
      expect((await res.json() as { error: string }).error).toBeTruthy();
    }
    expect(await (await fetch(base + "/projects/folder", { headers })).json()).toMatchObject({ saved: false });
  });

  it("a new project is created under the saved folder, which is made when it does not exist, into a list with nothing else in it", async () => {
    const chosen = join(root, "not", "there", "yet");
    await put(chosen);
    const scaffold = (folder: string, name: string) => fetch(base + "/projects/scaffold", {
      method: "POST", headers, body: JSON.stringify({ folder, name, create_folder: true }),
    });
    // Anywhere else is still refused: the Bridge, not the page, decides where new projects go.
    const elsewhere = await scaffold(join(root, "elsewhere", "Alpha"), "Alpha");
    expect(elsewhere.status).toBe(400);
    expect(existsSync(join(root, "elsewhere"))).toBe(false);

    const created = await scaffold(join(chosen, "Alpha"), "Alpha");
    expect(created.status, JSON.stringify(await created.clone().json())).toBe(200);
    expect(existsSync(join(chosen, "Alpha", "AGENTS.md"))).toBe(true);
    // The registry did not exist: it now holds the new project and no built-in rows.
    const rows = JSON.parse(await readFile(registryPath, "utf8")) as Array<{ key: string; folder: string }>;
    expect(rows.map((row) => row.key)).toEqual(["alpha"]);
    expect(rows[0]!.folder).toBe(join(chosen, "Alpha"));
  }, 60_000);
});
