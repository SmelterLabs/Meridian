import { readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import {
  type ProjectEntry,
  validateProjectEntries,
  normalizeFolder,
  RegistryWriter,
} from "./registry-writer.js";

/* ------------------------------------------------------------------ */
/*  Helpers                                                           */
/* ------------------------------------------------------------------ */

function baseEntry(overrides?: Partial<ProjectEntry>): ProjectEntry {
  return {
    name: "Test Project",
    folder: "C:\\dev\\test-project",
    created_at: "2026-01-01T00:00:00Z",
    last_active_at: "2026-01-01T00:00:00Z",
    layout: "sibling",
    ...overrides,
  };
}

async function makeDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "atlas-registry-writer-"));
}

/* ------------------------------------------------------------------ */
/*  normalizeFolder                                                    */
/* ------------------------------------------------------------------ */

describe("normalizeFolder", () => {
  it("lowercases and trims trailing backslash", () => {
    expect(normalizeFolder("C:\\dev\\MyProject\\")).toBe("c:\\dev\\myproject");
  });

  it("converts forward slashes to backslashes", () => {
    expect(normalizeFolder("C:/dev/MyProject")).toBe("c:\\dev\\myproject");
  });

  it("trims trailing slashes after conversion", () => {
    expect(normalizeFolder("C:/dev/MyProject/")).toBe("c:\\dev\\myproject");
  });

  it("handles already lowercase", () => {
    expect(normalizeFolder("c:\\dev\\test")).toBe("c:\\dev\\test");
  });
});

describe("validateProjectEntries", () => {
  it("accepts a valid empty list", () => {
    expect(validateProjectEntries([])).toBeUndefined();
  });

  it("rejects duplicate project keys", () => {
    const list = [
      baseEntry({ key: "foo", name: "A", folder: "C:\\a" }),
      baseEntry({ key: "foo", name: "B", folder: "C:\\b" }),
    ];
    expect(() => validateProjectEntries(list)).toThrow("duplicate project key: foo");
  });

  it("rejects invalid project key", () => {
    const list = [baseEntry({ key: "UPPER", name: "A", folder: "C:\\a" })];
    expect(() => validateProjectEntries(list)).toThrow("invalid project key");
  });
});

describe("unknown fields preservation", () => {
  it("extra fields on ProjectEntry survive a read-mutate-write", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    const entry = baseEntry({
      key: "proj",
      name: "Proj",
      folder: "C:\\dev\\proj",
    });
    (entry as Record<string, unknown>).customField = "preserved";
    (entry as Record<string, unknown>).nested = { a: 1 };

    await writeFile(registryPath, JSON.stringify([entry], null, 2), "utf8");

    const writer = new RegistryWriter(registryPath);
    await writer.rmw((list) => ({ list: list.map((row) => ({ ...row, pinned: true })), result: null }));

    const raw = JSON.parse(await readFile(registryPath, "utf8")) as Record<string, unknown>[];
    expect(raw[0]!.customField).toBe("preserved");
    expect(raw[0]!.nested).toEqual({ a: 1 });

    await rm(dir, { recursive: true, force: true });
  });
});

describe("RegistryWriter rmw", () => {
  it("reads, applies mutate, validates, and writes atomically", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    const entry = baseEntry({
      key: "proj",
      name: "Proj",
      folder: "C:\\dev\\proj",
    });
    await writeFile(registryPath, JSON.stringify([entry], null, 2), "utf8");

    const writer = new RegistryWriter(registryPath);
    const result = await writer.rmw((list) => {
      list[0]!.name = "Modified";
      return { list, result: 42 };
    });

    expect(result).toBe(42);
    const raw = JSON.parse(await readFile(registryPath, "utf8")) as Record<string, unknown>[];
    expect(raw[0]!.name).toBe("Modified");

    await rm(dir, { recursive: true, force: true });
  });

  it("tmp then rename order", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    const entry = baseEntry({
      key: "proj",
      folder: "C:\\dev\\proj",
    });
    await writeFile(registryPath, JSON.stringify([entry], null, 2), "utf8");

    const writtenPaths: string[] = [];
    const fakeWriteFile: typeof writeFile = async (p, data, enc) => {
      writtenPaths.push(String(p));
      const { writeFile: realWriteFile } = await import("node:fs/promises");
      return realWriteFile(p, data, enc);
    };
    const fakeRename: typeof rename = async (oldPath, newPath) => {
      writtenPaths.push(`rename:${oldPath}->${newPath}`);
      const { rename: realRename } = await import("node:fs/promises");
      return realRename(oldPath, newPath);
    };

    const writer = new RegistryWriter(registryPath, {
      writeFile: fakeWriteFile,
      rename: fakeRename,
    });
    await writer.rmw((list) => ({ list: list.map((row) => ({ ...row, pinned: true })), result: null }));

    expect(writtenPaths[0]).toContain(".bak");
    expect(writtenPaths[1]).toContain(".tmp");
    expect(writtenPaths[2]).toContain("rename:");

    await rm(dir, { recursive: true, force: true });
  });

  it("concurrent calls serialize", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    const entry = baseEntry({
      key: "proj",
      folder: "C:\\dev\\proj",
      counter: 0,
    });
    await writeFile(registryPath, JSON.stringify([entry], null, 2), "utf8");

    const writer = new RegistryWriter(registryPath);
    const run = (delta: number) =>
      writer.rmw((list) => {
        const rec = list[0]! as unknown as Record<string, unknown>;
        const current = rec.counter as number;
        rec.counter = current + delta;
        return { list, result: current + delta };
      });

    const [a, b, c] = await Promise.all([run(1), run(10), run(100)]);
    const values = [a, b, c].sort((x, y) => x - y);
    expect(values).toEqual([1, 11, 111]);

    const raw = JSON.parse(await readFile(registryPath, "utf8")) as Record<string, unknown>[];
    expect(raw[0]!.counter).toBe(111);

    await rm(dir, { recursive: true, force: true });
  });

  it("missing file errors without writing", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "nonexistent.json");

    const writer = new RegistryWriter(registryPath);
    await expect(writer.rmw((list) => ({ list: list.map((row) => ({ ...row, pinned: true })), result: null }))).rejects.toThrow();

    await expect(readFile(registryPath, "utf8")).rejects.toThrow();

    await rm(dir, { recursive: true, force: true });
  });

  it("parse error errors without writing", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    await writeFile(registryPath, "not valid json {{{", "utf8");

    const writer = new RegistryWriter(registryPath);
    await expect(writer.rmw((list) => ({ list: list.map((row) => ({ ...row, pinned: true })), result: null }))).rejects.toThrow();

    const raw = await readFile(registryPath, "utf8");
    expect(raw).toBe("not valid json {{{");

    await rm(dir, { recursive: true, force: true });
  });

  it("fails closed when the backup cannot be written", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    const original = JSON.stringify(
      [
        baseEntry({
          key: "proj",
          folder: "C:\\dev\\proj",
        }),
      ],
      null,
      2,
    );
    await writeFile(registryPath, original, "utf8");

    const writer = new RegistryWriter(registryPath, {
      writeFile: async (p) => {
        if (String(p).endsWith(".bak")) {
          throw new Error("backup failed");
        }
        const { writeFile: realWriteFile } = await import("node:fs/promises");
        return realWriteFile(p, "", "utf8");
      },
    });
    await expect(writer.rmw((list) => ({ list: list.map((row) => ({ ...row, pinned: true })), result: null }))).rejects.toThrow(
      "backup failed",
    );
    expect(await readFile(registryPath, "utf8")).toBe(original);

    await rm(dir, { recursive: true, force: true });
  });
});
