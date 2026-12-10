import { mkdtemp, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  ProjectRegistryUnavailableError,
  defaultProjectRegistryPath,
  readProjectRegistryRows,
  toDaemonProjectRow,
} from "./project-registry.js";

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
      { key: "home-base", name: "Home Base", folder: "C:\\hb", permanent: true },
      { key: "atlas", name: "Atlas", folder: "C:\\dev\\Atlas", order: 0 },
    ];
    await writeFile(path, JSON.stringify(rows, null, 2), "utf8");
    expect(await readProjectRegistryRows(path)).toEqual(rows);
  });

  it("throws `missing` rather than inventing projects when the registry is gone", async () => {
    const dir = await registryDir();
    const path = join(dir, "projects.json");
    await writeFile(path, JSON.stringify([{ key: "atlas", folder: "C:\\dev\\Atlas" }]), "utf8");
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
    await writeFile(path, JSON.stringify([{ key: "atlas" }, "nope"]), "utf8");
    await expect(readProjectRegistryRows(path)).rejects.toMatchObject({
      failure: "row-not-an-object",
    });
    await expect(readProjectRegistryRows(path)).rejects.toThrow(/index 1/);
  });

  it("throws `corrupt-schema` on explicit workers: null, string, or object", async () => {
    const dir = await registryDir();
    const path = join(dir, "projects.json");
    for (const badWorkers of [null, "broken", {}, [null], ["not-an-object"]]) {
      await writeFile(path, JSON.stringify([{ key: "atlas", workers: badWorkers }]), "utf8");
      await expect(readProjectRegistryRows(path)).rejects.toMatchObject({
        failure: "corrupt-schema",
      });
    }
  });

  it("permits legitimate missing workers field on legacy project rows", async () => {
    const dir = await registryDir();
    const path = join(dir, "projects.json");
    const legacy = [{ key: "atlas", name: "Atlas", folder: "C:\\dev\\Atlas" }];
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
    await writeFile(path, JSON.stringify([{ key: "atlas", folder: "C:\\dev\\Atlas" }]), "utf8");
    expect(await readProjectRegistryRows(path)).toHaveLength(1);
    await rename(path, join(dir, "projects.json.bak"));
    await expect(readProjectRegistryRows(path)).rejects.toMatchObject({ failure: "missing" });
  });
});

describe("toDaemonProjectRow: the shape the runtime's /projects serves", () => {
  it("applies the runtime's permanent/pinned defaults without overriding the file", () => {
    expect(toDaemonProjectRow({ key: "atlas", pinned: true })).toEqual({
      key: "atlas",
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
      name: "Atlas",
      key: "atlas",
      folder: "C:\\dev\\Atlas",
      workers: [{ label: "Worker 2", id: "atlas-w2", folder: "C:\\dev\\Atlas-w2" }],
    });
    expect(Object.keys(shaped)).toEqual([
      "folder", "key", "name", "permanent", "pinned", "workers",
    ]);
    const worker = (shaped.workers as Record<string, unknown>[])[0]!;
    expect(Object.keys(worker)).toEqual(["folder", "id", "label"]);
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
      next_worker_number: 12,
      seat_eligibility: [{ id: "meridian-w1" }],
      workers: [{ id: "meridian-w1", folder: "C:\\Projects\\Meridian\\w1", harness: "claude" }],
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
    const row = { key: "atlas" };
    toDaemonProjectRow(row);
    expect(row).toEqual({ key: "atlas" });
  });
});
