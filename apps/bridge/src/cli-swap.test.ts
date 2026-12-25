/**
 * The file swap: what it does in order, that a failure at any step puts the old version back, that a
 * process that dies at any step is repaired from the journal, and which leftovers are removed.
 */
import * as nodeFs from "node:fs";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SwapFailedError,
  applySwap,
  cleanLeftovers,
  commitSwap,
  listTree,
  planSwap,
  readJournal,
  realSwapFs,
  repairInterruptedSwap,
  type SwapFs,
} from "./cli-swap.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const OLD: Record<string, string> = {
  "package.json": '{"name":"tool","version":"1.0.0"}',
  "bin/tool.exe": "program one",
  "bin/helper.dll": "library one",
  "lib/main.js": "script one",
  "lib/same.js": "unchanged in both",
  "lib/gone.js": "only in the old version",
};
const NEW: Record<string, string> = {
  "package.json": '{"name":"tool","version":"2.0.0"}',
  "bin/tool.exe": "program two, longer",
  "bin/helper.dll": "library two",
  "lib/main.js": "script two",
  "lib/same.js": "unchanged in both",
  "lib/added/new.js": "only in the new version",
};

function write(root: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
}

/** The files under `root` and what they hold, leftovers left out. */
function read(root: string): Record<string, string> {
  return Object.fromEntries(listTree(root).map((rel) => [rel, readFileSync(join(root, rel), "utf8")]));
}

async function setUp(time = 1700000000000) {
  const base = mkdtempSync(join(tmpdir(), "meridian-cli-swap-"));
  dirs.push(base);
  const liveDir = join(base, "prefix", "node_modules", "tool");
  const stagedDir = join(base, "prefix", ".update", "staging", "node_modules", "tool");
  write(liveDir, OLD);
  write(stagedDir, NEW);
  // A command shim beside the package: replaced when it differs, never removed.
  writeFileSync(join(base, "prefix", "tool.cmd"), "shim one");
  writeFileSync(join(base, "prefix", ".update", "staging", "tool.cmd"), "shim two");
  const shim = { target: join(base, "prefix", "tool.cmd"), staged: join(base, "prefix", ".update", "staging", "tool.cmd") };
  const journalPath = join(base, "prefix", ".update", "swap.json");
  const entries = await planSwap({ liveDir, stagedDir, extraFiles: [shim], lastFile: "package.json", time });
  const request = { journalPath, cli: "tool", fromVersion: "1.0.0", toVersion: "2.0.0", time, entries };
  return { base, liveDir, stagedDir, journalPath, entries, request, shim: shim.target };
}

type Mutation = "linkSync" | "renameSync" | "unlinkSync" | "writeFileSync";
const MUTATIONS: readonly Mutation[] = ["linkSync", "renameSync", "unlinkSync", "writeFileSync"];

/** A file system that counts every change it is asked for, and can fail at one, or at one and all after it. */
function faulty(options: { failAt?: number; dieAt?: number; noLinks?: boolean }): SwapFs & { calls: number } {
  const fs = { ...(nodeFs as unknown as SwapFs), calls: 0 };
  for (const name of MUTATIONS) {
    const real = (nodeFs as unknown as Record<string, (...args: unknown[]) => unknown>)[name]!;
    (fs as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
      if (name === "linkSync" && options.noLinks) throw Object.assign(new Error("no hard links here"), { code: "EPERM" });
      const index = fs.calls++;
      if (options.dieAt !== undefined && index >= options.dieAt) throw Object.assign(new Error("the process is gone"), { code: "EIO" });
      if (index === options.failAt) throw Object.assign(new Error("injected failure"), { code: "EACCES" });
      return real(...args);
    };
  }
  return fs;
}

describe("planning a swap", () => {
  it("replaces program files first, leaves identical files alone, and writes package.json last", async () => {
    const { entries, liveDir, shim } = await setUp();
    const rel = (path: string) => path.slice(liveDir.length + 1).replace(/\\/g, "/");
    const order = entries.map((entry) => (entry.target === shim ? "tool.cmd" : rel(entry.target)));
    expect(order).toEqual(["bin/helper.dll", "bin/tool.exe", "lib/added/new.js", "lib/main.js", "lib/gone.js", "tool.cmd", "package.json"]);
    expect(order).not.toContain("lib/same.js");
    // A file the old version did not have has nothing to set aside; one the new version dropped has nothing staged.
    expect(entries.find((entry) => entry.target.endsWith("new.js"))!.aside).toBeNull();
    expect(entries.find((entry) => entry.target.endsWith("gone.js"))!.staged).toBeNull();
    for (const entry of entries) if (entry.aside) expect(entry.aside).toBe(`${entry.target}.old.1700000000000`);
  });

  it("refuses an installation that holds a link", async () => {
    const { liveDir, stagedDir } = await setUp();
    try {
      nodeFs.symlinkSync(join(liveDir, "lib"), join(liveDir, "linked"), "junction");
    } catch {
      return; // This account cannot make links; nothing to test.
    }
    await expect(planSwap({ liveDir, stagedDir, lastFile: "package.json", time: 1 })).rejects.toThrow(/link/);
  });
});

describe.each([{ noLinks: false, how: "with hard links" }, { noLinks: true, how: "without hard links (two renames)" }])(
  "swapping $how",
  ({ noLinks }) => {
    it("puts the new version in place and removes what it set aside", async () => {
      const { request, liveDir, journalPath, shim, stagedDir } = await setUp();
      const fs = faulty({ noLinks });
      const journal = applySwap(request, fs);
      expect(read(liveDir)).toEqual(NEW);
      expect(readFileSync(shim, "utf8")).toBe("shim two");
      // Until it is committed the old files are still there, under their set-aside names.
      expect(readJournal(journalPath)!.state).toBe("swapping");
      expect(readFileSync(join(liveDir, "bin", "tool.exe.old.1700000000000"), "utf8")).toBe("program one");
      commitSwap(journalPath, journal, fs);
      expect(existsSync(journalPath)).toBe(false);
      expect(cleanLeftovers(liveDir)).toEqual({ removed: 0, inUse: 0 });
      expect(nodeFs.readdirSync(join(liveDir, "bin")).sort()).toEqual(["helper.dll", "tool.exe"]);
      expect(listTree(stagedDir)).toEqual(["lib/same.js"]);
    });

    it("restores the old version when any single step fails", async () => {
      const clean = await setUp();
      const counter = faulty({ noLinks });
      applySwap(clean.request, counter);
      const steps = counter.calls;
      expect(steps).toBeGreaterThan(8);

      for (let failAt = 0; failAt < steps; failAt++) {
        const { request, liveDir, journalPath, shim } = await setUp();
        let failure: unknown = null;
        try {
          applySwap(request, faulty({ noLinks, failAt }));
        } catch (error) {
          failure = error;
        }
        if (failure === null) {
          // A hard link that is refused is not a failure: the file is renamed aside instead.
          expect(read(liveDir), `step ${failAt}`).toEqual(NEW);
          continue;
        }
        // A failure while the journal was being written happens before any file is touched.
        if (failure instanceof SwapFailedError) expect(failure.restored, `step ${failAt}`).toBe(true);
        expect(read(liveDir), `the installation after step ${failAt} failed`).toEqual(OLD);
        expect(readFileSync(shim, "utf8")).toBe("shim one");
        if (failure instanceof SwapFailedError) expect(existsSync(journalPath)).toBe(false);
        // Nothing set aside is left behind either.
        expect(cleanLeftovers(liveDir)).toEqual({ removed: 0, inUse: 0 });
      }
    });

    it("repairs a swap that a dying process left at any step, the instant between two renames included", async () => {
      const clean = await setUp();
      const counter = faulty({ noLinks });
      applySwap(clean.request, counter);
      const steps = counter.calls;

      for (let dieAt = 0; dieAt < steps; dieAt++) {
        const { request, liveDir, journalPath, shim } = await setUp();
        // Everything from this step on fails: the swap cannot undo itself, as when the Bridge is killed.
        expect(() => applySwap(request, faulty({ noLinks, dieAt })), `died at step ${dieAt}`).toThrow();
        // The next Bridge start finds the journal and puts every file back.
        const repaired = repairInterruptedSwap(journalPath);
        if (repaired) expect(repaired, `died at step ${dieAt}`).toMatchObject({ cli: "tool", outcome: "restored" });
        expect(read(liveDir), `the installation after dying at step ${dieAt}`).toEqual(OLD);
        expect(readFileSync(shim, "utf8")).toBe("shim one");
        expect(existsSync(journalPath)).toBe(false);
        // A second start finds nothing to do.
        expect(repairInterruptedSwap(journalPath)).toBeNull();
      }
    });

    it("finishes a swap that was committed before the process died: the new version stays", async () => {
      const { request, liveDir, journalPath } = await setUp();
      const journal = applySwap(request, faulty({ noLinks }));
      // Dies while removing what it set aside, after the commit was written.
      const fs = faulty({ noLinks });
      const dying: SwapFs = { ...fs, unlinkSync: () => { throw Object.assign(new Error("gone"), { code: "EIO" }); } };
      commitSwap(journalPath, journal, dying);
      expect(readJournal(journalPath)!.state).toBe("committed");
      expect(repairInterruptedSwap(journalPath)).toMatchObject({ outcome: "completed" });
      expect(read(liveDir)).toEqual(NEW);
      expect(existsSync(journalPath)).toBe(false);
      expect(nodeFs.readdirSync(join(liveDir, "bin")).sort()).toEqual(["helper.dll", "tool.exe"]);
    });
  },
);

describe("the journal", () => {
  it("is ignored when it is not one this code wrote, and never names a file outside the set-aside pattern", async () => {
    const { journalPath, liveDir, request } = await setUp();
    mkdirSync(dirname(journalPath), { recursive: true });
    writeFileSync(journalPath, "not json");
    expect(repairInterruptedSwap(journalPath)).toBeNull();
    expect(existsSync(journalPath)).toBe(false);

    // A journal whose set-aside name is some other file is not acted on.
    const victim = join(liveDir, "lib", "same.js");
    writeFileSync(journalPath, JSON.stringify({
      schema: "meridian-cli-swap/v1", cli: "tool", fromVersion: "1", toVersion: "2", time: 1, state: "swapping",
      entries: [{ target: join(liveDir, "bin", "tool.exe"), aside: victim, staged: null }],
    }));
    expect(readJournal(journalPath)).toBeNull();
    expect(repairInterruptedSwap(journalPath)).toBeNull();
    expect(read(liveDir)).toEqual(OLD);
    expect(request.entries.length).toBeGreaterThan(0);
  });

  it("ignores a journal whose set-aside name leads out of the folder, and touches nothing there", async () => {
    const { journalPath, liveDir, base } = await setUp();
    const prefix = join(base, "prefix");
    // A file outside the prefix that has the set-aside form, and a set-aside name that climbs to it.
    const outside = join(base, "outside.old.1");
    writeFileSync(outside, "not the tool's");
    const target = join(liveDir, "bin", "tool.exe");
    const climbing = [
      `${target}.old./../../../../../outside.old.1`,
      `${target}.old.5/../../../../../outside.old.1`,
      `${target}.old.5\\..\\..\\..\\..\\..\\outside.old.1`,
    ];
    for (const state of ["swapping", "committed"] as const) {
      for (const aside of climbing) {
        mkdirSync(dirname(journalPath), { recursive: true });
        writeFileSync(journalPath, JSON.stringify({
          schema: "meridian-cli-swap/v1", cli: "tool", fromVersion: "1", toVersion: "2", time: 1, state,
          entries: [{ target, aside, staged: null }],
        }));
        expect(readJournal(journalPath, realSwapFs, prefix), aside).toBeNull();
        expect(readJournal(journalPath), aside).toBeNull();
        expect(repairInterruptedSwap(journalPath, realSwapFs, prefix), aside).toBeNull();
        expect(readFileSync(outside, "utf8")).toBe("not the tool's");
        expect(read(liveDir)).toEqual(OLD);
      }
    }
  });

  it("ignores a journal that names a file outside the folder it is repaired for", async () => {
    const { journalPath, liveDir, request, base } = await setUp();
    expect(() => applySwap(request, faulty({ dieAt: 6 }))).toThrow();
    const halfDone = read(liveDir);
    expect(halfDone).not.toEqual(OLD);
    // Asked to repair it for another folder, no file is touched and the journal goes.
    expect(repairInterruptedSwap(journalPath, realSwapFs, join(base, "elsewhere"))).toBeNull();
    expect(read(liveDir)).toEqual(halfDone);
    expect(existsSync(journalPath)).toBe(false);
    // For its own folder the same journal is undone (shown by the tests above with no folder given).
    const again = await setUp();
    expect(() => applySwap(again.request, faulty({ dieAt: 6 }))).toThrow();
    expect(repairInterruptedSwap(again.journalPath, realSwapFs, join(again.base, "prefix"))).toMatchObject({ outcome: "restored" });
    expect(read(again.liveDir)).toEqual(OLD);
  });
});

describe("leftovers", () => {
  it("removes only files named <name>.old.<digits>, in the folder it is given", async () => {
    const { liveDir, base } = await setUp();
    const keep = ["bin/tool.exe.old", "bin/tool.exe.old.abc", "bin/tool.exe.older.1", "lib/notes.old.12x"];
    const drop = ["bin/tool.exe.old.1798067912635", "lib/main.js.old.5", "lib/added/deep.dll.old.42"];
    for (const rel of [...keep, ...drop]) {
      mkdirSync(dirname(join(liveDir, rel)), { recursive: true });
      writeFileSync(join(liveDir, rel), "x");
    }
    // The same name outside the tool's folder is not the tool's to remove.
    const outside = join(base, "prefix", "other.exe.old.123");
    writeFileSync(outside, "x");

    expect(cleanLeftovers(liveDir)).toEqual({ removed: 3, inUse: 0 });
    for (const rel of keep) expect(existsSync(join(liveDir, rel)), rel).toBe(true);
    for (const rel of drop) expect(existsSync(join(liveDir, rel)), rel).toBe(false);
    expect(existsSync(outside)).toBe(true);
    expect(read(liveDir)["bin/tool.exe"]).toBe("program one");
  });

  it("never fails over one that cannot be deleted, and counts it as in use", async () => {
    const { liveDir } = await setUp();
    writeFileSync(join(liveDir, "bin", "tool.exe.old.7"), "held");
    writeFileSync(join(liveDir, "bin", "tool.exe.old.8"), "free");
    const fs: SwapFs = {
      ...realSwapFs,
      unlinkSync: (path) => {
        if (path.endsWith(".old.7")) throw Object.assign(new Error("in use"), { code: "EPERM" });
        nodeFs.unlinkSync(path);
      },
    };
    expect(cleanLeftovers(liveDir, fs)).toEqual({ removed: 1, inUse: 1 });
    expect(existsSync(join(liveDir, "bin", "tool.exe.old.7"))).toBe(true);
    expect(cleanLeftovers(join(liveDir, "no-such-folder"), fs)).toEqual({ removed: 0, inUse: 0 });
  });
});
