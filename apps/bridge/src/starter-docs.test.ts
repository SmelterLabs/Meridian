import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AccountStore, DurableAccountManager } from "./account-store.js";
import { ModelsCatalog } from "./models-catalog.js";
import { ProfilesStore } from "./profiles.js";
import type { RegistryRouteDeps } from "./registry-routes.js";
import { RegistryWriter } from "./registry-writer.js";
import { createBridgeServer, type BridgeServer } from "./server.js";
import { StarterDocsError, StarterDocsStore, builtInStarterDocuments, starterDocsChoice } from "./starter-docs.js";
import { UsageRosterService } from "./usage/roster.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "meridian-starter-docs-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("the built-in starter documents", () => {
  it("are two short files that name no one's way of working", () => {
    const documents = builtInStarterDocuments();
    expect(documents.map((document) => document.file)).toEqual(["AGENTS.md", ".gitignore"]);
    const agents = documents[0]!.text;
    expect(agents).toContain("{{PROJECT_NAME}}");
    expect(agents.split("\n").length).toBeLessThan(25);
    // Headings to fill in, not rules: no working record, no tool a project must or must not use, no task rules.
    expect(agents).not.toMatch(/maintainer|working record|CLAUDE\.md|current-work|task session|Project Chat|docs\/plans/i);
    const ignore = documents[1]!.text;
    expect(ignore).toContain("node_modules/");
    expect(ignore).not.toMatch(/current-work|journal|docs\/plans|docs\/reviews/);
  });
});

describe("the starter documents setting", () => {
  const file = () => join(root, "starter-docs.json");

  it("a new install leaves an existing folder alone and writes into a new project", () => {
    const store = new StarterDocsStore(root);
    expect(store.get()).toEqual({ existingFolders: false, files: ["AGENTS.md", ".gitignore"], custom: false });
    expect(starterDocsChoice(undefined, true, store)).toBe(true);
    expect(starterDocsChoice(undefined, false, store)).toBe(false);
    // What the person ticked in the dialog always wins over the starting answer.
    expect(starterDocsChoice(false, true, store)).toBe(false);
    expect(starterDocsChoice(true, false, store)).toBe(true);
    // With no setting to ask at all, an existing folder is left alone.
    expect(starterDocsChoice(undefined, false, undefined)).toBe(false);
    expect(existsSync(file())).toBe(false);
  });

  it("remembers the last answer for existing folders, and refuses anything but true or false", () => {
    const store = new StarterDocsStore(root);
    expect(store.set({ existingFolders: true }).existingFolders).toBe(true);
    expect(new StarterDocsStore(root).existingFolders()).toBe(true);
    for (const bad of [null, {}, { existingFolders: "yes" }, { existingFolders: 1 }, "true"]) {
      expect(() => store.set(bad), JSON.stringify(bad)).toThrow(StarterDocsError);
    }
    expect(new StarterDocsStore(root).existingFolders()).toBe(true);
    expect(store.set({ existingFolders: false }).existingFolders).toBe(false);
  });

  describe("an install from before the choice existed", () => {
    it("keeps writing them into every folder it adds, as its saved starting answer", async () => {
      const store = new StarterDocsStore(root);
      expect(store.keepEarlierBehaviour(true)).toBe(true);
      expect(JSON.parse(await readFile(file(), "utf8"))).toEqual({ existingFolders: true });
      expect(starterDocsChoice(undefined, false, store)).toBe(true);
    });

    it("is migrated once: an answer the person gave afterwards is never put back", () => {
      const store = new StarterDocsStore(root);
      store.keepEarlierBehaviour(true);
      store.set({ existingFolders: false });
      expect(new StarterDocsStore(root).keepEarlierBehaviour(true)).toBe(false);
      expect(new StarterDocsStore(root).existingFolders()).toBe(false);
    });

    it("a new install is left alone, with no file", () => {
      expect(new StarterDocsStore(root).keepEarlierBehaviour(false)).toBe(false);
      expect(existsSync(file())).toBe(false);
    });

    it("refuses to save over a damaged file", async () => {
      await writeFile(file(), "{ not json", "utf8");
      const store = new StarterDocsStore(root);
      expect(store.existingFolders()).toBe(false);
      expect(() => store.set({ existingFolders: true })).toThrow(/starter-docs\.json/);
      expect(await readFile(file(), "utf8")).toBe("{ not json");
    });
  });

  it("uses a person's own set when their folder holds any file, and the built-in one otherwise", async () => {
    const custom = join(root, "starter-documents");
    await mkdir(join(custom, "nested"), { recursive: true });
    const store = new StarterDocsStore(root);
    // An empty folder, or one holding only a folder, changes nothing.
    expect(store.get().custom).toBe(false);

    await writeFile(join(custom, "AGENTS.md"), "# {{PROJECT_NAME}} house rules\n", "utf8");
    await writeFile(join(custom, "NOTES.md"), "notes\n", "utf8");
    await writeFile(join(custom, "nested", "inner.md"), "not a top-level file\n", "utf8");
    await writeFile(join(custom, "huge.md"), "x".repeat(300 * 1024), "utf8");
    expect(store.get()).toEqual({ existingFolders: false, files: ["AGENTS.md", "NOTES.md"], custom: true });
    expect(store.documents()).toEqual([
      { file: "AGENTS.md", text: "# {{PROJECT_NAME}} house rules\n" },
      { file: "NOTES.md", text: "notes\n" },
    ]);
  });
});

describe("GET and PUT /projects/starter-docs, and what an add writes", () => {
  let bridge: BridgeServer;
  let base: string;
  let registryPath: string;
  const headers = { Authorization: "Bearer docs-token", "Content-Type": "application/json" };
  const git: RegistryRouteDeps["git"] = (args, cwd) => new Promise((done) => {
    execFile("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd, windowsHide: true },
      (error, stdout, stderr) => done({ stdout, stderr, exitCode: error ? 1 : 0 }));
  });
  const put = (body: unknown) => fetch(base + "/projects/starter-docs", { method: "PUT", headers, body: JSON.stringify(body) });
  const open = (folder: string, name: string, extra: Record<string, unknown> = {}) => fetch(base + "/projects/scaffold", {
    method: "POST", headers, body: JSON.stringify({ folder, name, create_folder: false, ...extra }),
  });

  async function repository(name: string): Promise<string> {
    const folder = join(root, "repos", name);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "README.md"), "# Mine\n", "utf8");
    for (const args of [["init", "-b", "main"], ["add", "-A"], ["commit", "-m", "mine"]]) {
      expect((await git(args, folder)).exitCode, args.join(" ")).toBe(0);
    }
    return folder;
  }

  beforeEach(async () => {
    registryPath = join(root, "registry.json");
    await writeFile(registryPath, "[]", "utf8");
    bridge = createBridgeServer({
      config: { host: "127.0.0.1", port: 0, appDataDir: join(root, "data"), tokenFile: join(root, "unused"), maxBodyBytes: 65536, taskHome: join(root, "tasks") },
      token: "docs-token",
      accountManager: new DurableAccountManager(new AccountStore(join(root, "data"))),
      profilesStore: new ProfilesStore(join(root, "data")),
      usageRoster: new UsageRosterService({ fetch: async () => new Response("{}") }),
      modelsCatalog: new ModelsCatalog(join(root, "data")),
      registryPath,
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

  it("reports the files and the starting answer, saves it and refuses what it does not understand", async () => {
    expect(await (await fetch(base + "/projects/starter-docs", { headers })).json())
      .toEqual({ existingFolders: false, files: ["AGENTS.md", ".gitignore"], custom: false });
    expect(await (await put({ existingFolders: true })).json()).toMatchObject({ existingFolders: true });
    expect((await fetch(base + "/projects/starter-docs")).status).toBe(401);
    expect((await fetch(base + "/projects/starter-docs", { method: "POST", headers, body: "{}" })).status).toBe(405);
    expect((await put({ existingFolders: "sometimes" })).status).toBe(400);
    expect((await put({})).status).toBe(400);
    expect(await (await fetch(base + "/projects/starter-docs", { headers })).json()).toMatchObject({ existingFolders: true });
  });

  it("an existing folder is written into only when the dialog or the saved answer says so", async () => {
    // A new install, nothing said: left exactly as it was.
    const untouched = await repository("One");
    expect((await open(untouched, "One")).status).toBe(200);
    expect((await readdir(untouched)).sort()).toEqual([".git", "README.md"]);

    // The saved starting answer, for a page that does not send the choice (an install that kept its earlier behaviour).
    await put({ existingFolders: true });
    const byDefault = await repository("Two");
    expect((await open(byDefault, "Two")).status).toBe(200);
    expect((await readdir(byDefault)).sort()).toEqual([".git", ".gitignore", "AGENTS.md", "README.md"]);

    // The dialog's own answer wins over it.
    const declined = await repository("Three");
    expect((await open(declined, "Three", { starter_docs: false })).status).toBe(200);
    expect((await readdir(declined)).sort()).toEqual([".git", "README.md"]);
  }, 60_000);

  it("writes the person's own set in place of the built-in one", async () => {
    const custom = join(root, "data", "starter-documents");
    await mkdir(custom, { recursive: true });
    await writeFile(join(custom, "CONTRIBUTING.md"), "# Working on {{PROJECT_NAME}}\n", "utf8");
    const folder = await repository("Four");
    expect((await open(folder, "Four", { starter_docs: true })).status).toBe(200);
    expect((await readdir(folder)).sort()).toEqual([".git", "CONTRIBUTING.md", "README.md"]);
    expect(await readFile(join(folder, "CONTRIBUTING.md"), "utf8")).toBe("# Working on Four\n");
  }, 60_000);
});
