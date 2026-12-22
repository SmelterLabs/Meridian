import { mkdir, readFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  ProjectRegistryUnavailableError,
  createRegistryOnFirstRun,
  defaultProjectRegistryPath,
  hasSavedProjectData,
  readInstallAtStart,
  readProjectRegistryRows,
  toDaemonProjectRow,
} from "./project-registry.js";
import { RegistryWriter } from "./registry-writer.js";

describe("defaultProjectRegistryPath", () => {
  it("resolves under USERPROFILE, then HOME, else undefined", () => {
    expect(defaultProjectRegistryPath({ USERPROFILE: "C:\\Users\\dev" })).toBe(
      join("C:\\Users\\dev", ".meridian", "projects.json"),
    );
    expect(defaultProjectRegistryPath({ HOME: "/home/dev" })).toBe(
      join("/home/dev", ".meridian", "projects.json"),
    );
    expect(defaultProjectRegistryPath({})).toBeUndefined();
  });
});

describe("readProjectRegistryRows: fail-closed registry read", () => {
  async function registryDir(): Promise<string> {
    return mkdtemp(join(tmpdir(), "meridian-registry-failclosed-"));
  }

  it("returns the file's rows verbatim, in file order", async () => {
    const dir = await registryDir();
    const path = join(dir, "projects.json");
    const rows = [
      { key: "notes", name: "Notes", folder: "D:\\work\\notes", permanent: true },
      { key: "arbor", name: "Arbor", folder: "C:\\dev\\Arbor", order: 0 },
    ];
    const raw = JSON.stringify(rows, null, 2);
    await writeFile(path, raw, "utf8");
    expect(await readProjectRegistryRows(path)).toEqual(rows);
    // An existing list is served as it is and not rewritten.
    expect(await readFile(path, "utf8")).toBe(raw);
  });

  describe("a list from a version that seeded a built-in desk row", () => {
    const desk = { key: "home-base", name: "Home Base", folder: "D:\\notes\\desk", permanent: true, order: 3, layout: "sibling" };
    const other = { key: "arbor", name: "Arbor", folder: "C:\\dev\\Arbor", pinned: true, project_settings: { reviewLane: "deep" } };

    it("keeps that row out of the terminal and settings lists by saving `hidden` on it, once", async () => {
      const path = join(await registryDir(), "projects.json");
      const raw = JSON.stringify([desk, other]);
      await writeFile(path, raw, "utf8");
      const expected = [{ ...desk, hidden: true }, other];
      expect(await readProjectRegistryRows(path)).toEqual(expected);
      // Every other field and row is as it was, and the original bytes are backed up.
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual(expected);
      expect(await readFile(path + ".bak", "utf8")).toBe(raw);
      const migrated = await readFile(path, "utf8");
      expect(await readProjectRegistryRows(path)).toEqual(expected);
      expect(await readFile(path, "utf8")).toBe(migrated);
    });

    it("respects a `hidden` value already on the row", async () => {
      const path = join(await registryDir(), "projects.json");
      const raw = JSON.stringify([{ ...desk, hidden: false }]);
      await writeFile(path, raw, "utf8");
      expect(await readProjectRegistryRows(path)).toEqual([{ ...desk, hidden: false }]);
      expect(await readFile(path, "utf8")).toBe(raw);
    });

    it("leaves alone a project a person registered under the same name", async () => {
      const path = join(await registryDir(), "projects.json");
      const mine = { key: "home-base", name: "Home Base", folder: "D:\\work\\home-base" };
      const raw = JSON.stringify([mine]);
      await writeFile(path, raw, "utf8");
      expect(await readProjectRegistryRows(path)).toEqual([mine]);
      expect(await readFile(path, "utf8")).toBe(raw);
    });
  });

  it("throws `missing` rather than inventing projects when the registry is gone", async () => {
    const dir = await registryDir();
    const path = join(dir, "projects.json");
    await writeFile(path, JSON.stringify([{ key: "arbor", folder: "C:\\dev\\Arbor" }]), "utf8");
    await rename(path, join(dir, "projects.json.bak"));

    const error = await readProjectRegistryRows(path).then(
      (rows) => rows,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ProjectRegistryUnavailableError);
    const failure = error as ProjectRegistryUnavailableError;
    expect(failure.failure).toBe("missing");
    expect(failure.registryPath).toBe(path);
    expect(failure.message).toContain(path);
    expect(Array.isArray(error)).toBe(false);
  });

  it("throws `unparseable` on malformed JSON", async () => {
    const dir = await registryDir();
    const path = join(dir, "projects.json");
    await writeFile(path, "[{ not json", "utf8");
    await expect(readProjectRegistryRows(path)).rejects.toMatchObject({
      name: "ProjectRegistryUnavailableError",
      failure: "unparseable",
      registryPath: path,
    });
  });

  it("does not leak secret document content in unparseable error message (R09)", async () => {
    const dir = await registryDir();
    const path = join(dir, "projects.json");
    await writeFile(path, 'badSECRET', "utf8");
    const error = await readProjectRegistryRows(path).catch((e) => e);
    expect(error).toBeInstanceOf(ProjectRegistryUnavailableError);
    expect(error.message).not.toContain("SECRET");
  });

  it("throws `not-an-array` when the registry is valid JSON of the wrong shape", async () => {
    const dir = await registryDir();
    const path = join(dir, "projects.json");
    await writeFile(path, JSON.stringify({ projects: [] }), "utf8");
    await expect(readProjectRegistryRows(path)).rejects.toMatchObject({
      failure: "not-an-array",
    });
  });

  it("throws `row-not-an-object` and names the index of the bad row", async () => {
    const dir = await registryDir();
    const path = join(dir, "projects.json");
    await writeFile(path, JSON.stringify([{ key: "arbor" }, "nope"]), "utf8");
    await expect(readProjectRegistryRows(path)).rejects.toMatchObject({
      failure: "row-not-an-object",
    });
    await expect(readProjectRegistryRows(path)).rejects.toThrow(/index 1/);
  });

  it("removes retired fields on load, preserving unrelated data and the original backup", async () => {
    const path = join(await registryDir(), "projects.json");
    const keep = { key: "example", pinned: false, custom: { order: 4 } };
    const raw = JSON.stringify([
      { ...keep, workers: null, fleet_order: [], fleet_disabled: true },
      { key: "second", next_worker_number: 2, seat_eligibility: [], conductor_harness: "old" },
    ]);
    await writeFile(path, raw);
    const expected = [keep, { key: "second" }];
    await Promise.all([readProjectRegistryRows(path), readProjectRegistryRows(path)]);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(expected);
    expect(await readProjectRegistryRows(path)).toEqual(expected);
    expect(await readFile(path + ".bak", "utf8")).toBe(raw);
  });

  it.each(["busy lock", "failed backup"])("serves stripped rows despite a %s and retries cleanup on the next read", async (failure) => {
    const path = join(await registryDir(), "projects.json");
    const project = { key: "example", pinned: true, custom: { order: 4 } };
    const raw = JSON.stringify([{ ...project, fleet_order: ["old"] }]);
    await writeFile(path, raw);
    const obstacle = path + (failure === "busy lock" ? ".lock" : ".bak");
    if (failure === "busy lock") await writeFile(obstacle, "another writer");
    else await mkdir(obstacle);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await readProjectRegistryRows(path)).toEqual([project]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("registry cleanup"), expect.anything());
      expect(await readFile(path, "utf8")).toBe(raw);
      if (failure === "busy lock") expect(await readFile(obstacle, "utf8")).toBe("another writer");
    } finally {
      warn.mockRestore();
    }

    await rename(obstacle, path + ".aside");
    expect(await readProjectRegistryRows(path)).toEqual([project]);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual([project]);
    expect(await readFile(path + ".bak", "utf8")).toBe(raw);
  });

  it("leaves clean registry bytes alone", async () => {
    const dir = await registryDir();
    const path = join(dir, "projects.json");
    const legacy = [{ key: "arbor", name: "Arbor", folder: "C:\\dev\\Arbor" }];
    await writeFile(path, JSON.stringify(legacy), "utf8");
    const rows = await readProjectRegistryRows(path);
    expect(rows).toEqual(legacy);
  });

  it("throws `no-registry-path` when no home directory resolved a path", async () => {
    await expect(readProjectRegistryRows(undefined)).rejects.toMatchObject({
      failure: "no-registry-path",
      registryPath: undefined,
    });
  });

  it("keeps a genuinely empty registry as an empty list, never an error", async () => {
    const dir = await registryDir();
    const path = join(dir, "projects.json");
    await writeFile(path, "[]", "utf8");
    expect(await readProjectRegistryRows(path)).toEqual([]);
  });

  it("re-reads the file on every call so a moved registry is noticed at once", async () => {
    const dir = await registryDir();
    const path = join(dir, "projects.json");
    await writeFile(path, JSON.stringify([{ key: "arbor", folder: "C:\\dev\\Arbor" }]), "utf8");
    expect(await readProjectRegistryRows(path)).toHaveLength(1);
    await rename(path, join(dir, "projects.json.bak"));
    await expect(readProjectRegistryRows(path)).rejects.toMatchObject({ failure: "missing" });
  });
});

describe("createRegistryOnFirstRun: a new install starts empty", () => {
  async function home(): Promise<{ registry: string; appData: string }> {
    const dir = await mkdtemp(join(tmpdir(), "meridian-registry-firstrun-"));
    const appData = join(dir, "appdata");
    await mkdir(appData);
    // The `.meridian` folder itself does not exist yet on a new install.
    return { registry: join(dir, ".meridian", "projects.json"), appData };
  }

  it("creates an empty list when nothing shows the install was used, and the list then loads", async () => {
    const { registry, appData } = await home();
    expect(await createRegistryOnFirstRun(registry, () => hasSavedProjectData(appData))).toBe(true);
    expect(await readProjectRegistryRows(registry)).toEqual([]);
    // The second start finds the list and changes nothing.
    await writeFile(registry, JSON.stringify([{ key: "alpha", name: "Alpha", folder: "D:\\work\\alpha" }]), "utf8");
    expect(await createRegistryOnFirstRun(registry, () => hasSavedProjectData(appData))).toBe(false);
    expect(await readProjectRegistryRows(registry)).toHaveLength(1);
  });

  it("an install with saved chats keeps failing closed when its list is gone", async () => {
    const { registry, appData } = await home();
    await writeFile(join(appData, "project-chat.json"), JSON.stringify({ "alpha::main": { title: "Chat" } }), "utf8");
    expect(await createRegistryOnFirstRun(registry, () => hasSavedProjectData(appData))).toBe(false);
    await expect(readProjectRegistryRows(registry)).rejects.toMatchObject({ failure: "missing" });
  });

  it("a backup of an earlier list means the install was used", async () => {
    const { registry, appData } = await home();
    await mkdir(join(registry, ".."), { recursive: true });
    await writeFile(registry + ".bak", JSON.stringify([{ key: "alpha" }]), "utf8");
    expect(await createRegistryOnFirstRun(registry, () => hasSavedProjectData(appData))).toBe(false);
    await expect(readProjectRegistryRows(registry)).rejects.toMatchObject({ failure: "missing" });
    expect(await readFile(registry + ".bak", "utf8")).toContain("alpha");
  });

  it("never replaces a list that exists, whatever it holds", async () => {
    const { registry, appData } = await home();
    await mkdir(join(registry, ".."), { recursive: true });
    await writeFile(registry, "[{ not json", "utf8");
    expect(await createRegistryOnFirstRun(registry, () => hasSavedProjectData(appData))).toBe(false);
    expect(await readFile(registry, "utf8")).toBe("[{ not json");
    await expect(readProjectRegistryRows(registry)).rejects.toMatchObject({ failure: "unparseable" });
  });

  it("reads saved chats: none or an empty index is a new install, anything unreadable is not", async () => {
    const { appData } = await home();
    const index = join(appData, "project-chat.json");
    expect(await hasSavedProjectData(appData)).toBe(false);
    await writeFile(index, "{}", "utf8");
    expect(await hasSavedProjectData(appData)).toBe(false);
    await writeFile(index, "{ not json", "utf8");
    expect(await hasSavedProjectData(appData)).toBe(true);
    await writeFile(index, "[]", "utf8");
    expect(await hasSavedProjectData(appData)).toBe(true);
    await writeFile(index, JSON.stringify({ pad: "x".repeat(70 * 1024) }), "utf8");
    expect(await hasSavedProjectData(appData)).toBe(true);
  });
});

describe("readInstallAtStart: is this an install that was already in use?", () => {
  async function home(): Promise<{ registry: string; appData: string }> {
    const dir = await mkdtemp(join(tmpdir(), "meridian-install-at-start-"));
    const appData = join(dir, "appdata");
    await mkdir(appData);
    return { registry: join(dir, ".meridian", "projects.json"), appData };
  }
  const start = ({ registry, appData }: { registry: string; appData: string }) =>
    readInstallAtStart(registry, () => hasSavedProjectData(appData));

  it("a new install gets its empty list and is not an existing one", async () => {
    const paths = await home();
    expect(await start(paths)).toEqual({ created: true, existingInstall: false });
    // Still not one at the next start, while it has no projects.
    expect(await start(paths)).toEqual({ created: false, existingInstall: false });
  });

  it("a list with projects is an existing install", async () => {
    const paths = await home();
    await mkdir(join(paths.registry, ".."), { recursive: true });
    await writeFile(paths.registry, JSON.stringify([{ key: "alpha", name: "Alpha", folder: "D:\\work\\alpha" }]), "utf8");
    expect(await start(paths)).toEqual({ created: false, existingInstall: true });
  });

  it("a list that cannot be served belongs to an install that was used, so its earlier behaviour is kept", async () => {
    const damaged = await home();
    await mkdir(join(damaged.registry, ".."), { recursive: true });
    await writeFile(damaged.registry, "[{ not json", "utf8");
    expect(await start(damaged)).toMatchObject({ created: false, existingInstall: true, error: { failure: "unparseable" } });

    const gone = await home();
    await writeFile(join(gone.appData, "project-chat.json"), JSON.stringify({ "alpha::main": { title: "Chat" } }), "utf8");
    expect(await start(gone)).toMatchObject({ created: false, existingInstall: true, error: { failure: "missing" } });
  });
});

describe("toDaemonProjectRow: the shape the runtime's /projects serves", () => {
  it("applies the runtime's permanent/pinned defaults without overriding the file", () => {
    expect(toDaemonProjectRow({ key: "arbor", pinned: true })).toEqual({
      key: "arbor",
      permanent: false,
      pinned: true,
    });
    expect(toDaemonProjectRow({ key: "home-base", permanent: true })).toEqual({
      key: "home-base",
      permanent: true,
      pinned: false,
    });
  });

  it("orders keys the way the runtime's BTreeMap serialiser does, recursively", () => {
    const shaped = toDaemonProjectRow({
      name: "Arbor",
      key: "arbor",
      folder: "C:\\dev\\Arbor",
      items: [{ label: "Example", id: "example", folder: "C:\\dev\\Example" }],
    });
    expect(Object.keys(shaped)).toEqual([
      "folder", "items", "key", "name", "permanent", "pinned",
    ]);
    const item = (shaped.items as Record<string, unknown>[])[0]!;
    expect(Object.keys(item)).toEqual(["folder", "id", "label"]);
  });

  it("adds no field of its own and drops none", () => {
    const row = {
      key: "meridian",
      name: "Meridian",
      folder: "C:\\Projects\\Meridian",
      created_at: "2026-09-08T21:32:22.133942100+00:00",
      last_active_at: "2026-09-18T01:35:03.105046500+00:00",
      layout: "nested",
      order: 4,
      custom: [{ id: "example" }],
      items: [{ id: "sample", folder: "C:\\Projects\\Sample", harness: "claude" }],
    };
    const shaped = toDaemonProjectRow(row);
    expect(new Set(Object.keys(shaped))).toEqual(
      new Set([...Object.keys(row), "permanent", "pinned"]),
    );
    for (const [key, value] of Object.entries(row)) {
      expect(shaped[key]).toEqual(value);
    }
  });

  it("leaves the source row untouched", () => {
    const row = { key: "arbor" };
    toDaemonProjectRow(row);
    expect(row).toEqual({ key: "arbor" });
  });
});

describe("project list loads beside registry changes", () => {
  it("never has a change's rename refused by a load of the same file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "meridian-registry-overlap-"));
    const path = join(dir, "projects.json");
    await writeFile(path, JSON.stringify([{ name: "Alpha", folder: "C:\\dev\\alpha", pinned: false }], null, 2), "utf8");
    const refused: string[] = [];
    const writer = new RegistryWriter(path, {
      rename: async (from, to) => {
        try {
          await rename(from, to);
        } catch (error) {
          refused.push(String((error as NodeJS.ErrnoException).code));
          throw error;
        }
      },
    });

    let loading = true;
    const loads = Array.from({ length: 4 }, async () => {
      while (loading) await readProjectRegistryRows(path);
    });
    try {
      for (let round = 0; round < 40; round += 1) {
        await writer.rmw((list) => ({ list: list.map((row) => ({ ...row, pinned: round % 2 === 0 })), result: null }));
      }
    } finally {
      loading = false;
      await Promise.all(loads);
    }

    expect(refused).toEqual([]);
    expect(await readProjectRegistryRows(path)).toEqual([{ name: "Alpha", folder: "C:\\dev\\alpha" }]);
    await rm(dir, { recursive: true, force: true });
  });
});
