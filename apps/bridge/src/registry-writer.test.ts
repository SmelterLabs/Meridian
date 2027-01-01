import { readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

import { describe, expect, it } from "vitest";

import { FileInUseError, RENAME_RETRY_DELAYS_MS } from "./atomic-file.js";
import {
  type ProjectEntry,
  validateProjectEntries,
  folderKey,
  normalizeFolder,
  RegistryWriter,
  readRegistryFile,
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
  return mkdtemp(join(tmpdir(), "meridian-registry-writer-"));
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

describe("folderKey", () => {
  it("ignores letter case and the kind of slash on Windows only", () => {
    expect(folderKey("C:/dev/MyProject/", "win32")).toBe(folderKey("c:\\DEV\\myproject", "win32"));
    expect(folderKey("/srv/App/", "linux")).toBe("/srv/App");
    expect(folderKey("/srv/App", "linux")).not.toBe(folderKey("/srv/app", "linux"));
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

describe("RegistryWriter when another program holds the registry", () => {
  const pin = (writer: RegistryWriter) =>
    writer.rmw((list) => ({ list: list.map((row) => ({ ...row, pinned: true })), result: null }));
  const busy = (code: string) =>
    Object.assign(new Error(`${code}: operation not permitted, rename`), { code });

  async function seed() {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    const original = JSON.stringify([baseEntry({ key: "proj", folder: "C:\\dev\\proj" })], null, 2);
    await writeFile(registryPath, original, "utf8");
    return { dir, registryPath, original };
  }

  it.each(["EPERM", "EACCES", "EBUSY"])("retries a rename refused with %s and then saves", async (code) => {
    const { dir, registryPath } = await seed();
    let attempts = 0;
    const waits: number[] = [];
    const writer = new RegistryWriter(registryPath, {
      rename: async (from, to) => {
        attempts += 1;
        if (attempts <= 2) throw busy(code);
        return rename(from, to);
      },
      sleep: async (ms) => { waits.push(ms); },
    });

    await pin(writer);

    expect(attempts).toBe(3);
    expect(waits).toEqual(RENAME_RETRY_DELAYS_MS.slice(0, 2));
    const saved = JSON.parse(await readFile(registryPath, "utf8")) as Record<string, unknown>[];
    expect(saved[0]!.pinned).toBe(true);
    expect((await readdir(dir)).sort()).toEqual(["projects.json", "projects.json.bak"]);

    await rm(dir, { recursive: true, force: true });
  });

  it("gives up after the bounded backoff with a plain message and leaves the live file alone", async () => {
    const { dir, registryPath, original } = await seed();
    let attempts = 0;
    const waits: number[] = [];
    const writer = new RegistryWriter(registryPath, {
      rename: async () => { attempts += 1; throw busy("EPERM"); },
      sleep: async (ms) => { waits.push(ms); },
    });

    const failure = await pin(writer).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(FileInUseError);
    expect((failure as Error).message).toBe(
      "The project registry file is in use by another program, so the change was not saved. Try again in a moment.",
    );
    expect((failure as Error).message).not.toContain("EPERM");
    expect(attempts).toBe(RENAME_RETRY_DELAYS_MS.length + 1);
    expect(waits).toEqual(RENAME_RETRY_DELAYS_MS);
    // The whole backoff fits inside the three seconds another writer waits for the registry lock.
    expect(waits.reduce((sum, ms) => sum + ms, 0)).toBeLessThan(2_500);
    expect(await readFile(registryPath, "utf8")).toBe(original);
    expect(await readFile(`${registryPath}.bak`, "utf8")).toBe(original);
    expect((await readdir(dir)).sort()).toEqual(["projects.json", "projects.json.bak"]);

    await rm(dir, { recursive: true, force: true });
  });

  it("saves the next change after one that gave up", async () => {
    const { dir, registryPath } = await seed();
    let held = true;
    const writer = new RegistryWriter(registryPath, {
      rename: async (from, to) => {
        if (held) throw busy("EBUSY");
        return rename(from, to);
      },
      sleep: async () => {},
    });

    await expect(pin(writer)).rejects.toBeInstanceOf(FileInUseError);
    held = false;
    await pin(writer);

    const saved = JSON.parse(await readFile(registryPath, "utf8")) as Record<string, unknown>[];
    expect(saved[0]!.pinned).toBe(true);
    expect((await readdir(dir)).sort()).toEqual(["projects.json", "projects.json.bak"]);

    await rm(dir, { recursive: true, force: true });
  });

  it("does not retry an error that is not a held file", async () => {
    const { dir, registryPath, original } = await seed();
    let attempts = 0;
    const writer = new RegistryWriter(registryPath, {
      rename: async () => { attempts += 1; throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); },
      sleep: async () => { throw new Error("must not wait"); },
    });

    await expect(pin(writer)).rejects.toThrow("disk full");
    expect(attempts).toBe(1);
    expect(await readFile(registryPath, "utf8")).toBe(original);
    expect((await readdir(dir)).sort()).toEqual(["projects.json", "projects.json.bak"]);

    await rm(dir, { recursive: true, force: true });
  });

  it("never renames over the registry while this process is reading it", async () => {
    const { dir, registryPath } = await seed();
    let reading = 0;
    let renamedDuringRead = false;
    let renames = 0;
    const slowRead = (async (path: string, encoding: "utf8") => {
      reading += 1;
      try {
        await delay(15);
        return await readFile(path, encoding);
      } finally {
        reading -= 1;
      }
    }) as typeof readFile;
    const writer = new RegistryWriter(registryPath, {
      rename: async (from, to) => {
        renames += 1;
        if (reading > 0) renamedDuringRead = true;
        return rename(from, to);
      },
    });

    // Project list loads arriving around two pin changes, as a double click on the star produces.
    const work: Promise<unknown>[] = [];
    for (let round = 0; round < 2; round += 1) {
      work.push(readRegistryFile(registryPath, slowRead));
      work.push(writer.rmw((list) => ({ list: list.map((row) => ({ ...row, pinned: round === 0 })), result: null })));
      work.push(readRegistryFile(registryPath, slowRead));
      await delay(5);
    }
    await Promise.all(work);

    expect(renames).toBe(2);
    expect(renamedDuringRead).toBe(false);

    await rm(dir, { recursive: true, force: true });
  });

  it("runs the work that follows a commit with the lock released, so other changes do not wait for it", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    await writeFile(registryPath, JSON.stringify([baseEntry({ key: "one" }), baseEntry({ key: "two", folder: "C:\\dev\\two" })]), "utf8");
    const writer = new RegistryWriter(registryPath);
    let finish!: () => void;
    let slow!: Promise<string>;
    let lockHeldDuringWork: boolean | undefined;
    const started = new Promise<void>((begun) => {
      slow = writer.rmw((list) => ({
        list: list.slice(1),
        result: "removed",
        afterCommit: async () => {
          lockHeldDuringWork = (await readdir(dir)).includes("projects.json.lock");
          begun();
          await new Promise<void>((resolve) => { finish = resolve; });
        },
      }));
    });
    await started;
    expect(lockHeldDuringWork).toBe(false);

    // A second writer, as another Bridge would be, and this one: neither waits for the slow work.
    const pin = (target: RegistryWriter) => target.rmw((list) => ({ list: list.map((row) => ({ ...row, pinned: true })), result: "pinned" }));
    expect(await pin(new RegistryWriter(registryPath))).toBe("pinned");
    expect(await pin(writer)).toBe("pinned");
    expect(JSON.parse(await readFile(registryPath, "utf8"))).toMatchObject([{ key: "two", pinned: true }]);

    let settled = false;
    void slow.then(() => { settled = true; });
    await delay(20);
    expect(settled).toBe(false);
    finish();
    expect(await slow).toBe("removed");

    await rm(dir, { recursive: true, force: true });
  });

  it("reports a failure of the work that follows a commit, with the change saved and the lock free", async () => {
    const dir = await makeDir();
    const registryPath = join(dir, "projects.json");
    await writeFile(registryPath, JSON.stringify([baseEntry({ key: "one" })]), "utf8");
    const writer = new RegistryWriter(registryPath);

    await expect(writer.rmw(() => ({
      list: [], result: undefined, afterCommit: async () => { throw new Error("files could not be deleted"); },
    }))).rejects.toThrow("files could not be deleted");
    expect(JSON.parse(await readFile(registryPath, "utf8"))).toEqual([]);
    expect((await readdir(dir)).sort()).toEqual(["projects.json", "projects.json.bak"]);
    expect(await writer.rmw((list) => ({ list, result: "next", skipWrite: true }))).toBe("next");

    await rm(dir, { recursive: true, force: true });
  });
});
