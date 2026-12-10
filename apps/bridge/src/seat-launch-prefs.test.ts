import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { promises as fsp } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  applySeatLaunchPrefsPatch,
  emptySeatLaunchPrefs,
  SEAT_LAUNCH_PREFS_FILE,
  SeatLaunchPrefsStore,
  SeatLaunchPrefsUnavailableError,
  validateSeatLaunchPrefsPatch,
} from "./seat-launch-prefs.js";

let root: string;

beforeEach(async () => {
  const scratch = join(process.env.LOCALAPPDATA ?? tmpdir(), "hermes", "cache", "scratch");
  await mkdir(scratch, { recursive: true });
  root = await mkdtemp(join(scratch, "meridian-seat-prefs-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("seat-launch-prefs.json", () => {
  it("starts empty, round-trips a write, and keys seats by the cockpit's folder key", async () => {
    const store = SeatLaunchPrefsStore.inStateDir(root);
    expect(await store.load()).toEqual(emptySeatLaunchPrefs());

    const saved = await store.update({
      seats: { "C:/Projects/Meridian/w2/": { accountId: "claude_work" } },
      fast: { codex: true },
    });
    expect(saved).toEqual({
      version: 1,
      revision: 1,
      seats: { "c:\\projects\\meridian\\w2": { accountId: "claude_work" } },
      fast: { codex: true },
    });

    const reread = await SeatLaunchPrefsStore.inStateDir(root).load();
    expect(reread).toEqual(saved);
    expect(JSON.parse(await readFile(join(root, SEAT_LAUNCH_PREFS_FILE), "utf8"))).toEqual(saved);
    expect(await new SeatLaunchPrefsStore(join(root, SEAT_LAUNCH_PREFS_FILE)).prefs()).toEqual({
      seats: saved.seats,
      fast: saved.fast,
    });
  });

  it("null clears a value; an unchanged write keeps the revision and writes nothing", async () => {
    const store = SeatLaunchPrefsStore.inStateDir(root);
    await store.update({ seats: { "C:\\a\\w1": { accountId: "codex_work_1" } }, fast: { claude: true } });
    const cleared = await store.update({ seats: { "c:\\a\\w1": null }, fast: { claude: null } });
    expect(cleared).toMatchObject({ revision: 2, seats: {}, fast: {} });
    const same = await store.update({ fast: { claude: null } });
    expect(same.revision).toBe(2);
  });

  it("fillOnly keeps what the file already holds (the cockpit's one-time migration)", () => {
    const current = applySeatLaunchPrefsPatch(emptySeatLaunchPrefs(), {
      seats: { "c:\\a\\w1": { accountId: "claude_work" } },
      fast: { codex: false },
    });
    const filled = applySeatLaunchPrefsPatch(current, {
      fillOnly: true,
      seats: { "C:\\A\\W1": { accountId: "claude_personal" }, "c:\\a\\w2": { accountId: "claude_personal" } },
      fast: { codex: true, claude: true },
    });
    expect(filled.seats).toEqual({
      "c:\\a\\w1": { accountId: "claude_work" },
      "c:\\a\\w2": { accountId: "claude_personal" },
    });
    expect(filled.fast).toEqual({ codex: false, claude: true });
  });

  it("writes atomically: a temp file in the same folder, then one rename over the target", async () => {
    const calls: string[] = [];
    const store = SeatLaunchPrefsStore.inStateDir(root, {
      writeFile: async (path, content) => {
        calls.push(`write ${path.slice(root.length + 1)}`);
        await fsp.writeFile(path, content, "utf8");
      },
      rename: async (from, to) => {
        calls.push(`rename ${from.slice(root.length + 1)} -> ${to.slice(root.length + 1)}`);
        await fsp.rename(from, to);
      },
    });
    await store.update({ fast: { codex: true } });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatch(/^write \.seat-launch-prefs-\d+-[0-9a-f-]+\.tmp$/);
    expect(calls[1]).toBe(`rename ${calls[0]!.slice("write ".length)} -> ${SEAT_LAUNCH_PREFS_FILE}`);
    expect(await readdir(root)).toEqual([SEAT_LAUNCH_PREFS_FILE]);
  });

  it("a rename that keeps failing leaves the old file whole and no temp file behind", async () => {
    await SeatLaunchPrefsStore.inStateDir(root).update({ fast: { claude: true } });
    const before = await readFile(join(root, SEAT_LAUNCH_PREFS_FILE), "utf8");
    const store = SeatLaunchPrefsStore.inStateDir(root, {
      rename: async () => {
        throw Object.assign(new Error("EPERM: file in use"), { code: "EPERM" });
      },
    });
    await expect(store.update({ fast: { claude: false } })).rejects.toBeInstanceOf(SeatLaunchPrefsUnavailableError);
    expect(await readFile(join(root, SEAT_LAUNCH_PREFS_FILE), "utf8")).toBe(before);
    expect(await readdir(root)).toEqual([SEAT_LAUNCH_PREFS_FILE]);
    // A failed write never blocks the next one.
    const next = await SeatLaunchPrefsStore.inStateDir(root).update({ fast: { codex: true } });
    expect(next.fast).toEqual({ claude: true, codex: true });
  });

  it("serializes concurrent writes so none is lost", async () => {
    const store = SeatLaunchPrefsStore.inStateDir(root);
    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        store.update({ seats: { [`C:\\p\\w${index}`]: { accountId: "codex_personal" } } }),
      ),
    );
    const doc = await store.load();
    expect(Object.keys(doc.seats)).toHaveLength(8);
    expect(doc.revision).toBe(8);
  });

  it("refuses a corrupt file instead of overwriting it", async () => {
    await writeFile(join(root, SEAT_LAUNCH_PREFS_FILE), "{not json", "utf8");
    const store = SeatLaunchPrefsStore.inStateDir(root);
    await expect(store.load()).rejects.toBeInstanceOf(SeatLaunchPrefsUnavailableError);
    await expect(store.update({ fast: { codex: true } })).rejects.toBeInstanceOf(SeatLaunchPrefsUnavailableError);
    expect(await readFile(join(root, SEAT_LAUNCH_PREFS_FILE), "utf8")).toBe("{not json");
  });

  it("validates PUT bodies", () => {
    expect(validateSeatLaunchPrefsPatch({ seats: { "C:\\a": { accountId: "claude_work" } }, fast: { codex: true } }).ok).toBe(true);
    for (const bad of [
      [],
      { other: 1 },
      { seats: { "C:\\a": { accountId: "not an id" } } },
      { seats: { "C:\\a": { accountId: "claude_work", extra: 1 } } },
      { seats: { "": { accountId: "claude_work" } } },
      { fast: { grok: true } },
      { fast: { codex: "yes" } },
      { fillOnly: "true" },
    ]) {
      expect(validateSeatLaunchPrefsPatch(bad).ok, JSON.stringify(bad)).toBe(false);
    }
  });
});
