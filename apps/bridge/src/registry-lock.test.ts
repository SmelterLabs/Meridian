import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { withRegistryLock } from "./registry-lock.js";

it("independent writers serialize read-modify-write without losing an update", async () => {
  const root = await mkdtemp(join(tmpdir(), "meridian-lock-"));
  const file = join(root, "projects.json");
  try {
    await writeFile(file, "0");
    await Promise.all(Array.from({length: 12}, () => withRegistryLock(file, async () => {
      const value = Number(await readFile(file, "utf8"));
      await new Promise(resolve => setTimeout(resolve, 5));
      await writeFile(file, String(value + 1));
    })));
    expect(await readFile(file, "utf8")).toBe("12");
    await expect(readFile(`${file}.lock`)).rejects.toMatchObject({code:"ENOENT"});
  } finally { await rm(root, {recursive:true,force:true}); }
});

it("releases its lock after a failing mutation", async () => {
  const root = await mkdtemp(join(tmpdir(), "meridian-lock-"));
  const file = join(root, "projects.json");
  try {
    await expect(withRegistryLock(file, async () => { throw new Error("mutation failed"); })).rejects.toThrow("mutation failed");
    expect(await withRegistryLock(file, async () => "next writer")).toBe("next writer");
  } finally { await rm(root, {recursive:true,force:true}); }
});
