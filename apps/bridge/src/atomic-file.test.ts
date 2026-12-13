import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  FileInUseError,
  RENAME_SYNC_RETRY_DELAYS_MS,
  replaceFileAtomic,
  replaceFileAtomicSync,
} from "./atomic-file.js";

const busy = (code: string) => Object.assign(new Error(`${code}: operation not permitted, rename`), { code });

describe("replacing a state file", () => {
  let dir: string;
  let target: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "meridian-atomic-file-"));
    target = join(dir, "nested", "state.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("creates the folder and replaces the file", async () => {
    await replaceFileAtomic(target, "one", { ensureDir: true });
    await replaceFileAtomic(target, "two", { ensureDir: true });
    expect(await readFile(target, "utf8")).toBe("two");
    expect(await readdir(join(dir, "nested"))).toEqual(["state.json"]);
  });

  it("names the file in the message when the retries run out", async () => {
    await replaceFileAtomic(target, "one", { ensureDir: true });
    const failure = await replaceFileAtomic(target, "two", {
      io: { rename: async () => { throw busy("EACCES"); } },
      sleep: async () => {},
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(FileInUseError);
    expect((failure as FileInUseError).message).toContain("The file state.json is in use by another program");
    expect((failure as FileInUseError).code).toBe("EACCES");
    expect(await readFile(target, "utf8")).toBe("one");
    expect(await readdir(join(dir, "nested"))).toEqual(["state.json"]);
  });

  it("retries the synchronous replace and then saves", async () => {
    replaceFileAtomicSync(target, "one", { ensureDir: true });
    let attempts = 0;
    const waits: number[] = [];
    replaceFileAtomicSync(target, "two", {
      rename: (from, to) => {
        attempts += 1;
        if (attempts === 1) throw busy("EBUSY");
        renameSync(from, to);
      },
      sleep: (ms) => { waits.push(ms); },
    });

    expect(waits).toEqual(RENAME_SYNC_RETRY_DELAYS_MS.slice(0, 1));
    expect(await readFile(target, "utf8")).toBe("two");
    expect(await readdir(join(dir, "nested"))).toEqual(["state.json"]);
  });

  it("gives up the synchronous replace without touching the live file", async () => {
    await writeFile(join(dir, "state.json"), "one", "utf8");
    const live = join(dir, "state.json");
    const waits: number[] = [];

    expect(() => replaceFileAtomicSync(live, "two", {
      rename: () => { throw busy("EPERM"); },
      sleep: (ms) => { waits.push(ms); },
    })).toThrow(FileInUseError);

    expect(waits).toEqual(RENAME_SYNC_RETRY_DELAYS_MS);
    expect(await readFile(live, "utf8")).toBe("one");
    expect(await readdir(dir)).toEqual(["state.json"]);
  });

  it("still reports the file in use when the temp file cannot be removed either", async () => {
    const live = join(dir, "state.json");
    await writeFile(live, "one", "utf8");
    // A folder with something in it stands in for a temp file that another program holds:
    // the write to it fails as busy on Windows and its removal fails everywhere.
    const tmpPath = join(dir, "held.tmp");
    await mkdir(join(tmpPath, "inner"), { recursive: true });

    const failure = (() => {
      try {
        replaceFileAtomicSync(live, "two", { tmpPath, sleep: () => {} });
      } catch (error) {
        return error as NodeJS.ErrnoException;
      }
      return undefined;
    })();

    expect(failure?.syscall).not.toBe("rm");
    expect(failure?.syscall).not.toBe("rmdir");
    expect(await readFile(live, "utf8")).toBe("one");
  });
});
