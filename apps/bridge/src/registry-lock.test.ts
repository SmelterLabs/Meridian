import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withRegistryLock } from "./registry-lock.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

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

// A lock left by a writer that no longer exists. Children import the source directly, so these
// tests exercise separate processes: the lock exists for them.
const BUSY = "Project registry is busy";
const lockSource = pathToFileURL(fileURLToPath(new URL("./registry-lock.ts", import.meta.url))).href;
const childScript = `
  const [modUrl, file, mode, turns] = process.argv.slice(1);
  const { withRegistryLock } = await import(modUrl);
  const { readFile, writeFile } = await import("node:fs/promises");
  if (mode === "hold") {
    await withRegistryLock(file, async () => { console.log(JSON.stringify({ held: true, startMs: performance.timeOrigin })); setInterval(() => {}, 1000); await new Promise(() => {}); });
  } else if (mode === "idle") {
    console.log(JSON.stringify({ startMs: performance.timeOrigin })); setInterval(() => {}, 1000);
  } else if (mode === "die-taking-over") {
    // Stopped as it is about to remove the first thing it has the right to remove.
    const fs = (await import("node:fs")).default;
    fs.promises.unlink = async () => process.exit(9);
    (await import("node:module")).syncBuiltinESMExports();
    await withRegistryLock(file, async () => {});
  } else {
    for (let turn = 0; turn < Number(turns); turn++) {
      await withRegistryLock(file, async () => {
        const value = Number(await readFile(file, "utf8"));
        await new Promise((resolve) => setTimeout(resolve, 2));
        await writeFile(file, String(value + 1));
      }, { waitMs: 30_000 });
    }
  }`;

function startChild(file: string, mode: "hold" | "idle" | "count" | "die-taking-over", turns = 0): ChildProcess {
  return spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", childScript,
    lockSource, file, mode, String(turns)], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
}

function firstLine(child: ChildProcess): Promise<{ startMs: number }> {
  return new Promise((resolve, reject) => {
    let text = "", errors = "";
    child.stderr!.on("data", (chunk) => { errors += chunk; });
    child.stdout!.on("data", (chunk) => {
      text += chunk;
      if (text.includes("\n")) resolve(JSON.parse(text.slice(0, text.indexOf("\n"))));
    });
    child.once("exit", (code) => reject(new Error(`child exited ${code} before reporting: ${errors}`)));
  });
}

function exited(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve(child.exitCode);
    else child.once("exit", (code) => resolve(code));
  });
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true });
  await exited(child);
  return child.pid!;
}

function ownerRecord(overrides: Record<string, unknown>): string {
  const at = new Date(Date.now() - 60_000).toISOString();
  return JSON.stringify({ version: 1, pid: 1, nonce: randomUUID(), process_started_at: at, acquired_at: at,
    executable: "node.exe", host: hostname(), ...overrides });
}

async function scratchRegistry(): Promise<{ root: string; file: string; lock: string }> {
  const root = await mkdtemp(join(tmpdir(), "meridian-lock-"));
  const file = join(root, "projects.json");
  await writeFile(file, "0");
  return { root, file, lock: `${file}.lock` };
}

describe("a lock whose writer is gone", () => {
  const children: ChildProcess[] = [];
  const roots: string[] = [];
  const scratch = async () => { const made = await scratchRegistry(); roots.push(made.root); return made; };
  afterEach(async () => {
    for (const child of children.splice(0)) { child.kill(); await exited(child); }
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });

  it("is taken over after the process holding it was killed", async () => {
    const { file, lock } = await scratch();
    const holder = startChild(file, "hold");
    children.push(holder);
    await firstLine(holder);
    await expect(withRegistryLock(file, async () => "taken", { waitMs: 300 })).rejects.toThrow(BUSY);
    holder.kill();
    await exited(holder);
    expect(JSON.parse(await readFile(lock, "utf8"))).toMatchObject({ pid: holder.pid });
    expect(await withRegistryLock(file, async () => "taken")).toBe("taken");
    await expect(readFile(lock)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readdir(dirname(file))).sort()).toEqual(["projects.json"]);
  });

  it("is taken over when it was written by an earlier version, and at once for a writer that does not wait", async () => {
    const { file, lock } = await scratch();
    await writeFile(lock, ownerRecord({ pid: await deadPid() }));
    const started = Date.now();
    expect(await withRegistryLock(file, async () => "taken", { waitMs: 0 })).toBe("taken");
    expect(Date.now() - started).toBeLessThan(1_000);
    await expect(readFile(lock)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("is left alone when its process is alive, and nothing shows it to be another program", async () => {
    const { file, lock } = await scratch();
    const idle = startChild(file, "idle");
    children.push(idle);
    const { startMs } = await firstLine(idle);
    // Older metadata has no start time to compare, so a live process id is taken at its word.
    const records = [ownerRecord({ pid: idle.pid }), ownerRecord({ pid: idle.pid, process_start_ms: Math.round(startMs) })];
    for (const record of records) {
      vi.mocked(execFile).mockClear();
      await writeFile(lock, record);
      // Only a record with a start time, on Windows, is waited on long enough to ask more than once.
      const asks = record === records[1] && process.platform === "win32";
      await expect(withRegistryLock(file, async () => "taken", { waitMs: asks ? 4_000 : 300 })).rejects.toThrow(BUSY);
      expect(await readFile(lock, "utf8")).toBe(record);
      // The system is asked when the process started once for a record, however long the wait.
      expect(vi.mocked(execFile)).toHaveBeenCalledTimes(asks ? 1 : 0);
    }
  }, 30_000);

  it("is left alone when its own process wrote it", async () => {
    const { file } = await scratch();
    await withRegistryLock(file, async () => {
      await expect(withRegistryLock(file, async () => "taken", { waitMs: 100 })).rejects.toThrow(BUSY);
    });
    expect(await withRegistryLock(file, async () => "next writer")).toBe("next writer");
  });

  it.each([
    ["from another computer", async () => ownerRecord({ pid: await deadPid(), host: `${hostname()}-elsewhere` })],
    ["with no host", async () => JSON.stringify({ version: 1, pid: await deadPid() })],
    ["with a process id that is not one", async () => ownerRecord({ pid: "1234" })],
    ["with a process id of zero", async () => ownerRecord({ pid: 0 })],
    ["that is not JSON", async () => "writer still owns this lock"],
    ["that is cut short", async () => ownerRecord({ pid: await deadPid() }).slice(0, 40)],
    ["that is empty", async () => ""],
    ["that is a list", async () => "[]"],
  ])("is left alone %s", async (_name, make) => {
    const { file, lock } = await scratch();
    const record = await make();
    await writeFile(lock, record);
    await expect(withRegistryLock(file, async () => "taken", { waitMs: 150 })).rejects.toThrow(BUSY);
    expect(await readFile(lock, "utf8")).toBe(record);
  });

  it("is left alone while another writer is taking it over", async () => {
    const { file, lock } = await scratch();
    const record = ownerRecord({ pid: await deadPid() });
    await writeFile(lock, record);
    const other = startChild(file, "idle");
    children.push(other);
    await firstLine(other);
    await writeFile(`${lock}.reclaim`, ownerRecord({ pid: other.pid }));
    await expect(withRegistryLock(file, async () => "taken", { waitMs: 150 })).rejects.toThrow(BUSY);
    expect(await readFile(lock, "utf8")).toBe(record);
    await rm(`${lock}.reclaim`);
    expect(await withRegistryLock(file, async () => "taken")).toBe("taken");
  });

  it("is taken over after a process was killed in the middle of taking it over, however often that happens", async () => {
    const { file, lock } = await scratch();
    const abandoned = ownerRecord({ pid: await deadPid() });
    await writeFile(lock, abandoned);
    // Each is stopped holding what it needs to remove the record the one before it left.
    for (let turn = 1; turn <= 3; turn++) {
      const killed = startChild(file, "die-taking-over");
      children.push(killed);
      expect(await exited(killed)).toBe(9);
      expect(await readFile(lock, "utf8")).toBe(abandoned);
      expect((await readdir(dirname(file))).filter((name) => name.includes(".reclaim"))).toHaveLength(turn);
    }
    expect(await withRegistryLock(file, async () => "taken", { waitMs: 0 })).toBe("taken");
    expect((await readdir(dirname(file))).sort()).toEqual(["projects.json"]);
  }, 30_000);

  it.each(["from another computer", "that is not JSON"])("is left alone while being taken over by a record %s", async (name) => {
    const { file, lock } = await scratch();
    const record = ownerRecord({ pid: await deadPid() });
    const taker = name === "that is not JSON" ? "someone is taking this over" : ownerRecord({ pid: await deadPid(), host: `${hostname()}-elsewhere` });
    await writeFile(lock, record);
    await writeFile(`${lock}.reclaim`, taker);
    await expect(withRegistryLock(file, async () => "taken", { waitMs: 150 })).rejects.toThrow(BUSY);
    expect(await readFile(lock, "utf8")).toBe(record);
    expect(await readFile(`${lock}.reclaim`, "utf8")).toBe(taker);
  });

  it("goes to one writer at a time when many find both it and a takeover abandoned", async () => {
    const pid = await deadPid();
    for (let round = 0; round < 15; round++) {
      const { root, file, lock } = await scratch();
      await writeFile(lock, ownerRecord({ pid }));
      await writeFile(`${lock}.reclaim`, ownerRecord({ pid }));
      let inside = 0, most = 0;
      await Promise.all(Array.from({ length: 12 }, () => withRegistryLock(file, async () => {
        most = Math.max(most, ++inside);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inside--;
      }, { waitMs: 20_000 })));
      expect(most).toBe(1);
      expect(await readdir(root)).toEqual(["projects.json"]);
    }
  }, 60_000);

  it("goes to one writer at a time when several processes take it over at once", async () => {
    const { file, lock } = await scratch();
    await writeFile(lock, ownerRecord({ pid: await deadPid() }));
    await writeFile(`${lock}.reclaim`, ownerRecord({ pid: await deadPid() }));
    const writers = Array.from({ length: 6 }, () => startChild(file, "count", 15));
    children.push(...writers);
    const errors = writers.map((child) => { let text = ""; child.stderr!.on("data", (chunk) => { text += chunk; }); return () => text; });
    const codes = await Promise.all(writers.map(exited));
    expect(codes.map((code, index) => code === 0 ? "" : errors[index]!())).toEqual(Array(6).fill(""));
    // A lost update would mean two writers held the lock together.
    expect(await readFile(file, "utf8")).toBe("90");
    expect((await readdir(dirname(file))).sort()).toEqual(["projects.json"]);
  }, 60_000);
});
